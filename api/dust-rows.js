'use strict';
/**
 * GET /api/dust-rows  — all dust control entries for the company
 * PUT /api/dust-rows  — upsert rows: { dustRows: [...], deletedIds?: [...] }
 *
 * If `deletedIds` is provided in the payload, only those rows are deleted
 * (safe partial-update mode used by current frontend).
 * If `deletedIds` is omitted, falls back to legacy full-sync behavior
 * (deletes any row whose id is not in `dustRows`) for backwards
 * compatibility with older clients and the one-time blob migration.
 *
 * Source of truth: dust_control_entries normalized table.
 * Legacy migration: on first GET, if the table is empty, reads the
 *   app_data blob (dust_rows key) and migrates it into the table,
 *   then deletes the blob. One-time per company.
 *
 * Computed fields (v1Total, ubTotal, invTotal) are derived in the
 * frontend from stored values + the per-company ub_rate setting.
 * They are not stored in the DB to avoid drift.
 */
const { neon }        = require('@neondatabase/serverless');
const { requireAuth, hasDivisionAccess } = require('./lib/auth');
// Rows payroll injected when it approved a dust customer haul. This tab does not
// own them: it may fill in the invoice sub-row and nothing else, it may not
// delete them, and a stale save must not resurrect one payroll has withdrawn.
// See the header of lib/dust-injected.js.
const {
  isInjectedDustRowId,
  mergeInjectedDustRows,
  sweepInjectedDustRows,
} = require('./lib/dust-injected');
// The rates of rows billed through Intercompany, below level 3 in Dust
// Control: not sent, and kept on a save (api/lib/dust-money.js).
const DM = require('./lib/dust-money');

// Idempotent guard so ALTER TABLE only runs once per cold-start
let _columnsEnsured = false;
async function ensureColumns(sql) {
  if (_columnsEnsured) return;
  await sql`ALTER TABLE dust_control_entries ADD COLUMN IF NOT EXISTS cm_approval  TEXT`;
  await sql`ALTER TABLE dust_control_entries ADD COLUMN IF NOT EXISTS inv_location TEXT`;
  await sql`ALTER TABLE dust_control_entries ADD COLUMN IF NOT EXISTS material     TEXT`;
  _columnsEnsured = true;
}

let _auditEnsured = false;
async function ensureAuditTable(sql) {
  if (_auditEnsured) return;
  await sql`
    CREATE TABLE IF NOT EXISTS dust_control_audit_log (
      id            BIGSERIAL PRIMARY KEY,
      company_code  TEXT        NOT NULL,
      row_id        TEXT        NOT NULL,
      action        TEXT        NOT NULL CHECK (action IN ('INSERT','UPDATE','DELETE')),
      user_id       INTEGER,
      username      TEXT,
      changes       JSONB,
      snapshot      JSONB,
      source        TEXT        NOT NULL DEFAULT 'tracking',
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`ALTER TABLE dust_control_audit_log ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'tracking'`;
  await sql`CREATE INDEX IF NOT EXISTS idx_dust_audit_company     ON dust_control_audit_log(company_code, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_dust_audit_row         ON dust_control_audit_log(row_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_dust_audit_company_src ON dust_control_audit_log(company_code, source, created_at DESC)`;
  _auditEnsured = true;
}

// Fields tracked for change-detection in audit log
const AUDIT_FIELDS = [
  'date','start_time','end_time',
  'company','material','company_man','location','state',
  'vehicle1','v1_unit','v1_rate',
  'vehicle2','v2_unit','v2_rate',
  'gallons_ub',
  'inv_number','inv_sent','inv_received','inv_status',
  'cm_approval','inv_location',
];

function _normForCompare(field, v) {
  if (v == null) return '';
  if (field === 'date' || field === 'inv_sent' || field === 'inv_received') {
    return safeDate(v) || '';
  }
  if (field === 'v1_rate' || field === 'v2_rate' || field === 'gallons_ub') {
    const f = parseFloat(v);
    return isNaN(f) ? '' : String(f);
  }
  return String(v);
}

function _diffRow(oldRow, newRow) {
  const changes = {};
  for (const f of AUDIT_FIELDS) {
    const a = _normForCompare(f, oldRow ? oldRow[f] : '');
    const b = _normForCompare(f, newRow ? newRow[f] : '');
    if (a !== b) changes[f] = { from: a, to: b };
  }
  return changes;
}

function _rowSnapshot(r) {
  if (!r) return null;
  const out = {};
  for (const f of AUDIT_FIELDS) out[f] = _normForCompare(f, r[f]);
  return out;
}

async function _writeAudit(sql, companyCode, payload, action, rowId, changes, snapshot) {
  try {
    await sql`
      INSERT INTO dust_control_audit_log
        (company_code, row_id, action, user_id, username, changes, snapshot, source)
      VALUES
        (${companyCode}, ${rowId}, ${action},
         ${payload?.userId || null}, ${payload?.username || null},
         ${changes ? JSON.stringify(changes) : null}::jsonb,
         ${snapshot ? JSON.stringify(snapshot) : null}::jsonb,
         'tracking')
    `;
  } catch (err) {
    console.error('[dust-rows] audit write failed (non-fatal):', err.message);
  }
}

// dust_control_entries' key is the row id alone, across every company. A row
// sent with an id another company's row holds is stored under an id of this
// company's own, found again on every resend of the old id
// (lib/dust-row-ids.js resolveRowIds); its Intercompany entries follow it.
const { resolveRowIds, renameIcSourceIds, companyRowId } = require('./lib/dust-row-ids');
const { randomInt } = require('crypto');

// Whether another company's row holds this id: asked when a guarded upsert
// hands nothing back, which is the only way it can on the database (a
// stand-in driver that answers every statement with no rows is not read as a
// refusal).
async function _heldElsewhere(sql, id, companyCode) {
  const held = await sql`
    SELECT 1 FROM dust_control_entries WHERE id = ${String(id)} AND company_code <> ${companyCode} LIMIT 1
  `;
  return Array.isArray(held) && held.length > 0;
}

// The rows and deletes of a save in this company's ids (resolveRowIds): a row
// goes under the id it is stored under, a delete reaches the row this company
// holds for the id. `originalOf` maps each stored id that differs back to the
// id sent.
function _inOwnIds(where, rows, deletes) {
  const originalOf = new Map();
  const outRows = (rows || []).map(r => {
    if (!(r && typeof r === 'object' && r.id != null)) return r;
    const w = where.get(String(r.id));
    if (!w || w.to === String(r.id)) return r;
    originalOf.set(w.to, String(r.id));
    return { ...r, id: w.to };
  });
  const outDeletes = deletes
    ? deletes.map(id => { const w = where.get(String(id)); return w && w.own ? w.to : id; })
    : deletes;
  return { rows: outRows, deletes: outDeletes, originalOf };
}

/**
 * _upsertDustRows, with the race resolveRowIds leaves: another company's row
 * taking a row's id between that read and the write. The write leaves that
 * row alone (its WHERE); the row is resolved again from the id it was sent
 * with and written under the id it takes now, twice more, and the third time
 * under a company id with a random number no row is likely to hold (one of
 * this company's own found by then is written instead). resolveRowIds finds
 * that one on a resend too. Returns the rows still unwritten (other
 * companies' rows took every id tried) and `moved`: each row's id as sent →
 * the id it is stored under, where they differ.
 */
async function _storeOwnRows(sql, companyCode, rows, payload, opts, originalOf) {
  const sentAs = new Map(originalOf || []);   // stored id → id sent, where they differ
  const from = id => sentAs.get(id) || id;
  const at = new Map();                       // id sent → id it is written under
  for (const r of rows) if (r && typeof r === 'object' && r.id != null) at.set(from(String(r.id)), String(r.id));
  let pending = rows;
  let { notSaved } = await _upsertDustRows(sql, companyCode, rows, payload, opts);
  for (let round = 1; notSaved.length && round <= 3; round++) {
    const left = new Set(notSaved);
    const failed = pending.filter(r => r && typeof r === 'object' && r.id != null && left.has(String(r.id)));
    const where = await resolveRowIds(sql, companyCode, failed.map(r => from(String(r.id))));
    pending = failed.map(r => {
      const sent = from(String(r.id));
      const w = where.get(sent);
      const to = !w ? String(r.id)
        : (round === 3 && !w.own) ? companyRowId(sent, companyCode, randomInt(100000000, 1000000000))
        : w.to;
      if (to !== sent) sentAs.set(to, sent);
      at.set(sent, to);
      return to === String(r.id) ? r : { ...r, id: to };
    });
    ({ notSaved } = await _upsertDustRows(sql, companyCode, pending, payload, { deletedIds: [], skipAudit: !!(opts && opts.skipAudit) }));
  }
  const unsaved = new Set(notSaved);
  const moved = new Map();
  for (const [sent, to] of at) if (to !== sent && !unsaved.has(to)) moved.set(sent, to);
  return { notSaved: notSaved.map(from), moved };
}

// Intercompany entries of rows now stored under another id, pointed at it.
// Not fatal: a page still holding the old id has its next billing sync
// pointed there too (lib/dust-row-ids.js mapIcSourceIds).
async function _icFollows(sql, companyCode, moved) {
  if (!moved || !moved.size) return;
  try { await renameIcSourceIds(sql, companyCode, moved); }
  catch (err) { console.error(`[dust-rows] ${companyCode}: Intercompany entries not moved to their rows' ids (non-fatal):`, err.message); }
}

const _few = ids => ids.slice(0, 10).join(', ') + (ids.length > 10 ? ` and ${ids.length - 10} more` : '');

// One-time recovery: re-insert dust rows that were lost but exist in IC billing.
// Runs once per cold-start; a no-op when nothing is missing.
// Once per process, for the first company to read, and not once per company:
// a row deleted on the tab keeps its Intercompany entry, and nothing here
// tells such a row from a lost one, so per company it came back for every
// company on every cold start.
let _recoveryRun = false;
async function recoverFromIcBilling(sql, companyCode) {
  if (_recoveryRun) return;
  _recoveryRun = true;
  try {
    const missing = await sql`
      SELECT
        ib.source_id         AS id,
        ib.company_name      AS company,
        ib.actual_date       AS date,
        ib.actual_start      AS start_time,
        ib.actual_end        AS end_time,
        ib.company_man,
        ib.location,
        ib.vehicle1, ib.v1_unit, ib.v1_rate,
        ib.vehicle2, ib.v2_unit, ib.v2_rate,
        ib.gallons_ub,
        ib.inv_number, ib.inv_status
      FROM intercompany_billing_entries ib
      WHERE ib.company_code = ${companyCode}
        AND ib.source       = 'dust'
        AND ib.source_id    IS NOT NULL
        -- Never rebuild a payroll-injected row. This recovery exists for rows
        -- lost to a blob overwrite, where a surviving billing entry is the only
        -- copy left. An injected row's absence means the opposite: payroll
        -- un-approved or deleted the timesheet entry behind it, and recreating
        -- it would resurrect withdrawn work under an id the tab won't let anyone
        -- delete. Their billing entries are swept with the row (deleteDustRows),
        -- so this is a belt-and-braces guard against one that outlived it.
        AND ib.source_id NOT LIKE 'tsd-%'
        -- This company's own row, under the id or the company id it takes when
        -- another company's row holds that id (lib/dust-row-ids.js). Another
        -- company's row with the same id says nothing about this company's.
        AND NOT EXISTS (
          SELECT 1 FROM dust_control_entries dc
          WHERE dc.company_code = ${companyCode}
            AND (dc.id = ib.source_id OR dc.id = ib.source_id || '~' || ${companyCode})
        )
        AND NOT EXISTS (
          SELECT 1 FROM dust_control_entries dc
          WHERE dc.company_code = ${companyCode}
            AND dc.date         = ib.actual_date
            AND dc.company      = ib.company_name
            AND (
              (COALESCE(ib.actual_start,'') <> '' AND dc.start_time = ib.actual_start)
              OR (COALESCE(ib.actual_start,'') =  '' AND COALESCE(dc.location,'') = COALESCE(ib.location,''))
            )
        )
    `;
    let recovered = 0;
    const seen = new Set();
    const moved = new Map();
    for (const r of missing) {
      const sourceId = String(r.id);
      // Two entries naming one row: it is rebuilt once.
      if (seen.has(sourceId)) continue;
      seen.add(sourceId);
      // Where this company's row for the id is, or goes (lib/dust-row-ids.js):
      // asked again after an insert that wrote nothing, which another
      // instance recovering the same row at the same moment (several dust
      // tabs polling after a deploy) or another company's row can cause.
      // This company's row found there is the row back: not rebuilt again.
      let done = false, back = false;
      for (let attempt = 1; attempt <= 3 && !done && !back; attempt++) {
        const w = (await resolveRowIds(sql, companyCode, [sourceId])).get(sourceId) || { to: sourceId, own: false };
        if (w.own) { back = true; break; }
        const written = await sql`
          INSERT INTO dust_control_entries (
            id, company_code,
            date, start_time, end_time,
            company, company_man, location,
            vehicle1, v1_unit, v1_rate,
            vehicle2, v2_unit, v2_rate,
            gallons_ub, inv_number, inv_status,
            updated_at
          ) VALUES (
            ${w.to}, ${companyCode},
            ${r.date}, ${r.start_time || null}, ${r.end_time || null},
            ${r.company || null}, ${r.company_man || null}, ${r.location || null},
            ${r.vehicle1 || null}, ${r.v1_unit || null}, ${safeFloat(r.v1_rate) ?? null},
            ${r.vehicle2 || null}, ${r.v2_unit || null}, ${safeFloat(r.v2_rate) ?? null},
            ${safeFloat(r.gallons_ub) ?? null}, ${r.inv_number || null}, ${r.inv_status || null},
            NOW()
          )
          ON CONFLICT (id) DO NOTHING
          RETURNING id
        `;
        if (!Array.isArray(written) || written.length) {
          done = true;
          if (w.to !== sourceId) moved.set(sourceId, w.to);
        }
      }
      if (done) recovered++;
      else if (!back) console.warn(`[dust-rows] left IC-billed row ${sourceId} unrecovered for ${companyCode}: other companies' rows took every id tried`);
    }
    // A row rebuilt under its company id: its entries follow it.
    await _icFollows(sql, companyCode, moved);
    if (recovered > 0) {
      console.log(`[dust-rows] recovered ${recovered} row(s) from IC billing for ${companyCode}`);
    }
  } catch (err) {
    console.error('[dust-rows] IC billing recovery error (non-fatal):', err.message);
  }
}

function safeFloat(v) {
  const f = parseFloat(v);
  return isNaN(f) ? null : f;
}

function safeDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  return s.length === 10 ? s : null;
}

/** Map a DB dust_control_entries row → frontend row object */
function dbToRow(r) {
  return {
    id:           r.id,
    date:         safeDate(r.date)           || '',
    start_time:   r.start_time   || '',
    end_time:     r.end_time     || '',
    company:      r.company      || '',
    material:     r.material     || '',
    company_man:  r.company_man  || '',
    location:     r.location     || '',
    state:        r.state        || '',
    vehicle1:     r.vehicle1     || '',
    v1_unit:      r.v1_unit      || '',
    v1_rate:      r.v1_rate   != null ? String(r.v1_rate)   : '',
    vehicle2:     r.vehicle2     || '',
    v2_unit:      r.v2_unit      || '',
    v2_rate:      r.v2_rate   != null ? String(r.v2_rate)   : '',
    gallons_ub:   r.gallons_ub != null ? String(r.gallons_ub) : '',
    inv_number:   r.inv_number   || '',
    inv_sent:     safeDate(r.inv_sent)       || '',
    inv_received: safeDate(r.inv_received)   || '',
    inv_status:   r.inv_status   || '',
    cm_approval:  r.cm_approval  || '',
    inv_location: r.inv_location || '',
  };
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const payload = await requireAuth(req, res);
  if (!payload) return;

  // Dust Control's own entries: only dust.html reads or writes them, and
  // api/data/[key].js keeps the dust_ blobs to callers with dust access.
  // Checked before anything touches the database: even a GET writes, since it
  // recovers rows from Intercompany billing first.
  if (!hasDivisionAccess(payload, 'dust')) {
    return res.status(403).json({ error: 'You do not have access to Dust Control.' });
  }

  const { companyCode } = payload;
  const sql = neon(process.env.DATABASE_URL);

  try {
    await ensureColumns(sql);
    await ensureAuditTable(sql);
    await recoverFromIcBilling(sql, companyCode);

    // ── GET ──────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      // Below level 3 in Dust Control, the rows billed through Intercompany
      // go without their rates, each marked, and the answer says moneyHidden
      // (api/lib/dust-money.js). Not kept by the browser, at any level.
      DM.noStore(res);
      const sendRows = async list => {
        const shown = await DM.trackingForCaller(sql, payload, list);
        return res.json(Object.assign({ dustRows: shown.rows }, shown.moneyHidden ? { moneyHidden: true } : {}));
      };
      const tableRows = await sql`
        SELECT * FROM dust_control_entries
        WHERE  company_code = ${companyCode}
        ORDER  BY date ASC, created_at ASC
      `;

      // Self-healing on read: a payroll row whose timesheet entry was deleted,
      // un-approved or edited onto another division is one nobody can remove —
      // the tab refuses to delete payroll rows, and payroll can only un-approve
      // an entry that still exists. Costs one indexed lookup, and only when
      // injected rows are actually present.
      const answer = async rows => {
        const { rows: live } = await sweepInjectedDustRows(sql, companyCode, rows.map(dbToRow));
        return sendRows(live);
      };

      // Whether the legacy blob still needs importing is a question about rows
      // this tab OWNS, not about rows in the table. Payroll can now put the
      // first row into a table that has never been migrated, and gating on "any
      // row at all" would stand that one row up as proof the import had already
      // happened — stranding the office's entire history in the blob forever,
      // with the tab showing a single injected row where a thousand belong.
      if (tableRows.some(r => !isInjectedDustRowId(r.id))) {
        return answer(tableRows);
      }

      // ── One-time migration from legacy JSON blob ──────────────────────
      const blobRows = await sql`
        SELECT value FROM app_data WHERE key = ${companyCode + ':dust_rows'}
      `;
      const blob = blobRows.length ? blobRows[0].value : null;
      const list = Array.isArray(blob) ? blob : [];

      if (list.length === 0) return answer(tableRows);

      try {
        // The blob is written through /api/data, which knows nothing of rows:
        // it goes through the same two checks as a save of the rows. A payroll
        // id this company does not hold is dropped (_guardInjectedRows) — the
        // ids come from one global sequence, so one naming another company's
        // payroll row, or a later entry's, would otherwise be written as that
        // row — and a row whose id another company's row holds goes under an
        // id of this company's own (resolveRowIds).
        const guardedBlob = await _guardInjectedRows(sql, companyCode, list);
        const blobWhere   = await resolveRowIds(sql, companyCode, guardedBlob.rows.map(r => r && r.id));
        const blobOwn     = _inOwnIds(blobWhere, guardedBlob.rows, null);
        // Skip audit for the one-time blob migration to avoid noise, and pass an
        // empty deletedIds so it runs in partial-update mode: the default
        // full-sync would take "the blob is the whole truth" literally and
        // delete every payroll row already sitting in the table.
        const imported = await _storeOwnRows(sql, companyCode, blobOwn.rows, null, { skipAudit: true, deletedIds: [] }, blobOwn.originalOf);
        if (imported.moved.size) {
          console.warn(`[dust-rows] ${companyCode}: blob import stored row(s) ${_few([...imported.moved.keys()])} under this company's own id(s): another company's rows hold theirs`);
          await _icFollows(sql, companyCode, imported.moved);
        }
        if (imported.notSaved.length) {
          // Not written under any id tried: the legacy key, which holds them,
          // is kept rather than deleted with them in it.
          console.warn(`[dust-rows] ${companyCode}: blob import left row(s) ${_few(imported.notSaved)} unwritten (other companies' rows took every id tried); the dust_rows blob is kept`);
        } else {
          // Blob data is now in the table — remove the legacy key
          await sql`DELETE FROM app_data WHERE key = ${companyCode + ':dust_rows'}`;
        }
      } catch (err) {
        console.error('[dust-rows] blob migration failed:', err.message);
        // The import did not land, so answer from the blob as before rather than
        // reporting the table's lone payroll row as the company's dust history.
        return sendRows(list);
      }

      // Re-read so the answer carries the migrated rows AND any payroll rows
      // that were already in the table.
      const migrated = await sql`
        SELECT * FROM dust_control_entries
        WHERE  company_code = ${companyCode}
        ORDER  BY date ASC, created_at ASC
      `;
      return answer(migrated);
    }

    // ── PUT (upsert + explicit deletes) ───────────────────────────────────
    if (req.method === 'PUT') {
      const { dustRows, deletedIds } = req.body || {};
      if (!Array.isArray(dustRows)) {
        return res.status(400).json({ error: 'dustRows array required' });
      }

      // When the client passes `deletedIds`, run in safe partial-update mode:
      // only the explicitly listed ids are removed. Otherwise fall back to the
      // legacy full-sync behavior so older clients continue to work.
      //
      // Either way an injected row is never deletable from here. The tab already
      // hides its delete button, so a listed id is a stale client or a hand-made
      // request; honouring it would strip cost off an approved timesheet with
      // nothing in payroll to show for it.
      const askedDeletes = Array.isArray(deletedIds) ? deletedIds.filter(Boolean) : null;
      let safeDeletes    = askedDeletes ? askedDeletes.filter(id => !isInjectedDustRowId(id)) : null;
      if (askedDeletes && safeDeletes.length !== askedDeletes.length) {
        console.warn(
          `[dust-rows] refused ${askedDeletes.length - safeDeletes.length} delete(s) of payroll-injected row(s) for ${companyCode} — un-approve the timesheet entry instead`
        );
      }

      // A save that carries no rows and asks for no deletes means "do nothing".
      // _upsertDustRows has always had that safety net, keyed on its list being
      // empty — but the guard below adds the server's own injected rows back, so
      // an empty save would arrive there looking non-empty and fall through to
      // the legacy full-sync DELETE, taking out every MANUAL row in the company.
      // The net therefore has to be judged on what the CLIENT sent, here, before
      // anything is merged into it.
      if (dustRows.length === 0 && (!safeDeletes || safeDeletes.length === 0)) {
        return res.json({ ok: true });
      }

      // The table's key is the row id alone, across companies. A row sent with
      // an id another company's row holds was written over that company's row
      // (its company left as it was), so the other company's tab showed this
      // one's figures and this tab lost its entry. It is stored under an id
      // of this company's own instead, and found there again on every resend
      // and delete of the id sent (lib/dust-row-ids.js resolveRowIds); the
      // answer names the swap (`rekeyed`), and a page that does not read it
      // has its entry under the new id from its next read on. Never refused:
      // every dust.html build lost a refused entry at its next read.
      const where   = await resolveRowIds(sql, companyCode, dustRows.map(r => r && r.id).concat(safeDeletes || []));
      const applied = _inOwnIds(where, dustRows, safeDeletes);
      const ownRows = applied.rows;
      safeDeletes   = applied.deletes;
      const opts = safeDeletes ? { deletedIds: safeDeletes } : undefined;

      // Below level 3 in Dust Control, a row billed through Intercompany keeps
      // its stored rates, and a new or changed one takes what the page would
      // have filled in; a save built from a copy read without them keeps a
      // stored rate it sends blank (api/lib/dust-money.js keepTrackingRows).
      // 503 where what it keeps cannot be read.
      const dustBelow = !DM.seesDustMoney(payload);
      const dustHiddenRead = req.body.moneyHidden === true;
      let sentRows = ownRows;
      const dustMarked = ownRows.some(r => r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, DM.HIDDEN));
      if (dustBelow || dustHiddenRead || dustMarked) {
        try {
          const ids = ownRows.map(r => r && r.id).filter(Boolean).map(String);
          const [storedRows, enrol, lists] = await Promise.all([
            ids.length ? sql`SELECT * FROM dust_control_entries WHERE company_code = ${companyCode} AND id = ANY(${ids})` : [],
            DM.readEnrolment(sql, companyCode),
            dustBelow ? DM.readOwnLists(sql, companyCode) : { companies: [], equipment: [] },
          ]);
          const storedById = new Map(storedRows.map(r => [String(r.id), dbToRow(r)]));
          sentRows = DM.keepTrackingRows(ownRows, storedById, enrol, lists, dustBelow, dustHiddenRead);
        } catch (err) {
          console.error(`[dust-rows] ${companyCode}: stored rates unread, save refused:`, err.message);
          return res.status(503).json({ error: 'Try again', detail: 'This save could not be checked against what is stored, so it was not saved. Try again in a moment.' });
        }
      }

      const guarded = await _guardInjectedRows(sql, companyCode, sentRows);
      const stored  = await _storeOwnRows(sql, companyCode, guarded.rows, payload, opts, applied.originalOf);
      if (stored.moved.size) {
        console.warn(
          `[dust-rows] ${companyCode}: row(s) ${_few([...stored.moved.keys()])} stored under this company's own id(s) ` +
          `${_few([...stored.moved.values()])}: another company's rows hold, or held, the id(s) sent`
        );
      }
      // Their Intercompany entries follow them to those ids, before the
      // repricing below, which finds an entry by its row's id.
      await _icFollows(sql, companyCode, stored.moved);

      // Their Intercompany entries, repriced where the rows no longer read as
      // they were priced: the page below level 3 cannot price them.
      if (dustBelow || dustHiddenRead || dustMarked) {
        await DM.repriceIcEntries(sql, companyCode, 'Tracking', sentRows.map(r => r && r.id).concat([...stored.moved.values()]));
      }

      // A row other companies' rows took every id tried for, one after the
      // other while this save was written, the random one too (in practice
      // never): answered as the server's trouble (503), which dust.html
      // counts as not sent and sends again with the next save or when the tab
      // is hidden, rather than as a refusal, which it reads as answered. The
      // rest of the save stands; sent again, it is the same save.
      if (stored.notSaved.length) {
        console.warn(`[dust-rows] ${companyCode}: row(s) ${_few(stored.notSaved)} not written: other companies' rows took every id tried; answered Try again`);
        return res.status(503).json({ error: 'Try again', detail: 'Part of this save could not be stored just now. Try again in a moment.' });
      }

      // `withdrawn` names the payroll rows this save carried that no longer
      // exist. The tab has to forget them before it reconciles Intercompany off
      // its own copy — see _guardInjectedRows.
      const rekeyed = stored.moved.size ? { rekeyed: Object.fromEntries(stored.moved) } : {};
      return res.json(Object.assign({ ok: true, withdrawn: guarded.withdrawn }, rekeyed));
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('[dust-rows]', err.message);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};

/**
 * Reconcile one whole-list save from the tab against the payroll rows the server
 * currently holds, and return the list to actually write.
 *
 * The tab PUTs every row it has, and its copy of a payroll row is always the
 * stale one — it was read before the approval that is about to land on top of
 * it. Without this, the tab's next debounced save after any cell edit would:
 *   - drop a row payroll injected while the page was open (the hours never reach
 *     the tab or the invoice, and nobody can add the row back by hand), or
 *   - put back a row payroll un-approved, re-billing withdrawn work.
 *
 * So the payroll columns are taken from the SERVER's copy and the invoice
 * sub-row (DUST_TAB_FIELDS) is replayed from the incoming one — the same rule,
 * for the same reason, that injected-blob-guard.js applies to the blob-backed
 * division tabs and daily-rows.js to turf/paving.
 */
async function _guardInjectedRows(sql, companyCode, incoming) {
  const list = Array.isArray(incoming) ? incoming : [];
  const serverRows = await sql`
    SELECT * FROM dust_control_entries
    WHERE company_code = ${companyCode} AND id LIKE 'tsd-%'
  `;
  // Nothing injected on either side — the common case, and a no-op.
  if (!serverRows.length && !list.some(r => r && isInjectedDustRowId(r.id))) {
    return { rows: list, withdrawn: [] };
  }

  const merged = mergeInjectedDustRows(serverRows.map(dbToRow), list);
  const inIds  = new Set(list.filter(r => r && isInjectedDustRowId(r.id)).map(r => String(r.id)));
  const srvIds = new Set(serverRows.map(r => String(r.id)));
  let restored = 0;
  // Payroll rows the SAVE still carried that the server no longer has: payroll
  // un-approved or deleted the entry while this tab had the page open. Dropping
  // them from the write is only half the job — the tab's in-memory copy still
  // holds them, and its Intercompany reconciler runs off that copy straight
  // after this call, re-creating a billing entry for a row that no longer
  // exists. Nothing would ever remove that entry again: the sweep only looks at
  // rows, and the IC-recovery path deliberately skips injected ids. So the
  // withdrawn ids go back to the client, which drops them before reconciling.
  const withdrawn = [...inIds].filter(id => !srvIds.has(id));
  for (const id of srvIds) if (!inIds.has(id)) restored++;
  if (restored || withdrawn.length) {
    console.warn(
      `[dust-rows] ${companyCode}: kept ${restored} payroll row(s) the save omitted, ` +
      `ignored ${withdrawn.length} the save carried that payroll no longer has`
    );
  }
  return { rows: merged, withdrawn };
}

/**
 * Upsert a list of dust rows into dust_control_entries.
 *
 * Two delete modes:
 *  - opts.deletedIds (preferred): only the listed ids are removed.
 *    Rows present in the DB but missing from `list` are left alone.
 *    This prevents data loss when the client's in-memory state is
 *    out of sync (concurrent edits, polling races, partial loads).
 *  - legacy (no deletedIds): full-sync — removes any DB row whose id
 *    is not in `list`. Kept for backwards compatibility.
 *
 * Writes audit entries by diffing the incoming list against the
 * current DB state — INSERT for new ids, UPDATE for changed fields,
 * DELETE for removed ids. Unchanged rows are not logged.
 */
async function _upsertDustRows(sql, companyCode, list, payload, opts) {
  const skipAudit       = !!(opts && opts.skipAudit);
  const explicitDeletes = !!(opts && Array.isArray(opts.deletedIds));
  const deletedIds      = explicitDeletes ? opts.deletedIds : [];
  const ids = list.map(r => r && r.id).filter(Boolean);

  // The rows another company's row turned out to hold, left unwritten (see
  // the upsert's WHERE below).
  const notSaved = [];

  // Nothing to do — no upserts and no explicit deletes.
  if (ids.length === 0 && (!explicitDeletes || deletedIds.length === 0)) return { notSaved };

  // Snapshot existing DB state for diffing
  const existingRows = skipAudit ? [] : await sql`
    SELECT * FROM dust_control_entries WHERE company_code = ${companyCode}
  `;
  const existingMap = new Map();
  for (const r of existingRows) existingMap.set(r.id, dbToRow(r));

  // Determine which ids will actually be deleted
  const deleted = [];
  if (explicitDeletes) {
    // Safe mode: only delete what the client explicitly asked to delete,
    // and never delete an id that's also in the upsert list (defensive).
    const incomingIds = new Set(ids);
    for (const id of deletedIds) {
      if (!id || incomingIds.has(id)) continue;
      const row = existingMap.get(id);
      if (row) deleted.push({ id, row });
    }
    if (deleted.length > 0) {
      const delIds = deleted.map(d => d.id);
      await sql`
        DELETE FROM dust_control_entries
        WHERE company_code = ${companyCode} AND id = ANY(${delIds})
      `;
    }
  } else {
    // Legacy full-sync mode
    const incomingIds = new Set(ids);
    for (const [id, row] of existingMap) {
      if (!incomingIds.has(id)) deleted.push({ id, row });
    }
    await sql`
      DELETE FROM dust_control_entries
      WHERE company_code = ${companyCode} AND id <> ALL(${ids})
    `;
  }

  if (!skipAudit) {
    for (const d of deleted) {
      await _writeAudit(sql, companyCode, payload, 'DELETE', d.id, null, _rowSnapshot(d.row));
    }
  }

  for (const sent of list) {
    if (!sent || !sent.id) continue;

    const oldRow = existingMap.get(sent.id) || null;
    // A tab opened before the Material column sends rows without the key. That
    // says nothing about the material, so the stored one stands.
    const hasMaterial = Object.prototype.hasOwnProperty.call(sent, 'material');
    const r = hasMaterial ? sent : { ...sent, material: oldRow ? oldRow.material : '' };

    const written = await sql`
      INSERT INTO dust_control_entries (
        id, company_code,
        date, start_time, end_time,
        company, company_man, location, state,
        vehicle1, v1_unit, v1_rate,
        vehicle2, v2_unit, v2_rate,
        gallons_ub,
        inv_number, inv_sent, inv_received, inv_status,
        cm_approval, inv_location, material,
        updated_at
      ) VALUES (
        ${r.id}, ${companyCode},
        ${safeDate(r.date)}, ${r.start_time || null}, ${r.end_time || null},
        ${r.company || null}, ${r.company_man || null}, ${r.location || null}, ${r.state || null},
        ${r.vehicle1 || null}, ${r.v1_unit || null}, ${safeFloat(r.v1_rate) ?? null},
        ${r.vehicle2 || null}, ${r.v2_unit || null}, ${safeFloat(r.v2_rate) ?? null},
        ${safeFloat(r.gallons_ub) ?? null},
        ${r.inv_number || null}, ${safeDate(r.inv_sent)}, ${safeDate(r.inv_received)}, ${r.inv_status || null},
        ${r.cm_approval || null}, ${r.inv_location || null}, ${r.material || null},
        NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        date         = EXCLUDED.date,
        start_time   = EXCLUDED.start_time,
        end_time     = EXCLUDED.end_time,
        company      = EXCLUDED.company,
        company_man  = EXCLUDED.company_man,
        location     = EXCLUDED.location,
        state        = EXCLUDED.state,
        vehicle1     = EXCLUDED.vehicle1,
        v1_unit      = EXCLUDED.v1_unit,
        v1_rate      = EXCLUDED.v1_rate,
        vehicle2     = EXCLUDED.vehicle2,
        v2_unit      = EXCLUDED.v2_unit,
        v2_rate      = EXCLUDED.v2_rate,
        gallons_ub   = EXCLUDED.gallons_ub,
        inv_number   = EXCLUDED.inv_number,
        inv_sent     = EXCLUDED.inv_sent,
        inv_received = EXCLUDED.inv_received,
        inv_status   = EXCLUDED.inv_status,
        cm_approval  = EXCLUDED.cm_approval,
        inv_location = EXCLUDED.inv_location,
        material     = CASE WHEN ${hasMaterial} THEN EXCLUDED.material ELSE dust_control_entries.material END,
        updated_at   = NOW()
      -- The key is the id alone, across companies: another company's row with
      -- this id is never written over. The callers store a row sent with such
      -- an id under an id of the company's own (resolveRowIds); one that lands
      -- between that read and this write is left out, and reported, here
      -- (_storeOwnRows writes it under the id it takes then).
      WHERE dust_control_entries.company_code = EXCLUDED.company_code
      RETURNING id
    `;
    if (Array.isArray(written) && !written.length && await _heldElsewhere(sql, r.id, companyCode)) {
      console.warn(`[dust-rows] left row ${r.id} out of ${companyCode}'s tracking: another company's row holds that id`);
      notSaved.push(String(r.id));
      continue;
    }

    if (skipAudit) continue;

    if (!oldRow) {
      await _writeAudit(sql, companyCode, payload, 'INSERT', r.id, null, _rowSnapshot(r));
    } else {
      const changes = _diffRow(oldRow, r);
      if (Object.keys(changes).length > 0) {
        await _writeAudit(sql, companyCode, payload, 'UPDATE', r.id, changes, null);
      }
    }
  }
  return { notSaved };
}
