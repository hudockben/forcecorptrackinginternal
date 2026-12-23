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
 *   planMerge     the sets split from one upload, back into one (never while
 *                 any of them is being read).
 *   planSheets    a set's sheet list, under the read rule, with each sheet's
 *                 reading state.
 *
 * The plan reader's side (the reading itself is ./plan-queue.js and the cron
 * api/cron/plan-reader.js; the model is reached only through ./plan-read.js):
 *
 *   startRead     queue every sheet not yet read (the person's "Read every
 *                 sheet"): the estimate and the set's cap (1.5 × it, never
 *                 less than it plus the most one sheet's read may hold) are
 *                 worked out here and kept on the server; the answer says
 *                 how many sheets and about how long, never what it costs.
 *                 A sheet identical (SHA-256) to one already read at the
 *                 current record version, in a set the starter can read, is
 *                 taken from it at no cost. Safe to call twice.
 *   pauseRead / continueRead   stop taking new sheets / carry on (continue
 *                 makes room under the set's cap by a step chosen here).
 *   rereadSheet   one sheet again, optionally word for word; its old record
 *                 and chunks stay until the new record lands.
 *   readerSet     a platform admin turns a company's reader on or off.
 *   sheetPreview / sheetRecord   a sheet's preview picture, and what was read
 *                 from it as text, under the read rule.
 *   landRecord    (for the queue) a sheet's record and its chunks replaced
 *                 in one statement, by the claim that read it.
 *
 * Who may start, pause, continue or re-read is the library's canReadPlans
 * (level 3 in the set's division; a company admin for a company-wide set;
 * only its owner, at full level somewhere, for a private one). Off unless
 * PLAN_READER_ENABLED is set and the company's mathis_plan_reader row is on.
 *
 * Chunk numbers: a set's sheet index is chunks 1..499 (no page), its review
 * (./plan-review.js) chunks 500..999 (no page), and sheet
 * seq k is chunks k*1000 .. k*1000+999 with page = its place in the set, so
 * one sheet's chunks are replaced alone and reading a set from chunk 0 still
 * gives the index, then the sheets in order. A set written by the first step
 * (1..n across every sheet, chunk_layout 1) is renumbered in one statement
 * before its first read.
 *
 * Nothing here calls a model or renders a sheet. Emails, phone numbers and
 * license or seal numbers are replaced by "[contact removed]" before any
 * sheet text is stored or chunked.
 */

const crypto = require('crypto');
const lib    = require('./mathis-library');
const sheets = require('./mathis-plan-sheet');
const { safeText } = require('./mathis-context');
const review = require('./plan-review');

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
const MERGE_LINKS      = 'These plan sets are not all linked to the same job, so they can\'t be merged back. '
  + 'Link them to the same job, or unlink them, then try again.';

const TEXT_ONLY = 'text layer only: notes and callouts drawn as lines on this sheet have not been read yet';
const SCAN_ONLY = 'no text layer (it is a scan): nothing on this sheet has been read yet';
const MAYBE_SEVERAL = 'This upload may hold more than one project; it was kept as one set. Split it by uploading each project on its own.';

const PLAN_KIND = lib.PLAN_KIND;

/**
 * Seams for the tests: the clock between finish polls, the read queue's
 * limit, a PUT's time, the batches text is read back and merge chunks are
 * written in, the sheet reader (./plan-read.js: its estimate, its record
 * version and its record → text; required only when used) and the clock.
 */
const _deps = {
  sleep: ms => new Promise(r => setTimeout(r, ms)),
  readQueueMs: READ_QUEUE_MS,
  putBudgetMs: PUT_BUDGET_MS,
  textBatchBytes: TEXT_BATCH_BYTES,
  mergeBatchChunks: P.CHUNK_BATCH,
  planRead: () => require('./plan-read'),
  now: () => new Date(),
};

// ── The reader's limits and words ─────────────────────────────────────────

const SHEET_SPAN       = 1000;             // sheet seq k: chunks k*1000 .. k*1000+999; the index 1..499
const REVIEW_FIRST     = review.REVIEW_FIRST;   // the review 500..999 (./plan-review.js): the index never reaches it
const RECORD_TEXT_MAX  = 60000;            // characters of one sheet's record kept as text (PLAN 11)
const CAP_FACTOR       = 1.5;              // a set's cap: 1.5 × its estimate
const CONTINUE_FACTOR  = 0.5;              // continue makes room for another half of the estimate
const CONTINUE_MIN     = 50;               // …and never less than this (cents, about two sheets)
const NO_SHEET         = 'No such sheet.';
const NOT_FINISHED     = 'This plan set has not finished uploading yet.';
const SHEET_BUSY       = 'This sheet is being read just now. Try again once it is done.';
const MERGE_READING    = 'These plan sets are being read just now. Merge them back once reading is done.';
const MERGE_REVIEWING  = 'A review of these plan sets is being written just now. Merge them back once it is written.';
const DAY_LIMIT_NOW    = 'Today\'s reading limit is reached. Reading picks up again tomorrow.';
const NOT_READING      = 'This plan set isn\'t being read just now.';
const PLATFORM_ONLY    = 'Only a platform admin can turn the plan reader on or off.';
const PICTURES = 'read from the sheet\'s pictures and text layer. Quantities are as written on the sheet; none are measured.';
const PICTURES_SHORT = 'read from the sheet\'s pictures and text layer.';
// Said under every sheet's reading as it is shown ("View what was read", Mathis).
const LEFT_OUT = 'Prices and contact names are left out.';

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
// A sheet read from its pictures carries its record instead (read the same
// way, a batch at a time): its chunks are made from that, never from the
// text layer again.
const SHEET_COLS = F`sh.id, sh.doc_id, sh.seq, sh.source_name, sh.size_bytes, sh.status, sh.scan, sh.problem,
  coalesce(octet_length(sh.text_layer), 0) AS text_bytes, sh.text_cut, sh.text_words, sh.title_block,
  sh.sheet_number, sh.sheet_title, sh.project_title, sh.revision, sh.revision_date,
  coalesce(octet_length(sh.record::text), 0) AS record_bytes, sh.step, sh.verbatim, sh.record_cut, sh.error,
  sh.read_at, EXISTS (SELECT 1 FROM mathis_plan_previews pv WHERE pv.sheet_id = sh.id) AS has_preview`;

async function sheetsOf(sql, s, docIds) {
  return run(sql, F`SELECT ${SHEET_COLS} FROM mathis_plan_sheets sh
    WHERE sh.company_code = ${s.companyCode} AND sh.doc_id = ANY(${docIds}::bigint[])
    ORDER BY sh.seq`);
}

/**
 * The rows (from sheetsOf) with their text layers — or, for a sheet read from
 * its pictures, its record instead — read about _deps.textBatchBytes at a
 * time. → new rows, same order.
 */
async function withTexts(sql, s, rows) {
  const text = new Map();
  const recs = new Map();
  const size = r => (Number(r.record_bytes) > 0 ? Number(r.record_bytes) : Number(r.text_bytes));
  const want = rows.filter(r => size(r) > 0);
  for (let i = 0; i < want.length;) {
    const ids = [];
    let bytes = 0;
    while (i < want.length && (!ids.length || bytes + size(want[i]) <= _deps.textBatchBytes)) {
      bytes += size(want[i]);
      ids.push(Number(want[i].id));
      i++;
    }
    const recIds = ids.filter(id => Number((want.find(r => Number(r.id) === id) || {}).record_bytes) > 0);
    const textIds = ids.filter(id => !recIds.includes(id));
    if (textIds.length) {
      const got = await sql`SELECT id, text_layer FROM mathis_plan_sheets
        WHERE company_code = ${s.companyCode} AND id = ANY(${textIds}::bigint[])`;
      for (const g of got) text.set(Number(g.id), g.text_layer);
    }
    if (recIds.length) {
      const got = await sql`SELECT id, record::text AS record_json FROM mathis_plan_sheets
        WHERE company_code = ${s.companyCode} AND id = ANY(${recIds}::bigint[])`;
      for (const g of got) recs.set(Number(g.id), parseJson(g.record_json));
    }
  }
  return rows.map(r => ({ ...r, text_layer: text.get(Number(r.id)) || null, record: recs.get(Number(r.id)) || null }));
}

/** How a sheet names itself in a header or the index. */
function sheetLabel(sh) {
  const no = sh.sheet_number ? `sheet ${sh.sheet_number}` : 'sheet (no number read)';
  const title = sh.sheet_title || (sh.source_name ? `file ${sh.source_name}` : null);
  return title ? `${no} — ${title}` : no;
}

const hasRecord = sh => Boolean(sh && (sh.record || Number(sh.record_bytes) > 0));

/** The index lines of a set: one a sheet, in order. */
function indexLines(rows) {
  return rows.map((sh, i) => {
    const bits = [`Page ${i + 1}: ${sh.sheet_number || '(no number)'} — ${sh.sheet_title || '(no title read)'}`];
    if (sh.revision) bits.push(`revision ${sh.revision}`);
    if (sh.revision_date) bits.push(`dated ${sh.revision_date}`);
    if (hasRecord(sh)) bits.push('read from its pictures');
    else if (sh.scan) bits.push('scan, not read yet');
    else if (sh.problem && !(sh.text_layer || Number(sh.text_bytes) > 0)) bits.push('text not read');
    return bits.join(', ');
  });
}

/** A set's sheet index, as chunks of no page (numbered 1.. by the caller). */
function indexChunks(title, rows) {
  const out = [];
  const max = P.CHUNK_CHARS;
  const read = rows.filter(hasRecord).length;
  const n = `${rows.length} sheet${rows.length === 1 ? '' : 's'}`;
  let head;
  if (!read) {
    head = `Sheet index of the plan set "${title}" (${n}). `
      + 'Read from each sheet\'s title block and text layer only: notes and callouts drawn as lines have not been read yet.';
  } else if (read === rows.length) {
    head = `Sheet index of the plan set "${title}" (${n}). Every sheet was ${PICTURES}`;
  } else {
    head = `Sheet index of the plan set "${title}" (${n}). The sheets marked "read from its pictures" were ${PICTURES_SHORT} `
      + 'The others were read from their title block and text layer only: notes and callouts drawn as lines on them have not been read yet.';
  }
  let cur = head;
  for (const line of indexLines(rows)) {
    if (cur.length + 1 + line.length > max) {
      out.push({ page: null, body: cur });
      cur = `Sheet index of the plan set "${title}", continued.`;
    }
    cur += '\n' + line;
  }
  out.push({ page: null, body: cur });
  return out;
}

/** A string out of a record's title block, whichever shape the value has ({ value } or plain). */
function tbValue(record, key) {
  const tb = record && typeof record === 'object' && record.title_block && typeof record.title_block === 'object' ? record.title_block : null;
  const v = tb ? tb[key] : null;
  const out = v && typeof v === 'object' ? (v.value != null ? v.value : v.text) : v;
  return typeof out === 'string' && out.trim() ? safeText(out.trim(), 200) : null;
}

/**
 * Whether a record was read word for word: what the record says of itself
 * (its _meta, written by ./plan-read.js), else the sheet row's flag. The row's
 * flag is the mode of the NEXT read while a word-for-word re-read waits, so
 * the record already stored is described by its own.
 */
function recordVerbatim(record, sh) {
  const m = record && typeof record === 'object' && record._meta && typeof record._meta === 'object' ? record._meta : null;
  return m && typeof m.verbatim === 'boolean' ? m.verbatim : Boolean(sh && sh.verbatim);
}

/** The latest revision a record names, as { mark, date } (or nulls). */
function lastRevision(record) {
  const list = record && Array.isArray(record.revisions) ? record.revisions : [];
  const r = list.length ? list[list.length - 1] : null;
  const str = v => (typeof v === 'string' && v.trim() ? safeText(v.trim(), 60) : null);
  return { mark: r ? str(r.mark) : null, date: r ? str(r.date) : null };
}

/**
 * One sheet read from its pictures, as text: the header (the set, the sheet's
 * number and title and page, its project and revision, how it was read and
 * that no quantity is measured) and then the record as ./plan-read.js renders
 * it, kept to RECORD_TEXT_MAX characters (a cut is said in the header and
 * again at the end). → { text, continued, cut }.
 */
function recordText(title, sh, page, record) {
  const pr = _deps.planRead();
  const row = {
    ...sh,
    sheet_number: sh.sheet_number || tbValue(record, 'sheet_number'),
    sheet_title: sh.sheet_title || tbValue(record, 'sheet_title'),
  };
  const where = `Plan set "${title}", ${sheetLabel(row)} (page ${page})`;
  const project = sh.project_title || tbValue(record, 'project');
  const rev = lastRevision(record);
  const revision = sh.revision || rev.mark;
  const revDate = sh.revision_date || rev.date;
  const bits = [where];
  if (project) bits.push(safeText(project, 200));
  if (revision && revDate) bits.push(`rev ${revision}, ${revDate}`);
  else if (revision) bits.push(`rev ${revision}`);
  else if (revDate) bits.push(`dated ${revDate}`);
  const base = `${bits.join(' — ')} — ${PICTURES}${recordVerbatim(record, sh) ? ' Copied word for word.' : ''}`;
  const continued = `${where}, continued — ${PICTURES_SHORT}`;
  const body = String(pr.recordToText(record, { header: base }) || '');
  if (body.length <= RECORD_TEXT_MAX) return { text: body, continued, cut: false };
  const cutNote = ` Only the first ${RECORD_TEXT_MAX.toLocaleString('en-US')} characters of what was read from this sheet are kept here.`;
  const tail = '\nCould not read: the rest of what was read from this sheet, past the first '
    + `${RECORD_TEXT_MAX.toLocaleString('en-US')} characters, is not kept here.`;
  const full = String(pr.recordToText(record, { header: base + cutNote }) || '');
  let kept = full.slice(0, RECORD_TEXT_MAX - tail.length);
  const nl = kept.lastIndexOf('\n');
  if (nl > kept.length / 2) kept = kept.slice(0, nl);
  return { text: kept.replace(/[\ud800-\udbff]$/, '') + tail, continued, cut: true };
}

/** One sheet's chunk bodies: from its record when it has one, else its text layer as the first step wrote it. */
function sheetPieces(title, sh, page) {
  const docText = lib._deps.docText();
  const max = P.CHUNK_CHARS;
  if (sh.record) {
    const r = recordText(title, sh, page, sh.record);
    const pieces = docText.chunkPages([{ page, text: r.text, continued: r.continued }], { size: max });
    return { bodies: pieces.map(p => p.body), cut: r.cut };
  }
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
  if (!text) return { bodies: [header], cut: false };
  const pieces = docText.chunkPages([{ page, text: `${header}\n${text}`, continued: `${where}, continued — ${TEXT_ONLY}.` }], { size: max });
  return { bodies: pieces.map(p => p.body), cut: false };
}

/**
 * A set's chunks: the sheet index first (chunks 1.., no page), then each
 * sheet under a header naming the set, the sheet and its 1-based page, in
 * every chunk of it — sheet seq k at chunks k*1000 on, page its place in the
 * set — from its record when it was read from its pictures, else from its
 * text layer. → [{ chunkNo, page, body }].
 */
function chunksFor(title, rows) {
  const out = indexChunks(title, rows).map((ch, i) => ({ chunkNo: i + 1, page: null, body: ch.body }));
  rows.forEach((sh, i) => {
    const page = i + 1;
    sheetPieces(title, sh, page).bodies.forEach((body, j) => out.push({ chunkNo: Number(sh.seq) * SHEET_SPAN + j, page, body }));
  });
  return out;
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
              finish_result = ${JSON.stringify(result)}::jsonb, chunk_layout = 2, updated_at = NOW()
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

  const split = await run(sql, F`SELECT ${P.DOC_COLS}, ${P.DOC_CHAIN}, p.split_index, p.split_filing, p.stage,
      p.job_division AS link_division, p.job_id AS link_job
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
  // Sets linked to different jobs (or some linked and some not) are never
  // merged: a merged set keeps the one link every part shares (D28). The
  // statement below pins the links read here.
  const linkKey = r => (r.link_job == null ? '' : `${r.link_division}\u0000${r.link_job}`);
  if (new Set(all.map(linkKey)).size > 1) throw new LibraryError(409, MERGE_LINKS);
  // Never while any of them is being read: a sheet's record lands on the set
  // it was read for. What has been read so far is stamped, so a record that
  // lands while the merged chunks are staged stops the merge (409) rather
  // than being written over by the older one.
  const allIds = all.map(r => Number(r.id));
  const busy = (await sql`SELECT count(*) FILTER (WHERE status IN ('queued', 'reading'))::int AS n,
      coalesce(max(read_at)::text, '') AS stamp,
      (SELECT count(*) FROM mathis_plan_reviews rv WHERE rv.company_code = ${s.companyCode}
         AND rv.doc_id = ANY(${allIds}::bigint[]) AND rv.status = 'writing')::int AS writing
    FROM mathis_plan_sheets WHERE company_code = ${s.companyCode} AND doc_id = ANY(${allIds}::bigint[])`)[0] || {};
  // Nor while a review of any of them is being written (./plan-review.js).
  if (Number(busy.n) > 0) throw new LibraryError(409, MERGE_READING);
  if (Number(busy.writing) > 0) throw new LibraryError(409, MERGE_REVIEWING);
  const readStamp = String(busy.stamp || '');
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
  // The merged set keeps the link and takes the first set's filing: that
  // filing must be one a set linked to that job may have.
  const shared = target.link_job == null ? null : { division: String(target.link_division), id: String(target.link_job) };
  const filed = filingRefusal(authz, { visibility: filing.visibility, division: filing.division || null, min_level: filing.minLevel }, shared);
  if (filed) throw new LibraryError(409, filed);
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
                             ${all.map(r => (r.folder_id == null ? null : Number(r.folder_id)))}::bigint[],
                             ${all.map(r => (r.link_job == null ? null : String(r.link_division)))}::text[],
                             ${all.map(r => (r.link_job == null ? null : String(r.link_job)))}::text[])
          AS e(id, visibility, division, min_level, folder_id, job_division, job_id)),
      ok AS (SELECT (SELECT count(*) FROM mathis_library_docs d
                       JOIN e ON e.id = d.id
                       JOIN mathis_plan_sets p ON p.doc_id = d.id AND p.company_code = d.company_code
                      WHERE d.company_code = ${s.companyCode} AND d.status = 'ready' AND p.split_from = ${from}
                        AND d.visibility = e.visibility AND d.division IS NOT DISTINCT FROM e.division
                        AND d.min_level = e.min_level AND d.folder_id IS NOT DISTINCT FROM e.folder_id
                        AND p.job_division IS NOT DISTINCT FROM e.job_division AND p.job_id IS NOT DISTINCT FROM e.job_id) = ${all.length}
                AND (SELECT count(*) FROM mathis_plan_merge_chunks t
                      WHERE t.doc_id = ${targetId} AND t.company_code = ${s.companyCode} AND t.merge_token = ${tok}) = ${chunks.length}
                AND NOT EXISTS (SELECT 1 FROM mathis_plan_sheets q
                                 WHERE q.company_code = ${s.companyCode} AND q.doc_id = ANY(${allIds}::bigint[])
                                   AND q.status IN ('queued', 'reading'))
                AND NOT EXISTS (SELECT 1 FROM mathis_plan_reviews rv
                                 WHERE rv.company_code = ${s.companyCode} AND rv.doc_id = ANY(${allIds}::bigint[])
                                   AND rv.status = 'writing')
                AND (SELECT coalesce(max(q.read_at)::text, '') FROM mathis_plan_sheets q
                      WHERE q.company_code = ${s.companyCode} AND q.doc_id = ANY(${allIds}::bigint[])) = ${readStamp}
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
                  finish_result = ${JSON.stringify(result)}::jsonb, chunk_layout = 2, updated_at = NOW()
              WHERE p.doc_id = ${targetId} AND p.company_code = ${s.companyCode} AND (SELECT go FROM ok)
              RETURNING 1)
      UPDATE mathis_library_docs d SET title = ${title}, filename = ${title}, pages = ${rows.length},
          text_chars = ${chars}, size_bytes = ${bytes}, ocr = (d.ocr OR ${rows.some(hasRecord)}), updated_at = NOW()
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
  const arrived = new Set(['stored', 'queued', 'reading', 'read', 'failed']);
  return {
    sheets: rows.map((r, i) => ({
      seq: Number(r.seq),
      page: i + 1,
      // Read off the sheet: prices and contact names left out, as in the review's index.
      number: r.sheet_number ? review.sheetWords(r.sheet_number) : null,
      title: r.sheet_title ? review.sheetWords(r.sheet_title) : null,
      revision: r.revision ? review.sheetWords(r.revision) : null,
      revisionDate: r.revision_date || null,
      project: r.project_title ? review.sheetWords(r.project_title) : null,
      words: Number(r.text_words) || 0,
      sizeBytes: Number(r.size_bytes),
      scan: Boolean(r.scan),
      textOnly: !hasRecord(r),
      problem: r.problem || (arrived.has(r.status) ? null : 'This sheet has not arrived yet.'),
      // The file the sheet came from, as the upload named it (the page shows
      // it where no number or title was read: "Page 3" alone can't be found
      // among 68 files).
      name: r.source_name || null,
      reading: sheetReading(r),
    })),
  };
}

// ── Reading sheets as pictures ────────────────────────────────────────────

/**
 * One sheet's reading for the page: { state: 'text' (not read from its
 * pictures, nor queued) | 'queued' | 'reading' | 'read' | 'failed', zoom (a
 * small second read of unsure spots is still to come), hasRecord (what was
 * read is kept, even while it is read again), reason (why it failed, a plain
 * sentence), verbatim, preview (a picture can be fetched), readAt }.
 */
function sheetReading(r) {
  const zoom = r.step === 'zoom' && (r.status === 'queued' || r.status === 'reading');
  let state = 'text';
  if (r.status === 'read' || zoom) state = 'read';
  else if (r.status === 'failed') state = 'failed';
  else if (r.status === 'queued' || r.status === 'reading') state = r.status;
  return {
    state,
    zoom,
    hasRecord: hasRecord(r),
    reason: r.status === 'failed' ? safeText(r.error || 'This sheet could not be read. You can try it again.', 300) : null,
    verbatim: Boolean(r.verbatim),
    preview: Boolean(r.has_preview),
    readAt: r.read_at == null ? null : new Date(r.read_at).toISOString(),
  };
}

/** Whether the company's reader is on: the deployment's switch and the company's own row. */
async function readerOn(sql, companyCode) {
  if (!lib.planReaderEnvOn()) return false;
  const r = await sql`SELECT enabled FROM mathis_plan_reader WHERE company_code = ${companyCode}`;
  return Boolean(r[0] && r[0].enabled);
}

/**
 * What reading one sheet is expected to cost, in cents, and how it would be
 * read (./plan-read.js estimateSheet, which picks whole or tile from the
 * sheet's words and drawn density; kept on the server). tile: as if read a
 * quarter at a time whatever its density (a whole read that ran out of
 * tokens is read that way next). → { cents, mode: 'whole'|'tile'|null }.
 */
function estimateFull(pr, r, { tile = false } = {}) {
  let e = null;
  const density = r.density == null ? null : Number(r.density);
  try {
    e = pr.estimateSheet({
      widthPt: Number(r.width_pt) || 2592, heightPt: Number(r.height_pt) || 1728,
      words: Number(r.text_words) || 0,
      estWords: tile ? Math.max(Number(density) || 0, (Number(pr.TILE_MODE_WORDS) || 2500) + 1) : density,
      scan: Boolean(r.scan),
    });
  } catch { e = null; }
  const c = Math.ceil(Number(e && e.cents));
  return { cents: Number.isFinite(c) && c > 0 ? c : FALLBACK_SHEET_CENTS, mode: e && (e.mode === 'whole' || e.mode === 'tile') ? e.mode : null };
}
const estimateOf = (pr, r, o) => estimateFull(pr, r, o).cents;
/** The most reading one sheet may hold at once: its estimate read whole or a quarter at a time, whichever is more. */
const holdOf = (pr, r) => Math.max(estimateOf(pr, r), estimateOf(pr, r, { tile: true }));
/**
 * The room a set's cap makes for `est` cents of reading: 1.5 × the
 * estimate, and never less than the estimate plus the largest hold one of
 * its sheets may need (so one dense sheet read alone is never stopped by its
 * own cap).
 */
const capRoom = (est, maxHold) => Math.max(Math.ceil(est * CAP_FACTOR), est + (Number(maxHold) || 0));
const FALLBACK_SHEET_CENTS = 35;   // the densest sample sheet, should the estimate give nothing

/**
 * A set written by the first step (its chunks 1..n across every sheet) put
 * into the reader's numbering — the index at 1..999, sheet seq k at k*1000
 * on — in ONE statement, the text unchanged, so a read never sees it half
 * done. Nothing happens to a set already in it. → whether it was converted.
 */
async function convertLayout(sql, companyCode, docId) {
  const r = await sql`WITH st AS (
      SELECT ps.doc_id FROM mathis_plan_sets ps
      WHERE ps.doc_id = ${docId} AND ps.company_code = ${companyCode} AND ps.chunk_layout = 1
      FOR UPDATE),
    map AS (
      SELECT sh.seq, row_number() OVER (ORDER BY sh.seq) AS page FROM mathis_plan_sheets sh
      WHERE sh.doc_id = ${docId} AND sh.company_code = ${companyCode}),
    old AS (
      DELETE FROM mathis_library_chunks c
      WHERE c.doc_id = ${docId} AND c.company_code = ${companyCode} AND EXISTS (SELECT 1 FROM st)
      RETURNING c.chunk_no, c.page, c.body),
    num AS (SELECT o.page, o.body, row_number() OVER (PARTITION BY o.page ORDER BY o.chunk_no) AS j FROM old o),
    ins AS (
      INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body)
      SELECT ${docId}, ${companyCode},
             CASE WHEN n.page IS NULL THEN n.j ELSE m.seq * ${SHEET_SPAN} + n.j - 1 END, n.page, n.body
      FROM num n LEFT JOIN map m ON m.page = n.page
      RETURNING 1)
    UPDATE mathis_plan_sets ps SET chunk_layout = 2, updated_at = NOW()
    WHERE ps.doc_id = ${docId} AND ps.company_code = ${companyCode} AND ps.chunk_layout = 1
      AND EXISTS (SELECT 1 FROM st) AND (SELECT count(*) FROM ins) >= 0
    RETURNING ps.doc_id`;
  return r.length > 0;
}

/**
 * The set behind a reader action, for this caller: readable (else 404, as a
 * missing one answers), a plan set (400), allowed to start reading it (403,
 * with the level 3 line), finished (409) and — unless `needReader` is false —
 * with the reader on (409 { code: 'reader_off' }).
 */
async function readerTarget(c, authz, id, { needReader = true } = {}) {
  const s0 = P.requireScope(authz);
  const sql = sqlOf(c);
  const docId = P.toId(id);
  if (!docId) throw new LibraryError(400, 'id is required.');
  const s = await P.withFolders(sql, s0);
  const row = await P.readableRow(sql, s, docId);
  if (!row) throw new LibraryError(404, NO_DOC);
  if (!P.isPlanRow(row)) throw new LibraryError(400, 'This document is not a plan set.');
  if (!lib.canReadPlans(s, row)) throw new LibraryError(403, lib.PLAN_NEEDS_LEVEL3);
  const ps = (await sql`SELECT stage, chunk_layout, paused_reason, paused_day::text AS paused_day, estimate_cents
    FROM mathis_plan_sets WHERE doc_id = ${docId} AND company_code = ${s.companyCode}`)[0];
  if (!ps || ps.stage !== 'ready' || row.status !== 'ready') throw new LibraryError(409, NOT_FINISHED);
  if (needReader && !(await readerOn(sql, s.companyCode))) throw new LibraryError(409, lib.PLAN_READER_OFF, 'reader_off');
  return { s, sql, docId, row, ps };
}

/** A readable plan set and one of its sheets by seq (404 for either missing or unreadable). */
async function readableSheet(c, authz, id, seq) {
  const s0 = P.requireScope(authz);
  const sql = sqlOf(c);
  const docId = P.toId(id);
  if (!docId) throw new LibraryError(400, 'id is required.');
  const k = sheetNo(seq);
  if (k == null) throw new LibraryError(400, 'sheet must be a sheet number (1, 2, 3 …).');
  const s = await P.withFolders(sql, s0);
  const row = await P.readableRow(sql, s, docId);
  if (!row) throw new LibraryError(404, NO_DOC);
  if (!P.isPlanRow(row)) throw new LibraryError(400, 'This document is not a plan set.');
  return { s, sql, docId, row, seq: k };
}

const metaNow = async (sql, s, docId) => {
  const fresh = await P.readableRow(sql, s, docId);
  return fresh ? P.metaFor(fresh, s) : null;
};

/**
 * Take each sheet that has an identical twin (same SHA-256) already read at
 * the current record version, in a set this login can read, from that twin:
 * its record, its chunks under this set's header and its preview, at no
 * cost. → the ids of the sheets taken.
 */
async function reuseRead(sql, s, rows, version) {
  const taken = new Set();
  if (!rows.length || version == null) return taken;
  const shas = [...new Set(rows.map(r => String(r.sha256)))];
  const found = P.confirmNow(s, P.recheck(s, await run(sql, F`SELECT d.id, d.company_code, d.owner_id, d.status, d.visibility,
        d.division, d.min_level, d.folder_id, ${P.DOC_CHAIN}, x.id AS src_id, x.sha256 AS src_sha
      FROM mathis_plan_sheets x
      JOIN mathis_library_docs d ON d.id = x.doc_id AND d.company_code = x.company_code
      WHERE x.company_code = ${s.companyCode} AND x.sha256 = ANY(${shas}::text[]) AND x.status = 'read'
        AND x.record IS NOT NULL AND x.record_version = ${version} AND d.status = 'ready' AND d.kind = ${PLAN_KIND}
        AND ${P.readableFilter(s)}
      ORDER BY x.read_at DESC NULLS LAST, x.id DESC`)));
  const bySha = new Map();
  for (const f of found) if (!bySha.has(f.src_sha)) bySha.set(f.src_sha, Number(f.src_id));
  for (const r of rows) {
    const src = bySha.get(String(r.sha256));
    if (src == null || src === Number(r.id)) continue;
    const got = (await sql`SELECT record::text AS record_json, record_version, mode, density, verbatim FROM mathis_plan_sheets
      WHERE id = ${src} AND company_code = ${s.companyCode} AND status = 'read' AND record IS NOT NULL`)[0];
    const record = got ? parseJson(got.record_json) : null;
    if (!record) continue;
    const out = await landRecord(sql, s.companyCode, {
      sheetId: Number(r.id), statuses: ['stored', 'failed'], record, version: Number(got.record_version),
      mode: got.mode || null, density: got.density == null ? null : Number(got.density), verbatim: Boolean(got.verbatim),
      zoomNext: false, copyPreviewFrom: src,
    });
    if (out.landed) taken.add(Number(r.id));
  }
  return taken;
}

/**
 * "Read every sheet": queue each sheet of the set not read yet (a failed one
 * again), after taking any identical sheet already read from its twin. The
 * estimate and the set's cap (capRoom: 1.5 × the estimate, at least the
 * estimate plus the largest hold one sheet may need, on top of what is spent
 * and held) are set here and stay on the server. Safe to call twice: a sheet
 * already queued, being read or read is left as it is. → { ok, queued,
 * reused, minutes: { low, high } | null, document } — never an amount.
 */
async function startRead(c, authz, id) {
  const { s, sql, docId } = await readerTarget(c, authz, id);
  const co = s.companyCode;
  const pr = _deps.planRead();
  await convertLayout(sql, co, docId);
  const rows = await sql`SELECT id, seq, sha256, width_pt, height_pt, text_words, scan, density FROM mathis_plan_sheets
    WHERE doc_id = ${docId} AND company_code = ${co} AND status IN ('stored', 'failed') ORDER BY seq`;
  const taken = await reuseRead(sql, s, rows, pr.RECORD_VERSION);
  const left = rows.filter(r => !taken.has(Number(r.id)));
  let queued = 0, est = 0;
  if (left.length) {
    est = left.reduce((n, r) => n + estimateOf(pr, r), 0);
    const room = capRoom(est, Math.max(...left.map(r => holdOf(pr, r))));
    const ids = left.map(r => Number(r.id));
    const q = await sql`WITH q AS (
        UPDATE mathis_plan_sheets SET status = 'queued', step = 'read', attempts = 0, handbacks = 0, next_try_at = NOW(),
            claim_token = NULL, claimed_at = NULL, error = NULL, mode = NULL, verbatim = FALSE, zoomed = FALSE, updated_at = NOW()
        WHERE company_code = ${co} AND doc_id = ${docId} AND id = ANY(${ids}::bigint[]) AND status IN ('stored', 'failed')
        RETURNING id),
      st AS (
        UPDATE mathis_plan_sets SET estimate_cents = coalesce(estimate_cents, 0) + ${est},
            cap_cents = greatest(coalesce(cap_cents, 0), spent_cents + reserved_cents + ${room}),
            started_by = ${s.userId}, started_at = coalesce(started_at, NOW()), paused_reason = NULL, paused_day = NULL,
            updated_at = NOW()
        WHERE doc_id = ${docId} AND company_code = ${co} AND (SELECT count(*) FROM q) > 0
        RETURNING doc_id)
      SELECT (SELECT count(*) FROM q)::int AS queued, (SELECT count(*) FROM st)::int AS st`;
    queued = Number(q[0] && q[0].queued) || 0;
  }
  // Sheets taken from identical ones already read are in the index at once.
  if (taken.size) await refreshIndex(sql, co, docId).catch(() => false);
  // A level 3's start arms the set's review: written by the reader's cron
  // once reading is done and quiet, inside this set's cap (./plan-review.js).
  if (queued || taken.size) await review.armOnStart(sql, co, docId, s.userId);
  // Sheets taken changed what a written review covered: its search text goes until it is written again.
  if (taken.size) await review.dropStale(sql, co, docId);
  if (queued || taken.size) {
    console.info(`[mathis-library] company ${co}: user ${s.userId} started reading plan set ${docId}: `
      + `${queued} sheet(s) queued, ${taken.size} taken from identical sheets already read (estimate ${est} cents).`);
  }
  return { ok: true, queued, reused: taken.size, minutes: lib.readMinutes(queued), document: await metaNow(sql, s, docId) };
}

/** Stop taking new sheets of the set (a sheet being read finishes). → { ok, document }; 409 when nothing is being read. */
async function pauseRead(c, authz, id) {
  const { s, sql, docId } = await readerTarget(c, authz, id, { needReader: false });
  const r = await sql`UPDATE mathis_plan_sets ps SET paused_reason = 'paused', paused_day = NULL, updated_at = NOW()
    WHERE ps.doc_id = ${docId} AND ps.company_code = ${s.companyCode}
      AND EXISTS (SELECT 1 FROM mathis_plan_sheets sh WHERE sh.doc_id = ps.doc_id AND sh.company_code = ps.company_code
                    AND sh.status IN ('queued', 'reading'))
    RETURNING ps.doc_id`;
  if (!r.length) throw new LibraryError(409, NOT_READING);
  console.info(`[mathis-library] company ${s.companyCode}: user ${s.userId} paused reading plan set ${docId}.`);
  return { ok: true, document: await metaNow(sql, s, docId) };
}

/**
 * Carry on reading a paused set: the pause lifted, and room made under the
 * set's cap for another step of reading (half its estimate, at least
 * CONTINUE_MIN cents) — a step chosen here and never shown. Not past
 * today's company limit (409, it picks up tomorrow). → { ok, document }.
 */
async function continueRead(c, authz, id) {
  const { s, sql, docId, ps } = await readerTarget(c, authz, id);
  const today = lib.nyDay(_deps.now());
  if (ps.paused_reason === 'daily_limit' && ps.paused_day && String(ps.paused_day).slice(0, 10) >= today) {
    throw new LibraryError(409, DAY_LIMIT_NOW);
  }
  const waiting = await sql`SELECT width_pt, height_pt, text_words, scan, density FROM mathis_plan_sheets
    WHERE doc_id = ${docId} AND company_code = ${s.companyCode} AND status IN ('queued', 'reading')`;
  const pr = _deps.planRead();
  // Room for another half of the estimate, and always for the largest hold
  // a sheet still waiting may need (or carrying on could not read it).
  const step = Math.max(CONTINUE_MIN, Math.ceil((Number(ps.estimate_cents) || 0) * CONTINUE_FACTOR), ...waiting.map(r => holdOf(pr, r)));
  const r = await sql`UPDATE mathis_plan_sets ps SET paused_reason = NULL, paused_day = NULL,
      cap_cents = greatest(coalesce(ps.cap_cents, 0), ps.spent_cents + ps.reserved_cents + ${step}), updated_at = NOW()
    WHERE ps.doc_id = ${docId} AND ps.company_code = ${s.companyCode}
      AND EXISTS (SELECT 1 FROM mathis_plan_sheets sh WHERE sh.doc_id = ps.doc_id AND sh.company_code = ps.company_code
                    AND sh.status IN ('queued', 'reading'))
    RETURNING ps.doc_id`;
  if (!r.length) throw new LibraryError(409, NOT_READING);
  console.info(`[mathis-library] company ${s.companyCode}: user ${s.userId} let plan set ${docId} carry on reading (room ${step} cents).`);
  return { ok: true, document: await metaNow(sql, s, docId) };
}

/**
 * Read one sheet again (verbatim: word for word). It is queued; its old
 * record and chunks stay until the new record lands (landRecord). Room is
 * made under the set's cap for it. A sheet already waiting just takes the
 * word-for-word choice; one being read answers 409. → { ok, sheet: { seq,
 * state }, minutes, document }.
 */
async function rereadSheet(c, authz, body) {
  const b = body && typeof body === 'object' ? body : {};
  const { s, sql, docId } = await readerTarget(c, authz, b.id);
  const co = s.companyCode;
  const seq = sheetNo(b.seq != null ? b.seq : b.sheet);
  if (seq == null) throw new LibraryError(400, 'seq must be a sheet number (1, 2, 3 …).');
  const verbatim = b.verbatim === true;
  await convertLayout(sql, co, docId);
  const sh = (await sql`SELECT id, seq, status, step, width_pt, height_pt, text_words, scan, density FROM mathis_plan_sheets
    WHERE doc_id = ${docId} AND company_code = ${co} AND seq = ${seq}`)[0];
  if (!sh) throw new LibraryError(404, NO_SHEET);
  if (sh.status === 'reading') throw new LibraryError(409, SHEET_BUSY);
  if (sh.status === 'queued' && sh.step !== 'zoom') {
    const r = await sql`UPDATE mathis_plan_sheets SET verbatim = ${verbatim}, updated_at = NOW()
      WHERE id = ${sh.id} AND company_code = ${co} AND status = 'queued' AND step = 'read' RETURNING id`;
    if (!r.length) throw new LibraryError(409, SHEET_BUSY);
  } else {
    if (!['stored', 'read', 'failed', 'queued'].includes(sh.status)) throw new LibraryError(409, SHEET_BUSY);
    const pr = _deps.planRead();
    const est = estimateOf(pr, sh);
    const q = await sql`WITH q AS (
        UPDATE mathis_plan_sheets SET status = 'queued', step = 'read', verbatim = ${verbatim}, attempts = 0, handbacks = 0,
            zoomed = FALSE, mode = NULL, error = NULL, next_try_at = NOW(), claim_token = NULL, claimed_at = NULL, updated_at = NOW()
        WHERE id = ${sh.id} AND company_code = ${co} AND doc_id = ${docId} AND status IN ('stored', 'read', 'failed', 'queued')
        RETURNING id),
      st AS (
        UPDATE mathis_plan_sets SET estimate_cents = coalesce(estimate_cents, 0) + ${est},
            cap_cents = greatest(coalesce(cap_cents, 0), spent_cents + reserved_cents + ${capRoom(est, holdOf(pr, sh))}),
            started_by = coalesce(started_by, ${s.userId}), started_at = coalesce(started_at, NOW()),
            paused_day = CASE WHEN paused_reason = 'set_limit' THEN NULL ELSE paused_day END,
            paused_reason = CASE WHEN paused_reason = 'set_limit' THEN NULL ELSE paused_reason END, updated_at = NOW()
        WHERE doc_id = ${docId} AND company_code = ${co} AND (SELECT count(*) FROM q) > 0
        RETURNING doc_id)
      SELECT (SELECT count(*) FROM q)::int AS q`;
    if (!Number(q[0] && q[0].q)) throw new LibraryError(409, SHEET_BUSY);
    console.info(`[mathis-library] company ${co}: user ${s.userId} queued sheet ${seq} of plan set ${docId} to be read again`
      + `${verbatim ? ' word for word' : ''} (estimate ${est} cents).`);
  }
  // A review the set already has is written again once this read is done.
  await review.armOnReread(sql, co, docId, s.userId);
  return { ok: true, sheet: { seq, state: 'queued', verbatim }, minutes: lib.readMinutes(1), document: await metaNow(sql, s, docId) };
}

/**
 * Turn a company's plan reader on or off (a platform admin only; no page
 * offers it). companyCode: another company's code (default: their own);
 * dailyCapCents: that company's daily cap. → { ok, companyCode, enabled }.
 */
async function readerSet(c, authz, body) {
  const s = P.requireScope(authz);
  if (!authz || !authz.isPlatformAdmin) throw new LibraryError(403, PLATFORM_ONLY);
  const sql = sqlOf(c);
  const b = body && typeof body === 'object' ? body : {};
  if (typeof b.enabled !== 'boolean') throw new LibraryError(400, 'enabled must be true or false.');
  const co = b.companyCode == null || b.companyCode === '' ? s.companyCode : String(b.companyCode).trim().toUpperCase();
  if (!/^[A-Z0-9_-]{1,40}$/.test(co)) throw new LibraryError(400, 'companyCode is not a company code.');
  let cap = null;
  if (b.dailyCapCents != null) {
    cap = Number(b.dailyCapCents);
    if (!Number.isSafeInteger(cap) || cap < 0 || cap > 10000000) throw new LibraryError(400, 'dailyCapCents must be a whole number of cents from 0 to 10,000,000.');
  }
  const r = await sql`INSERT INTO mathis_plan_reader (company_code, enabled, daily_cap_cents, updated_at, updated_by)
    SELECT c.code, ${b.enabled}, coalesce(${cap}::int, 10000), NOW(), ${s.userId} FROM companies c WHERE upper(c.code) = ${co}
    ON CONFLICT (company_code) DO UPDATE SET enabled = EXCLUDED.enabled,
      daily_cap_cents = coalesce(${cap}::int, mathis_plan_reader.daily_cap_cents), updated_at = NOW(), updated_by = EXCLUDED.updated_by
    RETURNING company_code, enabled`;
  if (!r.length) throw new LibraryError(404, 'No such company.');
  console.info(`[mathis-library] platform admin ${s.userId} turned the plan reader ${b.enabled ? 'on' : 'off'} for company ${co}`
    + `${cap != null ? ` (daily cap ${cap} cents)` : ''}.`);
  return { ok: true, companyCode: String(r[0].company_code), enabled: Boolean(r[0].enabled) };
}

/** A sheet's preview picture (JPEG bytes), under the read rule. 404 when the set or sheet is not there or not readable, or it has none yet. */
async function sheetPreview(c, authz, id, seq) {
  const { s, sql, docId, seq: k } = await readableSheet(c, authz, id, seq);
  const r = (await sql`SELECT sh.id, translate(encode(p.bytes, 'base64'), chr(10), '') AS data
    FROM mathis_plan_sheets sh
    LEFT JOIN mathis_plan_previews p ON p.sheet_id = sh.id AND p.company_code = sh.company_code
    WHERE sh.doc_id = ${docId} AND sh.company_code = ${s.companyCode} AND sh.seq = ${k}`)[0];
  if (!r) throw new LibraryError(404, NO_SHEET);
  const buf = r.data ? Buffer.from(String(r.data).replace(/\s+/g, ''), 'base64') : null;
  // Only ever a JPEG this server made: anything else is not served.
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
    throw new LibraryError(404, 'This sheet has no preview yet.');
  }
  return buf;
}

/**
 * What was read from one sheet's pictures, as the text Mathis searches (the
 * header and the record, as in its chunks), under the read rule: { notice,
 * sheet: { seq, page, number, title }, read, text, verbatim, cut, readAt,
 * leftOut }. read false (text null) for a sheet not read from its pictures
 * yet. Prices, contacts and the names beside them are left out of the text
 * and the sheet's number and title, and the text ends with LEFT_OUT (also
 * given as leftOut, for a page to show it once), so a page open from before
 * says it too.
 */
async function sheetRecord(c, authz, id, seq) {
  const { s, sql, docId, row, seq: k } = await readableSheet(c, authz, id, seq);
  const sh = (await sql`SELECT sh.id, sh.seq, sh.source_name, sh.scan, sh.problem, sh.sheet_number, sh.sheet_title, sh.project_title,
      sh.revision, sh.revision_date, sh.verbatim, sh.record_cut, sh.read_at, sh.record::text AS record_json,
      (SELECT count(*) FROM mathis_plan_sheets o WHERE o.doc_id = sh.doc_id AND o.company_code = sh.company_code AND o.seq <= sh.seq)::int AS page
    FROM mathis_plan_sheets sh WHERE sh.doc_id = ${docId} AND sh.company_code = ${s.companyCode} AND sh.seq = ${k}`)[0];
  if (!sh) throw new LibraryError(404, NO_SHEET);
  const record = parseJson(sh.record_json);
  const sheet = { seq: k, page: Number(sh.page), number: sh.sheet_number || tbValue(record, 'sheet_number'), title: sh.sheet_title || tbValue(record, 'sheet_title') };
  // Prices and contact names left out on the server (plan-review.js
  // sheetWords), the same text Mathis is handed; the picture is unchanged.
  if (sheet.number) sheet.number = review.sheetWords(sheet.number);
  if (sheet.title) sheet.title = review.sheetWords(sheet.title);
  if (!record) return { notice: lib.NOTICE, sheet, read: false, text: null, verbatim: false, cut: false, readAt: null };
  const r = recordText(titleOf(row.title) || DEFAULT_TITLE, sh, Number(sh.page), record);
  return {
    notice: lib.NOTICE, sheet, read: true, text: `${review.sheetWords(P.cleanText(r.text))}\n\n${LEFT_OUT}`, verbatim: recordVerbatim(record, sh), cut: r.cut,
    readAt: sh.read_at == null ? null : new Date(sh.read_at).toISOString(),
    leftOut: LEFT_OUT,
  };
}

/**
 * A sheet's record and its chunks replaced in ONE statement — and only while
 * the guard holds: the claim that read it ({ token }), or, taking an
 * identical sheet's record, the sheet's status ({ statuses }). The old record
 * and chunks stay until then, and a claim taken over meanwhile writes
 * nothing. zoomNext queues the small second read of its unsure spots. The
 * set's document is marked ocr (read from pictures). copyPreviewFrom: a
 * sheet whose preview comes with it. → { landed, docId }.
 */
async function landRecord(sql, co, o) {
  // Every string of the record (and every key) made safe for the database
  // first: a NUL or a half of a surrogate pair, which jsonb and text refuse,
  // would make the write fail after the read was paid for.
  o = { ...o, record: cleanDeep(o.record) };
  const ctx = (await sql`SELECT sh.id, sh.doc_id, sh.seq, sh.source_name, sh.scan, sh.problem, sh.sheet_number, sh.sheet_title,
      sh.project_title, sh.revision, sh.revision_date, d.title, ps.chunk_layout,
      nullif(btrim(sh.title_block->>'number'), '') IS NOT NULL AS own_number,
      nullif(btrim(sh.title_block->>'title'), '') IS NOT NULL AS own_title,
      (SELECT count(*) FROM mathis_plan_sheets x WHERE x.doc_id = sh.doc_id AND x.company_code = sh.company_code AND x.seq <= sh.seq)::int AS page
    FROM mathis_plan_sheets sh
    JOIN mathis_library_docs d ON d.id = sh.doc_id AND d.company_code = sh.company_code
    JOIN mathis_plan_sets ps ON ps.doc_id = sh.doc_id AND ps.company_code = sh.company_code
    WHERE sh.id = ${o.sheetId} AND sh.company_code = ${co}`)[0];
  if (!ctx) return { landed: false, docId: null };
  const docId = Number(ctx.doc_id);
  if (Number(ctx.chunk_layout) !== 2) await convertLayout(sql, co, docId);
  const page = Number(ctx.page);
  const title = titleOf(ctx.title) || DEFAULT_TITLE;
  // A number or title the first pass read from the text layer stays; one
  // that only a record gave is taken from each new record (a zoom's
  // correction of a number read unsure from the picture, a re-read).
  const num = ctx.own_number ? null : tbValue(o.record, 'sheet_number');
  const ttl = ctx.own_title ? null : tbValue(o.record, 'sheet_title');
  const named = { ...ctx, sheet_number: num || ctx.sheet_number, sheet_title: ttl || ctx.sheet_title };
  const r = recordText(title, { ...named, verbatim: Boolean(o.verbatim) }, page, o.record);
  const pieces = lib._deps.docText().chunkPages([{ page, text: r.text, continued: r.continued }], { size: P.CHUNK_CHARS });
  const bodies = pieces.map(p => p.body).slice(0, SHEET_SPAN);
  const nos = bodies.map((_, j) => j);
  const zoomNext = Boolean(o.zoomNext);
  const guard = o.token != null ? F`sh.claim_token = ${String(o.token)}` : F`sh.status = ANY(${o.statuses || []}::text[])`;
  const out = await run(sql, F`WITH me AS (
      UPDATE mathis_plan_sheets sh SET
          status = ${zoomNext ? 'queued' : 'read'}, step = ${zoomNext ? 'zoom' : 'read'},
          attempts = CASE WHEN ${zoomNext} THEN 0 ELSE sh.attempts END, handbacks = 0,
          record = ${JSON.stringify(o.record)}::jsonb, record_version = ${o.version == null ? null : Number(o.version)},
          mode = ${o.mode || null}, density = ${o.density == null ? null : Math.round(Number(o.density))},
          verbatim = ${Boolean(o.verbatim)}, zoomed = ${!zoomNext}, record_cut = ${r.cut},
          read_at = NOW(), error = NULL, next_try_at = NOW(), claim_token = NULL, claimed_at = NULL,
          sheet_number = CASE WHEN nullif(btrim(sh.title_block->>'number'), '') IS NOT NULL THEN sh.sheet_number
                              ELSE coalesce(${num}, sh.sheet_number) END,
          sheet_title = CASE WHEN nullif(btrim(sh.title_block->>'title'), '') IS NOT NULL THEN sh.sheet_title
                             ELSE coalesce(${ttl}, sh.sheet_title) END,
          updated_at = NOW()
      WHERE sh.id = ${o.sheetId} AND sh.company_code = ${co} AND sh.doc_id = ${docId} AND ${guard}
        AND EXISTS (SELECT 1 FROM mathis_plan_sets ps WHERE ps.doc_id = sh.doc_id AND ps.company_code = sh.company_code
                      AND ps.chunk_layout = 2)
      RETURNING sh.id, sh.doc_id, sh.seq),
    del AS (
      DELETE FROM mathis_library_chunks c USING me
      WHERE c.doc_id = me.doc_id AND c.company_code = ${co}
        AND c.chunk_no >= me.seq * ${SHEET_SPAN} AND c.chunk_no < (me.seq + 1) * ${SHEET_SPAN}
      RETURNING length(c.body) AS n),
    ins AS (
      INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body)
      SELECT me.doc_id, ${co}, me.seq * ${SHEET_SPAN} + t.j, ${page}, t.b
      FROM me, unnest(${nos}::int[], ${bodies}::text[]) AS t(j, b)
      WHERE (SELECT count(*) FROM del) >= 0
      RETURNING length(body) AS n),
    pv AS (
      INSERT INTO mathis_plan_previews (sheet_id, company_code, bytes, width, height)
      SELECT me.id, ${co}, p.bytes, p.width, p.height
      FROM me JOIN mathis_plan_previews p ON p.sheet_id = ${o.copyPreviewFrom == null ? null : Number(o.copyPreviewFrom)}::bigint
                                          AND p.company_code = ${co}
      ON CONFLICT (sheet_id) DO UPDATE SET bytes = EXCLUDED.bytes, width = EXCLUDED.width, height = EXCLUDED.height, created_at = NOW()
      RETURNING 1),
    doc AS (
      UPDATE mathis_library_docs d SET ocr = TRUE,
          text_chars = greatest(0, d.text_chars - (SELECT coalesce(sum(n), 0) FROM del) + (SELECT coalesce(sum(n), 0) FROM ins))::int,
          updated_at = NOW()
      FROM me WHERE d.id = me.doc_id AND d.company_code = ${co}
      RETURNING d.id)
    SELECT (SELECT count(*) FROM me)::int AS me, (SELECT count(*) FROM ins)::int AS ins,
           (SELECT count(*) FROM pv)::int AS pv, (SELECT count(*) FROM doc)::int AS doc`);
  return { landed: Number(out[0] && out[0].me) === 1, docId };
}

/** Every string in v (keys too) through cleanText: no NUL, no control characters, no lone surrogate. */
function cleanDeep(v) {
  if (typeof v === 'string') return P.cleanText(v);
  if (Array.isArray(v)) return v.map(cleanDeep);
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, y] of Object.entries(v)) o[P.cleanText(k)] = cleanDeep(y);
    return o;
  }
  return v;
}

/**
 * A set's sheet index rewritten from its sheets as they stand (which were
 * read from their pictures), in one statement. The reader writes it again
 * after each record lands (and after a sheet fails or its zoom is given
 * up), so it never says a sheet is unread once it has been read — nor
 * waits for the whole set. → whether it was written.
 */
async function refreshIndex(sql, co, docId) {
  const t = (await sql`SELECT d.title, ps.chunk_layout FROM mathis_library_docs d
    JOIN mathis_plan_sets ps ON ps.doc_id = d.id AND ps.company_code = d.company_code
    WHERE d.id = ${docId} AND d.company_code = ${co} AND d.status = 'ready'`)[0];
  if (!t || Number(t.chunk_layout) !== 2) return false;
  // Only what the index shows (it is written after every record lands, so
  // no record is read back whole here).
  const rows = await sql`SELECT sh.seq, sh.sheet_number, sh.sheet_title, sh.revision, sh.revision_date, sh.scan, sh.problem,
      coalesce(octet_length(sh.text_layer), 0) AS text_bytes, CASE WHEN sh.record IS NULL THEN 0 ELSE 1 END AS record_bytes
    FROM mathis_plan_sheets sh WHERE sh.company_code = ${co} AND sh.doc_id = ${docId} ORDER BY sh.seq`;
  const chunks = indexChunks(titleOf(t.title) || DEFAULT_TITLE, rows).slice(0, REVIEW_FIRST - 1);
  // Two writers at once (a run's reader and a person's "Read every sheet"
  // taking identical sheets, or two runs): the second statement cannot see
  // the first's new rows, so its insert clashes on the chunk number. Written
  // again then, with a fresh look, which removes what the first wrote.
  for (let tries = 1; ; tries++) {
    try { return await writeIndex(sql, co, docId, chunks); }
    catch (err) {
      if (!(err && String(err.code) === '23505') || tries >= INDEX_TRIES) throw err;
      await _deps.sleep(25 * tries);
    }
  }
}
const INDEX_TRIES = 4;

/** The index chunks (1..499) replaced by `chunks`, in one statement (the review's 500..999 are not touched). → whether it was written. */
async function writeIndex(sql, co, docId, chunks) {
  const r = await sql`WITH ok AS (
      SELECT 1 AS go FROM mathis_plan_sets WHERE doc_id = ${docId} AND company_code = ${co} AND chunk_layout = 2),
    del AS (
      DELETE FROM mathis_library_chunks
      WHERE doc_id = ${docId} AND company_code = ${co} AND chunk_no >= 1 AND chunk_no < ${REVIEW_FIRST} AND EXISTS (SELECT 1 FROM ok)
      RETURNING length(body) AS n),
    ins AS (
      INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body)
      SELECT ${docId}, ${co}, t.n, NULL, t.b
      FROM unnest(${chunks.map((_, i) => i + 1)}::int[], ${chunks.map(x => x.body)}::text[]) AS t(n, b)
      WHERE EXISTS (SELECT 1 FROM ok) AND (SELECT count(*) FROM del) >= 0
      RETURNING length(body) AS n)
    UPDATE mathis_library_docs d
    SET text_chars = greatest(0, d.text_chars - (SELECT coalesce(sum(n), 0) FROM del) + (SELECT coalesce(sum(n), 0) FROM ins))::int
    WHERE d.id = ${docId} AND d.company_code = ${co} AND EXISTS (SELECT 1 FROM ok)
    RETURNING d.id`;
  return r.length > 0;
}

// ── A set linked to a job (plan review step 4) ──────────────────────────
//
// A set may name one job (mathis_plan_sets.job_division, job_id) of the four
// job divisions, chosen by a person who may change the set and sees that
// division's jobs at level 1 or above. Its plan items are then matched to
// the job's bid lines (./plan-match.js) and compared with the bid's
// quantities, live, for logins whose pages show those bid lines. A link is
// never cleared by anything but a person, nor the set re-filed for it.

const LINK_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
const JOBS_UNREADABLE = 'The job list could not be read just now. Try again.';
const NO_JOB = 'No such job.';
const LINK_NEEDS = 'Linking a plan set to a job needs level 1 or above in that job\'s division.';
const LINK_HIDDEN = 'This plan set is linked to a job you can\'t see. Someone who sees that division\'s jobs can change the link.';
const FILED_HIDDEN = 'This plan set is linked to a job you can\'t see, so it can\'t be filed that way. Someone who sees that division\'s jobs can unlink it.';
const NOT_LINKED_DIVISION = 'Plan sets can be linked only to Turf Management, Paving, Kiewit Pinetree or Kiewit Mansio jobs.';
const LINK_MOVED = 'This plan set\'s job link was changed meanwhile, perhaps in another tab. Look at it again, then choose.';
const JOB_ID_MAX = 120;
const PICKER_MAX = 2000;

const engine = () => require('./mathis-data/engine');
const datasetOf = key => require('./mathis-data').registry.get(key);
const jobsData = () => require('./mathis-data/jobs');
const report = () => require('../executive/report');
const divName = d => lib.DIVISION_NAMES[d] || String(d);

/**
 * Whether this login may link a set to a job of division d: one of the four
 * job divisions, at level 1 or above there (a sales setting is not, nor is
 * one outside Turf and Paving, which counts as no access), and reaching the
 * jobs list there as the job pages show it (./mathis-data/engine reachOf).
 */
function mayLinkIn(authz, d) {
  if (!LINK_DIVISIONS.includes(d)) return false;
  const t = engine().tierIn(authz, d);
  if (t !== 'basic' && t !== 'full') return false;
  return engine().reachOf(datasetOf('jobs'), authz).has(d);
}

/**
 * Whether this login sees division d's job list (sales included, in Turf
 * and Paving only: a sales setting anywhere else is no access): the job's
 * identity is shown only then.
 */
const seesJobsIn = (authz, d) => LINK_DIVISIONS.includes(d)
  && !(engine().tierIn(authz, d) === 'sales' && d !== 'turf' && d !== 'paving')
  && engine().reachOf(datasetOf('jobs'), authz).has(d);

/** Whether this login's pages show division d's bid lines (quantities): the comparison is shown only then. */
const seesBidLinesIn = (authz, d) => LINK_DIVISIONS.includes(d) && engine().reachOf(datasetOf('bid_lines'), authz).has(d);

/**
 * planFilingProblem(row, link): may a set filed as row ({ visibility,
 * division, min_level }) carry link ({ division, id } or null)? A linked set
 * is filed only to its job's division at level 1 or level 3, or kept
 * private: never for sales, never for the whole company, never to another
 * division. → null, or the sentence a re-file is refused with.
 */
function planFilingProblem(row, link) {
  if (!link || link.division == null || link.id == null) return null;
  const d = String(link.division);
  const r = row || {};
  if (r.visibility === 'private') return null;
  if (r.visibility === 'division' && r.division === d && (r.min_level === 'basic' || r.min_level === 'full')) return null;
  return `This plan set is linked to a ${divName(d)} job. Unlink it first or file it to ${divName(d)}.`;
}

/**
 * planFilingProblem's sentence as this login is told it: the job's division
 * is named only to a login that sees that division's jobs (to anyone else
 * the link is one they can't see, its division unsaid). → null or the
 * sentence.
 */
function filingRefusal(authz, row, link) {
  const problem = planFilingProblem(row, link);
  if (!problem) return null;
  return seesJobsIn(authz, String(link.division)) ? problem : FILED_HIDDEN;
}

/** A job reference from a request: { division, id } with the id as text, or null. */
function jobRef(v) {
  const j = v && typeof v === 'object' ? v : {};
  const division = String(j.division == null ? '' : j.division).toLowerCase().trim();
  const id = P.cleanText(String(j.id == null ? '' : j.id)).trim();
  if (!division || !id || id.length > JOB_ID_MAX) return null;
  return { division, id };
}

/**
 * Division d's listed jobs, read without error (./mathis-data/jobs
 * readJobLists: archived jobs are never listed): { jobs } or { unreadable:
 * true }. A list that could not be read is said, never taken as empty.
 */
async function jobListOf(sql, companyCode, d) {
  const got = await jobsData().readJobLists({ sql, companyCode }, [d]);
  if (got.unreadable.includes(d) || !got.lists.has(d)) return { unreadable: true };
  return { jobs: got.lists.get(d) };
}

/** A job as the picker and the drawer name it: id, name and number, nothing else. */
const jobName = p => ({
  id: String(p.id),
  name: safeText(report().projName(p), 160) || 'Untitled',
  number: safeText(report().projJob(p), 40) || null,
});

/**
 * GET ?plan_jobs=1&division=d: the jobs this login may link a set to in d,
 * listed as its job pages list them (id, name, number; never an archived job
 * and never another field). 403 where it may not link (level 1 or above with
 * the jobs list there). → { jobs } or { unreadable: true }.
 */
async function planJobs(c, authz, division) {
  P.requireScope(authz);
  const d = String(division == null ? '' : division).toLowerCase().trim();
  if (!LINK_DIVISIONS.includes(d)) throw new LibraryError(400, NOT_LINKED_DIVISION);
  if (!mayLinkIn(authz, d)) throw new LibraryError(403, LINK_NEEDS);
  const got = await jobListOf(sqlOf(c), String(authz.companyCode).toUpperCase(), d);
  if (got.unreadable) return { division: d, unreadable: true };
  return { division: d, jobs: got.jobs.slice(0, PICKER_MAX).map(jobName) };
}

/** The set's link as stored now: { division, id } or null (and the set's stage). */
async function linkRow(sql, co, docId) {
  const r = (await sql`SELECT stage, job_division, job_id FROM mathis_plan_sets WHERE doc_id = ${docId} AND company_code = ${co}`)[0];
  if (!r) return null;
  return { stage: r.stage, link: r.job_id == null ? null : { division: String(r.job_division), id: String(r.job_id) } };
}

/**
 * A short tag for a set's link as stored ('none' without one): the page gets
 * it with the comparison and sends it back with Link or Unlink, which are
 * refused (409 LINK_MOVED) when the link is no longer the one it showed.
 * It names no job.
 */
function linkTagOf(co, docId, link) {
  if (!link) return 'none';
  return crypto.createHash('sha256').update(JSON.stringify([String(co), Number(docId), String(link.division), String(link.id)])).digest('hex').slice(0, 16);
}

/** The link a page showed (its tag) is still the one stored, or nothing was said: else 409. */
function sameLink(t, was) {
  if (was === undefined || was === null) return;
  if (typeof was !== 'string' || was !== linkTagOf(t.s.companyCode, t.docId, t.link)) throw new LibraryError(409, LINK_MOVED);
}

/** The set behind a link change: readable (404), a plan set (400), this login may change it (403), finished (409). */
async function linkTarget(c, authz, id) {
  const s0 = P.requireScope(authz);
  const sql = sqlOf(c);
  const docId = P.toId(id);
  if (!docId) throw new LibraryError(400, 'id is required.');
  const s = await P.withFolders(sql, s0);
  const row = await P.readableRow(sql, s, docId);
  if (!row) throw new LibraryError(404, NO_DOC);
  if (!P.isPlanRow(row)) throw new LibraryError(400, 'This document is not a plan set.');
  if (!P.manageableBy(s, row)) throw new LibraryError(403, 'You can read this plan set but not change it.');
  const ln = await linkRow(sql, s.companyCode, docId);
  if (!ln || ln.stage !== 'ready' || row.status !== 'ready') throw new LibraryError(409, NOT_FINISHED);
  return { s, sql, docId, row, link: ln.link };
}

/**
 * The link written in one statement, only while the set is filed, foldered
 * and linked exactly as read (its folder chain too): a re-file or another
 * link in another tab in between makes it 409 DOC_CHANGED.
 */
async function writeLink(sql, s, row, from, to) {
  const pin = P.chainOf(s, row.folder_id);
  const r = await run(sql, F`UPDATE mathis_plan_sets ps SET job_division = ${to ? to.division : null}::text,
      job_id = ${to ? to.id : null}::text, updated_at = NOW()
    FROM mathis_library_docs d
    WHERE ps.doc_id = ${Number(row.id)} AND ps.company_code = ${s.companyCode}
      AND d.id = ps.doc_id AND d.company_code = ps.company_code AND d.status = 'ready' AND ps.stage = 'ready'
      AND d.owner_id = ${row.owner_id} AND d.visibility = ${row.visibility} AND d.division IS NOT DISTINCT FROM ${row.division || null}
      AND d.min_level = ${row.min_level} AND d.folder_id IS NOT DISTINCT FROM ${row.folder_id == null ? null : Number(row.folder_id)}
      AND ps.job_division IS NOT DISTINCT FROM ${from ? from.division : null}::text
      AND ps.job_id IS NOT DISTINCT FROM ${from ? from.id : null}::text
      AND ${P.pinned(s, pin)}
    RETURNING ps.doc_id`);
  if (!r.length) throw new LibraryError(409, P.DOC_CHANGED);
}

/**
 * POST { action: 'plan_link', id, job: { division, id }, was }: the set
 * linked to one job; was, when given, the link tag the page showed (else
 * 409, nothing changed). Who may change the set, at level 1 or above in the job's division
 * with its jobs list; the job listed there now (a list that could not be
 * read: 503, nothing linked); the set filed to that division at level 1 or
 * 3, or private (planFilingProblem; never re-filed for it). A link to a job
 * this login cannot see is changed only by someone who can. Made by a level
 * 3 (canReadPlans) with the reader on, it arms the match to the bid once for
 * that job (./plan-match.js); by anyone else it starts nothing paid.
 * → { ok, linked: { division, id, name, number }, matching, document }.
 */
async function planLink(c, authz, body) {
  const b = body && typeof body === 'object' ? body : {};
  const job = jobRef(b.job);
  if (!job) throw new LibraryError(400, 'job must name a division and a job id.');
  if (!LINK_DIVISIONS.includes(job.division)) throw new LibraryError(400, NOT_LINKED_DIVISION);
  const t = await linkTarget(c, authz, b.id);
  const { s, sql, docId, row, link } = t;
  if (!mayLinkIn(authz, job.division)) throw new LibraryError(403, LINK_NEEDS);
  if (link && !mayLinkIn(authz, link.division)) throw new LibraryError(403, LINK_HIDDEN);
  sameLink(t, b.was);
  const list = await jobListOf(sql, s.companyCode, job.division);
  if (list.unreadable) throw new LibraryError(503, JOBS_UNREADABLE);
  const p = list.jobs.find(x => String(x.id) === job.id);
  if (!p) throw new LibraryError(404, NO_JOB);
  if (planFilingProblem(row, job)) {
    throw new LibraryError(409, `This plan set is filed where a ${divName(job.division)} job's plans can't be. `
      + `File it to ${divName(job.division)} first.`);
  }
  const same = link && link.division === job.division && link.id === job.id;
  if (!same) await writeLink(sql, s, row, link, job);
  let matching = false;
  if (!same) {
    console.info(`[mathis-library] company ${s.companyCode}: user ${s.userId} linked plan set ${docId} to a ${job.division} job.`);
    matching = await require('./plan-match').armOnLink(sql, s, row, job);
  }
  return { ok: true, linked: { division: job.division, ...jobName(p) }, matching, document: await metaNow(sql, s, docId) };
}

/**
 * POST { action: 'plan_unlink', id, was }: the set's link taken off (who may
 * change the set; nothing else changes, its matches stay stored for that
 * job and come back with a link to it). No link: { ok } all the same. was,
 * when given, the link tag the page showed (else 409, nothing changed).
 */
async function planUnlink(c, authz, id, was) {
  const t = await linkTarget(c, authz, id);
  const { s, sql, docId, row, link } = t;
  sameLink(t, was);
  if (link) {
    await writeLink(sql, s, row, link, null);
    console.info(`[mathis-library] company ${s.companyCode}: user ${s.userId} unlinked plan set ${docId}.`);
  }
  return { ok: true, document: await metaNow(sql, s, docId) };
}

module.exports = {
  planStart, putSheetPart, planFinish, planMerge, planSheets,
  startRead, pauseRead, continueRead, rereadSheet, readerSet, sheetPreview, sheetRecord,
  landRecord, refreshIndex, convertLayout, readerOn, estimateOf, estimateFull, holdOf, capRoom, readerTarget,
  // a set linked to a job (./plan-match.js, ./plan-diff.js)
  planFilingProblem, filingRefusal, planJobs, planLink, planUnlink, mayLinkIn, seesJobsIn, seesBidLinesIn, jobListOf, jobName, jobRef, linkTagOf,
  LINK_DIVISIONS, JOBS_UNREADABLE, NO_JOB, LINK_NEEDS, LINK_HIDDEN, LINK_MOVED, FILED_HIDDEN, NO_DOC, NOT_FINISHED, MERGE_LINKS,
  SHEET_TEXT_MAX, TEXT_ONLY, SCAN_ONLY, SHEET_SPAN, REVIEW_FIRST, RECORD_TEXT_MAX, CAP_FACTOR, MERGE_REVIEWING,
  _deps,
  _test: { firstPass, chunksFor, indexLines, indexChunks, recordText, sheetPieces, tbValue, sheetsFrom, scrubDeep, cleanDeep, isPdf, SHEET_MEMORY },
};
