'use strict';
/**
 * /api/equipment-rename — rename the company's machines from the equipment
 * register, in one pass (equipment-rename.html). Company admins only — the
 * Users tab's rule — and only in divisions they can open.
 *
 *   GET                       → { ok, divisions, later, lastBatchId, undoable, history, aliases }
 *                               (each history entry's `lists`: per division,
 *                               how many machines it installed, added, took off)
 *   POST { action:'preview', rows, divisions, keep }
 *                             → what the rename would do, and what stops it
 *   POST { action:'apply',   rows, divisions, keep, expectLastBatchId }
 *                             → the rename, in one transaction
 *   POST { action:'undo',    batchId }
 *                             → a rename renamed back: the newest one still
 *                               standing (`undoable`), so renames come off
 *                               newest first. A tie is undone the same way.
 *
 * Tying past hours to machines, job by job (job divisions only):
 *   POST { action:'ties' }    → { ok, lastBatchId, machines, divisions: { d: [names] } }:
 *                               each name entries carry that is not a register
 *                               machine, job by job, with the pick made and
 *                               the jobs tied already
 *   POST { action:'pick', division, name, k, job, to }
 *                             → one pick saved (no `to`: cleared); `k` is the
 *                               name's key as the read gave it
 *   POST { action:'applyTies', divisions, expectLastBatchId, picks }
 *                             → the picks applied as one tie batch: each job's
 *                               daily rows, Trucking-tab hauls and timesheets
 *                               under the name moved onto its machine.
 *                               `picks` are the picks the page shows
 *                               ([{ division, k, job, to }]): refused if the
 *                               saved picks differ (another admin's)
 *
 * `rows` are the register's rows as the page read them from the sheet (see
 * cleanRow in api/lib/equipment-rename.js for the fields). `divisions` are the
 * divisions to rename this time: one at a time is fine, and the rest of the
 * sheet waits. `expectLastBatchId` is the preview's `lastBatchId`: a rename
 * applies only over the state its preview was checked against, so two admins
 * renaming at once cannot cross.
 *
 * Applying the sheet to a division also installs it as the division's
 * equipment list (planInstall in the library): its machines go on, at their
 * internal rates, machines sold or retired come off, and so does each name on
 * the list that no row claims, unless `keep` ({ division: [names] }) keeps it.
 * Later saves of the list are kept to it; undo takes it back.
 *
 * Apply re-reads and re-checks everything itself; nothing the preview said is
 * trusted. Its answer counts what each place had renamed. Nothing is changed
 * unless all of it is.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess } = require('./lib/auth');
const R = require('./lib/equipment-rename');

/** The same rule as the Users tab: a company admin, or a platform admin. */
function isCompanyAdmin(payload) {
  return Boolean(payload && (payload.role === 'admin' || payload.isPlatformAdmin));
}

const HISTORY = 25;

function openDivisions(payload) {
  return R.DIVISION_KEYS.filter(d => hasDivisionAccess(payload, d));
}

// The divisions asked for, as far as this caller may rename them.
function chosenDivisions(body, payload) {
  const open = openDivisions(payload);
  const asked = Array.isArray(body.divisions) ? body.divisions.map(d => String(d).toLowerCase()) : open;
  const refused = asked.filter(d => R.DIVISIONS[d] && !open.includes(d));
  const chosen = R.DIVISION_KEYS.filter(d => asked.includes(d) && open.includes(d));
  return { chosen, refused };
}

const round = n => Math.round(n * 100) / 100;

/**
 * What the page shows: per sheet row, what each division's old name carries
 * and becomes; per division, the totals.
 */
function describe(chk, holding, divisions, maps) {
  const totals = {};
  for (const d of divisions) {
    totals[d] = { label: R.DIVISIONS[d].label, renames: 0, rows: 0, hours: 0, entries: 0, jobs: 0, planned: 0, other: 0 };
  }
  const rows = chk.rows.map(r => {
    const renames = [];
    for (const d of Object.keys(r.current)) {
      if (!R.DIVISIONS[d]) { renames.push({ division: d, label: R.LATER_DIVISIONS[d] || d, from: r.current[d], later: true }); continue; }
      if (!divisions.includes(d)) { renames.push({ division: d, label: R.DIVISIONS[d].label, from: r.current[d], notThisTime: true }); continue; }
      const ok = R.normName(r.current[d]);
      const e = holding[d].get(ok) || {};
      const changes = Object.prototype.hasOwnProperty.call(maps[d] || {}, ok);
      const item = {
        division: d, label: R.DIVISIONS[d].label, from: r.current[d], changes, carried: !!(r.carried && r.carried[d]), already: !!(r.already && r.already[d]),
        onList: !!e.onList, rows: e.rows || 0, hours: round(e.hours || 0), entries: e.entries || 0,
        jobs: e.jobs || 0, planned: (e.planned || 0) + (e.booked || 0), other: e.other || 0,
      };
      renames.push(item);
      if (changes) {
        const t = totals[d];
        t.renames++;
        for (const f of ['rows', 'hours', 'entries', 'jobs', 'planned', 'other']) t[f] += item[f];
      }
    }
    const on = R.installTargets(r, divisions, holding);
    return {
      sheetRow: r.sheetRow, newName: r.newName, vin: r.vin, renames,
      goesOn: on.map(d => R.DIVISIONS[d].label), gone: R.GONE_STATUS.test(r.status || ''),
      goesLater: R.installTargets(r, R.DIVISION_KEYS.filter(d => !divisions.includes(d)), holding).map(d => R.DIVISIONS[d].label),
      odometer: r.odometerMiles != null ? r.odometerMiles : null,
    };
  });
  for (const d of divisions) totals[d].hours = round(totals[d].hours);
  return { rows, totals };
}

// The names the admin keeps on each list: { division: [names] }, cleaned.
function keepFrom(body) {
  const out = {};
  const k = body && body.keep && typeof body.keep === 'object' && !Array.isArray(body.keep) ? body.keep : {};
  for (const d of R.DIVISION_KEYS) {
    if (!Array.isArray(k[d])) continue;
    out[d] = k[d].filter(n => typeof n === 'string' && n.trim()).slice(0, 5000).map(n => n.slice(0, 255));
  }
  return out;
}

// Where the sheet's machines go, said: those that go on no list (a home
// division this page does not reach, Dust or Trucking), and those that go
// only on divisions not applied this time.
function placement(rows, chosen, holding) {
  const nowhere = [], later = [];
  for (const r of rows) {
    if (!r.newName || r.tooLong || R.GONE_STATUS.test(r.status || '')) continue;
    if (R.installTargets(r, chosen, holding).length) continue;
    const any = R.installTargets(r, R.DIVISION_KEYS, holding);
    (any.length ? later : nowhere).push({ row: r.sheetRow, name: r.newName, home: r.homeDivision || '', divisions: any.map(d => R.DIVISIONS[d].label) });
  }
  return { nowhere, later };
}

// Read, check and plan a rename. Shared by preview and apply, so apply runs
// exactly what a preview of the same sheet would have shown.
async function plan(sql, co, body, payload) {
  const { chosen, refused } = chosenDivisions(body, payload);
  const { holding, aliased, fuelTrucks, lastBatchId, listValues, unitNames, rules } = await R.readHolding(sql, co);
  const chk = R.checkRegister(body.rows, holding, { unitNames });
  const fuel = R.checkFuelTrucks(chk.rows, fuelTrucks);
  const maps = R.mapsFor(chk.maps, chosen);
  const problems = R.messagesFor(chk.problems, chosen);
  if (!chosen.length) problems.unshift({ message: 'Pick at least one division to rename.' });
  for (const d of refused) problems.unshift({ message: `You do not have access to ${R.DIVISIONS[d].label}.` });
  const warnings = [...R.messagesFor(chk.warnings, chosen), ...fuel.warnings];
  const unclaimed = {};
  for (const d of chosen) if (chk.unclaimed[d]) unclaimed[d] = chk.unclaimed[d];
  const units = R.unitsFromRows(chk.rows);
  const shown = describe(chk, holding, chosen, maps);
  const install = R.planInstall(chk.rows, chosen, holding, listValues, maps, chk.unclaimed, keepFrom(body), rules);
  const placed = placement(chk.rows, chosen, holding);
  return { chosen, chk, maps, problems, warnings, unclaimed, units, fuel, lastBatchId, shown, install, placed, held: R.heldForScheduler(holding, aliased) };
}

// Run the statements as one transaction; answer the batch id and the counts.
async function run(sql, stmts) {
  const results = await sql.transaction(stmts.map(s => sql(s.text, s.params)));
  let batchId = null;
  const counts = {};
  stmts.forEach((s, i) => {
    const row = results[i] && results[i][0];
    if (s.label === 'batch') batchId = row ? String(row.n) : null;
    else if (!/\.backup$/.test(s.label) && !['lock', 'unchanged', 'undone'].includes(s.label) && row && Number.isFinite(Number(row.n))) {
      const n = Number(row.n);
      if (n) counts[s.label] = n;
    }
  });
  if (batchId) {
    try {
      await sql`UPDATE equipment_rename_batches SET counts = ${JSON.stringify(counts)}::jsonb WHERE id = ${batchId}::bigint`;
    } catch (err) {
      console.error('[equipment-rename] counts not stored:', err.message);
    }
  }
  return { batchId, counts };
}

function failure(res, err) {
  const msg = String((err && err.message) || err);
  if (/another rename landed/.test(msg)) {
    return res.status(409).json({ ok: false, stale: true, error: 'Another rename was applied since this one was checked. Check the sheet again before applying it.' });
  }
  if (/already undone/.test(msg)) {
    return res.status(409).json({ ok: false, stale: true, error: 'That rename was already undone.' });
  }
  if (/a list changed since it was checked/.test(msg)) {
    return res.status(409).json({ ok: false, stale: true, error: 'Someone saved an equipment list while this ran, so nothing was changed. Check the sheet again before applying it.' });
  }
  console.error('[equipment-rename]', msg);
  return res.status(500).json({ ok: false, error: `Nothing was changed: ${msg}` });
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });
  const payload = await requireAuth(req, res);
  if (!payload) return;
  if (!isCompanyAdmin(payload)) return res.status(403).json({ ok: false, error: 'Company admin access required' });
  const co = payload.companyCode;
  if (!co) return res.status(400).json({ ok: false, error: 'No company on this login' });
  res.setHeader('Cache-Control', 'no-store');

  const sql = neon(process.env.DATABASE_URL);
  const who = String(payload.username || payload.name || payload.email || payload.userId || '').slice(0, 120) || null;

  if (req.method === 'GET') {
    try {
      const batches = await sql`
        SELECT id::text AS id, kind, divisions, maps, counts, undoes::text AS undoes, undone_by::text AS undone_by,
               applied_by, applied_at, ties,
               (SELECT jsonb_object_agg(l.k, jsonb_build_object(
                         'installed', jsonb_array_length(COALESCE(l.v -> 'installed', '[]'::jsonb)),
                         'added', jsonb_array_length(COALESCE(l.v -> 'added', '[]'::jsonb)),
                         'retired', jsonb_array_length(COALESCE(l.v -> 'retired', '[]'::jsonb))))
                FROM jsonb_each(CASE WHEN jsonb_typeof(lists) = 'object' THEN lists ELSE '{}'::jsonb END) AS l(k, v)) AS listed
        FROM   equipment_rename_batches WHERE company_code = ${co}
        ORDER  BY equipment_rename_batches.id DESC LIMIT ${HISTORY}
      `;
      const aliases = await sql`
        SELECT division, COUNT(*)::int AS n FROM equipment_aliases WHERE company_code = ${co} GROUP BY division
      `;
      const newest = batches[0] || null;
      const undoable = await sql`
        SELECT id::text AS id FROM equipment_rename_batches
        WHERE  company_code = ${co} AND kind IN ('rename', 'tie') AND undone_by IS NULL
        ORDER  BY equipment_rename_batches.id DESC LIMIT 1
      `;
      const history = batches.map(b => ({
        id: b.id, kind: b.kind, divisions: b.divisions || [], appliedBy: b.applied_by, appliedAt: b.applied_at,
        undoes: b.undoes, undoneBy: b.undone_by, counts: b.counts || {},
        renamed: Object.fromEntries(Object.entries(b.maps || {}).map(([d, m]) => [d, Object.keys(m || {}).length])),
        lists: b.listed || {},
        ties: Object.fromEntries(Object.entries(b.ties && typeof b.ties === 'object' ? b.ties : {})
          .map(([d, a]) => [d, Array.isArray(a) ? a.length : 0])),
      }));
      return res.json({
        ok: true,
        divisions: openDivisions(payload).map(d => ({ key: d, label: R.DIVISIONS[d].label })),
        later: Object.entries(R.LATER_DIVISIONS).map(([key, label]) => ({ key, label })),
        lastBatchId: newest ? newest.id : null,
        undoable: undoable.length ? undoable[0].id : null,
        history,
        aliases: Object.fromEntries(aliases.map(a => [a.division, a.n])),
      });
    } catch (err) {
      console.error('[equipment-rename] GET', err.message);
      return res.status(500).json({ ok: false, error: `Could not read the rename history: ${err.message}` });
    }
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const action = String(body.action || '');

  if (action === 'preview' || action === 'apply') {
    if (!Array.isArray(body.rows)) return res.status(400).json({ ok: false, error: 'rows required' });
    let p;
    try { p = await plan(sql, co, body, payload); }
    catch (err) {
      console.error('[equipment-rename] read', err.message);
      return res.status(500).json({ ok: false, error: `Could not read the company's equipment: ${err.message}` });
    }
    const answer = {
      ok: true,
      lastBatchId: p.lastBatchId,
      divisions: p.chosen,
      problems: p.problems,
      warnings: p.warnings,
      unclaimed: p.unclaimed,
      rows: p.shown.rows,
      totals: p.shown.totals,
      lists: Object.fromEntries(Object.entries(p.install).map(([d, x]) => [d, x.shown])),
      nowhere: p.placed.nowhere,
      notThisTime: p.placed.later,
      machines: p.units.length,
      fuelVins: p.fuel.fills.length,
      canApply: p.problems.length === 0
        && (R.hasRenames(p.maps) || p.units.length > 0 || Object.values(p.install).some(x => x.changed)),
    };
    if (action === 'preview') return res.json(answer);

    if (!Object.prototype.hasOwnProperty.call(body, 'expectLastBatchId')) {
      return res.status(400).json({ ok: false, error: 'Check the sheet before applying it.' });
    }
    const expect = body.expectLastBatchId == null ? null : String(body.expectLastBatchId);
    if (expect !== p.lastBatchId) {
      return res.status(409).json({ ok: false, stale: true, error: 'Another rename was applied since this one was checked. Check the sheet again before applying it.' });
    }
    if (p.problems.length) return res.status(409).json({ ...answer, ok: false, error: 'The sheet has problems to fix first. Nothing was changed.' });
    if (!answer.canApply) return res.status(400).json({ ...answer, ok: false, error: 'Nothing to rename.' });

    const stmts = R.buildApplyStatements(co, p.maps, {
      kind: 'rename',
      divisions: p.chosen,
      originals: R.originalsFromRows(p.chk.rows),
      expectLastBatchId: p.lastBatchId,
      appliedBy: who,
      units: p.units,
      fuelFills: p.fuel.fills,
      held: p.held,
      now: Date.now(),
      listWrites: Object.fromEntries(Object.entries(p.install).map(([d, x]) => [d, { hash: x.hash, after: x.after, changed: x.changed }])),
      listRecords: Object.fromEntries(Object.entries(p.install).map(([d, x]) => [d, x.record])),
    });
    try {
      const { batchId, counts } = await run(sql, stmts);
      return res.json({ ...answer, applied: true, batchId, counts });
    } catch (err) {
      return failure(res, err);
    }
  }

  if (action === 'undo') {
    const batchId = /^\d{1,18}$/.test(String(body.batchId || '')) ? String(body.batchId) : null;
    if (!batchId) return res.status(400).json({ ok: false, error: 'batchId required' });
    try {
      // Renames come off newest first: the one undone is the newest rename
      // still standing (any newer one was undone already).
      const rows = await sql`
        SELECT id::text AS id, kind, divisions, maps, originals, lists, undone_by::text AS undone_by,
               (SELECT MAX(id)::text FROM equipment_rename_batches WHERE company_code = ${co}) AS newest,
               (SELECT MAX(id)::text FROM equipment_rename_batches
                WHERE company_code = ${co} AND kind IN ('rename', 'tie') AND undone_by IS NULL) AS standing,
               ties
        FROM   equipment_rename_batches WHERE company_code = ${co} AND id = ${batchId}::bigint
      `;
      const b = rows[0];
      if (!b) return res.status(404).json({ ok: false, error: 'No such rename.' });
      if (b.kind !== 'rename' && b.kind !== 'tie') return res.status(400).json({ ok: false, error: 'An undo cannot be undone. Apply the sheet again instead.' });
      if (b.undone_by) return res.status(409).json({ ok: false, stale: true, error: 'That rename was already undone.' });
      if (b.standing !== b.id) return res.status(409).json({ ok: false, stale: true, error: 'Undo the newer changes first: they come off newest first.' });
      if (b.kind === 'tie') {
        const ties = b.ties && typeof b.ties === 'object' ? b.ties : {};
        const tieDivs = R.TIE_DIVISIONS.filter(d => Array.isArray(ties[d]) && ties[d].length);
        const shutT = tieDivs.filter(d => !hasDivisionAccess(payload, d));
        if (shutT.length) return res.status(403).json({ ok: false, error: `That tie reached ${shutT.map(d => R.DIVISIONS[d].label).join(', ')}, which you do not have access to.` });
        const stmts = R.buildTieUndoStatements(co, { id: b.id, ties }, { expectLastBatchId: b.newest, appliedBy: who, now: Date.now() });
        const { batchId: undoId, counts } = await run(sql, stmts);
        return res.json({ ok: true, undone: b.id, batchId: undoId, counts });
      }
      const lists = b.lists && typeof b.lists === 'object' ? b.lists : {};
      const divisions = R.DIVISION_KEYS.filter(d => (b.maps && b.maps[d] && Object.keys(b.maps[d]).length) || lists[d]);
      const shut = divisions.filter(d => !hasDivisionAccess(payload, d));
      if (shut.length) return res.status(403).json({ ok: false, error: `That rename reached ${shut.map(d => R.DIVISIONS[d].label).join(', ')}, which you do not have access to.` });

      const inv = R.invertMaps(b.maps, b.originals);
      // An old name that is in use again — added back since by hand — would
      // merge with the machine renamed back onto it.
      const { holding, aliased, listValues } = await R.readHolding(sql, co);
      const problems = [];
      for (const d of divisions) {
        for (const [newNorm, oldName] of Object.entries(inv[d])) {
          const e = holding[d].get(R.normName(oldName));
          const back = Object.prototype.hasOwnProperty.call(inv[d], R.normName(oldName));
          if (!back && e && (e.onList || e.rows || e.entries || e.jobs || e.planned || e.booked || e.other)) {
            problems.push({ message: `${R.DIVISIONS[d].label} has something called "${e.name}" again. Renaming "${b.maps[d][R.normName(oldName)] || newNorm}" back to it would merge the two.` });
          }
        }
      }
      if (problems.length) return res.status(409).json({ ok: false, problems, error: 'The rename cannot be undone as it stands. Nothing was changed.' });

      const originals = {};
      for (const d of R.DIVISION_KEYS) {
        originals[d] = {};
        for (const newName of Object.values((b.maps && b.maps[d]) || {})) originals[d][R.normName(newName)] = newName;
      }
      // Each list the rename installed the sheet in, taken back from the
      // list as it stands now.
      const listWrites = {};
      for (const d of R.DIVISION_KEYS) {
        if (!lists[d]) continue;
        const cur = listValues[d] || { value: null, hash: null };
        const back = R.uninstallList(cur.value, d, lists[d], inv[d]);
        listWrites[d] = { hash: cur.hash, after: back.after, changed: back.changed && cur.hash != null };
      }
      const stmts = R.buildApplyStatements(co, inv, {
        kind: 'undo', undoes: b.id, divisions, originals, expectLastBatchId: b.newest, appliedBy: who, held: R.heldForScheduler(holding, aliased), now: Date.now(),
        listWrites,
      });
      const { batchId: undoId, counts } = await run(sql, stmts);
      return res.json({ ok: true, undone: b.id, batchId: undoId, counts });
    } catch (err) {
      return failure(res, err);
    }
  }

  // ── Tying past hours to machines, job by job ───────────────────────────
  const tieOpen = () => R.TIE_DIVISIONS.filter(d => hasDivisionAccess(payload, d));
  const lastBatch = async () => {
    const r = await sql`SELECT MAX(id)::text AS id FROM equipment_rename_batches WHERE company_code = ${co}`;
    return r[0] ? r[0].id : null;
  };

  if (action === 'ties') {
    try {
      const divisions = tieOpen();
      const [lastBatchId, read] = await Promise.all([lastBatch(), R.readTieCandidates(sql, co, divisions)]);
      return res.json({
        ok: true, lastBatchId, machines: read.machines,
        divisions: divisions.map(d => ({ key: d, label: R.DIVISIONS[d].label })),
        names: read.divisions,
      });
    } catch (err) {
      console.error('[equipment-rename] ties', err.message);
      return res.status(500).json({ ok: false, error: `Could not read the past entries: ${err.message}` });
    }
  }

  if (action === 'pick') {
    const d = String(body.division || '').toLowerCase();
    if (!R.TIE_DIVISIONS.includes(d)) return res.status(400).json({ ok: false, error: 'Pick a job division.' });
    if (!hasDivisionAccess(payload, d)) return res.status(403).json({ ok: false, error: `You do not have access to ${R.DIVISIONS[d].label}.` });
    try {
      const out = await R.saveTiePick(sql, co, { division: d, name: body.name, k: body.k, job: body.job, to: body.to }, who);
      return res.status(out.ok ? 200 : 400).json(out);
    } catch (err) {
      console.error('[equipment-rename] pick', err.message);
      return res.status(500).json({ ok: false, error: `The pick was not saved: ${err.message}` });
    }
  }

  if (action === 'applyTies') {
    const open = tieOpen();
    const asked = Array.isArray(body.divisions) ? body.divisions.map(d => String(d).toLowerCase()) : open;
    const shut = asked.filter(d => R.TIE_DIVISIONS.includes(d) && !open.includes(d));
    if (shut.length) return res.status(403).json({ ok: false, error: `You do not have access to ${shut.map(d => R.DIVISIONS[d].label).join(', ')}.` });
    const divisions = R.TIE_DIVISIONS.filter(d => asked.includes(d) && open.includes(d));
    if (!Object.prototype.hasOwnProperty.call(body, 'expectLastBatchId') || !Array.isArray(body.picks)) {
      return res.status(400).json({ ok: false, error: 'Read the past entries before applying the picks.' });
    }
    const expect = body.expectLastBatchId == null ? null : String(body.expectLastBatchId);
    try {
      if (expect !== await lastBatch()) {
        return res.status(409).json({ ok: false, stale: true, error: 'Something was applied since this page read the past entries. Read them again before applying.' });
      }
      const { ties, skipped, saved } = await R.planTies(sql, co, divisions);
      const sent = body.picks.filter(p => p && divisions.includes(p.division));
      if (!R.samePicks(sent, saved)) {
        return res.status(409).json({ ok: false, stale: true, error: 'The picks changed since this page read them: someone else may be picking too. Look them over, then apply again.' });
      }
      const n = Object.values(ties).reduce((a, t) => a + t.length, 0);
      if (!n) return res.status(400).json({ ok: false, skipped, error: skipped.length ? 'None of the picks can be applied.' : 'No picks to apply yet.' });
      const stmts = R.buildTieStatements(co, ties, { expectLastBatchId: expect, appliedBy: who, now: Date.now() });
      const { batchId, counts } = await run(sql, stmts);
      return res.json({ ok: true, applied: true, batchId, counts, tied: n, skipped });
    } catch (err) {
      if (/another rename landed/.test(String((err && err.message) || err))) {
        return res.status(409).json({ ok: false, stale: true, error: 'Something was applied since this page read the past entries. Read them again before applying.' });
      }
      return failure(res, err);
    }
  }

  return res.status(400).json({ ok: false, error: 'Unknown action' });
};

module.exports._test = { isCompanyAdmin, chosenDivisions, describe, keepFrom, placement };
