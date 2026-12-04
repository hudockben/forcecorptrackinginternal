'use strict';
/*
 * scripts/recover-turf-job-records-2026-12.js
 *
 * RECORD OF A RESTORE THAT HAS BEEN DONE. Do not run it again as it stands.
 *
 * On 4 December 2026, 09:52:31-09:52:53 UTC, one browser tab that had been open
 * for about a week saved its old copy of 127 Turf job records over the stored
 * ones. 64 of them lost what people had entered since (contract amounts, bid
 * lines, invoiced figures); the other 63 were re-saved with the same content.
 * This script put them back on the live database at 20:01:45 UTC the same day:
 * 127 job records, 127 projects rows, 1,472 bid_items rows, the 4 daily_tracking
 * rows the overwrite had created removed, and the job index's order and stamp.
 * Afterwards every one of those rows equalled the 09:52:00 copy, and no job had
 * been saved in between. The job pages' build number was raised to 2 straight
 * after (api/lib/page-rev.js), so a tab still holding a copy from before the
 * restore cannot save it back.
 *
 * <good> and <damaged> were two point-in-time copies of the live database (Neon
 * branches of `production` at 09:52:00 and 09:54:00 UTC). Neon keeps 24 hours of
 * history on that project, so such copies have to be made the same day. The
 * numbers under EXPECT are that day's: the script stops if comparing the two
 * copies gives anything else.
 *
 * Kept as the record of what was run, and as the pattern for another time:
 * compare a copy from just before the damage with one from just after to get
 * exactly the rows that changed, put each back only where it is still the
 * damaged version, all in one transaction, then compare again. Rehearse on a
 * fresh copy of the live database first (--rehearse-failure shows that a
 * failure undoes everything).
 *
 *   node scripts/recover-turf-job-records-2026-12.js --source <good> --damaged <damaged> --target <db>
 *        [--apply] [--skip-changed] [--report file.json] [--rehearse-failure]
 *
 *   <good>     the database as it stood at 09:52:00 UTC (just before the overwrite)
 *   <damaged>  the database as it stood at 09:54:00 UTC (just after it)
 *   <db>       the database to restore
 *   Each is the path of a file holding a connection string, or a postgres:// URL
 *   of a database on localhost (for practice runs). Never commit such a file.
 *   A database that is not on localhost is reached through Neon's HTTP driver.
 *
 * Without --apply nothing is written: it reports what it would do.
 *
 * What it does, in ONE transaction that either does all of it or none:
 *   1. app_data: each job record the overwrite changed gets its 09:52:00 value
 *      back, only where the stored value is still the overwritten one.
 *   2. projects, bid_items: each row the overwrite changed gets its 09:52:00
 *      content back, only where the stored row is still the overwritten one.
 *   3. daily_tracking: the rows the overwrite created are deleted, only where
 *      they are unchanged.
 *   4. The job index: its _ts stamp is moved, which makes every open page read
 *      the jobs again at its next poll. The overwrite also changed the ORDER of
 *      the list (not which jobs are on it): where the list still holds the same
 *      jobs as at 09:52:00, that order is put back too. Where it does not (a
 *      job made or removed since), only the stamp moves.
 *   5. Still inside the transaction: every row above is compared with the
 *      09:52:00 copy again. Any difference raises an error, which undoes it all.
 *
 * Every value travels as text and is cast back by the database, so no number
 * or JSON value is re-encoded on the way. A row is "the same" when the md5 of
 * its text form is the same.
 */
const fs = require('fs');

const JOB_PREFIX = 'FORCECORP:fct_project_';
const INDEX_KEY = 'FORCECORP:fct_projects_index';
// What the overwrite changed, established by comparing all 76 tables row by row.
const EXPECT = { jobs: 127, projects: 127, bid_items: 1472, daily: 4 };
const MIRRORS = ['projects', 'bid_items'];

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i > -1 ? args[i + 1] : dflt; };
const flag = name => args.includes(name);
const SRC = opt('--source'), DMG = opt('--damaged'), TGT = opt('--target');
const APPLY = flag('--apply'), SKIP_CHANGED = flag('--skip-changed');
const REPORT = opt('--report', null);
// For the rehearsal only: makes the transaction fail after its writes, to show that a failure undoes everything.
const FORCE_FAIL = flag('--rehearse-failure');
if (!SRC || !DMG || !TGT) { console.error('usage: node scripts/recover-turf-job-records-2026-12.js --source <good> --damaged <damaged> --target <db> [--apply] [--skip-changed] [--report file.json]'); process.exit(2); }

const ident = s => '"' + String(s).replace(/"/g, '""') + '"';

function connect(spec, label) {
  let uri, u;
  try { uri = /^\s*postgres(ql)?:\/\//i.test(spec) ? spec.trim() : fs.readFileSync(spec, 'utf8').trim(); u = new URL(uri); }
  catch (_) { throw new Error(`[${label}] the connection string could not be read (a file holding one, or a postgres:// URL, is expected).`); }
  const pw = decodeURIComponent(u.password || '') || '\u0000';
  const scrub = s => String(s).split(pw).join('***').split(encodeURIComponent(pw)).join('***').replace(/postgres(ql)?:\/\/[^\s"']+/g, 'postgresql://***');
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  // Which database this is, without anything secret: the first label of the host, and the database name.
  const where = (local ? 'localhost' : u.hostname.split('.')[0]) + u.pathname;
  let tx;
  if (local) {
    const { Client } = require('pg');
    tx = async (stmts, o = {}) => {
      const c = new Client({ connectionString: uri });
      await c.connect();
      try {
        await c.query(o.readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
        const out = [];
        for (const s of stmts) out.push((await c.query({ text: s.text, values: s.params || [] })).rows);
        await c.query('COMMIT');
        return out;
      } catch (e) { try { await c.query('ROLLBACK'); } catch (_) {} throw e; } finally { await c.end(); }
    };
  } else {
    const { neon } = require('@neondatabase/serverless');
    let sql;
    try { sql = neon(uri, { fullResults: true }); } catch (_) { throw new Error(`[${label}] the connection string is not one the driver accepts.`); }
    tx = async (stmts, o = {}) => {
      const res = await sql.transaction(stmts.map(s => sql(s.text, s.params || [])),
        o.readOnly ? { readOnly: true, isolationLevel: 'RepeatableRead' } : { isolationLevel: 'ReadCommitted' });
      return res.map(r => r.rows);
    };
  }
  const wrap = async (stmts, o) => { try { return await tx(stmts, o); } catch (e) { const err = new Error(`[${label}] ` + scrub(e && e.message || e)); err.pg = e; throw err; } };
  return { label, where, local, read: stmts => wrap(stmts, { readOnly: true }), write: stmts => wrap(stmts, {}) };
}

const J = v => JSON.stringify(v);
const IDS = 'SELECT jsonb_array_elements_text($1::jsonb)';   // a list handed over as JSON text: no driver array encoding
const H_JOBS = `SELECT key AS k, md5(value::text) AS h FROM app_data WHERE left(key, ${JOB_PREFIX.length}) = '${JOB_PREFIX}'`;
const H_ROWS = t => `SELECT t.id::text AS k, md5(t::text) AS h FROM ${ident(t)} t`;
const mapOf = rows => { const m = new Map(); for (const r of rows) m.set(r.k, r.h); return m; };
function compare(a, b) {           // a = good, b = damaged
  const gone = [], added = [], changed = [];
  for (const [k, h] of a) { if (!b.has(k)) gone.push(k); else if (b.get(k) !== h) changed.push(k); }
  for (const k of b.keys()) if (!a.has(k)) added.push(k);
  return { gone, added, changed };
}
const noUri = s => String(s).replace(/postgres(ql)?:\/\/\S+/gi, 'postgresql://***');
const die = msg => { console.error('\nSTOPPED: ' + noUri(msg) + '\nNothing was written.'); process.exit(1); };
const chunks = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };

(async () => {
  const src = connect(SRC, 'good copy'), dmg = connect(DMG, 'damaged copy'), tgt = connect(TGT, 'target');
  console.log(`good copy    : ${src.where}`);
  console.log(`damaged copy : ${dmg.where}`);
  console.log(`target       : ${tgt.where}   ${APPLY ? '** WILL BE WRITTEN **' : '(look only: nothing is written without --apply)'}`);
  if (src.where === tgt.where || dmg.where === tgt.where) die('the target is the same database as one of the copies.');

  // ── 1. What the overwrite changed: the good copy against the damaged one ──
  const tables = ['daily_tracking', ...MIRRORS];
  const hashStmts = [{ text: H_JOBS }, ...tables.map(t => ({ text: H_ROWS(t) }))];
  const [sh, dh] = await Promise.all([src.read(hashStmts), dmg.read(hashStmts)]);
  const good = { app_data: mapOf(sh[0]) }, bad = { app_data: mapOf(dh[0]) };
  tables.forEach((t, i) => { good[t] = mapOf(sh[i + 1]); bad[t] = mapOf(dh[i + 1]); });
  const fp = {};
  for (const t of ['app_data', ...tables]) fp[t] = compare(good[t], bad[t]);
  console.log('\nWhat the overwrite changed (good copy against damaged copy):');
  for (const t of ['app_data', ...MIRRORS, 'daily_tracking'])
    console.log(`  ${t.padEnd(15)} changed ${String(fp[t].changed.length).padStart(5)}   new ${String(fp[t].added.length).padStart(3)}   gone ${String(fp[t].gone.length).padStart(3)}`);
  const shape = [
    ['app_data', EXPECT.jobs, 0, 0], ['projects', EXPECT.projects, 0, 0], ['bid_items', EXPECT.bid_items, 0, 0], ['daily_tracking', 0, EXPECT.daily, 0],
  ];
  for (const [t, c, a, g] of shape) {
    if (fp[t].changed.length !== c || fp[t].added.length !== a || fp[t].gone.length !== g)
      die(`${t}: expected ${c} changed, ${a} new, ${g} gone between the two copies. These are not the copies this was written for.`);
  }
  const jobKeys = fp.app_data.changed.slice().sort();
  const jobIds = new Set(jobKeys.map(k => k.slice(JOB_PREFIX.length)));
  const strayIds = fp.daily_tracking.added.slice().sort();

  // ── 2. The good content of those rows, as text ──
  const cat = (await tgt.read([{ text: `
    SELECT c.relname AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS typ, a.attgenerated AS gen,
           EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)) AS is_pk
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE n.nspname = 'public' AND c.relname = ANY(ARRAY['projects','bid_items']) ORDER BY c.relname, a.attnum` }]))[0];
  const cols = {};
  for (const t of MIRRORS) {
    cols[t] = cat.filter(r => r.tbl === t);
    const pk = cols[t].filter(r => r.is_pk).map(r => r.col);
    if (pk.length !== 1 || pk[0] !== 'id') die(`${t}: the primary key is not the single column "id".`);
    if (cols[t].some(r => r.gen)) die(`${t}: has a generated column; this does not handle one.`);
    if (cols[t].some(r => r.col.startsWith('__'))) die(`${t}: a column name starts with "__".`);
  }
  const goodJobs = [];
  for (const part of chunks(jobKeys, 30)) {
    const [rows] = await src.read([{ text: `SELECT key, value::text AS value_text, md5(value::text) AS good_hash FROM app_data WHERE key IN (${IDS})`, params: [J(part)] }]);
    goodJobs.push(...rows);
  }
  if (goodJobs.length !== jobKeys.length) die('could not read every job record from the good copy.');
  for (const r of goodJobs) {
    if (r.good_hash !== good.app_data.get(r.key)) die(`the good copy changed while it was being read (${r.key}).`);
    r.damaged_hash = bad.app_data.get(r.key);
  }
  const goodRows = {};
  for (const t of MIRRORS) {
    goodRows[t] = [];
    const sel = cols[t].map(c => `t.${ident(c.col)}::text AS ${ident(c.col)}`).join(', ');
    for (const part of chunks(fp[t].changed, 300)) {
      const [rows] = await src.read([{ text: `SELECT ${sel}, md5(t::text) AS __good_hash FROM ${ident(t)} t WHERE t.id IN (${IDS})`, params: [J(part)] }]);
      goodRows[t].push(...rows);
    }
    if (goodRows[t].length !== fp[t].changed.length) die(`could not read every ${t} row from the good copy.`);
    for (const r of goodRows[t]) {
      if (r.__good_hash !== good[t].get(r.id)) die(`the good copy changed while it was being read (${t} ${r.id}).`);
      r.__damaged_hash = bad[t].get(r.id);
    }
  }
  // The job index as it stood at 09:52:00, for the order of its list.
  const IDX_SETS = `md5(coalesce((SELECT string_agg(x, ',' ORDER BY x) FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(value->'ids') = 'array' THEN value->'ids' ELSE '[]'::jsonb END) x), '')
        || '|' || coalesce((SELECT string_agg(x, ',' ORDER BY x) FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(value->'archived') = 'array' THEN value->'archived' ELSE '[]'::jsonb END) x), ''))`;
  const [[goodIndex]] = await src.read([{ text: `SELECT value::text AS value_text, md5((value - '_ts')::text) AS rest, ${IDX_SETS} AS sets, jsonb_typeof(value) AS typ FROM app_data WHERE key = $1`, params: [INDEX_KEY] }]);
  if (!goodIndex || goodIndex.typ !== 'object') die('the good copy has no job index.');

  // Which job each mirror row belongs to (the same in both copies, or this stops).
  const jobOfRow = { projects: new Map(), bid_items: new Map() };
  for (const r of goodRows.projects) jobOfRow.projects.set(r.id, r.id);
  for (const r of goodRows.bid_items) jobOfRow.bid_items.set(r.id, r.project_id);
  for (const t of MIRRORS) for (const j of jobOfRow[t].values()) if (!jobIds.has(j)) die(`${t}: a changed row belongs to job ${j}, whose record the overwrite did not change.`);

  // ── 3. The target as it stands ──
  const classify = async () => {
    const res = await tgt.read([
      { text: `SELECT key AS k, md5(value::text) AS h, updated_at::text AS at FROM app_data WHERE key IN (${IDS})`, params: [J(jobKeys)] },
      ...MIRRORS.map(t => ({ text: `SELECT t.id::text AS k, md5(t::text) AS h FROM ${ident(t)} t WHERE t.id IN (${IDS})`, params: [J(fp[t].changed)] })),
      { text: `SELECT t.id::text AS k, md5(t::text) AS h FROM daily_tracking t WHERE t.id::text IN (${IDS})`, params: [J(strayIds)] },
      { text: `SELECT value->>'_ts' AS ts, jsonb_typeof(value) AS typ, jsonb_array_length(value->'ids') AS ids, coalesce(jsonb_array_length(value->'archived'), 0) AS archived, md5((value - '_ts')::text) AS rest, ${IDX_SETS} AS sets, updated_at::text AS at FROM app_data WHERE key = $1`, params: [INDEX_KEY] },
      { text: `SELECT now()::text AS db_now, (SELECT max(updated_at)::text FROM app_data WHERE left(key, ${JOB_PREFIX.length}) = '${JOB_PREFIX}') AS newest_job_save` },
    ]);
    const state = { app_data: {}, projects: {}, bid_items: {}, daily_tracking: {} };
    const put = (t, keys, rows, g, b) => {
      const m = mapOf(rows);
      for (const k of keys) {
        const h = m.get(k);
        state[t][k] = h === undefined ? 'missing' : h === b.get(k) ? 'damaged' : (g && h === g.get(k)) ? 'good' : 'other';
      }
    };
    put('app_data', jobKeys, res[0], good.app_data, bad.app_data);
    MIRRORS.forEach((t, i) => put(t, fp[t].changed, res[1 + i], good[t], bad[t]));
    put('daily_tracking', strayIds, res[1 + MIRRORS.length], null, bad.daily_tracking);
    return { state, index: res[2 + MIRRORS.length][0] || null, clock: res[3 + MIRRORS.length][0] };
  };
  const tally = st => { const n = { damaged: 0, good: 0, other: 0, missing: 0 }; for (const v of Object.values(st)) n[v]++; return n; };
  const show = (title, c) => {
    console.log(`\n${title}   (database clock ${c.clock.db_now}; newest job save ${c.clock.newest_job_save})`);
    console.log('                    still overwritten   already good   changed since   not there');
    for (const t of ['app_data', ...MIRRORS, 'daily_tracking']) {
      const n = tally(c.state[t]);
      console.log(`  ${t.padEnd(15)} ${String(n.damaged).padStart(17)} ${String(n.good).padStart(14)} ${String(n.other).padStart(15)} ${String(n.missing).padStart(11)}`);
    }
    console.log(`  job index: ${c.index ? `${c.index.ids} jobs + ${c.index.archived} archived, stamp ${c.index.ts}, saved ${c.index.at}; `
      + (c.index.rest === goodIndex.rest ? 'list and order as at 09:52:00' : c.index.sets === goodIndex.sets ? 'same jobs as at 09:52:00, in another order' : 'NOT the same jobs as at 09:52:00') : 'NOT THERE'}`);
  };
  const before = await classify();
  show('The target now', before);
  if (!before.index || before.index.typ !== 'object') die('the job index is missing or is not an object.');

  // Jobs to leave alone: any whose record, or any of whose mirror rows, was changed by someone since the overwrite.
  const skipJobs = new Set();
  for (const k of jobKeys) if (before.state.app_data[k] === 'other' || before.state.app_data[k] === 'missing') skipJobs.add(k.slice(JOB_PREFIX.length));
  for (const t of MIRRORS) for (const k of fp[t].changed) if (before.state[t][k] === 'other' || before.state[t][k] === 'missing') skipJobs.add(jobOfRow[t].get(k));
  if (skipJobs.size) {
    console.log(`\n${skipJobs.size} job(s) were changed by someone since the overwrite (or a row of theirs is gone):`);
    for (const j of [...skipJobs].sort()) console.log('  ' + j);
    if (!SKIP_CHANGED) die('these need a look first. With --skip-changed they are left exactly as they are and the rest is restored.');
  }
  const doJobs = goodJobs.filter(r => !skipJobs.has(r.key.slice(JOB_PREFIX.length)));
  const doRows = {};
  for (const t of MIRRORS) doRows[t] = goodRows[t].filter(r => !skipJobs.has(jobOfRow[t].get(r.id)));
  const strays = strayIds.filter(k => before.state.daily_tracking[k] === 'damaged').map(k => ({ id: k, __damaged_hash: bad.daily_tracking.get(k) }));
  const strayChanged = strayIds.filter(k => before.state.daily_tracking[k] === 'other');
  if (strayChanged.length) {
    console.log(`\n${strayChanged.length} of the daily entries the overwrite created were changed since: ${strayChanged.join(', ')}`);
    if (!SKIP_CHANGED) die('these need a look first. With --skip-changed they are left as they are.');
  }
  const todo = {
    jobs: doJobs.filter(r => before.state.app_data[r.key] === 'damaged').length,
    projects: doRows.projects.filter(r => before.state.projects[r.id] === 'damaged').length,
    bid_items: doRows.bid_items.filter(r => before.state.bid_items[r.id] === 'damaged').length,
    daily: strays.length,
  };
  // The list's order goes back only where it still holds the same jobs.
  const orderBack = before.index.sets === goodIndex.sets && before.index.rest !== goodIndex.rest;
  console.log(`\nTo do: put back ${todo.jobs} job record(s), ${todo.projects} projects row(s), ${todo.bid_items} bid_items row(s); delete ${todo.daily} daily entr${todo.daily === 1 ? 'y' : 'ies'}; `
    + `move the job index's stamp` + (orderBack ? ' and put its list back in the order of 09:52:00.' : before.index.rest === goodIndex.rest ? ' (its list is already as at 09:52:00).' : ' ONLY (its list no longer holds the same jobs as at 09:52:00: left as it is).'));
  const bytes = Buffer.byteLength(J(doJobs)) + Buffer.byteLength(J(doRows.projects)) + Buffer.byteLength(J(doRows.bid_items));
  console.log(`(${(bytes / 1024).toFixed(0)} KB to send)`);

  const report = { when: new Date().toISOString(), target: tgt.where, source: src.where, damaged: dmg.where, applied: false, expect: EXPECT, todo, orderBack,
    footprint: { jobKeys, projects: fp.projects.changed, bid_items: fp.bid_items.changed, strayDaily: strayIds }, skippedJobs: [...skipJobs].sort(), strayChanged,
    before: { tallies: Object.fromEntries(Object.entries(before.state).map(([t, st]) => [t, tally(st)])), index: before.index, clock: before.clock } };
  const save = () => { if (REPORT) fs.writeFileSync(REPORT, JSON.stringify(report, null, 1), { mode: 0o600 }); };

  if (!APPLY) { save(); console.log('\nLook only: nothing was written. Add --apply to do it.'); return; }
  // Said at every ending: what was left as it is. A run that leaves something is not a finished restore.
  const leftAsIs = () => {
    if (!skipJobs.size && !strayChanged.length) return false;
    console.log(`\nNOT COMPLETE: ${skipJobs.size} job(s) changed since the overwrite were left exactly as they are (record and table rows): ${[...skipJobs].sort().join(', ') || 'none'}`
      + (strayChanged.length ? `; ${strayChanged.length} daily entr${strayChanged.length === 1 ? 'y' : 'ies'} left: ${strayChanged.join(', ')}` : '') + '. They have to be put right by hand.');
    return true;
  };
  if (!todo.jobs && !todo.projects && !todo.bid_items && !todo.daily && !orderBack) {
    save();
    console.log('\nNothing left to do' + (skipJobs.size || strayChanged.length ? ' for the rest.' : ': the target already holds the good rows.'));
    if (leftAsIs()) process.exit(3);
    return;
  }

  // ── 4. The write: one transaction ──
  const setList = t => cols[t].filter(c => !c.is_pk).map(c => `${ident(c.col)} = s.${ident(c.col)}::${c.typ}`).join(', ');
  const recDef = t => ['__damaged_hash text', ...cols[t].map(c => `${ident(c.col)} text`)].join(', ');
  const writeSql = `
WITH j_src AS (
  SELECT s.key, s.value_text, s.damaged_hash FROM jsonb_to_recordset($1::jsonb) AS s(key text, value_text text, damaged_hash text)
), j_upd AS (
  UPDATE app_data a SET value = s.value_text::jsonb, updated_at = now()
    FROM j_src s WHERE a.key = s.key AND md5(a.value::text) = s.damaged_hash
  RETURNING a.key
), p_src AS (
  SELECT * FROM jsonb_to_recordset($2::jsonb) AS s(${recDef('projects')})
), p_upd AS (
  UPDATE projects t SET ${setList('projects')}
    FROM p_src s WHERE t.id = s.id AND md5(t::text) = s.__damaged_hash
  RETURNING t.id
), b_src AS (
  SELECT * FROM jsonb_to_recordset($3::jsonb) AS s(${recDef('bid_items')})
), b_upd AS (
  UPDATE bid_items t SET ${setList('bid_items')}
    FROM b_src s WHERE t.id = s.id AND md5(t::text) = s.__damaged_hash
  RETURNING t.id
), d_del AS (
  DELETE FROM daily_tracking t USING jsonb_to_recordset($4::jsonb) AS s(id text, __damaged_hash text)
   WHERE t.id::text = s.id AND md5(t::text) = s.__damaged_hash
  RETURNING t.id
), i_upd AS (
  -- $10: put the list's order back ($11 = the index as at 09:52:00), allowed only while the stored list is the one looked at ($12).
  UPDATE app_data a SET value = jsonb_set(CASE WHEN $10::boolean THEN $11::jsonb ELSE a.value END, '{_ts}', to_jsonb(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)), updated_at = now()
   WHERE a.key = $5 AND jsonb_typeof(a.value) = 'object' AND md5((a.value - '_ts')::text) = $12
  RETURNING a.key
), n AS (
  SELECT (SELECT count(*) FROM j_upd)::int AS jobs, (SELECT count(*) FROM p_upd)::int AS projects, (SELECT count(*) FROM b_upd)::int AS bid_items,
         (SELECT count(*) FROM d_del)::int AS daily, (SELECT count(*) FROM i_upd)::int AS idx
)
SELECT jobs, projects, bid_items, daily, idx,
       CASE WHEN jobs = $6::int AND projects = $7::int AND bid_items = $8::int AND daily = $9::int AND idx = 1 THEN 'ok'
            ELSE CAST('RESTORE STOPPED AND UNDONE, counts differ: jobs ' || jobs || ' projects ' || projects || ' bid_items ' || bid_items || ' daily ' || daily || ' index ' || idx AS integer)::text
       END AS verdict
  FROM n`;
  // Only rows still overwritten are sent: one already good needs nothing, and is checked below with the rest.
  const sendJobs = doJobs.filter(r => before.state.app_data[r.key] === 'damaged').map(r => ({ key: r.key, value_text: r.value_text, damaged_hash: r.damaged_hash }));
  const sendRows = t => doRows[t].filter(r => before.state[t][r.id] === 'damaged').map(r => { const o = Object.assign({}, r); delete o.__good_hash; return o; });
  const checkSql = `
WITH j AS (SELECT s.k, s.h FROM jsonb_to_recordset($1::jsonb) AS s(k text, h text)),
     p AS (SELECT s.k, s.h FROM jsonb_to_recordset($2::jsonb) AS s(k text, h text)),
     b AS (SELECT s.k, s.h FROM jsonb_to_recordset($3::jsonb) AS s(k text, h text)),
     wrong AS (
       SELECT 'app_data ' || j.k AS w FROM j LEFT JOIN app_data a ON a.key = j.k WHERE a.key IS NULL OR md5(a.value::text) <> j.h
       UNION ALL SELECT 'projects ' || p.k FROM p LEFT JOIN projects t ON t.id = p.k WHERE t.id IS NULL OR md5(t::text) <> p.h
       UNION ALL SELECT 'bid_items ' || b.k FROM b LEFT JOIN bid_items t ON t.id = b.k WHERE t.id IS NULL OR md5(t::text) <> b.h
       UNION ALL SELECT 'daily_tracking ' || t.id FROM daily_tracking t WHERE t.id::text IN (SELECT jsonb_array_elements_text($4::jsonb))
       UNION ALL SELECT 'forced failure (rehearsal)' WHERE $5::boolean
       UNION ALL SELECT 'the job index' WHERE NOT EXISTS (SELECT 1 FROM app_data a WHERE a.key = $6 AND md5((a.value - '_ts')::text) = $7 AND (a.value->>'_ts') IS DISTINCT FROM $8)
     )
SELECT CASE WHEN (SELECT count(*) FROM wrong) = 0 THEN 'ok'
            ELSE CAST('RESTORE STOPPED AND UNDONE, ' || (SELECT count(*) FROM wrong) || ' row(s) not as in the good copy: ' || (SELECT string_agg(w, ', ') FROM (SELECT w FROM wrong ORDER BY w LIMIT 12) x) AS integer)::text
       END AS verdict,
       (SELECT count(*) FROM j)::int AS jobs_checked, (SELECT count(*) FROM p)::int AS projects_checked, (SELECT count(*) FROM b)::int AS bid_items_checked`;
  const stmts = [
    { text: `SELECT set_config('lock_timeout', '20s', true) AS lock_timeout, set_config('statement_timeout', '180s', true) AS statement_timeout` },
    { text: writeSql, params: [J(sendJobs), J(sendRows('projects')), J(sendRows('bid_items')), J(strays), INDEX_KEY, todo.jobs, todo.projects, todo.bid_items, todo.daily,
        orderBack, goodIndex.value_text, before.index.rest] },
    { text: checkSql, params: [
        J(doJobs.map(r => ({ k: r.key, h: r.good_hash }))), J(doRows.projects.map(r => ({ k: r.id, h: r.__good_hash }))),
        J(doRows.bid_items.map(r => ({ k: r.id, h: r.__good_hash }))), J(strays.map(s => s.id)), FORCE_FAIL,
        INDEX_KEY, orderBack ? goodIndex.rest : before.index.rest, before.index.ts] },
  ];
  console.log('\nWriting, in one transaction ...');
  let res;
  try { res = await tgt.write(stmts); }
  catch (e) {
    // An error the DATABASE raised carries its five-character code: the transaction was undone. Any other failure
    // (the connection cut, an error from something in between) says nothing about whether it committed.
    const code = e.pg && e.pg.code ? String(e.pg.code) : '';
    const fromDatabase = /^[0-9A-Z]{5}$/.test(code);
    report.error = e.message; report.errorFromDatabase = fromDatabase; report.outcome = fromDatabase ? 'undone' : 'unknown';
    save();
    if (fromDatabase) console.error(`\nThe database refused the transaction and undid all of it (error ${code}): ` + e.message);
    else console.error('\nThe request FAILED with no answer from the database: ' + e.message
      + '\nWHETHER THE TRANSACTION COMMITTED IS NOT KNOWN FROM THIS. It may have, or may still be running. The look below decides.');
    let after;
    try { after = await classify(); }
    catch (e2) { console.error('\nThe look afterwards failed too (' + e2.message + '). Run again WITHOUT --apply to see the state; running again is safe.'); process.exit(1); }
    show('The target after the failed attempt', after);
    const tallies = c => J([c.state.app_data, c.state.projects, c.state.bid_items, c.state.daily_tracking].map(tally));
    const asBefore = tallies(after) === tallies(before) && after.index.rest === before.index.rest && after.index.ts === before.index.ts;
    const n = { j: tally(after.state.app_data), p: tally(after.state.projects), b: tally(after.state.bid_items), d: tally(after.state.daily_tracking) };
    const landed = !n.j.damaged && !n.p.damaged && !n.b.damaged && !n.d.damaged && after.index.ts !== before.index.ts;
    report.after = { tallies: Object.fromEntries(Object.entries(after.state).map(([t, st]) => [t, tally(st)])), index: after.index, clock: after.clock };
    if (asBefore) console.error(fromDatabase ? '\nIt reads exactly as before: nothing was written.'
      : '\nIt reads exactly as before, FOR NOW. If the database is still working on it, it can still land: look again in a few minutes (run WITHOUT --apply) before doing anything else.');
    else if (landed) { report.outcome = 'committed'; report.applied = true; console.error('\nThe rows read as RESTORED: the transaction DID commit, only its answer was lost.'); }
    else console.error('\nThe state is neither as before nor fully restored: look at the table above, then run again WITHOUT --apply.');
    save();
    process.exit(landed ? 4 : 1);
  }
  console.log('  written: ' + J(res[1][0]));
  console.log('  checked inside the transaction: ' + J(res[2][0]));
  report.applied = true; report.outcome = 'committed'; report.written = res[1][0]; report.checked = res[2][0];
  save();

  // ── 5. The target afterwards ──
  let after;
  try { after = await classify(); }
  catch (e2) { console.error('\nThe transaction COMMITTED (see "written" above), but the look afterwards failed (' + e2.message + '). Run again WITHOUT --apply to see the state.'); process.exit(4); }
  show('The target afterwards', after);
  report.after = { tallies: Object.fromEntries(Object.entries(after.state).map(([t, st]) => [t, tally(st)])), index: after.index, clock: after.clock };
  save();
  const leftover = [];
  for (const r of doJobs) if (after.state.app_data[r.key] !== 'good') leftover.push('app_data ' + r.key + ' is ' + after.state.app_data[r.key]);
  for (const t of MIRRORS) for (const r of doRows[t]) if (after.state[t][r.id] !== 'good') leftover.push(`${t} ${r.id} is ${after.state[t][r.id]}`);
  for (const s of strays) if (after.state.daily_tracking[s.id] !== 'missing') leftover.push('daily_tracking ' + s.id + ' is still there');
  const wantRest = orderBack ? goodIndex.rest : before.index.rest;
  if (after.index.rest !== wantRest) leftover.push('the job index is not as it was written (someone may have saved it meanwhile: look)');
  if (after.index.ts === before.index.ts) leftover.push('the job index stamp did not move');
  if (leftover.length) {
    console.log('\nThe transaction COMMITTED, but the target does NOT read as it was written (a page may have saved over a row since):');
    leftover.slice(0, 30).forEach(l => console.log('  ' + l));
    process.exit(5);
  }
  console.log(`\nDone. ${res[1][0].jobs} job records, ${res[1][0].projects} projects rows and ${res[1][0].bid_items} bid_items rows are back as at 09:52:00; ${res[1][0].daily} stray daily entries deleted; index stamp ${before.index.ts} -> ${after.index.ts}${orderBack ? ', list back in the order of 09:52:00' : ''}.`);
  if (leftAsIs()) process.exit(3);
})().catch(e => { console.error('ERROR: ' + noUri(e && e.message || e)); process.exit(1); });
