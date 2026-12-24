'use strict';
/**
 * docs8 D: a file Mathis made (a draft, ../../doc-make.js), saved in its
 * maker's Mathis library from chat (library.save), and that saved file moved
 * to the trash again (library.trash, the save's Undo).
 *
 *   library.save   mathis-library.js saveMade(draft, filing, docId, { folderId, title, sha256 })
 *   library.trash  mathis-library.js deleteDoc(docId): to the library's trash
 *
 * Who: the draft's maker only, in their own conversation, within the 24
 * hours a draft is kept, while it is still open to them (draftOpen), on the
 * live site, and only a draft whose sources were all recorded. Where: their
 * library only (Documents and orders take files from the library, with their
 * own check, once it is saved). Only me unless they say otherwise; a division
 * only where every reader there, at the level chosen, meets what the file
 * was made from (../../mathis-made-audience.js targetsMet, meetsTarget); the
 * whole company never, yet. The folder is asked with buttons, never chosen.
 *
 * Offered only to a console that claims 'make' (registry.makeToolsFor, the
 * chat handler's gate); confirmed, cancelled and undone only from one
 * (execute.js NEEDS_CAP). Filed under the division 'library'. The card shows
 * the file, where it goes, who can read it and what it was made from: no
 * money at any level.
 */

const C = require('./common');

const { txt } = C;
const KIND = 'library.save';
const TRASH = 'library.trash';
const DIVISION = 'library';
const lib = () => require('../../mathis-library');
const made = () => require('../../mathis-made-audience');
const docMake = () => require('../../doc-make');
const share = () => require('../../mathis-share');
const files = () => require('../files');
const B = () => require('./library');

const S = (max, description) => ({ type: 'string', maxLength: max, description });

const TOOLS = [
  {
    name: 'propose_save_document', kind: KIND, family: 'make', verb: 'save', danger: false, ledger: 'only:owner', home: DIVISION, own: 'make',
    description: 'Prepare saving a file you made in this conversation (make_document) into the user\'s Mathis library, for the user to confirm. '
      + 'It is saved for them only unless they said who may read it; a division only where everyone there at that level may see what it was made from. '
      + 'Give the draft, the title, the folder, the division and the level only as the user typed them or pressed them. '
      + 'Documents and purchase orders take files from the library: save it first, then file it there. Nothing is saved until they press Confirm on the card.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      draft: S(200, 'Which file you made: "the file you made", its title exactly as the user typed it, or "draft #<id>" exactly as the user sent it back from a question. Leave it out for the file you just made.'),
      title: S(200, 'A new title for it, only if the user typed one.'),
      folder: S(120, 'The library folder, by its name or its place ("Jobs 2026 \u203a Specs") as the user typed it; "top" for the top of the library; or "folder #<id>" exactly as the user sent it back from a question.'),
      who: { type: 'string', enum: ['only_me', 'division', 'company'], description: 'Who may read it, only when the user said: only me, a division, or the whole company. Leave it out for only me.' },
      division: S(40, 'With who=division: the division, as the user typed it.'),
      from_level: S(40, 'The level, as the user typed it ("level 1 and up", "level 3", "everyone").'),
    } }),
  },
];

// ── Words ───────────────────────────────────────────────────────────────────

const NO_DRAFT = 'There is no file I made in this conversation to save. Files I make are kept for 24 hours; ask me to make it again.';
const EARLIER = 'the file I attached earlier';
// The words it suggests name the earlier file, so they read as filing it (B's
// library.file, Documents or an order), never as this save again while a file
// Mathis made is still waiting (intent.js readSave).
const EARLIER_SAID = 'That file is already in your library: you attached it earlier. To share it, put it in a folder, in Documents or on an order, '
  + 'ask me in words that name it (for example "put the file I attached earlier in my library for Turf, level 1 and up").';
// A pressed Save… whose file is no longer waiting: saved already, past its 24 hours, or never this login's.
const SAVE_GONE = 'That file is no longer waiting to be saved: it was saved already (it is in your Library) or its 24 hours ran out '
  + '(ask me to make it again). Nothing else was saved.';
const ELSEWHERE = 'Documents and purchase orders take files from your library. Once it is saved, ask me to file it there; the same check runs then.';
const DRAFT_PICK = /^\s*draft\s*#\s*(\d{1,15})\s*$/i;
// Words that name the file Mathis made, not one the user attached.
const MADE_WORDS = /\b(?:you\s+(?:just\s+)?(?:made|created|generated|wrote|drew\s+up|put\s+together)|mathis\s+made|the\s+draft|that\s+draft|this\s+draft|your\s+(?:file|document|draft|spreadsheet|workbook|pdf|report))\b/i;
const ELSEWHERE_RE = /\b(?:documents?|docs|purchase\s+orders?|p\.?\s?o\.?\s*[-#]?\s*\d+|orders?)\b/i;
const LIB_POINTER = /\b(?:it|that|this|the\s+(?:file|document|doc|spreadsheet|workbook|pdf|csv))\b/i;

const isOwnTyped = (b, v) => Boolean(txt(v).trim()) && b.inTyped(txt(v).trim());

// ── Which draft ─────────────────────────────────────────────────────────────

/**
 * The draft the words name: a pressed Save… button (the request's saveDraft,
 * checked by the chat handler), a picked "draft #<id>", a title typed, or the
 * one draft there is. → { id } | { needs } | { refused } | { error }.
 */
async function whichDraft(b, inp, drafts) {
  const P = C.preview();
  if (!drafts.length) return { refused: Number(b.ctx.saveDraft) > 0 ? SAVE_GONE : NO_DRAFT };
  const ids = new Set(drafts.map(d => Number(d.id)));
  // A pressed Save… is about its own file only: never another one left here.
  const pressed = Number(b.ctx.saveDraft);
  if (Number.isSafeInteger(pressed) && pressed > 0) return ids.has(pressed) ? { id: pressed } : { refused: SAVE_GONE };
  const raw = txt(inp.draft).trim();
  const pick = DRAFT_PICK.exec(raw);
  if (pick) {
    const id = Number(pick[1]);
    const re = new RegExp(`(^|[^a-z0-9])draft\\s*#\\s*0*${id}(?![0-9])`, 'i');
    if (!b.typed.some(t => re.test(t))) return { error: `"${raw.slice(0, 60)}" is not a file the user picked. Ask them which file.` };
    if (!ids.has(id)) return { refused: NO_DRAFT };
    return { id };
  }
  // A picked "the file I attached earlier" (D-9).
  if (b.typed.some(t => txt(t).trim().toLowerCase() === EARLIER.toLowerCase())) return { refused: EARLIER_SAID };
  // A title the user typed.
  if (raw && isOwnTyped(b, raw)) {
    const want = raw.toLowerCase();
    const hit = drafts.filter(d => [d.title, d.filename].some(n => txt(n).trim().toLowerCase() === want));
    if (hit.length === 1) return { id: Number(hit[0].id) };
  }
  const choices = drafts.slice(0, 5).map(d => ({ label: `${txt(d.title) || txt(d.filename)} (${txt(d.filename)})`, value: `draft #${d.id}` }));
  // A draft and a file attached earlier could both be "it": asked (D-9).
  const typedAll = b.typed.join(' \n ');
  if (!MADE_WORDS.test(typedAll) && LIB_POINTER.test(typedAll)) {
    const earlier = await files().earlierIdsFor(b.sql, b.ctx.threadId).catch(() => []);
    if (earlier.length) {
      return { needs: P.needs('draft', 'Which file do you want to save: one I made, or the file you attached earlier?',
        choices.slice(0, 4).concat([{ label: 'The file you attached earlier', value: EARLIER }])) };
    }
  }
  if (drafts.length === 1) return { id: Number(drafts[0].id) };
  return { needs: P.needs('draft', 'Which file I made do you want to save?', choices) };
}

// ── Who may read it ─────────────────────────────────────────────────────────

/**
 * Who may read it, from the user's words, among the targets its keys leave
 * (met): { filing } (Only me unless they said otherwise), or a question /
 * refusal. A target its keys refuse is refused in words that say why.
 */
function whoFrom(b, inp, s, met, names) {
  const P = C.preview();
  const L = lib();
  const A = made();
  const LB = B()._made;
  const typedAll = b.typed.join(' \n ');
  const level = LB.levelSaid(b, names);
  const priv = { filing: { visibility: 'private', division: null, minLevel: 'basic' } };
  if (inp.who === 'only_me' || PRIVATE_SAID(typedAll)) return priv;
  if (inp.who === 'company' && LB.COMPANY_RE.test(typedAll)) return { refused: A.madeRefused(A.WHY.company) };
  if (inp.who !== 'division' && !txt(inp.division).trim()) return priv;
  const all = L.uploadTargets(b.authz).filter(x => x.visibility === 'division');
  const t = LB.divisionNamed(b, all, inp.division);
  const ok = met.targets.filter(x => x.visibility === 'division');
  if (!t) {
    if (!all.length) return { refused: 'A document can only be filed to a division you hold.' };
    if (txt(inp.division).trim() && b.inTyped(inp.division)) {
      const named = all.some(x => x.name.toLowerCase() === txt(inp.division).toLowerCase().trim());
      if (!named) return { refused: 'A document can only be filed to a division you hold.' };
    }
    if (!ok.length) return { refused: A.madeRefused(met.leftOff.filter(x => x.visibility === 'division').map(x => x.why)[0] || A.WHY.unknown) };
    return { needs: P.needs('division', 'Share it with which division?', ok.map(x => ({ label: x.name, value: x.name }))) };
  }
  const here = ok.find(x => x.division === t.division);
  if (!here) {
    const off = met.leftOff.find(x => x.division === t.division);
    return { refused: A.madeRefused((off && off.why) || A.WHY.unknown) };
  }
  if (level === 'ask') {
    const choices = here.levels.map(l => ({ label: L.LEVEL_WORDS[l], value: L.LEVEL_WORDS[l] }));
    return { needs: P.needs('level', `Library files are shared by level. In ${here.name} this file can be shared for ${wordsOr(choices.map(c => c.label))}. Which one?`, choices) };
  }
  if (level && !here.levels.includes(level)) {
    const off = met.leftOff.find(x => x.division === t.division);
    return { refused: A.madeRefused((off && off.why) || A.WHY.unknown) };
  }
  // No level said: the drawer's default (level 1 and up), or the narrowest
  // level its keys leave where that is higher. Never wider than the default.
  const minLevel = level || (here.levels.includes('basic') ? 'basic' : here.levels[here.levels.length - 1]);
  return { filing: { visibility: 'division', division: t.division, minLevel } };
}
const PRIVATE_SAID = t => B()._made.PRIVATE_RE.test(t);
const wordsOr = list => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')}, or ${list[list.length - 1]}`);

// ── Building the card ───────────────────────────────────────────────────────

const draftPrint = d => C.printOf({ id: Number(d.id), sha256: String(d.sha256 || '') });

async function buildSave(b, input) {
  const P = C.preview();
  const L = lib();
  const A = made();
  const LB = B()._made;
  const F = files();
  const inp = input || {};
  const kind = KIND;
  const division = DIVISION;
  const s0 = L.libraryScope(b.authz);
  if (!s0) return { refused: LB.NO_LIB, kind, division };
  if (!share().tracksHere()) return { refused: L.MADE_PREVIEW, kind, division };
  let drafts;
  try { drafts = await docMake().liveDraftsOf(b.sql, b.authz, b.ctx.threadId, { open: true }); } catch (err) {
    console.error('[mathis-actions] drafts could not be read:', err.message);
    return { error: 'The file could not be checked just now. Try again.' };
  }
  const which = await whichDraft(b, inp, drafts);
  if (which.error) return { error: which.error };
  if (which.refused) return { refused: which.refused, kind, division };
  if (which.needs) return F.withKind(which.needs, kind, division, b, []);
  let d;
  try { d = await docMake().draftForSave(b.sql, b.authz, which.id); } catch (err) {
    console.error('[mathis-actions] draft read failed:', err.message);
    return { error: 'The file could not be checked just now. Try again.' };
  }
  if (!d) return { refused: L.MADE_EXPIRED, kind, division };
  if (d.keys_tracked !== true) return { refused: L.MADE_UNTRACKED, kind, division };
  const s = await L.withFolders(b.sql, s0);

  const met = await A.targetsMet(b.sql, b.authz, d.made_keys);
  const names = [d.title, d.filename, inp.folder, inp.title];
  const who = whoFrom(b, inp, s, met, names);
  if (who.refused) return { refused: who.refused, kind, division };
  if (who.needs) return F.withKind(who.needs, kind, division, b, []);
  let filing;
  try {
    filing = L._plans.resolveTarget(s, who.filing, 'document');
  } catch (err) {
    if (err instanceof L.LibraryError) return { refused: err.message, kind, division };
    throw err;
  }
  const where = await LB.folderFrom(b, inp, s);
  if (where.error) return { error: where.error };
  if (where.refused) return { refused: where.refused, kind, division };
  if (where.needs) return F.withKind(where.needs, kind, division, b, []);
  const to = where.keep ? null : where.id;
  if (to != null) {
    const folder = s.folders.byId.get(to);
    if (!folder || !L._test.within(filing, folder)) {
      return { refused: L._plans.notWithin('file', folder || { visibility: 'private' }, s).message, kind, division };
    }
  }
  try {
    await L._made.madeFilingCheck(b.sql, s, b.authz, d.made_keys, filing, to);
  } catch (err) {
    if (err instanceof L.LibraryError) return { refused: err.message, kind, division };
    throw err;
  }
  let title = txt(d.title) || txt(d.filename);
  if (txt(inp.title).trim() && isOwnTyped(b, inp.title)) {
    const t = L._plans.cleanTitle(inp.title);
    if (t && t.length <= L.TITLE_MAX) title = t;
  }

  const whoW = LB.whoWords(filing, s);
  const path = await LB.folderPath(b.sql, s, to);
  const chain = L._plans.chainOf(s, to);
  const limits = chain.length && filing.visibility !== 'private' ? ` As far as its folder (${L._test.accessWords(chain[0], s)}) lets them.` : '';
  const card = P.baseCard(b, { kind, division, title: `Save ${title} in your library`, record: title, summary: `${path} \u00b7 ${whoW}` });
  card.blocks.push({ heading: 'Library', rows: [
    P.row('file', 'File', `${title} (${txt(d.filename)})`),
    P.row('where', 'Where', `Your library \u00b7 ${path}`),
    P.row('who', 'Who can read it', whoW),
    P.row('made', 'Made from', txt((d.notes && d.notes.madeFrom) || 'This conversation').slice(0, 300)),
  ] });
  const offList = met.leftOff.map(x => x.words).slice(0, 8);
  if (offList.length) P.section(card, 'left_off', 'Not offered', offList);
  P.section(card, 'afterwards', 'Afterwards', [
    filing.visibility === 'private' ? 'Only you can read it, and Mathis when you ask' : `${whoW} can read it, and Mathis when any of them asks.${limits}`,
    'Whoever opens it later must still be shown what it was made from',
    'Undo (for 24 hours, while no one changes it) moves it to the trash',
  ]);
  const notes = [];
  if (ELSEWHERE_RE.test(b.typed.join(' \n '))) notes.push(ELSEWHERE);
  card.notes = notes;
  // The draft it saves: the console marks that file's own made card saved once this card is done.
  card.draft = Number(d.id);
  const reaches = filing.visibility !== 'private';
  if (reaches) card.ack = { key: 'audience', label: `${whoW}, and Mathis when any of them asks, will be able to read this file.${limits}` };
  const after = { visibility: filing.visibility, division: filing.division || null, minLevel: filing.minLevel, folderId: to, title };
  return {
    kind, verb: 'save', division, record: title, card,
    items: [{ kind, division, recordId: `${Number(d.id)}:${b.ctx.actionId}`, basePrint: draftPrint(d),
      before: { title, draftId: Number(d.id), filename: txt(d.filename) },
      after,
      request: { draftId: Number(d.id), sha256: String(d.sha256), filing: { visibility: filing.visibility, division: filing.division || null, minLevel: filing.minLevel },
        folderId: to, title, needsAck: reaches } }],
  };
}

// ── Execution: the save ─────────────────────────────────────────────────────

const reqOf = item => (item && item.request && typeof item.request === 'object' ? item.request : {});
const docIdOf = (item, after) => {
  const v = (after && after.docId) || (item && item.after && item.after.docId) || reqOf(item).docId;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const savedWords = (item, s) => `Saved "${(item.after && item.after.title) || (item.before && item.before.title) || 'the file'}" in your library: ${B()._made.whoWords(item.after || {}, s)}.`;

/** The document id this card's save takes, taken once and kept with the item (a retry gets the same one). */
async function takeDocId(sql, row, item) {
  const r = await sql`UPDATE mathis_action_items
    SET request = jsonb_set(request, '{docId}', to_jsonb(COALESCE((request->>'docId')::bigint, nextval(pg_get_serial_sequence('mathis_library_docs', 'id')))))
    WHERE action_id = ${row.id} AND seq = ${item.seq}
    RETURNING request->>'docId' AS doc_id`;
  const n = Number(((Array.isArray(r) ? r : (r && r.rows) || [])[0] || {}).doc_id);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The saved document, with no sign-in (did an interrupted save land?): this card's id, its maker's. */
async function savedDoc(sql, row, docId) {
  if (!docId) return null;
  const r = await sql`SELECT id, title, visibility, division, min_level, folder_id, updated_at, deleted_at
    FROM mathis_library_docs WHERE id = ${docId} AND company_code = ${String(row.company_code).toUpperCase()} AND owner_id = ${Number(row.user_id)}`;
  return (Array.isArray(r) ? r : (r && r.rows) || [])[0] || null;
}

const SAVE_RUN = {
  async preflight(ctx, row, item) {
    const L = lib();
    const req = reqOf(item);
    let d;
    try { d = await docMake().draftForSave(ctx.sql, ctx.authz, req.draftId); } catch (err) {
      console.error('[mathis-actions] draft read failed:', err.message);
      return { error: 'The file could not be checked just now.', status: 503 };
    }
    // Gone (saved by another card, or expired): the save itself answers in words.
    if (!d) return { ok: true, current: null };
    if (draftPrint(d) !== item.base_print) return { stale: true, why: 'The file Mathis made changed since this card was made. Nothing was saved.' };
    if (d.keys_tracked !== true) return { error: L.MADE_UNTRACKED, status: 403 };
    const s0 = L.libraryScope(ctx.authz);
    if (!s0) return { error: B()._made.NO_LIB, status: 403 };
    const s = await L.withFolders(ctx.sql, s0);
    const f = req.filing || {};
    let filing;
    try { filing = L._plans.resolveTarget(s, f, 'document'); } catch (err) {
      if (err instanceof L.LibraryError) return { error: err.message, status: 403 };
      throw err;
    }
    const to = req.folderId == null ? null : Number(req.folderId);
    if (to != null) {
      const folder = s.folders.byId.get(to);
      if (!L.folderReadable(s, to) || !folder || !L._test.within(filing, folder)) {
        return { stale: true, why: 'That library folder changed since this card was made. Nothing was saved.' };
      }
    }
    try {
      await L._made.madeFilingCheck(ctx.sql, s, ctx.authz, d.made_keys, filing, to);
    } catch (err) {
      if (err instanceof L.LibraryError) return { error: err.message, status: 403 };
      throw err;
    }
    return { ok: true, current: d };
  },
  async run(ctx, row, item) {
    const L = lib();
    const req = reqOf(item);
    const docId = await takeDocId(ctx.sql, row, item);
    if (!docId) return { outcome: 'error', answer: { status: 500 }, message: 'The file could not be saved just now. Confirm again, or cancel.' };
    try {
      await L.saveMade(ctx.sql, ctx.authz, req.draftId, req.filing || {}, docId, { folderId: req.folderId, title: req.title, sha256: req.sha256 });
    } catch (err) {
      if (err instanceof L.LibraryError) {
        if (err.code === 'changed') return { outcome: 'stale', why: 'That library folder changed since this card was made. Nothing was saved.' };
        return { outcome: 'refused', answer: { status: err.status === 400 ? 400 : err.status === 409 ? 409 : 403 }, message: err.message };
      }
      console.error('[mathis-actions] library save failed:', err.message);
      return { outcome: 'error', answer: { status: 500 } };
    }
    const doc = await savedDoc(ctx.sql, row, docId);
    const s0 = L.libraryScope(ctx.authz);
    const s = s0 ? await L.withFolders(ctx.sql, s0) : null;
    return { outcome: 'landed', answer: { status: 200, body: { ok: true, id: docId } }, after: Object.assign({}, item.after, { docId }),
      afterPrint: doc ? B()._made.docPrint(doc) : null, message: savedWords(item, s) };
  },
  async landed(sql, row, item) {
    const docId = docIdOf(item);
    const doc = await savedDoc(sql, row, docId);
    if (!doc) return { landed: false };
    return { landed: true, after: Object.assign({}, item.after, { docId }), afterPrint: doc.deleted_at == null ? B()._made.docPrint(doc) : null,
      message: savedWords(item, null) };
  },
};

/**
 * The saved file as this login may open it now: the drawer's read rule, then
 * its made keys (madeRow), so one whose records they are no longer shown
 * answers as gone, its title unsaid (SV).
 */
async function seenRow(ctx, docId) {
  if (!docId) return null;
  const { row } = await B()._made.readRow(ctx.sql, ctx.authz, docId);
  return row ? lib()._made.madeRow(ctx.sql, ctx.authz, row) : null;
}

async function undoCheck(ctx, row, item) {
  const docId = docIdOf(item);
  const d = await seenRow(ctx, docId);
  const title = (item.after && item.after.title) || 'The file';
  if (!d) return { reason: 'That file is no longer one you can open, so Undo is no longer offered.' };
  if (B()._made.docPrint(d) !== item.after_print) return { reason: `"${title}" changed since, so Undo is no longer offered.` };
  return { ok: true, current: d };
}

/** The save's Undo: the saved file to the library's trash, on its own red card, its title typed. */
async function buildTrash(b, row, item, check) {
  const P = C.preview();
  const L = lib();
  const LB = B()._made;
  const kind = TRASH;
  const division = DIVISION;
  const docId = docIdOf(item);
  const d = check && check.current;
  if (!d || !docId) return { refused: 'That file is no longer one you can open.', kind, division };
  const { s } = await LB.readRow(b.sql, b.authz, docId);
  const title = txt(d.title) || 'the file';
  const typed = C.typeable(title);
  const from = d.folder_id == null ? null : Number(d.folder_id);
  const path = s ? await LB.folderPath(b.sql, s, from) : 'Your library';
  const whoW = s ? LB.whoWords(LB.filingOf(d), s) : '';
  const card = P.baseCard(b, { kind, division, title: `Move ${title} to the trash`, record: title, summary: `${path} \u00b7 ${whoW}` });
  card.blocks.push({ heading: 'Library', rows: [
    P.row('file', 'File', title),
    P.row('where', 'Where', `Your library \u00b7 ${path}`),
    P.row('who', 'Who can read it', whoW),
  ] });
  P.section(card, 'deleted', 'Deleted', [`It goes to the library's trash, kept ${L.TRASH_KEEP_DAYS} days: nobody reads it there, and you can put it back from the Library drawer meanwhile`]);
  P.section(card, 'afterwards', 'Afterwards', ['No Undo here: put it back from the trash in the Library drawer']);
  card.confirm = { label: 'Move to trash', typed, prompt: `Type ${typed} to move it to the trash` };
  return {
    kind, verb: 'delete', division, record: title, card,
    items: [{ kind, division, recordId: String(docId), basePrint: LB.docPrint(d), before: { title, docId }, after: null,
      request: { docId, confirmText: typed } }],
  };
}

// ── Execution: to the trash ─────────────────────────────────────────────────

const TRASH_RUN = {
  async preflight(ctx, row, item) {
    const docId = docIdOf(item);
    const d = await seenRow(ctx, docId);
    if (!d) return { gone: true };
    if (B()._made.docPrint(d) !== item.base_print) return { stale: true, why: `"${(item.before && item.before.title) || 'The file'}" changed since this card was made. Nothing was moved.` };
    return { ok: true, current: d };
  },
  async run(ctx, row, item) {
    const L = lib();
    try {
      await L.deleteDoc(ctx.sql, ctx.authz, docIdOf(item));
    } catch (err) {
      if (err instanceof L.LibraryError) {
        if (err.status === 404) return { outcome: 'gone' };
        return { outcome: 'refused', answer: { status: err.status === 400 ? 400 : err.status === 409 ? 409 : 403 }, message: err.message };
      }
      console.error('[mathis-actions] library trash failed:', err.message);
      return { outcome: 'error', answer: { status: 500 } };
    }
    return { outcome: 'landed', answer: { status: 200, body: { ok: true } }, after: null, message: `Moved "${(item.before && item.before.title) || 'the file'}" to the library's trash.` };
  },
  async landed(sql, row, item) {
    const r = await trashedNow(sql, row, docIdOf(item));
    if (!r) return { landed: false };
    return { landed: true, after: null, message: `Moved "${(item.before && item.before.title) || 'the file'}" to the library's trash.` };
  },
};

/** Did the save's Undo land? The document is in the trash (or gone for good), with no sign-in. */
async function trashedNow(sql, row, docId) {
  if (!docId) return false;
  const r = await sql`SELECT deleted_at FROM mathis_library_docs WHERE id = ${docId} AND company_code = ${String(row.company_code).toUpperCase()}`;
  const one = (Array.isArray(r) ? r : (r && r.rows) || [])[0];
  return !one || one.deleted_at != null;
}

// ── The registry entries ────────────────────────────────────────────────────

const SAVE_SEES = { rows: ['file', 'where', 'who', 'made'], sections: ['left_off', 'afterwards'] };
const TRASH_SEES = { rows: ['file', 'where', 'who'], sections: ['deleted', 'afterwards'] };
const every = sees => C.cardFields({ sales: sees, level1: sees, level2: sees, level3: sees, admin: sees, platform: sees });
const policy = (authz, division) => B().libraryPolicy(authz, division);
const cardTier = (authz, division) => B().cardTier(authz, division);
const touched = (row, item, after) => {
  const id = docIdOf(item, after);
  return { kind: 'lib', divisions: [DIVISION], ids: id ? [String(id)] : [] };
};

const KINDS = {
  [KIND]: Object.assign({
    key: KIND, family: 'make', records: 'lib', verb: 'save', danger: false, tool: 'propose_save_document',
    policy, cardTier, cardFields: every(SAVE_SEES),
    inverse: () => TRASH,
    noUndoAtLevel: () => 'Undo is not available at your level. You can move it to the trash from the Library drawer.',
    confirmText: null,
    touched,
    goneMessage: () => 'The file Mathis made is no longer there to save. Nothing was saved.',
    undoCheck, buildUndo: buildTrash,
  }, SAVE_RUN),
  [TRASH]: Object.assign({
    key: TRASH, family: 'make', records: 'lib', verb: 'delete', danger: true, tool: null,
    policy, cardTier, cardFields: every(TRASH_SEES),
    inverse: () => null,
    noUndoNote: () => 'Put it back from the trash in the Library drawer.',
    noUndoAtLevel: () => 'Put it back from the trash in the Library drawer.',
    // Red and typed: the file's title (buildTrash puts it on the card and its item).
    confirmText: d => C.typeable(txt(d && d.title) || 'the file'),
    touched: (row, item) => touched(row, item, null),
    goneMessage: row => `${(row.card && row.card.record) || 'The file'} was already gone. Nothing more was changed.`,
    undoCheck: async () => ({ reason: 'No Undo for this change.' }),
    buildUndo: async () => null,
  }, TRASH_RUN),
};

const BUILDERS = { propose_save_document: (b, input) => buildSave(b, input) };

module.exports = { KIND, TRASH, DIVISION, TOOLS, KINDS, BUILDERS, NO_DRAFT, EARLIER, EARLIER_SAID, ELSEWHERE, SAVE_GONE,
  _test: { whichDraft, whoFrom, draftPrint, takeDocId, savedDoc, trashedNow } };
