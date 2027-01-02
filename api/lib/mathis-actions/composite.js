'use strict';
/**
 * Lane G: one Confirm makes a purchase order (or a delivery on an order the
 * user named) and attaches the PDF or picture it was read from.
 *
 * The card is a purchase-order card with a file: its first item (seq 1, the
 * store numbers items from 1) is exactly the po.create or po.delivery item a
 * card without a file has, with no request.attach; each later item (seq 2..)
 * is one file, of kind po.attach (or po.delivery.attach when it goes on the
 * delivery too), with the target the order and its new delivery already have
 * at proposal (their ids are minted then).
 *
 * The run, inside the file runner's budget: the policy again (the order's own
 * rule and the file's, on the roles read for this request); the order's stale
 * read; for a login's own upload role the file's bytes stored and checked
 * first (Phase A), so a file that cannot be stored never uses up an order
 * number; the order, through the purchase-orders handler with its knobs,
 * exactly as a card without a file; then (central purchasing's carve-out,
 * whose ticket needs the order in the list) Phase A, and Phase B, the
 * register with the order's ids. A file that cannot be attached once the
 * order is saved leaves the order standing: the card ends partial, naming
 * what stands, with "Attach the file again". Never done by the order alone.
 *
 * Only a console that draws such a card (it claims 'po-file') is offered the
 * tool properties, and only it may confirm, cancel or undo one.
 */

const crypto = require('crypto');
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
const files = require('./files');
const intent = require('./intent');
const { invoke } = require('./invoke');

// Lazy: execute.js requires this module through its table.
const exec = () => require('./execute');

// The order's item; the files follow it.
const PO_SEQ = 1;
const BASE = { 'po.create.files': 'po.create', 'po.delivery.files': 'po.delivery' };
const FOR_BASE = { 'po.create': 'po.create.files', 'po.delivery': 'po.delivery.files' };
// What the order write needs left of the run's budget before it starts.
const ORDER_MS = 12 * 1000;
// What one file's copy needs left before it starts (files.js keeps its own).
const COPY_MIN_MS = 8 * 1000;
// A register needs this long, and the seed of the order's folder as well.
const REGISTER_MIN_MS = 3 * 1000;
const HEAD_MS = 5 * 1000;
const PUT_MAX_MS = 25 * 1000;
const TICKET_MAX_AGE_MS = 14 * 60 * 1000;
// "the same amount" on an invoice: within a cent.
const CENT = 0.01;

const SAYS = {
  oldConsole: 'This card makes the order and attaches its file. This Mathis tab is out of date: reload the page, then confirm it again.',
  storage: 'Files can\'t be stored on this server right now. The order can be made without the file.',
  editAlone: 'Attach the file on its own card: say which order it goes on.',
  againLabel: 'Book it again anyway',
  bookAtTotal: 'Book at the invoice total',
  again: n => `Tick the box to book invoice ${n} again, then confirm.`,
  carve: label => `Purchasing cannot take files back: a ${label} level 3 can.`,
  // Another card is booking the same invoice at this moment (two tabs).
  inFlight: a => `Invoice ${a.invoice} from ${a.supplier} is being booked on another card right now. Nothing was saved yet. Confirm again in a moment.`,
  // Q8 with no invoice total given and none printed with a Total label.
  noTotal: sum => `These lines come to ${R.money(sum)}, and that is not printed on the invoice. What is the invoice total?`,
};

const txt = v => (v == null ? '' : String(v));
const sha = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const bareType = ct => txt(ct).split(';')[0].trim().toLowerCase();
const isoText = v => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const foldInvoice = v => txt(v).toLowerCase().replace(/\s+/g, '');
const round2 = n => Math.round(Number(n) * 100) / 100;

function hasCap(caps) {
  return Array.isArray(caps) && caps.includes(registry.PO_FILE_CAP);
}

function isComposite(kind) {
  return Boolean(BASE[kind]);
}

function poItemOf(items) {
  return (items || []).find(it => Number(it.seq) === PO_SEQ) || null;
}

function fileItemsOf(items) {
  return (items || []).filter(it => Number(it.seq) > PO_SEQ);
}

// ── The proposal ────────────────────────────────────────────────────────────

/** Does this tool call ask for the order and its file on one card? */
function wanted(ctx, toolName, inp) {
  if (!registry.PO_FILE_TOOLS.includes(toolName) || !hasCap(ctx && ctx.caps) || !inp) return false;
  return Boolean(inp.document) || (Array.isArray(inp.attach) && inp.attach.length > 0);
}

/**
 * Before the builder: the document's text, wherever it was attached, joins
 * the documents the order's figures are read from, for this card only.
 *   - a picture on this message: the library's stored read of it (its
 *     server-only anchorText; the model was sent the picture);
 *   - a file from an earlier message or the library: its stored text, read
 *     as this login under the library's read rule, labelled "(earlier message)".
 * A file this login cannot read is never read: { unreadable } names why.
 */
async function prepare(b, ctx, inp) {
  const poDocs = [];
  for (const a of (ctx.attachments || [])) {
    if (a && !(typeof a.text === 'string' && a.text) && typeof a.anchorText === 'string' && a.anchorText.trim()) {
      poDocs.push({ id: a.id, title: a.title, text: a.anchorText });
    }
  }
  let unreadable = null;
  let docId = null;
  if (inp.document && typeof inp.document === 'object') {
    const r = await files.resolveFiles(b, [inp.document]);
    if (r.error || r.needs) return { stop: r };
    const first = (r.sources || [])[0];
    if (!first) unreadable = ((r.notIncluded || [])[0] || {}).reason || files.SAYS.unreadable;
    else {
      docId = Number(first.src.meta.id);
      const have = b.docs.concat(poDocs).some(d => Number(d.id) === docId);
      if (!have) {
        const t = await library.textForAttachment(b.sql, b.authz, docId, 24000);
        if (t && txt(t.text).trim()) {
          const title = txt(first.src.meta.filename || first.src.meta.title || 'the file');
          // Only a file on this very message is named bare: one carried from
          // the question this message answers came with an earlier message.
          const onThisMessage = (ctx.attachments || []).some(a => a && Number(a.id) === docId);
          poDocs.push({ id: docId, title: first.origin === 'message' && onThisMessage ? title : `${title} (earlier message)`, text: t.text });
        }
      }
    }
  }
  b.poDocs = poDocs;
  // The composite path alone reads them: this Build makes this one card.
  b.docs = b.docs.concat(poDocs);
  // A PO number printed only on the document is offered as a button, never
  // taken (preview.locateOrder reads this).
  b.poFile = true;
  return { unreadable, docId };
}

/**
 * Before the document is read: a login that may not change orders in the
 * division it named (or in any) is refused in the order's own words, before
 * any question about the file. → { refused, division } | null.
 */
function levelFirst(b, toolName, inp) {
  const base = toolName === 'propose_purchase_order' ? 'po.create' : 'po.delivery';
  const division = typeof inp.division === 'string' && inp.division ? inp.division : null;
  if (division) {
    const pol = policy.allowed(b.authz, base, division);
    return pol.ok ? null : { refused: pol.reason, division };
  }
  if (!policy.writableDivisions(b.authz).length) return { refused: 'Your level does not allow changing purchase orders in that division.', division: null };
  return null;
}

/** The new deliveries of a po.create or po.delivery item (a create's are all its lines). */
function newLines(item) {
  const after = (item && item.after) || {};
  const before = (item && item.before) || null;
  const was = new Set(((before && before.lines) || []).map(l => String(l && l.id)));
  return (after.lines || []).filter(l => l && l.id != null && !was.has(String(l.id)));
}

const lineTotal = l => poSync.lineAmt(l) + (Number(l && l.tax) || 0);

/**
 * The invoice total printed in the documents, for "the invoice says $X" when
 * the model gave none: only a figure labelled Total (not Subtotal), Amount
 * due or Balance due, written as money (two decimals or a $). An invoice,
 * PO or ticket number, a date or a year is never read as one. The largest
 * such figure, or null.
 */
const TOTAL_LABEL = /(?:^|[^a-z])(?:grand\s+total|invoice\s+total|total\s+due|amount\s+due|balance\s+due|total)\b\s*(?:\(?usd\)?)?\s*:?\s*(\$\s*)?(\d{1,3}(?:,\d{3})+(?:\.\d{2})?|\d+(?:\.\d{2})?)(?![\d.,]*\d)/gi;
function printedTotal(b) {
  let max = null;
  for (const d of b.docs) {
    const t = txt(d.text);
    TOTAL_LABEL.lastIndex = 0;
    let m;
    while ((m = TOTAL_LABEL.exec(t))) {
      const raw = m[2];
      if (!m[1] && !/\.\d{2}$/.test(raw)) continue;
      const n = Number(raw.replace(/,/g, ''));
      if (Number.isFinite(n) && n > 0 && (max == null || n > max)) max = n;
    }
  }
  return max;
}

/**
 * Q8, the owner's rule for an invoice: each new line's quantity × unit cost
 * printed in the document (within a cent), or the lines' sum printed as a
 * subtotal or total; and the invoice total, when read, equal to the card's.
 * → { question } | { rows, notes }.
 */
function invoiceCheck(b, inp, lines) {
  const texts = b.docs.map(d => d.text);
  const printed = n => R.anchoredNumber(round2(n), texts) || texts.some(t => R.numbersIn(t).some(x => Math.abs(x - n) <= CENT + 1e-9));
  const fromDoc = l => !R.anchoredNumber(Number(l.qty), b.typed) || !R.anchoredNumber(Number(l.unit_cost), b.typed);
  const sum = round2(lines.reduce((a, l) => a + lineTotal(l), 0));
  const sumPre = round2(lines.reduce((a, l) => a + poSync.lineAmt(l), 0));
  const rows = [];
  const notes = [];
  let total = null;
  if (inp.invoice_total !== undefined && inp.invoice_total !== null && inp.invoice_total !== '') {
    total = R.num(inp.invoice_total);
    if (total == null || !R.anchoredNumber(total, texts)) {
      return { error: `The invoice total ${txt(inp.invoice_total).slice(0, 20)} is not printed in the attached document. Leave it out or ask the user.` };
    }
  }
  const ask = says => ({
    question: `These lines come to ${R.money(sum)}; the invoice says ${R.money(says)}.`,
    choices: [{ label: SAYS.bookAtTotal, value: `Book it as one delivery: 1 at ${R.money(says)}, tax included` }],
  });
  const read = lines.filter(fromDoc);
  if (read.length) {
    const each = read.every(l => printed(poSync.lineAmt(l)) || printed(lineTotal(l)));
    if (!each && !printed(sum) && !printed(sumPre)) {
      const says = total != null ? total : printedTotal(b);
      if (says != null) return ask(says);
      return { question: SAYS.noTotal(sum), choices: [] };
    }
  }
  if (total != null) {
    rows.push(preview.row('invoice_total', 'Invoice total', `Invoice total read: ${R.money(total)} \u00b7 this card: ${R.money(sum)}`));
    if (Math.abs(total - sum) > CENT + 1e-9) return ask(total);
    if (lines.length === 1 && Number(lines[0].qty) === 1 && Math.abs(Number(lines[0].unit_cost) - total) <= CENT + 1e-9 && !txt(lines[0].tax_pct)) {
      notes.push(`Booked as one line at the invoice total (${R.money(total)}, tax included).`);
    }
  }
  return { rows, notes };
}

/**
 * An invoice already booked: the same invoice number (case and spaces
 * ignored) from the same supplier on an order in the division's list.
 * → { invoice, supplier, po, date } | null.
 */
function alreadyBooked(list, { supplier, lines, exceptLineIds }) {
  const sup = R.norm(supplier);
  if (!sup) return null;
  const skip = new Set((exceptLineIds || []).map(String));
  for (const l of lines) {
    const inv = foldInvoice(l.invoice_num);
    if (!inv) continue;
    for (const o of (list || [])) {
      if (!o || R.norm(o.supplier) !== sup) continue;
      const hit = (o.lines || []).find(x => x && !skip.has(String(x.id)) && foldInvoice(x.invoice_num) === inv);
      if (hit) return { invoice: txt(l.invoice_num).trim(), supplier: txt(o.supplier), po: txt(o.po_number) || 'an order', date: R.shortDate(hit.date) || '' };
    }
  }
  return null;
}

function alreadyText(a) {
  return `Invoice ${a.invoice} from ${a.supplier} is already on ${a.po}${a.date ? ` (delivery of ${a.date})` : ''}.`;
}

/** The order's supplier, as the card has it. */
function supplierOf(item) {
  return txt(((item && item.after) || {}).supplier);
}

/**
 * The already-booked line on a plain po.create or po.delivery card (G4): a
 * warning, no tick box. Never throws.
 */
async function plainAlready(b, out) {
  try {
    if (!out || !out.card || !['po.create', 'po.delivery'].includes(out.kind)) return;
    const item = (out.items || [])[0];
    const lines = newLines(item);
    if (!lines.some(l => txt(l.invoice_num).trim())) return;
    const l = await b.list(out.division);
    if (l.error) return;
    const a = alreadyBooked(l.list, { supplier: supplierOf(item), lines, exceptLineIds: lines.map(x => x.id) });
    if (a) out.card.warnings = (out.card.warnings || []).concat([alreadyText(a)]);
  } catch (err) {
    console.error('[mathis-composite] already-booked check failed:', err.message);
  }
}

/** The words for where the file goes, for this division. */
function whereText(name, division, onLine) {
  const label = policy.divisionLabel(division);
  const docs = auth().PO_JOB_DIVISIONS.includes(division);
  if (docs) return `${name}: on the order's paperclip, ${onLine ? 'on this delivery, ' : ''}and in the order's folder in ${label} Documents.`;
  return `${name}: on the order's paperclip${onLine ? ' and on this delivery' : ''}.`;
}
const auth = () => require('../auth');

/** "is limited to <who>": read from audienceOf's sentence. */
function limitedTo(reason) {
  const m = /limited to (.+?)\. Its owner/.exec(txt(reason));
  return m ? m[1] : 'fewer people';
}

/** The answer's turn gets the files this question was asked about (files.js stashOf). */
function withStash(b, r, kind, division, seen) {
  if (r && r.needs) Object.assign(r, { kind, division: division || null, stash: files.stashOf(b, seen) });
  return r;
}

// ── Who reads a file's name ─────────────────────────────────────────────────
// A card is read back by its division's admins in the change log. The name
// of a file it read or was asked to attach is the asker's to see until the
// file is filed where those readers can open it: every other reader sees
// "a file from <asker>'s Mathis library" in its place, wherever it stands
// (the title, a row, a "read from" label, where the file goes, the result).

const bareTitle = t => txt(t).replace(/ \(earlier message\)$/, '').trim();

/** The documents this card's figures were read from, by name. */
function readNames(b, withMessage) {
  const out = (b.poDocs || []).map(d => bareTitle(d.title));
  if (withMessage) for (const d of (b.docs || [])) out.push(bareTitle(d.title));
  return out;
}

/** Keep the names on the stored card, for the readers' copies (server only). */
function markPrivate(card, names) {
  if (!card) return card;
  const all = [...new Set((Array.isArray(card._fileNames) ? card._fileNames : []).concat(names || []).map(bareTitle).filter(Boolean))];
  if (all.length) card._fileNames = all;
  return card;
}

const reEscape = v => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `names` replaced by `mask` in every text of the card (keys starting "_"
 * are the server's own and left as they are). With dropNotes, a note or a
 * warning that names one is left out whole (it can say who may read it).
 */
function maskNames(card, names, mask, { dropNotes } = {}) {
  const list = [...new Set((names || []).map(txt).map(n => n.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!list.length || !card) return card;
  const pats = list.map(n => `(^|[^A-Za-z0-9])${reEscape(n)}(?=$|[^A-Za-z0-9])`);
  const hits = v => typeof v === 'string' && pats.some(p => new RegExp(p, 'i').test(v));
  const one = v => (typeof v === 'string' ? pats.reduce((t, p) => t.replace(new RegExp(p, 'gi'), (m, pre) => pre + mask), v) : v);
  const walk = v => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = k.startsWith('_') ? x : walk(x);
      return o;
    }
    return one(v);
  };
  const src = Object.assign({}, card);
  if (dropNotes) {
    const keep = x => !hits(x && typeof x === 'object' ? `${txt(x.text)} ${txt(x.alt)}` : x);
    src.notes = (card.notes || []).filter(keep);
    src.warnings = (card.warnings || []).filter(keep);
  }
  return walk(src);
}

function maskFor(row) {
  return `a file from ${txt(row && row.username) || 'its asker'}'s Mathis library`;
}

/**
 * A purchase-order card that read a document from the library or an earlier
 * message, or left one off (stored in _fileNames), as a reader other than
 * its asker sees it: the names masked, and the notes about them left out.
 */
function privateView(card, row, authz) {
  if (!card || !Array.isArray(card._fileNames) || isAsker(row, authz)) return card;
  return maskNames(card, card._fileNames, maskFor(row), { dropNotes: true });
}

function isAsker(row, authz) {
  return Boolean(authz && row) && Number(authz.userId) === Number(row.user_id)
    && String(authz.companyCode || '').toUpperCase() === String(row.company_code || '').toUpperCase();
}

/**
 * After the builder: the composite card, or what the builder said (a
 * question keeps the turn's files for its answer), or the plain card with a
 * line saying why the file was left off.
 */
async function wrap(b, ctx, toolName, inp, out, prep) {
  if (!out || out.refused || out.error) return out;
  const docSeen = prep && prep.docId ? [prep.docId] : [];
  if (out.needs) return withStash(b, out, out.kind, out.division, docSeen);
  if (out.kind === 'po.edit') {
    out.card.notes = (out.card.notes || []).concat([SAYS.editAlone]);
    markPrivate(out.card, readNames(b));
    return out;
  }
  if (!FOR_BASE[out.kind]) {
    if (out.card) markPrivate(out.card, readNames(b));
    return out;
  }
  if (prep && prep.unreadable) {
    out.card.notes = (out.card.notes || []).concat([prep.unreadable]);
    markPrivate(out.card, readNames(b));
    await plainAlready(b, out);
    return out;
  }
  const base = out.kind;
  const kind = FOR_BASE[base];
  const division = out.division;
  const label = policy.divisionLabel(division);
  const poItem = out.items[0];
  const order = poItem.after || {};
  const number = txt(order.po_number) || txt(out.record) || 'the order';

  // A document given with a named order, no delivery words: asked, with two
  // buttons, never guessed ("add this invoice to PO-0120").
  if (base === 'po.delivery') {
    const reads = [ctx.message].concat((b.ctx.chain || []).slice().reverse()).map(m => intent.readPoFile(m));
    const read = reads.find(x => x !== 'unclear') || 'unclear';
    if (read === 'attach') {
      return files.buildAttach(b, { po: inp.po || number, division, files: inp.attach || [inp.document] });
    }
    if (read === 'unclear') {
      return withStash(b, preview.needs('po_file', `Add it to ${number} as a delivery, with the file on it, or just attach the file?`, [
        { label: 'Add it as a delivery, with the file', value: `Enter it as a delivery on ${number}, with the file` },
        { label: 'Just attach the file', value: `Just attach the file to ${number}` },
      ]), base, division, docSeen);
    }
  }

  if (!storage.isConfigured()) return { refused: SAYS.storage, kind, division };
  if (!library.hasLibrary(b.authz)) return { refused: policy.FIELD_NO_LIBRARY, kind, division };
  const pol = policy.allowed(b.authz, kind, division);
  if (!pol.ok) return { refused: pol.reason, kind, division };
  const via = pol.via || 'own';

  // The figures the document gave, checked as the owner settled (Q8).
  const lines = newLines(poItem);
  const inv = invoiceCheck(b, inp, lines);
  if (inv.error) return { error: inv.error };
  if (inv.question) return withStash(b, preview.needs('invoice_total', inv.question, inv.choices), base, division, docSeen);

  // The files: the document by default, or those named in attach.
  const named = Array.isArray(inp.attach) && inp.attach.length;
  const refs = named ? inp.attach : [inp.document];
  const resolved = await files.resolveFiles(b, refs);
  if (resolved.error) return { error: resolved.error };
  if (resolved.needs) return withStash(b, resolved, base, division, (resolved.seen || []).concat(docSeen));
  const checked = await files.checkFiles(b, resolved, { division, via });
  const leftOff = [];
  for (const x of (checked.notIncluded || [])) {
    const name = txt(x.name) || 'The file';
    leftOff.push(/limited to/.test(txt(x.reason))
      ? `${name} is limited to ${limitedTo(x.reason)} in the library, so it was left off. Its owner or a level 3 can attach it.`
      : `${name} was left off: ${txt(x.reason)}`);
  }
  if (checked.refused) {
    // The order without the file, and the line saying why.
    out.card.notes = (out.card.notes || []).concat(leftOff.length ? leftOff : [checked.refused]);
    markPrivate(out.card, readNames(b).concat((checked.notIncluded || []).map(x => txt(x.name))));
    await plainAlready(b, out);
    return out;
  }

  // Where each file goes: the order, and the delivery when the card adds one.
  const line = lines.length === 1 && poLineDocs.poLineTarget(order.id, lines[0].id) ? lines[0] : null;
  const fileKind = line ? 'po.delivery.attach' : 'po.attach';
  const target = {
    type: line ? 'po_line' : 'po', division, poId: String(order.id), poNumber: txt(order.po_number), projectId: order.project_id ? String(order.project_id) : null,
    lineId: line ? String(line.id) : null, via,
  };
  const targetPrint = sha({ poId: target.poId, division, projectId: target.projectId, poNumber: target.poNumber,
    line: line ? { id: String(line.id), project: (poSync.lineJob(order, line) || {}).project_id || null } : null });
  const names = checked.files.map(f => f.filedName);
  const after = files.afterwards(b.authz, fileKind, division, via, number);
  const o = { kind: fileKind, division, files: checked.files, target, targetPrint, note: '', after,
    targetKey: line ? `po_line:${order.id}:${line.id}` : `po:${order.id}` };
  const fileItems = files.fileItems(o);

  // The card: the order's, with the file.
  const card = out.card;
  card.kind = kind;
  card.verb = registry.VERB[kind];
  // The order's own title, for its Undo card (which never names the file).
  card._titleBase = card.title;
  card.title = `${card.title}, with ${names.length === 1 ? names[0] : `${names.length} files`}`;
  const block = card.blocks[0] || { heading: number, rows: [] };
  if (!card.blocks.length) card.blocks.push(block);
  block.rows = block.rows.concat([preview.row('file', names.length === 1 ? 'File' : 'Files', names.join(', '))], inv.rows);
  // Already booked: the line, and Confirm waits for the tick box.
  const l = await b.list(division);
  const a = l.error ? null : alreadyBooked(l.list, { supplier: supplierOf(poItem), lines, exceptLineIds: lines.map(x => x.id) });
  if (a) {
    block.rows.push(preview.row('already', 'Already booked', alreadyText(a)));
    card.again = { key: 'again', label: SAYS.againLabel };
    card._again = { invoice: a.invoice, supplier: a.supplier, po: a.po };
  }
  card.files = checked.files.map((f, i) => files.fileRow(f, PO_SEQ + 1 + i));
  card.notIncluded = (checked.notIncluded || []).map(x => ({ name: txt(x.name), reason: txt(x.reason) }));
  card.where = names.map(n => whereText(n, division, Boolean(line))).join(' ');
  card.audience = `Everyone with access to ${label} (every level, sales included), central purchasing through ${number}, and Mathis when any of them asks.`;
  card.ack = checked.needsAck ? { key: 'audience', label: checked.ackText } : null;
  card.allOrNothing = false;
  card._target = { type: target.type, poNumber: target.poNumber || null, via, folderName: null };
  card._composite = { base, fileKind };
  preview.section(card, 'where', 'Attach', names.map(n => whereText(n, division, Boolean(line))));
  preview.section(card, 'audience', 'Who will be able to read it', [card.audience]);
  const afterLines = after.lines.slice();
  if (via !== 'own') afterLines.push(SAYS.carve(label));
  afterLines.push(`If ${names.length === 1 ? 'the file' : 'a file'} cannot be attached, ${number} is still saved and the card offers "Attach the file again".`);
  preview.section(card, 'afterwards', 'Afterwards', afterLines);
  preview.section(card, 'not_included', 'Not included', card.notIncluded.map(x => (x.name ? `${x.name}: ${x.reason}` : x.reason)));
  card.notes = (card.notes || []).concat(checked.notes || [], inv.notes, leftOff);
  // Every name this card holds, for the readers other than its asker.
  markPrivate(card, readNames(b, true).concat(names, (checked.notIncluded || []).map(x => txt(x.name)),
    ...checked.files.map(f => [f.renamedFrom, f.src && f.src.meta && f.src.meta.filename, f.src && f.src.meta && f.src.meta.title])));

  return Object.assign({}, out, { kind, verb: registry.VERB[kind], card, items: [poItem].concat(fileItems) });
}

// ── Confirm ─────────────────────────────────────────────────────────────────

/** The card with the already-booked line and the "Book it again anyway" box. */
function withAlready(card, a) {
  const out = Object.assign({}, card, { again: { key: 'again', label: SAYS.againLabel }, _again: { invoice: a.invoice, supplier: a.supplier, po: a.po } });
  out.blocks = (card.blocks || []).map((bl, i) => (i === 0 ? Object.assign({}, bl, { rows: (bl.rows || []).filter(r => r.key !== 'already')
    .concat([preview.row('already', 'Already booked', alreadyText(a))]) }) : bl));
  return out;
}

const normNumber = v => txt(v).trim().toLowerCase();

/**
 * Would the order write find the order changed, or its number taken, since
 * the card was made? Then the card ends stale ("Ask again") at Confirm, and
 * is never first sent back to tick a box it could not be saved with.
 */
function goesStale(poItem, list) {
  const req = poItem.request || {};
  const cur = (list || []).find(o => o && String(o.id) === String(poItem.record_id)) || null;
  if (poItem.base_print && poSync.orderFingerprint(cur, req.projection || null) !== poItem.base_print) return true;
  const n = normNumber(((poItem.after || {}).po_number));
  return Boolean(n && (req.knobs || {}).requireUniqueNumber
    && (list || []).some(o => o && String(o.id) !== String(poItem.record_id) && normNumber(o.po_number) === n));
}

/**
 * Before the claim: { status, error, row? } to refuse with nothing written,
 * or null. Never a 409 with the card for words the reader must see (every
 * Mathis tab redraws such a card and shows no words): an old tab is told in
 * a 400. A login that may no longer make the order is left to the run,
 * which refuses it in the order's own words before anything is stored.
 */
async function guard(row, items, { sql, authz, authorization, acks, caps }) {
  if (!hasCap(caps)) return { status: 400, error: SAYS.oldConsole };
  if (!policy.allowed(authz, row.kind, row.division).ok) return null;
  const fileItems = fileItemsOf(items);
  const ack = files.ackProblem(fileItems, acks);
  if (ack) return { status: 400, error: ack };
  const again = row.card && row.card._again;
  const ticked = Array.isArray(acks) && acks.includes('again');
  if (again && !ticked) return { status: 400, error: SAYS.again(again.invoice) };
  const over = await files.budgetProblem(sql, authz, row, fileItems);
  if (over) return { status: 429, error: over };
  // An invoice booked since the card was made (another tab, or while this
  // one was interrupted before its order): the line and the box are added,
  // and nothing is written until it is ticked.
  const poItem = poItemOf(items);
  if (!ticked && poItem && poItem.status !== 'done' && authorization) {
    const lines = newLines(poItem);
    if (lines.some(l => txt(l.invoice_num).trim())) {
      const l = await R.loadList(authorization, row.division);
      if (l.error || goesStale(poItem, l.list)) return null;
      const a = alreadyBooked(l.list, { supplier: supplierOf(poItem), lines, exceptLineIds: lines.map(x => x.id) });
      if (a) {
        const card = withAlready(row.card, a);
        const saved = await sql`UPDATE mathis_actions SET card = ${JSON.stringify(card)}::jsonb
                                WHERE id = ${row.id} AND status IN ('proposed', 'interrupted') RETURNING *`;
        return { status: 409, error: `${alreadyText(a)} ${SAYS.again(a.invoice)}`, row: (saved || [])[0] || null };
      }
    }
  }
  return null;
}

/**
 * Just before the order is written (the run, after the claim): the same
 * invoice and supplier on another card being confirmed at this moment (its
 * claim earlier than this one), or on the division's list now. Two Confirms
 * close together otherwise both pass the check made before the claim.
 * → { inFlight: a } | { booked: a } | null.
 */
async function bookedNow(sql, authorization, row, poItem) {
  const lines = newLines(poItem);
  if (!lines.some(l => txt(l.invoice_num).trim())) return null;
  const supplier = supplierOf(poItem);
  const ms = v => (v instanceof Date ? v.getTime() : Date.parse(v) || 0);
  const mine = { at: ms(row.confirmed_at), id: String(row.id) };
  const others = await sql`
    SELECT a.id, a.confirmed_at, i.after FROM mathis_actions a
      JOIN mathis_action_items i ON i.action_id = a.id AND i.seq = ${PO_SEQ}
     WHERE a.company_code = ${row.company_code} AND a.division = ${row.division} AND a.status = 'executing'
       AND a.kind = ANY(${Object.keys(BASE)}::text[]) AND a.id <> ${row.id}
  `;
  const earlier = (others || []).filter(o => {
    const at = ms(o.confirmed_at);
    return at < mine.at || (at === mine.at && String(o.id) < mine.id);
  });
  const theirs = earlier.map(o => (typeof o.after === 'string' ? JSON.parse(o.after) : o.after)).filter(Boolean);
  const busy = alreadyBooked(theirs, { supplier, lines, exceptLineIds: lines.map(x => x.id) });
  if (busy) return { inFlight: busy };
  const l = await R.loadList(authorization, row.division);
  // An order changed or a number taken since: the write ends it stale.
  if (l.error || goesStale(poItem, l.list)) return null;
  const a = alreadyBooked(l.list, { supplier, lines, exceptLineIds: lines.map(x => x.id) });
  return a ? { booked: a } : null;
}

class Stop extends Error {
  constructor(kind, message, detail) { super(message); this.kind = kind; this.detail = detail || null; }
}

/** A handler's refusal as a Stop: 5xx passing, anything else permanent. */
function stopFor(r, stage) {
  const err = r && r.body && r.body.error ? String(r.body.error) : '';
  if (!r || r.status >= 500) {
    if (r && r.status === 503 && /storage is not configured/i.test(err)) return new Stop('refused', SAYS.storage, { stage, status: r.status });
    return new Stop('interrupted', 'The vault could not be reached just now. Confirm again to carry on.', { stage, status: r && r.status });
  }
  return new Stop('refused', err || 'The vault refused it.', { stage, status: r.status });
}

/**
 * POST op confirm of a composite card, claimed (executing). `items` are all
 * of its items: the order's, then the files.
 */
async function run(sql, authz, authorization, row, items, opts) {
  const X = exec();
  const o = opts || {};
  const now = o.clock || files.CLOCK.now;
  const deadline = now() + (o.runMs || files.RUN_MS);
  const left = () => deadline - now();
  const poItem = poItemOf(items);
  const states = fileItemsOf(items).map(it => ({ it, f: files.fileOf(it), req: files.reqOf(it) }));
  const record = (row.card && row.card.record) || 'The order';
  const patch = async (s, file, status) => {
    Object.assign(s.f, file);
    await store.patchItem(sql, row.id, s.it.seq, { status, file });
  };
  const registered = () => states.filter(s => s.f.phase === 'registered');
  const dropAll = async () => {
    for (const s of states) {
      if (s.f.phase === 'registered' || !s.f.ticket || !s.f.ticket.storageKey || s.f.ticket.dropped) continue;
      const out = await files.dropKey(authorization, s.req.target, s.f.ticket.storageKey);
      if (out === 'dropped') await patch(s, { phase: 'dropped', ticket: Object.assign({}, s.f.ticket, { dropped: true }) });
    }
  };
  if (!poItem || !states.length) {
    const saved = await end(sql, row, authz, items, { status: 'refused', message: 'This card has nothing to change.' });
    return answer(saved, authz);
  }

  // 1. The policy again, on the roles read for this request: the order's
  // rule and the file's, both.
  let orderDone = poItem.status === 'done';
  if (!orderDone && Number(row.attempts) > 1) {
    const l = await X.landed(sql, row, poItem).catch(() => ({ landed: false }));
    if (l.landed) { orderDone = true; await orderLandedItem(sql, row, poItem, l.order); }
  }
  const failAll = async (message, detail) => {
    if (orderDone) return partialEnd(message, detail);
    await dropAll();
    const saved = await end(sql, row, authz, items, { status: 'refused', message: `${message} Nothing was saved.`, event: 'refused', detail });
    return answer(saved, authz, { error: message });
  };
  // kind: the Stop's. A file refused at its source (gone from what this
  // login can open, or limited past the order's readers) gets no "again".
  const partialEnd = async (why, detail, kind) => {
    await dropAll();
    const fresh = await store.getItems(sql, row.id);
    const refusedFile = kind === 'refused' && Boolean(detail) && ['source', 'read', 'audience'].includes(detail.stage);
    const saved = await settled(sql, row, authz, fresh, { why, detail, refusedFile });
    return answer(saved, authz);
  };
  const pol = policy.allowed(authz, row.kind, row.division);
  if (!pol.ok) return failAll(pol.reason, { stage: 'policy', reason: pol.reason });
  if (!library.hasLibrary(authz)) return failAll(policy.FIELD_NO_LIBRARY, { stage: 'policy' });
  const ack = files.ackProblem(states.map(s => s.it), o.acks);
  if (ack) return failAll(ack, { stage: 'ack' });
  for (const s of states) if (s.req.needsAck && !s.f.acked) await patch(s, { acked: true });
  const own = pol.via === 'own';

  // Resume: a file registered on an earlier attempt is judged from the database.
  for (const s of states) {
    const docId = s.f.documentId || (s.f.ticket && s.f.ticket.documentId);
    if (!docId || s.f.phase === 'registered') continue;
    const l = await files.fileLanded(sql, row, s.it, docId, s.f);
    if (l.landed) await patch(s, { phase: 'registered', documentId: docId, afterPrint: l.print, uploadedAt: isoText(l.doc.uploaded_at) }, 'done');
  }
  const todo = states.filter(s => s.f.phase !== 'registered');

  try {
    // 2. The order's stale read, before anything is stored.
    if (!orderDone) {
      const cur = await X.currentOrder(authorization, poItem);
      if (cur.error) {
        if (cur.status === 401 || cur.status === 403) throw new Stop('refused', cur.error, { stage: 'read' });
        throw new Stop('interrupted', 'The order list could not be read, so nothing was saved. Confirm again, or cancel.', { stage: 'read' });
      }
      const req = poItem.request || {};
      if (poItem.base_print && poSync.orderFingerprint(cur.order, req.projection || null) !== poItem.base_print) {
        throw new Stop('stale', `${record} changed since this card was made.`, { stage: 'preflight' });
      }
    }
    // 3. Each file not attached yet: still one this login can read, as the card showed it.
    for (const s of todo) {
      const src = await library.fileSource(sql, authz, s.req.file.libraryId);
      if (!src) throw new Stop('refused', files.SAYS.gone, { stage: 'source', seq: s.it.seq });
      const aud = await files.audienceFor(sql, authz, src, row.division, s.req.file.origin, 'po');
      if (aud.refused) throw new Stop('refused', aud.refused, { stage: 'audience', seq: s.it.seq });
      if (aud.needsAck && !s.req.needsAck) throw new Stop('stale', 'Who can read that library file changed since this card was made.', { stage: 'audience' });
      if (files.sourcePrint(src) !== s.req.sourcePrint) throw new Stop('stale', `${s.req.file.filedName} changed in the library since this card was made.`, { stage: 'source' });
      s.src = src;
    }
    if (!own && todo.length > 1) throw new Stop('stale', 'Your level now files one file per card here.', { stage: 'via' });

    // 4. Own role: the bytes stored and checked before the order (Phase A).
    // Purchasing's carve-out: its ticket needs the order in the list, so the
    // bytes are read and checked now and stored after the order.
    if (!orderDone && left() < ORDER_MS + (own ? todo.length * COPY_MIN_MS : 0)) {
      throw new Stop('interrupted', 'There was not enough time left to save the order. Nothing was saved yet. Confirm again to carry on.', { stage: 'budget' });
    }
    for (const s of todo) {
      if (own) await phaseA(s);
      else await readChecked(s);
    }

    // 5. The order, as a card without a file writes it; first the invoice
    // checked again, against a card confirmed at the same moment and the list.
    if (!orderDone && !(Array.isArray(o.acks) && o.acks.includes('again'))) {
      const dup = await bookedNow(sql, authorization, row, poItem);
      if (dup && dup.inFlight) throw new Stop('interrupted', SAYS.inFlight(dup.inFlight), { stage: 'already', po: dup.inFlight.po });
      if (dup && dup.booked) {
        row.card = withAlready(row.card, dup.booked);
        throw new Stop('interrupted', `${alreadyText(dup.booked)} Nothing was saved yet. ${SAYS.again(dup.booked.invoice)}`, { stage: 'already', po: dup.booked.po });
      }
    }
    if (!orderDone) {
      const w = await writeOrder(sql, authz, authorization, row, poItem);
      if (w.outcome !== 'done') {
        if (w.outcome === 'interrupted') throw new Stop('interrupted', `${w.message} Nothing was saved yet.`, w.detail);
        throw new Stop(w.outcome, w.message, w.detail);
      }
      orderDone = true;
    }

    // 6. Purchasing's copy now; then the registers (Phase B).
    for (const s of todo) if (s.f.phase !== 'copied') await phaseA(s);
    await phaseB(todo);
  } catch (e) {
    if (!(e instanceof Stop)) {
      console.error('[mathis-composite] run failed:', e.message);
      e = new Stop('interrupted', 'The last attempt did not finish. Confirm again, or cancel.', { stage: 'error', error: e.message });
    }
    if (e.kind === 'interrupted') {
      // Kept for "Confirm again": the stored copies and the order if saved.
      const fresh = await store.getItems(sql, row.id);
      const saved = await end(sql, row, authz, fresh, { status: 'interrupted', message: orderDone ? `${record} was saved. ${e.message}` : e.message,
        event: 'interrupted', detail: e.detail, orderLanded: orderDone, finished: false });
      return answer(saved, authz);
    }
    if (orderDone) return partialEnd(e.message, e.detail, e.kind);
    await dropAll();
    if (e.kind === 'stale') {
      const saved = await end(sql, row, authz, items, { status: 'stale', message: `${e.message} Nothing was saved. Ask again to make a new card.`, event: 'stale', detail: e.detail });
      return answer(saved, authz, { error: 'Changed' });
    }
    const saved = await end(sql, row, authz, items, { status: 'refused', message: `${e.message} Nothing was saved.`, event: 'refused', detail: e.detail });
    return answer(saved, authz, { error: e.message });
  }

  const fresh = await store.getItems(sql, row.id);
  const saved = await settled(sql, row, authz, fresh, {});
  return answer(saved, authz);

  // The file's bytes: read as this login, checked against what the library recorded.
  async function readChecked(s) {
    let buf;
    try { buf = await files.readBytes(sql, authz, s.req.file.libraryId, Number(s.req.partCount) || 1); } catch (err) {
      if (err instanceof library.LibraryError && err.status === 404) throw new Stop('refused', files.SAYS.gone, { stage: 'read', seq: s.it.seq });
      if (err instanceof library.LibraryError) throw new Stop('refused', err.message, { stage: 'read', seq: s.it.seq });
      throw new Stop('interrupted', 'The file could not be read just now. Confirm again to carry on.', { stage: 'read', error: err.message });
    }
    const got = crypto.createHash('sha256').update(buf).digest('hex');
    if (buf.length !== Number(s.req.file.sizeBytes) || got !== s.req.file.sha256) {
      throw new Stop('refused', `${s.req.file.filedName} did not read back whole from the library, so it was not attached.`, { stage: 'check', seq: s.it.seq });
    }
    const kind = docText.detectType(buf, s.src && s.src.meta && s.src.meta.filename ? s.src.meta.filename : s.req.file.filedName);
    if (kind.error) throw new Stop('refused', String(kind.error), { stage: 'type', seq: s.it.seq });
    if (bareType(kind.contentType) !== bareType(s.req.file.contentType)) {
      throw new Stop('refused', `${s.req.file.filedName} is not the type of file the card showed, so it was not attached.`, { stage: 'type', seq: s.it.seq });
    }
    return { buf, got };
  }

  // Phase A: the ticket, the copy to its presigned URL, the stored size checked.
  async function phaseA(s) {
    const t = s.req.target;
    if (s.f.phase === 'copied' && s.f.ticket && !s.f.ticket.dropped) {
      const h = await storage.headObject(s.f.ticket.storageKey, { timeoutMs: HEAD_MS });
      if (h.exists && Number(h.size) === Number(s.req.file.sizeBytes)) return;
      await patch(s, { phase: 'ticketed' });
    }
    if (left() < COPY_MIN_MS) throw new Stop('interrupted', 'The file could not be stored in the time left. Confirm again to carry on.', { stage: 'budget-a' });
    let ticket = s.f.ticket && !s.f.ticket.dropped ? s.f.ticket : null;
    if (ticket && now() - Number(ticket.mintedAt || 0) > TICKET_MAX_AGE_MS) {
      await files.dropKey(authorization, t, ticket.storageKey);
      ticket = null;
    }
    if (!ticket) {
      const r = await invoke('document-upload-url', { method: 'POST', query: files.queryFor(t),
        body: Object.assign({ filename: s.req.file.filedName, sizeBytes: s.req.file.sizeBytes, poId: t.poId }, t.projectId ? { projectId: t.projectId } : {}),
        authorization });
      if (r.status !== 200 || !r.body || !r.body.storageKey) throw stopFor(r, 'ticket');
      ticket = { documentId: r.body.documentId, storageKey: r.body.storageKey, uploadUrl: r.body.uploadUrl,
        contentType: r.body.contentType, maxBytes: Number(r.body.maxBytes) || null, mintedAt: now() };
      await patch(s, { phase: 'ticketed', ticket });
    }
    const { buf, got } = await readChecked(s);
    if (ticket.maxBytes && buf.length > ticket.maxBytes) {
      throw new Stop('refused', `That file is ${(buf.length / 1048576).toFixed(1)} MB. The limit is ${Math.round(ticket.maxBytes / 1048576)} MB.`, { stage: 'size', seq: s.it.seq });
    }
    const putMs = Math.max(1000, Math.min(PUT_MAX_MS, left() - REGISTER_MIN_MS));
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

  // Phase B: the order's folder (as the page's attachToPO picks it), then each register.
  async function phaseB(list) {
    if (!list.length) return;
    if (left() < REGISTER_MIN_MS * (list.length + 1)) throw new Stop('interrupted', 'The file is stored. Confirm again to finish attaching it.', { stage: 'budget-b' });
    const t = list[0].req.target;
    let why;
    try { why = await files.targetStale(sql, authorization, row, t); } catch (err) {
      throw new Stop('interrupted', 'The order list could not be read, so the file was not attached yet. Confirm again, or cancel.', { stage: 'list' });
    }
    if (why) throw new Stop('refused', why, { stage: 'recheck' });
    const seed = await invoke('documents', { method: 'PUT', query: files.queryFor(t), body: {}, authorization, mathis: { actionId: row.id } });
    if (seed.status !== 200 || !seed.body) throw stopFor(seed, 'seed');
    const folders = Array.isArray(seed.body.folders) ? seed.body.folders : [];
    const pick = folders.find(f => f.slug === `po-${t.poId}`)
      || folders.find(f => f.slug === (t.projectId ? 'purchase-orders' : 'unassigned-pos'))
      || folders[0];
    if (!pick) throw new Stop('refused', 'The order\'s folder in Documents could not be found.', { stage: 'seed' });
    const folderId = String(pick.id);
    for (const s of list) {
      if (left() < REGISTER_MIN_MS) throw new Stop('interrupted', 'The file is stored. Confirm again to finish attaching it.', { stage: 'budget-register' });
      const body = {
        documentId: s.f.ticket.documentId, filename: s.req.file.filedName, storageKey: s.f.ticket.storageKey,
        sizeBytes: s.req.file.sizeBytes, folderId, poId: t.poId, poNumber: t.poNumber || undefined,
        ...(t.type === 'po_line' ? { poLineId: t.lineId } : {}),
      };
      let r;
      try { r = await invoke('documents', { method: 'POST', query: files.queryFor(t), body, authorization, mathis: { actionId: row.id } }); } catch (err) {
        throw new Stop('interrupted', 'The file is stored. Confirm again to finish attaching it.', { stage: 'register', error: err.message });
      }
      const err = r.body && r.body.error ? String(r.body.error) : '';
      if (r.status === 200 || r.status === 201 || (r.status === 409 && /already registered/i.test(err))) {
        const l = await files.fileLanded(sql, row, s.it, s.f.ticket.documentId, Object.assign({}, s.f, { folderId }));
        if (!l.landed) throw new Stop('refused', `${s.req.file.filedName} is registered but not with all of its links. An administrator can re-file it.`, { stage: 'register', half: true });
        await patch(s, { phase: 'registered', documentId: s.f.ticket.documentId, folderId, afterPrint: l.print, uploadedAt: isoText(l.doc.uploaded_at) }, 'done');
        await store.log(sql, { companyCode: row.company_code, actionId: row.id, seq: s.it.seq, event: 'filed', userId: authz.userId,
          username: authz.username, division: row.division, detail: { size: Number(s.req.file.sizeBytes), libraryId: s.req.file.libraryId,
            sha256: s.req.file.sha256, documentId: s.f.ticket.documentId, storageKey: s.f.ticket.storageKey, target: t, status: r.status } });
        continue;
      }
      if (r.status === 409 && /no uploaded file/i.test(err)) {
        await patch(s, { phase: 'ticketed' });
        throw new Stop('interrupted', 'The file is stored. Confirm again to finish attaching it.', { stage: 'register', status: r.status });
      }
      if (r.status >= 500) throw new Stop('interrupted', 'The file is stored. Confirm again to finish attaching it.', { stage: 'register', status: r.status });
      throw new Stop('refused', err || `The vault refused it (status ${r.status}).`, { stage: 'register', status: r.status, error: err });
    }
  }
}

/**
 * The order write: the purchase-orders handler with the card's knobs, as the
 * login, exactly as execute() sends a card without a file. Nothing is
 * finished here. → { outcome: 'done'|'stale'|'refused'|'interrupted', message, detail }.
 */
async function writeOrder(sql, authz, authorization, row, item) {
  const req = item.request || {};
  const call = req.call || {};
  const knobs = Object.assign({}, req.knobs || {});
  if (knobs.rowSeed) knobs.rowSeed = row.id;
  let r;
  try {
    r = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization, mathis: knobs });
  } catch (err) {
    console.error('[mathis-composite] handler threw:', err.message);
    r = { status: 500, body: { error: 'The change did not finish.' } };
  }
  const body = r.body || {};
  const record = (row.card && row.card.record) || 'The order';
  const detail = { stage: 'write', handler: call.handler, method: call.method, answer: { status: r.status, error: body.error || null } };
  if (r.status === 409 && body.error === 'Changed') {
    return { outcome: 'stale', message: body.reason === 'number-taken'
      ? `${record} was taken by another order since this card was made.`
      : `${record} changed since this card was made.`, detail };
  }
  if (r.status === 400 || r.status === 401 || r.status === 403) return { outcome: 'refused', message: String(body.error || 'The change was refused.'), detail };
  if (r.status === 409 || r.status >= 500) {
    return { outcome: 'interrupted', message: r.status === 409
      ? 'Someone else was saving this division\'s purchase orders at the same moment.'
      : 'The order did not finish saving.', detail };
  }
  if (body.deleted || body.moved) return { outcome: 'stale', message: `${record} was ${body.moved ? 'moved' : 'deleted'} since this card was made.`, detail };
  await orderLandedItem(sql, row, item, body.purchaseOrder || item.after);
  await store.log(sql, { companyCode: row.company_code, actionId: row.id, seq: item.seq, event: 'order_saved', userId: authz.userId,
    username: authz.username, division: row.division, detail });
  return { outcome: 'done', detail };
}

/** The order's item, done: its after and after-print, as finish() stores them (the order's Undo checks them). */
async function orderLandedItem(sql, row, item, after) {
  const req = item.request || {};
  const afterPrint = after && req.undoProjection ? poSync.orderFingerprint(after, req.undoProjection) : null;
  await store.setItem(sql, row.id, item.seq, { status: 'done', after: after || null, afterPrint, result: { ok: true, noop: false } });
  item.status = 'done';
}

// ── Endings ─────────────────────────────────────────────────────────────────

function answer(saved, authz, extra) {
  const card = exec().clientCard(saved, authz);
  const st = saved && saved.status;
  const ok = st === 'done';
  const code = ok ? 200 : st === 'interrupted' ? 503 : st === 'stale' || st === 'partial' ? 409 : 403;
  return { status: code, body: Object.assign({ ok, card }, ok ? {} : { error: (card && card.result && card.result.message) || 'Not done.' }, extra || {}) };
}

/** What the files part says, from the items as stored now. */
function fileParts(row, items) {
  const states = fileItemsOf(items).map(it => ({ it, f: files.fileOf(it), req: files.reqOf(it) }));
  for (const s of states) if (s.f.phase === 'registered' && !s.f.documentId && s.f.ticket) s.f.documentId = s.f.ticket.documentId;
  return Object.assign({ states }, files.filedParts(row, states));
}

/**
 * Write the card's end. status: done | partial | interrupted | stale | refused | cancelled.
 */
async function end(sql, row, actor, items, { status, message, lines, event, detail, orderLanded, again, finished, fromStatus }) {
  const parts = fileParts(row, items);
  const card = Object.assign({}, row.card, { status });
  const byseq = new Map(parts.files.map(f => [Number(f.seq), f]));
  card.files = (Array.isArray(card.files) ? card.files : []).map(f => {
    const p = byseq.get(Number(f && f.seq));
    return p && p.filed ? Object.assign({}, f, { filed: true, documentId: p.documentId }) : Object.assign({}, f, { filed: false });
  });
  const poItem = poItemOf(items);
  const landed = Boolean(orderLanded || (poItem && poItem.status === 'done'));
  const orderTouched = landed && poItem ? { kind: 'po', divisions: [row.division], ids: [String(poItem.record_id)] } : null;
  let touched = parts.touched || orderTouched;
  if (parts.touched && orderTouched) touched = Object.assign({}, parts.touched, { also: [orderTouched] });
  card.result = {
    ok: status === 'done', message,
    lines: (lines || []).concat(landed ? parts.lines : []),
    ...(landed && poItem ? { link: exec().linkFor(row.division, poItem.record_id) } : {}),
    ...(parts.links.length ? { links: parts.links } : {}),
    ...(touched ? { touched } : {}),
    ...(parts.files.some(f => f.filed) || landed ? { files: parts.files } : {}),
    ...(landed ? { orderLanded: true } : {}),
    ...(again ? { again } : {}),
    undo: { offered: false, note: '' },
  };
  if (status === 'done' && actor && actor.username) {
    card.confirmedBy = actor.username;
    card.confirmedAt = new Date().toISOString();
  }
  const result = { ok: status === 'done', message, ...(landed ? { orderLanded: true } : {}) };
  const saved = await store.setState(sql, row.id, { status, card, result, finished: finished !== false, fromStatus: fromStatus || 'executing' });
  const who = actor && actor.userId ? actor : { userId: null, username: 'mathis-sweep' };
  await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: event || status, userId: who.userId,
    username: who.username, division: row.division, detail: detail || { message } });
  return saved || Object.assign({}, row, { status, card, result });
}

/**
 * The end of a card whose order is saved: done when every file is attached
 * with its links, else partial, naming what stands, with "Attach the file
 * again" unless the file itself was refused (refusedFile).
 */
async function settled(sql, row, actor, items, { why, detail, fromStatus, refusedFile }) {
  const parts = fileParts(row, items);
  const record = (row.card && row.card.record) || 'The order';
  const label = policy.divisionLabel(row.division);
  const all = parts.states.length > 0 && parts.states.every(s => s.f.phase === 'registered');
  const base = BASE[row.kind];
  const t = parts.states[0] ? parts.states[0].req.target || {} : {};
  if (all) {
    const names = parts.states.map(s => s.req.file.filedName);
    const made = base === 'po.create' ? `Created ${record} in ${label}.` : `Added the delivery to ${record} in ${label}.`;
    const message = `${made} ${names.length === 1 ? `${names[0]} is` : `${names.length} files are`} on it.`;
    const lines = t.via && t.via !== 'own' ? [SAYS.carve(label)] : [];
    return end(sql, row, actor, items, { status: 'done', message, lines, event: 'executed', detail: detail || { message }, orderLanded: true, fromStatus });
  }
  if (!parts.states.length) {
    // A card with no file items (made before its files could be listed): the
    // order is saved, and the card says to check its paperclip.
    const message = 'The order was saved. Its file may not be on it: open the order\'s paperclip to check.';
    return end(sql, row, actor, items, { status: 'partial', message, event: 'settled_partial', detail: detail || { message }, orderLanded: true, fromStatus });
  }
  const missing = parts.states.filter(s => s.f.phase !== 'registered').map(s => s.req.file.filedName);
  const nameList = missing.join(' and ');
  const message = `${record} was saved; ${nameList} could not be attached.${why ? ` ${files.reasonSentence ? files.reasonSentence(why) : why}` : ''}`;
  // Typed as the next question: "the file" makes it a filing request with no
  // file on the message, and each name is the library title it attaches,
  // quoted, so no word of a name is read as the user's own ("Export to
  // Excel.pdf" asks for no file to be made). Never offered when the file was
  // refused at Confirm (no longer one this login can open, or not to this
  // order's readers): a new card for it would be refused the same way, and
  // the message already says why.
  const quoted = missing.map(n => `"${n}"`).join(' and ');
  const again = refusedFile ? null : { message: `Attach the ${missing.length > 1 ? 'files' : 'file'} ${quoted} to ${record} again` };
  return end(sql, row, actor, items, { status: 'partial', message, event: 'partial', detail: detail || { why: why || null }, orderLanded: true, again, fromStatus });
}

// ── Settle, sweep, cancel ───────────────────────────────────────────────────

/**
 * A card left executing (or claimed for its clean-up): never done by the
 * order alone. Order saved and every file attached: done; order saved, a
 * file not: partial. Nothing saved: executing → interrupted (Confirm again
 * re-runs it with the same ids); claimed for clean-up → its cost rows
 * released, its stored copies dropped, cancelled.
 * → the row as left, or null when it could not be judged.
 */
async function judge(sql, row, actor, { authorization, release }) {
  const X = exec();
  const items = await store.getItems(sql, row.id);
  const poItem = poItemOf(items);
  if (!poItem) return null;
  let l;
  try { l = poItem.status === 'done' ? { landed: true, order: poItem.after } : await X.landed(sql, row, poItem); } catch (err) {
    console.error('[mathis-composite] check failed:', err.message);
    return null;
  }
  const from = row.status;
  if (l.landed) {
    if (poItem.status !== 'done') await orderLandedItem(sql, row, poItem, l.order);
    for (const it of fileItemsOf(items)) {
      const f = files.fileOf(it);
      const docId = f.documentId || (f.ticket && f.ticket.documentId);
      if (!docId || f.phase === 'registered') continue;
      const fl = await files.fileLanded(sql, row, it, docId, f);
      if (fl.landed) {
        await store.patchItem(sql, row.id, it.seq, { status: 'done', file: { phase: 'registered', documentId: docId, afterPrint: fl.print, uploadedAt: isoText(fl.doc.uploaded_at) } });
      }
    }
    const fresh = await store.getItems(sql, row.id);
    // Not-attached copies are dropped once the card ends partial.
    const saved = await settled(sql, row, actor, fresh, { fromStatus: from, detail: { settled: true } });
    if (saved.status === 'partial') await files.dropMintedKeys(sql, row, fileItemsOf(fresh), authorization);
    return saved;
  }
  if (!release) {
    if (from !== 'executing') return row;
    const who = actor && actor.userId ? actor : { userId: null, username: 'mathis-sweep' };
    const card = Object.assign({}, row.card, { status: 'interrupted' });
    card.result = { ok: false, message: 'The last attempt did not finish. Nothing was saved yet. Confirm again, or cancel.', lines: [], undo: { offered: false, note: '' } };
    const saved = await store.setState(sql, row.id, { status: 'interrupted', card, fromStatus: 'executing' });
    await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'interrupted', userId: who.userId, username: who.username, division: row.division });
    return saved || row;
  }
  // Nothing saved: G0's clean-up (cost rows released, minted keys dropped, cancelled).
  return X.compositeDefault(sql, row, actor, { authorization });
}

function settle(sql, row, actor) {
  return judge(sql, row, actor, { release: false });
}

function sweep(sql, row) {
  return judge(sql, row, null, { release: true });
}

async function cancel({ sql, authz, authorization, caps }, row, threadId) {
  const X = exec();
  if (!hasCap(caps)) return { status: 409, body: { ok: false, error: SAYS.oldConsole, card: X.clientCard(row, authz) } };
  const co = authz.companyCode;
  const claimed = await store.claimRelease(sql, { id: row.id, companyCode: co, userId: authz.userId, threadId });
  if (!claimed) {
    const now = await store.getAction(sql, { id: row.id, companyCode: co, userId: authz.userId });
    if (now && now.status === 'cancelled') return { status: 200, body: { ok: true, card: X.clientCard(now, authz) } };
    return { status: 409, body: { ok: false, error: 'This card can no longer be cancelled.', card: X.clientCard(now || row, authz) } };
  }
  let r = null;
  try { r = await judge(sql, claimed, authz, { authorization, release: true }); } catch (err) {
    console.error('[mathis-composite] cancel failed:', err.message);
  }
  if (!r) {
    await X.unclaimRelease(sql, claimed).catch(() => {});
    return { status: 503, body: { ok: false, error: 'The cancel did not finish. Try again.', card: X.clientCard(row, authz) } };
  }
  if (r.status === 'cancelled') return { status: 200, body: { ok: true, card: X.clientCard(r, authz) } };
  return { status: 409, body: { ok: false, error: (r.card && r.card.result && r.card.result.message) || 'The order was saved.', card: X.clientCard(r, authz) } };
}

// ── Undo ────────────────────────────────────────────────────────────────────

/**
 * Undo on a composite card: a file's take-back by its seq (seq 2 and up,
 * mode trash or unlink), or the order's Undo (mode 'order', no seq, or seq 1):
 * po.delete for a new order, the change back for a delivery, at the level
 * that undo takes, within 24 hours, on a done card or a partial one whose
 * order was saved.
 */
async function undo({ sql, authz, authorization }, row, { threadId, today, seq, mode, caps }) {
  const X = exec();
  const refuse = (status, error) => ({ status, body: { ok: false, error, card: X.clientCard(row, authz) } });
  if (!hasCap(caps)) return refuse(409, SAYS.oldConsole);
  const n = seq == null || seq === '' ? null : Number(seq);
  if (mode !== 'order' && n != null && n > PO_SEQ) return files.takeBack({ sql, authz, authorization }, row, { threadId, seq: n, mode });
  if (mode !== 'order' && (mode === 'trash' || mode === 'unlink')) return refuse(400, 'Say which file to take back.');
  const landedOrder = row.status === 'done' || (row.status === 'partial' && row.result && row.result.orderLanded);
  if (!landedOrder) return refuse(409, 'There is nothing to undo on this card.');
  const base = BASE[row.kind];
  const inv = X.INVERSE[base];
  if (!row.finished_at || Date.now() - Date.parse(row.finished_at) > store.UNDO_MS) return refuse(409, 'Undo was offered for 24 hours, and that time is up.');
  const rec = (row.card && row.card.record) || 'the order';
  const ok = policy.allowed(authz, inv, row.division);
  if (!ok.ok) {
    return refuse(403, policy.centralUndoNote(ok)
      || (inv === 'po.delete' ? `Undo is not available at your level. Ask a level 3 user to delete ${rec}.` : ok.reason));
  }
  const items = await store.getItems(sql, row.id);
  const item = poItemOf(items);
  if (!item || item.status !== 'done') return refuse(409, 'There is nothing to undo on this card.');
  const req = item.request || {};
  const cur = await X.currentOrder(authorization, item);
  if (cur.error) return refuse(503, cur.error);
  if (req.undoProjection && (!cur.order || poSync.orderFingerprint(cur.order, req.undoProjection) !== item.after_print)) {
    return refuse(409, `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.`);
  }
  const actionId = store.newActionId();
  // The order's own title: the Undo card is read in the change log, and never
  // names the file.
  const titleBase = (row.card && row.card._titleBase) || txt(row.card && row.card.title).replace(/, with .*$/, '');
  const b = new preview.Build({ sql, authz, authorization, threadId, turnId: null, actionId,
    message: `Undo: ${titleBase}`, chain: [], today: today || new Date().toISOString().slice(0, 10), attachments: [] });
  let out;
  if (inv === 'po.delete') out = await preview.buildDelete(b, null, { division: row.division, order: cur.order });
  else out = await X.buildRevert(b, Object.assign({}, row, { kind: base }), item, cur.order);
  if (!out || !out.card) return refuse(409, (out && (out.error || out.refused)) || 'An undo card could not be made.');
  out.card.undoOf = row.id;
  out.card.title = `Undo: ${out.card.title}`;
  const saved = await store.saveForTurn(sql, {
    id: actionId, companyCode: authz.companyCode, userId: authz.userId, username: authz.username, threadId, turnId: null,
    sourceText: `Undo of ${row.id}`, kind: out.kind, verb: out.verb, division: out.division, status: 'proposed', card: out.card,
    undoOf: row.id,
  }, out.items);
  if (!saved.row) return refuse(503, 'The undo card could not be saved.');
  await require('./propose').afterNewCard(sql, authz, saved.row, out);
  return { status: 200, body: { ok: true, card: X.clientCard(saved.row, authz) } };
}

// ── The card as a reader sees it ────────────────────────────────────────────

/**
 * files.viewFor (the file part redacted for any reader but the asker), then:
 * a non-asker's copy keeps the order's own line ("PO-0120 was saved."); the
 * asker's copy of a card whose order was saved offers the order's Undo, at
 * the level they hold now, within its 24 hours.
 */
function view(card, row, authz) {
  const X = exec();
  let out = files.viewFor(card, row, authz);
  if (!out) return out;
  const asker = isAsker(row, authz);
  const landedOrder = card.result && card.result.orderLanded;
  const record = (card && card.record) || 'The order';
  if (!asker) {
    // Every name but a filed file's is masked: the title, the file's row,
    // the "read from" labels, where it goes, the typed request.
    const filed = new Set((card.files || []).filter(f => f && f.filed).map(f => txt(f.filedName)));
    const names = (Array.isArray(card._fileNames) ? card._fileNames : []).concat((card.files || []).map(f => f && f.filedName), (card.notIncluded || []).map(x => x && x.name))
      .map(bareTitle).filter(n => n && !filed.has(n));
    out = maskNames(out, names, maskFor(row));
    if (!out.result) return out;
    if (landedOrder && row.status !== 'done') {
      const shown = (out.files || []).filter(f => f && f.filed).map(f => f.filedName);
      out.result = Object.assign({}, out.result, { message: `${record} was saved.${shown.length ? ` Attached: ${shown.join(', ')}.` : ''}` });
    }
    out.result = Object.assign({}, out.result);
    delete out.result.again;
    return out;
  }
  if (!out.result) return out;
  if (landedOrder && ['done', 'partial'].includes(row.status)) {
    const finished = row.finished_at ? new Date(row.finished_at).getTime() : NaN;
    const expired = !Number.isFinite(finished) || Date.now() - finished > store.UNDO_MS;
    const base = BASE[row.kind];
    const u = expired ? { offered: false, note: 'Undo was offered for 24 hours, and that time is up.' }
      : X.undoOffer(authz, Object.assign({}, row, { kind: base }), null, true, false);
    // The 24 hours count from when the card finished, not from this read.
    if (u.offered) u.until = new Date(finished + store.UNDO_MS).toISOString();
    out.result = Object.assign({}, out.result, { undo: u });
  }
  return out;
}

module.exports = {
  PO_SEQ, BASE, FOR_BASE, SAYS, ORDER_MS, COPY_MIN_MS, CENT,
  isComposite, hasCap, wanted, prepare, levelFirst, wrap, plainAlready, invoiceCheck, alreadyBooked, newLines, printedTotal,
  guard, run, settle, sweep, cancel, undo, view, judge, privateView, maskNames,
};
