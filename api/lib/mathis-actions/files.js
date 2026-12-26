'use strict';
/**
 * Mathis files what it is given (PR 1F): a file from the user's Mathis
 * library onto a purchase order (po.attach), onto one of its deliveries
 * (po.delivery.attach), or into a folder of a job's Documents tab or the
 * division's General / Non-Job area (docs.file), plus the take-back cards a
 * done file card offers: Undo to the trash (docs.trash, the file name typed)
 * and "Take off the order (stays in Documents)" (po.attach.unlink).
 *
 * The card (buildAttach, buildDocs):
 *   - the order, delivery, job and folder come only from the user's typed
 *     words or a choice they pressed (b.inTyped), never from a file's text;
 *     a PO number printed on a file is at most ONE unselected choice
 *     labelled with where it was seen (D4);
 *   - every file is read as THIS login through the library's read rule: one
 *     it may not read answers like one that does not exist and is never
 *     named; an id counts only when it was on this turn (an attachment, or a
 *     library tool's result) or a choice of the open question;
 *   - the type is the library's, which was set from the bytes; markdown is
 *     refused (D8); the filed name is cleaned and its extension follows the
 *     type; the size limit is the vault's;
 *   - who will be able to read it is the vault gate's audience; a file Mathis
 *     made from figures above sales is refused (rule A); a library file
 *     limited above sales needs its owner or a level 3 and a tick box (rule D);
 *   - the stored card holds no text and no picture of any file;
 *   - several files on one card only for a login that can take each back (an
 *     administrator, or the uploader within 24 hours, D1): central
 *     purchasing's carve-out gets one file per card.
 *
 * The confirm (run) runs the pages' own three upload steps in this process,
 * signed in as the user (./invoke.js): the ticket (api/document-upload-url),
 * the bytes (read from the library as the user, checked, PUT to the ticket's
 * presigned URL, HEADed), and the register (api/documents). Phase A stores and
 * checks every file's bytes, which no page shows; Phase B registers them back
 * to back inside a reserved time budget. Per-file state is merged into
 * mathis_action_items.result.file (store.patchItem), never replaced, so an
 * attempt cut off anywhere is resumed by "Confirm again" without filing twice.
 */

const crypto = require('crypto');
const auth = require('../auth');
const library = require('../mathis-library');
const storage = require('../storage');
const docText = require('../doc-text');
const poSync = require('../po-sync');
const poLineDocs = require('../po-line-docs');
const policy = require('./policy');
const registry = require('./registry');
const store = require('./store');
const R = require('./resolve');
const preview = require('./preview');
const { invoke } = require('./invoke');
const { afterNewCard } = require('./propose');

// ── Limits (D7) and the time budget (3.5) ──────────────────────────────────

const MAX_FILES = 10;
// library.findSources answers at most this many files of one name.
const LIBRARY_FIND_MAX = 20;
const MAX_CARD_BYTES = 40 * 1024 * 1024;
// The confirm function runs at most 60 s (vercel.json). The runner keeps its
// work inside RUN_MS of its own start.
const RUN_MS = 50 * 1000;
const PHASE_A_EXTRA_MS = 10 * 1000;
const REGISTER_MIN_MS = 2 * 1000;
const PUT_MAX_MS = 25 * 1000;
const HEAD_MS = 5 * 1000;
// attachToPO's putDirect replaces a ticket older than this (15 min presign).
const TICKET_MAX_AGE_MS = 14 * 60 * 1000;
const TRASH_DAYS = 30;

/** Phase B's reserve for `n` registers still to make: 8 s plus 2 s a file. */
const reserveB = n => 8000 + 2000 * Math.max(0, n);

// The clock the runner reads, swappable by a test (budget cases).
const CLOCK = { now: () => Date.now() };

const FINISHED = new Set(['ready', 'no_text', 'failed']);

// The types both the library and the vault take, by the bytes' content type.
const VAULT_TYPES = {
  'application/pdf': { ext: 'pdf', label: 'PDF' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { ext: 'docx', label: 'Word (.docx)' },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { ext: 'xlsx', label: 'Excel (.xlsx)' },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { ext: 'pptx', label: 'PowerPoint (.pptx)' },
  'text/csv': { ext: 'csv', label: 'CSV' },
  'text/plain': { ext: 'txt', label: 'Text (.txt)' },
  'image/jpeg': { ext: 'jpg', label: 'JPG picture' },
  'image/png': { ext: 'png', label: 'PNG picture' },
  'image/gif': { ext: 'gif', label: 'GIF picture' },
  'image/webp': { ext: 'webp', label: 'WEBP picture' },
};

const SAYS = {
  unreadable: 'One of those files is not one you can open.',
  gone: 'That file is no longer one you can open.',
  md: 'Markdown files cannot go into Documents. Save it as .txt or PDF.',
  plan: 'A plan set is kept sheet by sheet. Upload the original PDF on the Documents tab.',
  busy: 'Still being uploaded or read. Ask again once it is ready.',
  noOriginal: 'The original of this file is not kept.',
  noHash: 'This file has no recorded checksum, so it cannot be filed.',
  type: 'That type of file cannot go into Documents.',
  storage: 'Document storage is not set up on this site.',
  cardLimit: `One card files up to ${MAX_FILES} files (40 MB). Ask for the rest once this card is confirmed.`,
  onePerCard: 'Your level can file one file per card, so Mathis made a card for the first file. Confirm this one and ask for the next.',
  allOrNothing: 'All or nothing: if one file cannot be filed, the ones already filed go to the trash (restorable for 30 days).',
};

const txt = v => (v == null ? '' : String(v));
const bareType = ct => txt(ct).split(';')[0].trim().toLowerCase();
const mb = n => (Number(n || 0) / 1048576).toFixed(1);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const sha = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fold = v => txt(v).normalize('NFC').toLowerCase().replace(/[\u2018\u2019'"]/g, '').replace(/\s+/g, ' ').trim();
const uniqBy = (list, key) => { const seen = new Set(); return list.filter(x => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; }); };
// docs8 B: a target on an order (or one of its deliveries), as against a
// folder of Documents or the Safety Center; and the word a filed file is
// said to be "in" or "on" its place with.
const isPoTarget = t => Boolean(t) && (t.type === 'po' || t.type === 'po_line');
const inOn = t => (isPoTarget(t) ? 'on' : 'in');
const SAFETY_KIND = 'safety.document.post';

function sizeLimit() {
  return Math.min(library.MAX_BYTES, storage.maxUploadBytes());
}

/**
 * The name a file is filed under (6.3): the last path segment, NFC, no
 * control or bidi characters, whitespace collapsed, no leading dot, at most
 * 120 characters, the extension the one for the type the bytes are, and
 * "file.<ext>" when nothing is left.
 */
function cleanFiledName(raw, ext) {
  let s = txt(raw).split(/[\\/]/).pop();
  s = s.normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ').trim()
    .replace(/^\.+/, '').trim();
  s = s.replace(/\.[A-Za-z0-9]{1,10}$/, '').replace(/[\s.]+$/, '').trim();
  if (!s) s = 'file';
  const max = 120 - (ext.length + 1);
  if (s.length > max) s = s.slice(0, max).replace(/[\s.]+$/, '') || 'file';
  return `${s}.${ext}`;
}

/** The ids attached to this turn, or (an answer to an open question) the ones the question was asked about. */
function attachedIds(b) {
  const now = (b.ctx.attachments || []).map(a => Number(a && a.id)).filter(n => Number.isSafeInteger(n) && n > 0);
  if (now.length) return now;
  return (Array.isArray(b.ctx.carriedAttached) ? b.ctx.carriedAttached : []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
}

// "folder #12", as a folder question's button sends it.
const FOLDER_PICK = /^\s*folder\s*#\s*(\d{1,15})\s*$/i;

/** Did the user's own words carry "folder #<id>" (typed, or a folder question's button)? */
function folderIdTyped(b, id) {
  const re = new RegExp(`(^|[^a-z0-9])folder\\s*#\\s*0*${Number(id)}(?![0-9])`, 'i');
  return b.typed.some(t => re.test(txt(t)));
}

// "file #12", as a file question's button sends it.
const FILE_PICK = /^\s*file\s*#\s*(\d{1,15})\s*$/i;

/** Did the user's own words carry "file #<id>" (typed, or a file question's button)? */
function fileIdTyped(b, id) {
  const re = new RegExp(`(^|[^a-z0-9])file\\s*#\\s*0*${Number(id)}(?![0-9])`, 'i');
  return b.typed.some(t => re.test(txt(t)));
}

/**
 * The file "Which of the files you sent earlier?" was answered with: the
 * newest of the user's own words that carries "file #<id>" of one of `ids`
 * (this message, the question chain's answers newest first, then the request
 * that began it). Words that carry two of them pick neither. `at`, when
 * given, gets `newer`: the user's words newer than the pick.
 */
function pickedEarlier(b, ids, at) {
  const chain = Array.isArray(b.ctx.chain) ? b.ctx.chain.map(String) : b.typed.slice(1);
  const order = [txt(b.ctx.message)].concat(chain.slice(1).reverse(), chain.slice(0, 1));
  for (let k = 0; k < order.length; k++) {
    const found = new Set();
    const re = /(?:^|[^a-z0-9])file\s*#\s*(\d{1,15})(?![0-9])/gi;
    let m;
    while ((m = re.exec(order[k]))) if (ids.includes(Number(m[1]))) found.add(Number(m[1]));
    if (found.size === 1) {
      if (at) at.newer = order.slice(0, k);
      return [...found][0];
    }
    if (found.size > 1) return null;
  }
  return null;
}

// Words that tell no file apart: the endings of file names, and small words.
const EXT_WORDS = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'tif', 'tiff', 'bmp', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'txt', 'md']);
const SMALL_WORDS = new Set(['and', 'or', 'to', 'for', 'at', 'in', 'on', 'with', 'up', 'by', 'me', 'we', 'is', 'be', 'so', 'as', 'no', 'yes', 'ok', 'please']);
// What an answer says that names no file: a level ("level 1 and up"), a button's id ("folder #7").
const ANSWER_NOISE = /\b(?:level\s*\d+(?:\s*and\s*up)?|sales\s*and\s*up|(?:file|folder)\s*#\s*\d+)/gi;

/** The words of a file's title and file name that can tell it apart. */
function nameWords(src) {
  const names = `${txt(src.meta.title)} ${txt(src.meta.filename)}`;
  return new Set(R.tokens(names.replace(/[._-]+/g, ' ')).filter(w => !GENERIC_WORDS.has(w) && !EXT_WORDS.has(w) && !SMALL_WORDS.has(w)));
}

/**
 * Do the user's words newer than their pick name another file sent earlier
 * here ("sorry, I meant the west gate one")? Only by a word of its title or
 * file name that the picked file's own do not have. A stray word can only
 * make Mathis ask again, never take a file.
 */
function namesOther(newer, pool, id) {
  if (!Array.isArray(newer) || !newer.length) return false;
  const mine = pool.find(s => Number(s.meta.id) === Number(id));
  const own = mine ? nameWords(mine) : new Set();
  const said = new Set(newer.flatMap(t => R.tokens(txt(t).replace(ANSWER_NOISE, ' ').replace(/[._-]+/g, ' '))));
  return pool.some(s => Number(s.meta.id) !== Number(id) && [...nameWords(s)].some(w => !own.has(w) && said.has(w)));
}

function seenIds(b) {
  return new Set([
    ...attachedIds(b),
    ...(Array.isArray(b.ctx.seenLibraryIds) ? b.ctx.seenLibraryIds : []),
    ...(Array.isArray(b.ctx.carriedSeen) ? b.ctx.carriedSeen : []),
  ].map(Number).filter(n => Number.isSafeInteger(n) && n > 0));
}

/**
 * The library ids this call's files[] named by id that the model was shown
 * (this turn's search or read, or a question before): an answer's turn has no
 * search results of its own, so the question carries them.
 */
function refIds(b) {
  const seen = seenIds(b);
  const out = [];
  for (const r of (Array.isArray(b._fileRefs) ? b._fileRefs : [])) {
    if (!r || typeof r !== 'object') continue;
    const id = r.library_id != null ? Number(r.library_id)
      : (/^\s*file\s*#\s*(\d{1,15})\s*$/i.exec(txt(r.title)) || [])[1] != null ? Number(/\d+/.exec(r.title)[0]) : null;
    if (Number.isSafeInteger(id) && id > 0 && seen.has(id)) out.push(id);
  }
  return out;
}

/** What an open question carries to the answer's turn: this turn's files, the files it offered as choices, and the ones it was asked about. */
function stashOf(b, seen) {
  return { _attached: attachedIds(b), _seen: [...new Set((seen || []).concat(refIds(b)).map(Number))].slice(0, 20) };
}

// ── Typed as a place ─────────────────────────────────────────────────────────
// Owner's rule (D2): Mathis always asks which folder. A folder (or a division
// with no Documents tab) counts as named only where the user typed it as the
// place the file goes: the whole of an answer ("Photos", a pressed choice),
// "<name> folder", or after in / into / to with only fillers between ("in
// Northfield Park's Photos", "in turf General Office"). "these photos", "this
// contract" or "the quarry stone invoice" say what the file is.
const PLACE_LEAD = new Set(['in', 'into', 'to', 'under', 'inside', 'within', 'onto']);
const PLACE_FILL = ['the', 'my', 'our', 'a', 'its', 's', 'job', 'jobs', 'documents', 'docs', 'document', 'tab', 'area', 'general',
  'non', 'nonjob', 'of', 'turf', 'paving', 'kiewit', 'pinetree', 'mansio', 'management', 'division'];
const PLACE_TAIL = ['folder', 'folders'];

function placeTyped(b, phrase, opts) {
  const o = opts || {};
  const want = R.tokens(phrase).filter(w => w !== 'and');
  if (!want.length) return false;
  const fill = new Set(PLACE_FILL.concat(o.fill || []));
  const tails = new Set(o.tails || PLACE_TAIL);
  return b.typed.some(t => {
    const toks = R.tokens(t).filter(w => w !== 'and');
    // The whole answer, with fillers before it and "folder" after it.
    let s = 0;
    while (s < toks.length && fill.has(toks[s]) && toks.slice(s).join(' ') !== want.join(' ')) s++;
    let e = toks.length;
    if (e > s && tails.has(toks[e - 1]) && toks.slice(s, e).join(' ') !== want.join(' ')) e--;
    if (toks.slice(s, e).join(' ') === want.join(' ')) return true;
    for (let i = 0; i + want.length <= toks.length; i++) {
      if (!want.every((w, k) => toks[i + k] === w)) continue;
      if (tails.has(toks[i + want.length])) return true;
      let k = i - 1;
      while (k >= 0 && fill.has(toks[k])) k--;
      if (k >= 0 && PLACE_LEAD.has(toks[k])) return true;
    }
    return false;
  });
}

function withKind(r, kind, division, b, seen) {
  if (r && r.needs) Object.assign(r, { kind, division: division || null, stash: stashOf(b, seen) });
  else if (r) Object.assign(r, { kind, division: r.division || division || null });
  return r;
}

/** Choices beyond preview.needs's five (a folder list shows up to 12). */
function needsMany(field, question, choices, max) {
  return { needs: { field, question, choices: (choices || []).slice(0, max || R.MAX_CHOICES) } };
}

// ── Which files ──────────────────────────────────────────────────────────────

const GENERIC_WORDS = new Set(['the', 'a', 'an', 'my', 'that', 'this', 'one', 'file', 'files', 'i', 'sent', 'earlier', 'before',
  'attached', 'it', 'from', 'of', 'which', 'last', 'time', 'again', 'you', 'gave', 'upload', 'uploaded']);
// The most files sent earlier that are read for one card.
const EARLIER_MAX = 20;

async function earlierIds(b) {
  if (!b.ctx.threadId) return [];
  let rows = [];
  try {
    rows = await b.sql`
      SELECT attachment_ids FROM mathis_messages
      WHERE thread_id = ${b.ctx.threadId} AND role = 'user' AND attachment_ids IS NOT NULL
      ORDER BY id DESC LIMIT 50
    `;
  } catch { rows = []; }
  const out = [];
  for (const r of rows || []) {
    let ids = r.attachment_ids;
    if (typeof ids === 'string') { try { ids = JSON.parse(ids); } catch { ids = []; } }
    for (const id of (Array.isArray(ids) ? ids : [])) {
      const n = Number(id);
      if (Number.isSafeInteger(n) && n > 0 && !out.includes(n)) out.push(n);
    }
  }
  return out.slice(0, EARLIER_MAX);
}

/**
 * The same read for the chat handler (docs8 A), which has no builder: were
 * files attached earlier in this thread? The read and its limits are
 * earlierIds' own; a failed read gives no ids.
 */
function earlierIdsFor(sql, threadId) {
  return earlierIds({ sql, ctx: { threadId } });
}

// The office's clock (America/New_York), as the library counts its days.
const WHEN = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** When a library file was uploaded, to the minute: "12/17 9:05 AM". */
function uploadedText(iso) {
  const t = Date.parse(txt(iso));
  if (!Number.isFinite(t)) return '';
  const p = {};
  for (const x of WHEN.formatToParts(new Date(t))) p[x.type] = x.value;
  return `${p.month}/${p.day} ${p.hour}:${p.minute} ${p.dayPeriod || ''}`.trim();
}

function sizeText(n) {
  const b = Number(n) || 0;
  return b >= 1048576 ? `${mb(b)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
}

/** Where a library file sits, from the top: "Jobs 2026 › Receipts". */
function placeOf(src) {
  if (Array.isArray(src.folderPath) && src.folderPath.length) return src.folderPath.join(' \u203a ');
  return src.folderName || 'top of the library';
}

function choiceOf(src) {
  const m = src.meta;
  const bits = [m.title || m.filename, placeOf(src), m.ownerName ? `added by ${m.ownerName}` : '', uploadedText(m.createdAt)];
  return { label: bits.filter(Boolean).join(' \u00b7 '), value: `file #${m.id}` };
}

/**
 * Choices whose labels tie get the next thing that tells them apart, one
 * step at a time: a step is added to a group of equal labels only where it
 * differs within that group (words that read the same on both would tell
 * nothing). The last step (an id) is added to whatever still ties.
 */
function breakTies(out, steps) {
  steps.forEach((step, k) => {
    const groups = new Map();
    out.forEach((c, i) => { if (!groups.has(c.label)) groups.set(c.label, []); groups.get(c.label).push(i); });
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      const bits = g.map(i => txt(step(i)).trim());
      if (k < steps.length - 1 && new Set(bits).size < 2) continue;
      g.forEach((i, j) => { if (bits[j]) out[i].label += ` \u00b7 ${bits[j]}`; });
    }
  });
  return out;
}

/** "made by you", "made by sam.t"; '' when the owner is not on record. */
const madeBy = who => (who ? `made by ${who}` : '');

/**
 * One choice per file, each label its own: the name, the folder's full
 * path, who added it and when (to the minute); where that still ties, who
 * can read its folder and who made the folder (two folders of one place),
 * then the size, and the id where even the size does.
 */
function fileChoices(pool) {
  return breakTies(pool.map(choiceOf), [
    i => (pool[i].folderAccess ? `folder: ${pool[i].folderAccess}` : ''),
    i => (pool[i].folderOwner ? `folder ${madeBy(pool[i].folderOwner)}` : ''),
    i => sizeText(pool[i].meta.sizeBytes),
    i => `#${pool[i].meta.id}`,
  ]);
}

/**
 * One choice per folder, each label its own: its place from the top; where
 * two share a place (folder upload makes a second "Receipts" beside one
 * shared more narrowly), who can read each, then who made it, then
 * "folder #<id>", which the user may type back.
 */
function folderChoices(pool) {
  return breakTies(pool.map(x => ({ label: x.path.join(' \u203a '), value: `folder #${x.id}` })), [
    i => pool[i].access,
    i => madeBy(pool[i].owner),
    i => `folder #${pool[i].id}`,
  ]);
}

/** "Which …?" over a pool of files, saying so when more matched than the choices show. */
function whichFile(question, found, total) {
  const pool = found.slice(0, R.MAX_CHOICES);
  const more = total > pool.length
    ? ` ${total >= LIBRARY_FIND_MAX ? `At least ${LIBRARY_FIND_MAX}` : total} files match; the ${pool.length} newest are shown. For another, attach it from your library and ask again.`
    : '';
  return Object.assign(preview.needs('file', question + more, fileChoices(pool)), { seen: pool.map(s => s.meta.id) });
}

/**
 * One button per file sent earlier, newest first: its title; where titles
 * repeat, its file name, then when it was added, then its id. A button
 * sends "file #<id>" as typed.
 */
function earlierChoices(pool) {
  return breakTies(pool.map(s => ({ label: txt(s.meta.title || s.meta.filename || 'file').slice(0, 120), value: `file #${s.meta.id}` })), [
    i => txt(pool[i].meta.filename).slice(0, 120),
    i => uploadedText(pool[i].meta.createdAt),
    i => `#${pool[i].meta.id}`,
  ]);
}

/**
 * Owner's call (26 December, rule T(A)-4 as it now reads): "share it",
 * "file it", "attach it" with two or more files sent earlier in this
 * conversation that this login can still read asks which, with a button per
 * file, never guessing one. The choices are not carried as seen: the answer
 * counts only once the user's own words carry "file #<id>" (pickedEarlier,
 * fileIdTyped), as a folder question's does, and that file is read again
 * then. More files than buttons: how many, and that they can name it.
 */
function whichEarlier(pool, capped) {
  const shown = pool.slice(0, R.MAX_CHOICES);
  const more = pool.length > shown.length
    ? ` You sent ${capped ? `at least ${pool.length}` : pool.length} files earlier; the ${shown.length} newest are shown. For another, type its name.`
    : '';
  return preview.needs('file', `Which of the files you sent earlier?${more}`, earlierChoices(shown));
}

/** The files sent earlier here (`ids`) that this login can still read, newest first. */
async function earlierPool(b, ids) {
  const pool = [];
  for (const id of ids) {
    const src = await library.fileSource(b.sql, b.authz, id);
    if (src) pool.push(src);
  }
  return pool;
}

/**
 * Does "file #<id>", one of the files sent earlier here (`ids`), stand as
 * the user's pick now? { ok: true } when it is their newest pick and none of
 * their words since names another of those files; { ask } (the question
 * again) when such words do and there is more than one file to pick from;
 * else { ok: false }.
 */
async function earlierPick(b, ids, id) {
  const at = {};
  if (pickedEarlier(b, ids, at) !== id) return { ok: false };
  if (!(at.newer || []).length) return { ok: true };
  const pool = await earlierPool(b, ids);
  if (!namesOther(at.newer, pool, id)) return { ok: true };
  return pool.length > 1 ? { ask: whichEarlier(pool, ids.length >= EARLIER_MAX) } : { ok: false };
}

/**
 * The files a card is about, as { sources: [{ src, origin }], notIncluded,
 * notes } | needs | { error }. `origin` is 'message' for a file on this turn.
 * A file sent earlier in this conversation (`earlier`): by the words the
 * user named it with; or, pointed at ("it", "this", "the file") with no file
 * on this message, the one file sent earlier, or, with several, the
 * question "Which of the files you sent earlier?" (whichEarlier) and then
 * the one the user's own words picked ("file #<id>").
 */
async function resolveFiles(b, refs) {
  const sources = [];
  const notIncluded = [];
  const notes = [];
  const here = attachedIds(b);
  const seen = seenIds(b);
  const add = (src, id) => sources.push({ src, origin: here.includes(Number(id)) ? 'message' : 'library' });

  // A stale card built again, or the rest of a partial card: the files the
  // card it replaces resolved, read again as this login.
  if (Array.isArray(b.ctx.resolvedFiles) && b.ctx.resolvedFiles.length) {
    for (const f of b.ctx.resolvedFiles) {
      const src = await library.fileSource(b.sql, b.authz, f.libraryId);
      if (!src) notIncluded.push({ name: '', reason: SAYS.unreadable });
      else sources.push({ src, origin: f.origin === 'message' ? 'message' : 'library' });
    }
    return { sources, notIncluded, notes };
  }

  const list = Array.isArray(refs) ? refs : [];
  if (!list.length) return { error: 'Say which files: the ones attached to this message, or library files by name.' };
  for (const ref of list) {
    const r = ref && typeof ref === 'object' ? ref : {};
    const keys = Object.keys(r).filter(k => r[k] != null && r[k] !== '');
    if (keys.length !== 1) return { error: 'Name each file one way: its position on this message, or its library title, folder or earlier message.' };
    const k = keys[0];
    if (k === 'attached') {
      const n = Number(r.attached);
      if (!Number.isInteger(n) || n < 1 || n > here.length) {
        return { error: here.length
          ? `There is no file ${String(r.attached).slice(0, 10)} on this message: it has ${plural(here.length, 'file', 'files')}.`
          : 'No file is attached to this message. Ask the user to attach it, or to name a library file.' };
      }
      const id = here[n - 1];
      const src = await library.fileSource(b.sql, b.authz, id);
      if (!src) notIncluded.push({ name: '', reason: SAYS.unreadable });
      else add(src, id);
      continue;
    }
    if (k === 'library_id' || (k === 'title' && /^\s*file\s*#\s*\d{1,15}\s*$/i.test(txt(r.title)))) {
      const id = Number(k === 'library_id' ? r.library_id : /\d+/.exec(r.title)[0]);
      // An id the model did not see on this turn is refused like one that
      // does not exist, unless the user's own words carry it as one of the
      // files they sent earlier here ("file #<id>", the earlier question's
      // button): read again now, under the library's read rule.
      // Only the user's newest pick counts, and not once their newer words
      // name another of those files (then they are asked again).
      let picked = false;
      if (!seen.has(id) && Number.isSafeInteger(id) && fileIdTyped(b, id)) {
        const eids = await earlierIds(b);
        if (eids.includes(id)) {
          const pick = await earlierPick(b, eids, id);
          if (pick.ask) return pick.ask;
          picked = pick.ok;
        }
      }
      const src = seen.has(id) || picked ? await library.fileSource(b.sql, b.authz, id) : null;
      if (!src) notIncluded.push({ name: '', reason: picked ? SAYS.gone : SAYS.unreadable });
      else add(src, id);
      continue;
    }
    if (k === 'title') {
      if (!b.inTyped(r.title)) return { error: `"${txt(r.title).slice(0, 60)}" is not how the user named the file. Use the name they typed, or ask them.` };
      const found = await library.findSources(b.sql, b.authz, r.title);
      if (!found.length) { notIncluded.push({ name: txt(r.title).slice(0, 120), reason: 'No file of that name is in the library you can read.' }); continue; }
      if (found.length > 1) return whichFile(`Which "${txt(r.title).slice(0, 60)}"? More than one file has that name.`, found, found.length);
      add(found[0], found[0].meta.id);
      continue;
    }
    if (k === 'library_folder') {
      const named = txt(r.library_folder);
      const pick = FOLDER_PICK.exec(named);
      let f;
      if (pick) {
        // A folder a question offered, sent back as "folder #<id>": only an
        // id the user's own words carry (the button sends it as typed),
        // under the same read rule as a name.
        const id = Number(pick[1]);
        if (!folderIdTyped(b, id)) return { error: `"${named.slice(0, 60)}" is not a folder the user picked. Ask them which folder.` };
        f = await library.folderSources(b.sql, b.authz, '', { max: MAX_FILES, folderId: id });
        if (!f.folders.length) { notIncluded.push({ name: '', reason: 'That library folder is not one you can read.' }); continue; }
      } else {
        if (!b.inTyped(named)) return { error: `"${named.slice(0, 60)}" is not how the user named the folder. Use the name they typed, or ask them.` };
        f = await library.folderSources(b.sql, b.authz, named, { max: MAX_FILES });
        if (!f.folders.length) { notIncluded.push({ name: named.slice(0, 120), reason: 'No library folder of that name is one you can read.' }); continue; }
      }
      if (f.folders.length > 1) {
        // Folder upload makes repeated names routine (Jobs 2025/Receipts,
        // Jobs 2026/Receipts): ask which, each by its place in the library.
        const pool = f.folders.slice(0, R.MAX_CHOICES);
        const more = f.folders.length > pool.length ? ` ${f.folders.length} match; ${pool.length} are shown. Or type its place, as in "${pool[0].path.join(' \u203a ')}".` : '';
        return preview.needs('folder', `Which "${named.slice(0, 60)}" folder in your library? More than one you can read has that name.${more}`,
          folderChoices(pool));
      }
      if (!f.sources.length) { notIncluded.push({ name: f.folders[0].name, reason: 'That library folder has no finished files.' }); continue; }
      if (f.sources.length > MAX_FILES) notes.push(SAYS.cardLimit);
      for (const src of f.sources.slice(0, MAX_FILES)) add(src, src.meta.id);
      continue;
    }
    if (k === 'earlier') {
      const said = txt(r.earlier);
      const pick = FILE_PICK.exec(said);
      if (!pick && !b.inTyped(said)) return { error: `"${said.slice(0, 60)}" is not how the user named the file. Use their words, or ask them.` };
      const ids = await earlierIds(b);
      // One file sent earlier, read again now as this login: one it can no
      // longer read (deleted, or no longer shared with it) is never named.
      const takeEarlier = async id => {
        const src = await library.fileSource(b.sql, b.authz, id);
        if (!src) notIncluded.push({ name: '', reason: SAYS.gone });
        else add(src, id);
      };
      if (pick) {
        // "file #<id>", as the earlier question's button sends it: only an id
        // the user's own words carry, of a file they sent earlier here, and
        // only their newest pick (a model sending one they moved away from
        // is refused; words of theirs since that name another file ask again).
        const id = Number(pick[1]);
        if (!fileIdTyped(b, id)) return { error: `"${said.slice(0, 60)}" is not a file the user picked. Ask them which file.` };
        if (!ids.includes(id)) { notIncluded.push({ name: '', reason: 'No file sent earlier in this conversation matches that.' }); continue; }
        const now = await earlierPick(b, ids, id);
        if (now.ask) return now.ask;
        if (!now.ok) return { error: `"${said.slice(0, 60)}" is not the file the user picked last. Ask them which file.` };
        await takeEarlier(id);
        continue;
      }
      const want = R.tokens(said).filter(w => !GENERIC_WORDS.has(w));
      // Pointer words ("it", "this", "the file"), with no file on this
      // message: the answer to "Which of the files you sent earlier?" when
      // the user's words carry one ("file #<id>"), unless their words since
      // name another of those files (then they are asked again). Files on
      // this message are read as before.
      const onMessage = attachedIds(b).length > 0;
      const pool = await earlierPool(b, ids);
      if (!want.length && !onMessage) {
        const at = {};
        const picked = pickedEarlier(b, ids, at);
        if (picked && !namesOther(at.newer, pool, picked)) { await takeEarlier(picked); continue; }
      }
      if (!want.length && !onMessage && pool.length > 1) return whichEarlier(pool, ids.length >= EARLIER_MAX);
      const hits = want.length
        ? pool.filter(s => {
          const names = `${s.meta.title} ${s.meta.filename}`;
          const have = new Set(R.tokens(`${names} ${names.replace(/[._-]+/g, ' ')}`));
          return want.every(w => have.has(w));
        })
        : (pool.length === 1 ? pool : []);
      if (!hits.length) { notIncluded.push({ name: txt(r.earlier).slice(0, 120), reason: 'No file sent earlier in this conversation matches that.' }); continue; }
      if (hits.length > 1) return whichFile('Which of the files you sent earlier?', hits, hits.length);
      add(hits[0], hits[0].meta.id);
      continue;
    }
    return { error: 'Name each file one way: its position on this message, or its library title, folder or earlier message.' };
  }
  return { sources: uniqBy(sources, x => x.src.meta.id), notIncluded, notes };
}

// ── What can be filed (2.2) ─────────────────────────────────────────────────

/** Why this file cannot go into the vault, or null. */
function fileProblem(src) {
  const m = src.meta;
  if (src.plan) return SAYS.plan;
  if (m.status === 'uploading' || m.status === 'processing') return SAYS.busy;
  if (!FINISHED.has(m.status) || !src.hasOriginal) return SAYS.noOriginal;
  if (!m.sha256) return SAYS.noHash;
  const ct = bareType(m.contentType);
  if (ct === 'text/markdown') return SAYS.md;
  if (!VAULT_TYPES[ct]) return SAYS.type;
  const limit = sizeLimit();
  if (Number(m.sizeBytes) > limit) return `That file is ${mb(m.sizeBytes)} MB. The limit is ${Math.round(limit / 1048576)} MB.`;
  return null;
}

// ── Who will be able to read it (2.3) ────────────────────────────────────────

const LEVEL_WORDS = { sales: 'sales and up', basic: 'level 1 and up', full: 'level 3 and up' };

function levelWords(level) {
  return LEVEL_WORDS[level] || 'a narrower group';
}

/** Does a filing (a document's or one of its folders') already reach sales in `division`? */
function reachesSales(f, division) {
  if (!f) return false;
  if (f.visibility === 'company') return f.minLevel === 'sales';
  if (f.visibility === 'division') return f.division === division && f.minLevel === 'sales';
  return false;
}

/** The library audience in words, for the tick box and the refusal. */
function libraryAudience(src) {
  const narrow = [{ visibility: src.visibility, division: src.division, minLevel: src.minLevel }].concat(src.chain || []);
  const priv = narrow.find(f => f.visibility === 'private');
  if (priv) return 'its folder\'s owner';
  const div = narrow.find(f => f.visibility === 'division');
  const top = narrow.reduce((m, f) => ({ sales: 1, basic: 2, full: 3 }[f.minLevel] > ({ sales: 1, basic: 2, full: 3 }[m] || 0) ? f.minLevel : m), 'sales');
  return `${levelWords(top)} ${div ? `in ${policy.divisionLabel(div.division)}` : 'across the company'}`;
}

/**
 * The audience rules, at the proposal and again at the confirm:
 *   { refused } | { ok, sourceKind, sourceLine, needsAck, ackText }.
 */
function audienceOf(authz, src, division, origin) {
  const label = policy.divisionLabel(division);
  // Rule A: a file Mathis made from figures above what sales may see.
  if (src.madeFromTier && src.madeFromTier !== 'sales') {
    return { refused: `This file was made from figures that level 1, level 2 or sales logins in ${label} are not shown. Documents and purchase-order files are open to all of them, so Mathis cannot file it there. You can share it from your library at the right level instead.` };
  }
  const own = Number(src.ownerId) === Number(authz.userId);
  const sourceKind = origin === 'message' ? 'this message' : own ? 'your library' : `library: ${src.division ? policy.divisionLabel(src.division) : 'company'}`;
  // Rule B: the asker's own private document (every chat upload is one).
  if (src.visibility === 'private' && own) {
    return { ok: true, sourceKind, sourceLine: 'Your library copy stays private.', needsAck: false };
  }
  // Rule C: its library audience already reaches sales in this division,
  // the document's own filing and every folder above it.
  const by = src.meta.ownerName ? `, added by ${src.meta.ownerName}` : '';
  if (reachesSales(src, division) && (src.chain || []).every(f => reachesSales(f, division))) {
    return { ok: true, sourceKind, sourceLine: `From the library: ${src.visibility === 'company' ? 'company-wide' : label}${by}.`, needsAck: false };
  }
  // Rule D: narrower than the destination.
  const limited = libraryAudience(src);
  const level3 = Boolean(authz.isPlatformAdmin)
    || (auth.hasDivisionAccess(authz, division) && ['level3', 'admin'].includes(auth.levelFor(authz, division)));
  if (!own && !level3) {
    return { refused: `This library file is limited to ${limited}. Its owner${src.meta.ownerName ? ` (${src.meta.ownerName})` : ''} or a level 3 in ${label} can file it.` };
  }
  return {
    ok: true, sourceKind, sourceLine: `From the library: limited to ${limited}${by}.`, needsAck: true,
    ackText: `Everyone in ${label}, sales included, will be able to read this file. In the library it is limited to ${limited}.`,
  };
}

/**
 * docs8 D (D-10): a file Mathis made, into Documents or on an order. Its
 * keys must be of that one division only, and every reader of the place
 * must meet them (./mathis-made-audience.js): everyone who opens that
 * division's Documents (sales in Turf and Paving, level 1 elsewhere); for
 * an order, central purchasing too, which reads an order's files without
 * holding the division. A made file with no keys recorded never goes.
 * place: 'documents' or 'po'. → null (go on) or the refusal.
 */
async function madeAudience(sql, authz, src, place, division) {
  if (!src || !src.madeFromTier) return null;
  const A = require('../mathis-made-audience');
  const label = policy.divisionLabel(division);
  const po = place !== 'documents';
  const say = `This file was made from records that some people who can open ${po ? `${label} purchase orders` : `${label} Documents`} are not shown, `
    + 'so Mathis cannot file it there. Save it to your library at the right level instead.'
    + (po && division !== auth.PO_GENERAL_DIVISION ? ` Central purchasing reads an order's files without holding ${label}.` : '');
  const keys = Array.isArray(src.madeKeys) ? src.madeKeys : null;
  if (!keys || !keys.length) return say;
  if (keys.some(k => { const d = A._test.keyDivision(String(k && k.key)); return d != null && d !== division; })) return say;
  const v = await A.meetsTarget(sql, keys, { companyCode: authz.companyCode, place: po ? 'po' : 'documents', division }, { asker: authz });
  return v.ok ? null : say;
}

/**
 * The audience rules with the made-file step (docs8 D) after rule A and
 * before the rest: rule A's own sentence first; then, for a made file,
 * madeAudience; then audienceOf's answer. A chat upload and every library
 * file Mathis did not make: audienceOf's answer alone.
 */
async function audienceFor(sql, authz, src, division, origin, place) {
  const aud = audienceOf(authz, src, division, origin);
  if (!src.madeFromTier || (aud.refused && src.madeFromTier !== 'sales')) return aud;
  const made = await madeAudience(sql, authz, src, place, division);
  return made ? { refused: made } : aud;
}

/** The source's fingerprint: what the confirm checks has not changed. */
function sourcePrint(src) {
  return sha({ id: src.meta.id, sha256: src.meta.sha256, size: Number(src.meta.sizeBytes), finished: FINISHED.has(src.meta.status),
    madeFromTier: src.madeFromTier || null });
}

// ── The files of a card, checked ────────────────────────────────────────────

/**
 * Check every resolved file for this destination: { files: [entry], notIncluded, notes, needsAck, ackText } | { refused }.
 * via: 'own' or 'purchasing' (one file per card).
 */
async function checkFiles(b, resolved, { division, via, name, place = 'po' }) {
  const files = [];
  const notIncluded = resolved.notIncluded.slice();
  const notes = resolved.notes.slice();
  let needsAck = false;
  const acks = [];
  for (const { src, origin } of resolved.sources) {
    const nm = src.meta.filename || src.meta.title || 'file';
    const why = fileProblem(src);
    if (why) { notIncluded.push({ name: nm, reason: why }); continue; }
    const aud = await audienceFor(b.sql, b.authz, src, division, origin, place);
    if (aud.refused) { notIncluded.push({ name: nm, reason: aud.refused }); continue; }
    if (aud.needsAck) { needsAck = true; acks.push(aud.ackText); }
    const ct = bareType(src.meta.contentType);
    files.push({ src, origin, aud, ct, type: VAULT_TYPES[ct] });
  }
  if (!files.length) {
    const first = notIncluded[0];
    return { refused: first ? first.reason : 'There is no file to file.', notIncluded };
  }
  // The card limits (D7).
  let total = 0;
  const kept = [];
  for (const f of files) {
    if (kept.length >= MAX_FILES || total + Number(f.src.meta.sizeBytes) > MAX_CARD_BYTES) {
      notIncluded.push({ name: f.src.meta.filename, reason: SAYS.cardLimit });
      continue;
    }
    total += Number(f.src.meta.sizeBytes);
    kept.push(f);
  }
  // Several files only where every one can be taken back (section 4).
  if (kept.length > 1 && via !== 'own') {
    for (const f of kept.slice(1)) notIncluded.push({ name: f.src.meta.filename, reason: 'Filed one per card at your level: ask for it next.' });
    kept.length = 1;
    notes.push(SAYS.onePerCard);
  }
  // A typed name names one file only.
  const typedName = name && kept.length === 1 && b.inTyped(name) ? txt(name) : '';
  if (name && !typedName) notes.push('The name was left as the file\'s own: a new name is used only when you type it, for one file.');
  for (const f of kept) {
    const filedName = cleanFiledName(typedName || f.src.meta.filename || f.src.meta.title, f.type.ext);
    f.filedName = filedName;
    f.renamedFrom = filedName !== f.src.meta.filename ? txt(f.src.meta.filename) : '';
    // The extension follows the bytes: a PNG saved as .jpg is filed as .png.
    const srcExt = ((/\.([A-Za-z0-9]{1,10})$/.exec(txt(f.src.meta.filename)) || [])[1] || '').toLowerCase();
    if (!typedName && srcExt && srcExt !== f.type.ext && !(srcExt === 'jpeg' && f.type.ext === 'jpg')) {
      notes.push(`Filed as ${filedName}: the file is a ${f.type.label}.`);
    }
  }
  const usage = await store.fileUsage(b.sql, { companyCode: b.co, userId: b.authz.userId });
  const lim = store.fileLimit(usage, kept.length, total);
  if (lim) return { refused: lim };
  return { files: kept, notIncluded, notes, needsAck, ackText: acks[0] || '', total };
}

/** One file row of a card (3.7): no text and no picture of the file. */
function fileRow(f, seq) {
  return {
    seq, libraryId: Number(f.src.meta.id), filedName: f.filedName, ...(f.renamedFrom ? { renamedFrom: f.renamedFrom } : {}),
    typeLabel: f.type.label, sizeBytes: Number(f.src.meta.sizeBytes), sizeText: `${mb(f.src.meta.sizeBytes)} MB`,
    pages: f.src.meta.pages == null ? null : Number(f.src.meta.pages),
    sourceKind: f.aud.sourceKind, sourceLine: f.aud.sourceLine,
    ownerName: f.src.meta.ownerName || null,
    nearCopy: Boolean(f.nearCopy), filed: false,
  };
}

/** The server-only list a confirm, a resume and a stale rebuild use (ctx.resolvedFiles). */
function resolvedOf(f) {
  return { libraryId: Number(f.src.meta.id), sha256: f.src.meta.sha256, sizeBytes: Number(f.src.meta.sizeBytes),
    filedName: f.filedName, contentType: f.ct, origin: f.origin };
}

function nText(n) { return plural(n, 'file', 'files'); }

/** What can be taken back afterwards, for this login (section 4). */
function afterwards(authz, kind, division, via, record) {
  const label = policy.divisionLabel(division);
  const out = [];
  if (via !== 'own') {
    out.push(`Purchasing cannot remove files. A ${label} level 3 can take it off the order.`);
    return { lines: out, takeBack: false };
  }
  out.push('Undo (moves it to the trash, restorable for 30 days) is offered for 24 hours; you type the file name to confirm it.');
  if (kind !== 'docs.file') out.push(`"Take off the order" is offered for 24 hours: it comes off ${record || 'the order'} and stays in Documents.`);
  return { lines: out, takeBack: policy.canTrashOwn(authz, division) };
}

/** The card: baseCard plus the file rows, where, who will read it, what can be taken back. */
function fileCard(b, o) {
  const card = preview.baseCard(b, { kind: o.kind, division: o.division, title: o.title, record: o.record, summary: o.summary });
  // After a question, the request is what the user asked, not the answer
  // they pressed ("Photos"): the first message of the chain.
  const chain = Array.isArray(b.ctx.chain) ? b.ctx.chain.filter(Boolean) : [];
  if (chain.length) card.request = txt(chain[0]).replace(/\s+/g, ' ').trim().slice(0, 140);
  card.blocks = o.blocks || [];
  card.files = o.files.map((f, i) => fileRow(f, i + 1));
  card.notIncluded = (o.notIncluded || []).map(x => ({ name: txt(x.name), reason: txt(x.reason) }));
  card.where = o.where;
  card.audience = o.audience;
  card.ack = o.needsAck ? { key: 'audience', label: o.ackText } : null;
  card.allOrNothing = o.files.length > 1;
  // For the take-back offers drawn when the card is read again (never sent: "_" keys are dropped).
  card._target = { type: o.target.type, poNumber: o.target.poNumber || null, via: o.target.via || 'own', folderName: o.target.folderName || null };
  preview.section(card, 'where', 'Where', [o.where]);
  preview.section(card, 'audience', 'Who will be able to read it', [o.audience]);
  const after = o.after.lines.slice();
  if (card.allOrNothing) after.push(SAYS.allOrNothing);
  preview.section(card, 'afterwards', 'Afterwards', after);
  preview.section(card, 'not_included', 'Not included', card.notIncluded.map(x => (x.name ? `${x.name}: ${x.reason}` : x.reason)));
  card.notes = (o.notes || []).slice();
  card.warnings = (o.warnings || []).slice();
  return card;
}

/** The items: one per file, each with its server-only request. */
function fileItems(o) {
  return o.files.map(f => ({
    kind: o.kind, division: o.division,
    recordId: `${o.targetKey}#${f.src.meta.id}`,
    basePrint: sha({ source: sourcePrint(f.src), target: o.targetPrint }),
    before: null, after: null,
    request: {
      file: resolvedOf(f),
      target: o.target,
      targetPrint: o.targetPrint,
      sourcePrint: sourcePrint(f.src),
      typeLabel: f.type.label,
      partCount: Number(f.src.meta.partCount),
      note: o.note || '',
      needsAck: Boolean(f.aud.needsAck),
      takeBack: Boolean(o.after.takeBack),
      files: o.files.map(resolvedOf),
    },
  }));
}

// ── Purchase orders and deliveries (3.1, 3.2) ───────────────────────────────

/** A delivery as an attach card shows it: date, ticket or invoice, quantity. Never a cost or an amount. */
function lineText(order, l) {
  const bits = [R.shortDate(l && l.date) || 'undated'];
  const qty = R.num(l && l.qty);
  const unit = txt((l && l.unit) || (order && order.unit)).trim();
  if (qty != null) bits.push(`${R.qtyText(qty)}${unit ? ` ${unit}` : ''}`);
  if (l && l.invoice_num) bits.push(`ticket ${l.invoice_num}`);
  return bits.join(' \u00b7 ');
}

/** A PO number seen in an attached file's text, for one unselected choice (D4). */
async function poNamedInFiles(b) {
  for (const d of b.docs) {
    const nums = [];
    const re = /\bP\.?\s?O\.?[\s#:-]*(\d{1,6})\b/gi;
    let m;
    while ((m = re.exec(d.text)) && nums.length < 5) nums.push(Number(m[1]));
    for (const n of nums) {
      for (const div of policy.attachDivisions(b.authz)) {
        const l = await b.list(div);
        if (l.error) continue;
        const o = l.list.find(x => x && R.poNumberNum(x.po_number) === n);
        if (o) return { label: `${R.orderLabel(o)} \u00b7 ${policy.divisionLabel(div)} \u00b7 named in ${txt(d.title).slice(0, 60)}`, value: o.po_number };
      }
    }
  }
  return null;
}

async function nearCopies(b, division, poId, files) {
  const r = await invoke('documents', { method: 'GET', query: { division, poId }, authorization: b.ctx.authorization });
  const docs = r.status === 200 && r.body && Array.isArray(r.body.documents) ? r.body.documents : [];
  const warnings = [];
  for (const f of files) {
    const hit = docs.find(d => fold(d.filename) === fold(f.filedName) && Number(d.size_bytes) === Number(f.src.meta.sizeBytes));
    if (hit) { f.nearCopy = true; warnings.push(`A file named ${f.filedName} of the same size is already attached there.`); }
  }
  return warnings;
}

/**
 * Is order number `n` typed as an order: "PO-0120", "P.O. 120", "#120", "order
 * 120", or an answer that is the number alone? A number typed for something
 * else ("120 tons", "$120") never picks an order: a receipt carries its PO
 * number, and the model reads it there (D4).
 */
function poRefTyped(b, n) {
  const num = `0*${Number(n)}(?![\\d.,]\\d|\\d)`;
  const pats = [
    new RegExp(`\\bp\\.?\\s?o\\.?\\s*(?:#|no\\.?|number|:|-)?\\s*${num}`, 'i'),
    new RegExp(`(?:^|[^\\w&])#\\s*${num}`, 'i'),
    new RegExp(`\\border\\s*(?:#|no\\.?|number)?\\s*${num}`, 'i'),
    new RegExp(`^\\s*(?:the\\s+)?${num}\\s*[.!?]?\\s*$`, 'i'),
    // Written the page's way, with its leading zeros: "0120".
    new RegExp(`(?<![\\w.,$])0+${Number(n)}(?![\\d.,]\\d|\\d)`, 'i'),
  ];
  return b.typed.some(t => pats.some(re => re.test(String(t))));
}

async function buildAttach(b, input) {
  const inp = input || {};
  b._fileRefs = inp.files;
  let kind = txt(inp.delivery).trim() ? 'po.delivery.attach' : 'po.attach';
  if (!library.hasLibrary(b.authz)) return { refused: policy.FIELD_NO_LIBRARY, kind };
  if (!policy.attachDivisions(b.authz).length) {
    const d = inp.division || policy.readableDivisions(b.authz)[0] || 'turf';
    return { refused: policy.fileAllowed(b.authz, kind, d).reason || 'Your level cannot attach files.', kind, division: d };
  }
  if (!storage.isConfigured()) return { refused: SAYS.storage, kind };

  // The order: the user's words, or a choice they press. A PO number counts
  // only typed as an order's; otherwise the question, with the number a file
  // names as one unpressed choice (D4).
  const poNum = R.poNumberOf(txt(inp.po));
  if (!txt(inp.po).trim() || (poNum != null && !poRefTyped(b, poNum))) {
    const hint = await poNamedInFiles(b);
    return withKind(preview.needs('po', 'Which purchase order should it go on? Say its PO number.', hint ? [hint] : []), kind, null, b);
  }
  const loc = await preview.locateOrder(b, { po: inp.po, division: inp.division }, kind);
  if (loc.error || loc.refused || loc.needs) return withKind(loc, kind, loc.division, b);
  const { division, order } = loc;
  const pol = policy.fileAllowed(b.authz, kind, division, { inList: true });
  if (!pol.ok) return { refused: pol.reason, kind, division };
  const via = pol.via;
  const label = policy.divisionLabel(division);
  const number = order.po_number || 'the order';

  // The delivery, only as typed (never from a file's text).
  let line = null;
  if (kind === 'po.delivery.attach') {
    const ref = txt(inp.delivery).trim();
    const typedDates = b.typed.flatMap(t => R.datesIn(t, b.today));
    const refDates = R.datesIn(ref, b.today);
    const whole = b.inTyped(ref);
    const anchored = whole || (refDates.length && refDates.every(x => typedDates.some(y => y.m === x.m && y.d === x.d)));
    if (!anchored) return { error: 'Name the delivery as the user typed it (its ticket or invoice number, or its date).', kind, division };
    // Anchored by its day alone: only the day picks. A ticket number or a
    // quantity the user did not type (one printed on the receipt) never
    // chooses between that day's deliveries (D4).
    const matchRef = whole ? ref : refDates.map(x => `${x.m}/${x.d}${x.y ? `/${x.y}` : ''}`).join(' ');
    const lines = (order.lines || []).filter(l => l && l.id != null);
    const bare = R.norm(matchRef.replace(/^\s*the\s+/i, '').replace(/\s+delivery\s*$/i, ''));
    const byLabel = lines.filter(l => R.norm(lineText(order, l)) === bare);
    const m = byLabel.length === 1 ? { line: byLabel[0] } : R.matchDelivery(lines, matchRef, b.today);
    if (m.line) line = m.line;
    else {
      const pool = (m.choices && m.choices.length ? m.choices : lines).slice(0, R.MAX_CHOICES);
      const choices = pool.map(l => ({ label: lineText(order, l), value: `the ${lineText(order, l)} delivery` }));
      // A ticket number printed on an attached file: that choice labelled
      // where it was seen (one more choice when it is not among them), never
      // pressed for the user (D4).
      for (const d of b.docs) {
        const said = ` ${R.tokens(d.text).join(' ')} `;
        const hit = lines.find(l => l.invoice_num && said.includes(` ${R.norm(l.invoice_num)} `));
        if (!hit) continue;
        const label = `${lineText(order, hit)} \u00b7 named in ${txt(d.title).slice(0, 60)}`;
        const at = pool.indexOf(hit);
        if (at >= 0) choices[at] = Object.assign({}, choices[at], { label });
        else choices.push({ label, value: `the ${lineText(order, hit)} delivery` });
        break;
      }
      return withKind(needsMany('delivery', `Which delivery on ${number}?`, choices, R.MAX_CHOICES + 1), kind, division, b);
    }
    if (!poLineDocs.poLineTarget(order.id, line.id)) return { refused: 'That delivery cannot carry files.', kind, division };
  }

  const resolved = await resolveFiles(b, inp.files);
  if (resolved.error || resolved.needs) return withKind(resolved, kind, division, b, resolved.seen);
  const checked = await checkFiles(b, resolved, { division, via, name: inp.name });
  if (checked.refused) return { refused: checked.refused, kind, division };
  const note = txt(inp.note).trim() && b.inTyped(inp.note) ? txt(inp.note).trim().slice(0, 500) : '';
  if (txt(inp.note).trim() && !note) checked.notes.push('The note was left off: a note is added only when you type it.');

  const projectId = order.project_id ? String(order.project_id) : null;
  const jobName = projectId ? await b.jobName(division, projectId) : '';
  let where = projectId
    ? `${number}'s own folder in Documents \u203a ${jobName} \u203a Purchase Orders, created if needed`
    : `${number}'s own folder in Documents \u203a General / Non-Job \u203a Unassigned POs, created if needed`;
  if (line && projectId) {
    const code = poLineDocs.lineCostCode(order, line);
    if (code) where += `, and the cost-code folder of the delivery's code (${await b.codesText(division, projectId, code.cost_code || code, code.sub_code || '') || txt(code.cost_code || code)})`;
  }
  const audience = `Everyone with access to ${label} (every level, sales included), central purchasing through ${number}, and Mathis when any of them asks.`;
  const after = afterwards(b.authz, kind, division, via, number);
  const warnings = await nearCopies(b, division, String(order.id), checked.files);
  const rows = [
    preview.row('po_number', 'Order', number),
    ...(order.title ? [preview.row('title', 'Description', order.title)] : []),
    preview.row('job', 'Job', jobName || 'No job (General / Non-Job)'),
    preview.row('status', 'Status', order.status || 'pending'),
    ...(line ? [preview.row('delivery', 'Delivery', lineText(order, line))] : []),
  ];
  const n = checked.files.length;
  const title = line
    ? `Attach ${nText(n)} to the ${R.shortDate(line.date) || 'undated'} delivery on ${number} (${label})`
    : `Attach ${nText(n)} to ${number} (${label})`;
  const target = {
    type: line ? 'po_line' : 'po', division, poId: String(order.id), poNumber: order.po_number || '', projectId,
    lineId: line ? String(line.id) : null, via,
  };
  const targetPrint = sha({ poId: target.poId, division, projectId, poNumber: target.poNumber,
    line: line ? { id: String(line.id), project: (poSync.lineJob(order, line) || {}).project_id || null } : null });
  const o = { kind, division, title, record: number, files: checked.files, notIncluded: checked.notIncluded, notes: checked.notes,
    warnings, where, audience, after, needsAck: checked.needsAck, ackText: checked.ackText, note,
    blocks: [{ heading: number, rows }], target, targetPrint, targetKey: line ? `po_line:${order.id}:${line.id}` : `po:${order.id}` };
  return { kind, verb: registry.VERB[kind], division, record: number, card: fileCard(b, o), items: fileItems(o) };
}

// ── Documents (3.3) ──────────────────────────────────────────────────────────

const GENERAL_WORDS = ['general', 'non job', 'nonjob', 'general non job', 'shop', 'office'];
const OTHER_DIVISION_WORDS = { quarry: ['quarry'], trucking: ['trucking'], purchase_orders: ['purchasing'], safety: ['safety center'] };
const DIVISION_PLACE_TAIL = ['documents', 'docs', 'document', 'general', 'folder', 'folders', 'office', 'tab', 'area'];
// An answer to the job question that picks the General area (its button, or typed alone).
const GENERAL_ANSWERS = ['general', 'general non job', 'non job', 'nonjob', 'general area', 'the general area', 'general non job area'];

function generalTyped(b) {
  const t = b.typed.map(x => ` ${R.norm(x)} `).join(' ');
  return /\s(general|non job|nonjob)\s/.test(t);
}

/** The folder tree of a job (or the General area) as this login reads it: GET /api/documents?division[&projectId]. */
async function folderTree(b, division, projectId) {
  const r = await invoke('documents', { method: 'GET', query: Object.assign({ division }, projectId ? { projectId } : {}),
    authorization: b.ctx.authorization });
  if (r.status !== 200 || !r.body) return { error: (r.body && r.body.error) || 'The Documents folders could not be read.' };
  return { folders: Array.isArray(r.body.folders) ? r.body.folders : [], documents: Array.isArray(r.body.documents) ? r.body.documents : [] };
}

function folderPath(tree, f, place) {
  const names = [];
  const byId = new Map(tree.map(x => [String(x.id), x]));
  let cur = f;
  const seen = new Set();
  while (cur && !seen.has(String(cur.id))) {
    seen.add(String(cur.id));
    names.unshift(cur.name);
    cur = cur.parent_id ? byId.get(String(cur.parent_id)) : null;
  }
  return `Documents \u203a ${place} \u203a ${names.join(' \u203a ')}`;
}

async function buildDocs(b, input) {
  const inp = input || {};
  b._fileRefs = inp.files;
  const kind = 'docs.file';
  if (!library.hasLibrary(b.authz)) return { refused: policy.FIELD_NO_LIBRARY, kind };
  const folderText = txt(inp.folder).trim();
  // "PO-0120's folder" is an attach to that order.
  if (folderText && R.poNumberOf(folderText.replace(/['\u2019]s\b.*$/i, '').replace(/\bfolder\b/i, '').trim()) != null
      && /\bp\.?\s?o\b/i.test(folderText)) {
    const po = folderText.replace(/['\u2019]s\b.*$/i, '').replace(/\bfolder\b/i, '').trim();
    return buildAttach(b, { division: inp.division, po, files: inp.files, name: inp.name, note: inp.note });
  }
  // docs8 B: a console that claims 'places' files into the library too. The
  // user's words pick the library or a job's Documents; both, or a folder
  // name both have, is asked, never picked.
  if (b.ctx.places) {
    const route = await placeRoute(b, { job: inp.job, folder: folderText });
    if (route && route.needs) return withKind(route, kind, null, b);
    if (route === 'library') {
      // The Documents tool has no "who may read it": the sharing words typed
      // ("shared with Paving level 3") are carried over, never dropped.
      const L = require('./kinds/library');
      return L.BUILDERS.propose_library_filing(b, { file: (Array.isArray(inp.files) ? inp.files : [])[0],
        folder: folderText || undefined, many: Array.isArray(inp.files) && inp.files.length > 1, who: L.whoTyped(b.ctx.message) || undefined });
    }
  }
  // A division with no Documents tab, named by the user as where the file
  // goes ("in quarry General Office", "the Safety Center documents"), not as
  // what the file is ("this trucking ticket", "the quarry stone invoice").
  for (const [d, words] of Object.entries(OTHER_DIVISION_WORDS)) {
    if (words.some(w => placeTyped(b, w, { tails: DIVISION_PLACE_TAIL })) && !policy.DOCS_DIVISIONS.some(x => preview.divisionTyped(b, x))) {
      if (b.ctx.places) {
        // docs8 B: the Safety Center is a place for its supervisors; Quarry
        // and purchasing keep the paperclip answer; Trucking has no place
        // for files. The library is offered after, where this login may share.
        if (d === 'safety') {
          if (policy.fileAllowed(b.authz, SAFETY_KIND, 'safety').ok) return buildSafety(b, { file: (Array.isArray(inp.files) ? inp.files : [])[0] });
          return { refused: endSentence(policy.fileAllowed(b.authz, SAFETY_KIND, 'safety').reason), kind: SAFETY_KIND, division: 'safety' };
        }
        const said = d === 'trucking' ? 'Trucking has no place for files on its pages.' : policy.fileAllowed(b.authz, kind, d).reason;
        return { refused: `${said}${libraryOffer(b.authz, d, d !== 'trucking')}`, kind, division: d };
      }
      return { refused: policy.fileAllowed(b.authz, kind, d).reason, kind, division: d };
    }
  }
  if (inp.division && !policy.DOCS_DIVISIONS.includes(inp.division)) {
    return { refused: policy.fileAllowed(b.authz, kind, inp.division).reason, kind, division: inp.division };
  }
  const divs = policy.docsDivisions(b.authz);
  if (!divs.length) {
    const held = (inp.division && policy.DOCS_DIVISIONS.includes(inp.division) ? inp.division : null)
      || policy.DOCS_DIVISIONS.find(d => auth.hasDivisionAccess(b.authz, d) || auth.canAccessPODivision(b.authz, d)) || 'turf';
    return { refused: policy.fileAllowed(b.authz, kind, held).reason, kind, division: held };
  }
  if (!storage.isConfigured()) return { refused: SAYS.storage, kind };

  let division = null;
  if (inp.division && preview.divisionTyped(b, inp.division)) division = inp.division;
  else if (divs.length === 1 && (!inp.division || inp.division === divs[0])) division = divs[0];
  else if (inp.job) {
    const found = [];
    // The divisions whose live job list has the job the user typed (one
    // name, or the only ones its words fit); the job itself is asked next.
    for (const d of divs) {
      const m = R.matchJob(await b.projects(d), inp.job);
      if (b.inTyped(inp.job) && (m.job || (!m.none && m.choices && m.choices.length))) found.push(d);
    }
    if (found.length === 1) division = found[0];
  }
  if (!division) return withKind(preview.needs('division', 'Which division\'s Documents?', preview.divisionChoices(divs)), kind, null, b);
  const pol = policy.fileAllowed(b.authz, kind, division);
  if (!pol.ok) return { refused: pol.reason, kind, division };
  const label = policy.divisionLabel(division);

  // The job, from the page's live job list only; or the General area. Only
  // the user's words pick either: the model's `general` flag, or a General
  // word it put in `job` that the user never typed, picks nothing. A job the
  // user typed wins, unless this message answers the job question with the
  // General area.
  const projects = await b.projects(division);
  let jobText = txt(inp.job).trim();
  const jobIsGeneral = Boolean(jobText) && (GENERAL_WORDS.includes(R.norm(jobText).replace(/\//g, ' ').replace(/\s+/g, ' '))
    || /^general\s*\/?\s*non[\s-]*job$/i.test(jobText));
  const answeredGeneral = GENERAL_ANSWERS.includes(R.norm(b.ctx.message));
  let general = answeredGeneral || (jobIsGeneral && b.inTyped(jobText));
  if (jobIsGeneral) jobText = '';
  if (!general && !jobText && generalTyped(b)) general = true;
  let job = null;
  if (!general && jobText) {
    if (!b.inTyped(jobText)) return { error: `"${jobText.slice(0, 60)}" is not how the user named the job. Use their words, or ask them.`, kind, division };
    const m = R.matchJob(projects, jobText);
    if (m.job) job = m.job;
    else if (m.choices && m.choices.length) {
      return withKind(needsMany('job', 'Which job\'s Documents, or the General / Non-Job area?',
        [{ label: 'General / Non-Job', value: 'General / Non-Job' }].concat(preview.jobChoices(m.choices).slice(0, 4)), 5), kind, division, b);
    } else {
      return { refused: `No job "${jobText.slice(0, 60)}" is on ${label}'s job list. Archived jobs' Documents are not open on the page.`, kind, division };
    }
  }
  if (!general && !job) {
    const typedToks = new Set(b.typed.flatMap(t => R.tokens(t)));
    const hits = projects.filter(p => { const w = R.tokens(p.name); return w.length && w.every(x => typedToks.has(x)); }).slice(0, 4);
    return withKind(needsMany('job', 'Which job\'s Documents, or the General / Non-Job area?',
      [{ label: 'General / Non-Job', value: 'General / Non-Job' }].concat(preview.jobChoices(hits)), 5), kind, division, b);
  }
  const projectId = job ? String(job.id) : null;
  const place = job ? R.jobLabel(job) : 'General / Non-Job';

  // The folder: an exact name or slug in that tree, never a default.
  const tree = await folderTree(b, division, projectId);
  if (tree.error) return { error: tree.error, kind, division };
  const docsModule = require('../../documents');
  const fixed = (job ? docsModule.FIXED_FOLDERS.concat([docsModule.PO_ROOT]) : docsModule.GENERAL_FOLDERS)
    .map((f, i) => ({ id: null, parent_id: null, name: f.name, slug: f.slug, kind: 'fixed', sort_order: i, unseeded: true }));
  const live = tree.folders.filter(f => f && f.slug !== 'recovered' && f.kind !== 'trash' && !f.archived
    && !/^po-/.test(txt(f.slug)));
  const pool = live.concat(fixed.filter(f => !live.some(x => x.slug === f.slug)));
  const tops = pool.filter(f => !f.parent_id && f.kind !== 'cost_code');
  const topChoices = () => tops.slice(0, 12).map(f => ({ label: f.name, value: f.name }));
  if (!folderText) {
    return withKind(needsMany('folder', `Which folder in Documents \u203a ${place}?`, topChoices(), 12), kind, division, b);
  }
  if (!b.inTyped(folderText) && !b.inTyped(folderText.replace(/\bfolder\b/i, ''))) {
    return { error: `"${folderText.slice(0, 60)}" is not how the user named the folder. Use their words, or ask them.`, kind, division };
  }
  // The name as sent and without the word "folder": a folder may be called
  // "Old folder", and "the Photos folder" names Photos.
  const wants = new Set([fold(folderText), fold(folderText.replace(/\bfolder\b/i, ''))].filter(Boolean));
  const jobWords = job ? R.tokens(`${job.name} ${job.jobNumber || ''}`) : [];
  const asPlace = f => placeTyped(b, f.name, { fill: jobWords }) || (f.slug && placeTyped(b, txt(f.slug).replace(/-/g, ' '), { fill: jobWords }));
  const named = pool.filter(f => {
    if (f.kind === 'cost_code') return (wants.has(fold(f.name)) && b.inTyped(f.name)) || (f.cost_code && b.codeInTyped(f.cost_code) && wants.has(fold(f.cost_code)));
    return wants.has(fold(f.name)) || wants.has(fold(f.slug));
  });
  // "these photos" names the files, not the Photos folder: asked (D2).
  const hits = named.filter(f => f.kind === 'cost_code' || asPlace(f));
  if (hits.length !== 1) {
    const q = hits.length > 1
      ? `More than one folder in Documents \u203a ${place} is called that. Which one?`
      : named.length ? `Which folder in Documents \u203a ${place}?`
        : `There is no folder "${folderText.slice(0, 60)}" in Documents \u203a ${place}. Which folder?`;
    const choices = hits.length > 1 ? hits.map(f => ({ label: folderPath(pool, f, place), value: f.name })) : topChoices();
    return withKind(needsMany('folder', q, choices, 12), kind, division, b);
  }
  const folder = hits[0];

  const resolved = await resolveFiles(b, inp.files);
  if (resolved.error || resolved.needs) return withKind(resolved, kind, division, b, resolved.seen);
  const checked = await checkFiles(b, resolved, { division, via: 'own', name: inp.name, place: 'documents' });
  if (checked.refused) return { refused: checked.refused, kind, division };
  const note = txt(inp.note).trim() && b.inTyped(inp.note) ? txt(inp.note).trim().slice(0, 500) : '';
  if (txt(inp.note).trim() && !note) checked.notes.push('The note was left off: a note is added only when you type it.');

  const where = folderPath(pool, folder, place);
  if (folder.unseeded) checked.notes.push(`Creates ${job ? 'the job\'s' : 'the General area\'s'} standard folders first, as opening its Documents tab does.`);
  const audience = `Everyone with access to ${label} (every level, sales included), and Mathis when any of them asks.`;
  const after = afterwards(b.authz, kind, division, 'own', where);
  const warnings = [];
  for (const f of checked.files) {
    const hit = folder.id && tree.documents.find(d => (d.folder_ids || []).map(String).includes(String(folder.id))
      && fold(d.filename) === fold(f.filedName) && Number(d.size_bytes) === Number(f.src.meta.sizeBytes));
    if (hit) { f.nearCopy = true; warnings.push(`A file named ${f.filedName} of the same size is already in that folder.`); }
  }
  const n = checked.files.length;
  const title = `File ${nText(n)} in ${folder.name} (${label})`;
  const target = { type: 'folder', division, projectId, folderId: folder.id ? String(folder.id) : null, slug: folder.slug || null,
    folderName: folder.name, parentId: folder.parent_id ? String(folder.parent_id) : null, seed: Boolean(folder.unseeded), general: !job };
  const targetPrint = sha({ division, projectId, folderId: target.folderId, slug: target.slug, name: folder.name, parentId: target.parentId });
  const rows = [
    preview.row('job', 'Job', job ? R.jobLabel(job) : 'General / Non-Job'),
    preview.row('folder', 'Folder', folder.name),
  ];
  const o = { kind, division, title, record: where, files: checked.files, notIncluded: checked.notIncluded, notes: checked.notes,
    warnings, where, audience, after, needsAck: checked.needsAck, ackText: checked.ackText, note,
    blocks: [{ heading: place, rows }], target, targetPrint,
    targetKey: `folder:${division}:${projectId || ''}:${target.folderId || target.slug}` };
  return { kind, verb: 'file', division, record: where, card: fileCard(b, o), items: fileItems(o) };
}

// ── More places (docs8 B): the Safety Center, and the library-or-Documents question ──

const NO_SUCH_FILE = 'No such file in your library.';

/**
 * One file for a place's card (the Safety Center, the library, the logo):
 * { src, origin, notes } | needs | { error } | { refused }. A file this login
 * cannot read, by its id or its name, is "No such file in your library.",
 * whatever the reason, and nothing about it is said.
 */
async function placeSource(b, ref, kind, division) {
  b._fileRefs = ref ? [ref] : [];
  const resolved = await resolveFiles(b, ref ? [ref] : []);
  if (resolved.error || resolved.needs) return withKind(resolved, kind, division, b, resolved.seen);
  if (!resolved.sources.length) {
    const why = (resolved.notIncluded[0] || {}).reason;
    const hidden = !why || why === SAYS.unreadable || /^No file of that name/.test(why);
    return { refused: hidden ? NO_SUCH_FILE : why, kind, division };
  }
  return { src: resolved.sources[0].src, origin: resolved.sources[0].origin, notes: resolved.notes || [] };
}

/**
 * Who a place's audience adds, for the Safety Center (everyone granted it,
 * at every level) and the report logo (customer reports and their emails):
 *   the asker's own private file passes (rule B); a file already readable
 *   company-wide at sales, with every folder above it, passes; anything
 *   narrower needs its owner (the logo) or its owner or a company admin (the
 *   Safety Center), and the tick box. A file Mathis made is refused.
 */
function placeAudience(authz, src, origin, place) {
  const logo = place === 'logo';
  if (src.madeFromTier) {
    return { refused: logo ? 'Mathis made this file from company records, so it cannot be the report logo.'
      : 'Mathis made this file from company records, so it cannot be posted to the Safety Center.' };
  }
  const own = Number(src.ownerId) === Number(authz.userId);
  const sourceKind = origin === 'message' ? 'this message' : own ? 'your library' : `library: ${src.division ? policy.divisionLabel(src.division) : 'company'}`;
  if (src.visibility === 'private' && own) return { ok: true, sourceKind, sourceLine: 'Your library copy stays private.', needsAck: false };
  const wide = f => Boolean(f) && f.visibility === 'company' && (f.minLevel || f.min_level) === 'sales';
  const by = src.meta.ownerName ? `, added by ${src.meta.ownerName}` : '';
  if (wide(src) && (src.chain || []).every(wide)) return { ok: true, sourceKind, sourceLine: `From the library: company-wide${by}.`, needsAck: false };
  const limited = libraryAudience(src);
  const owner = src.meta.ownerName ? ` (${src.meta.ownerName})` : '';
  if (logo ? !own : !(own || policy.companyAdmin(authz))) {
    return { refused: logo
      ? `This library file is limited to ${limited}. Only its owner${owner} can make it the report logo.`
      : `This library file is limited to ${limited}. Its owner${owner} or a company admin can post it to the Safety Center.` };
  }
  return {
    ok: true, sourceKind, sourceLine: `From the library: limited to ${limited}${by}.`, needsAck: true,
    ackText: logo
      ? `This image will be on customer reports and their emails. In the library it is limited to ${limited}.`
      : `Everyone with access to the Safety Center, at every level, will be able to read this file. In the library it is limited to ${limited}.`,
  };
}

const MONTH_KEYS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad2 = n => String(n).padStart(2, '0');
function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The Monday of the week a text names ("the week of 1/4", "this week", "Dec 21, 2026"), or null. */
function weekFrom(text, today) {
  const t = txt(text).toLowerCase();
  // The date the week is named by ("for the week of 1/4") wins over another
  // date in the words, such as one in a title ("post this as Rigging 1/2 for
  // the week of 1/4").
  const named = /\bweek\s+(?:of|starting|beginning|commencing|from)\s+(?:the\s+)?(?:monday\s+)?(\S.*)$/.exec(t);
  if (named) {
    const w = weekFromOne(named[1], today);
    if (w) return w;
  }
  return weekFromOne(t, today);
}

function weekFromOne(text, today) {
  const { mondayOf } = require('../safety');
  const t = txt(text).toLowerCase();
  const base = /^\d{4}-\d{2}-\d{2}$/.test(txt(today)) ? txt(today) : new Date().toISOString().slice(0, 10);
  if (/\bthis week\b/.test(t)) return mondayOf(base);
  if (/\bnext week\b/.test(t)) return mondayOf(addDays(base, 7));
  if (/\blast week\b/.test(t)) return mondayOf(addDays(base, -7));
  let m; let y = null; let mo; let d;
  if ((m = /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(t))) { y = Number(m[1]); mo = Number(m[2]); d = Number(m[3]); }
  else if ((m = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?\b/.exec(t))) {
    mo = Number(m[1]); d = Number(m[2]);
    if (m[3]) y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  } else if ((m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/.exec(t))) {
    mo = MONTH_KEYS.indexOf(m[1]) + 1; d = Number(m[2]);
    if (m[3]) y = Number(m[3]);
  } else return null;
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  if (y == null) {
    // No year: the one that puts the date nearest today.
    const by = Number(base.slice(0, 4));
    const near = [by - 1, by, by + 1].map(yy => `${yy}-${pad2(mo)}-${pad2(d)}`)
      .sort((a, c) => Math.abs(Date.parse(`${a}T12:00:00Z`) - Date.parse(`${base}T12:00:00Z`)) - Math.abs(Date.parse(`${c}T12:00:00Z`) - Date.parse(`${base}T12:00:00Z`)));
    y = Number(near[0].slice(0, 4));
  }
  const iso = `${y}-${pad2(mo)}-${pad2(d)}`;
  const check = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== iso) return null;
  return mondayOf(iso);
}

/** The user's typed words, the newest first: this message, the answers before it, then the request. */
function newestFirst(b) {
  const chain = Array.isArray(b.ctx.chain) ? b.ctx.chain.filter(Boolean).map(String) : [];
  return [txt(b.ctx.message)].concat(chain.slice(1).reverse(), chain.slice(0, 1)).filter(Boolean);
}

/** The week the user's words name, the newest first: a "week" phrase, or a short answer that is a date. */
function typedWeek(b, said) {
  const texts = (said && b.inTyped(said) ? [txt(said)] : []).concat(newestFirst(b));
  for (const t of texts) {
    if (!/\bweek\b/i.test(t) && t.replace(/\s+/g, ' ').trim().length > 30) continue;
    const w = weekFrom(t, b.today);
    if (w) return w;
  }
  return null;
}

function weekLabel(iso) {
  const w = require('./kinds/safety').weekText(iso);
  return w || iso;
}

/**
 * docs8 B: a file posted to the Safety Center as the document for one week,
 * by a safety supervisor. One PDF per card; its title and week come from the
 * user's typed words or the buttons pressed, never from what the file says.
 */
async function buildSafety(b, input) {
  const inp = input || {};
  const kind = SAFETY_KIND;
  const division = 'safety';
  if (!library.hasLibrary(b.authz)) return { refused: policy.FIELD_NO_LIBRARY, kind };
  const pol = policy.fileAllowed(b.authz, kind, division);
  if (!pol.ok) return { refused: endSentence(pol.reason), kind, division };
  if (!storage.isConfigured()) return { refused: SAYS.storage, kind };
  const one = await placeSource(b, inp.file, kind, division);
  if (!one.src) return one;
  const { src, origin } = one;
  const why = fileProblem(src);
  if (why && why !== SAYS.type && why !== SAYS.md) return { refused: why, kind, division };
  const ct = bareType(src.meta.contentType);
  if (ct !== 'application/pdf') return { refused: 'The Safety Center takes PDF documents only.', kind, division };
  const aud = placeAudience(b.authz, src, origin, 'safety');
  if (aud.refused) return { refused: aud.refused, kind, division };

  // The title the crew sees: typed, or the file's own name pressed.
  const typedTitle = txt(inp.title).replace(/\s+/g, ' ').trim();
  const title = typedTitle && b.inTyped(typedTitle) ? typedTitle.slice(0, 160) : '';
  if (!title) {
    const own = txt(src.meta.title || src.meta.filename).replace(/\.[A-Za-z0-9]{1,10}$/, '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'Safety document';
    return withKind(preview.needs('title', 'What title should the crew see for it in the Safety Center? Type it, or use the file\'s name.',
      [{ label: own, value: own }]), kind, division, b);
  }
  const weekOf = typedWeek(b, inp.week);
  if (!weekOf) {
    const { mondayOf } = require('../safety');
    const base = /^\d{4}-\d{2}-\d{2}$/.test(txt(b.today)) ? b.today : new Date().toISOString().slice(0, 10);
    const weeks = [mondayOf(base), mondayOf(addDays(base, 7))].map(weekLabel);
    return withKind(preview.needs('week', 'Which week is it for? Type a date, or pick one.', weeks.map(w => ({ label: w, value: w }))), kind, division, b);
  }

  const usage = await store.fileUsage(b.sql, { companyCode: b.co, userId: b.authz.userId });
  const lim = store.fileLimit(usage, 1, Number(src.meta.sizeBytes));
  if (lim) return { refused: lim, kind, division };
  const type = VAULT_TYPES[ct];
  const filedName = cleanFiledName(src.meta.filename || src.meta.title, type.ext);
  const f = { src, origin, aud, ct, type, filedName, renamedFrom: filedName !== src.meta.filename ? txt(src.meta.filename) : '' };
  const week = weekLabel(weekOf);
  const where = `The Safety Center, as the document for the ${week.replace(/^Week/, 'week')}`;
  const audience = 'Everyone with access to the Safety Center, at every level: the crew is asked to read and sign it.';
  const after = { lines: [
    'Undo (safety supervisors, for 24 hours) archives it: a card of its own, on which you type its title.',
    'Archived, it comes off the crew\'s list; any signatures on it are kept.',
  ], takeBack: true };
  const target = { type: 'safety', division };
  const targetPrint = sha({ safety: true, title, weekOf });
  const rows = [preview.row('file', 'File', filedName), preview.row('title', 'Title', title), preview.row('week', 'Week', week)];
  const o = { kind, division, title: `Post ${title} to the Safety Center`, record: title, files: [f], notIncluded: [], notes: one.notes.slice(),
    warnings: [], where, audience, after, needsAck: Boolean(aud.needsAck), ackText: aud.ackText || '', note: '',
    blocks: [{ heading: 'Safety Center', rows }], target, targetPrint, targetKey: `safety:${weekOf}` };
  const items = fileItems(o);
  items.forEach(it => { it.request.title = title; it.request.weekOf = weekOf; });
  return { kind, verb: registry.VERB[kind], division, record: title, card: fileCard(b, o), items };
}

/** Did a Safety Center post land? Its own table, by the upload's id. */
async function safetyLanded(sql, row, documentId) {
  if (!documentId) return { landed: false, exists: false };
  const r = await sql`SELECT id, title, week_of, filename, size_bytes, storage_key, archived_at, uploaded_at
    FROM safety_documents WHERE id = ${String(documentId)} AND company_code = ${row.company_code}`;
  const d = (r || [])[0];
  if (!d) return { landed: false, exists: false };
  if (d.archived_at) return { landed: false, exists: true, deleted: true, doc: d };
  return { landed: true, exists: true, deleted: false, doc: d,
    print: sha({ id: String(d.id), title: d.title, filename: d.filename, size: Number(d.size_bytes) }) };
}

/** What a posted document offers its asker now: Undo opens the archive card. */
function safetyOffers(authz, finishedAt) {
  const end = Date.parse(finishedAt || new Date().toISOString()) + store.UNDO_MS;
  const ok = policy.fileAllowed(authz, SAFETY_KIND, 'safety');
  const trash = ok.ok
    ? { offered: true, until: new Date(end).toISOString(), note: 'Undo archives it in the Safety Center: a card of its own, on which you type its title.' }
    : { offered: false, note: 'Undo is not available at your level. A safety supervisor can archive it in the Safety Center.' };
  return { trash, unlink: { offered: false, note: '' } };
}

/** Undo of a Safety Center post: the Safety Center's own red archive card (kinds/safety.js). */
async function safetyUndo({ sql, authz, authorization }, row, { threadId, refuse }) {
  const clientCard = (r, a) => __clientCard.clientCard(r, a);
  const items = await store.getItems(sql, row.id);
  const it = items[0];
  const f = fileOf(it);
  const req = reqOf(it);
  if (!it || f.phase !== 'registered' || !f.documentId) return refuse(409, 'That file was not posted by this card.');
  const K = require('./kinds/safety');
  if (!K.supervisorPolicy(authz, 'safety').ok) return refuse(403, 'Undo is not available at your level. A safety supervisor can archive it in the Safety Center.');
  const d = (await K.readDocs(sql, authz.companyCode)).find(x => x.id === String(f.documentId));
  if (!d || d.archivedAt) return refuse(409, 'That document is no longer on the crew\'s list, so there is nothing to undo.');
  if (d.title !== req.title || d.weekOf !== req.weekOf) return refuse(409, `"${req.title}" changed since, so Undo is no longer offered. Ask for the change you want instead.`);
  const actionId = store.newActionId();
  const b = new preview.Build({ sql, authz, authorization, threadId, turnId: null, actionId, message: `Undo: ${row.card && row.card.title}`,
    chain: [], today: new Date().toISOString().slice(0, 10), attachments: [] });
  const out = await K.buildArchive(b, null, { doc: d });
  if (!out || !out.card) return refuse(409, (out && (out.error || out.refused)) || 'An undo card could not be made.');
  out.card.undoOf = row.id;
  out.card.title = `Undo: ${out.card.title}`;
  const saved = await store.saveForTurn(sql, { id: actionId, companyCode: authz.companyCode, userId: authz.userId, username: authz.username,
    threadId, turnId: null, sourceText: `Undo of ${row.id}`, kind: out.kind, verb: out.verb, division: out.division, status: 'proposed',
    card: out.card, undoOf: row.id }, out.items);
  if (!saved.row) return refuse(503, 'The undo card could not be saved.');
  await afterNewCard(sql, authz, saved.row, out);
  return { status: 200, body: { ok: true, card: clientCard(saved.row, authz) } };
}

// "to my library", "in my library folder Specs", "my files": the library as
// the place. A job, Documents, General or an order: a job's Documents.
const LIB_PLACE_RE = /\b(?:to|into|in|inside|under)\s+(?:(?:my|our|the)\s+)?(?:mathis\s+)?library\b|\b(?:to|into|in|inside|under)\s+my\s+files\b|\bmy\s+library\s+folder\b/i;
const DOCS_PLACE_RE = /\bdocuments\b|\bdocs\b|\bjob(?:'s|s)?\b|\bgeneral\b|\bnon[\s-]?job\b|\bp\.?\s?o\b|\bpurchase\s+orders?\b/i;
const placeWordsOf = t => ({ lib: LIB_PLACE_RE.test(txt(t)), docs: DOCS_PLACE_RE.test(txt(t)) });
const LIB_ANSWER = name => `My library folder ${name}`;
const DOCS_ANSWER = 'A job\'s Documents folder';

/** Does a folder of a job's Documents fit this name, with no job named? A standard folder's, or a live one in a division this login files in. */
async function docsFolderFits(b, name) {
  const want = fold(name);
  if (!want) return false;
  // A login that files in no division's Documents has no Documents folder
  // to choose, standard names included.
  const divs = policy.docsDivisions(b.authz);
  if (!divs.length) return false;
  const docsModule = require('../../documents');
  const std = docsModule.FIXED_FOLDERS.concat([docsModule.PO_ROOT], docsModule.GENERAL_FOLDERS);
  if (std.some(f => fold(f.name) === want || fold(txt(f.slug).replace(/-/g, ' ')) === want)) return true;
  const r = await b.sql`SELECT 1 FROM project_folders WHERE company_code = ${b.co} AND division = ANY(${divs}::text[])
    AND NOT archived AND lower(btrim(name)) = ${want} LIMIT 1`;
  return Boolean((r || []).length);
}

/**
 * Which place the user's words name, for a console that claims 'places':
 * 'library', 'docs', or a needs (both fit, or neither said and both a
 * library folder and a Documents folder have that name). The newest words
 * win (an answer to this question), then the whole request.
 */
async function placeRoute(b, { job, folder } = {}) {
  const now = placeWordsOf(b.ctx.message);
  if (now.lib !== now.docs) return now.lib ? 'library' : 'docs';
  const all = placeWordsOf(b.typed.join(' \n '));
  const jobTyped = Boolean(txt(job).trim()) && b.inTyped(job);
  const docs = all.docs || jobTyped;
  const name = txt(folder).replace(/\bfolder\b/i, '').trim();
  const ask = () => preview.needs('place', `Your library folder ${name}, or a folder of a job's Documents? Say which.`,
    [{ label: LIB_ANSWER(name), value: LIB_ANSWER(name) }, { label: DOCS_ANSWER, value: DOCS_ANSWER }]);
  if (all.lib && !docs) return 'library';
  if (docs && !all.lib) return 'docs';
  if (all.lib && docs) return name ? ask() : 'docs';
  if (!name || !b.inTyped(name)) return 'docs';
  const lib = await library.folderSources(b.sql, b.authz, name, { max: 1 });
  const hasLib = lib.folders.length > 0;
  if (!hasLib) return 'docs';
  return (await docsFolderFits(b, name)) ? ask() : 'library';
}

/** The library's offer, after a division with no file place of its own: only to a division this login may share with. */
function libraryOffer(authz, division, also) {
  const s = library.libraryScope(authz);
  if (!s) return ' Your login has no Mathis library.';
  const t = library.uploadTargets(authz).find(x => x.visibility === 'division' && x.division === division);
  if (!t) return '';
  const levels = ['sales', 'basic', 'full'];
  const upTo = levels.slice(0, levels.indexOf(t.maxLevel) + 1).map(l => library.LEVEL_WORDS[l]).join(' / ');
  return ` I can ${also ? 'also ' : ''}keep it in your library and share it with ${t.name} (${upTo}).`;
}

// ── The confirm (3.5) ────────────────────────────────────────────────────────

function fileOf(item) {
  const r = item && item.result;
  const obj = typeof r === 'string' ? (() => { try { return JSON.parse(r); } catch { return {}; } })() : (r || {});
  return Object.assign({ phase: 'new' }, obj.file || {});
}

function reqOf(item) {
  const r = item && item.request;
  return typeof r === 'string' ? JSON.parse(r) : (r || {});
}

/**
 * The per-user budget (D12) at the confirm, for the files of this card not yet
 * filed: the proposal's check alone lets cards made before any confirm all
 * file. A sentence when over, else null.
 */
async function budgetProblem(sql, authz, row, items) {
  if (!registry.FILING_KINDS.includes(row.kind)) return null;
  const todo = (items || []).filter(it => fileOf(it).phase !== 'registered');
  if (!todo.length) return null;
  const bytes = todo.reduce((n, it) => n + Number((reqOf(it).file || {}).sizeBytes || 0), 0);
  const usage = await store.fileUsage(sql, { companyCode: authz.companyCode, userId: authz.userId });
  return store.fileLimit(usage, todo.length, bytes);
}

/** A rule-D card needs its tick box: a sentence when it is missing, else null. */
function ackProblem(items, acks) {
  const given = Array.isArray(acks) && acks.map(String).includes('audience');
  const needs = (items || []).some(it => reqOf(it).needsAck && !fileOf(it).acked);
  return needs && !given ? 'Tick the box that says who will be able to read the file, then confirm.' : null;
}

/** The document row and its full link set, read directly (the sweep holds no sign-in). */
async function readDoc(sql, row, division, documentId) {
  if (!documentId) return null;
  const r = await sql`
    SELECT d.id, d.filename, d.note, d.size_bytes, d.deleted_at, d.uploaded_by, d.uploaded_at, d.project_id,
      COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'folder'), '[]'::jsonb)      AS folder_ids,
      COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po'), '[]'::jsonb)          AS po_ids,
      COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po_line'), '[]'::jsonb)     AS po_line_ids,
      COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'procurement'), '[]'::jsonb) AS procurement_ids
    FROM project_documents d
    LEFT JOIN document_links l ON l.document_id = d.id
    WHERE d.id = ${String(documentId)} AND d.company_code = ${row.company_code} AND d.division = ${division}
    GROUP BY d.id
  `;
  const d = (r || [])[0];
  if (!d) return null;
  const arr = v => (typeof v === 'string' ? JSON.parse(v) : (v || [])).map(String).sort();
  return Object.assign({}, d, { folder_ids: arr(d.folder_ids), po_ids: arr(d.po_ids), po_line_ids: arr(d.po_line_ids),
    procurement_ids: arr(d.procurement_ids) });
}

/** The after-fingerprint: the file name, the note and the full link set (the po-<id> folder link included). */
function afterPrintOf(doc) {
  return sha({ filename: doc.filename, note: doc.note || null, folder_ids: doc.folder_ids, po_ids: doc.po_ids,
    po_line_ids: doc.po_line_ids, procurement_ids: doc.procurement_ids });
}

/**
 * Did this item's file land with its expected links? { landed, exists, deleted, doc, print }.
 * po.attach: the po link and a folder link; a delivery also its po_line link;
 * docs.file: the folder link to the saved folder.
 */
async function fileLanded(sql, row, item, documentId, state) {
  const f = state || fileOf(item);
  const id = documentId || f.documentId || (f.ticket && f.ticket.documentId);
  const req = reqOf(item);
  const t = req.target || {};
  // docs8 B: a Safety Center post lands in the Safety Center's own table.
  if (row.kind === SAFETY_KIND) return safetyLanded(sql, row, id);
  const doc = await readDoc(sql, row, item.division, id);
  if (!doc) return { landed: false, exists: false };
  if (doc.deleted_at) return { landed: false, exists: true, deleted: true, doc };
  let ok;
  if (t.type === 'folder') ok = Boolean(f.folderId || t.folderId) && doc.folder_ids.includes(String(f.folderId || t.folderId));
  else {
    ok = doc.po_ids.includes(String(t.poId)) && doc.folder_ids.length > 0;
    if (ok && t.type === 'po_line') ok = doc.po_line_ids.includes(poLineDocs.poLineTarget(t.poId, t.lineId));
  }
  return { landed: ok, exists: true, deleted: false, doc, print: afterPrintOf(doc) };
}

function queryFor(t, extra) {
  const q = { division: t.division };
  if (isPoTarget(t)) q.poId = t.poId;
  if (t.projectId) q.projectId = t.projectId;
  return Object.assign(q, extra || {});
}

/** Drop an unclaimed stored key through the ticket handler's own DELETE arm (with &poId for an order's file). */
async function dropKey(authorization, t, storageKey) {
  const q = { division: t.division, storageKey };
  if (isPoTarget(t)) q.poId = t.poId;
  try {
    const r = await invoke('document-upload-url', { method: 'DELETE', query: q, body: {}, authorization });
    if (r.status === 200) return 'dropped';
    if (r.status === 409) return 'claimed';
    return 'failed';
  } catch { return 'failed'; }
}

/** The response for one finished state of a file card. */
function answer(status, saved, row, authz, extra) {
  const clientCard = (r, a) => __clientCard.clientCard(r, a);
  const card = clientCard(saved || row, authz);
  const ok = status === 'done';
  const code = ok ? 200 : status === 'interrupted' ? 503 : status === 'stale' ? 409 : status === 'partial' ? 409 : 403;
  return { status: code, body: Object.assign({ ok, card }, ok ? {} : { error: (card && card.result && card.result.message) || 'Not done.' }, extra || {}) };
}

/**
 * The end of a file card: the action row, its card and the log (never an
 * item's result: per-file state is patchItem's alone).
 */
async function finishFiles(sql, row, authz, { status, message, lines, files, links, touched, event, detail, fromStatus, finished, link }) {
  const card = Object.assign({}, row.card, { status });
  const fileRows = Array.isArray(card.files) ? card.files.map(f => Object.assign({}, f)) : [];
  for (const f of (files || [])) {
    const fr = fileRows.find(x => Number(x.seq) === Number(f.seq));
    if (fr) { fr.filed = Boolean(f.filed); if (f.documentId) fr.documentId = String(f.documentId); }
  }
  card.files = fileRows;
  if (status === 'partial') {
    // It did not stay all or nothing: the promise is not shown again.
    card.allOrNothing = false;
    card.sections = (card.sections || []).map(sec => (sec && sec.key === 'afterwards'
      ? Object.assign({}, sec, { items: (sec.items || []).filter(x => x !== SAYS.allOrNothing) }) : sec)).filter(sec => !sec || (sec.items || []).length);
  }
  card.result = {
    ok: status === 'done', message, lines: lines || [],
    ...(links && links.length ? { links } : {}),
    ...(link ? { link } : {}),
    ...(touched ? { touched } : {}),
    ...(files ? { files } : {}),
    undo: { offered: false, note: '' },
  };
  if (status === 'done') {
    card.confirmedBy = authz.username;
    card.confirmedAt = new Date().toISOString();
  }
  const result = { ok: status === 'done', message };
  const saved = await store.setState(sql, row.id, { status, card, result, finished: finished !== false, fromStatus: fromStatus || 'executing' });
  await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: event || status, userId: authz.userId,
    username: authz.username, division: row.division, detail: detail || { message } });
  return saved || Object.assign({}, row, { status, card, result });
}

/**
 * The take-back offers of one filed file, for the login reading now. A card
 * offers them for 24 hours from its end; an uploader who is not an
 * administrator may trash their own upload only for 24 hours from the upload
 * (D1), which is earlier when a card was finished later ("Confirm again").
 */
function offersFor(authz, row, req, finishedAt, uploadedAt) {
  const t = req.target || {};
  const end = Date.parse(finishedAt || new Date().toISOString()) + store.UNDO_MS;
  const until = new Date(end).toISOString();
  const label = policy.divisionLabel(row.division);
  const upEnd = uploadedAt && !Number.isNaN(Date.parse(uploadedAt)) ? Date.parse(uploadedAt) + store.UNDO_MS : null;
  const admin = policy.fileAllowed(authz, 'docs.trash', row.division, { own: false }).ok;
  const recent = upEnd == null || Date.now() < upEnd;
  const trashOk = policy.fileAllowed(authz, 'docs.trash', row.division, { own: true, recent });
  const trashUntil = !admin && upEnd != null ? new Date(Math.min(end, upEnd)).toISOString() : until;
  const trash = trashOk.ok
    ? { offered: true, until: trashUntil, note: 'Undo moves it to the trash (an administrator can restore it for 30 days). You type the file name to confirm.' }
    : { offered: false, note: t.via === 'purchasing' ? `Purchasing cannot remove files. A ${label} level 3 can take it off the order.` : trashOk.reason };
  let unlink = { offered: false, note: '' };
  if (t.type === 'po' || t.type === 'po_line') {
    const ul = policy.fileAllowed(authz, 'po.attach.unlink', row.division, { own: true });
    unlink = ul.ok
      ? { offered: true, until, note: `Takes it off ${t.poNumber || 'the order'}${t.type === 'po_line' ? ' and its delivery' : ''}. It stays in Documents.` }
      : { offered: false, note: ul.reason };
  }
  return { trash, unlink };
}

function placeText(row, req) {
  const t = req.target || {};
  if (t.type === 'folder') return `${t.folderName} (${policy.divisionLabel(row.division)})`;
  if (t.type === 'safety') return 'the Safety Center';
  return t.poNumber || 'the order';
}

const isoText = v => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

/**
 * What a card has filed so far, for every ending (done, partial, interrupted,
 * the sweep's): one entry per file (filed or not), a vault link and the
 * touched object (the open pages' re-read) for each filed one.
 */
function filedParts(row, states) {
  const files = []; const links = []; const lines = [];
  const poIds = new Set(); const poLineIds = new Set(); const projectIds = new Set(); const documentIds = new Set();
  for (const s of states) {
    const req = s.req;
    const t = req.target || {};
    // A Safety Center document goes by its title there (its archive card's record).
    const name = (t.type === 'safety' && req.title) || (req.file && req.file.filedName) || 'The file';
    const filed = s.f.phase === 'registered' && Boolean(s.f.documentId);
    files.push(Object.assign({ seq: s.it.seq, name, filed, documentId: filed ? String(s.f.documentId) : null },
      filed && s.f.uploadedAt ? { uploadedAt: isoText(s.f.uploadedAt) } : {}));
    if (!filed) continue;
    lines.push(t.type === 'po_line' ? `${name} is on the delivery and on ${placeText(row, req)}` : `${name} is ${inOn(t)} ${placeText(row, req)}`);
    // A Safety Center document is opened on its own page, never as a vault file.
    if (t.type !== 'safety') links.push(Object.assign({ kind: 'vault', division: row.division, id: String(s.f.documentId), name }, isPoTarget(t) ? { poId: String(t.poId) } : {}));
    if (t.poId) poIds.add(String(t.poId));
    if (t.type === 'po_line') poLineIds.add(poLineDocs.poLineTarget(t.poId, t.lineId));
    if (t.projectId) projectIds.add(String(t.projectId));
    documentIds.add(String(s.f.documentId));
  }
  // A Safety Center post names its documents in documentIds too: the console
  // announces a file card's new documents, and an open Safety Center re-reads.
  const touched = !documentIds.size ? null : row.kind === SAFETY_KIND ? { kind: 'safety-doc', divisions: ['safety'], ids: [...documentIds], documentIds: [...documentIds] }
    : { kind: 'doc', divisions: [row.division], ids: [...poIds], poIds: [...poIds], poLineIds: [...poLineIds],
      projectIds: [...projectIds], documentIds: [...documentIds] };
  return { files, links, lines, touched };
}

/** The done answer: lines, links, the touched object and the per-file offers. */
async function finishDone(sql, row, authz, items, extra) {
  const states = items.map(it => ({ it, f: fileOf(it), req: reqOf(it) }));
  for (const s of states) if (!s.f.documentId && s.f.ticket) s.f.documentId = s.f.ticket.documentId;
  const parts = filedParts(row, states.map(s => Object.assign({}, s, { f: Object.assign({}, s.f, { phase: 'registered' }) })));
  const { lines, links, touched } = parts;
  const files = parts.files.map((f, i) => Object.assign(f, row.kind === SAFETY_KIND ? safetyOffers(authz, new Date().toISOString())
    : offersFor(authz, row, states[i].req, new Date().toISOString(), f.uploadedAt)));
  const first = reqOf(items[0]);
  const message = `${items.length === 1 ? `${files[0].name} is` : `${items.length} files are`} ${inOn(first.target)} ${placeText(row, first)}.`;
  const link = row.kind === SAFETY_KIND ? { href: 'safety.html', label: 'Open the Safety Center' } : null;
  return finishFiles(sql, row, authz, Object.assign({ status: 'done', message, lines, files, links, touched, link, event: 'executed',
    detail: { files: items.map(it => ({ seq: it.seq, documentId: fileOf(it).documentId, size: reqOf(it).file && reqOf(it).file.sizeBytes })) } }, extra || {}));
}

// "1 of 2 files is filed", "2 of 3 files are filed": an interrupted
// card's words, which Confirm again picks up from.
function filedSoFar(n, total) {
  return `${n} of ${total} files ${n === 1 ? 'is' : 'are'} filed. Confirm again to finish filing.`;
}

/**
 * Which files are filed where, for a card that did not file them all. A
 * 'half' file (its register wrote the document and was cut off before any
 * link) is saved but on no order and in no folder: said so, never "filed".
 * `opts.short` leaves out the closing line (an interrupted card, which can
 * still be confirmed again or cancelled).
 */
function partialLines(row, states, opts) {
  const filed = states.filter(s => s.f.phase === 'registered');
  const half = states.filter(s => s.f.phase === 'half');
  const rest = states.filter(s => s.f.phase !== 'registered' && s.f.phase !== 'half');
  const label = policy.divisionLabel(row.division);
  const lines = filed.map(s => `${s.req.file.filedName} is filed ${inOn(s.req.target)} ${placeText(row, s.req)}`);
  for (const s of half) lines.push(`${s.req.file.filedName} was saved but is not ${inOn(s.req.target)} ${placeText(row, s.req)} (an administrator of ${label} can re-file or remove it)`);
  for (const s of rest) lines.push(`${s.req.file.filedName} is not filed`);
  if (filed.length && !(opts && opts.short)) lines.push(`An administrator of ${label} can remove a filed file from Documents.`);
  return lines;
}

/** Build the card again (stale), or the card for the files not yet filed (partial): the resolved files, read again. */
async function rebuildFiles(sql, authz, authorization, row, states) {
  const first = states[0] && states[0].req;
  if (!first || !first.tool || !preview.BUILDERS[first.tool]) return null;
  const actionId = store.newActionId();
  const b = new preview.Build({
    sql, authz, authorization, threadId: Number(row.thread_id), turnId: null, actionId,
    message: row.source_text, chain: first.chain || [], today: first.today || new Date().toISOString().slice(0, 10), attachments: [],
    resolvedFiles: states.map(s => s.req.file),
  });
  let out;
  const again = first.tool === registry.FILE_TOOL_FOR_KIND[SAFETY_KIND] ? { file: { attached: 1 } } : { files: [{ attached: 1 }] };
  try { out = await preview.BUILDERS[first.tool](b, Object.assign({}, first.input || {}, again)); } catch (err) {
    console.error('[mathis-files] rebuild failed:', err.message);
    return null;
  }
  if (!out || !out.card) return null;
  out.items.forEach(it => { it.request.input = first.input; it.request.tool = first.tool; it.request.chain = first.chain; it.request.today = first.today; });
  out.card.follows = row.id;
  const saved = await store.saveForTurn(sql, {
    id: actionId, companyCode: authz.companyCode, userId: authz.userId, username: authz.username, threadId: row.thread_id,
    turnId: null, sourceText: row.source_text, kind: out.kind, verb: out.verb, division: out.division, status: 'proposed', card: out.card,
  }, out.items);
  if (!saved.row) return null;
  await afterNewCard(sql, authz, saved.row, out);
  return saved.row;
}

/** Read a library document whole, as the login, part by part. */
async function readBytes(sql, authz, libraryId, partCount) {
  const parts = [];
  for (let k = 0; k < partCount; k++) {
    const p = await library.readPart(sql, authz, libraryId, k);
    parts.push(Buffer.from(String(p.data || ''), 'base64'));
  }
  return Buffer.concat(parts);
}

/**
 * An interrupted file card: the message, and (once any file is filed) which
 * files are filed where, their links and the touched object, so the asker sees
 * exactly what is already on the order or in the folder and open pages re-read.
 */
function interruptedCard(row, states, message) {
  const card = Object.assign({}, row.card, { status: 'interrupted' });
  const parts = filedParts(row, states);
  const byseq = new Map(parts.files.map(f => [Number(f.seq), f]));
  card.files = (Array.isArray(card.files) ? card.files : []).map(f => {
    const p = byseq.get(Number(f && f.seq));
    return p && p.filed ? Object.assign({}, f, { filed: true, documentId: p.documentId }) : f;
  });
  const any = parts.files.some(f => f.filed) || states.some(s => s.f.phase === 'half');
  card.result = {
    ok: false, message, lines: any ? partialLines(row, states, { short: true }) : [],
    ...(any ? { files: parts.files } : {}),
    ...(parts.links.length ? { links: parts.links } : {}),
    ...(parts.touched ? { touched: parts.touched } : {}),
    undo: { offered: false, note: '' },
  };
  return card;
}

/** Text as a sentence that ends once: trimmed, one full stop unless it ends in its own . ! or ?. */
function endSentence(v) {
  const t = txt(v).replace(/\s+/g, ' ').trim();
  return !t || /[.!?]$/.test(t) ? t : `${t}.`;
}

/** A reason from elsewhere (the vault's words) as its own sentence, after another. */
function reasonSentence(v) {
  const t = endSentence(v);
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : '';
}

// Its message always ends one sentence, so "${e.message} The files …" reads
// cleanly whatever the reason was.
class Stop extends Error {
  constructor(kind, message, detail) { super(endSentence(message)); this.kind = kind; this.detail = detail || null; }
}

/**
 * POST op confirm for a file card (or a take-back card). `items` are all of
 * the card's items; the row is already claimed (executing).
 */
async function run(sql, authz, authorization, row, items, opts) {
  const o = opts || {};
  if (registry.TAKEBACK_KINDS.includes(row.kind)) return runTakeBack(sql, authz, authorization, row, items);
  const now = o.clock || CLOCK.now;
  const deadline = now() + (o.runMs || RUN_MS);
  const left = () => deadline - now();
  const states = items.map(it => ({ it, f: fileOf(it), req: reqOf(it) }));
  const t = states[0].req.target;
  const label = policy.divisionLabel(row.division);
  const patch = async (s, file, status) => {
    Object.assign(s.f, file);
    await store.patchItem(sql, row.id, s.it.seq, { status, file });
  };
  const registered = () => states.filter(s => s.f.phase === 'registered');
  const minted = () => states.filter(s => s.f.phase !== 'registered' && s.f.ticket && s.f.ticket.storageKey && !s.f.ticket.dropped);

  const dropAll = async () => {
    for (const s of minted()) {
      const out = await dropKey(authorization, s.req.target, s.f.ticket.storageKey);
      if (out === 'dropped') await patch(s, { phase: 'dropped', ticket: Object.assign({}, s.f.ticket, { dropped: true }) });
    }
  };
  const interrupted = async (message, detail) => {
    const card = interruptedCard(row, states, message);
    const saved = await store.setState(sql, row.id, { status: 'interrupted', card, fromStatus: 'executing' });
    await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'interrupted', userId: authz.userId,
      username: authz.username, division: row.division, detail: detail || { message } });
    return answer('interrupted', saved, row, authz);
  };
  const partial = async (message, extraDetail) => {
    const lines = partialLines(row, states);
    const { files, links, touched } = filedParts(row, states);
    const saved = await finishFiles(sql, row, authz, { status: 'partial', message, lines, files, links, touched, event: 'partial',
      detail: Object.assign({ registered: registered().map(s => ({ seq: s.it.seq, documentId: s.f.documentId })) }, extraDetail || {}) });
    return saved;
  };
  const refusedAll = async (message, detail) => {
    await dropAll();
    if (registered().length) {
      const saved = await partial(message, detail);
      return answer('partial', saved, row, authz);
    }
    const saved = await finishFiles(sql, row, authz, { status: 'refused', message: `${message} Nothing was filed.`, event: 'refused', detail: detail || { message } });
    return answer('refused', saved, row, authz, { error: message });
  };

  // 1. The policy again, on the roles requireAuth re-reads for this request.
  const pol = policy.fileAllowed(authz, row.kind, row.division);
  if (!pol.ok) return refusedAll(pol.reason, { stage: 'policy', reason: pol.reason });
  if (!library.hasLibrary(authz)) return refusedAll(policy.FIELD_NO_LIBRARY, { stage: 'policy' });
  const ackMissing = ackProblem(items, o.acks);
  if (ackMissing) return refusedAll(ackMissing, { stage: 'ack' });

  // 2. Resume: a saved document id is judged from the database.
  for (const s of states) {
    const docId = s.f.documentId || (s.f.ticket && s.f.ticket.documentId);
    if (!docId || s.f.phase === 'registered') continue;
    const l = await fileLanded(sql, row, s.it, docId, s.f);
    if (l.landed) await patch(s, { phase: 'registered', documentId: docId, afterPrint: l.print, uploadedAt: isoText(l.doc.uploaded_at) }, 'done');
  }
  // The tick box counts for every later attempt of this card.
  for (const s of states) if (s.req.needsAck && !s.f.acked) await patch(s, { acked: true });

  try {
    // 3. The stale check, for every file not filed yet: its source, then the target.
    const todo = states.filter(s => s.f.phase !== 'registered');
    if (todo.length) {
      let staleWhy = null;
      for (const s of todo) {
        const src = await library.fileSource(sql, authz, s.req.file.libraryId);
        if (!src) throw new Stop('refused', SAYS.gone, { stage: 'source', seq: s.it.seq });
        const aud = row.kind === SAFETY_KIND ? placeAudience(authz, src, s.req.file.origin, 'safety')
          : await audienceFor(sql, authz, src, row.division, s.req.file.origin, row.kind === 'docs.file' ? 'documents' : 'po');
        if (aud.refused) throw new Stop('refused', aud.refused, { stage: 'audience', seq: s.it.seq });
        if (aud.needsAck && !s.req.needsAck) staleWhy = 'Who can read that library file changed since this card was made.';
        if (sourcePrint(src) !== s.req.sourcePrint) staleWhy = `${s.req.file.filedName} changed in the library since this card was made.`;
        s.src = src;
      }
      // Several files need a take-back for each (section 4): a login that now
      // attaches only through purchasing's carve-out gets one file per card.
      if (!staleWhy && pol.via !== 'own' && todo.length > 1) staleWhy = 'Your level now files one file per card here.';
      if (!staleWhy) staleWhy = await targetStale(sql, authorization, row, t);
      if (staleWhy) {
        await dropAll();
        if (!registered().length) {
          const staleRow = await finishFiles(sql, row, authz, { status: 'stale', message: `${staleWhy} Nothing was filed.`, event: 'stale', detail: { why: staleWhy } });
          const next = await rebuildFiles(sql, authz, authorization, row, todo);
          return answer('stale', staleRow, row, authz, next ? { next: __clientCard.clientCard(next, authz), error: 'Changed' } : { error: 'Changed' });
        }
        const filedNames = registered().map(s => s.req.file.filedName).join(' and ');
        const saved = await partial(`${filedNames} ${registered().length === 1 ? 'is' : 'are'} already ${inOn(t)} ${placeText(row, states[0].req)} (filed before it changed). ${staleWhy} A new card files the rest.`,
          { why: staleWhy });
        const next = await rebuildFiles(sql, authz, authorization, row, todo);
        return answer('partial', saved, row, authz, next ? { next: __clientCard.clientCard(next, authz) } : {});
      }
    }

    // 4. Phase A: every file's bytes stored and checked. Nothing visible.
    let seeded = null;
    for (const s of todo) {
      if (s.f.phase === 'copied' && s.f.ticket && !s.f.ticket.dropped) {
        // Copied on an earlier attempt: still stored, whole? Else copied again.
        const h = await storage.headObject(s.f.ticket.storageKey, { timeoutMs: HEAD_MS });
        if (h.exists && Number(h.size) === Number(s.req.file.sizeBytes)) continue;
        await patch(s, { phase: 'ticketed' });
      }
      if (left() < reserveB(todo.length) + PHASE_A_EXTRA_MS) {
        const copied = todo.filter(x => x.f.phase === 'copied').length;
        throw new Stop('interrupted', `Copied ${copied} of ${todo.length} ${todo.length === 1 ? 'file' : 'files'}. Nothing ${registered().length ? 'more ' : ''}is filed yet. Confirm again to carry on.`, { stage: 'budget-a' });
      }
      // The job's (or General's) standard folders, when the card said they are not there yet.
      if (t.type === 'folder' && t.seed && !t.folderId && !s.f.folderId) {
        if (!seeded) {
          const r = await invoke('documents', { method: 'PUT', query: queryFor(t), body: { costCodes: [] }, authorization,
            mathis: { actionId: row.id } });
          if (r.status !== 200 || !r.body) throw stopFor(r, 'seed');
          seeded = Array.isArray(r.body.folders) ? r.body.folders : [];
        }
        const f = seeded.find(x => x.slug === t.slug && !x.parent_id);
        if (!f) throw new Stop('refused', `The ${t.folderName} folder could not be found.`, { stage: 'seed' });
        await patch(s, { folderId: String(f.id) });
      }
      // The ticket: a saved one is reused; one too old for its presign is replaced.
      let ticket = s.f.ticket && !s.f.ticket.dropped ? s.f.ticket : null;
      if (ticket && now() - Number(ticket.mintedAt || 0) > TICKET_MAX_AGE_MS) {
        await dropKey(authorization, t, ticket.storageKey);
        ticket = null;
      }
      if (!ticket) {
        const r = await invoke('document-upload-url', { method: 'POST', query: queryFor(t),
          body: Object.assign({ filename: s.req.file.filedName, sizeBytes: s.req.file.sizeBytes }, t.projectId ? { projectId: t.projectId } : {},
            isPoTarget(t) ? { poId: t.poId } : {}),
          authorization });
        if (r.status !== 200 || !r.body || !r.body.storageKey) throw stopFor(r, 'ticket', s.it.seq);
        ticket = { documentId: r.body.documentId, storageKey: r.body.storageKey, uploadUrl: r.body.uploadUrl,
          contentType: r.body.contentType, maxBytes: Number(r.body.maxBytes) || null, mintedAt: now() };
        await patch(s, { phase: 'ticketed', ticket });
      }
      // The bytes, read as this login, checked against what the library recorded.
      let buf;
      try { buf = await readBytes(sql, authz, s.req.file.libraryId, Number(s.req.partCount) || 1); } catch (err) {
        if (err instanceof library.LibraryError && err.status === 404) throw new Stop('refused', SAYS.gone, { stage: 'read', seq: s.it.seq });
        if (err instanceof library.LibraryError) throw new Stop('refused', err.message, { stage: 'read', seq: s.it.seq });
        throw new Stop('interrupted', 'The file could not be read just now. Confirm again to carry on.', { stage: 'read', error: err.message });
      }
      const got = crypto.createHash('sha256').update(buf).digest('hex');
      if (buf.length !== Number(s.req.file.sizeBytes) || got !== s.req.file.sha256) {
        throw new Stop('refused', `${s.req.file.filedName} did not read back whole from the library, so it was not filed.`, { stage: 'check', seq: s.it.seq, length: buf.length });
      }
      const kind = docText.detectType(buf, s.src && s.src.meta && s.src.meta.filename ? s.src.meta.filename : s.req.file.filedName);
      if (kind.error) throw new Stop('refused', String(kind.error), { stage: 'type', seq: s.it.seq });
      if (bareType(kind.contentType) !== bareType(s.req.file.contentType)) {
        throw new Stop('refused', `${s.req.file.filedName} is not the type of file the card showed, so it was not filed.`, { stage: 'type', seq: s.it.seq });
      }
      if (ticket.maxBytes && buf.length > ticket.maxBytes) {
        throw new Stop('refused', `That file is ${mb(buf.length)} MB. The limit is ${Math.round(ticket.maxBytes / 1048576)} MB.`, { stage: 'size', seq: s.it.seq });
      }
      // The copy: the same step the browser takes, to the ticket's own presigned URL.
      const putMs = Math.max(1000, Math.min(PUT_MAX_MS, left() - reserveB(todo.length)));
      let put;
      try {
        put = await fetch(ticket.uploadUrl, { method: 'PUT', body: buf, headers: { 'Content-Type': ticket.contentType || s.req.file.contentType },
          signal: AbortSignal.timeout(putMs) });
      } catch (err) {
        throw new Stop('interrupted', 'The file could not be stored just now. Confirm again to carry on.', { stage: 'put', error: err.message });
      }
      if (!put.ok) throw new Stop('interrupted', 'The file could not be stored just now. Confirm again to carry on.', { stage: 'put', status: put.status });
      const head = await storage.headObject(ticket.storageKey, { timeoutMs: HEAD_MS });
      if (!head.exists || Number(head.size) !== buf.length) {
        throw new Stop('interrupted', 'The stored file could not be checked just now. Confirm again to carry on.', { stage: 'head' });
      }
      await patch(s, { phase: 'copied', sizeBytes: buf.length, sha256: got });
    }

    // 5. Phase B: the registers, back to back, inside the reserve.
    if (left() < reserveB(todo.length)) {
      throw new Stop('interrupted', `All files are copied. Confirm again to finish filing.`, { stage: 'budget-b' });
    }
    // A read-only re-check, then the order's folder from the seed's answer, as attachToPO picks it.
    const why = todo.length ? await targetStale(sql, authorization, row, t) : null;
    if (why) throw new Stop('stale', why, { stage: 'recheck' });
    let poFolderId = null;
    if (todo.length && isPoTarget(t)) {
      const r = await invoke('documents', { method: 'PUT', query: queryFor(t), body: {}, authorization, mathis: { actionId: row.id } });
      if (r.status !== 200 || !r.body) throw stopFor(r, 'seed');
      const folders = Array.isArray(r.body.folders) ? r.body.folders : [];
      const pick = folders.find(f => f.slug === `po-${t.poId}`)
        || folders.find(f => f.slug === (t.projectId ? 'purchase-orders' : 'unassigned-pos'))
        || folders[0];
      if (!pick) throw new Stop('refused', 'The order\'s folder in Documents could not be found.', { stage: 'seed' });
      poFolderId = String(pick.id);
    }
    for (const s of todo) {
      if (left() < REGISTER_MIN_MS) throw new Stop('interrupted', filedSoFar(registered().length, states.length), { stage: 'budget-register' });
      const folderId = t.type === 'folder' ? String(s.f.folderId || t.folderId) : t.type === 'safety' ? null : poFolderId;
      // docs8 B: the Safety Center registers a post in its own table, with
      // the title and week the user typed or pressed.
      const handler = t.type === 'safety' ? 'safety-documents' : 'documents';
      const body = t.type === 'safety' ? {
        documentId: s.f.ticket.documentId, filename: s.req.file.filedName, storageKey: s.f.ticket.storageKey,
        title: s.req.title, weekOf: s.req.weekOf,
      } : {
        documentId: s.f.ticket.documentId, filename: s.req.file.filedName, storageKey: s.f.ticket.storageKey,
        sizeBytes: s.req.file.sizeBytes, folderId,
        ...(t.type !== 'folder' ? { poId: t.poId, poNumber: t.poNumber || undefined } : {}),
        ...(t.type === 'po_line' ? { poLineId: t.lineId } : {}),
        ...(s.req.note ? { note: s.req.note } : {}),
      };
      let r;
      try {
        r = await invoke(handler, { method: 'POST', query: t.type === 'safety' ? {} : queryFor(t), body, authorization, mathis: { actionId: row.id } });
      } catch (err) {
        throw new Stop('interrupted', filedSoFar(registered().length, states.length), { stage: 'register', error: err.message });
      }
      const err = r.body && r.body.error ? String(r.body.error) : '';
      if (r.status === 200 || r.status === 201 || (r.status === 409 && /already registered/i.test(err))) {
        const l = await fileLanded(sql, row, s.it, s.f.ticket.documentId, Object.assign({}, s.f, { folderId }));
        if (!l.landed) throw new Stop('permanent', `${s.req.file.filedName} is registered but not with all of its links. An administrator can re-file it.`, { stage: 'register', status: r.status, half: true });
        await patch(s, { phase: 'registered', documentId: s.f.ticket.documentId, folderId, afterPrint: l.print, uploadedAt: isoText(l.doc.uploaded_at) }, 'done');
        await store.log(sql, { companyCode: row.company_code, actionId: row.id, seq: s.it.seq, event: 'filed', userId: authz.userId,
          username: authz.username, division: row.division, detail: { size: Number(s.req.file.sizeBytes), libraryId: s.req.file.libraryId,
            sha256: s.req.file.sha256, documentId: s.f.ticket.documentId, storageKey: s.f.ticket.storageKey, target: t, status: r.status } });
        continue;
      }
      if (r.status === 409 && /no uploaded file/i.test(err)) {
        // The stored copy is gone: the next attempt copies it again.
        await patch(s, { phase: 'ticketed' });
        throw new Stop('interrupted', filedSoFar(registered().length, states.length), { stage: 'register', status: r.status });
      }
      if (r.status >= 500) {
        throw new Stop('interrupted', filedSoFar(registered().length, states.length), { stage: 'register', status: r.status });
      }
      throw new Stop('permanent', err ? `${s.req.file.filedName} could not be filed. ${reasonSentence(err)}` : `${s.req.file.filedName} could not be filed (status ${r.status}).`,
        { stage: 'register', status: r.status, error: err, seq: s.it.seq });
    }
  } catch (e) {
    if (!(e instanceof Stop)) {
      console.error('[mathis-files] run failed:', e.message);
      return interrupted('The last attempt did not finish. Confirm again, or cancel.', { stage: 'error', error: e.message });
    }
    if (e.kind === 'interrupted') return interrupted(e.message, e.detail);
    if (e.kind === 'stale') {
      await dropAll();
      if (!registered().length) {
        const staleRow = await finishFiles(sql, row, authz, { status: 'stale', message: `${e.message} Nothing was filed.`, event: 'stale', detail: e.detail });
        const next = await rebuildFiles(sql, authz, authorization, row, states);
        return answer('stale', staleRow, row, authz, next ? { next: __clientCard.clientCard(next, authz), error: 'Changed' } : { error: 'Changed' });
      }
      const saved = await partial(`${e.message} A new card files the rest.`, e.detail);
      const next = await rebuildFiles(sql, authz, authorization, row, states.filter(s => s.f.phase !== 'registered'));
      return answer('partial', saved, row, authz, next ? { next: __clientCard.clientCard(next, authz) } : {});
    }
    if (e.kind === 'permanent' && registered().length) return compensate(sql, authz, authorization, row, states, e, { dropAll, partial });
    return refusedAll(e.message, e.detail);
  }

  // 6. Done.
  const fresh = await store.getItems(sql, row.id);
  const saved = await finishDone(sql, row, authz, fresh);
  return answer('done', saved, row, authz);
}

/** A handler's refusal as a Stop: 5xx passing, anything else permanent. */
function stopFor(r, stage, seq) {
  const err = r && r.body && r.body.error ? String(r.body.error) : '';
  if (!r || r.status >= 500) {
    if (r && r.status === 503 && /storage is not configured/i.test(err)) return new Stop('refused', SAYS.storage, { stage, status: r.status });
    return new Stop('interrupted', 'The vault could not be reached just now. Confirm again to carry on.', { stage, status: r && r.status });
  }
  return new Stop('refused', err || 'The vault refused it.', { stage, status: r.status, seq });
}

/** Has the target moved since the card? A sentence, or null. */
async function targetStale(sql, authorization, row, t) {
  // The Safety Center is one place that does not move (docs8 B).
  if (t.type === 'safety') return null;
  if (t.type === 'folder') {
    // The job, on the page's live job list as this login reads it now: an
    // archived or deleted job's Documents are never seeded or filed into.
    if (t.projectId) {
      const c = await R.loadCatalog(authorization);
      if (c.error) throw new Stop('interrupted', 'The job list could not be read, so nothing more was filed. Confirm again, or cancel.', { stage: 'jobs' });
      const projects = (c.divisions && c.divisions[t.division] && c.divisions[t.division].projects) || [];
      if (!projects.some(p => p && String(p.id) === String(t.projectId))) {
        return `That job is no longer on ${policy.divisionLabel(t.division)}'s job list (archived or deleted), so its Documents are not open.`;
      }
    }
    const id = t.folderId;
    if (!id) return null;
    const r = await sql`SELECT id, name, parent_id, project_id FROM project_folders
      WHERE id = ${String(id)} AND company_code = ${row.company_code} AND division = ${t.division}`;
    const f = (r || [])[0];
    if (!f) return `The ${t.folderName} folder is no longer there.`;
    if (f.name !== t.folderName || String(f.parent_id || '') !== String(t.parentId || '') || String(f.project_id || '') !== String(t.projectId || '')) {
      return `The ${t.folderName} folder changed since this card was made.`;
    }
    return null;
  }
  const l = await R.loadList(authorization, t.division);
  if (l.error) throw new Stop('interrupted', 'The order list could not be read, so nothing more was filed. Confirm again, or cancel.', { stage: 'list' });
  const order = l.list.find(o => o && String(o.id) === String(t.poId));
  if (!order) return `${t.poNumber || 'The order'} is no longer on the list.`;
  if (String(order.project_id || '') !== String(t.projectId || '') || txt(order.po_number) !== txt(t.poNumber)) {
    return `${t.poNumber || 'The order'} changed since this card was made${String(order.project_id || '') !== String(t.projectId || '') ? ' (it moved to another job)' : ''}.`;
  }
  if (t.type === 'po_line') {
    const line = poLineDocs.findLine(order, t.lineId);
    if (!line) return `That delivery is no longer on ${t.poNumber || 'the order'}.`;
  }
  return null;
}

/**
 * A permanent refusal after some files were registered (section 4): each file
 * this card registered goes to the trash, newest first, as the user; the
 * unregistered keys are dropped. A trash that fails ends the card partial.
 */
async function compensate(sql, authz, authorization, row, states, e, { dropAll, partial }) {
  const done = states.filter(s => s.f.phase === 'registered').reverse();
  const trashed = []; const withJob = []; const kept = [];
  for (const s of done) {
    const l = await fileLanded(sql, row, s.it, s.f.documentId, s.f);
    if (l.deleted || !l.exists) { withJob.push(s); continue; }
    let r;
    try { r = await invoke(row.kind === SAFETY_KIND ? 'safety-documents' : 'documents', { method: 'DELETE', query: row.kind === SAFETY_KIND ? { id: String(s.f.documentId) } : { division: row.division, id: String(s.f.documentId) }, authorization, mathis: { actionId: row.id } }); }
    catch { r = { status: 0 }; }
    if (r.status === 200) { trashed.push(s); await store.patchItem(sql, row.id, s.it.seq, { status: 'compensated', file: { phase: 'trashed' } }); s.f.phase = 'trashed'; }
    else kept.push(s);
  }
  await dropAll();
  await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'compensated', userId: authz.userId, username: authz.username,
    division: row.division, detail: { trashed: trashed.map(s => s.f.documentId), withJob: withJob.map(s => s.f.documentId), kept: kept.map(s => s.f.documentId), why: e.detail } });
  if (kept.length) {
    const saved = await partial(`${e.message} The files already filed could not all be moved to the trash.`, { compensation: 'failed' });
    return answer('partial', saved, row, authz, { error: e.message, retryUndo: true });
  }
  const lines = trashed.map(s => `${s.req.file.filedName} was filed and then moved to the trash (restorable for ${TRASH_DAYS} days)`)
    .concat(withJob.map(s => `${s.req.file.filedName} went to the trash with the job`));
  const saved = await finishFiles(sql, row, authz, { status: 'refused', message: `Nothing is filed: ${e.message}`, lines, event: 'refused', detail: e.detail });
  return answer('refused', saved, row, authz, { error: e.message });
}

// ── Cancel, settle and sweep (3.6) ──────────────────────────────────────────

/**
 * Cancel an interrupted file card. The card is claimed first (interrupted to
 * releasing), so no confirm can run under it; then each saved document id is
 * judged from the database, unregistered keys are dropped through the ticket
 * handler's DELETE (a 409 there means the register landed), and registered
 * files go to the trash where this login has a take-back, else the card ends
 * partial with the exact list.
 */
async function cancelFiles({ sql, authz, authorization }, row, threadId) {
  const co = authz.companyCode;
  const claimed = await store.claimRelease(sql, { id: row.id, companyCode: co, userId: authz.userId, threadId });
  const clientCard = (r, a) => __clientCard.clientCard(r, a);
  if (!claimed) {
    const now = await store.getAction(sql, { id: row.id, companyCode: co, userId: authz.userId });
    const st = now && now.status;
    if (st === 'cancelled') return { status: 200, body: { ok: true, card: clientCard(now, authz) } };
    return { status: 409, body: { ok: false, error: 'This card can no longer be cancelled.', card: clientCard(now || row, authz) } };
  }
  const items = await store.getItems(sql, claimed.id);
  const states = items.map(it => ({ it, f: fileOf(it), req: reqOf(it) }));
  for (const s of states) {
    const docId = s.f.documentId || (s.f.ticket && s.f.ticket.documentId);
    if (!docId) continue;
    const l = await fileLanded(sql, claimed, s.it, docId);
    // Landed with its links: filed. Saved with no link (a register cut off):
    // 'half', taken back the same way, never called filed.
    if (l.exists && !l.deleted) { s.f.phase = l.landed ? 'registered' : 'half'; s.f.documentId = docId; continue; }
    if (s.f.ticket && s.f.ticket.storageKey && !s.f.ticket.dropped) {
      const out = await dropKey(authorization, s.req.target, s.f.ticket.storageKey);
      if (out === 'dropped') { await store.patchItem(sql, claimed.id, s.it.seq, { file: { phase: 'dropped', ticket: Object.assign({}, s.f.ticket, { dropped: true }) } }); s.f.phase = 'dropped'; }
      else if (out === 'claimed') {
        const again = await fileLanded(sql, claimed, s.it, docId);
        if (again.exists && !again.deleted) { s.f.phase = again.landed ? 'registered' : 'half'; s.f.documentId = docId; }
      }
    }
  }
  const filed = states.filter(s => s.f.phase === 'registered' || s.f.phase === 'half').reverse();
  const trashed = []; const kept = [];
  for (const s of filed) {
    // docs8 B: a Safety Center post is taken back by archiving it, as its supervisor.
    const safety = claimed.kind === SAFETY_KIND;
    const ok = safety ? policy.fileAllowed(authz, SAFETY_KIND, 'safety') : policy.fileAllowed(authz, 'docs.trash', claimed.division, { own: true, recent: true });
    let r = { status: 0 };
    if (ok.ok) {
      try {
        r = await invoke(safety ? 'safety-documents' : 'documents', { method: 'DELETE',
          query: safety ? { id: String(s.f.documentId) } : { division: claimed.division, id: String(s.f.documentId) }, authorization, mathis: { actionId: claimed.id } });
      } catch { r = { status: 0 }; }
    }
    if (r.status === 200) { trashed.push(s); s.f.phase = 'trashed'; await store.patchItem(sql, claimed.id, s.it.seq, { status: 'compensated', file: { phase: 'trashed' } }); }
    else kept.push(s);
  }
  if (kept.length) {
    const keptFiled = kept.filter(s => s.f.phase === 'registered').length;
    const parts = filedParts(claimed, states);
    const saved = await finishFiles(sql, claimed, authz, { status: keptFiled ? 'partial' : 'cancelled', fromStatus: 'releasing',
      message: keptFiled
        ? `Cancelled, but ${plural(keptFiled, 'file was', 'files were')} already filed and could not be moved to the trash.`
        : 'Cancelled. Nothing is filed, but a file was saved without its links and could not be moved to the trash.',
      lines: partialLines(claimed, states), files: parts.files, links: parts.links, touched: parts.touched || undefined,
      event: keptFiled ? 'partial' : 'cancelled', detail: { kept: kept.map(s => s.f.documentId), trashed: trashed.map(s => s.f.documentId) } });
    return { status: 409, body: { ok: false, error: 'Some files were already filed.', card: clientCard(saved, authz) } };
  }
  const message = trashed.length
    ? `Cancelled. Nothing is filed: the ${plural(trashed.length, 'file', 'files')} filed before ${trashed.length === 1 ? 'was' : 'were'} moved to the trash.`
    : 'Cancelled. Nothing was filed.';
  const saved = await finishFiles(sql, claimed, authz, { status: 'cancelled', fromStatus: 'releasing', message, event: 'cancelled',
    detail: { trashed: trashed.map(s => s.f.documentId) } });
  return { status: 200, body: { ok: true, card: clientCard(saved, authz) } };
}

/**
 * Settle a file card left executing (readOne, readThread, the turn start, the
 * sweep): done ONLY when every file landed with its links, else interrupted
 * with the count. The PO-only landed() is never asked about a file.
 */
async function settleFileRow(sql, row, actor) {
  const items = await store.getItems(sql, row.id);
  if (!items.length) return row;
  const who = actor && actor.companyCode ? actor : { userId: null, username: 'mathis-sweep', companyCode: row.company_code };
  const from = row.status;
  if (registry.TAKEBACK_KINDS.includes(row.kind)) {
    const it = items[0];
    const req = reqOf(it);
    const doc = await readDoc(sql, row, row.division, req.documentId);
    const landedTb = row.kind === 'docs.trash' ? Boolean(doc && doc.deleted_at) : Boolean(doc && !doc.po_ids.includes(String(req.poId)));
    if (landedTb) {
      const saved = await finishFiles(sql, row, who, { status: 'done', message: takeBackDone(row, req), fromStatus: from, event: 'settled_done' });
      return saved;
    }
  } else {
    let n = 0;
    for (const it of items) {
      const f = fileOf(it);
      const docId = f.documentId || (f.ticket && f.ticket.documentId);
      if (!docId) continue;
      let l;
      try { l = await fileLanded(sql, row, it, docId); } catch (err) {
        console.error('[mathis-files] stuck check failed:', err.message);
        return row;
      }
      if (l.landed) {
        n++;
        if (f.phase !== 'registered') await store.patchItem(sql, row.id, it.seq, { status: 'done', file: { phase: 'registered', documentId: docId, afterPrint: l.print, uploadedAt: isoText(l.doc.uploaded_at) } });
      }
    }
    if (n === items.length) {
      const fresh = await store.getItems(sql, row.id);
      return finishDone(sql, row, who, fresh, { fromStatus: from, event: 'settled_done' });
    }
    if (from !== 'executing') return row;
    const fresh = await store.getItems(sql, row.id);
    const card = interruptedCard(row, fresh.map(it => ({ it, f: fileOf(it), req: reqOf(it) })),
      n ? `${n} of ${items.length} files were filed before the last attempt stopped. Confirm again to finish, or cancel.`
        : 'The last attempt did not finish. Nothing is filed yet. Confirm again, or cancel.');
    const saved = await store.setState(sql, row.id, { status: 'interrupted', card, fromStatus: 'executing' });
    await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'interrupted', userId: who.userId, username: who.username, division: row.division, detail: { registered: n } });
    return saved || row;
  }
  if (from !== 'executing') return row;
  const card = Object.assign({}, row.card, { status: 'interrupted' });
  card.result = { ok: false, message: 'The last attempt did not finish. Confirm again, or cancel.', lines: [], undo: { offered: false, note: '' } };
  const saved = await store.setState(sql, row.id, { status: 'interrupted', card, fromStatus: 'executing' });
  await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'interrupted', userId: who.userId, username: who.username, division: row.division });
  return saved || row;
}

/**
 * The sweep's clean-up of a file card it claimed (interrupted for an hour, or
 * a clean-up that died): no sign-in, so registered files are kept and listed,
 * and every unclaimed key this card minted is deleted from storage after the
 * same check the ticket handler's DELETE makes.
 */
async function sweepFileRow(sql, row) {
  const items = await store.getItems(sql, row.id);
  const who = { userId: null, username: 'mathis-sweep' };
  const states = items.map(it => ({ it, f: fileOf(it), req: reqOf(it) }));
  let dropped = 0;
  for (const s of states) {
    const docId = s.f.documentId || (s.f.ticket && s.f.ticket.documentId);
    if (docId) {
      const l = await fileLanded(sql, row, s.it, docId);
      // Filed only with its links; a row with none (a register cut off) is
      // kept and named as saved but not filed.
      if (l.exists && !l.deleted) { s.f.phase = l.landed ? 'registered' : 'half'; s.f.documentId = docId; continue; }
    }
    const key = s.f.ticket && s.f.ticket.storageKey;
    if (!key || s.f.ticket.dropped) continue;
    if (!key.startsWith(`${row.company_code}/${row.division}/`) || key.includes('..')) continue;
    const claimedRows = await sql`SELECT id FROM project_documents WHERE storage_key = ${key} LIMIT 1`;
    if (claimedRows.length || await require('../safety').safetyKeyClaimed(sql, key)) continue;
    if (await storage.deleteObject(key)) {
      dropped++;
      await store.patchItem(sql, row.id, s.it.seq, { file: { phase: 'dropped', ticket: Object.assign({}, s.f.ticket, { dropped: true }) } });
    }
  }
  const filed = states.filter(s => s.f.phase === 'registered');
  const half = states.filter(s => s.f.phase === 'half');
  const status = filed.length ? 'partial' : 'cancelled';
  const message = filed.length
    ? `The interrupted card was cleaned up after an hour with no answer. ${plural(filed.length, 'file was', 'files were')} already filed and ${filed.length === 1 ? 'stays' : 'stay'}; the rest were not filed.`
    : 'The interrupted card was cleaned up after an hour with no answer. Nothing was filed.';
  const parts = filedParts(row, states);
  await finishFiles(sql, row, who, { status, fromStatus: 'releasing', message, lines: filed.length || half.length ? partialLines(row, states) : [],
    files: parts.files, links: parts.links, touched: parts.touched || undefined,
    event: 'released', detail: { dropped, registered: filed.map(s => s.f.documentId), half: half.map(s => s.f.documentId) } });
  return { dropped };
}

// ── Taking a file back (3.1 "Taking it back") ───────────────────────────────

function takeBackDone(row, req) {
  return row.kind === 'docs.trash'
    ? `${req.filedName} is in the trash. An administrator can restore it for ${TRASH_DAYS} days.`
    : `${req.filedName} is off ${req.poNumber || 'the order'}. It stays in Documents.`;
}

/**
 * POST op undo on a done (or partial) file card: a new card for one filed
 * file, mode 'trash' (a delete card: the file name typed) or 'unlink' ("Take
 * off the order"). Offered for 24 hours, only while the file still matches
 * its after-fingerprint, only at the level the reader holds now.
 */
async function takeBack({ sql, authz, authorization }, row, { threadId, seq, mode }) {
  const clientCard = (r, a) => __clientCard.clientCard(r, a);
  const refuse = (status, error) => ({ status, body: { ok: false, error, card: clientCard(row, authz) } });
  if (!registry.FILING_KINDS.includes(row.kind) || !['done', 'partial'].includes(row.status)) return refuse(409, 'There is nothing to undo on this card.');
  if (!row.finished_at || Date.now() - Date.parse(row.finished_at) > store.UNDO_MS) return refuse(409, 'Undo was offered for 24 hours, and that time is up.');
  // docs8 B: a Safety Center post is undone by the Safety Center's own
  // archive card (red, its title typed), never a trash take-back.
  if (row.kind === SAFETY_KIND) return safetyUndo({ sql, authz, authorization }, row, { threadId, refuse });
  const items = await store.getItems(sql, row.id);
  const it = items.length === 1 && seq == null ? items[0] : items.find(x => Number(x.seq) === Number(seq));
  if (!it) return refuse(400, 'Say which file to take back.');
  const f = fileOf(it);
  const req = reqOf(it);
  const t = req.target || {};
  if (f.phase !== 'registered' || !f.documentId) return refuse(409, 'That file was not filed by this card.');
  const m = mode === 'unlink' ? 'unlink' : 'trash';
  if (m === 'unlink' && t.type === 'folder') return refuse(409, 'A file in Documents has no order to take it off.');
  const doc = await readDoc(sql, row, row.division, f.documentId);
  if (!doc || doc.deleted_at) return refuse(409, 'That file is no longer in Documents, so there is nothing to undo.');
  if (afterPrintOf(doc) !== f.afterPrint) return refuse(409, `${req.file.filedName} changed since (renamed, re-filed or linked again), so Undo is no longer offered. Ask for the change you want instead.`);
  const own = Boolean(doc.uploaded_by && doc.uploaded_by === authz.username);
  const recent = Date.now() - Date.parse(doc.uploaded_at) < store.UNDO_MS;
  const kind = m === 'trash' ? 'docs.trash' : 'po.attach.unlink';
  const ok = policy.fileAllowed(authz, kind, row.division, { own, recent });
  if (!ok.ok) return refuse(403, ok.reason);
  const actionId = store.newActionId();
  const b = new preview.Build({ sql, authz, authorization, threadId, turnId: null, actionId, message: `Undo: ${row.card && row.card.title}`,
    chain: [], today: new Date().toISOString().slice(0, 10), attachments: [] });
  const name = req.file.filedName;
  const where = placeText(row, req);
  const card = preview.baseCard(b, { kind, division: row.division, title: m === 'trash' ? `Undo: move ${name} to the trash` : `Take ${name} off ${t.poNumber || 'the order'}`, record: name });
  card.blocks = [{ heading: name, rows: [preview.row('file', 'File', name), ...(t.poNumber ? [preview.row('po_number', 'Order', t.poNumber)] : []),
    ...(t.type === 'folder' ? [preview.row('folder', 'Folder', t.folderName)] : [])] }];
  if (m === 'trash') {
    preview.section(card, 'afterwards', 'Afterwards', [`${name} leaves ${where} and goes to the trash`, `An administrator can restore it for ${TRASH_DAYS} days`,
      ...(t.type !== 'folder' ? ['An empty order folder this card made stays, as the page leaves it'] : [])]);
    card.confirm = { label: 'Move to trash', typed: name, prompt: `Type ${name} to move it to the trash` };
  } else {
    preview.section(card, 'afterwards', 'Afterwards', [`${name} comes off ${t.poNumber || 'the order'}${t.type === 'po_line' ? ' and its delivery' : ''}`,
      `It stays in ${t.poNumber || 'the order'}'s folder in Documents, and in any cost-code folder`]);
  }
  card.undoOf = row.id;
  const items2 = [{ kind, division: row.division, recordId: String(f.documentId), basePrint: f.afterPrint, before: null, after: null,
    request: { documentId: String(f.documentId), filedName: name, poId: t.poId || null, poNumber: t.poNumber || null, target: t,
      confirmText: m === 'trash' ? name : undefined, fromAction: row.id, fromSeq: it.seq } }];
  const saved = await store.saveForTurn(sql, { id: actionId, companyCode: authz.companyCode, userId: authz.userId, username: authz.username,
    threadId, turnId: null, sourceText: `Undo of ${row.id}`, kind, verb: registry.VERB[kind], division: row.division, status: 'proposed',
    card, undoOf: row.id }, items2);
  if (!saved.row) return refuse(503, 'The undo card could not be saved.');
  await afterNewCard(sql, authz, saved.row, { kind, division: row.division, record: name, items: items2 });
  return { status: 200, body: { ok: true, card: clientCard(saved.row, authz) } };
}

/** Confirm of a take-back card: the page's own DELETE (trash) or PATCH removePoId, as the user. */
async function runTakeBack(sql, authz, authorization, row, items) {
  const it = items[0];
  const req = reqOf(it);
  const t = req.target || {};
  const doc = await readDoc(sql, row, row.division, req.documentId);
  const own = Boolean(doc && doc.uploaded_by && doc.uploaded_by === authz.username);
  const recent = Boolean(doc && Date.now() - Date.parse(doc.uploaded_at) < store.UNDO_MS);
  const ok = policy.fileAllowed(authz, row.kind, row.division, { own, recent });
  const refuse = async (message, event) => {
    const saved = await finishFiles(sql, row, authz, { status: event === 'stale' ? 'stale' : 'refused', message, event: event || 'refused' });
    return answer(event === 'stale' ? 'stale' : 'refused', saved, row, authz, { error: message });
  };
  if (!ok.ok) return refuse(ok.reason);
  if (!doc || doc.deleted_at) return refuse(`${req.filedName} is no longer in Documents. Nothing was changed.`, 'stale');
  if (afterPrintOf(doc) !== it.base_print) return refuse(`${req.filedName} changed since this card was made. Nothing was changed.`, 'stale');
  const call = row.kind === 'docs.trash'
    ? { method: 'DELETE', query: { division: row.division, id: req.documentId }, body: {} }
    : { method: 'PATCH', query: { division: row.division, id: req.documentId }, body: { removePoId: req.poId } };
  let r;
  try { r = await invoke('documents', Object.assign(call, { authorization, mathis: { actionId: row.id } })); }
  catch (err) { r = { status: 500, body: { error: err.message } }; }
  if (r.status !== 200) {
    if (r.status >= 500) {
      const card = Object.assign({}, row.card, { status: 'interrupted' });
      card.result = { ok: false, message: 'The last attempt did not finish. Confirm again, or cancel.', lines: [], undo: { offered: false, note: '' } };
      const saved = await store.setState(sql, row.id, { status: 'interrupted', card, fromStatus: 'executing' });
      return answer('interrupted', saved, row, authz);
    }
    return refuse(String((r.body && r.body.error) || 'The vault refused it.'));
  }
  const touched = { kind: 'doc', divisions: [row.division], ids: t.poId ? [String(t.poId)] : [], poIds: t.poId ? [String(t.poId)] : [],
    poLineIds: t.type === 'po_line' ? [poLineDocs.poLineTarget(t.poId, t.lineId)] : [], projectIds: t.projectId ? [String(t.projectId)] : [],
    documentIds: [String(req.documentId)] };
  const saved = await finishFiles(sql, row, authz, { status: 'done', message: takeBackDone(row, req), touched, event: 'executed',
    detail: { documentId: req.documentId, call: call.method, status: r.status } });
  return answer('done', saved, row, authz);
}

// ── Who sees what (3.7) ─────────────────────────────────────────────────────

/**
 * A file card as a reader other than its asker sees it (the division change
 * log): a filed file by its filed name (it is now in a vault the reader
 * holds); every file not filed only as "a file from <owner>'s Mathis
 * library", with no name, type or size. The "Not included" list goes too.
 */
function redactCard(card, row) {
  if (!card || typeof card !== 'object') return card;
  const out = Object.assign({}, card);
  const owner = txt(row.username) || 'its asker';
  const mask = `a file from ${owner}'s Mathis library`;
  out.files = (Array.isArray(card.files) ? card.files : []).map(f => (f && f.filed
    ? { seq: f.seq, filedName: f.filedName, filed: true }
    : { seq: f && f.seq, filedName: mask, filed: false }));
  out.notIncluded = [];
  // The asker's typed words can name a file that was never filed ("attach my
  // Hale letter"): only a card that filed everything it was asked keeps them.
  const allFiled = row.status === 'done' && out.files.every(f => f.filed) && !(Array.isArray(card.notIncluded) && card.notIncluded.length);
  if (!allFiled) out.request = `A filing request from ${owner}`;
  out.sections = (card.sections || []).filter(s => s && s.key !== 'not_included');
  // A block row that names a file (docs8 B: the Safety Center card's File)
  // says the name only once the file is filed; a Safety Center card that
  // posted nothing keeps its title (often the file's own name) to its asker.
  const posted = out.files.some(f => f.filed);
  const hideTitle = row.kind === SAFETY_KIND && !posted;
  out.blocks = (Array.isArray(card.blocks) ? card.blocks : []).map(bl => Object.assign({}, bl, { rows: (bl.rows || []).map(r => {
    if (r && r.key === 'file' && !allFiled) return Object.assign({}, r, { after: mask, before: undefined });
    if (r && r.key === 'title' && hideTitle) return Object.assign({}, r, { after: `A title typed by ${owner}`, before: undefined });
    return r;
  }) }));
  if (hideTitle) {
    out.title = `Post a document from ${owner}'s Mathis library to the Safety Center`;
    out.record = 'A Safety Center document';
  }
  out.notes = [];
  out.warnings = [];
  out.ack = null;
  if (card.result) {
    const r = Object.assign({}, card.result);
    const filedNames = new Set(out.files.filter(f => f.filed).map(f => f.filedName));
    r.lines = (r.lines || []).filter(l => [...filedNames].some(n => txt(l).startsWith(n)));
    if (Array.isArray(r.files)) r.files = r.files.map(f => (f && f.filed ? { seq: f.seq, name: f.name, filed: true, documentId: f.documentId } : { seq: f && f.seq, name: mask, filed: false }));
    // Any other ending can name, size or describe a file that was not
    // filed (a refusal's reason): only the filed names are said.
    if (row.status !== 'done') {
      r.message = filedNames.size
        ? `Filed: ${[...filedNames].join(', ')}. The rest ${out.files.length - filedNames.size === 1 ? 'was' : 'were'} not filed.`
        : 'Nothing was filed.';
    }
    r.undo = { offered: false, note: '' };
    out.result = r;
  }
  return out;
}

/**
 * A file card as `authz` reads it, before the tier filter: redacted for any
 * reader but its asker; for the asker, a done card's take-back offers worked
 * out again for the level they hold now and the time left.
 */
function viewFor(card, row, authz) {
  if (!card || !row) return card;
  if (!authz || Number(authz.userId) !== Number(row.user_id) || String(authz.companyCode || '').toUpperCase() !== String(row.company_code || '').toUpperCase()) {
    return redactCard(card, row);
  }
  if (!registry.FILING_KINDS.includes(row.kind) || !card.result || !Array.isArray(card.result.files)) return card;
  // Take-backs exist only on a finished card (done or part filed).
  if (!['done', 'partial'].includes(row.status)) return card;
  const t = card._target || {};
  const expired = !row.finished_at || Date.now() - Date.parse(row.finished_at) > store.UNDO_MS;
  const out = Object.assign({}, card, { result: Object.assign({}, card.result) });
  out.result.files = card.result.files.map(f => {
    if (!f || !f.filed) return f;
    if (expired) return Object.assign({}, f, { trash: { offered: false, note: 'Undo was offered for 24 hours, and that time is up.' }, unlink: { offered: false, note: '' } });
    const o = row.kind === SAFETY_KIND ? safetyOffers(authz, row.finished_at) : offersFor(authz, row, { target: t }, row.finished_at, f.uploadedAt);
    return Object.assign({}, f, o);
  });
  return out;
}

/**
 * The stored keys a card's file items minted that no document claims, dropped
 * (G0: a composite card that made no order). With a sign-in, through the
 * ticket handler's own DELETE (dropKey); without one (the sweep, a stuck
 * card settled), deleted from storage after the same check that handler
 * makes. A registered file is never touched. → the number dropped.
 */
async function dropMintedKeys(sql, row, items, authorization) {
  let dropped = 0;
  for (const it of (items || [])) {
    const f = fileOf(it);
    const t = reqOf(it).target;
    const key = f.ticket && f.ticket.storageKey;
    if (!t || !key || f.ticket.dropped || f.phase === 'registered') continue;
    let out = 'failed';
    if (authorization) out = await dropKey(authorization, t, key);
    else if (key.startsWith(`${row.company_code}/${row.division}/`) && !key.includes('..')) {
      const claimedRows = await sql`SELECT id FROM project_documents WHERE storage_key = ${key} LIMIT 1`;
      if (!claimedRows.length && await storage.deleteObject(key)) out = 'dropped';
    }
    if (out === 'dropped') {
      dropped++;
      await store.patchItem(sql, row.id, it.seq, { file: { phase: 'dropped', ticket: Object.assign({}, f.ticket, { dropped: true }) } });
    }
  }
  return dropped;
}

// execute.js's clientCard, without a require cycle: execute sets it at load.
const __clientCard = { clientCard: (row, authz) => (row ? Object.assign({}, row.card, { status: row.status }) : null) };

module.exports = {
  MAX_FILES, MAX_CARD_BYTES, RUN_MS, VAULT_TYPES, SAYS, CLOCK, reserveB,
  buildAttach, buildDocs, resolveFiles, checkFiles, fileProblem, audienceOf, cleanFiledName,
  // docs8 D: a made file into Documents or on an order
  madeAudience, audienceFor,
  placeTyped, poRefTyped,
  run, ackProblem, budgetProblem, fileLanded, finishFiles, cancelFiles, settleFileRow, sweepFileRow, takeBack, redactCard, viewFor,
  readDoc, afterPrintOf, filedSoFar,
  __clientCard,
  earlierIdsFor,
  // T(A)-4 as the owner set it on 26 December: which of the files sent earlier
  whichEarlier, earlierChoices, pickedEarlier, fileIdTyped, namesOther, nameWords,
  // docs8 B: more places for a chat file
  buildSafety, placeSource, placeAudience, placeRoute, libraryOffer, weekFrom, readBytes, withKind, needsMany, fileOf, reqOf,
  NO_SUCH_FILE, LIB_ANSWER, DOCS_ANSWER,
  dropMintedKeys,
  // Lane G (./composite.js): the file half of a card that also makes the order.
  fileRow, fileItems, afterwards, fileOf, reqOf, queryFor, dropKey, readBytes, targetStale, filedParts, stashOf, sourcePrint,
};
