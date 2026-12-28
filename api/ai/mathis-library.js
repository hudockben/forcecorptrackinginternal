'use strict';
/**
 * /api/ai/mathis-library — the Mathis Library: outside documents people
 * upload for Mathis to search and read.
 *
 *   GET                      the documents this login may read, newest first
 *                            (each with its folderId, null at the top); where
 *                            it may file one (targets); the limits (with
 *                            folders: { maxDepth, nameMax }); and the folders
 *                            it may read (folders). Only the newest 1,000
 *                            documents are listed; truncated: true is added
 *                            when older ones were left out
 *   GET    ?probe=1          { library: true, limits } — whether this login
 *                            has a library at all (403 when it has none),
 *                            reading no document: the widget asks before it
 *                            offers its paperclip
 *   GET    ?q=<text>         search everything this login may read, in every
 *                            folder (not only the newest 1,000 listed) →
 *                            { query, folders, documents, inside, truncated:
 *                            { folders, documents, inside } }: folders whose
 *                            name holds every word of the query (any case),
 *                            documents whose title or file name does, and
 *                            documents whose text matches (Mathis's own
 *                            search rules, one hit each, with match:
 *                            { snippet (plain text), page, pageLabel }).
 *                            Each is as the listing gives it, with path: the
 *                            names of the folders it sits in, from the top
 *                            ([] at the top). At most 50, 50 and 30; truncated
 *                            says which left more out. The read rule is the
 *                            listing's. Under 2 characters: all empty, and
 *                            nothing is read.
 *   GET    ?id=N             one document's details
 *   GET    ?id=N&part=K      part K of a finished document's original, as
 *                            { part, partCount, data: base64 }
 *   GET    ?id=N&text=1[&from=K]
 *                            its stored text (what Mathis reads), a page at
 *                            a time from chunk K (default 0), for the
 *                            widget's Text view → { id, status, label:
 *                            'page'|'slide'|'sheet', ocr, from, next, chunks:
 *                            [{ no, page, text }] }; next: the chunk to ask
 *                            for after, null at the end. Answered exactly
 *                            where part 0 would be, with ?part's codes and
 *                            sentences; no chunks for a document that did
 *                            not read
 *   POST   { action: 'start', title, filename, contentType, sizeBytes,
 *            sha256, visibility, division, minLevel, note, folderId }
 *                            → { id, partBytes, partCount }. folderId: the
 *                            folder it goes in (left out or null: the top)
 *   PUT    ?id=N&part=K  { data: base64 }
 *                            one part of the caller's own unfinished upload
 *   POST   { action: 'finish', id }
 *                            check the parts, read the text (and the scan) →
 *                            { document }. Safe to call twice.
 *   POST   { action: 'reread', id }
 *                            read a kept original again (a scan the reader
 *                            could not get to, say) → { document }. For a
 *                            no_text or failed document, by whoever may manage it.
 *   PATCH  ?id=N  { title?, visibility?, division?, minLevel?, folderId? }
 *                            folderId present is a move (null: to the top);
 *                            { title } alone is a rename (the drawer's Rename,
 *                            plan sets too), for whoever may manage it
 *   DELETE ?id=N             a finished file goes to the trash → { ok, id,
 *                            trashed: true, keepDays }: kept keepDays (30)
 *                            days, read by nobody meanwhile, then deleted
 *                            for good. A plan set (with every sheet under
 *                            it) and an unfinished upload are deleted at
 *                            once → { ok, id }
 *   GET    ?trash=1          → { trash: [{ id, title, filename, sizeBytes,
 *                            deletedAt, deletedBy, purgeAt, access }],
 *                            keepDays }: what this login may put back (an
 *                            admin of the division a file was filed for, a
 *                            company admin for a company file, the owner of
 *                            a private one), newest first
 *   POST   { action: 'restore', id }
 *                            put a file back from the trash → { document }:
 *                            into its folder while that is no wider than it
 *                            was, else at the top at exactly the filing it
 *                            had; 404 for anything this login may not put back
 *
 *   Shared with me (docs8 E, api/lib/mathis-tags.js): files someone tagged
 *   this login on. A tag never opens a file: each is listed only while the
 *   library's own rule lets this login read it now.
 *   GET    ?tagged=1         → { tagged: [{ id, document, sharedBy, note,
 *                            sharedAt, seen }], unseen }, newest first
 *   GET    ?tagged=count     → { unseen }
 *   GET    ?tags=N           → { tags: [{ username, status: 'Opened'|'Not
 *                            yet' }] }: the people this login tagged on file
 *                            N, only for a login that manages it; anyone
 *                            else gets an empty list
 *   GET    ?tags=mine        → { files: [{ id, tags: [{ username, status }] }] }:
 *                            the same for every file this login tagged
 *                            people on and manages now (docs8 F2, the
 *                            drawer's rows), in one read
 *   POST   { action: 'tag_seen', id }   → { ok, id }: marked as seen
 *   POST   { action: 'untag', id }      → { ok, id }: off this login's list
 *   POST   { action: 'untag_undo', id } → { ok, id }: back on it (24 hours,
 *                            only while it can still read the file)
 *   The listing gains tagged: { unseen } when there are some. Downloading
 *   part 0, the Text view and Mathis's read mark a tagged file seen.
 *
 *   The folder upload (folder-upload.js on the page; limits carry have:
 *   { maxHashes } and byFolder: true where this server has these):
 *   POST   { action: 'start', …, uploadRef }
 *                            uploadRef (32 lowercase hex, optional) makes a
 *                            start safe to send again: the same login's
 *                            start with that ref answers with the upload it
 *                            made (same file, size, SHA-256, folder, filing),
 *                            even past the 8-unfinished limit; on anything
 *                            else 409 code 'ref_conflict'
 *   POST   { action: 'have', filing: { visibility, division, minLevel },
 *            items: [{ sha256, name, folderId, fresh? }] }   (1 to 200)
 *                            → { have: [{ sha256, name, folderId, fresh,
 *                            verdict: 'present'|'present_unread'|'stuck_mine'|
 *                            'refused_before'|'none', copy: Document|null,
 *                            elsewhere: { id, title, folderId, status }|null }] }.
 *                            Read-only: which files are already in the
 *                            library, among the copies this login may read
 *   GET    ?folder=N | ?folder=top
 *                            → { folder: N|null, documents, truncated? }: one
 *                            folder's documents (newest 1,000), 404 code
 *                            'no_folder' for a folder this login may not read
 *   GET    ?unfinished=1     → { unfinished: [{ id, title, filename, plan,
 *                            folderId, createdAt, minutes }] }: this login's
 *                            own unfinished uploads, oldest first
 *   DELETE ?id=N&ifUploading=1
 *                            only while it is still unfinished; else 409 code
 *                            'not_uploading' and nothing is deleted
 *   Refusals a page acts on carry a code beside the sentence: 429
 *   'open_uploads', 400 'not_within', 400 'too_deep', 403 'filing', 404
 *   'no_folder', 409 'changed', 409 'too_many_folders'.
 *
 *   Plan sets (api/lib/mathis-plans.js): drawing sheets uploaded together as
 *   one document of kind 'plans', kept a sheet at a time. Never for sales
 *   logins, never filed for sales; no download (they have no one original).
 *   POST   { action: 'plan_start', title?, note?, visibility, division, minLevel,
 *            folderId?, sheets: [{ seq, name, sizeBytes, sha256 }] }
 *                            → { id, partBytes, resumed, sheets: [{ seq,
 *                            partCount, done }] }. seq 1..n in upload order;
 *                            up to 200 sheets of up to 20 MB, 300 MB in all
 *                            (413 past any). The same login starting the same
 *                            sheets, filed the same way, within a day resumes
 *                            it (resumed: true, done: true for sheets in).
 *   PUT    ?id=N&sheet=S&part=K  { data: base64 }
 *                            → { ok, sheet, part, sheetDone, sheetsDone,
 *                            sheetCount }. A sheet's last part in: its size
 *                            and SHA-256 are checked (422 and its parts
 *                            cleared when they do not match), then its text
 *                            layer and title block are read. 409 { error,
 *                            code: 'checking' } while that sheet is being
 *                            checked: the same part is sent again shortly.
 *   POST   { action: 'plan_finish', id }
 *                            → { sets: [{ id, title, sheetCount }], split }.
 *                            409 while a sheet has not arrived. Splits an
 *                            upload of several projects into one set each
 *                            when that is clear. Safe to call twice.
 *   POST   { action: 'plan_merge', id }
 *                            → { document }: the sets split from one upload
 *                            back into one, for a login who can change them all
 *                            (a set it cannot read is left out, as if gone).
 *   GET    ?id=N&sheets=1    → { sheets: [{ seq, page, number, title,
 *                            revision, revisionDate, project, words,
 *                            sizeBytes, scan, textOnly, problem, name,
 *                            reading: { state: 'text'|'queued'|'reading'|
 *                            'read'|'failed', zoom, hasRecord, reason,
 *                            verbatim, preview, readAt } }] }
 *                            (name: the file the sheet came from; textOnly:
 *                            nothing read from its pictures yet)
 *
 *   Reading a set's sheets as pictures (api/lib/mathis-plans.js, the queue
 *   api/lib/plan-queue.js, the cron api/cron/plan-reader.js). Who may start,
 *   pause, carry on or read a sheet again: a level 3, division admin or
 *   platform admin in the division the set is filed to; a company admin for a
 *   company-wide set; for a private set its owner, if level 3 somewhere —
 *   anyone else who can read the set gets 403 with the level 3 line. Off
 *   unless PLAN_READER_ENABLED is '1' or 'true' AND the company's reader row
 *   is on: 409 { code: 'reader_off' } "Reading sheets as pictures isn't turned
 *   on yet." No answer here ever holds an amount of money.
 *   POST   { action: 'plan_read', id }
 *                            "Read every sheet": each sheet not read yet (a
 *                            failed one again) queued; an identical sheet
 *                            already read is taken from it at no cost →
 *                            { ok, queued, reused, minutes: { low, high } |
 *                            null, document }. Safe to call twice.
 *   POST   { action: 'plan_pause', id }
 *                            stop taking new sheets (409 when none waits)
 *                            → { ok, document }
 *   POST   { action: 'plan_continue', id }
 *                            carry on after a pause or the set's limit
 *                            (409 while today's limit holds) → { ok, document }
 *   POST   { action: 'plan_reread_sheet', id, seq, verbatim? }
 *                            read one sheet again (verbatim: word for word);
 *                            its old reading stays until the new one is in;
 *                            409 while it is being read → { ok, sheet:
 *                            { seq, state, verbatim }, minutes, document }
 *   POST   { action: 'plan_reader_set', enabled, companyCode?, dailyCapCents? }
 *                            a platform admin only (403 for anyone else):
 *                            turn a company's reader on or off → { ok,
 *                            companyCode, enabled }
 *   GET    ?id=N&sheet=S     what was read from sheet S's pictures, as Mathis
 *                            reads it → { notice, sheet: { seq, page, number,
 *                            title }, read, text, verbatim, cut, readAt }
 *   GET    ?id=N&sheet=S&preview=1
 *                            the sheet's preview picture: image/jpeg drawn
 *                            by this server (404 until it has one). Fetched
 *                            with the Authorization header, shown from a blob.
 *   A document's plan meta gains reading: { state: 'idle'|'queued'|'reading'|
 *   'paused'|'done', read, failed, queued, reading, zoom, toRead, minutes,
 *   pausedReason, readerOn, canStart, canManageReading } and textOnly.
 *
 *   A set's review (api/lib/plan-review.js), written by the reader's cron once
 *   a level 3's reading is done; read by every login that reads the set:
 *   GET    ?id=N&review=1    → { review: { state: 'none'|'waiting'|'writing'|
 *                            'ready'|'failed', stale, changedSheets, sections,
 *                            writtenAt, waitReason, error } } (404 as a
 *                            missing set for anyone who may not read it).
 *   POST   { action: 'plan_review', id }
 *                            "Write review" / "Rewrite review": who may start
 *                            the reading only (403 in the review's words),
 *                            the reader on, a sheet read (else 409), none
 *                            waiting to be read (else 409); up to date: 409;
 *                            waiting or being written: { ok } and nothing
 *                            changes → { ok, queued, document }.
 *   A document's plan meta gains review: { state, stale, canWrite, waitReason }.
 *   Never an amount, anywhere.
 *
 *   A set linked to a job, matched to its bid and compared with it
 *   (api/lib/mathis-plans.js, api/lib/plan-match.js):
 *   GET    ?plan_jobs=1&division=d
 *                            → { division, jobs: [{ id, name, number }] } or
 *                            { division, unreadable: true }: the jobs this
 *                            login may link a set to (level 1 or above there,
 *                            with its jobs list; 403 elsewhere).
 *   POST   { action: 'plan_link', id, job: { division, id }, was }
 *                            who may change the set, at level 1 or above in
 *                            the job's division; the job listed (404; a list
 *                            that could not be read: 503); the set filed to
 *                            that division at level 1 or 3, or private (409).
 *                            → { ok, linked, matching, document }
 *   POST   { action: 'plan_unlink', id, was }  → { ok, document }
 *                            was (both): the comparison's linkTag, the link
 *                            the page showed; changed since: 409, nothing done.
 *   GET    ?id=N&compare=1  → { compare: { link, linkState, linkTag, canLink,
 *                            linkDivisions, bid, note, match, rows, scope,
 *                            notInBid, orphans, unmatchedLines } }: quantities
 *                            only, and the bid side only for a login whose
 *                            pages show that job's bid lines.
 *   POST   { action: 'plan_match', id }   a level 3: match (again) → { ok, queued }
 *   POST   { action: 'plan_match_set', id, sheet, item, bidItem }
 *                            a level 3 corrects one item's match → { ok }
 *   POST   { action: 'plan_unmatch', id, sheet, item }   → { ok }
 *
 *   Two revisions (api/lib/plan-diff.js):
 *   POST   { action: 'plan_replaces', id, older }   who may change both: the
 *                            newer set tied to the one it replaces (older
 *                            null unties it) → { ok, replaces }
 *   POST   { action: 'plan_diff', id }   a level 3: compare → { ok, queued }
 *   GET    ?id=N&diff=1     → { diff: { replaces, canChoose, suggestions,
 *                            state, stale, sections, writtenAt, waitReason,
 *                            error, canStart } } (404 unless the login may
 *                            read both sets).
 *
 *   POST   { action: 'folder_create', name, parentId, visibility, division, minLevel, createRef? }
 *                            → 201 { folder }. createRef (32 lowercase hex,
 *                            the folder upload's): sent again, the folder
 *                            it made; on anything else 409 ref_conflict.
 *   POST   { action: 'folder_update', id, name?, visibility?, division?, minLevel?, parentId? }
 *                            → { folder }; parentId present is a move (null: to the top)
 *   POST   { action: 'folder_delete', id }
 *                            → { ok: true, id }; only an empty folder (files
 *                            in the trash in it are taken out of it and
 *                            stay in the trash)
 *   POST   { action: 'folder_clear_check', id }
 *                            → { folder: { id, name }, files, folders, hidden, trashed, token }:
 *                            what clearing it out would delete — every
 *                            document and folder under it, whoever's, in
 *                            any state, the trash too (the folder itself
 *                            not counted) — how many of those this login
 *                            cannot see, and how many files are in the trash.
 *                            Counts only, never a name, owner or id; token
 *                            is opaque (sealed, different on every check).
 *   POST   { action: 'folder_clear', id, files, folders, token, hidden? }
 *                            → { ok: true, id, files, folders }: deletes the
 *                            folder and everything under it in one statement,
 *                            only if what is there is still exactly the rows
 *                            the check counted (the token says which), with
 *                            the counts sent (hidden too, if sent); else 409
 *                            and nothing. No token, or not one the check
 *                            answered: 400.
 *                            Both clear-out actions: a company admin (role
 *                            admin, or platform admin) who can read the
 *                            folder; 403 for anyone else who can read it.
 *
 * A folder's filing follows into everything in it: nothing inside is more
 * open than the folder. A folder this login may not read answers 404 "No such
 * folder.", exactly like one that does not exist.
 *
 * Who may read, file and manage what is api/lib/mathis-library.js; this file
 * only routes. A document this login may not read answers 404, exactly like
 * one that does not exist. Field-only logins have no library and get 403.
 *
 * A file travels in parts of 2 MB (about 2.8 MB as base64 in JSON) both ways,
 * because the platform caps a request and a response at 4.5 MB. An original
 * is never sent back as raw bytes from this site: an uploaded page served
 * here could run as this site. The page puts the parts back together itself.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth } = require('../lib/auth');
const mathis = require('../lib/mathis-context');
const lib = require('../lib/mathis-library');
const plans = require('../lib/mathis-plans');
const planReview = require('../lib/plan-review');
const planMatch = require('../lib/plan-match');
const planDiff = require('../lib/plan-diff');
const tagsLib = require('../lib/mathis-tags');

function bodyOf(req) {
  let b = req.body;
  if (b == null || b === '') return {};
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string') {
    try { b = JSON.parse(b); } catch { return null; }
  }
  return b && typeof b === 'object' && !Array.isArray(b) ? b : null;
}

const has = (q, k) => q && q[k] != null && q[k] !== '';

function unavailable(err) {
  const m = String((err && err.message) || '');
  return (err && err.name === 'NeonDbError')
    || /fetch failed|connection|ECONN|ETIMEDOUT|EAI_AGAIN|socket|network|timeout|terminat/i.test(m);
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const payload = await requireAuth(req, res);
  if (!payload) return;

  const authz = mathis.authzFrom(payload);
  if (!authz) return res.status(401).json({ error: 'Your access could not be verified — please log in again.' });
  if (!lib.hasLibrary(authz)) return res.status(403).json({ error: lib.NO_LIBRARY });

  const q = req.query || {};
  const sql = neon(process.env.DATABASE_URL);

  try {
    if (req.method === 'GET') {
      // The 403 above has already answered a login with no library.
      if (has(q, 'probe')) return res.status(200).json({ library: true, limits: lib.limits(lib.libraryScope(authz)) });
      if (has(q, 'draft')) {
        // A document Mathis made in the chat (api/lib/doc-make.js): its maker
        // only, for 24 hours, while their access still covers what it was
        // made from. Every miss is the same 404; a check that cannot be made
        // sends no bytes.
        const r = await require('../lib/doc-make').readDraft(sql, authz, q.draft, has(q, 'part') ? q.part : null);
        return res.status(r.status).json(r.body);
      }
      if (has(q, 'plan_jobs')) {
        return res.status(200).json(await plans.planJobs(sql, authz, q.division));
      }
      if (has(q, 'id') && has(q, 'compare')) {
        return res.status(200).json(await planMatch.getCompare(sql, authz, q.id));
      }
      if (has(q, 'id') && has(q, 'diff')) {
        return res.status(200).json(await planDiff.getDiff(sql, authz, q.id));
      }
      if (has(q, 'id') && has(q, 'sheets')) {
        return res.status(200).json(await plans.planSheets(sql, authz, q.id));
      }
      if (has(q, 'id') && has(q, 'sheet') && has(q, 'preview')) {
        // A picture this server drew of the sheet (a JPEG, checked), never a
        // file someone uploaded; it may be kept a few minutes by this browser.
        const jpeg = await plans.sheetPreview(sql, authz, q.id, q.sheet);
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Content-Length', String(jpeg.length));
        res.setHeader('Content-Disposition', 'inline; filename="sheet.jpg"');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('Cache-Control', 'private, max-age=300');
        return res.status(200).end(jpeg);
      }
      if (has(q, 'id') && has(q, 'sheet')) {
        return res.status(200).json(await plans.sheetRecord(sql, authz, q.id, q.sheet));
      }
      if (has(q, 'id') && has(q, 'review')) {
        return res.status(200).json(await planReview.getReview(sql, authz, q.id));
      }
      if (has(q, 'id') && has(q, 'part')) {
        const part = await lib.readPart(sql, authz, q.id, q.part);
        // docs8 E: a file someone tagged this login on reads as seen once its first part is downloaded.
        if (Number(q.part) === 0) await tagsLib.seenQuietly(sql, authz, q.id);
        return res.status(200).json(part);
      }
      if (has(q, 'id') && has(q, 'text')) {
        // The stored text, a page of chunks at a time, for the widget's Text
        // view: under ?part's rule, so no more than Download reaches.
        const pages = await lib.textPages(sql, authz, q.id, q.from);
        // docs8 E: and read as seen, as a download is (its first page: the view always opens there).
        if (!Number(q.from)) await tagsLib.seenQuietly(sql, authz, q.id);
        return res.status(200).json(pages);
      }
      if (has(q, 'id') && has(q, 'head')) {
        // The first lines of the stored text (at most lib.HEAD_CHARS), for a
        // filing card's live preview. The same read rule as ?id: a document
        // this login may not read is a 404 like one that does not exist.
        const head = await lib.headText(sql, authz, q.id);
        if (!head) return res.status(404).json({ error: 'No such document.' });
        return res.status(200).json(head);
      }
      if (has(q, 'id')) {
        const document = await lib.getDocument(sql, authz, q.id);
        if (!document) return res.status(404).json({ error: 'No such document.' });
        return res.status(200).json({ document });
      }
      // ?q= is a search even when empty (it then answers nothing), never the listing.
      if (Object.prototype.hasOwnProperty.call(q, 'q')) {
        return res.status(200).json(await lib.findInLibrary(sql, authz, Array.isArray(q.q) ? q.q[0] : q.q));
      }
      if (has(q, 'folder')) return res.status(200).json(await lib.folderListing(sql, authz, q.folder));
      if (has(q, 'unfinished')) return res.status(200).json(await lib.unfinishedUploads(sql, authz));
      if (has(q, 'trash')) return res.status(200).json(await lib.trashList(sql, authz));
      // docs8 E: Shared with me, its unseen count, and a manager's Opened / Not yet.
      if (has(q, 'tagged')) {
        if (String(q.tagged) === 'count') return res.status(200).json({ unseen: await tagsLib.taggedCount(sql, authz) });
        return res.status(200).json(await tagsLib.taggedList(sql, authz));
      }
      // docs8 F2: the same for every file this login tagged people on and manages, in one read (the drawer's rows).
      if (has(q, 'tags') && String(q.tags) === 'mine') return res.status(200).json(await tagsLib.tagStatusMine(sql, authz));
      if (has(q, 'tags')) return res.status(200).json(await tagsLib.tagStatus(sql, authz, q.tags));
      const listing = await lib.listing(sql, authz);
      // docs8 E: how many files shared with this login it has not opened yet,
      // only when there are some (a count, never the files): the listing
      // itself is exactly as it was.
      let unseen = 0;
      try { unseen = await tagsLib.taggedCount(sql, authz); } catch (err) { console.error('[mathis-library] tags not counted:', err && err.message); }
      return res.status(200).json(unseen > 0 ? Object.assign(listing, { tagged: { unseen } }) : listing);
    }

    const body = bodyOf(req);
    if (!body) return res.status(400).json({ error: 'The request body must be a JSON object.' });

    if (req.method === 'POST') {
      if (body.action === 'start') {
        return res.status(201).json(await lib.startUpload(sql, authz, body));
      }
      if (body.action === 'finish') {
        const document = await lib.finishUpload(sql, authz, body.id);
        if (!document) return res.status(404).json({ error: 'No such upload.' });
        return res.status(200).json({ document });
      }
      if (body.action === 'reread') {
        const document = await lib.rereadDocument(sql, authz, body.id);
        if (!document) return res.status(404).json({ error: 'No such document.' });
        return res.status(200).json({ document });
      }
      if (body.action === 'have') {
        return res.status(200).json(await lib.haveFiles(sql, authz, body));
      }
      if (body.action === 'plan_start') {
        return res.status(200).json(await plans.planStart(sql, authz, body));
      }
      if (body.action === 'plan_finish') {
        return res.status(200).json(await plans.planFinish(sql, authz, body.id));
      }
      if (body.action === 'plan_merge') {
        return res.status(200).json(await plans.planMerge(sql, authz, body.id));
      }
      if (body.action === 'plan_read') {
        return res.status(200).json(await plans.startRead(sql, authz, body.id));
      }
      if (body.action === 'plan_pause') {
        return res.status(200).json(await plans.pauseRead(sql, authz, body.id));
      }
      if (body.action === 'plan_continue') {
        return res.status(200).json(await plans.continueRead(sql, authz, body.id));
      }
      if (body.action === 'plan_reread_sheet') {
        return res.status(200).json(await plans.rereadSheet(sql, authz, body));
      }
      if (body.action === 'plan_reader_set') {
        return res.status(200).json(await plans.readerSet(sql, authz, body));
      }
      if (body.action === 'plan_review') {
        return res.status(200).json(await planReview.requestReview(sql, authz, body.id));
      }
      if (body.action === 'plan_link') {
        return res.status(200).json(await plans.planLink(sql, authz, body));
      }
      if (body.action === 'plan_unlink') {
        return res.status(200).json(await plans.planUnlink(sql, authz, body.id, body.was));
      }
      if (body.action === 'plan_match') {
        return res.status(200).json(await planMatch.requestMatch(sql, authz, body.id));
      }
      if (body.action === 'plan_match_set') {
        return res.status(200).json(await planMatch.setMatch(sql, authz, body));
      }
      if (body.action === 'plan_unmatch') {
        return res.status(200).json(await planMatch.unmatch(sql, authz, body));
      }
      if (body.action === 'plan_replaces') {
        return res.status(200).json(await planDiff.setReplaces(sql, authz, body));
      }
      if (body.action === 'plan_diff') {
        return res.status(200).json(await planDiff.requestDiff(sql, authz, body.id));
      }
      if (body.action === 'folder_create') {
        return res.status(201).json({ folder: await lib.createFolder(sql, authz, body) });
      }
      if (body.action === 'folder_update') {
        return res.status(200).json({ folder: await lib.updateFolder(sql, authz, body) });
      }
      if (body.action === 'folder_delete') {
        return res.status(200).json(await lib.deleteFolder(sql, authz, body.id));
      }
      if (body.action === 'folder_clear_check') {
        return res.status(200).json(await lib.clearCheck(sql, authz, body.id));
      }
      if (body.action === 'folder_clear') {
        return res.status(200).json(await lib.clearFolder(sql, authz, body));
      }
      if (body.action === 'restore') {
        return res.status(200).json(await lib.restoreDoc(sql, authz, body.id));
      }
      // docs8 E: a file shared with this login: mark it seen, take it off its list, or put it back.
      if (body.action === 'tag_seen') return res.status(200).json(await tagsLib.seenAction(sql, authz, body.id));
      if (body.action === 'untag') return res.status(200).json(await tagsLib.removeMine(sql, authz, body.id));
      if (body.action === 'untag_undo') return res.status(200).json(await tagsLib.untagUndo(sql, authz, body.id));
      return res.status(400).json({ error: "action must be 'start', 'finish', 'reread', 'have', 'plan_start', 'plan_finish', 'plan_merge', "
        + "'plan_read', 'plan_pause', 'plan_continue', 'plan_reread_sheet', 'plan_reader_set', 'plan_review', "
        + "'plan_link', 'plan_unlink', 'plan_match', 'plan_match_set', 'plan_unmatch', 'plan_replaces', 'plan_diff', "
        + "'folder_create', 'folder_update', 'folder_delete', 'folder_clear_check', 'folder_clear', 'restore', "
        + "'tag_seen', 'untag' or 'untag_undo'." });
    }

    if (req.method === 'PUT') {
      if (has(q, 'sheet')) return res.status(200).json(await plans.putSheetPart(sql, authz, q.id, q.sheet, q.part, body.data));
      return res.status(200).json(await lib.putPart(sql, authz, q.id, q.part, body.data));
    }

    if (req.method === 'PATCH') {
      return res.status(200).json({ document: await lib.updateDoc(sql, authz, q.id, body) });
    }

    // DELETE (ifUploading: only an upload still unfinished). Set whenever the
    // name is there, in any letter case and even empty; only 0 or false turn
    // it off — the flag that keeps finished documents safe fails safe.
    const flagKey = Object.keys(q || {}).find(k => k.toLowerCase() === 'ifuploading');
    const ifUploading = flagKey !== undefined && !['0', 'false'].includes(String(q[flagKey]).trim().toLowerCase());
    return res.status(200).json(await lib.deleteDoc(sql, authz, q.id, { ifUploading }));
  } catch (err) {
    if (err instanceof lib.LibraryError) return res.status(err.status).json(err.code ? { error: err.message, code: err.code } : { error: err.message });
    console.error(`[mathis-library] ${req.method} failed:`, err && err.message);
    if (unavailable(err)) {
      return res.status(503).json({ error: 'The library could not be reached just now. Please try again.' });
    }
    return res.status(500).json({ error: 'Something went wrong in the library. Please try again.' });
  }
};
