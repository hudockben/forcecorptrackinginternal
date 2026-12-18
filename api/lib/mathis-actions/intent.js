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
 * the delete tool on the answer. A row family's delete tool needs a delete
 * word whose object is that family's record ("delete the Rebar #4 row",
 * "remove Chris Park from Copperline's contacts"), never one of its fields
 * ("remove the lead time from the Rebar #4 row") or another family's record.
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
// "Do we have…", "Any updates on…", "Is the…", "Tell me…" and "What…" are
// questions too ("Any chance you could…", "Do you mind…" and "Is it possible
// to…" are requests).
const HELP_RE = /^\s*(?:how\s+do|how\s+can|how\s+to|how\s+does|how\s+many|how\s+much|where\s+do|where\s+can|where\s+is|what|what's|whats|why|can\s+i|could\s+i|should\s+i|is\s+there|are\s+there|is\s+(?:the|this|that|there)|do\s+(?:we|i|they)|do\s+you\s+(?:have|know|see)|any(?!\s+chance\b)|tell\s+me|who|who's|whose|which|when|did|does|was|were|has|have|had|show|list)\b/i;
// "set", "update(s)" and "record(s)" right after a determiner are nouns ("a
// set of", "any updates on", "the records for"), not a change asked for.
const NOUN_USE_RE = /\b(the|a|an|any|some|no|this|that|these|those|my|our|your|their|its|each|every|new|latest|last|recent)\s+(?:sets?|updates?|records?)\b/gi;
const DELETE_RE = /\b(?:deletes?|deleting|removes?|removing|void(?:s|ing)?|erases?|erasing)\b|\bget\s+rid\s+of\b/i;
const CANCEL_RE = /\bcancel(?:s|l?ing)?\b/i;
const CLOSE_RE = /\b(?:close[sd]?|closing)\b/i;

const PO_DELETE_KINDS = ['po.delete', 'po.delivery.delete'];

// ── Row families (PR 3) ──────────────────────────────────────────────────────
// NOUN_RE stays the purchase-order family's. Each row family has its own
// nouns: a change verb and a family's noun, typed now and not as a help
// question, offers that family's tools (registry.rowToolsFor), and its delete
// tools only with a delete word. Nothing else about the turn opens a family.
const FAMILY_NOUNS = {
  // Turf Procurement: the sheet and its columns.
  procurement: /\bprocurement\b|\bmaterials?\s+list\b|\bsca\b|\bsub-?contractor\s+agreements?\b|\bquote\s*(?:#|no\b\.?|numbers?\b)|\blead[\s-]+times?\b|\bdates?\s+(?:needed|ordered|delivered)\b/i,
  // Turf supplier contacts: "the Dana Lee contact", "as a contact for", "Northwind's contacts".
  'supplier-contact': /\b(?:supplier|vendor)(?:'s|s'|s)?\s+contacts?\b|\bcontacts?\s+(?:for|at|from|with|of)\s+\S|\bas\s+(?:a|the|their|our|an?\s+new)\s+contact\b|\b(?:the|this|that|a|new)\s+(?:[\w.@'-]+\s+){0,4}contact\b/i,
  // "Create PO from selected": an order raised for Procurement rows.
  'po-from-procurement': /\b(?:create|creating|raise|raising|make|making)\s+(?:a\s+|an\s+|one\s+)?(?:new\s+)?(?:p\.?o\.?|purchase\s+order)\s+(?:for|from)\s+(?:the\s+)?(?:selected|these|those|procurement)\b/i,
  // A job's Documents (G2): a file, its folder, or a file named with its type.
  // A filing request (readFiling: a file put somewhere) is the filing tools',
  // not these (gate).
  doc: /\b(?:documents?|docs|files?|folders?|drawings?|photos?|pictures?)\b|\b[\w-]+\.(?:pdf|docx?|xlsx?|csv|pptx?|png|jpe?g|heic|gif|tiff?|txt|dwg|zip)\b/i,
  // The Home tab's deadlines (G2); a "due date" only with a job word (an
  // order's or a row's due date is theirs).
  deadline: /\bdeadlines?\b|\bdue\s+dates?\b(?=.*\b(?:jobs?|projects?|home\s+tab)\b)|\b(?:jobs?|projects?|home\s+tab)\b.*\bdue\s+dates?\b/i,
  // The company's hours a work day (G2), Equipment Utilization's: the
  // setting itself, by its name ("hours a work day"), beside a setting word,
  // or as what is set ("change the hours per day to 8.5"). A machine's hours
  // logged ("log 8 hours a day on the excavator") are not it (EQUIP_NOT_SETTING).
  'equipment-hours': /\bhours?\s+(?:a|an|per|each|every)\s+work(?:ing)?[\s-]*day\b|\bhours?\s+(?:a|an|per|each|every)\s+day\b(?=.*\b(?:settings?|company|utili[sz]ation|available)\b)|\b(?:settings?|company|utili[sz]ation|available)\b.*\bhours?\s+(?:a|an|per|each|every)\s+day\b|\b(?:set|sets|setting|change|changes|changing|update|updates|updating)\s+(?:the\s+)?hours?\s+(?:a|an|per|each|every)\s+day\b/i,
};
// A machine named, or hours logged or run: a machine's own hours, never the
// company's setting.
const EQUIP_NOT_SETTING = /\b(?:log|logs|logged|logging|record|records|recorded|recording|enter|enters|entered|entering|ran|run|runs|running|worked)\b|\b(?:excavators?|loaders?|dozers?|bulldozers?|trucks?|machines?|backhoes?|skid[\s-]*steers?|rollers?|pavers?|graders?|mowers?|tractors?|cranes?|forklifts?|cat\s*\d+|unit\s*#?\s*\d+)\b/i;
// A family's own change verbs, beside CHANGE_VERBS: a file is linked to an
// order, or taken off one ("unlink", "detach"). "Take ... off" only with an
// order after it: "take a look ..., something seems off" asks for nothing.
const FAMILY_VERBS = {
  doc: /\b(?:link|links|linking|unlink|unlinks|unlinking|detach|detaches|detaching)\b|\btak(?:e|es|ing)\b[^.?!]*\boff\s+(?:of\s+)?(?:the\s+|that\s+|this\s+|its\s+)?(?:p\.?o\.?s?\b|purchase\s+orders?\b|orders?\b|po[\s#-]*\d+\b|(?:[\w#./'-]+\s+){0,4}(?:deliver(?:y|ies)|rows?)\b)/i,
};
// "the link", "a link", "send me the link": the noun, not the verb (as
// NOUN_USE_RE reads "set", "update" and "record"). Only the family verb test
// reads the text without them: a delete's object still sees "link" (FIELD_WORDS).
const LINK_NOUN_RE = /\b(the|a|an|any|some|no|this|that|these|those|my|our|your|their|its|each|every|new|share|sharing|download|direct|web)\s+links?\b|\b(send|sends|sending|give|gives|giving|share|shares|sharing|copy|copies|copying|get|gets|getting|email|emails|text|texts|paste|post|need|want|have)\s+(?:(?:me|us|him|her|them|you)\s+)?links?\b/gi;
// …and any message that asks for an order to be raised (a create verb and a
// PO noun) and names Procurement or rows: "make a PO for the Rebar #4 row on
// the procurement sheet", "raise one PO for the rebar rows". The plain
// purchase-order tools are offered beside it, as before.
const PO_CREATE_RE = /\b(?:create|creates|creating|raise|raises|raising|make|makes|making)\b/i;
const PO_WORD_RE = /\bp\.?o\.?s?\b|\bpurchase[\s-]+orders?\b/i;
const ROWS_WORD_RE = /\bprocurement\b|\brows?\b|\blines?\b/i;
function familyNamed(f, g) {
  if (f === 'equipment-hours') return FAMILY_NOUNS[f].test(g) && !EQUIP_NOT_SETTING.test(g);
  if (FAMILY_NOUNS[f].test(g)) return true;
  return f === 'po-from-procurement' && PO_CREATE_RE.test(g) && PO_WORD_RE.test(g) && ROWS_WORD_RE.test(g);
}

// What a delete word is about, per row family. The delete word's object runs
// to the first preposition of its clause; its last word is the head noun.
const RECORD_NOUNS = {
  procurement: new Set(['row', 'rows', 'line', 'lines', 'item', 'items', 'material', 'materials', 'entry', 'entries']),
  'supplier-contact': new Set(['contact', 'contacts']),
  doc: new Set(['file', 'files', 'document', 'documents', 'doc', 'docs', 'photo', 'photos', 'drawing', 'drawings', 'picture', 'pictures']),
  deadline: new Set(['deadline', 'deadlines']),
};
// "…from Copperline Supply's contacts", "…from procurement": a list the record is taken off.
const CONTAINER_RE = {
  procurement: /\bprocurement\b|\bmaterials?\s+list\b|\bsheet\b/,
  'supplier-contact': /\bcontacts?\b/,
  doc: /\bdocuments?\b|\bdocs\b/,
  deadline: /\bdeadlines?\b|\bhome\s+tab\b/,
};
// A file named by its type ("Geotech Report.pdf") is a file.
const FILE_NAME_RE = /\.(?:pdf|docx?|xlsx?|csv|pptx?|png|jpe?g|heic|gif|tiff?|txt|dwg|zip)$/;
// "Remove the Geotech file from PO-0012": a file taken off an order (a
// change), not deleted. Only "remove": "delete it from the order" still says
// delete.
const OFF_AN_ORDER = /^(?:p\.?o\.?s?|po[#-]?\d+|#?\d+|orders?|purchase|deliver(?:y|ies)|procurement|line|lines|row|rows)$/;
// One record named after the preposition ("from the Rebar #4 row", "from the
// Dana Lee contact"): what is removed is a field of it, not the record.
const ONE_RECORD = new Set(['row', 'line', 'item', 'entry', 'contact', 'material', 'file', 'document', 'doc', 'photo', 'drawing', 'deadline']);
// A field's name as the head of the object: "the lead time", "the phone number".
const FIELD_WORDS = new Set(['time', 'times', 'date', 'dates', 'number', 'numbers', 'no', '#', 'quote', 'quotes', 'status', 'quantity',
  'quantities', 'qty', 'unit', 'units', 'vendor', 'vendors', 'supplier', 'suppliers', 'email', 'emails', 'e-mail', 'phone', 'phones',
  'name', 'names', 'code', 'codes', 'link', 'sca', 'agreement', 'cell', 'cells', 'field', 'fields', 'value', 'values', 'po', 'address',
  'note', 'notes', 'days']);
const PREPS = new Set(['from', 'on', 'in', 'at', 'of', 'for', 'off', 'to', 'under', 'with', 'about', 'by', 'between', 'into']);
const DELETE_WORD = /^(?:deletes?|deleting|removes?|removing|void(?:s|ing)?|erases?|erasing)$/;
const CLAUSE_SPLIT = /[,;:!?]|\.(?=\s|$)|\s(?:and|then|also|but|plus)\s/i;

function clauseWords(c) {
  return c.toLowerCase().replace(/[\u2018\u2019]/g, "'").split(/\s+/)
    .map(w => w.replace(/^[^a-z0-9#@]+|[^a-z0-9#@]+$/g, '').replace(/'s$/, '')).filter(Boolean);
}

/** The row families a delete word in the typed text is about (see RECORD_NOUNS). */
function deleteFamilies(text, families) {
  const out = new Set();
  if (!families.length) return [];
  for (const clause of text.split(CLAUSE_SPLIT)) {
    const w = clauseWords(clause || '');
    for (let i = 0; i < w.length; i++) {
      let start = -1;
      if (DELETE_WORD.test(w[i])) start = i + 1;
      else if (w[i] === 'get' && w[i + 1] === 'rid' && w[i + 2] === 'of') start = i + 3;
      if (start < 0) continue;
      let p = start;
      while (p < w.length && !PREPS.has(w[p])) p++;
      const obj = w.slice(start, p);
      if (!obj.length) continue;
      let q = p + 1;
      while (q < w.length && !PREPS.has(w[q])) q++;
      const container = w.slice(p + 1, q);
      const containerHead = container[container.length - 1] || '';
      // "remove the contact from the Rebar #4 row": a field of that row.
      if (ONE_RECORD.has(containerHead)) continue;
      const head = obj[obj.length - 1];
      const rest = w.slice(p).join(' ');
      const removing = /^remov/.test(w[i]);
      // "remove the Geotech Report.pdf from the Submittals folder": out of a
      // folder (the tab offers no such move), never the file's delete.
      const outOfFolder = removing && ['from', 'off', 'out'].includes(w[p]) && w.slice(p + 1).some(x => /^folders?$/.test(x));
      for (const f of families) {
        const nouns = RECORD_NOUNS[f];
        if (!nouns) continue;
        if (f === 'doc' && removing && ['from', 'off'].includes(w[p]) && container.some(x => OFF_AN_ORDER.test(x))) continue;
        if (f === 'doc' && outOfFolder) continue;
        if (nouns.has(head)) { out.add(f); continue; }
        // "delete the link between the Geotech Report.pdf and PO-0042": the link, not the file.
        if (FIELD_WORDS.has(head) || (f === 'doc' && obj.some(x => x === 'link' || x === 'links'))) continue;
        if (f === 'doc' && obj.some(x => FILE_NAME_RE.test(x))) { out.add(f); continue; }
        if (obj.some(x => nouns.has(x)) || (CONTAINER_RE[f] && CONTAINER_RE[f].test(rest))) out.add(f);
      }
    }
  }
  return families.filter(f => out.has(f));
}
const FAMILY_KINDS = {
  procurement: ['procurement.delete'],
  'supplier-contact': ['supplier-contacts.delete'],
  'po-from-procurement': ['po.from-procurement.undo'],
  doc: ['docs.delete', 'docs.folder.delete'],
  deadline: ['deadline.delete'],
  'equipment-hours': [],
};
const DELETE_KINDS = PO_DELETE_KINDS.concat(...Object.values(FAMILY_KINDS));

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
const LINK_VERB_RE = /^link(?:s|ing)?$/;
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
  const files = Number(fileCount) || 0;
  const verbs = [];
  w.forEach((x, i) => {
    // With a file on this turn, "link this file to PO-0042" files it (G2):
    // the Documents family's link is for a file already in Documents.
    if (!FILING_VERB_RE.test(x) && !(files > 0 && LINK_VERB_RE.test(x))) return;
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
  return textOf(message).replace(NOT_OURS_RE, ' ').replace(NOUN_USE_RE, '$1 _');
}

// ── A record's name, read as one ─────────────────────────────────────────────
// A name typed in quotes ("delete the "Order nets for the backstop"
// deadline") is one word to the gate: none of its words is a verb, a record
// noun or a preposition of the request. A quoted order number stays itself,
// and a quoted file name keeps its type (a file is named by it). A message
// that is one quotation is the message, not a name in it.
const QUOTED_RE = /"([^"\n]{1,160})"|\u201c([^\u201d\n]{1,160})\u201d|\u2018([^\u2019\n]{1,160})\u2019(?=\s|[.,;:!?]|$)|(?<=^|\s)'([^'\n]{1,160})'(?=\s|[.,;:!?]|$)/g;
const QUOTED_WORD = 'quotedname';
const QUOTED_FILE_RE = /\.(pdf|docx?|xlsx?|csv|pptx?|png|jpe?g|heic|gif|tiff?|txt|dwg|zip)$/i;
function unquoted(t) {
  let n = 0;
  const out = t.replace(QUOTED_RE, (m, a, b, c, d) => {
    const name = (a || b || c || d || '').trim();
    if (!name) return m;
    n++;
    if (/^p\.?\s?o\.?[\s#-]*\d+$/i.test(name)) return name;
    const ext = QUOTED_FILE_RE.exec(name);
    return ext ? `${QUOTED_WORD}.${ext[1].toLowerCase()}` : QUOTED_WORD;
  });
  if (!n || !out.replace(/\bquotedname(?:\.\w+)?\b/g, '').replace(/[\s.,;:!?]+/g, '')) return t;
  return out;
}

// …and unquoted, a record named with a preposition inside its name ("delete
// the Shop drawings to the architect deadline", "remove the Order nets for
// the backstop row"): the delete word's object reads on through the name's
// own prepositions (to, for, with...) to a record noun of a family the
// message names, and the name is then one word, as if quoted. Never through
// one that takes a part off or out of a record (from, off, out, of), never
// when the object's head is a field ("the date on the submittals deadline")
// or an order's word ("the order for the rebar row"); and for a record that
// holds others never through "on", "in" or "at" ("the supervisor on my
// timesheet"), nor from another family's record ("the contact for the rebar
// row"). A deadline holds nothing, so only a field stops it. An order's word
// in such a record's name ("delete the PO-0043 receipt file") is part of the
// name, not an order.
// The clause split, keeping the separators (joinNames puts the message back together).
const CLAUSE_SPLIT_KEEP = new RegExp(`(${CLAUSE_SPLIT.source})`, 'i');
const NAME_PREPS = new Set(['to', 'for', 'with', 'about', 'by', 'between', 'into', 'under']);
const PLACE_PREPS = new Set(['on', 'in', 'at']);
const HOLDS_NOTHING = new Set(['deadline']);
const NAME_DETS = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'their', 'his', 'her']);
const ORDER_HEAD = /^(?:p\.?o\.?s?|orders?|purchase|deliver(?:y|ies)|invoices?|tickets?|po[#-]?\d+)$/;
const nameFieldHead = (f, x) => FIELD_WORDS.has(x);
function deleteStart(w, i) {
  if (DELETE_WORD.test(w[i])) return i + 1;
  if (w[i] === 'get' && w[i + 1] === 'rid' && w[i + 2] === 'of') return i + 3;
  return -1;
}
/** One clause's delete objects' names: [first, last] word spans to read as one word. */
function nameSpans(w, fams) {
  const famOf = x => fams.filter(f => RECORD_NOUNS[f].has(x));
  const anyRecord = x => Object.values(RECORD_NOUNS).some(n => n.has(x));
  const spans = [];
  for (let i = 0; i < w.length; i++) {
    const start = deleteStart(w, i);
    if (start < 0) continue;
    let p = start;
    while (p < w.length && !PREPS.has(w[p])) p++;
    if (p === start) continue;
    const head = w[p - 1];
    let s = start;
    while (s < p - 1 && NAME_DETS.has(w[s])) s++;
    if (famOf(head).length && p - 1 > s && w.slice(s, p - 1).some(x => NOUN_RE.test(x))) {
      const e = nameEnd(w, s, p - 2, famOf(head));
      if (e >= s) spans.push([s, e]);
      continue;
    }
    if (ORDER_HEAD.test(head)) continue;
    let q0 = p;
    let place = false;
    for (let hops = 0; hops < 3 && q0 < w.length && (NAME_PREPS.has(w[q0]) || PLACE_PREPS.has(w[q0])); hops++) {
      place = place || PLACE_PREPS.has(w[q0]);
      let q = q0 + 1;
      while (q < w.length && !PREPS.has(w[q])) q++;
      if (q === q0 + 1) break;
      const ok = famOf(w[q - 1]).filter(f => (HOLDS_NOTHING.has(f) || (!place && !anyRecord(head))) && !nameFieldHead(f, head));
      if (ok.length) {
        const e = nameEnd(w, s, q - 2, ok);
        if (e >= s) spans.push([s, e]);
        break;
      }
      q0 = q;
    }
  }
  return spans;
}
// The words in front of a record noun that name its family ("procurement
// row", "fuel entry", "quarry sale draft", "safety document", "supplier
// contact"): at most this many, never a determiner.
const NAME_FAMILY_WORDS = 3;
/**
 * Where a name that runs to a family's record noun (at e + 1) ends: before
 * the words that name the family ("delete the Nets for the backstop
 * procurement row" names "Nets for the backstop"), so that reading the name
 * as one word never takes away the family the message asked for. A record
 * noun that names its family alone ("deadline", "file") ends nothing early.
 */
function nameEnd(w, s, e, fams) {
  const h = e + 1;
  const lo = Math.max(s + 1, h - NAME_FAMILY_WORDS);
  let end = e;
  for (const f of fams) {
    const re = FAMILY_NOUNS[f];
    if (!re || re.test(w[h])) continue;
    const names = k => !NAME_DETS.has(w[k]) && re.test(w.slice(k, h + 1).join(' '));
    let k = h - 1;
    while (k >= lo && !names(k)) k--;
    if (k < lo) continue;
    // …and the rest of the family's own words ("quarry" in "quarry sale draft").
    while (k - 1 >= lo && !NAME_DETS.has(w[k - 1]) && re instanceof RegExp && (re.exec(w.slice(k - 1, h + 1).join(' ')) || {}).index === 0) k--;
    end = Math.min(end, k - 1);
  }
  return end;
}
/** The typed text with each delete object's name (see nameSpans) one word. */
function joinNames(t, families) {
  const fams = (families || []).filter(f => RECORD_NOUNS[f]);
  if (!fams.length) return t;
  const pieces = String(t).split(CLAUSE_SPLIT_KEEP);
  let changed = false;
  for (let ci = 0; ci < pieces.length; ci += 2) {
    const toks = String(pieces[ci] || '').split(/(\s+)/);
    const w = [];
    const at = [];
    toks.forEach((tk, k) => {
      if (k % 2) return;
      const cw = clauseWords(tk);
      if (cw.length) { w.push(cw[0]); at.push(k); }
    });
    let last = -1;
    for (const [a, b] of nameSpans(w, fams)) {
      if (a <= last || b < a) continue;
      toks[at[a]] = `name_${w.slice(a, b + 1).join('_').replace(/[^a-z0-9_]+/g, '_')}`;
      for (let k = at[a] + 1; k <= at[b]; k++) toks[k] = '';
      last = b;
      changed = true;
    }
    pieces[ci] = toks.join('');
  }
  return changed ? pieces.join('') : t;
}

/**
 * What the typed words alone say, a record's name read as one word (see
 * joinNames).
 */
function readIntent(message) {
  const t = unquoted(textOf(message));
  const first = readTyped(t);
  const joined = first.families.length ? joinNames(t, first.families) : t;
  return joined === t ? first : readTyped(joined);
}
function readTyped(message) {
  const t = textOf(message);
  const g = gateText(message);
  const help = HELP_RE.test(t);
  const verb = VERB_RE.test(g) || DELETE_RE.test(g);
  const noun = NOUN_RE.test(g);
  // The purchase-order family, exactly as before the row families.
  const poChange = Boolean(t) && verb && noun && !help;
  const del = poChange && DELETE_RE.test(t);
  // "cancel PO-0043" with no delete or close word: a change tool is offered,
  // and its resolver asks which of the two was meant.
  const cancelOnly = poChange && CANCEL_RE.test(t) && !DELETE_RE.test(t) && !CLOSE_RE.test(t);
  // The row families whose nouns were typed with a change verb (or one of
  // the family's own), not as a question.
  const fv = g.replace(LINK_NOUN_RE, (m, a, b) => `${a || b} _`);
  const families = Boolean(t) && !help
    ? Object.keys(FAMILY_NOUNS).filter(f => familyNamed(f, g) && (verb || Boolean(FAMILY_VERBS[f] && FAMILY_VERBS[f].test(fv)))) : [];
  // A family's delete tool only for a delete of that family's record.
  const delFamilies = DELETE_RE.test(t) ? deleteFamilies(g, families) : [];
  return { change: poChange || families.length > 0, poChange, del, cancelOnly, help, families, delFamilies };
}

/** Is this an open question about a purchase-order kind (not a row family's)? */
function isPOKind(kind) {
  return typeof kind === 'string' && /^po\./.test(kind) && !Object.values(FAMILY_KINDS).some(l => l.includes(kind))
    && !['po.create.from-procurement'].includes(kind);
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
  // A file put somewhere ("file this in Permits", "attach the receipt to
  // PO-0043") is a filing request: the filing tools', never the Documents
  // family's (G2), whatever the console claims. A file's delete is never a
  // filing request.
  if (out.families && out.families.includes('doc') && !(out.delFamilies || []).includes('doc') && readFiling(message, fileCount).filing) {
    out.families = out.families.filter(f => f !== 'doc');
    out.delFamilies = (out.delFamilies || []).filter(f => f !== 'doc');
    if (!out.families.length && !out.po && Array.isArray(out.kinds) && !out.kinds.length) out.offer = false;
  }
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
  const none = { offer: false, del: false, kinds: null, families: [], delFamilies: [], po: false, intent: readIntent(message) };
  if (!Array.isArray(renders) || !renders.includes('action')) return none;
  if (!threadOwned || shared) return none;
  const open = needs && typeof needs === 'object' && needs.kind && !FILE_KINDS.includes(needs.kind) ? needs : null;
  // A choice button's text is the server's or a record's (a job's name, an
  // order's title, a person's name), sent as if typed: it answers the open
  // question and is never read for change or delete words of its own.
  const answer = Boolean(open && isChoiceAnswer(message, open));
  const intent = answer
    ? Object.assign({}, none.intent, { change: false, poChange: false, del: false, cancelOnly: false, choice: true, families: [], delFamilies: [] })
    : none.intent;
  const fam = { families: intent.families || [], delFamilies: intent.delFamilies || [] };
  if (intent.poChange) {
    return Object.assign({ offer: true, del: intent.del || Boolean(open && openAllowsDelete(open)), kinds: null, po: true, intent }, fam);
  }
  if (open) {
    const kinds = [open.kind];
    const po = isPOKind(open.kind);
    if (po && openAllowsDelete(open) && !DELETE_KINDS.includes(open.kind)) kinds.push('po.delete');
    return Object.assign({ offer: true, del: openAllowsDelete(open), kinds, po, intent }, fam);
  }
  // A row family's words alone: its tools, and no purchase-order tool.
  if (intent.change) return Object.assign({ offer: true, del: false, kinds: [], po: false, intent }, fam);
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

module.exports = { CHANGE_VERBS, DELETE_KINDS, PO_DELETE_KINDS, FILE_KINDS, FAMILY_NOUNS, readIntent, deleteFamilies, readFiling, gate, openAllowsDelete, isChoiceAnswer, isPOKind };
