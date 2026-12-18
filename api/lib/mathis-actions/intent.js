'use strict';
/**
 * The intent gate (PLAN 1.10): deterministic code, never the model, decides
 * whether a Mathis turn may be offered the tools that propose a change.
 *
 * Only the text the user typed NOW counts. History, attachments, the page's
 * context hint and record text never do: a document that says "delete
 * PO-0012" while the user asked "summarize this" opens nothing.
 *
 * A turn is a change request when the typed message has
 *   - a change verb (create, add, ... restore, cancel),
 *   - and a record noun (PO, purchase order, order, delivery, invoice,
 *     ticket) or a PO number,
 *   - and does not start as a help question ("how do", "what's", "can I"...).
 * A request phrased as a question to Mathis ("can you make a PO", "could you",
 * "please") still counts.
 *
 * Delete tools also need a delete word (delete, remove, void, erase, get rid
 * of). "Cancel" alone opens the change tool, whose resolver asks "Delete it,
 * or mark it Closed?" and records that question as a needs row that may open
 * the delete tool on the answer.
 *
 * An open needs row (server-written, same user, same thread, unexpired) opens
 * that kind's tools on the next turn whatever the answer says ("the
 * Northfield one"), and its delete tool only when the row is for a delete.
 */

const CHANGE_VERBS = [
  'create', 'add', 'make', 'raise', 'enter', 'record', 'log', 'edit', 'change', 'update', 'set', 'move',
  'rename', 'mark', 'approve', 'close', 'correct', 'fix', 'delete', 'remove', 'void', 'erase', 'undo',
  'restore', 'cancel',
];
// The forms a request is typed in: "create", "creating", "moves", "close".
// Never the past forms ("added", "approved", "closed", "deleted"): those
// describe records ("Which orders were closed last week?", "Who deleted
// PO-0043?") and ask for nothing to change.
const VERB_RE = new RegExp('\\b(?:' + CHANGE_VERBS.map(v => v.replace(/e$/, '')).join('|') + ')(?:e|es|ing|s)?\\b', 'i');
const NOUN_RE = /\b(?:p\.?\s?o\.?s?|purchase[\s-]+orders?|orders?|deliver(?:y|ies)|invoices?|tickets?)\b|\bpo[\s#-]*\d+\b/i;
// A change order is another record (a job's), and "change" there is no verb.
const NOT_OURS_RE = /\bchange[\s-]+orders?\b/gi;
// Questions: about how the screen works, or about the records themselves
// ("who", "which", "did", "show", "how many"...). A request phrased as a
// question to Mathis ("can you", "could you", "would you", "please") is not
// one of these and still counts.
const HELP_RE = /^\s*(?:how\s+do|how\s+can|how\s+to|how\s+does|how\s+many|how\s+much|where\s+do|where\s+can|where\s+is|what\s+is|what's|whats|what\s+are|why|can\s+i|could\s+i|should\s+i|is\s+there|are\s+there|who|who's|whose|which|when|did|does|was|were|has|have|had|show|list)\b/i;
const DELETE_RE = /\b(?:deletes?|deleting|removes?|removing|void(?:s|ing)?|erases?|erasing)\b|\bget\s+rid\s+of\b/i;
const CANCEL_RE = /\bcancel(?:s|l?ing)?\b/i;
const CLOSE_RE = /\b(?:close[sd]?|closing)\b/i;

const DELETE_KINDS = ['po.delete', 'po.delivery.delete'];

// ── The filing gate (PR 1F) ──────────────────────────────────────────────────
// Deterministic, like the change gate: only the typed words and the number of
// files on this turn, never a file's text. A turn is a filing request when it
// is not a help question, has a filing verb, a destination word that is a
// different word from the verb, and a file on this turn or a file word that is
// a third word; and it does not name the library as the place without a vault
// destination. "attach" or "upload" with a file on this turn needs no
// destination: the tool asks where, with buttons.
const FILE_KINDS = ['po.attach', 'po.delivery.attach', 'docs.file'];
// "file" is a verb only when no determiner or question word comes before it.
const FILE_NOT_VERB_BEFORE = new Set(['this', 'that', 'the', 'a', 'an', 'my', 'your', 'which', 'what', 'these', 'those', 'any',
  'each', 'every', 'one', 'our', 'their', 'his', 'her', 'its', 'whose', 'same', 'new', 'old', 'last', 'first', 'next']);
const FILING_VERB_RE = /^(?:attach(?:es|ing)?|upload(?:s|ing)?|files?|filing|put(?:s|ting)?|save[s]?|saving|store[s]?|storing|add(?:s|ing)?)$/;
const DEST_ONE = new Set(['po', 'pos', 'p.o', 'p.o.', 'order', 'orders', 'delivery', 'deliveries', 'ticket', 'tickets', 'invoice', 'invoices',
  'documents', 'docs', 'folder', 'folders', 'contract', 'permits', 'insurance', 'submittals', 'safety', 'photos', 'repairs',
  'closeout', 'office', 'general', 'nonjob']);
const DEST_TWO = ['purchase order', 'purchase orders', 'change orders', 'shop supplies', 'unassigned pos', 'non job'];
const FILE_WORDS = new Set(['file', 'files', 'document', 'documents', 'photo', 'photos', 'picture', 'pictures', 'pic', 'pics',
  'receipt', 'receipts', 'quote', 'quotes', 'scan', 'scans', 'paperwork', 'attachment', 'attachments']);
const LIBRARY_RE = /\blibrary\b|\bmy\s+files\b/i;

function words(message) {
  return textOf(message).toLowerCase().replace(/[\u2018\u2019]/g, "'")
    .split(/[^a-z0-9.'#-]+/).map(w => w.replace(/^['.#-]+|['.,-]+$/g, '').replace(/'s$/, '')).filter(Boolean);
}

/** { filing, help } from the typed words and the number of files on this turn. */
function readFiling(message, fileCount) {
  const t = textOf(message);
  const help = HELP_RE.test(t);
  if (!t || help) return { filing: false, help };
  const w = words(message);
  const verbs = [];
  w.forEach((x, i) => {
    if (!FILING_VERB_RE.test(x)) return;
    if (/^fil(e|es|ing)$/.test(x) && i > 0 && FILE_NOT_VERB_BEFORE.has(w[i - 1])) return;
    verbs.push(i);
  });
  if (!verbs.length) return { filing: false, help };
  const dests = [];
  w.forEach((x, i) => { if (DEST_ONE.has(x) || /^po[#-]?\d+$/.test(x)) dests.push(i); });
  for (let i = 0; i + 1 < w.length; i++) {
    if (DEST_TWO.includes(`${w[i]} ${w[i + 1]}`)) dests.push(i, i + 1);
    if (w[i] === 'po' && /^#?\d+$/.test(w[i + 1])) dests.push(i);
  }
  const fileWords = [];
  w.forEach((x, i) => { if (FILE_WORDS.has(x)) fileWords.push(i); });
  const files = Number(fileCount) || 0;
  const attachVerb = verbs.some(i => /^(attach|upload)/.test(w[i]));
  // The library as the place, with no vault destination but "folder".
  const strongDest = dests.some(i => !['folder', 'folders'].includes(w[i]));
  if (LIBRARY_RE.test(t) && !strongDest) return { filing: false, help };
  let ok = false;
  for (const v of verbs) {
    for (const d of dests) {
      if (d === v) continue;
      if (files > 0 || fileWords.some(f => f !== v && f !== d)) { ok = true; break; }
    }
    if (ok) break;
  }
  if (!ok && attachVerb && files > 0) ok = true;
  return { filing: ok, help };
}

function textOf(message) {
  return String(message == null ? '' : message).replace(/\s+/g, ' ').trim().slice(0, 4000);
}

/** The text the verb and noun tests read: without the phrases that name other records. */
function gateText(message) {
  return textOf(message).replace(NOT_OURS_RE, ' ');
}

/** What the typed words alone say. */
function readIntent(message) {
  const t = textOf(message);
  const g = gateText(message);
  const help = HELP_RE.test(t);
  const verb = VERB_RE.test(g) || DELETE_RE.test(g);
  const noun = NOUN_RE.test(g);
  const change = Boolean(t) && verb && noun && !help;
  const del = change && DELETE_RE.test(t);
  // "cancel PO-0043" with no delete or close word: a change tool is offered,
  // and its resolver asks which of the two was meant.
  const cancelOnly = change && CANCEL_RE.test(t) && !DELETE_RE.test(t) && !CLOSE_RE.test(t);
  return { change, del, cancelOnly, help };
}

/**
 * May this turn be offered change tools, and which?
 *   renders      the widget's claimed capabilities (only 'action' unlocks)
 *   threadOwned  the conversation is this user's own (checked by the server)
 *   shared       a shared or seeded conversation: never any tools
 *   needs        the open needs row for this user and thread, or null
 * Returns { offer, del, kinds } — kinds null means every kind the registry
 * holds; an array means only those (an open needs row with no change words,
 * or one of its own choices sent back).
 */
function gate({ message, renders, threadOwned, shared, needs, fileCount }) {
  const out = gatePO({ message, renders, threadOwned, shared, needs });
  // The filing tools (PR 1F): only for a console that claims 'files' as well,
  // in the user's own conversation, on filing words or an open filing question.
  out.files = false;
  out.fileKinds = null;
  if (!Array.isArray(renders) || !renders.includes('action') || !renders.includes('files') || !threadOwned || shared) return out;
  const open = needs && typeof needs === 'object' && FILE_KINDS.includes(needs.kind) ? needs : null;
  const answer = Boolean(open && isChoiceAnswer(message, open));
  const f = readFiling(message, fileCount);
  out.intent = Object.assign({}, out.intent, { filing: f.filing && !answer });
  if (f.filing && !answer) { out.files = true; return out; }
  if (open) { out.files = true; out.fileKinds = [open.kind]; }
  return out;
}

function gatePO({ message, renders, threadOwned, shared, needs }) {
  const none = { offer: false, del: false, kinds: null, intent: readIntent(message) };
  if (!Array.isArray(renders) || !renders.includes('action')) return none;
  if (!threadOwned || shared) return none;
  const open = needs && typeof needs === 'object' && needs.kind && !FILE_KINDS.includes(needs.kind) ? needs : null;
  // A choice button's text is the server's or a record's (a job's name, an
  // order's title, a person's name), sent as if typed: it answers the open
  // question and is never read for change or delete words of its own.
  const answer = Boolean(open && isChoiceAnswer(message, open));
  const intent = answer ? Object.assign({}, none.intent, { change: false, del: false, cancelOnly: false, choice: true }) : none.intent;
  if (intent.change) {
    return { offer: true, del: intent.del || Boolean(open && openAllowsDelete(open)), kinds: null, intent };
  }
  if (open) {
    const kinds = [open.kind];
    if (openAllowsDelete(open) && !DELETE_KINDS.includes(open.kind)) kinds.push('po.delete');
    return { offer: true, del: openAllowsDelete(open), kinds, intent };
  }
  return Object.assign({}, none, { intent });
}

function choiceText(s) {
  return textOf(s).toLowerCase().replace(/[\s.!?]+$/, '');
}

/** Is the message one of the open question's own choices, as its button sends it (or its label)? */
function isChoiceAnswer(message, open) {
  const n = open && open.card && open.card.needs;
  const choices = n && Array.isArray(n.choices) ? n.choices : [];
  const t = choiceText(message);
  if (!t) return false;
  return choices.some(c => c && typeof c === 'object' && [c.value, c.label].some(v => v != null && String(v).trim() && choiceText(v) === t));
}

/** A needs row opens a delete tool only when it is about a delete. */
function openAllowsDelete(open) {
  if (!open) return false;
  if (DELETE_KINDS.includes(open.kind)) return true;
  const n = open.card && open.card.needs;
  return Boolean(n && n.allowDelete === true);
}

module.exports = { CHANGE_VERBS, DELETE_KINDS, FILE_KINDS, readIntent, readFiling, gate, openAllowsDelete, isChoiceAnswer };
