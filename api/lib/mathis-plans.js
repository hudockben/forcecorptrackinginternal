'use strict';
/* Mathis plan sets — drawing sheets uploaded together as one library document.
 *
 * A plan set is a mathis_library_docs row of kind 'plans' (content type
 * application/x-plan-set). It has no parts of its own, so it offers no
 * download: its sheets are kept one by one in mathis_plan_sheets, each file in
 * parts of 2 MB (mathis_plan_sheet_parts). Who may read a set is the library's
 * one read rule on that document row (./mathis-library.js), and everything
 * here goes through it: unreadable answers exactly like missing.
 *
 *   planStart     { title?, note?, visibility, division, minLevel, folderId?,
 *                   sheets: [{ seq, name, sizeBytes, sha256 }] } → { id,
 *                   partBytes, resumed, sheets: [{ seq, partCount, done }] }.
 *                   Filed as an ordinary upload is (never for sales), counted
 *                   among the login's unfinished uploads and swept with them
 *                   after a day. The same login starting the same sheets with
 *                   the same filing again within a day resumes that upload.
 *   putSheetPart  one part of one sheet. When a sheet's last part lands its
 *                 size and SHA-256 are checked (422 and the sheet's parts
 *                 cleared when they do not match), then the free first pass
 *                 reads it: the text layer with positions, and the title
 *                 block (./mathis-plan-sheet.js). A first pass that fails
 *                 never fails the upload; the sheet is kept with a reason.
 *   planFinish    every sheet in: group the sheets into projects, split the
 *                 upload into one set per project when that is clear, write
 *                 each set's chunks (a sheet index, then each sheet's text
 *                 layer under an honest header) and mark the sets ready.
 *                 Safe to call twice; a crash leaves nothing half split.
 *   planMerge     the sets split from one upload, back into one.
 *   planSheets    a set's sheet list, under the read rule.
 *
 * Nothing here calls a model, renders a sheet, or reaches the scan reader
 * (./doc-ocr.js): a sheet with no text layer is marked a scan and left for
 * the plan reader. Emails, phone numbers and license or seal numbers are
 * replaced by "[contact removed]" before any sheet text is stored or chunked.
 */

const crypto = require('crypto');
const lib    = require('./mathis-library');
const sheets = require('./mathis-plan-sheet');
const { safeText } = require('./mathis-context');

const { LibraryError } = lib;
const P = lib._plans;
const { F, run } = P;

// ── Limits and words ──────────────────────────────────────────────────────

const SHEET_TEXT_MAX   = 60000;            // characters of one sheet's text layer kept
const SHEET_NAME_MAX   = 200;
const FIRST_PASS_MS    = 60000;            // the first pass of one sheet, at most
const SCAN_MIN_CHARS   = 40;               // fewer non-space characters than this: no text layer
const MAX_SPLIT        = 20;               // more projects than this in one upload: kept as one set
const FINISH_WAIT_MS   = 90000;            // how long a second finish waits for the first
const FINISH_POLL_MS   = 1500;
const CHECK_STALE      = '5 minutes';      // a sheet's check claimed this long ago and never finished is taken over
const READ_QUEUE_MS    = 120000;           // a sheet that waited longer than this for its turn to be read gives way (503, sent again)
const PUT_BUDGET_MS    = 270000;           // a sheet's PUT, from its start (the function has 300 s): its read fits inside
const READ_MIN_MS      = 15000;            // a read is started only with at least this much of the PUT's time left
const TEXT_BATCH_BYTES = 2 * 1048576;      // sheets' text layers read back at most about this much at a time
const MERGE_STAGE_AGE  = '15 minutes';     // a merge's staged chunks this old were left by a request that died
const FINISHING        = 'This plan set is being finished just now. Try again in a minute.';
const CHECKING         = 'checking';       // the machine-readable code of "being checked just now" (the page waits and sends again)
const READ_BUSY        = 'The library is busy reading other sheets just now. Please try again.';
const SHEET_MEMORY     = 'This sheet needs more memory to read than the server had free, so its text was not read. It is kept.';
const NO_UPLOAD        = 'No such upload.';
const NO_DOC           = 'No such document.';
const DEFAULT_TITLE    = 'Plan set';

const TEXT_ONLY = 'text layer only: notes and callouts drawn as lines on this sheet have not been read yet';
const SCAN_ONLY = 'no text layer (it is a scan): nothing on this sheet has been read yet';
const MAYBE_SEVERAL = 'This upload may hold more than one project; it was kept as one set. Split it by uploading each project on its own.';

const PLAN_KIND = lib.PLAN_KIND;

/**
 * Seams for the tests: the clock between finish polls, the read queue's
 * limit, a PUT's time, and the batches text is read back and merge chunks
 * are written in.
 */
const _deps = {
  sleep: ms => new Promise(r => setTimeout(r, ms)),
  readQueueMs: READ_QUEUE_MS,
  putBudgetMs: PUT_BUDGET_MS,
  textBatchBytes: TEXT_BATCH_BYTES,
  mergeBatchChunks: P.CHUNK_BATCH,
};

// ── Small helpers ─────────────────────────────────────────────────────────

const sqlOf = P.sqlOf;
const mb = n => (n / 1048576).toFixed(1);
const isPdf = buf => Boolean(buf) && buf.length >= 5 && buf.slice(0, 1024).includes('%PDF-');

function sheetNo(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^[0-9]{1,4}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 ? n : null;
}

function partNo(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^[0-9]{1,4}$/.test(s)) return null;
  return Number(s);
}

const token = () => crypto.randomBytes(12).toString('hex');

/** Every string in a value (a title block) scrubbed of contacts: { value, count }. */
function scrubDeep(v) {
  let count = 0;
  const walk = x => {
    if (typeof x === 'string') {
      const r = sheets.scrubValue(x);
      count += r.count;
      return r.text;
    }
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      const o = {};
      for (const [k, y] of Object.entries(x)) o[k] = walk(y);
      return o;
    }
    return x;
  };
  return { value: walk(v), count };
}

const parseJson = v => {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
};

/** The set's row in mathis_plan_sets, for its own document. */
async function setRow(sql, s, docId) {
  const rows = await sql`SELECT ps.doc_id, ps.stage, ps.sheet_count, ps.total_bytes, ps.split_from, ps.split_index,
      ps.split_filing, ps.finish_token, ps.finish_result, ps.title_given,
      (ps.finish_claimed_at > NOW() - INTERVAL '10 minutes') AS finish_fresh
    FROM mathis_plan_sets ps WHERE ps.doc_id = ${docId} AND ps.company_code = ${s.companyCode}`;
  return rows[0] || null;
}

// ── Starting ──────────────────────────────────────────────────────────────

/** The declared sheets, checked: [{ seq, name, size, sha, parts }]. Throws 400/413. */
function sheetsFrom(list) {
  if (!Array.isArray(list) || !list.length) {
    throw new LibraryError(400, 'sheets is required: one entry per sheet, in upload order.');
  }
  if (list.length > lib.PLAN_MAX_SHEETS) {
    throw new LibraryError(413, `That plan set has ${list.length} sheets. A plan set takes up to ${lib.PLAN_MAX_SHEETS} sheets: split it into smaller sets.`);
  }
  let total = 0;
  const out = list.map((x, i) => {
    const o = x && typeof x === 'object' ? x : {};
    if (Number(o.seq) !== i + 1 || !Number.isSafeInteger(Number(o.seq))) {
      throw new LibraryError(400, 'Sheets must be numbered 1, 2, 3 … in upload order, with none missing.');
    }
    const seq = i + 1;
    const name = (P.cleanFilename(o.name) || `sheet-${seq}.pdf`).slice(0, SHEET_NAME_MAX);
    const size = Number(o.sizeBytes);
    if (!Number.isSafeInteger(size) || size < 0) throw new LibraryError(400, `Sheet ${seq}: sizeBytes must be its size in bytes.`);
    if (size === 0) throw new LibraryError(400, `Sheet ${seq} (${name}) is empty.`);
    if (size > lib.PLAN_MAX_SHEET_BYTES) {
      throw new LibraryError(413, `Sheet ${seq} (${name}) is ${mb(size)} MB. A sheet can be up to ${lib.PLAN_MAX_SHEET_BYTES / 1048576} MB.`);
    }
    const sha = String(o.sha256 == null ? '' : o.sha256).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new LibraryError(400, `Sheet ${seq}: sha256 must be its SHA-256 as 64 hexadecimal characters.`);
    total += size;
    return { seq, name, size, sha, parts: Math.ceil(size / P.PART_BYTES) };
  });
  if (total > lib.PLAN_MAX_SET_BYTES) {
    throw new LibraryError(413, `That plan set is ${mb(total)} MB. A plan set can be up to ${lib.PLAN_MAX_SET_BYTES / 1048576} MB: split it into smaller sets.`);
  }
  return { list: out, total };
}

/**
 * Start a plan set, or resume this login's own unfinished one with exactly
 * the same sheets, filing and folder. → { id, partBytes, resumed, sheets }.
 */
async function planStart(c, authz, body) {
  const s = P.requireScope(authz);
  if (!lib.planCanAdd(s)) throw new LibraryError(403, lib.SALES_NO_PLANS);
  const sql = sqlOf(c);
  const b = body && typeof body === 'object' ? body : {};

  const { list, total } = sheetsFrom(b.sheets);

  const givenTitle = P.cleanTitle(b.title);
  if (givenTitle.length > P.TITLE_MAX) throw new LibraryError(400, `The title is too long (${P.TITLE_MAX} characters at most).`);
  const title = givenTitle || DEFAULT_TITLE;
  const note = P.cleanNote(b.note).split('\n').filter(l => !l.startsWith(P.SYSTEM_NOTE)).join('\n');
  if (note.length > P.NOTE_MAX) throw new LibraryError(400, `The note is too long (${P.NOTE_MAX} characters at most).`);

  // Never for sales, whoever asks — and then filed as any upload is.
  if (String(b.minLevel == null ? '' : b.minLevel).toLowerCase().trim() === 'sales') {
    throw new LibraryError(400, lib.PLAN_NOT_SALES);
  }
  const target = P.resolveTarget(s, { visibility: b.visibility, division: b.division, minLevel: b.minLevel }, 'plan set');
  if (target.minLevel === 'sales') throw new LibraryError(400, lib.PLAN_NOT_SALES);
  const folderId = P.folderIdFrom(b.folderId, 'folderId');

  let pin = [];
  if (folderId != null) {
    const sf = await P.withFolders(sql, s);
    if (!P.folderReadable(sf, folderId)) throw new LibraryError(404, P.NO_FOLDER);
    const folder = sf.folders.byId.get(folderId);
    if (!P.within(target, folder)) throw P.notWithin('file', folder, sf);
    pin = P.chainOf(sf, folderId);
  }

  const key = crypto.createHash('sha256').update(JSON.stringify([
    target.visibility, target.division, target.minLevel, folderId, list.map(x => [x.seq, x.size, x.sha]),
  ])).digest('hex');

  await sql`DELETE FROM mathis_library_docs
    WHERE company_code = ${s.companyCode} AND owner_id = ${s.userId}
      AND status = 'uploading' AND created_at < NOW() - INTERVAL '24 hours'`;

  // The same upload again (a dropped connection, a reloaded page): this
  // login's own, under a day old, not being finished, the same sheets in the
  // same order, filed the same way in the same folder.
  const same = await sql`SELECT d.id FROM mathis_plan_sets ps
    JOIN mathis_library_docs d ON d.id = ps.doc_id AND d.company_code = ps.company_code
    WHERE ps.company_code = ${s.companyCode} AND ps.upload_key = ${key}
      AND d.owner_id = ${s.userId} AND d.status = 'uploading' AND d.kind = ${PLAN_KIND}
      AND ps.stage = 'uploading' AND ps.finish_token IS NULL AND ps.split_from IS NULL
      AND d.created_at > NOW() - INTERVAL '24 hours'
      AND d.visibility = ${target.visibility} AND d.division IS NOT DISTINCT FROM ${target.division}
      AND d.min_level = ${target.minLevel} AND d.folder_id IS NOT DISTINCT FROM ${folderId}
    ORDER BY d.created_at DESC, d.id DESC LIMIT 1`;
  if (same[0]) {
    const id = Number(same[0].id);
    const rows = await sql`SELECT seq, size_bytes, sha256, part_count, status FROM mathis_plan_sheets
      WHERE doc_id = ${id} AND company_code = ${s.companyCode} ORDER BY seq`;
    const match = rows.length === list.length && rows.every((r, i) => Number(r.seq) === list[i].seq
      && Number(r.size_bytes) === list[i].size && String(r.sha256) === list[i].sha);
    if (match) {
      // A sheet whose check was claimed long ago and never finished is let
      // go, so sending it again checks it (it answers done: false).
      await sql`UPDATE mathis_plan_sheets SET status = 'uploading', claim_token = NULL, claimed_at = NULL, updated_at = NOW()
        WHERE doc_id = ${id} AND company_code = ${s.companyCode} AND status = 'checking'
          AND claimed_at < NOW() - ${CHECK_STALE}::interval`;
      return {
        id, partBytes: P.PART_BYTES, resumed: true,
        sheets: rows.map(r => ({ seq: Number(r.seq), partCount: Number(r.part_count), done: r.status === 'stored' })),
      };
    }
  }

  if ((await P.openUploads(sql, s)) >= P.MAX_OPEN_UPLOADS) throw P.tooManyOpen();

  // The document, its set and every sheet in one statement, with the
  // folder's chain pinned as read (re-filed since: 409; deleted: 404), and
  // the open-uploads limit held under starts sent at once (insertUnderLimit:
  // a set of up to 300 MB counts as one of them).
  let rows;
  try {
    rows = await P.insertUnderLimit(sql, s, F`WITH d AS (
        INSERT INTO mathis_library_docs
          (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
           content_type, kind, size_bytes, sha256, part_count, note, folder_id)
        SELECT ${s.companyCode}, ${s.userId}, ${safeText(authz.username, 60) || null}, ${target.visibility},
               ${target.division}, ${target.minLevel}, ${title}, ${title}, ${lib.PLAN_CONTENT_TYPE}, ${PLAN_KIND},
               ${total}, NULL, 0, ${note || null}, ${folderId}
        WHERE ${P.pinned(s, pin)} AND ${P.underOpenLimit(s)}
        RETURNING id, company_code),
      ps AS (
        INSERT INTO mathis_plan_sets (doc_id, company_code, sheet_count, total_bytes, upload_key, title_given)
        SELECT d.id, d.company_code, ${list.length}, ${total}, ${key}, ${Boolean(givenTitle)} FROM d
        RETURNING doc_id, company_code)
      INSERT INTO mathis_plan_sheets (doc_id, company_code, seq, source_name, size_bytes, sha256, part_count)
      SELECT ps.doc_id, ps.company_code, t.seq, t.name, t.size, t.sha, t.parts
      FROM ps, unnest(${list.map(x => x.seq)}::int[], ${list.map(x => x.name)}::text[], ${list.map(x => x.size)}::bigint[],
                      ${list.map(x => x.sha)}::text[], ${list.map(x => x.parts)}::int[]) AS t(seq, name, size, sha, parts)
      RETURNING doc_id, seq, part_count`, () => new LibraryError(409, P.FOLDER_CHANGED));
  } catch (err) {
    if (err instanceof LibraryError) throw err;
    if (folderId != null && P.isForeignKeyError(err)) throw new LibraryError(404, P.NO_FOLDER);
    if (P.isConflictError(err)) throw new LibraryError(409, P.FOLDER_CHANGED);
    throw err;
  }
  rows.sort((a, b2) => Number(a.seq) - Number(b2.seq));
  return {
    id: Number(rows[0].doc_id), partBytes: P.PART_BYTES, resumed: false,
    sheets: rows.map(r => ({ seq: Number(r.seq), partCount: Number(r.part_count), done: false })),
  };
}

// ── Parts, the check and the first pass ───────────────────────────────────

/**
 * One sheet's page read by the PDF reader (./doc-text.js extractLayout), in
 * at most `timeMs`. The readers running in one process share one memory
 * allowance, and past it the biggest is stopped (err.memory). doc-text.js
 * itself reads a sheet stopped beside other readers once more, alone; what
 * reaches here is either stopped beside others still (err.shared: the server
 * is busy, so 503 and the page sends the part again — the sheet was not too
 * big) or stopped reading alone, which throws SHEET_MEMORY — never "split it
 * into smaller files", which a one-page sheet cannot be.
 */
async function readSheetPage(buf, timeMs) {
  const dt = lib._deps.docText();
  try {
    return await dt.extractLayout(buf, { maxPages: 1, timeMs });
  } catch (err) {
    if (err && err.memory && err.shared) throw new LibraryError(503, READ_BUSY);
    if (err && err.memory) throw Object.assign(new Error(SHEET_MEMORY), { userFacing: true });
    throw err;
  }
}

/**
 * The free first pass over one sheet's bytes: its size, its text layer (with
 * contacts removed, at most SHEET_TEXT_MAX characters) and its title block,
 * the read given at most `timeMs`. A sheet that will not read comes back with
 * a plain problem; it throws only the 503 of a server too busy to read it
 * now (the page sends the part again).
 */
async function firstPass(buf, timeMs = FIRST_PASS_MS) {
  const t0 = Date.now();
  const out = {
    width: null, height: null, rotation: null, pageCount: null, text: null, words: 0, cut: false,
    scan: false, problem: null, scrubbed: 0, block: null, ms: 0,
  };
  try {
    if (!isPdf(buf)) {
      out.problem = 'This sheet is not a PDF, so nothing on it was read.';
      return out;
    }
    const r = await readSheetPage(buf, timeMs);
    const pg = r && Array.isArray(r.pages) ? r.pages[0] : null;
    out.pageCount = Number.isSafeInteger(r && r.pageCount) ? r.pageCount : null;
    if (!pg || pg.failed) {
      out.problem = 'This sheet could not be read (the PDF may be damaged). It is kept, but its text was not read.';
      return out;
    }
    out.width = pg.width;
    out.height = pg.height;
    out.rotation = pg.rotate || 0;
    const layer = sheets.textLayer(pg);
    // Only what can be kept is scrubbed: whole lines up to the first line
    // end past SHEET_TEXT_MAX (a line is at most 2,000 characters), so no
    // contact is cut in two before the scrub sees it — and a crafted sheet's
    // 700,000 characters are never run through it in this process.
    let raw = layer.text;
    if (raw.length > SHEET_TEXT_MAX) {
      const end = raw.indexOf('\n', SHEET_TEXT_MAX);
      if (end >= 0) { raw = raw.slice(0, end); out.cut = true; }
    }
    const scrubbed = sheets.scrubContacts(raw);
    let text = scrubbed.text;
    if (text.length > SHEET_TEXT_MAX) {
      text = text.slice(0, SHEET_TEXT_MAX).replace(/[\ud800-\udbff]$/, '');
      out.cut = true;
    }
    const shown = text.replace(/\s+/g, '').replace(/\[contactremoved\]/g, '').length;
    const c = pg.counts;
    // No text layer, or only a scanner's invisible OCR text over a picture
    // (hints at best: the picture decides). Either way, a scan.
    out.scan = shown < SCAN_MIN_CHARS || Boolean(c && c.images >= 1 && c.paths < 50 && c.invisible > 0);
    out.text = text || null;
    out.words = (text.match(/\S+/g) || []).length;
    const block = scrubDeep(sheets.titleBlock(pg));
    out.block = block.value;
    out.scrubbed = scrubbed.count + block.count;
    if (out.pageCount && out.pageCount > 1) {
      out.problem = `This sheet's file has ${out.pageCount} pages; only the first was read.`;
    }
  } catch (err) {
    if (err instanceof LibraryError) throw err;
    out.problem = P.readError(err);
  } finally {
    out.ms = Date.now() - t0;
  }
  return out;
}

/**
 * First passes one at a time in this process. A big drawing's reader takes
 * some 300 MB, and the readers of one process share 400 MB (./doc-text.js
 * PDF_MEMORY_BYTES): the page sends three sheets at once, and requests can
 * share an instance, so three reads at once had the biggest stopped and good
 * sheets stored unread. Queued, a sheet waits for the one before it; one
 * that has waited READ_QUEUE_MS gives way then (503, which the page sends
 * again) — on its own clock, not when its turn finally comes — and sooner if
 * waiting longer would leave its request too little time for a whole read
 * (`deadline`, the PUT's own end). The read is given what is left of the
 * PUT's time, FIRST_PASS_MS at most, retries for memory included, so a PUT
 * ends inside the function's 300 s: at worst 120 s waiting + a 60 s read.
 */
let firstPassTail = Promise.resolve();
function queuedFirstPass(buf, deadline = Date.now() + _deps.putBudgetMs) {
  let started = false, gaveUp = false, timer = null;
  const mine = firstPassTail.then(() => {
    if (gaveUp) return null;
    started = true;
    clearTimeout(timer);
    const timeMs = Math.min(FIRST_PASS_MS, deadline - Date.now());
    if (timeMs < READ_MIN_MS) throw new LibraryError(503, READ_BUSY);
    return firstPass(buf, timeMs);
  });
  firstPassTail = mine.then(() => {}, () => {});
  const waitMs = Math.max(0, Math.min(_deps.readQueueMs, deadline - Date.now() - FIRST_PASS_MS));
  const giveUp = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (started) return;
      gaveUp = true;
      reject(new LibraryError(503, READ_BUSY));
    }, waitMs);
  });
  giveUp.catch(() => {});
  return Promise.race([mine, giveUp]);
}

/**
 * Store one part of one sheet of the caller's own unfinished plan set. Every
 * part is partBytes but the sheet's last; sending a part again replaces it.
 * The sheet's last part in: its size and SHA-256 are checked, then the first
 * pass runs. → { ok, sheet, part, sheetDone, sheetsDone, sheetCount }.
 */
async function putSheetPart(c, authz, id, sheet, part, data) {
  const deadline = Date.now() + _deps.putBudgetMs;
  const s = P.requireScope(authz);
  const sql = sqlOf(c);
  const docId = P.toId(id);
  if (!docId) throw new LibraryError(400, 'id is required.');
  const seq = sheetNo(sheet);
  if (seq == null) throw new LibraryError(400, 'sheet must be a sheet number (1, 2, 3 …).');
  const k = partNo(part);
  if (k == null) throw new LibraryError(400, 'part must be a part number.');
  if (typeof data !== 'string' || !data) throw new LibraryError(400, 'data is required (the part as base64).');
  if (!P.isStrictBase64(data)) throw new LibraryError(400, 'data is not valid base64.');

  const doc = await P.ownRow(sql, s, docId);
  if (!doc) throw new LibraryError(404, NO_UPLOAD);
  if (doc.status !== 'uploading') {
    if (!(await P.ownRowReadable(sql, s, doc))) throw new LibraryError(404, NO_UPLOAD);
    throw new LibraryError(409, 'This upload has already been finished.');
  }
  if (!P.isPlanRow(doc)) throw new LibraryError(400, 'This upload is not a plan set: send its parts without a sheet number.');

  const sh = (await sql`SELECT id, seq, size_bytes, sha256, part_count, status FROM mathis_plan_sheets
    WHERE doc_id = ${docId} AND company_code = ${s.companyCode} AND seq = ${seq}`)[0];
  if (!sh) {
    const n = await sql`SELECT count(*)::int AS n FROM mathis_plan_sheets WHERE doc_id = ${docId} AND company_code = ${s.companyCode}`;
    throw new LibraryError(400, `sheet must be 1 to ${Number(n[0] && n[0].n) || 0} for this plan set.`);
  }
  const count = Number(sh.part_count);
  const size = Number(sh.size_bytes);
  if (k >= count) throw new LibraryError(400, `part must be 0 to ${count - 1} for sheet ${seq}.`);
  const expected = k < count - 1 ? P.PART_BYTES : size - P.PART_BYTES * (count - 1);
  const got = P.base64Bytes(data);
  if (got !== expected) throw new LibraryError(400, `Part ${k} of sheet ${seq} should be ${expected} bytes; it was ${got}.`);

  // The sheet goes back to 'uploading' with the part (a part sent again
  // after the check means the sheet is checked again). Not while its check
  // is under way — unless that check was claimed more than CHECK_STALE ago
  // and never finished (its request died with it): then it is taken over,
  // and the old claim can no longer write. Not once the set is being
  // finished.
  const put = await sql`WITH x AS (
      UPDATE mathis_plan_sheets t SET status = 'uploading', claim_token = NULL, claimed_at = NULL, updated_at = NOW()
      FROM mathis_library_docs d
      WHERE t.id = ${sh.id} AND t.company_code = ${s.companyCode} AND t.doc_id = ${docId}
        AND d.id = t.doc_id AND d.company_code = t.company_code AND d.owner_id = ${s.userId}
        AND d.status = 'uploading'
        AND (t.status IN ('uploading', 'stored') OR (t.status = 'checking' AND t.claimed_at < NOW() - ${CHECK_STALE}::interval))
        AND NOT EXISTS (SELECT 1 FROM mathis_plan_sets ps
                        WHERE ps.doc_id = d.id AND ps.company_code = d.company_code AND ps.finish_token IS NOT NULL)
      RETURNING t.id, t.company_code)
    INSERT INTO mathis_plan_sheet_parts (sheet_id, company_code, part_no, bytes)
    SELECT x.id, x.company_code, ${k}, decode(${data}, 'base64') FROM x
    ON CONFLICT (sheet_id, part_no) DO UPDATE SET bytes = EXCLUDED.bytes
    RETURNING part_no`;
  if (!put.length) {
    const now = (await sql`SELECT t.status, d.status AS doc_status,
        EXISTS (SELECT 1 FROM mathis_plan_sets ps WHERE ps.doc_id = d.id AND ps.company_code = d.company_code
                AND ps.finish_token IS NOT NULL) AS finishing
      FROM mathis_plan_sheets t
      JOIN mathis_library_docs d ON d.id = t.doc_id AND d.company_code = t.company_code
      WHERE t.id = ${sh.id} AND t.company_code = ${s.companyCode}`)[0];
    if (now && now.doc_status === 'uploading' && now.finishing) throw new LibraryError(409, FINISHING);
    if (now && now.doc_status === 'uploading' && now.status === 'checking') {
      throw new LibraryError(409, `Sheet ${seq} is being checked just now. Send this part again in a moment.`, CHECKING);
    }
    throw new LibraryError(409, 'This upload has already been finished.');
  }

  const sheetDone = await checkSheet(sql, s, docId, sh, deadline);
  const done = await sql`SELECT count(*) FILTER (WHERE status = 'stored')::int AS done, count(*)::int AS n
    FROM mathis_plan_sheets WHERE doc_id = ${docId} AND company_code = ${s.companyCode}`;
  return {
    ok: true, sheet: seq, part: k, sheetDone,
    sheetsDone: Number(done[0] && done[0].done) || 0, sheetCount: Number(done[0] && done[0].n) || 0,
  };
}

/**
 * When every part of a sheet is in, claim it, check its size and SHA-256 and
 * run the first pass. → whether the sheet is stored. Throws the 422 when the
 * bytes do not match (its parts are cleared, so it is simply sent again).
 */
async function checkSheet(sql, s, docId, sh, deadline) {
  const count = Number(sh.part_count);
  const info = await sql`SELECT count(*)::int AS n, coalesce(sum(octet_length(bytes)), 0)::bigint AS bytes
    FROM mathis_plan_sheet_parts WHERE sheet_id = ${sh.id} AND company_code = ${s.companyCode}`;
  if (Number(info[0].n) < count) return false;

  const tok = token();
  const claimed = await sql`UPDATE mathis_plan_sheets SET status = 'checking', claim_token = ${tok}, claimed_at = NOW(), updated_at = NOW()
    WHERE id = ${sh.id} AND company_code = ${s.companyCode} AND doc_id = ${docId}
      AND (status = 'uploading' OR (status = 'checking' AND claimed_at < NOW() - ${CHECK_STALE}::interval))
    RETURNING id`;
  if (!claimed.length) {
    const now = (await sql`SELECT status FROM mathis_plan_sheets WHERE id = ${sh.id} AND company_code = ${s.companyCode}`)[0];
    return Boolean(now && now.status === 'stored');
  }
  try {
    return await checkClaimed(sql, s, sh, tok, deadline);
  } catch (err) {
    // Whatever went wrong (the database out of reach for a moment, the
    // function stopped), the sheet must not stay claimed: back to
    // 'uploading' with its parts, so the part sent again checks it again.
    // If even this cannot be written, the claim goes stale and the next part
    // takes it over (putSheetPart).
    await sql`UPDATE mathis_plan_sheets SET status = 'uploading', claim_token = NULL, claimed_at = NULL, updated_at = NOW()
      WHERE id = ${sh.id} AND company_code = ${s.companyCode} AND claim_token = ${tok}`.catch(() => {});
    throw err;
  }
}

/** The claimed sheet's bytes checked and its first pass stored. → whether it is stored; throws the 422. */
async function checkClaimed(sql, s, sh, tok, deadline) {
  const count = Number(sh.part_count);
  const size = Number(sh.size_bytes);
  const pieces = [];
  for (let k = 0; k < count; k++) {
    const r = await sql`SELECT translate(encode(bytes, 'base64'), chr(10), '') AS data FROM mathis_plan_sheet_parts
      WHERE sheet_id = ${sh.id} AND company_code = ${s.companyCode} AND part_no = ${k}`;
    if (!r[0]) { pieces.length = 0; break; }
    pieces.push(Buffer.from(String(r[0].data).replace(/\s+/g, ''), 'base64'));
  }
  const buf = Buffer.concat(pieces);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  if (!pieces.length || buf.length !== size || sha !== String(sh.sha256).toLowerCase()) {
    // Cleared only while the claim is still this request's, in one statement:
    // a claim taken over meanwhile (it went stale while this read) belongs to
    // a newer check, reading parts that may have been sent again since.
    const mine = await sql`WITH mine AS (
        UPDATE mathis_plan_sheets SET status = 'uploading', claim_token = NULL, claimed_at = NULL, updated_at = NOW()
        WHERE id = ${sh.id} AND company_code = ${s.companyCode} AND claim_token = ${tok}
        RETURNING id),
      gone AS (
        DELETE FROM mathis_plan_sheet_parts
        WHERE sheet_id IN (SELECT id FROM mine) AND company_code = ${s.companyCode}
        RETURNING 1)
      SELECT (SELECT count(*) FROM mine)::int AS mine`;
    if (!Number(mine[0] && mine[0].mine)) {
      const now = (await sql`SELECT status FROM mathis_plan_sheets WHERE id = ${sh.id} AND company_code = ${s.companyCode}`)[0];
      return Boolean(now && now.status === 'stored');
    }
    throw new LibraryError(422, `Sheet ${Number(sh.seq)} didn't arrive intact. Send it again.`);
  }

  const fp = await queuedFirstPass(buf, deadline);
  const b = fp.block || {};
  const stored = await sql`UPDATE mathis_plan_sheets SET
      status = 'stored', claim_token = NULL, claimed_at = NULL,
      width_pt = ${fp.width}, height_pt = ${fp.height}, rotation = ${fp.rotation}, page_count = ${fp.pageCount},
      text_words = ${fp.words}, text_layer = ${fp.text}, text_cut = ${fp.cut}, scan = ${fp.scan},
      problem = ${fp.problem}, scrubbed = ${fp.scrubbed}, first_pass_ms = ${fp.ms},
      title_block = ${fp.block ? JSON.stringify(fp.block) : null}::jsonb,
      sheet_number = ${b.number || null}, sheet_title = ${b.title || null}, project_title = ${b.project || null},
      revision = ${b.revision || null}, revision_date = ${b.revisionDate || null},
      updated_at = NOW()
    WHERE id = ${sh.id} AND company_code = ${s.companyCode} AND claim_token = ${tok}
    RETURNING id`;
  return stored.length > 0;
}

// ── Finishing: group, split, chunks ───────────────────────────────────────

// A sheet's row without its text layer (up to SHEET_TEXT_MAX characters
// each, 200 sheets to a set): that is read only to make chunks, a batch at a
// time (withTexts), so no answer from the database holds every sheet's text.
const SHEET_COLS = F`sh.id, sh.doc_id, sh.seq, sh.source_name, sh.size_bytes, sh.status, sh.scan, sh.problem,
  coalesce(octet_length(sh.text_layer), 0) AS text_bytes, sh.text_cut, sh.text_words, sh.title_block,
  sh.sheet_number, sh.sheet_title, sh.project_title, sh.revision, sh.revision_date`;

async function sheetsOf(sql, s, docIds) {
  return run(sql, F`SELECT ${SHEET_COLS} FROM mathis_plan_sheets sh
    WHERE sh.company_code = ${s.companyCode} AND sh.doc_id = ANY(${docIds}::bigint[])
    ORDER BY sh.seq`);
}

/** The rows (from sheetsOf) with their text layers, read about _deps.textBatchBytes at a time. → new rows, same order. */
async function withTexts(sql, s, rows) {
  const text = new Map();
  const want = rows.filter(r => Number(r.text_bytes) > 0);
  for (let i = 0; i < want.length;) {
    const ids = [];
    let bytes = 0;
    while (i < want.length && (!ids.length || bytes + Number(want[i].text_bytes) <= _deps.textBatchBytes)) {
      bytes += Number(want[i].text_bytes);
      ids.push(Number(want[i].id));
      i++;
    }
    const got = await sql`SELECT id, text_layer FROM mathis_plan_sheets
      WHERE company_code = ${s.companyCode} AND id = ANY(${ids}::bigint[])`;
    for (const g of got) text.set(Number(g.id), g.text_layer);
  }
  return rows.map(r => ({ ...r, text_layer: text.get(Number(r.id)) || null }));
}

/** How a sheet names itself in a header or the index. */
function sheetLabel(sh) {
  const no = sh.sheet_number ? `sheet ${sh.sheet_number}` : 'sheet (no number read)';
  const title = sh.sheet_title || (sh.source_name ? `file ${sh.source_name}` : null);
  return title ? `${no} — ${title}` : no;
}

/** The index lines of a set: one a sheet, in order. */
function indexLines(rows) {
  return rows.map((sh, i) => {
    const bits = [`Page ${i + 1}: ${sh.sheet_number || '(no number)'} — ${sh.sheet_title || '(no title read)'}`];
    if (sh.revision) bits.push(`revision ${sh.revision}`);
    if (sh.revision_date) bits.push(`dated ${sh.revision_date}`);
    if (sh.scan) bits.push('scan, not read yet');
    else if (sh.problem && !(sh.text_layer || Number(sh.text_bytes) > 0)) bits.push('text not read');
    return bits.join(', ');
  });
}

/**
 * A set's chunks: the sheet index first (chunk 1, no page), then each sheet's
 * text layer under a header naming the set, the sheet and its 1-based page,
 * in every chunk of it. → [{ chunkNo, page, body }].
 */
function chunksFor(title, rows) {
  const out = [];
  const max = P.CHUNK_CHARS;
  const head = `Sheet index of the plan set "${title}" (${rows.length} sheet${rows.length === 1 ? '' : 's'}). `
    + 'Read from each sheet\'s title block and text layer only: notes and callouts drawn as lines have not been read yet.';
  let cur = head;
  for (const line of indexLines(rows)) {
    if (cur.length + 1 + line.length > max) {
      out.push({ page: null, body: cur });
      cur = `Sheet index of the plan set "${title}", continued.`;
    }
    cur += '\n' + line;
  }
  out.push({ page: null, body: cur });

  const docText = lib._deps.docText();
  rows.forEach((sh, i) => {
    const page = i + 1;
    const where = `Plan set "${title}", ${sheetLabel(sh)} (page ${page})`;
    const text = sh.scan ? '' : P.cleanText(sh.text_layer || '').trim();
    let header;
    if (sh.scan) header = `${where} — ${SCAN_ONLY}.`;
    else if (!text) {
      header = `${where} — ${sh.problem ? `its text could not be read (${safeText(sh.problem, 200)})` : 'it has no text layer'}; nothing on this sheet has been read yet.`;
    } else {
      header = `${where} — ${TEXT_ONLY}.`;
      if (sh.text_cut) header += ` Only the first ${SHEET_TEXT_MAX.toLocaleString('en-US')} characters of its text layer were kept.`;
    }
    if (!text) { out.push({ page, body: header }); return; }
    const pieces = docText.chunkPages([{ page, text: `${header}\n${text}`, continued: `${where}, continued — ${TEXT_ONLY}.` }], { size: max });
    for (const p of pieces) out.push({ page, body: p.body });
  });
  return out.map((ch, i) => ({ chunkNo: i + 1, page: ch.page, body: ch.body }));
}

/** Replace a set's chunks (it is still 'uploading', so nobody searches them yet). */
async function writeSetChunks(sql, s, docId, chunks) {
  await sql`DELETE FROM mathis_library_chunks WHERE doc_id = ${docId} AND company_code = ${s.companyCode}`;
  for (let i = 0; i < chunks.length; i += P.CHUNK_BATCH) {
    const batch = chunks.slice(i, i + P.CHUNK_BATCH);
    await sql`INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body)
      SELECT ${docId}, ${s.companyCode}, t.n, t.p, t.b
      FROM unnest(${batch.map(x => x.chunkNo)}::int[], ${batch.map(x => x.page)}::int[], ${batch.map(x => x.body)}::text[]) AS t(n, p, b)`;
  }
}

/** The most frequent non-empty value, the first seen on a tie. */
function commonest(values) {
  const n = new Map();
  let best = null, bestN = 0;
  for (const v of values) {
    if (!v) continue;
    const k = sheets.normProject(v);
    if (!k) continue;
    n.set(k, (n.get(k) || 0) + 1);
    if (n.get(k) > bestN) { best = v; bestN = n.get(k); }
  }
  return best;
}

const titleOf = v => P.cleanTitle(v).slice(0, P.TITLE_MAX) || null;

/** What finishing answers: { sets: [{ id, title, sheetCount }], split }. */
function finishAnswer(result) {
  const r = parseJson(result) || {};
  return {
    sets: (Array.isArray(r.sets) ? r.sets : []).map(x => ({ id: Number(x.id), title: String(x.title || ''), sheetCount: Number(x.sheetCount) || 0 })),
    split: Boolean(r.split),
  };
}

/**
 * Finish the caller's own plan set: every sheet must be in. Groups the
 * sheets into projects, splits when the grouping is clear (one statement),
 * writes each set's chunks while the sets are still 'uploading', then marks
 * every set ready in one statement. A second call answers the same.
 */
async function planFinish(c, authz, id) {
  const s = P.requireScope(authz);
  const sql = sqlOf(c);
  let docId = P.toId(id);
  if (!docId) throw new LibraryError(400, 'id is required.');

  let doc = await P.ownRow(sql, s, docId);
  if (!doc || !P.isPlanRow(doc)) {
    if (doc && doc.status !== 'uploading' && !(await P.ownRowReadable(sql, s, doc))) throw new LibraryError(404, NO_UPLOAD);
    if (doc) throw new LibraryError(400, 'This upload is not a plan set.');
    throw new LibraryError(404, NO_UPLOAD);
  }
  let ps = await setRow(sql, s, docId);
  if (!ps) throw new LibraryError(404, NO_UPLOAD);
  // Finishing names the upload: a set split from it finishes it all.
  if (ps.split_from != null && Number(ps.split_from) !== docId) {
    const first = await P.ownRow(sql, s, Number(ps.split_from));
    const firstPs = first && P.isPlanRow(first) ? await setRow(sql, s, Number(first.id)) : null;
    if (firstPs && Number(firstPs.split_from) === Number(first.id)) { doc = first; ps = firstPs; docId = Number(first.id); }
  }

  const answered = async () => {
    if (doc.status !== 'uploading' && !(await P.ownRowReadable(sql, s, doc))) throw new LibraryError(404, NO_UPLOAD);
    return finishAnswer(ps.finish_result);
  };
  if (ps.stage !== 'uploading') return answered();

  // Claim the finish. Another call holding a fresh claim: wait for it.
  const tok = token();
  const started = Date.now();
  for (;;) {
    const claimed = await sql`UPDATE mathis_plan_sets ps SET finish_token = ${tok}, finish_claimed_at = NOW(), updated_at = NOW()
      FROM mathis_library_docs d
      WHERE ps.doc_id = ${docId} AND ps.company_code = ${s.companyCode}
        AND d.id = ps.doc_id AND d.company_code = ps.company_code AND d.owner_id = ${s.userId}
        AND d.status = 'uploading' AND ps.stage = 'uploading'
        AND (ps.finish_token IS NULL OR ps.finish_claimed_at < NOW() - INTERVAL '10 minutes')
      RETURNING ps.doc_id`;
    if (claimed.length) break;
    doc = await P.ownRow(sql, s, docId);
    ps = doc ? await setRow(sql, s, docId) : null;
    if (!doc || !ps) throw new LibraryError(404, NO_UPLOAD);
    if (ps.stage !== 'uploading') return answered();
    if (Date.now() - started > FINISH_WAIT_MS) throw new LibraryError(409, FINISHING);
    await _deps.sleep(FINISH_POLL_MS);
  }

  try {
    return await finishClaimed(sql, s, doc, ps, tok);
  } catch (err) {
    // Let go of the claim, so the owner can send the missing sheet and finish.
    await sql`UPDATE mathis_plan_sets SET finish_token = NULL, finish_claimed_at = NULL, updated_at = NOW()
      WHERE company_code = ${s.companyCode} AND finish_token = ${tok} AND stage = 'uploading'`.catch(() => {});
    throw err;
  }
}

async function finishClaimed(sql, s, doc, ps, tok) {
  const docId = Number(doc.id);
  const already = ps.split_from != null;
  // A split that went through before a crash: its sets carry the claim too.
  let group = [docId];
  if (already) {
    const sib = await sql`UPDATE mathis_plan_sets SET finish_token = ${tok}, finish_claimed_at = NOW(), updated_at = NOW()
      WHERE company_code = ${s.companyCode} AND split_from = ${docId} AND stage = 'uploading'
      RETURNING doc_id, split_index`;
    group = sib.sort((a, b) => Number(a.split_index) - Number(b.split_index)).map(r => Number(r.doc_id));
    if (!group.includes(docId)) group.unshift(docId);
  }

  let rows = await sheetsOf(sql, s, group);
  if (rows.length !== Number(ps.sheet_count) && !already) {
    throw new LibraryError(409, 'This plan set is missing sheets. Start it again.');
  }
  const missing = rows.find(r => r.status !== 'stored');
  if (missing) throw new LibraryError(409, `Sheet ${Number(missing.seq)} hasn't arrived yet.`);

  // Each sheet's project, agreed across the upload (a drawing's label that
  // reached into one title block does not make a new project).
  const blocks = rows.map(r => parseJson(r.title_block) || {});
  const agreed = sheets.agreedProjects(rows.map((r, i) => ({ project: r.project_title, candidates: blocks[i].candidates || [] })));
  const given = Boolean(ps.title_given);
  const baseTitle = titleOf(doc.title) || DEFAULT_TITLE;
  const notes = [];

  let sets;   // [{ id, rows, title }]
  if (already) {
    sets = group.map(gid => ({ id: gid, rows: rows.filter(r => Number(r.doc_id) === gid) })).filter(x => x.rows.length);
    for (const x of sets) {
      const t = (await sql`SELECT title FROM mathis_library_docs WHERE id = ${x.id} AND company_code = ${s.companyCode}`)[0];
      x.title = titleOf(t && t.title) || baseTitle;
    }
  } else {
    const g = sheets.groupSheets(rows.map((r, i) => ({
      number: r.sheet_number, project: agreed[i], cover: Boolean(blocks[i].cover), scan: Boolean(r.scan),
    })));
    const groups = g.clear && g.groups.length <= MAX_SPLIT ? g.groups : [rows.map((_, i) => i)];
    if (!(g.clear && groups.length > 1) && g.maybeSeveral) notes.push(MAYBE_SEVERAL);
    const projectOf = idx => {
      const first = idx[0];
      const cover = idx.find(i => blocks[i].cover);
      return titleOf(agreed[cover != null ? cover : first]) || titleOf(commonest(idx.map(i => agreed[i])));
    };
    if (groups.length === 1) {
      sets = [{ id: docId, rows, title: given ? baseTitle : (projectOf(groups[0]) || baseTitle) }];
    } else {
      const ids = await sql`SELECT nextval('mathis_library_docs_id_seq') AS id
        FROM mathis_plan_sets ps, generate_series(1, ${groups.length - 1})
        WHERE ps.doc_id = ${docId} AND ps.company_code = ${s.companyCode}`;
      if (ids.length !== groups.length - 1) throw new LibraryError(409, FINISHING);
      sets = groups.map((idx, k) => ({
        id: k === 0 ? docId : Number(ids[k - 1].id),
        rows: idx.map(i => rows[i]),
        title: projectOf(idx) || `${baseTitle} (${k + 1} of ${groups.length})`,
      }));
      const wholeTitle = given ? baseTitle : titleOf(sets.map(x => x.title).join(' / ')) || baseTitle;
      const filing = JSON.stringify({
        visibility: doc.visibility, division: doc.division || null, minLevel: doc.min_level,
        folderId: doc.folder_id == null ? null : Number(doc.folder_id), title: wholeTitle, titleGiven: given,
      });
      const others = sets.slice(1);
      const moves = others.flatMap(x => x.rows.map(r => [Number(r.id), x.id]));
      const bytesOf = x => x.rows.reduce((n, r) => n + Number(r.size_bytes), 0);
      // One statement: the new sets, their sheets moved, the first set
      // trimmed. All stay 'uploading' until their chunks are written.
      const split = await run(sql, F`WITH base AS (
          SELECT d.id, d.company_code, d.owner_id, d.owner_name, d.visibility, d.division, d.min_level,
                 d.content_type, d.kind, d.note, d.folder_id, d.created_at
          FROM mathis_library_docs d
          JOIN mathis_plan_sets p ON p.doc_id = d.id AND p.company_code = d.company_code
          WHERE d.id = ${docId} AND d.company_code = ${s.companyCode} AND d.owner_id = ${s.userId}
            AND d.status = 'uploading' AND p.finish_token = ${tok} AND p.split_from IS NULL
          FOR UPDATE OF p),
        g AS (SELECT * FROM unnest(${others.map(x => x.id)}::bigint[], ${others.map((_, k) => k + 1)}::int[],
                                   ${others.map(x => x.title)}::text[], ${others.map(x => x.rows.length)}::int[],
                                   ${others.map(bytesOf)}::bigint[]) AS g(id, idx, title, n, bytes)),
        nd AS (
          INSERT INTO mathis_library_docs (id, company_code, owner_id, owner_name, visibility, division, min_level,
              title, filename, content_type, kind, size_bytes, sha256, part_count, note, folder_id, status, created_at)
          SELECT g.id, base.company_code, base.owner_id, base.owner_name, base.visibility, base.division, base.min_level,
                 g.title, g.title, base.content_type, base.kind, g.bytes, NULL, 0, base.note, base.folder_id,
                 'uploading', base.created_at
          FROM base, g RETURNING id),
        nps AS (
          INSERT INTO mathis_plan_sets (doc_id, company_code, stage, sheet_count, total_bytes, split_from, split_index,
              split_filing, finish_token, finish_claimed_at, title_given)
          SELECT g.id, base.company_code, 'uploading', g.n, g.bytes, base.id, g.idx, ${filing}::jsonb, ${tok}, NOW(), ${given}
          FROM base, g RETURNING doc_id),
        mv AS (
          UPDATE mathis_plan_sheets sh SET doc_id = m.doc, updated_at = NOW()
          FROM unnest(${moves.map(m => m[0])}::bigint[], ${moves.map(m => m[1])}::bigint[]) AS m(sid, doc), base
          WHERE sh.id = m.sid AND sh.company_code = base.company_code AND sh.doc_id = base.id
          RETURNING sh.id),
        od AS (
          UPDATE mathis_library_docs d SET title = ${sets[0].title}, filename = ${sets[0].title},
              size_bytes = ${bytesOf(sets[0])}, updated_at = NOW()
          FROM base WHERE d.id = base.id AND d.company_code = base.company_code
          RETURNING d.id)
        UPDATE mathis_plan_sets p SET split_from = base.id, split_index = 0, split_filing = ${filing}::jsonb,
            sheet_count = ${sets[0].rows.length}, total_bytes = ${bytesOf(sets[0])}, updated_at = NOW()
        FROM base
        WHERE p.doc_id = base.id AND p.company_code = base.company_code
          AND (SELECT count(*) FROM nd) = ${others.length} AND (SELECT count(*) FROM nps) = ${others.length}
          AND (SELECT count(*) FROM mv) = ${moves.length} AND (SELECT count(*) FROM od) = 1
        RETURNING p.doc_id`);
      if (!split.length) throw new LibraryError(409, FINISHING);
      console.info(`[mathis-library] company ${s.companyCode}: plan set ${docId} split into ${sets.length} sets `
        + `(${sets.map(x => x.rows.length).join('+')} sheets).`);
    }
  }

  // The agreed project on each sheet, then each set's chunks.
  const pj = rows.map((r, i) => [Number(r.id), agreed[i] ? titleOf(agreed[i]) : null, r.project_title || null])
    .filter(x => x[1] !== x[2]);
  if (pj.length) {
    await sql`UPDATE mathis_plan_sheets sh SET project_title = t.p, updated_at = NOW()
      FROM unnest(${pj.map(x => x[0])}::bigint[], ${pj.map(x => x[1])}::text[]) AS t(id, p)
      WHERE sh.id = t.id AND sh.company_code = ${s.companyCode}`;
  }
  const made = [];
  for (const x of sets) {
    const chunks = chunksFor(x.title, await withTexts(sql, s, x.rows));
    await writeSetChunks(sql, s, x.id, chunks);
    made.push({ id: x.id, title: x.title, pages: x.rows.length, chars: chunks.reduce((n, ch) => n + ch.body.length, 0) });
  }

  // Ready, every set at once — or none of them.
  const result = { sets: made.map(m => ({ id: m.id, title: m.title, sheetCount: m.pages })), split: made.length > 1 };
  const userNote = P.userNoteOf(doc.note);
  const note = [userNote, ...notes.map(n => P.SYSTEM_NOTE + n)].filter(Boolean).join('\n') || null;
  const ids = made.map(m => m.id);
  const flipped = await sql`WITH r AS (
      SELECT * FROM unnest(${ids}::bigint[], ${made.map(m => m.title)}::text[], ${made.map(m => m.chars)}::int[],
                           ${made.map(m => m.pages)}::int[]) AS r(id, title, chars, pages)),
    ok AS (SELECT (SELECT count(*) FROM mathis_plan_sets p
                    WHERE p.company_code = ${s.companyCode} AND p.doc_id = ANY(${ids}::bigint[])
                      AND p.finish_token = ${tok} AND p.stage = 'uploading') = ${ids.length}
              AND (SELECT count(*) FROM mathis_library_docs d
                    WHERE d.company_code = ${s.companyCode} AND d.id = ANY(${ids}::bigint[]) AND d.status = 'uploading') = ${ids.length} AS go),
    ps AS (UPDATE mathis_plan_sets p SET stage = 'ready', finish_token = NULL, finish_claimed_at = NULL,
              finish_result = ${JSON.stringify(result)}::jsonb, updated_at = NOW()
           FROM r WHERE p.doc_id = r.id AND p.company_code = ${s.companyCode} AND (SELECT go FROM ok)
           RETURNING p.doc_id)
    UPDATE mathis_library_docs d SET status = 'ready', title = r.title, filename = r.title, text_chars = r.chars,
        pages = r.pages, note = ${note}, error = NULL, updated_at = NOW()
    FROM r WHERE d.id = r.id AND d.company_code = ${s.companyCode} AND (SELECT go FROM ok)
      AND (SELECT count(*) FROM ps) = ${ids.length}
    RETURNING d.id`;
  if (flipped.length !== ids.length) throw new LibraryError(409, FINISHING);
  console.info(`[mathis-library] company ${s.companyCode}: user ${s.userId} finished plan set ${docId}: `
    + `${rows.length} sheet(s) in ${made.length} set(s).`);
  return result;
}

// ── Merging back ──────────────────────────────────────────────────────────

/**
 * The sets split from one upload, back into one (any of them names the
 * group). The login must be able to change every one it can read (one it
 * cannot read is left out, untouched, as if gone), and none may have been
 * re-filed or moved since the split. Titled as the upload was, if it was
 * given a title, else from the merged sets' titles. → { document }.
 */
async function planMerge(c, authz, id) {
  const s0 = P.requireScope(authz);
  const sql = sqlOf(c);
  const docId = P.toId(id);
  if (!docId) throw new LibraryError(400, 'id is required.');
  const s = await P.withFolders(sql, s0);
  const row = await P.readableRow(sql, s, docId);
  if (!row) throw new LibraryError(404, NO_DOC);
  if (!P.isPlanRow(row)) throw new LibraryError(400, 'This document is not a plan set.');
  const ps = await setRow(sql, s, docId);
  if (!ps || ps.split_from == null) throw new LibraryError(409, 'This plan set was not split, so there is nothing to merge back.');
  const from = Number(ps.split_from);

  const split = await run(sql, F`SELECT ${P.DOC_COLS}, ${P.DOC_CHAIN}, p.split_index, p.split_filing, p.stage
    FROM mathis_plan_sets p
    JOIN mathis_library_docs d ON d.id = p.doc_id AND d.company_code = p.company_code
    WHERE p.company_code = ${s.companyCode} AND p.split_from = ${from}
    ORDER BY p.split_index, d.id`);
  // A set this login cannot read is treated as not there (as the plan meta
  // treats it): it is left out of the merge and kept as it is, so whether
  // it exists changes nothing in the answer (nor does the statement below
  // look at it).
  const all = split.filter(r => P.readableBy(s, r) && P.readableNow(s, r));
  if (all.some(r => !P.manageableBy(s, r))) {
    throw new LibraryError(403, 'You can merge these plan sets back only if you can change every one of them.');
  }
  if (all.length < 2) throw new LibraryError(409, 'The other sets split from this upload are gone, so there is nothing to merge back.');
  if (all.some(r => r.status !== 'ready' || r.stage !== 'ready')) throw new LibraryError(409, FINISHING);
  for (const r of all) {
    const f = parseJson(r.split_filing) || {};
    const same = r.visibility === f.visibility && (r.division || null) === (f.division || null) && r.min_level === f.minLevel
      && (r.folder_id == null ? null : Number(r.folder_id)) === (f.folderId == null ? null : Number(f.folderId));
    if (!same) {
      throw new LibraryError(409, `"${safeText(r.title, 120)}" was re-filed or moved after the upload was split, so the sets can't be merged back. `
        + 'File it as the others are, then try again.');
    }
  }

  const target = all[0];
  const targetId = Number(target.id);
  const others = all.slice(1).map(r => Number(r.id));
  const filing = parseJson(target.split_filing) || {};
  // The title the upload was given, or else the merged sets' own titles as
  // they stand now (a set deleted or left out names nothing in it).
  const own = [];
  for (const r of all) { const t = titleOf(r.title); if (t && !own.includes(t)) own.push(t); }
  const title = (filing.titleGiven && titleOf(filing.title)) || titleOf(own.join(' / ')) || DEFAULT_TITLE;
  const rows = await sheetsOf(sql, s, all.map(r => Number(r.id)));
  const chunks = chunksFor(title, await withTexts(sql, s, rows));
  const chars = chunks.reduce((n, ch) => n + ch.body.length, 0);
  const bytes = rows.reduce((n, r) => n + Number(r.size_bytes), 0);
  const result = { sets: [{ id: targetId, title, sheetCount: rows.length }], split: false };
  const pin = [];
  for (const r of all) for (const f of P.chainOf(s, r.folder_id)) if (!pin.includes(f)) pin.push(f);

  // The merged chunks staged first, a batch at a time, under this merge's
  // token (what a merge that died left behind is cleared on the way). Then
  // one statement: every set still as read (filing, folder, its chain), the
  // sheets moved to the first, the others deleted, its chunks replaced by the
  // staged ones (every one of them, or nothing happens); the staged rows
  // cleared either way.
  const tok = token();
  let done;
  try {
    await sql`DELETE FROM mathis_plan_merge_chunks WHERE doc_id = ${targetId} AND company_code = ${s.companyCode}
      AND created_at < NOW() - ${MERGE_STAGE_AGE}::interval`;
    for (let i = 0; i < chunks.length; i += _deps.mergeBatchChunks) {
      const batch = chunks.slice(i, i + _deps.mergeBatchChunks);
      await sql`INSERT INTO mathis_plan_merge_chunks (doc_id, company_code, merge_token, chunk_no, page, body)
        SELECT ${targetId}, ${s.companyCode}, ${tok}, t.n, t.p, t.b
        FROM unnest(${batch.map(x => x.chunkNo)}::int[], ${batch.map(x => x.page)}::int[], ${batch.map(x => x.body)}::text[]) AS t(n, p, b)`;
    }
    done = await run(sql, F`WITH e AS (
        SELECT * FROM unnest(${all.map(r => Number(r.id))}::bigint[], ${all.map(r => r.visibility)}::text[],
                             ${all.map(r => r.division || null)}::text[], ${all.map(r => r.min_level)}::text[],
                             ${all.map(r => (r.folder_id == null ? null : Number(r.folder_id)))}::bigint[])
          AS e(id, visibility, division, min_level, folder_id)),
      ok AS (SELECT (SELECT count(*) FROM mathis_library_docs d
                       JOIN e ON e.id = d.id
                       JOIN mathis_plan_sets p ON p.doc_id = d.id AND p.company_code = d.company_code
                      WHERE d.company_code = ${s.companyCode} AND d.status = 'ready' AND p.split_from = ${from}
                        AND d.visibility = e.visibility AND d.division IS NOT DISTINCT FROM e.division
                        AND d.min_level = e.min_level AND d.folder_id IS NOT DISTINCT FROM e.folder_id) = ${all.length}
                AND (SELECT count(*) FROM mathis_plan_merge_chunks t
                      WHERE t.doc_id = ${targetId} AND t.company_code = ${s.companyCode} AND t.merge_token = ${tok}) = ${chunks.length}
                AND ${P.pinned(s, pin)} AS go),
      mv AS (UPDATE mathis_plan_sheets sh SET doc_id = ${targetId}, updated_at = NOW()
             WHERE sh.company_code = ${s.companyCode} AND sh.doc_id = ANY(${others}::bigint[]) AND (SELECT go FROM ok)
             RETURNING sh.id),
      delc AS (DELETE FROM mathis_library_chunks c WHERE c.company_code = ${s.companyCode} AND c.doc_id = ${targetId}
               AND (SELECT go FROM ok) RETURNING c.chunk_no),
      deld AS (DELETE FROM mathis_library_docs d WHERE d.company_code = ${s.companyCode} AND d.id = ANY(${others}::bigint[])
               AND (SELECT go FROM ok) AND (SELECT count(*) FROM mv) >= 0 RETURNING d.id),
      ins AS (INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body)
              SELECT ${targetId}, ${s.companyCode}, t.chunk_no, t.page, t.body
              FROM mathis_plan_merge_chunks t
              WHERE t.doc_id = ${targetId} AND t.company_code = ${s.companyCode} AND t.merge_token = ${tok}
                AND (SELECT go FROM ok) AND (SELECT count(*) FROM delc) >= 0 AND (SELECT count(*) FROM deld) >= 0
              RETURNING 1),
      dels AS (DELETE FROM mathis_plan_merge_chunks t
               WHERE t.doc_id = ${targetId} AND t.company_code = ${s.companyCode} AND t.merge_token = ${tok}
               RETURNING 1),
      ups AS (UPDATE mathis_plan_sets p SET split_from = NULL, split_index = NULL, split_filing = NULL,
                  sheet_count = ${rows.length}, total_bytes = ${bytes}, title_given = ${Boolean(filing.titleGiven)},
                  finish_result = ${JSON.stringify(result)}::jsonb, updated_at = NOW()
              WHERE p.doc_id = ${targetId} AND p.company_code = ${s.companyCode} AND (SELECT go FROM ok)
              RETURNING 1)
      UPDATE mathis_library_docs d SET title = ${title}, filename = ${title}, pages = ${rows.length},
          text_chars = ${chars}, size_bytes = ${bytes}, updated_at = NOW()
      WHERE d.id = ${targetId} AND d.company_code = ${s.companyCode} AND (SELECT go FROM ok)
        AND (SELECT count(*) FROM ins) = ${chunks.length} AND (SELECT count(*) FROM ups) = 1
      RETURNING d.id`);
  } catch (err) {
    await sql`DELETE FROM mathis_plan_merge_chunks WHERE doc_id = ${targetId} AND company_code = ${s.companyCode}
      AND merge_token = ${tok}`.catch(() => {});
    // Crossed with another write, or the set deleted while its chunks were staged.
    if (P.isConflictError(err) || P.isForeignKeyError(err)) throw new LibraryError(409, P.DOC_CHANGED);
    throw err;
  }
  if (!done.length) throw new LibraryError(409, P.DOC_CHANGED);
  console.info(`[mathis-library] company ${s.companyCode}: user ${s.userId} merged ${all.length} plan sets back into ${targetId}.`);
  const merged = await P.readableRow(sql, s, targetId);
  if (!merged) throw new LibraryError(404, NO_DOC);
  return { document: P.metaFor(merged, s) };
}

// ── Reading the sheet list ────────────────────────────────────────────────

/** A set's sheets, under the read rule (unreadable answers as missing). → { sheets }. */
async function planSheets(c, authz, id) {
  const s0 = P.requireScope(authz);
  const sql = sqlOf(c);
  const docId = P.toId(id);
  if (!docId) throw new LibraryError(400, 'id is required.');
  const s = await P.withFolders(sql, s0);
  const row = await P.readableRow(sql, s, docId);
  if (!row) throw new LibraryError(404, NO_DOC);
  if (!P.isPlanRow(row)) throw new LibraryError(400, 'This document is not a plan set.');
  const rows = await sheetsOf(sql, s, [docId]);
  return {
    sheets: rows.map((r, i) => ({
      seq: Number(r.seq),
      page: i + 1,
      number: r.sheet_number || null,
      title: r.sheet_title || null,
      revision: r.revision || null,
      revisionDate: r.revision_date || null,
      project: r.project_title || null,
      words: Number(r.text_words) || 0,
      sizeBytes: Number(r.size_bytes),
      scan: Boolean(r.scan),
      textOnly: true,
      problem: r.problem || (r.status === 'stored' ? null : 'This sheet has not arrived yet.'),
      // The file the sheet came from, as the upload named it (the page shows
      // it where no number or title was read: "Page 3" alone can't be found
      // among 68 files).
      name: r.source_name || null,
    })),
  };
}

module.exports = {
  planStart, putSheetPart, planFinish, planMerge, planSheets,
  SHEET_TEXT_MAX, TEXT_ONLY, SCAN_ONLY,
  _deps,
  _test: { firstPass, chunksFor, indexLines, sheetsFrom, scrubDeep, isPdf, SHEET_MEMORY },
};
