'use strict';
/**
 * The version of a job's record, a job's construction schedule and a
 * division's bonus settings: what a save names to be written only over the
 * record it read.
 *
 * Two people with the same job open each save their own copy of it, and
 * until now the later save was written over the earlier whole: a field the
 * other had changed went back to what it was, an invoice the other had added
 * was dropped, and a bid line the other had deleted came back. The check a
 * few callers send (`baseUpdatedAt`, api/data/[key].js) compares the stamp
 * in a read of its own, to the millisecond, so a save could still land
 * between that read and the write.
 *
 * The version is the row's `updated_at` to the microsecond, handed out as
 * fixed text in UTC (VERSION_SQL): the same whatever the session's time zone
 * or date style, and equal to the stored stamp when cast back. A save that
 * sends `baseVersion` is one statement, written only where `updated_at` still
 * equals it (`... AND updated_at = $base::timestamptz`), and stamped so that
 * two writes of one row never share a version (STAMP_SQL), even after a
 * clock that ran ahead. A save that misses is answered by what the record now
 * is (missAnswer): deleted, archived (or restored) since, changed by someone
 * else (`Conflict`), or, where the version did not move, refused for a
 * reason the read does not show (`Refused`, which the caller is not to send
 * again).
 *
 * Every save of one of these keys is checked. A whole save (PUT) that sends
 * no `baseVersion` only makes a record that is not there yet: over one that
 * is, it is told what the record now is, as a save on an old version is. A
 * partial update (PATCH) and a bid line, which change a record that is
 * there, must send one (400 without). `baseUpdatedAt`, the millisecond check
 * of other keys, is refused on these (400): it is a separate read, and a
 * save could land between it and the write. Only a request that asks with
 * `versions=1` is told versions (reads) or the version written (saves); any
 * other answer is as it was.
 */

// The keys that carry a version (company prefix off): a job's record, a
// job's construction schedule (not the company's schedule templates) and a
// division's bonus settings. The job index does not: every daily entry saves
// it, and nothing on a daily path is to be refused for a version.
const JOB_RECORD_RE = /^fct_(?:paving_|kiewit_|mansio_)?project_[a-zA-Z0-9_-]+$/;
const SCHEDULE_RE = /^fct_(?:kiewit_|mansio_)?conschedule_[a-zA-Z0-9_-]+$/;
const BONUS_RE = /^fct_(?:paving_|kiewit_|mansio_)?fin_settings$/;
const VERSIONED_KEY_RES = Object.freeze([JOB_RECORD_RE, SCHEDULE_RE, BONUS_RE]);

const isJobRecordKey = key => JOB_RECORD_RE.test(String(key || ''));
// The schedule templates' key reads as a schedule's (api/lib/wipe-guard.js
// tells them apart the same way). Only that key, a division's one list of
// templates (api/lib/list-entries.js): a job whose id merely ends in
// "_templates" has a schedule like any other, under every rule a schedule
// has (who saves, merges and deletes it, its version, the PM kept from the
// sales level).
const TEMPLATES_RE = /^fct_(?:kiewit_|mansio_)?conschedule_templates$/;
const isScheduleKey = key => SCHEDULE_RE.test(String(key || '')) && !TEMPLATES_RE.test(String(key || ''));
const isBonusKey = key => BONUS_RE.test(String(key || ''));
const isVersionedKey = key => isJobRecordKey(key) || isScheduleKey(key) || isBonusKey(key);

// The three expressions, as text. The driver's tagged template takes values,
// not SQL, so each statement writes them out in full; these are what a check
// of the statements looks for.
//   VERSION_SQL  the version handed out: updated_at as fixed text in UTC
//   STAMP_SQL    the stamp a versioned UPDATE writes: the clock, or one
//                microsecond past the stored stamp where that is later
//   AGE_SQL      how long ago, in whole milliseconds by the database's own
//                clock, the record was last written (negative for a stamp
//                ahead of the clock)
const VERSION_SQL = `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const STAMP_SQL = `GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')`;
const AGE_SQL = `FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - updated_at)) * 1000)::float8`;
//   CREATE_STAMP_SQL  the stamp a record made by a save that names no
//                version is written with (INSERT ... ON CONFLICT (key) DO
//                NOTHING: it makes the record, or writes nothing)
const CREATE_STAMP_SQL = 'clock_timestamp()';

// A version as VERSION_SQL writes one.
const VERSION_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
/** Whether `v` is a version as handed out: the fixed form, and a real date and time. */
function isVersion(v) {
  if (typeof v !== 'string' || !VERSION_RE.test(v)) return false;
  const d = new Date(v.slice(0, 19) + 'Z');
  // A day or an hour out of range (31 February, 24:00) is no stamp the
  // database wrote; read back, it is another one. Nor is year 0000, which
  // JavaScript reads and the database cannot (its cast would fail the save).
  return !Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 1 && d.toISOString().slice(0, 19) === v.slice(0, 19);
}

/** Whether the request asks to be told versions (`versions=1`). */
const wantsVersions = req => Boolean(req && req.query && req.query.versions === '1');

/**
 * The version a save of `key` was read at, from its body:
 *   { base: '<version>' }  sent, on a versioned key
 *   { base: null }         none sent (on a versioned key, a whole save only
 *                          makes the record: createOnly), or a key that
 *                          carries no version
 *   { error }              a base that is not a version as handed out, or
 *                          `baseUpdatedAt` on a versioned key (400)
 */
function readBase(body, key) {
  const b = body && typeof body === 'object' ? body : {};
  if (!isVersionedKey(key)) return { base: null };
  // The millisecond check a few callers send for other keys is a read of its
  // own: on these keys the version is checked in the write's statement.
  if (b.baseUpdatedAt !== undefined && b.baseUpdatedAt !== null) return { error: SEND_BASE_VERSION };
  if (b.baseVersion === undefined || b.baseVersion === null) return { base: null };
  if (!isVersion(b.baseVersion)) {
    return { error: '`baseVersion` must be a version as read with versions=1 (for example 2026-12-19T17:04:44.113377Z).' };
  }
  return { base: b.baseVersion };
}
// What a save of a versioned key that sends `baseUpdatedAt` is told (400),
// and a partial update or a bid line that sends no `baseVersion`.
const SEND_BASE_VERSION = 'Send baseVersion for this key: the version a read with versions=1 hands out. baseUpdatedAt is not taken for it.';
const NEEDS_BASE_VERSION = 'Send baseVersion for this key: the version a read with versions=1 hands out. A change to a record that is there names the version it was read at.';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// `value->>'k'` with COALESCE(..., ''): a string as it is, anything else as
// its JSON text, missing or null as ''.
const jsonText = (rec, k) => {
  if (!isObj(rec) || rec[k] === undefined || rec[k] === null) return '';
  return typeof rec[k] === 'string' ? rec[k] : JSON.stringify(rec[k]);
};

/** What a whole save carries of the archive, as api/data/[key].js weighs it. */
function archiveOf(sent) {
  const o = sent && typeof sent === 'object' ? sent : {};
  return { archived: o.archived === true, archivedAt: String(o.archivedAt || ''), restoredAt: String(o.restoredAt || '') };
}

/**
 * Whether the stored record `cur` refuses a save under the archive rules,
 * and in which words: null, 'archived' (it is archived) or 'restored' (it was
 * restored since). `archive` is one of
 *   { whole: archiveOf(sent) }  a whole save on a version. Written only:
 *                               archived, as a new archive of a record that is
 *                               not archived (the last restore the record's);
 *                               or not archived, under the record's own archive
 *                               name (an edit, or the restore itself). So over
 *                               an archived record a whole save lands only as
 *                               its restore. A save that names no version
 *                               makes a record only, and is weighed the same
 *                               where there is one.
 *   { merge: archivedAs }       a partial update: into a record not archived,
 *                               or into the archive it names
 *   { line: true }              a bid line: into a record not archived
 * The same conditions the statements hold, restated: where the two read a
 * record differently, the miss is answered `Refused` (missAnswer).
 */
function archiveRefusal(cur, archive) {
  if (!archive || !isObj(cur)) return null;
  const archived = cur.archived === true;
  const said = archived ? 'archived' : 'restored';
  if (archive.whole) {
    const a = archive.whole;
    const name = jsonText(cur, 'archivedAt');
    const ok = a.archived
      ? !archived && name !== a.archivedAt && jsonText(cur, 'restoredAt') === a.restoredAt
      : name === a.archivedAt;
    return ok ? null : said;
  }
  if (Object.prototype.hasOwnProperty.call(archive, 'merge')) {
    const as = archive.merge;
    if (archived) return as == null || jsonText(cur, 'archivedAt') !== as ? 'archived' : null;
    return as != null ? 'restored' : null;
  }
  if (archive.line) return archived ? 'archived' : null;
  return null;
}

/**
 * What a whole save would do to the archive of the stored record `cur` were
 * it written under the archive rules (archiveRefusal lets it through):
 * 'archive' (a record not archived, archived), 'restore' (an archived record
 * brought back under its own archive's name), or null — an edit of the
 * record as it stands, or a save those rules refuse already (a copy from
 * before an archive or a restore, which is told so: 409 Archived), never
 * this. `whole` is archiveOf(sent).
 */
function archiveChange(cur, whole) {
  if (!whole || !isObj(cur)) return null;
  const archived = cur.archived === true;
  const name = jsonText(cur, 'archivedAt');
  if (whole.archived) return !archived && name !== whole.archivedAt && jsonText(cur, 'restoredAt') === whole.restoredAt ? 'archive' : null;
  return archived && name === whole.archivedAt ? 'restore' : null;
}

// The division of a job record's key, for the words below.
const JOB_DIVISION_RE = /^fct_(paving|kiewit|mansio)_project_/;
const DIVISION_NAME = Object.freeze({ turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree', mansio: 'Kiewit Mansio' });
/**
 * What a login that may not archive or restore a job (api/data/[key].js
 * mayArchiveJob) is told where its save would have (archiveChange): 403.
 * Turf archives and restores at level 3 and admin, on Archive Job and
 * Restore; the other job divisions' pages keep no archive at any level.
 */
function archiveLevelBody(key, change) {
  const m = JOB_DIVISION_RE.exec(String(key || ''));
  const d = m ? m[1] : 'turf';
  const doing = change === 'restore' ? 'Restoring an archived job' : 'Archiving a job';
  const why = d === 'turf'
    ? `in ${DIVISION_NAME.turf} a job is ${change === 'restore' ? 'restored' : 'archived'} by level 3 and admin only`
    : `${DIVISION_NAME[d]} keeps no job archive`;
  return { error: 'Refused', detail: `${doing} is not something your login can do here: ${why}, so this was not saved.` };
}

// ── What the caller is told ─────────────────────────────────────────────
// Deleted and Archived in the words a save on no version is told
// (api/data/[key].js jobDeleted and jobRefused, api/bid-items.js).
const DELETED = Object.freeze({
  error: 'Deleted',
  detail: 'This job was deleted, so it was not saved. Reload the page to see the current jobs.',
});
const ARCHIVED = Object.freeze({
  archived: Object.freeze({
    error: 'Archived',
    detail: 'This job was archived, so it was not saved. Reload the page to see the current jobs.',
  }),
  restored: Object.freeze({
    error: 'Archived',
    detail: 'This job was restored from the archive since this page read it, so it was not saved. Reload the page, then make the change again.',
  }),
});
// Changed since it was read. No record and no stamp in it, so it carries no
// money at any level: the caller reads the record again, as it may read it.
function conflictBody(key) {
  const detail = isScheduleKey(key)
    ? 'This construction schedule was changed by someone else since this page read it, so this save was not written.'
    : isBonusKey(key)
      ? 'The bonus settings were changed by someone else since this page read them, so this save was not written.'
      : 'This job was changed by someone else since this page read it, so this save was not written.';
  return { error: 'Conflict', detail };
}
// Not written, though nothing was saved since it was read: a condition the
// read does not show refused it. Sent again it would be refused again.
const REFUSED = Object.freeze({
  error: 'Refused',
  detail: 'This change could not be saved. Reload the page, then make the change again.',
});

/**
 * What a save on `base` meets in `row` ({ exists, value, version }: the
 * record read with its version): null where it is still at `base` and
 * nothing refuses it, else one of 'missing' (no row), 'deleted' (a job's
 * stored null), 'archived' / 'restored' (archiveRefusal, before the version:
 * a copy from before an archive is told so at once, not sent round a read),
 * 'archive-level' / 'restore-level' (a whole save on a version that would
 * archive or restore the job, by a login that may not: `archive.mayChange`
 * false; told so at once too, whatever the version), or 'conflict' (another
 * version). `key` is the key saved (company prefix off).
 */
function weigh(row, { base, key, archive, nulled }) {
  if (!row || !row.exists) return 'missing';
  const job = isJobRecordKey(key);
  // A stored null is a job's delete; of another key, a value like any other,
  // unless the caller answers it itself (`nulled`).
  if ((job || nulled) && (row.value === null || row.value === undefined)) return 'deleted';
  if (job) { const why = archiveRefusal(row.value, archive); if (why) return why; }
  // A save that names no version makes a record only, and so never archives
  // or restores one: answered as before.
  if (job && base !== null && base !== undefined && archive && archive.whole && archive.mayChange === false) {
    const change = archiveChange(row.value, archive.whole);
    if (change) return `${change}-level`;
  }
  return row.version === base ? null : 'conflict';
}

/**
 * Answer `what` (weigh's, or 'refused'). `missing` and `nulled` answer no
 * row and a stored null where a caller says otherwise; by default a job's is
 * Deleted, and no row of any other key a Conflict (its version moved from
 * the base to none).
 */
function answer(res, what, { key, missing, nulled, who } = {}) {
  const job = isJobRecordKey(key);
  if (what === 'missing' && missing) return missing(res);
  if (what === 'deleted' && nulled) return nulled(res);
  if (what === 'missing' || what === 'deleted') return job ? res.status(409).json(DELETED) : res.status(409).json(conflictBody(key));
  if (what === 'archived' || what === 'restored') return res.status(409).json(ARCHIVED[what]);
  // A login that may not archive or restore a job (weigh): logged, with who
  // it was (`who`, the caller's words for it), and refused.
  if (what === 'archive-level' || what === 'restore-level') {
    const change = what === 'archive-level' ? 'archive' : 'restore';
    console.warn(`[data] refused ${change === 'archive' ? 'an archive' : 'a restore'} of ${key} by a job save: ${who || 'a login'} may not ${change} a job there`);
    return res.status(403).json(archiveLevelBody(key, change));
  }
  if (what === 'conflict') return res.status(409).json(conflictBody(key));
  return res.status(409).json(REFUSED);
}

/**
 * Before a write on a version: answers, and returns true, where the save
 * cannot go on (weigh); false where it is still at its base.
 */
function refuseOnBase(res, row, opts) {
  const what = weigh(row, opts);
  if (what === null) return false;
  answer(res, what, opts);
  return true;
}

/**
 * Before a save that names no version, which only makes a record: answers,
 * and returns true, where the record is there already (weighed as above:
 * Deleted, Archived, then Conflict, for its version is not the none the
 * save names); false where there is none, and the save may make it.
 */
function refuseCreate(res, row, opts) {
  if (!row || !row.exists) return false;
  answer(res, weigh(row, Object.assign({}, opts, { base: null })) || 'conflict', opts);
  return true;
}

/** A read of a record with its version (rows of `value, <VERSION_SQL> AS version`) as { exists, value, version }. */
const rowOf = rows => (rows && rows.length
  ? { exists: true, value: rows[0].value, version: rows[0].version }
  : { exists: false, value: null, version: null });

/** The record as stored, with its version: { exists, value, version }. */
async function readVersioned(sql, scopedKey) {
  return rowOf(await sql`
    SELECT value, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS version
    FROM app_data WHERE key = ${scopedKey}
  `);
}

/**
 * The answer to a write on a version that wrote nothing: the record read
 * again and weighed (weigh), in this order: gone (Deleted, or the caller's
 * own answer), archived or restored since, another version (Conflict); and
 * where the version is still the base, `Refused` — a condition the read does
 * not show refused it, and a Conflict would send the caller round a read
 * for nothing.
 */
async function missAnswer(sql, scopedKey, res, opts) {
  const row = await readVersioned(sql, scopedKey);
  return answer(res, weigh(row, opts) || 'refused', opts);
}

/** The answer to a save that met another version (for a caller that weighs it itself). */
const answerConflict = (res, key) => res.status(409).json(conflictBody(key));

module.exports = {
  VERSIONED_KEY_RES, isVersionedKey, isJobRecordKey, isScheduleKey, isBonusKey,
  VERSION_SQL, STAMP_SQL, AGE_SQL, CREATE_STAMP_SQL, isVersion, wantsVersions, readBase,
  SEND_BASE_VERSION, NEEDS_BASE_VERSION,
  archiveOf, archiveRefusal, archiveChange, archiveLevelBody, weigh, refuseOnBase, refuseCreate, rowOf, readVersioned, missAnswer, answerConflict,
  DELETED, ARCHIVED, REFUSED, conflictBody,
};
