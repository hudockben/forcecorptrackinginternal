'use strict';
/**
 * The card: built on the server from a fresh read at the user's level
 * (PLAN 1.5), never from the model's prose.
 *
 *   - Reads go through the page's own GET handlers, as this login.
 *   - Every value on the card was resolved here (resolve.js) and anchored to
 *     what the user typed (or, for a delivery's figures and the order's
 *     description and supplier, to a document attached to this turn).
 *   - The number rule: one more than the highest PO-#### in the division's
 *     list, its retired numbers (deleted and moved-out orders) and the numbers
 *     its Daily Tracking rows carry (the GET's retiredNumbers).
 *   - The dry-run derivation: the Daily Tracking rows a new order would pick
 *     up are listed before it is saved.
 *   - "Also changes" statements are counts, never job-cost dollars.
 *   - Each item stores the fingerprint of what the card shows
 *     (poSync.orderFingerprint), the handler request to run, and what the
 *     record should look like afterwards (for the stuck-row check).
 *
 * A builder answers one of:
 *   { kind, verb, division, record, card, items }   a card to confirm
 *   { needs, kind, division }                       a question for the user
 *   { error }                                       a correction for the model
 *   { refused }                                     the policy says no
 */

const poSync = require('../po-sync');
const auth = require('../auth');
const policy = require('./policy');
const registry = require('./registry');
const R = require('./resolve');
const store = require('./store');
const rowKinds = require('./kinds');

const HEADER_KEYS = poSync.HEADER_KEYS;
const LINE_KEYS = poSync.LINE_KEYS;
const SUMMARY_FIELDS = ['po_number', 'project_id', 'cost_code', 'sub_code', 'title', 'supplier', 'status'];
const DOC_FIELDS_DELIVERY = ['date', 'qty', 'unit_cost', 'tax_pct', 'invoice_num'];

function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
function txt(v) { return v == null ? '' : String(v); }
function uniq(a) { return [...new Set(a)]; }

function stripOrder(o) {
  const c = clone(o) || {};
  delete c._division;
  return c;
}

// ── The build context ───────────────────────────────────────────────────────

/**
 * ctx: { sql, authz, authorization, threadId, turnId, actionId, message, chain, today, attachments, multi }
 *   multi  the console draws a card of several records (G6)
 */
class Build {
  constructor(ctx) {
    this.ctx = ctx;
    this.sql = ctx.sql;
    this.authz = ctx.authz;
    this.co = ctx.authz.companyCode;
    this.username = ctx.authz.username;
    this.today = ctx.today;
    this.typed = [ctx.message].concat(Array.isArray(ctx.chain) ? ctx.chain : []).filter(Boolean).map(String);
    // The message and the chain's words of this same tool's questions only
    // (propose.js ownChain): never another kind's question's words.
    this.ownTyped = [ctx.message].concat(Array.isArray(ctx.ownChain) ? ctx.ownChain : []).filter(Boolean).map(String);
    this.docs = (ctx.attachments || []).filter(a => a && typeof a.text === 'string' && a.text);
    // Lane G (./composite.js): a picture's stored read and a document from an
    // earlier message, read only for a card that attaches that document.
    this.poDocs = [];
    this._lists = {};
    this._catalog = null;
  }
  async list(division) {
    if (!this._lists[division]) this._lists[division] = await R.loadList(this.ctx.authorization, division);
    return this._lists[division];
  }
  async catalog() {
    if (!this._catalog) this._catalog = await R.loadCatalog(this.ctx.authorization);
    return this._catalog;
  }
  async projects(division) {
    if (!auth.PO_JOB_DIVISIONS.includes(division)) return [];
    const c = await this.catalog();
    return (c.divisions && c.divisions[division] && c.divisions[division].projects) || [];
  }
  async job(division, id) {
    if (!id) return null;
    return (await this.projects(division)).find(p => String(p.id) === String(id)) || null;
  }
  async jobName(division, id) {
    if (!id) return '';
    const j = await this.job(division, id);
    return j ? R.jobLabel(j) : 'a job not on the job list';
  }
  async codesText(division, projectId, cost, sub) {
    const code = [cost, sub].filter(Boolean).join(' / ');
    if (!code) return '';
    const j = await this.job(division, projectId);
    const hit = j && (j.codes || []).find(c => txt(c.cost_code) === txt(cost) && txt(c.sub_code) === txt(sub));
    return hit && hit.description ? `${code} ${hit.description}` : code;
  }
  inTyped(value) { return R.anchoredWords(value, this.typed); }
  /** A cost or sub code typed as a code, never a quantity, price or date that reads the same (R.codeTyped). */
  codeInTyped(value, costCodes) { return R.codeTyped(value, this.typed, costCodes); }
  inTypedOrDocs(value) { return R.anchoredWords(value, this.typed.concat(this.docs.map(d => d.text))); }
  numTypedOrDocs(n) { return R.anchoredNumber(n, this.typed.concat(this.docs.map(d => d.text))); }
  dateTypedOrDocs(iso) { return R.anchoredDate(iso, this.typed.concat(this.docs.map(d => d.text)), this.today); }
  tier(division) { return policy.tierFor(this.authz, division); }
}

// ── Card pieces ─────────────────────────────────────────────────────────────

function row(key, label, after, extra) {
  return Object.assign({ key, label, after: txt(after) }, extra || {});
}

// An item only a tier that sees `need` is shown (registry.tierSeesTag). With
// `alt`, a reader who does not see the tag is shown `alt` in its place
// instead of nothing: the same item without what the tag guards.
function tagged(text, need, alt) {
  if (!need) return text;
  return alt == null ? { text, need } : { text, need, alt };
}

function deliveryText(l, jobText) {
  const qty = R.num(l.qty), uc = R.num(l.unit_cost);
  const bits = [];
  if (qty != null || uc != null) {
    bits.push(`${R.qtyText(qty || 0)} × ${R.money(uc || 0)} = ${R.money(poSync.lineAmt(l))}`);
  }
  const pct = R.num(l.tax_pct);
  if (pct) bits.push(`+ ${R.qtyText(pct)}% tax (${R.money(poSync.lineTax(l))})`);
  if (l.invoice_num) bits.push(`invoice ${l.invoice_num}`);
  if (l.employee) bits.push(`received by ${l.employee}`);
  if (jobText) bits.push(`for ${jobText}`);
  return bits.join(' · ');
}

function lineDay(l) {
  return R.shortDate(l && l.date) || 'undated';
}

/**
 * Where a delivery is charged, as its card text says it: nothing on the
 * order's own job when that is the job's only row on the order, the job's name
 * on another job, and the job with its codes where the order books that job
 * under several sub codes (one invoice charged to a job's Flatwork and Curb):
 * there the job alone does not say which. A Daily Tracking delivery is charged
 * on its row, under the row's own codes (the page's _poLineEntryLabel).
 */
async function lineJobText(b, division, order, line) {
  const j = poSync.lineJob(order, line);
  if (!j.project_id) return '';
  if (poSync.jobEntriesOn(order, j.project_id).length < 2) return j.split ? b.jobName(division, j.project_id) : '';
  const codes = poSync.isDailyLine(line) ? { cost_code: txt(line.cost_code), sub_code: txt(line.sub_code) } : j;
  const text = await b.codesText(division, j.project_id, codes.cost_code, codes.sub_code);
  return `${await b.jobName(division, j.project_id)} \u00b7 ${text || 'no sub code'}`;
}

/** One of the order's rows ({ project_id, cost_code, sub_code }) named by its job and codes. */
async function entryText(b, division, e) {
  if (!e || !e.project_id) return 'the order\'s own job';
  return `${await b.jobName(division, e.project_id)} \u00b7 ${await b.codesText(division, e.project_id, e.cost_code, e.sub_code) || 'no sub code'}`;
}

async function summaryOf(b, division, o) {
  const bits = [o.po_number || 'No number'];
  if (o.project_id) bits.push(await b.jobName(division, o.project_id));
  if (o.supplier) bits.push(o.supplier);
  if (o.title) bits.push(o.title);
  return bits.join(' · ');
}

function baseCard(b, { kind, division, title, record, summary }) {
  const now = Date.now();
  return {
    v: 1,
    id: b.ctx.actionId,
    thread: b.ctx.threadId,
    status: 'proposed',
    kind,
    verb: registry.VERB[kind],
    danger: registry.DANGER.has(kind),
    title,
    record: record || null,
    division,
    divisionLabel: policy.divisionLabel(division),
    request: txt(b.ctx.message).replace(/\s+/g, ' ').trim().slice(0, 140),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + store.CARD_TTL_MS).toISOString(),
    summary: summary || null,
    blocks: [],
    sections: [],
    notes: [],
    warnings: [],
    confirm: { label: 'Confirm', typed: null, prompt: null },
    result: null,
    needs: null,
    undoOf: null,
    // The stale card this one was made again from (execute.js rebuild).
    follows: null,
  };
}

function section(card, key, heading, items) {
  const list = (items || []).filter(Boolean);
  if (list.length) card.sections.push({ key, heading, items: list });
}

/**
 * A block's summary under its heading. The heading already names the record
 * (its PO number), so a summary that starts with that number says it once:
 * "PO-0116 · Riverside Complex · …", not "PO-0116 · PO-0116 · …".
 */
function blockSummary(bl) {
  if (!bl || !bl.summary) return '';
  const s = txt(bl.summary), h = txt(bl.heading);
  if (!h) return s;
  if (s === h) return '';
  return s.startsWith(h + ' \u00b7 ') ? s.slice(h.length + 3) : s;
}

/**
 * The card as `authz` may see it now: rows, sections and items on the
 * allow-list for the reader's tier (registry.CARD_FIELDS), tagged items only
 * where the tier sees the tag, and nothing internal (keys starting "_").
 * Every string stays a string; items come out as plain strings.
 */
function cardAllow(card, authz) {
  const division = card.division;
  // A row kind's tier is the reader's level in the card's division (kinds/);
  // a purchase-order or file card's is the PO tier, as before.
  // docs8 B: a Safety Center post at the Safety Center's own level (its
  // supervisors), as its page shows the documents to post.
  const tier = card.kind === 'safety.document.post'
    ? (authz && require('../safety').safetyCapabilities(authz).canManage ? 'level3' : 'none')
    : rowKinds.isRowKind(card.kind) ? rowKinds.tierFor(card.kind, authz, division) : policy.tierFor(authz, division);
  return { tier, allow: (registry.CARD_FIELDS[card.kind] || {})[tier] || { rows: [], sections: [], tags: [] } };
}

/**
 * Does this reader's level see nothing of a row kind's card now? Cards are
 * their owner's alone, so this is the owner after a role change (moved to
 * sales, or off the division): every text on the card names the record (the
 * material, vendor, contact, its typed name), so none of it is shown.
 */
function cardHidden(card, authz) {
  if (!card || typeof card !== 'object' || !rowKinds.isRowKind(card.kind)) return false;
  const { allow } = cardAllow(card, authz);
  return !allow.rows.length && !allow.sections.length;
}

/** A hidden card (cardHidden): its state and its division, and no text of the record. */
function hiddenCard(card) {
  const label = txt(card.divisionLabel) || policy.divisionLabel(card.division);
  const out = {
    v: card.v, id: card.id, thread: card.thread, status: card.status, kind: card.kind, verb: card.verb, danger: Boolean(card.danger),
    title: `A change card you made in ${label}`, record: null, division: card.division, divisionLabel: label, request: '',
    createdAt: card.createdAt || null, expiresAt: card.expiresAt || null, summary: null,
    blocks: [], sections: [], notes: [], warnings: [],
    confirm: { label: txt(card.confirm && card.confirm.label) || 'Confirm', typed: null, prompt: null },
    result: null, needs: null, undoOf: card.undoOf || null, follows: card.follows || null,
  };
  if (card.needs) {
    out.needs = { question: 'This question is not available at your level now.', field: txt(card.needs.field), choices: [], kept: '',
      expiresAt: card.needs.expiresAt || card.expiresAt || null };
  }
  if (card.result) {
    out.result = { ok: Boolean(card.result.ok), message: card.result.ok ? 'Done.' : 'Not done.', lines: [], undo: { offered: false, note: '' } };
  }
  return out;
}

// The text a delete card asks for, set apart from the words around it on
// every console and panel, old or new, desktop or phone: "Type
// “PO-0118” to delete", not "Type PO-0118 to delete". The stored card
// keeps the plain prompt; what is typed is matched as before.
function typedPrompt(confirm) {
  const p = txt(confirm.prompt);
  const t = txt(confirm.typed);
  if (!p || !t || !(p === `Type ${t}` || p.startsWith(`Type ${t} `))) return confirm.prompt;
  return `Type \u201c${t}\u201d${p.slice(5 + t.length)}`;
}

function filterCard(card, authz) {
  if (!card || typeof card !== 'object') return null;
  const division = card.division;
  const { tier, allow } = cardAllow(card, authz);
  if (rowKinds.isRowKind(card.kind) && !allow.rows.length && !allow.sections.length) return hiddenCard(card);
  const sees = tag => registry.tierSeesTag(authz, division, tier, tag);
  const itemOut = it => {
    if (it && typeof it === 'object') return sees(it.need) ? txt(it.text) : (it.alt == null ? null : txt(it.alt));
    return txt(it);
  };
  const out = {};
  for (const [k, v] of Object.entries(card)) {
    if (k.startsWith('_')) continue;
    out[k] = v;
  }
  // The words typed for a row kind's card name the values it sets: a reader
  // whose level now drops any of the card's rows (its owner moved down, to
  // sales or level 1) is not shown them either, as hiddenCard shows none.
  if (rowKinds.isRowKind(card.kind) && (Array.isArray(card.blocks) ? card.blocks : [])
    .some(bl => (Array.isArray(bl.rows) ? bl.rows : []).some(r => r && !allow.rows.includes(r.key)))) out.request = '';
  out.blocks = (Array.isArray(card.blocks) ? card.blocks : []).map(bl => ({
    heading: txt(bl.heading),
    ...(blockSummary(bl) ? { summary: blockSummary(bl) } : {}),
    rows: (Array.isArray(bl.rows) ? bl.rows : []).filter(r => r && allow.rows.includes(r.key) && (!r.need || sees(r.need)))
      .map(r => {
        const o = { key: r.key, label: txt(r.label), after: txt(r.after) };
        if (r.before !== undefined) o.before = txt(r.before);
        if (r.badge) o.badge = txt(r.badge);
        if (r.source) o.source = txt(r.source);
        // docs8 F2: a tag card's people, each on its own (the same names as `after`).
        if (Array.isArray(r.chips) && r.chips.length) o.chips = r.chips.map(txt).filter(Boolean).slice(0, 50);
        return o;
      }),
  })).filter(bl => bl.rows.length || bl.summary);
  out.sections = (Array.isArray(card.sections) ? card.sections : [])
    .filter(s => s && allow.sections.includes(s.key))
    .map(s => ({ key: s.key, heading: txt(s.heading), items: (s.items || []).map(itemOut).filter(x => x != null && x !== '') }))
    .filter(s => s.items.length);
  out.notes = (card.notes || []).map(itemOut).filter(Boolean);
  out.warnings = (card.warnings || []).map(itemOut).filter(Boolean);
  if (card.needs) {
    const n = card.needs;
    out.needs = {
      question: txt(n.question),
      field: txt(n.field),
      choices: (n.choices || []).filter(c => c && (!c.need || sees(c.need))).map(c => ({ label: txt(c.label), value: txt(c.value) })),
      kept: txt(n.kept),
      expiresAt: n.expiresAt || card.expiresAt || null,
    };
  }
  if (card.result) {
    const r = card.result;
    out.result = {
      ok: Boolean(r.ok),
      message: txt(r.message),
      lines: (r.lines || []).map(itemOut).filter(Boolean),
      ...(r.noop ? { noop: true } : {}),
      ...(r.link ? { link: { href: txt(r.link.href), label: txt(r.link.label) } } : {}),
      ...(r.touched && Array.isArray(r.touched.ids) ? { touched: touchedOut(r.touched) } : {}),
      // A file card's done result (PR 1F): one vault link per filed file, and
      // per file what can be taken back now (./files.js).
      ...(Array.isArray(r.links) ? { links: r.links.filter(l => l && l.id).map(l => ({
        kind: 'vault', division: txt(l.division), id: txt(l.id), ...(l.poId ? { poId: txt(l.poId) } : {}),
        ...(l.name ? { name: txt(l.name) } : {}),
      })) } : {}),
      ...(Array.isArray(r.files) ? { files: r.files.map(fileResultOut).filter(Boolean) } : {}),
      // Lane G: a card whose order was saved, and its "Attach the file again".
      ...(r.orderLanded ? { orderLanded: true } : {}),
      ...(r.again && r.again.message ? { again: { message: txt(r.again.message) } } : {}),
      // retry (G6): a partial card of several records offers Retry undo.
      undo: r.undo ? { offered: Boolean(r.undo.offered), ...(r.undo.until ? { until: r.undo.until } : {}), ...(r.undo.retry ? { retry: true } : {}),
        note: txt(r.undo.note) }
        : { offered: false, note: '' },
    };
  }
  if (card.confirm && typeof card.confirm === 'object' && card.confirm.prompt) out.confirm = Object.assign({}, card.confirm, { prompt: typedPrompt(card.confirm) });
  return out;
}

/**
 * What a done change touched, for the console's 'fct-records' message. Kept
 * an object for every widget: { kind:'po', divisions, ids } for an order, and
 * for a filed file (PR 1F) { kind:'doc', divisions, ids (the orders it is on),
 * poIds, poLineIds, projectIds, documentIds }; a row kind's { kind, divisions,
 * ids, also? }.
 */
const ROW_RECORDS = [...new Set(Object.values(rowKinds.KINDS).map(k => k.records).filter(k => k && k !== 'po' && k !== 'doc'))];
function touchedOut(t) {
  const list = v => (Array.isArray(v) ? v : []).map(txt).filter(Boolean);
  if (t && t.kind === 'doc') {
    // also: the other records the change touched (a row's Detach: the
    // Procurement sheet), each its own message (m18 and later announce them).
    // Lane G: the order a card made with its file ({ kind: 'po' }).
    const also = (Array.isArray(t.also) ? t.also : []).filter(x => x && (ROW_RECORDS.includes(x.kind) || x.kind === 'po'))
      .map(x => ({ kind: x.kind, divisions: list(x.divisions), ids: list(x.ids) }));
    return { kind: 'doc', divisions: list(t.divisions), ids: list(t.ids), poIds: list(t.poIds), poLineIds: list(t.poLineIds),
      projectIds: list(t.projectIds), documentIds: list(t.documentIds), ...(also.length ? { also } : {}) };
  }
  // A row kind's records message (PR 3): the kind open pages listen for.
  // also (G6): the other records it moved (a supplier rename's contacts,
  // Procurement rows and purchase orders), each its own message.
  if (t && typeof t.kind === 'string' && ROW_RECORDS.includes(t.kind)) {
    const also = (Array.isArray(t.also) ? t.also : []).filter(x => x && (ROW_RECORDS.includes(x.kind) || x.kind === 'po'))
      .map(x => ({ kind: x.kind, divisions: list(x.divisions), ids: list(x.ids) }));
    // documentIds (docs8 B): a Safety Center post is a file card, which the
    // console announces by its new documents.
    return { kind: t.kind, divisions: list(t.divisions), ids: list(t.ids), ...(also.length ? { also } : {}),
      ...(Array.isArray(t.documentIds) ? { documentIds: list(t.documentIds) } : {}) };
  }
  return { kind: 'po', divisions: list(t && t.divisions), ids: list(t && t.ids) };
}

/** One file of a done file card, as the console draws it: its name, and what can be taken back. */
function fileResultOut(f) {
  if (!f || typeof f !== 'object') return null;
  const offer = o => (o && typeof o === 'object'
    ? { offered: Boolean(o.offered), ...(o.until ? { until: txt(o.until) } : {}), note: txt(o.note) } : { offered: false, note: '' });
  return {
    seq: Number(f.seq) || 0, name: txt(f.name), filed: Boolean(f.filed),
    ...(f.documentId ? { documentId: txt(f.documentId) } : {}),
    trash: offer(f.trash), unlink: offer(f.unlink),
  };
}

/** What the model is told about a card: the filtered card as text. No action id. */
function modelView(card, opts) {
  const c = card;
  const lines = [];
  if (c.needs) {
    lines.push(`QUESTION FOR THE USER (no card was made): ${c.needs.question}`);
    if (c.needs.choices && c.needs.choices.length) lines.push('Choices: ' + c.needs.choices.map(x => x.label).join(' | '));
    lines.push('Ask the user exactly this, in one short line, and stop. Do not pick for them.');
    return lines.join('\n');
  }
  lines.push(`CARD: ${c.title}${c.summary ? ` (${c.summary})` : ''}`);
  for (const bl of (c.blocks || [])) {
    for (const r of (bl.rows || [])) {
      lines.push(`- ${r.label}: ${r.before !== undefined ? `${r.before || '(blank)'} -> ` : ''}${r.after || '(blank)'}`);
    }
  }
  for (const s of (c.sections || [])) {
    lines.push(`${s.heading}:`);
    s.items.forEach(i => lines.push(`  - ${i}`));
  }
  (c.warnings || []).forEach(w => lines.push(`Warning: ${w}`));
  (c.notes || []).forEach(n => lines.push(`Note: ${n}`));
  if (opts && opts.existing) lines.push('This is the card already made for this message.');
  lines.push(c.danger
    ? `Awaiting the user's confirm: they must type ${c.confirm && c.confirm.typed} on the card and press ${c.confirm && c.confirm.label}. Nothing has been changed. Do not say it is done.`
    : 'Awaiting the user\'s confirm on the card. Nothing has been changed yet. Do not say it is done; say the card is ready to confirm, in one short line.');
  return lines.join('\n');
}

// ── Shared resolution ───────────────────────────────────────────────────────

const DIVISION_WORDS = {
  turf: [['turf']], paving: [['paving']], kiewit: [['pinetree'], ['kiewit', 'pinetree']],
  mansio: [['mansio']], quarry: [['quarry']], purchase_orders: [['general'], ['purchasing'], ['general', 'purchasing']],
};

/** Did the user name this division? */
function divisionTyped(b, d) {
  const sets = DIVISION_WORDS[d] || [];
  const toks = new Set(b.typed.flatMap(t => R.tokens(t)));
  if (sets.some(s => s.every(w => toks.has(w)))) return true;
  // "kiewit" alone names Pinetree only when Mansio is not also named.
  if (d === 'kiewit' && toks.has('kiewit') && !toks.has('mansio')) return true;
  return false;
}

function needs(field, question, choices, extra) {
  return Object.assign({ needs: { field, question, choices: (choices || []).slice(0, R.MAX_CHOICES) } }, extra || {});
}

function divisionChoices(divs) {
  return divs.map(d => ({ label: policy.divisionLabel(d), value: policy.divisionLabel(d) }));
}

function jobChoices(projects) {
  return (projects || []).map(p => ({ label: R.jobLabel(p), value: R.jobLabel(p) }));
}

function codeChoices(codes) {
  return (codes || []).map(c => ({ label: R.codeLabel(c), value: R.codeLabel(c) }));
}

/** A job of `division` the user named: { job } | needs | error. */
async function resolveJob(b, division, text, { question } = {}) {
  const projects = await b.projects(division);
  const m = R.matchJob(projects, text);
  if (m.job) {
    if (!b.inTyped(text) && !b.inTyped(m.job.name) && !(m.job.jobNumber && b.inTyped(m.job.jobNumber))) {
      return needs('job', question || 'Which job is this for?', jobChoices([m.job]));
    }
    return { job: m.job };
  }
  const q = m.choices && m.choices.length && !m.none
    ? `"${String(text).slice(0, 60)}" matches more than one job. Which job is this for?`
    : (question || `No job on your ${policy.divisionLabel(division)} list matches "${String(text).slice(0, 60)}". Which job is this for?`);
  return needs('job', q, jobChoices(m.choices || []));
}

/** The cost/sub code pair of `job`: { code } | needs. */
function resolveCodes(b, job, cost, sub) {
  const m = R.matchCodes(job, cost, sub);
  if (m.code) {
    // Each part as the user typed it as a code: "20 yards" types no sub code 20.
    const typed = (!cost || b.codeInTyped(cost)) && (!sub || b.codeInTyped(sub, [cost, m.code.cost_code].filter(Boolean)));
    const descTyped = m.code.description && b.inTyped(m.code.description);
    if (typed || descTyped) return { code: m.code };
    return needs('codes', `Which cost code on ${R.jobLabel(job)}?`, codeChoices([m.code]));
  }
  return needs('codes', m.choices && m.choices.length && !m.none
    ? `More than one cost code on ${R.jobLabel(job)} fits. Which one?`
    : `Which cost code on ${R.jobLabel(job)}?`, codeChoices(m.choices || []));
}

/** A supplier as stored: the list's spelling for level 3 and up on an exact match, else as typed. */
async function resolveSupplier(b, division, text) {
  const s = String(text || '').trim();
  if (!s) return { value: '' };
  if (!b.inTypedOrDocs(s)) return { error: `The supplier "${s.slice(0, 60)}" is not in what the user typed or attached. Use the supplier as the user gave it, or ask them.` };
  if (!policy.seesVendors(b.authz, division)) return { value: s };
  const c = await b.catalog();
  const names = (c.vendors || []).filter(v => !v.divisions || !v.divisions.length || v.divisions.includes(division)
    || division === auth.PO_GENERAL_DIVISION || division === 'quarry').map(v => v.name);
  const m = R.matchName(names, s);
  if (m.name) return { value: m.name };
  return { value: s, warning: m.choices && m.choices.length
    ? tagged(`"${s}" is not on the supplier list and is saved as typed. Close names on the list: ${m.choices.join(', ')}.`, 'vendors')
    : null };
}

async function resolveEmployee(b, division, text) {
  const s = String(text || '').trim();
  if (!s) return { value: '' };
  if (!b.inTyped(s)) return { error: `"${s.slice(0, 60)}" as who received it is not in what the user typed. Leave it out or ask them.` };
  const c = await b.catalog();
  const names = (c.employees || []).filter(e => !e.divisions || e.divisions.includes(division) || !auth.PO_SOURCE_DIVISIONS.includes(division)).map(e => e.name);
  const m = R.matchName(names, s);
  if (m.name) return { value: m.name };
  return needs('employee', `Who received it? No one on the employee list is called "${s.slice(0, 60)}".`,
    (m.choices || []).map(n => ({ label: n, value: n })));
}

/** Source labels: only for a field whose value is in an attached document this user can read. */
function sourceLabel(b, sources, path, value) {
  if (!sources || typeof sources !== 'object') return null;
  const id = sources[path];
  if (!id) return null;
  const doc = b.docs.find(d => String(d.id) === String(id));
  if (!doc) return null;
  const v = typeof value === 'number' ? value : String(value == null ? '' : value);
  const ok = typeof v === 'number' || /^\d/.test(String(v))
    ? (R.anchoredNumber(Number(v), [doc.text]) || R.anchoredWords(v, [doc.text]))
    : R.anchoredWords(v, [doc.text]);
  if (path.endsWith('.date')) {
    if (!R.anchoredDate(String(value), [doc.text], b.today)) return null;
    return `read from ${doc.title}`;
  }
  return ok ? `read from ${doc.title}` : null;
}

/**
 * One delivery the user gave: { line } | needs | error.
 * jobs: the order's rows (orderJobs), its own first. defaultProject: the job a
 * delivery with no job named goes on (the order's own).
 */
async function resolveDelivery(b, division, d, { jobs, sources, path, needJob, defaultProject }) {
  const iso = R.dateValue(d.date, b.today);
  if (!iso) return needs('date', 'What date is the delivery?', []);
  if (!b.dateTypedOrDocs(iso)) return needs('date', `What date is the delivery? ${R.shortDate(iso)} is not in what you typed or attached.`, []);
  const qty = R.num(d.qty), uc = R.num(d.unit_cost);
  if (qty == null || uc == null) return needs('qty', 'What quantity and unit cost?', []);
  if (!b.numTypedOrDocs(qty)) return needs('qty', `How much was delivered? ${R.qtyText(qty)} is not in what you typed or attached.`, []);
  if (!b.numTypedOrDocs(uc)) return needs('unit_cost', `What is the unit cost? ${R.money(uc)} is not in what you typed or attached.`, []);
  let pct = null;
  if (d.tax_pct !== undefined && d.tax_pct !== null && d.tax_pct !== '') {
    pct = R.num(d.tax_pct);
    if (pct == null || !b.numTypedOrDocs(pct)) return needs('tax_pct', 'What tax percentage, if any?', []);
  }
  let inv = '';
  if (d.invoice_num) {
    inv = String(d.invoice_num).trim().slice(0, 60);
    if (!b.inTypedOrDocs(inv)) return { error: `Invoice "${inv.slice(0, 40)}" is not in what the user typed or attached. Leave it out or ask them.` };
  }
  let employee = '';
  if (d.employee) {
    const e = await resolveEmployee(b, division, d.employee);
    if (!e.value && (e.needs || e.error)) return e;
    employee = e.value;
  }
  // Which of the order's rows: its job, and its sub code where the order
  // books that job under several (resolveEntry) — the user's words only.
  let split = '';
  if (!d.job && !d.cost_code && !d.sub_code && needJob && (jobs || []).length > 1) {
    return needs('job', 'Which of the order\'s jobs is this delivery for?', (jobs || []).map(j => ({ label: j.label, value: j.label })));
  }
  const at = await resolveEntry(b, jobs || [], { job: d.job, cost_code: d.cost_code, sub_code: d.sub_code }, { defaultProject });
  if (at.needs || at.error) return at;
  if (at.entry) split = at.entry.id || '';
  const line = {
    id: store.newRecordId(),
    invoice_num: inv,
    date: iso,
    qty: String(qty),
    unit_cost: String(uc),
    tax_pct: pct == null ? '' : String(pct),
    tax: '',
    employee,
    po_row_id: null,
  };
  if (pct != null) line.tax = (Math.round(poSync.lineAmt(line) * pct) / 100).toFixed(2);
  if (split) line.split = split;
  const labels = {};
  for (const k of DOC_FIELDS_DELIVERY) {
    const lab = sourceLabel(b, sources, `${path}.${k}`, k === 'date' ? iso : line[k]);
    if (lab) labels[k] = lab;
  }
  return { line, labels };
}

/**
 * The order's rows a delivery can be on, its own first: one per job, and one
 * per sub code where the order books a job under several (PR 652: a job once
 * under each of its codes, never twice under the same). Each
 * { id: '' | split id, project, project_id, cost_code, sub_code, label }. The
 * label is the job's name, and — where the job has several rows here — the
 * row's codes as well, so Flatwork and Curb on one job read apart (the
 * page's _poEntryLabel). A split with no job picked yet is not a row a
 * delivery can be put on (lineJob books one there to the order's own job).
 */
async function orderJobs(b, division, order) {
  const raw = [];
  if (order.project_id) raw.push({ id: '', project_id: txt(order.project_id), cost_code: txt(order.cost_code), sub_code: txt(order.sub_code) });
  for (const s of poSync.poSplits(order)) {
    if (s.project_id) raw.push({ id: s.id, project_id: s.project_id, cost_code: s.cost_code, sub_code: s.sub_code });
  }
  const out = [];
  for (const e of raw) {
    const p = await b.job(division, e.project_id);
    const name = p ? R.jobLabel(p) : (e.id ? 'a split job' : 'the order\'s job');
    const several = raw.filter(x => x.project_id === e.project_id).length > 1;
    const codes = several ? (await b.codesText(division, e.project_id, e.cost_code, e.sub_code) || 'no sub code') : '';
    out.push(Object.assign({}, e, {
      project: p || { id: e.project_id, name },
      label: several ? `${name} \u00b7 ${codes}` : name,
      several,
    }));
  }
  return out;
}

/**
 * Which of the order's rows (orderJobs) the user named, by its job and — where
 * the order books that job under several sub codes — its code:
 *   { entry }            the row
 *   { none: true }       nothing named, and no row to default to
 *   needs                a question, its choices naming job and code
 *   { error }            a correction for the model
 * `ref` is { job, cost_code, sub_code } as the model gave them. A row is a
 * record pick, so each part must be in what the user typed — never taken from
 * an attachment (PLAN 1.10). With no job named, the row is on `defaultProject`
 * (the order's own job for a new delivery, the delivery's own for an edit).
 * A job with one row here is that row; with several, the typed code picks
 * one, and without one the user is asked — never the first taken for them.
 */
async function resolveEntry(b, jobs, ref, { question, defaultProject, field } = {}) {
  const r = ref || {};
  const jobText = r.job == null ? '' : String(r.job).trim();
  const cc = r.cost_code == null ? '' : String(r.cost_code).trim();
  const sc = r.sub_code == null ? '' : String(r.sub_code).trim();
  const ask = (pool, q) => needs(field || 'job', q || question || 'Which of the order\'s jobs is this delivery for?',
    (pool && pool.length ? pool : jobs).map(j => ({ label: j.label, value: j.label })));
  let cands;
  if (jobText) {
    if (!b.inTyped(jobText)) return ask(jobs);
    // A choice of an earlier question, sent back as it was labelled.
    const byLabel = jobs.filter(j => R.norm(j.label) === R.norm(jobText));
    if (byLabel.length === 1) cands = byLabel;
    else {
      const projects = [];
      for (const j of jobs) if (!projects.some(p => String(p.id) === j.project_id)) projects.push(Object.assign({}, j.project, { id: j.project_id }));
      const m = R.matchJob(projects, jobText);
      if (m.job) cands = jobs.filter(j => j.project_id === String(m.job.id));
      else {
        // The job and its code in one ("Riverside Complex curb"): the rows
        // whose label holds every word typed.
        const words = R.tokens(jobText);
        const hit = jobs.filter(j => { const have = new Set(R.tokens(j.label)); return words.length && words.every(w => have.has(w)); });
        if (hit.length !== 1) return ask(hit);
        cands = hit;
      }
    }
  } else {
    cands = defaultProject ? jobs.filter(j => j.project_id === String(defaultProject)) : [];
    if (!cands.length) return (cc || sc) ? ask(jobs) : { none: true };
  }
  const name = (cands[0].project && R.jobLabel(cands[0].project)) || 'That job';
  if (cc || sc) {
    const codeRows = cands.map(e => {
      const hit = ((e.project && e.project.codes) || []).find(c => txt(c.cost_code) === e.cost_code && txt(c.sub_code) === e.sub_code);
      return { cost_code: e.cost_code, sub_code: e.sub_code, description: hit ? txt(hit.description) : '', _entry: e };
    });
    const m = R.matchCodes({ codes: codeRows }, cc, sc);
    // Typed as a code, not a number the user typed for something else (a
    // quantity, a price, a date): "20 yards" picks no row under sub code 20.
    // Or the row's own description typed ("Curb"), as resolveCodes takes it.
    const asCode = (!cc || b.codeInTyped(cc)) && (!sc || b.codeInTyped(sc, [cc].concat(cands.map(e => e.cost_code)).filter(Boolean)));
    const byDesc = Boolean(m.code && m.code.description && b.inTyped(m.code.description));
    if (!asCode && !byDesc) {
      return ask(cands, cands.length > 1 ? `Which of ${name}'s sub codes on this order?` : null);
    }
    if (m.code) return { entry: m.code._entry };
    if (cands.length === 1) {
      return { error: `${name} is on this order only under ${R.codeLabel(codeRows[0]) || 'no sub code'}. To charge it under another of its sub codes, add that sub code to the order first.` };
    }
    return ask(cands, `${name} is on this order under ${cands.length} sub codes, and none is "${[cc, sc].filter(Boolean).join(' ').slice(0, 60)}". Which one?`);
  }
  if (cands.length === 1) return { entry: cands[0] };
  return ask(cands, `${name} is on this order under ${cands.length} sub codes. Which one?`);
}

/** Rows of `division` raised for these deliveries (counts by job and codes), as statements. */
async function costRowStatements(b, division, order, lines, verb) {
  if (!auth.PO_JOB_DIVISIONS.includes(division)) return [];
  const groups = new Map();
  for (const l of lines) {
    if (poSync.isDailyLine(l)) continue;
    const j = poSync.lineJob(order, l);
    if (!j.project_id) continue;
    const k = `${j.project_id}\u0000${j.cost_code}\u0000${j.sub_code}`;
    groups.set(k, Object.assign(groups.get(k) || { n: 0, j }, {}));
    groups.get(k).n += 1;
  }
  const out = [];
  for (const g of groups.values()) {
    const job = await b.jobName(division, g.j.project_id);
    const codes = await b.codesText(division, g.j.project_id, g.j.cost_code, g.j.sub_code);
    const rows = g.n === 1 ? '1 Material cost row' : `${g.n} Material cost rows`;
    out.push(verb === 'add'
      ? `Adds ${rows}${codes ? ` under ${codes}` : ''} to Daily Tracking on ${job}`
      : `${rows}${codes ? ` under ${codes}` : ''} on ${job} ${g.n === 1 ? 'comes' : 'come'} off Daily Tracking`);
  }
  return out;
}

async function procurementCount(b, orderId) {
  try {
    const r = await b.sql`
      SELECT COUNT(*)::int AS n FROM procurement_items
      WHERE company_code = ${b.co} AND po_id = ${String(orderId)} AND deleted_at IS NULL
    `;
    return Number((r[0] || {}).n) || 0;
  } catch { return 0; }
}

async function fileCount(b, orderId) {
  try {
    const r = await b.sql`
      SELECT COUNT(DISTINCT document_id)::int AS n FROM document_links
      WHERE company_code = ${b.co}
        AND ((link_type = 'po' AND target_id = ${String(orderId)})
          OR (link_type = 'po_line' AND target_id LIKE ${String(orderId) + ':%'}))
    `;
    return Number((r[0] || {}).n) || 0;
  } catch { return 0; }
}

/** Daily Tracking rows on these jobs that carry this PO number (deliveries only). */
async function rowsNaming(b, division, projectIds, poNumber) {
  if (!auth.PO_JOB_DIVISIONS.includes(division) || !projectIds.length || !String(poNumber || '').trim()) return [];
  const rows = await poSync.fetchLinkRows(b.sql, b.co, division, { projectIds });
  const want = String(poNumber).trim().toLowerCase();
  return rows.filter(r => String(r.po_num || '').trim().toLowerCase() === want && poSync.rowIsDelivery(r));
}

/** Find an order the user named, across the divisions they may change it in. */
async function locateOrder(b, input, kind) {
  const ref = String(input.po || '').trim();
  if (!ref) return { error: 'Say which purchase order: its number or its description.' };
  const n = R.poNumberOf(ref);
  if (n != null ? !R.anchoredNumber(n, b.typed) : !b.inTyped(ref)) {
    // Lane G: a PO number printed on the document the card reads is only
    // ever offered, as a button; it is never taken from the document.
    const fold = v => String(v == null ? '' : v).toLowerCase().replace(/[\s#:-]+/g, '');
    if (b.poFile && n != null && fold(ref) && b.docs.some(d => fold(d.text).includes(fold(ref)))) {
      const shown = ref.slice(0, 40);
      return needs('po', `The file prints ${shown}. Is that the order it goes on? Pick it, or type the order's number.`, [{ label: shown, value: shown }]);
    }
    return { error: `"${ref.slice(0, 60)}" is not how the user named the order. Use the PO number or description they typed, or ask them.` };
  }
  const readable = policy.readableDivisions(b.authz);
  const named = input.division && divisionTyped(b, input.division) ? [input.division] : null;
  const pool = named || readable;
  const hits = [];
  const fuzzy = [];
  for (const d of pool) {
    if (!readable.includes(d)) continue;
    const l = await b.list(d);
    if (l.error) continue;
    const m = R.matchOrder(l.list, ref);
    if (m.order) hits.push({ division: d, order: m.order, list: l.list, retired: l.retired });
    else if (m.choices && m.choices.length) fuzzy.push(...m.choices.map(o => ({ division: d, order: o })));
  }
  if (hits.length === 1) {
    const h = hits[0];
    const ok = policy.allowed(b.authz, kind, h.division, kind === 'po.move' ? { target: input.move_to_division } : undefined);
    if (!ok.ok) return { refused: ok.reason, division: h.division };
    return h;
  }
  if (hits.length > 1) {
    return needs('division', `${ref.slice(0, 40)} is in more than one list. Which division?`,
      divisionChoices(uniq(hits.map(h => h.division))));
  }
  if (fuzzy.length) {
    return needs('po', `Which purchase order did you mean by "${ref.slice(0, 60)}"?`,
      fuzzy.slice(0, R.MAX_CHOICES).map(f => ({
        label: `${R.orderLabel(f.order)} · ${policy.divisionLabel(f.division)}`, value: f.order.po_number || f.order.title,
      })));
  }
  return { error: `No purchase order matching "${ref.slice(0, 60)}" is on the lists this user can see${named ? ` in ${policy.divisionLabel(named[0])}` : ''}.` };
}

/** Which division a new order goes in: named, the only one, or the only one with the named job. */
async function pickDivision(b, input, kind) {
  const writable = policy.writableDivisions(b.authz);
  let d = input.division;
  if (d && divisionTyped(b, d)) return { division: d };
  if (writable.length === 1 && (!d || d === writable[0])) return { division: writable[0] };
  if (input.job) {
    const found = [];
    for (const div of writable.filter(x => auth.PO_JOB_DIVISIONS.includes(x))) {
      const m = R.matchJob(await b.projects(div), input.job);
      if (m.job && (b.inTyped(input.job) || b.inTyped(m.job.name))) found.push(div);
    }
    if (found.length === 1) return { division: found[0] };
  }
  return needs('division', 'Which division\'s purchase orders is this for?', divisionChoices(writable));
}

function keptText(b, division, bits) {
  return [policy.divisionLabel(division)].concat(bits.filter(Boolean)).join(' · ');
}

// ── Create ──────────────────────────────────────────────────────────────────

async function buildCreate(b, input) {
  const kind = 'po.create';
  const pd = await pickDivision(b, input, kind);
  if (pd.needs) return Object.assign(pd, { kind, division: null });
  const division = pd.division;
  const ok = policy.allowed(b.authz, kind, division);
  if (!ok.ok) return { refused: ok.reason, kind, division };
  const isJobDiv = auth.PO_JOB_DIVISIONS.includes(division);
  const deliveriesIn = Array.isArray(input.deliveries) ? input.deliveries : [];
  const kept = keptText(b, division, [
    input.supplier && b.inTypedOrDocs(input.supplier) ? input.supplier : '',
    input.title && b.inTypedOrDocs(input.title) ? input.title : '',
  ]);
  const withKept = r => { if (r && r.needs) { r.needs.kept = kept; r.kind = kind; r.division = division; } return r; };

  const l = await b.list(division);
  if (l.error) return { error: l.error };

  // The job and its codes: from the user's words, never a document.
  let job = null, code = null;
  if (!isJobDiv && (input.job || (input.splits && input.splits.length))) {
    return { error: `${policy.divisionLabel(division)} orders carry no job. Leave the job out, or use a job division.` };
  }
  if (isJobDiv && input.job) {
    const j = await resolveJob(b, division, input.job);
    if (!j.job) return withKept(j);
    job = j.job;
  } else if (isJobDiv && deliveriesIn.length) {
    return withKept(needs('job', 'Which job is this for? Type its name or number.', []));
  }
  if (job && (input.cost_code || input.sub_code)) {
    const c = resolveCodes(b, job, input.cost_code, input.sub_code);
    if (!c.code) return withKept(c);
    code = c.code;
  } else if (job && deliveriesIn.length) {
    return withKept(needs('codes', `Which cost code on ${R.jobLabel(job)}?`, codeChoices((job.codes || []).slice(0, R.MAX_CHOICES))));
  }

  const warnings = [];
  const sup = await resolveSupplier(b, division, input.supplier);
  if (sup.error) return { error: sup.error };
  if (sup.warning) warnings.push(sup.warning);
  const title = String(input.title || '').trim();
  if (title && !b.inTypedOrDocs(title)) return { error: 'Use the user\'s own words (or the attached document\'s) for the description.' };
  const notes = String(input.notes || '').trim();
  if (notes && !b.inTyped(notes)) return { error: 'Notes must be the user\'s own words. Leave them out or ask.' };

  // Other jobs on the same order — or other sub codes of a job already on
  // it (one invoice charged to a job's Flatwork and Curb): a job once under
  // each of its codes, never twice under the same (sameJobCodes, as the pages
  // and the server hold it). A second row on the order's own job needs the
  // order's own code first, as the page's "+ Sub code" asks.
  const splits = [];
  const ownRow = () => ({ project_id: job ? String(job.id) : '', cost_code: code ? txt(code.cost_code) : '', sub_code: code ? txt(code.sub_code) : '' });
  for (const s of (Array.isArray(input.splits) ? input.splits : [])) {
    if (!job) return withKept(needs('job', 'Which job is the order itself for, before it is split?', []));
    const j = await resolveJob(b, division, s.job, { question: 'Which other job should the order also book to?' });
    if (!j.job) return withKept(j);
    const c = resolveCodes(b, j.job, s.cost_code, s.sub_code);
    if (!c.code) return withKept(c);
    const probe = { project_id: String(j.job.id), cost_code: txt(c.code.cost_code), sub_code: txt(c.code.sub_code) };
    if (poSync.sameJobCodes(probe, ownRow()) || splits.some(x => poSync.sameJobCodes(x, probe))) {
      return { error: `${R.jobLabel(j.job)} under ${R.codeLabel(c.code)} is already on this order. A job can be on an order once under each of its sub codes.` };
    }
    if (probe.project_id === String(job.id) && !code) {
      return withKept(needs('codes', `Which cost code on ${R.jobLabel(job)} is the order's own? It books ${R.jobLabel(job)} under more than one sub code, each its own.`,
        codeChoices((job.codes || []).filter(x => !poSync.sameJobCodes({ project_id: probe.project_id, cost_code: x.cost_code, sub_code: x.sub_code }, probe)).slice(0, R.MAX_CHOICES))));
    }
    splits.push(Object.assign({ id: store.newRecordId() }, probe));
  }

  const order = {
    id: '',
    po_number: '',
    title,
    supplier: sup.value || '',
    status: 'pending',
    date_created: b.today,
    project_id: job ? String(job.id) : '',
    cost_code: code ? txt(code.cost_code) : '',
    sub_code: code ? txt(code.sub_code) : '',
    notes,
    origin: 'mathis',
    created_at: new Date().toISOString(),
    created_by: b.username || '',
    lines: [],
  };
  if (splits.length) order.splits = splits;

  const jobs = await orderJobs(b, division, order);
  const labels = [];
  for (let i = 0; i < deliveriesIn.length; i++) {
    const d = await resolveDelivery(b, division, deliveriesIn[i], { jobs, sources: input.sources, path: `deliveries.${i}`, needJob: false,
      defaultProject: order.project_id });
    if (!d.line) return withKept(d);
    order.lines.push(d.line);
    labels.push(d.labels || {});
  }

  // The number and the id: fresh, from the list read now.
  order.po_number = R.mintNumber(l.list, l.retired);
  const taken = new Set(l.list.map(o => String(o && o.id)));
  let id = null;
  for (let tries = 0; tries < 5 && !id; tries++) {
    const cand = store.newRecordId();
    if (taken.has(cand)) continue;
    const tomb = await poSync.readTombstones(b.sql, b.co, [{ kind: poSync.TOMB_PO, scope: division, record_id: cand }]);
    if (!tomb.size) id = cand;
  }
  if (!id) return { error: 'A new order id could not be made just now. Try again.' };
  order.id = id;

  // The dry run: Daily Tracking rows this order would pick up on its jobs.
  const picked = await rowsNaming(b, division, poSync.poProjectIds(order), order.po_number);

  // A near copy made in the last day.
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  for (const o of l.list) {
    if (!o || !o.id) continue;
    const at = Date.parse(o.created_at || '');
    if (!(at > dayAgo)) continue;
    if (txt(o.project_id) !== order.project_id || R.norm(o.supplier) !== R.norm(order.supplier)) continue;
    const sameTitle = R.norm(o.title) && R.norm(o.title) === R.norm(order.title);
    const sameLine = (o.lines || []).some(x => order.lines.some(y => R.num(x.qty) === R.num(y.qty) && R.num(x.unit_cost) === R.num(y.unit_cost)));
    if (sameTitle || sameLine) {
      const t = new Date(at);
      warnings.push(`Looks like ${o.po_number || 'an order'} (created ${t.toISOString().slice(11, 16)} UTC${o.created_by ? ` by ${o.created_by}` : ''}).`);
      break;
    }
  }

  const label = policy.divisionLabel(division);
  const card = baseCard(b, { kind, division, title: `Create purchase order · ${label}`, record: order.po_number });
  const rows = [
    row('po_number', 'PO #', order.po_number, { badge: 'new' }),
    row('division', 'Division', label),
  ];
  if (isJobDiv) rows.push(row('job', 'Job', job ? R.jobLabel(job) : 'None yet'));
  if (code) rows.push(row('codes', 'Cost / Sub Code', R.codeLabel(code)));
  rows.push(row('supplier', 'Vendor', order.supplier || 'None', sourceLabel(b, input.sources, 'supplier', order.supplier) ? { source: sourceLabel(b, input.sources, 'supplier', order.supplier) } : {}));
  rows.push(row('title', 'Description', order.title || 'None', sourceLabel(b, input.sources, 'title', order.title) ? { source: sourceLabel(b, input.sources, 'title', order.title) } : {}));
  rows.push(row('status', 'Status', 'Pending'));
  if (order.notes) rows.push(row('notes', 'Notes', order.notes));
  for (const s of splits) {
    const p = await b.job(division, s.project_id);
    rows.push(row('split', 'Also books to', `${R.jobLabel(p)}${s.cost_code ? ` under ${await b.codesText(division, s.project_id, s.cost_code, s.sub_code)}` : ''}`));
  }
  for (let i = 0; i < order.lines.length; i++) {
    const ln = order.lines[i];
    const jt = await lineJobText(b, division, order, ln);
    const lab = labels[i] || {};
    const src = Object.values(lab)[0];
    rows.push(row('delivery', `Delivery ${lineDay(ln)}`, deliveryText(ln, jt), src ? { source: uniq(Object.values(lab)).join('; ') } : {}));
  }
  card.blocks.push({ heading: 'Purchase order', rows });
  const also = await costRowStatements(b, division, order, order.lines.filter(poSync.lineHasCost), 'add');
  if (picked.length) {
    also.push(`Picks up ${picked.length} Daily Tracking ${picked.length === 1 ? 'row' : 'rows'} on its jobs that already ${picked.length === 1 ? 'names' : 'name'} ${order.po_number}`);
  }
  section(card, 'also', 'Also changes', also);
  card.warnings = warnings;

  const print = poSync.orderFingerprint(null, null);
  return {
    kind, verb: 'create', division, record: order.po_number, card,
    items: [{
      kind, division, recordId: order.id, basePrint: print,
      before: null,
      after: order,
      request: {
        call: { handler: 'purchase-orders', method: 'POST', query: { division }, body: { purchaseOrder: order } },
        knobs: { expectOrder: { projection: null, print }, requireUniqueNumber: 'retired', rowSeed: b.ctx.actionId },
        projection: null,
        undoProjection: { fields: HEADER_KEYS, lines: 'raised' },
        expect: { present: true },
        rowLines: order.lines.filter(x => poSync.lineHasCost(x)).map(x => x.id),
      },
    }],
  };
}

// ── Create from Daily Tracking rows ─────────────────────────────────────────

async function buildFromDaily(b, input) {
  const kind = 'po.create.from_daily';
  let division = input.division;
  if (!division || !divisionTyped(b, division)) {
    const pd = await pickDivision(b, { division, job: input.job }, kind);
    if (pd.needs) return Object.assign(pd, { kind, division: null });
    division = pd.division;
  }
  const ok = policy.allowed(b.authz, kind, division);
  if (!ok.ok) return { refused: ok.reason, kind, division };
  const want = String(input.po_number || '').trim();
  const n = R.poNumberOf(want);
  if (!want || (n != null ? !R.anchoredNumber(n, b.typed) : !b.inTyped(want))) {
    return { error: 'Use the PO number the user typed.' };
  }
  const j = await resolveJob(b, division, input.job);
  if (!j.job) return Object.assign(j, { kind, division });
  const job = j.job;
  const l = await b.list(division);
  if (l.error) return { error: l.error };
  const norm = s => String(s || '').trim().toLowerCase();
  // The rows on the job naming the number (as the job page reads them).
  let rows = [];
  try {
    rows = await b.sql`
      SELECT row_id, date, material, supplier, cost_code, sub_code, po_num, units_purchased, unit_cost, material_cost,
             employee, timesheet_entry_id
      FROM daily_tracking
      WHERE company_code = ${b.co} AND division = ${division} AND project_id = ${String(job.id)}
        AND COALESCE(TRIM(po_num), '') <> ''
      ORDER BY date, row_id
      LIMIT 2000
    `;
  } catch (err) {
    return { error: 'The job\'s Daily Tracking rows could not be read.' };
  }
  const named = rows.filter(r => R.poNumberOf(r.po_num) != null && n != null
    ? R.poNumberOf(r.po_num) === n : norm(r.po_num) === norm(want));
  if (!named.length) return { error: `No Daily Tracking row on ${R.jobLabel(job)} names ${want}.` };
  const number = String(named[0].po_num || want).trim();
  if (l.list.some(o => o && norm(o.po_number) === norm(number))) {
    return { error: `${number} is already on the ${policy.divisionLabel(division)} list.` };
  }
  const first = named.find(r => r.material || r.supplier || r.cost_code || r.sub_code) || named[0];
  const dates = named.map(r => {
    const v = r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date || '').slice(0, 10);
    return v;
  }).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  let id = store.newRecordId();
  while (l.list.some(o => o && o.id === id)) id = store.newRecordId();
  const order = {
    id,
    po_number: number,
    title: txt(first.material),
    supplier: txt(first.supplier),
    status: 'pending',
    date_created: dates[0] || b.today,
    project_id: String(job.id),
    cost_code: txt(first.cost_code),
    sub_code: txt(first.sub_code),
    origin: 'mathis',
    created_at: new Date().toISOString(),
    created_by: b.username || '',
    lines: [],
  };
  // A number that belonged to a deleted order of this division.
  const gone = await b.sql`
    SELECT po_number, deleted_at, deleted_by FROM record_tombstones
    WHERE company_code = ${b.co} AND kind = 'po' AND division = ${division}
      AND LOWER(TRIM(COALESCE(po_number, ''))) = ${norm(number)}
    ORDER BY deleted_at DESC LIMIT 1
  `.catch(() => []);
  const label = policy.divisionLabel(division);
  const card = baseCard(b, { kind, division, title: `Create purchase order ${number} · ${label}`, record: number });
  const rowsOut = [
    row('po_number', 'PO #', number, { badge: 'new' }),
    row('division', 'Division', label),
    row('job', 'Job', R.jobLabel(job)),
    row('codes', 'Cost / Sub Code', await b.codesText(division, job.id, order.cost_code, order.sub_code) || 'None'),
    row('supplier', 'Vendor', order.supplier || 'None'),
    row('title', 'Description', order.title || 'None'),
    row('status', 'Status', 'Pending'),
    row('date_created', 'Date', R.shortDate(order.date_created)),
  ];
  card.blocks.push({ heading: 'Purchase order', rows: rowsOut });
  const deliveries = named.filter(r => poSync.rowIsDelivery(r));
  // Each row stays charged under its own codes, whatever the order's own are
  // (the order takes the first row's): where they differ, each says its own.
  const mixed = deliveries.some(r => !poSync.sameJobCodes({ project_id: String(job.id), cost_code: r.cost_code, sub_code: r.sub_code }, order));
  const listed = [];
  for (const r of deliveries.slice(0, 25)) {
    const d = r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date || '').slice(0, 10);
    const codes = mixed ? (await b.codesText(division, job.id, txt(r.cost_code), txt(r.sub_code)) || 'no sub code') : '';
    const when = `${R.shortDate(d)}: ${R.qtyText(R.num(r.units_purchased) || 0)}`;
    const under = codes ? ` under ${codes}` : '';
    // A row's price is Daily Tracking money until the order exists, which
    // /api/daily-rows sends only from level 3 in the division (the job page's
    // own note of these rows shows their cost only there too). Below that the
    // row is listed by date and quantity, on the card and in the model's copy.
    listed.push(tagged(`${when} × ${R.money(R.num(r.unit_cost) || 0)}${under}`, 'daily_money', `${when}${under}`));
  }
  section(card, 'also', 'Also changes', [
    `Records ${deliveries.length} Daily Tracking ${deliveries.length === 1 ? 'row' : 'rows'} on ${R.jobLabel(job)} that ${deliveries.length === 1 ? 'names' : 'name'} ${number} as ${deliveries.length === 1 ? 'its delivery' : 'its deliveries'}${mixed ? ', each charged under its own row\'s codes' : ''}:`,
    ...listed,
    named.length > deliveries.length ? `${named.length - deliveries.length} other ${named.length - deliveries.length === 1 ? 'row names' : 'rows name'} it with no purchase on ${named.length - deliveries.length === 1 ? 'it' : 'them'}` : '',
  ]);
  if (gone && gone[0]) {
    card.notes.push(`${number} was the number of an order deleted${gone[0].deleted_by ? ` by ${gone[0].deleted_by}` : ''}${gone[0].deleted_at ? ` on ${new Date(gone[0].deleted_at).toISOString().slice(0, 10)}` : ''}. This makes a new order with that number.`);
  }
  const print = poSync.orderFingerprint(null, null);
  return {
    kind, verb: 'create', division, record: number, card,
    items: [{
      kind, division, recordId: order.id, basePrint: print, before: null, after: order,
      request: {
        call: { handler: 'purchase-orders', method: 'POST', query: { division }, body: { purchaseOrder: order } },
        knobs: { expectOrder: { projection: null, print }, requireUniqueNumber: true, rowSeed: b.ctx.actionId },
        projection: null,
        undoProjection: { fields: HEADER_KEYS, lines: 'raised' },
        expect: { present: true },
        rowLines: [],
      },
    }],
  };
}

// ── Change: header, status, jobs, deliveries ────────────────────────────────

const STATUS_WORDS = {
  approved: /\bapprov/i,
  closed: /\b(?:close[sd]?|closing)\b/i,
  pending: /\b(?:pending|re-?open(?:ed)?)\b/i,
};

async function buildChange(b, input) {
  if (input.move_to_division) {
    if (input.set || input.splits || input.deliveries) {
      return { error: 'A move is a card of its own. Propose the move alone; the other changes come after it.' };
    }
    return buildMove(b, input);
  }
  const hasHeader = input.set && Object.keys(input.set).length;
  const hasSplits = input.splits && Object.keys(input.splits).length;
  const hasDeliveries = input.deliveries && Object.keys(input.deliveries).length;
  if (!hasHeader && !hasSplits && !hasDeliveries) return { error: 'Nothing to change was given.' };
  const kind = (hasHeader || hasSplits) ? 'po.edit' : 'po.delivery';
  const loc = await locateOrder(b, input, kind);
  if (!loc.order) return Object.assign(loc, { kind, division: loc.division || null });
  const { division, order } = loc;
  const isJobDiv = auth.PO_JOB_DIVISIONS.includes(division);

  // "Cancel PO-0043" is a delete or a status change: never picked for them.
  const intent = require('./intent').readIntent(b.ctx.message);
  if (intent.cancelOnly && (!input.set || !input.set.status || policy.statusValue(input.set.status) !== 'pending')) {
    return {
      needs: {
        field: 'cancel', question: `Delete ${order.po_number || 'it'}, or mark it Closed?`,
        choices: [{ label: `Mark ${order.po_number || 'it'} Closed`, value: `Mark ${order.po_number || 'it'} closed` },
          { label: `Delete ${order.po_number || 'it'}`, value: `Delete ${order.po_number || 'it'}` }],
        allowDelete: true,
      },
      kind, division,
    };
  }

  const after = stripOrder(order);
  const editedFields = [];
  const editedLineIds = [];
  const editedLineFields = {};
  const rows = [];
  const also = [];
  const notes = [];
  const warnings = [];
  const expectFields = {};
  const expectLines = {};
  const label = policy.divisionLabel(division);
  const set = input.set || {};

  if (set.title !== undefined) {
    const v = String(set.title).trim();
    if (v && !b.inTypedOrDocs(v)) return { error: 'Use the user\'s own words for the new description.' };
    if (v !== txt(order.title)) {
      after.title = v; editedFields.push('title');
      const src = sourceLabel(b, input.sources, 'title', v);
      rows.push(row('title', 'Description', v || '(blank)', Object.assign({ before: txt(order.title) }, src ? { source: src } : {})));
    }
  }
  if (set.supplier !== undefined) {
    const s = await resolveSupplier(b, division, set.supplier);
    if (s.error) return { error: s.error };
    if (s.warning) warnings.push(s.warning);
    if (s.value !== txt(order.supplier)) {
      after.supplier = s.value; editedFields.push('supplier');
      rows.push(row('supplier', 'Vendor', s.value || '(blank)', { before: txt(order.supplier) }));
    }
  }
  if (set.notes !== undefined) {
    const v = String(set.notes).trim();
    if (v && !b.inTyped(v)) return { error: 'Notes must be the user\'s own words.' };
    if (v !== txt(order.notes)) {
      after.notes = v; editedFields.push('notes');
      rows.push(row('notes', 'Notes', v || '(blank)', { before: txt(order.notes) }));
    }
  }
  if (set.status !== undefined) {
    const v = policy.statusValue(set.status);
    if (!v) {
      return {
        needs: {
          field: 'status', question: `${order.po_number || 'The order'} can be Pending, Approved or Closed. Which should it be, or should it be deleted?`,
          choices: [{ label: 'Approved', value: `Mark ${order.po_number} approved` }, { label: 'Closed', value: `Mark ${order.po_number} closed` }],
          allowDelete: /\bcancel|\bvoid/i.test(String(set.status)),
        },
        kind, division,
      };
    }
    if (!b.typed.some(t => STATUS_WORDS[v].test(t))) {
      return { error: `The user did not ask for status ${v}. Change only what they asked for.` };
    }
    if (v !== txt(order.status)) {
      after.status = v;
      after.status_changed_at = new Date().toISOString();
      after.status_changed_by = b.username || '';
      editedFields.push('status');
      rows.push(row('status', 'Status', cap(v), { before: cap(txt(order.status) || 'pending') }));
    }
  }
  if (set.job !== undefined || set.cost_code !== undefined || set.sub_code !== undefined) {
    if (!isJobDiv) return { error: `${label} orders carry no job.` };
    let job = order.project_id ? await b.job(division, order.project_id) : null;
    let jobChanged = false;
    if (set.job !== undefined) {
      const j = await resolveJob(b, division, set.job);
      if (!j.job) return Object.assign(j, { kind, division });
      jobChanged = String(j.job.id) !== txt(order.project_id);
      // Another job moved onto a job already on a split is refused, as the
      // page refuses it. The order's own job named again is no change of job,
      // though its other sub codes are splits on that same job (PR 652).
      if (jobChanged && poSync.poSplits(order).some(s => String(s.project_id) === String(j.job.id))) {
        return { error: `${R.jobLabel(j.job)} is already on this order as one of its other jobs. Take it off there first.` };
      }
      job = j.job;
    }
    if (!job) return needs('job', 'Which job is the order for?', [], { kind, division });
    let code = null;
    if (set.cost_code !== undefined || set.sub_code !== undefined) {
      const c = resolveCodes(b, job, set.cost_code, set.sub_code);
      if (!c.code) return Object.assign(c, { kind, division });
      code = c.code;
    } else if (jobChanged) {
      return Object.assign(needs('codes', `Which cost code on ${R.jobLabel(job)}?`, codeChoices((job.codes || []).slice(0, R.MAX_CHOICES))), { kind, division });
    }
    // Another row of the order already books its job under those codes (one
    // job, several sub codes): refused, as the page refuses it.
    if (code && poSync.poSplits(order).some(s => poSync.sameJobCodes(s,
      { project_id: String(job.id), cost_code: txt(code.cost_code), sub_code: txt(code.sub_code) }))) {
      return { error: `${R.codeLabel(code)} is already on this order for ${R.jobLabel(job)}, as one of its other rows. Put the deliveries on that row instead.` };
    }
    if (jobChanged) {
      after.project_id = String(job.id); editedFields.push('project_id');
      rows.push(row('job', 'Job', R.jobLabel(job), { before: await b.jobName(division, order.project_id) || 'None' }));
    }
    if (code && (txt(code.cost_code) !== txt(order.cost_code) || txt(code.sub_code) !== txt(order.sub_code) || jobChanged)) {
      after.cost_code = txt(code.cost_code); after.sub_code = txt(code.sub_code);
      editedFields.push('cost_code', 'sub_code');
      rows.push(row('codes', 'Cost / Sub Code', R.codeLabel(code),
        { before: await b.codesText(division, order.project_id, order.cost_code, order.sub_code) || 'None' }));
    }
    // Rows of deliveries on the order's own job follow it.
    const own = (order.lines || []).filter(l => !poSync.isDailyLine(l) && l.po_row_id && !poSync.lineJob(order, l).split);
    if (own.length && (jobChanged || code)) {
      if (jobChanged) {
        also.push(`Moves ${own.length} Material cost ${own.length === 1 ? 'row' : 'rows'} from ${await b.jobName(division, order.project_id)} to ${R.jobLabel(job)} (raised again there as new rows)`);
        if (policy.seesProcurement(b.authz, division)) {
          const pc = await procurementCount(b, order.id);
          if (pc) also.push(tagged(`${pc} Procurement ${pc === 1 ? 'row' : 'rows'} linked to this order will show "moved"`, 'procurement'));
        }
      } else {
        also.push(`Re-codes ${own.length} Material cost ${own.length === 1 ? 'row' : 'rows'} on ${R.jobLabel(job)} to ${R.codeLabel(code)}`);
      }
    }
  }

  // Splits.
  const sp = input.splits || {};
  let splitsNow = poSync.poSplits(after);
  for (const s of (sp.add || [])) {
    if (!isJobDiv) return { error: `${label} orders carry no job.` };
    if (!after.project_id) return { error: 'Give the order its own job before splitting it.' };
    const j = await resolveJob(b, division, s.job, { question: 'Which other job should the order also book to?' });
    if (!j.job) return Object.assign(j, { kind, division });
    const c = resolveCodes(b, j.job, s.cost_code, s.sub_code);
    if (!c.code) return Object.assign(c, { kind, division });
    // Another job, or another sub code of a job already on the order (the
    // page's "+ Sub code"): a job once under each of its codes, never twice
    // under the same.
    const probe = { project_id: String(j.job.id), cost_code: txt(c.code.cost_code), sub_code: txt(c.code.sub_code) };
    const own = { project_id: txt(after.project_id), cost_code: txt(after.cost_code), sub_code: txt(after.sub_code) };
    if (poSync.sameJobCodes(probe, own) || splitsNow.some(x => poSync.sameJobCodes(x, probe))) {
      return { error: `${R.jobLabel(j.job)} under ${R.codeLabel(c.code)} is already on this order. A job can be on an order once under each of its sub codes.` };
    }
    if (probe.project_id === own.project_id && !own.cost_code && !own.sub_code) {
      return { error: `${R.jobLabel(j.job)} is this order's own job, with no sub code yet. Give the order its own sub code first; then another of the job's sub codes can be added.` };
    }
    // A row of that job still waiting for its code takes this one, as the
    // page's "+ Sub code" uses it rather than adding a second.
    const waiting = splitsNow.find(x => x.project_id === probe.project_id && !x.cost_code && !x.sub_code);
    if (waiting) {
      waiting.cost_code = probe.cost_code; waiting.sub_code = probe.sub_code;
      editedFields.push(`split:${waiting.id}:codes`);
      rows.push(row('split', 'Also books to', `${R.jobLabel(j.job)} under ${R.codeLabel(c.code)}`, { before: `${R.jobLabel(j.job)}, no sub code yet` }));
      // The deliveries already on that row take its code: their cost rows are
      // re-coded with it (the server's codesChangedFor), as for a re-code.
      const on = (order.lines || []).filter(l => !poSync.isDailyLine(l) && l.po_row_id && txt(l.split).trim() === waiting.id);
      if (on.length) also.push(`Re-codes ${on.length} Material cost ${on.length === 1 ? 'row' : 'rows'} on ${R.jobLabel(j.job)} to ${R.codeLabel(c.code)}`);
      continue;
    }
    const split = Object.assign({ id: store.newRecordId() }, probe);
    splitsNow = splitsNow.concat([split]);
    editedFields.push(`split:${split.id}:add`);
    rows.push(row('split', 'Also books to', `${R.jobLabel(j.job)} under ${R.codeLabel(c.code)}`, { before: '', badge: 'new' }));
  }
  // One of the order's other rows, by its job and — where the order books that
  // job under several sub codes — its code as it is now (resolveEntry).
  const findSplit = async (ref, question) => {
    const pool = (await orderJobs(b, division, Object.assign({}, after, { splits: splitsNow }))).filter(j => j.id);
    const f = await resolveEntry(b, pool, ref, { question, field: 'split' });
    if (!f.entry) return f.none ? needs('split', question, pool.map(j => ({ label: j.label, value: j.label }))) : f;
    return { split: splitsNow.find(x => x.id === f.entry.id), entry: f.entry, job: f.entry.project };
  };
  for (const s of (sp.change || [])) {
    const f = await findSplit({ job: s.job, cost_code: s.current_cost_code, sub_code: s.current_sub_code }, 'Which of the order\'s other jobs?');
    if (!f.split) return Object.assign(f, { kind, division });
    const was = Object.assign({}, f.split);
    let target = f.job;
    if (s.to_job) {
      const j = await resolveJob(b, division, s.to_job);
      if (!j.job) return Object.assign(j, { kind, division });
      target = j.job;
      if (String(target.id) !== String(was.project_id)) {
        // A job already on the order is not pointed at again: the page refuses
        // it ("already on this PO"); another of its codes is added instead.
        if (txt(after.project_id) === String(target.id) || splitsNow.some(x => x.id !== was.id && x.project_id === String(target.id))) {
          return { error: `${R.jobLabel(target)} is already on this order. To charge part of it to another of that job's sub codes, add the sub code instead.` };
        }
        f.split.project_id = String(target.id);
        editedFields.push(`split:${was.id}:job`);
        if (!s.cost_code && !s.sub_code) {
          return needs('codes', `Which cost code on ${R.jobLabel(target)}?`, codeChoices((target.codes || []).slice(0, R.MAX_CHOICES)), { kind, division });
        }
      }
    }
    if (s.cost_code || s.sub_code) {
      const c = resolveCodes(b, target, s.cost_code, s.sub_code);
      if (!c.code) return Object.assign(c, { kind, division });
      // Codes another row of the order already books that job under: refused,
      // as the page refuses them (the server takes a re-code as sent).
      const probe = { project_id: String(target.id), cost_code: txt(c.code.cost_code), sub_code: txt(c.code.sub_code) };
      if (poSync.sameJobCodes(probe, { project_id: txt(after.project_id), cost_code: txt(after.cost_code), sub_code: txt(after.sub_code) })
        || splitsNow.some(x => x.id !== was.id && poSync.sameJobCodes(x, probe))) {
        return { error: `${R.jobLabel(target)} under ${R.codeLabel(c.code)} is already on this order. Put the deliveries on that row instead.` };
      }
      f.split.cost_code = probe.cost_code; f.split.sub_code = probe.sub_code;
      editedFields.push(`split:${was.id}:codes`);
    }
    rows.push(row('split', 'Also books to', `${R.jobLabel(target)} under ${await b.codesText(division, f.split.project_id, f.split.cost_code, f.split.sub_code)}`,
      { before: `${await b.jobName(division, was.project_id)} under ${await b.codesText(division, was.project_id, was.cost_code, was.sub_code)}` }));
    const on = (order.lines || []).filter(l => !poSync.isDailyLine(l) && l.po_row_id && txt(l.split) === was.id);
    if (on.length) also.push(`${on.length} Material cost ${on.length === 1 ? 'row' : 'rows'} of that job's deliveries ${on.length === 1 ? 'follows' : 'follow'} the change`);
  }
  for (const s of (sp.remove || [])) {
    const f = await findSplit({ job: s.job, cost_code: s.cost_code, sub_code: s.sub_code }, 'Which of the order\'s other jobs should come off?');
    if (!f.split) return Object.assign(f, { kind, division });
    if ((after.lines || []).some(l => txt(l.split) === f.split.id)) {
      return { error: `${f.entry.label} still has deliveries on this order. Move or delete them first.` };
    }
    splitsNow = splitsNow.filter(x => x.id !== f.split.id);
    editedFields.push(`split:${f.split.id}:remove`);
    rows.push(row('split', 'Also books to', 'Taken off', { before: f.entry.label }));
  }
  if (splitsNow.length) after.splits = splitsNow; else delete after.splits;

  // The order's Daily Tracking deliveries, where its rows changed: each is
  // listed under the order's row for its job and its row's codes (#652), so
  // a row added, re-coded or re-pointed, or the order's own job moved, can
  // take one onto another of the order's rows — or off the order, where its
  // job is on it no longer. Its row in Daily Tracking is not changed.
  if (isJobDiv && editedFields.some(k => k === 'project_id' || k === 'cost_code' || /^split:/.test(k))) {
    const off = [];
    for (const l of (order.lines || []).filter(poSync.isDailyLine)) {
      const was = poSync.lineJob(order, l);
      if (!was.project_id) continue;
      const to = poSync.splitForProject(after, was.project_id, { cost_code: l.cost_code, sub_code: l.sub_code }, txt(l.split));
      if (to == null) { off.push(l); continue; }
      if (txt(to) === txt(was.split)) continue;
      const entry = poSync.jobEntriesOn(after, was.project_id).find(e => txt(e.id) === txt(to));
      also.push(`The ${lineDay(l)} Daily Tracking delivery (${R.qtyText(R.num(l.qty) || 0)}) is listed under ${await entryText(b, division, entry)} instead of ${await entryText(b, division, was)}; its row in Daily Tracking stays as it is`);
    }
    if (off.length) {
      notes.push(`${off.length === 1 ? `Its ${lineDay(off[0])} Daily Tracking delivery stays` : `${off.length} of its Daily Tracking deliveries stay`} on ${await b.jobName(division, poSync.lineJob(order, off[0]).project_id)} and ${off.length === 1 ? 'comes' : 'come'} off the order: only rows on its new job that name ${order.po_number} are recorded on it.`);
    }
  }

  // Deliveries.
  const dl = input.deliveries || {};
  const jobs = await orderJobs(b, division, after);
  const existingEdited = [];
  for (let i = 0; i < (dl.add || []).length; i++) {
    const d = await resolveDelivery(b, division, dl.add[i], { jobs, sources: input.sources, path: `deliveries.add.${i}`, needJob: false,
      defaultProject: after.project_id });
    if (!d.line) return Object.assign(d, { kind, division });
    after.lines = (after.lines || []).concat([d.line]);
    editedLineIds.push(d.line.id);
    editedLineFields[d.line.id] = LINE_KEYS.slice();
    expectLines[d.line.id] = { present: true };
    const jt = await lineJobText(b, division, after, d.line);
    const src = uniq(Object.values(d.labels || {})).join('; ');
    rows.push(row('delivery', `New delivery ${lineDay(d.line)}`, deliveryText(d.line, jt), Object.assign({ before: '', badge: 'new' }, src ? { source: src } : {})));
    if (poSync.lineHasCost(d.line)) also.push(...await costRowStatements(b, division, after, [d.line], 'add'));
  }
  for (const e of (dl.edit || [])) {
    // Which delivery is a record pick: only the user's own words choose it
    // (PLAN 1.10: an attachment fills values, never picks a record), as the
    // order, the job and a delivery to delete are chosen.
    if (!b.inTyped(e.delivery) && !R.datesIn(e.delivery, b.today).some(x => b.typed.some(t => R.datesIn(t, b.today).some(y => y.m === x.m && y.d === x.d)))) {
      return { error: 'Name the delivery as the user did (its invoice number, or its date).' };
    }
    const m = await findDelivery(b, division, after, after.lines || [], e.delivery,
      { cost_code: e.current_cost_code, sub_code: e.current_sub_code }, { question: 'Which delivery?' });
    if (!m.line) return Object.assign(m, { kind, division });
    const line = m.line;
    const was = clone(line);
    const daily = poSync.isDailyLine(line);
    const keys = [];
    const movesRow = e.job !== undefined || e.cost_code !== undefined || e.sub_code !== undefined;
    if (movesRow || e.divide) {
      if (daily) return { error: 'A Daily Tracking delivery stays on the job and codes its row is on. Change the row on the job page.' };
    }
    if (e.date !== undefined) {
      const iso = R.dateValue(e.date, b.today);
      if (!iso || !b.dateTypedOrDocs(iso)) return needs('date', 'What date should the delivery have?', [], { kind, division });
      if (iso !== txt(line.date)) { line.date = iso; keys.push('date'); }
    }
    for (const k of ['qty', 'unit_cost', 'tax_pct']) {
      if (e[k] === undefined) continue;
      const v = R.num(e[k]);
      if (v == null || !b.numTypedOrDocs(v)) return needs(k, `What ${k === 'qty' ? 'quantity' : k === 'unit_cost' ? 'unit cost' : 'tax percentage'} should the delivery have?`, [], { kind, division });
      if (R.num(line[k]) !== v) { line[k] = String(v); keys.push(k); }
    }
    if (keys.some(k => ['qty', 'unit_cost', 'tax_pct'].includes(k)) && R.num(line.tax_pct) != null && line.tax_pct !== '') {
      line.tax = (Math.round(poSync.lineAmt(line) * R.num(line.tax_pct)) / 100).toFixed(2);
      if (!keys.includes('tax')) keys.push('tax');
    }
    if (e.invoice_num !== undefined) {
      const v = String(e.invoice_num).trim();
      if (v && !b.inTypedOrDocs(v)) return { error: 'Use the invoice number the user gave.' };
      if (v !== txt(line.invoice_num)) { line.invoice_num = v; keys.push('invoice_num'); }
    }
    if (e.employee !== undefined) {
      const r = await resolveEmployee(b, division, e.employee);
      if (!r.value && (r.needs || r.error)) return Object.assign(r, { kind, division });
      if (r.value !== txt(line.employee)) { line.employee = r.value; keys.push('employee'); }
    }
    if (movesRow) {
      // Another of the order's rows: another job, or another of the same
      // job's sub codes (named by its code alone, it stays on its job).
      const at = await resolveEntry(b, jobs, { job: e.job, cost_code: e.cost_code, sub_code: e.sub_code },
        { defaultProject: poSync.lineJob(after, line).project_id });
      if (at.needs || at.error) return Object.assign(at, { kind, division });
      if (at.entry && txt(at.entry.id) !== txt(line.split).trim()) {
        if (at.entry.id) line.split = at.entry.id; else delete line.split;
        keys.push('split');
      }
    }
    let parts = null;
    if (e.divide) {
      const total = R.num(line.qty);
      const pieces = [];
      for (const p of e.divide) {
        const q = R.num(p.qty);
        if (q == null || q <= 0 || !b.numTypedOrDocs(q)) return needs('qty', 'How much of the delivery goes to each job?', [], { kind, division });
        const at = await resolveEntry(b, jobs, { job: p.job, cost_code: p.cost_code, sub_code: p.sub_code }, { question: 'Which of the order\'s jobs?' });
        if (!at.entry) return Object.assign(at.none ? needs('job', 'Which of the order\'s jobs?', jobs.map(j => ({ label: j.label, value: j.label }))) : at, { kind, division });
        pieces.push({ qty: q, split: at.entry.id || '', label: at.entry.label });
      }
      const sum = pieces.reduce((s, p) => s + p.qty, 0);
      // The page-only rule (office map po.delivery.split-across-jobs): the
      // parts add up to the delivery.
      if (total == null || Math.abs(sum - total) > 1e-6) {
        return { error: `The parts add up to ${R.qtyText(sum)}, but the delivery is ${R.qtyText(total || 0)}. They must add up to the delivery's quantity.` };
      }
      if (uniq(pieces.map(p => p.split)).length !== pieces.length) return { error: 'Each part must be on a different job, or a different sub code of a job.' };
      parts = pieces;
      line.qty = String(pieces[0].qty);
      if (pieces[0].split) line.split = pieces[0].split; else delete line.split;
      if (!keys.includes('qty')) keys.push('qty');
      if (!keys.includes('split')) keys.push('split');
      if (R.num(line.tax_pct) != null && line.tax_pct !== '') {
        line.tax = (Math.round(poSync.lineAmt(line) * R.num(line.tax_pct)) / 100).toFixed(2);
        if (!keys.includes('tax')) keys.push('tax');
      }
    }
    if (!keys.length && !parts) continue;
    editedLineIds.push(String(line.id));
    editedLineFields[line.id] = uniq((editedLineFields[line.id] || []).concat(keys));
    existingEdited.push(String(line.id));
    expectLines[line.id] = { present: true, fields: Object.fromEntries(keys.map(k => [k, txt(line[k])])) };
    const jtWas = await lineJobText(b, division, order, was);
    const jtNow = await lineJobText(b, division, after, line);
    rows.push(row('delivery', `${lineDay(was)} delivery`, deliveryText(line, jtNow), { before: deliveryText(was, jtWas) }));
    if (daily) {
      also.push(`Edits the job's Daily Tracking entry for the ${lineDay(was)} delivery (${R.qtyText(R.num(was.qty) || 0)} → ${R.qtyText(R.num(line.qty) || 0)})`);
    } else if (line.po_row_id) {
      const j = poSync.lineJob(after, line);
      const jWas = poSync.lineJob(order, was);
      if (keys.includes('split') && txt(was.split) !== txt(line.split) && jWas.project_id === j.project_id) {
        // Another of the same job's sub codes: the row stays on its job and
        // takes the new codes (the page's _poMoveLine; the server re-codes it).
        also.push(`Re-codes the ${lineDay(was)} delivery's Material cost row on ${await b.jobName(division, j.project_id)} to ${await b.codesText(division, j.project_id, j.cost_code, j.sub_code) || 'no sub code'}`);
      } else if (keys.includes('split') && txt(was.split) !== txt(line.split)) {
        also.push(`Moves the ${lineDay(was)} delivery's Material cost row to ${await lineJobText(b, division, after, line) || await b.jobName(division, j.project_id)}`);
      } else if (keys.some(k => k !== 'invoice_num')) {
        also.push(`Updates the ${lineDay(was)} delivery's Material cost row in Daily Tracking on ${await b.jobName(division, j.project_id)}`);
      }
    }
    if (parts) {
      for (const p of parts.slice(1)) {
        const nl = Object.assign(clone(line), { id: store.newRecordId(), qty: String(p.qty), po_row_id: null });
        if (p.split) nl.split = p.split; else delete nl.split;
        if (R.num(nl.tax_pct) != null && nl.tax_pct !== '') nl.tax = (Math.round(poSync.lineAmt(nl) * R.num(nl.tax_pct)) / 100).toFixed(2);
        after.lines.push(nl);
        editedLineIds.push(nl.id);
        editedLineFields[nl.id] = LINE_KEYS.slice();
        expectLines[nl.id] = { present: true };
        rows.push(row('delivery', `${lineDay(nl)} delivery, part for ${p.label}`, deliveryText(nl, await lineJobText(b, division, after, nl)), { before: '', badge: 'new' }));
        also.push(...await costRowStatements(b, division, after, [nl], 'add'));
      }
    }
  }

  if (!rows.length) return { error: 'That is already how the order reads: nothing would change.' };
  if (editedFields.length > policy.MAX_EDIT_MARKS) return { error: 'That is too many changes for one card. Split it into smaller changes.' };
  for (const k of editedFields) if (HEADER_KEYS.includes(k)) expectFields[k] = txt(after[k]);

  const projection = {
    fields: uniq(SUMMARY_FIELDS.concat(editedFields.filter(k => HEADER_KEYS.includes(k)))),
    lines: existingEdited,
  };
  const jobChanged = editedFields.includes('project_id') || editedFields.some(k => /^split:/.test(k));
  const rowsChanged = jobChanged || editedFields.includes('cost_code') || editedFields.includes('sub_code');
  const print = poSync.orderFingerprint(order, projection);
  const card = baseCard(b, {
    kind, division,
    title: `${kind === 'po.delivery' ? 'Change deliveries on' : 'Edit'} purchase order ${order.po_number || ''} · ${label}`.replace(/\s+·/, ' ·'),
    record: order.po_number || null,
    summary: await summaryOf(b, division, order),
  });
  card.blocks.push({ heading: order.po_number || 'Purchase order', summary: card.summary, rows });
  card.notes = notes.concat(['Nothing else on the order changes.']);
  card.warnings = warnings;
  section(card, 'also', 'Also changes', also);
  return {
    kind, verb: 'edit', division, record: order.po_number || null, card,
    items: [{
      kind, division, recordId: String(order.id), basePrint: print,
      before: stripOrder(order), after,
      request: {
        call: {
          handler: 'purchase-orders', method: 'POST', query: { division },
          body: { purchaseOrder: after, editedFields, editedLineIds, editedLineFields, deletedLineIds: [] },
        },
        knobs: { expectOrder: { projection, print }, rowSeed: b.ctx.actionId },
        projection,
        // A card that changes the order's rows (its job, a split) is undone
        // only while every delivery still reads as it left them: a delivery
        // added to or moved onto a row since — raised, or from Daily Tracking —
        // would otherwise be taken off with it, or moved to another code or job.
        undoProjection: rowsChanged ? { fields: projection.fields, lines: 'raised', dailyCount: true } : projection,
        expect: { present: true, fields: expectFields, lines: expectLines },
        jobChanged,
      },
    }],
  };
}

function cap(s) { s = txt(s); return s ? s[0].toUpperCase() + s.slice(1) : s; }

// ── Move to another division ────────────────────────────────────────────────

async function buildMove(b, input) {
  const kind = 'po.move';
  const loc = await locateOrder(b, input, kind);
  if (!loc.order) return Object.assign(loc, { kind, division: loc.division || null });
  const { division, order } = loc;
  const target = input.move_to_division;
  if (!divisionTyped(b, target)) return { error: 'Move it only to a division the user named.' };
  const ok = policy.allowed(b.authz, kind, division, { target });
  if (!ok.ok) return { refused: ok.reason, kind, division };
  const tl = await b.list(target);
  if (tl.error) return { error: `${policy.divisionLabel(target)} orders could not be read, so the order cannot be moved there yet.` };
  if (tl.list.some(o => o && o.id === order.id)) return { error: 'The order is already in that list.' };
  let job = null, code = null;
  if (input.move_job) {
    if (!auth.PO_JOB_DIVISIONS.includes(target)) return { error: `${policy.divisionLabel(target)} orders carry no job.` };
    const j = await resolveJob(b, target, input.move_job.job);
    if (!j.job) return Object.assign(j, { kind, division });
    job = j.job;
    if (input.move_job.cost_code || input.move_job.sub_code) {
      const c = resolveCodes(b, job, input.move_job.cost_code, input.move_job.sub_code);
      if (!c.code) return Object.assign(c, { kind, division });
      code = c.code;
    }
  }
  const after = stripOrder(order);
  const number = R.mintNumber(tl.list, tl.retired);
  after.po_number = number;
  after.project_id = job ? String(job.id) : '';
  after.cost_code = code ? txt(code.cost_code) : '';
  after.sub_code = code ? txt(code.sub_code) : '';
  const editedFields = ['project_id', 'cost_code', 'sub_code', 'po_number'];
  const splits = poSync.poSplits(order);
  splits.forEach(s => editedFields.push(`split:${s.id}:remove`));
  delete after.splits;
  const editedLineIds = [];
  const editedLineFields = {};
  (after.lines || []).forEach(l => {
    if (l && 'split' in l) { delete l.split; editedLineIds.push(String(l.id)); editedLineFields[l.id] = ['split']; }
  });
  if (editedFields.length > policy.MAX_EDIT_MARKS) return { error: 'This order has too many jobs to move in one card.' };
  const fromLabel = policy.divisionLabel(division), toLabel = policy.divisionLabel(target);
  const card = baseCard(b, {
    kind, division, title: `Move purchase order ${order.po_number || ''} to ${toLabel} · ${fromLabel}`.replace(/\s+to /, ' to '),
    record: order.po_number || null, summary: await summaryOf(b, division, order),
  });
  const rows = [
    row('division', 'Division', toLabel, { before: fromLabel }),
    row('po_number', 'PO #', number, { before: txt(order.po_number) }),
  ];
  if (auth.PO_JOB_DIVISIONS.includes(division) || job) {
    rows.push(row('job', 'Job', job ? R.jobLabel(job) : 'None', { before: await b.jobName(division, order.project_id) || 'None' }));
    rows.push(row('codes', 'Cost / Sub Code', code ? R.codeLabel(code) : 'None',
      { before: await b.codesText(division, order.project_id, order.cost_code, order.sub_code) || 'None' }));
  }
  // Each row named as the order's jobs list names it: the job, and its code
  // where the order books that job under several.
  const entries = await orderJobs(b, division, order);
  for (const s of splits) {
    const e = entries.find(x => x.id === s.id);
    rows.push(row('split', 'Also books to', 'Dropped', { before: e ? e.label : await b.jobName(division, s.project_id) }));
  }
  card.blocks.push({ heading: order.po_number || 'Purchase order', summary: card.summary, rows });
  const raised = (order.lines || []).filter(l => !poSync.isDailyLine(l) && l.po_row_id);
  const daily = (order.lines || []).filter(poSync.isDailyLine);
  // What is dropped: its other jobs, and the other sub codes it books a job
  // under (the page's "+ 1 more job, 1 more sub code").
  const otherJobs = poSync.poProjectIds(order).filter(id => id !== txt(order.project_id)).length + splits.filter(s => !s.project_id).length;
  const otherCodes = splits.length - otherJobs;
  const dropped = [otherJobs ? `${otherJobs} other ${otherJobs === 1 ? 'job' : 'jobs'}` : '',
    otherCodes > 0 ? `${otherCodes} other ${otherCodes === 1 ? 'sub code' : 'sub codes'}` : ''].filter(Boolean).join(' and ');
  const also = [`Renumbered ${number} in ${toLabel}${job ? '' : ', with no job or codes, as the Purchase Orders page does'}${splits.length ? `; its ${dropped} ${splits.length === 1 ? 'is' : 'are'} dropped` : ''}`];
  if (raised.length) {
    if (auth.PO_JOB_DIVISIONS.includes(target) && job) {
      also.push(`Its ${raised.length} Material cost ${raised.length === 1 ? 'row' : 'rows'} in ${fromLabel} ${raised.length === 1 ? 'is' : 'are'} deleted and raised again on ${R.jobLabel(job)} as new rows`);
    } else {
      also.push(`Its ${raised.length} Material cost ${raised.length === 1 ? 'row is' : 'rows are'} deleted and none ${raised.length === 1 ? 'is' : 'are'} re-created${auth.PO_JOB_DIVISIONS.includes(target) ? ' until it has a job' : `: ${toLabel} orders carry no job`}`);
    }
  }
  if (daily.length) {
    also.push(`${daily.length} Daily Tracking ${daily.length === 1 ? 'delivery stays' : 'deliveries stay'} on ${await b.jobName(division, order.project_id) || 'the old job'} in ${fromLabel}, still naming ${order.po_number}`);
  }
  if (policy.seesProcurement(b.authz, division)) {
    const pc = await procurementCount(b, order.id);
    if (pc) also.push(tagged(`${pc} Procurement ${pc === 1 ? 'row' : 'rows'} linked to this order will show "moved"`, 'procurement'));
  }
  const files = await fileCount(b, order.id);
  if (files) also.push(`Its ${files} attached ${files === 1 ? 'file stays' : 'files stay'} in Documents`);
  section(card, 'also', 'Also changes', also);
  card.notes.push('No Undo for a move. Moving it back is a new move.');
  card.confirm = { label: 'Move', typed: null, prompt: null };
  const projection = { fields: HEADER_KEYS, lines: 'raised', dailyCount: true };
  const print = poSync.orderFingerprint(order, projection);
  return {
    kind, verb: 'move', division, record: order.po_number || null, card,
    items: [{
      kind, division, recordId: String(order.id), basePrint: print, before: stripOrder(order), after,
      request: {
        call: {
          handler: 'purchase-orders', method: 'POST', query: { division: target, from: division },
          body: { purchaseOrder: after, editedFields, editedLineIds, editedLineFields, deletedLineIds: [] },
        },
        knobs: { expectOrder: { projection, print }, requireUniqueNumber: 'retired', rowSeed: b.ctx.actionId },
        projection,
        undoProjection: null,
        expect: { present: true, inDivision: target },
        target,
      },
    }],
  };
}

// ── Delete an order ─────────────────────────────────────────────────────────

async function buildDelete(b, input, preset) {
  const kind = 'po.delete';
  const loc = preset || await locateOrder(b, input, kind);
  if (!loc.order) return Object.assign(loc, { kind, division: loc.division || null });
  const { division, order } = loc;
  const ok = policy.allowed(b.authz, kind, division);
  if (!ok.ok) return { refused: ok.reason, kind, division };
  const number = txt(order.po_number) || txt(order.title) || String(order.id);
  const card = baseCard(b, { kind, division, title: `Delete purchase order ${number} · ${policy.divisionLabel(division)}`, record: number, summary: await summaryOf(b, division, order) });
  card.blocks.push({ heading: number, summary: card.summary, rows: [
    row('division', 'Division', policy.divisionLabel(division)),
    row('status', 'Status', cap(txt(order.status) || 'pending')),
  ] });
  const raised = (order.lines || []).filter(l => !poSync.isDailyLine(l));
  const daily = (order.lines || []).filter(poSync.isDailyLine);
  const deleted = [];
  for (const l of raised) deleted.push(`Delivery ${lineDay(l)}: ${deliveryText(l, await lineJobText(b, division, order, l))}`);
  deleted.push(...await costRowStatements(b, division, order, raised.filter(l => l.po_row_id), 'remove'));
  for (const l of daily) deleted.push(`Delivery ${lineDay(l)} from Daily Tracking: ${R.qtyText(R.num(l.qty) || 0)}, taken off the order. Its row stays`);
  if (!deleted.length) deleted.push('The order has no deliveries');
  section(card, 'deleted', 'Deleted with it', deleted);
  const stays = [];
  if (daily.length) {
    stays.push(`${daily.length} Daily Tracking ${daily.length === 1 ? 'row' : 'rows'} on ${await b.jobName(division, order.project_id) || 'its job'} still ${daily.length === 1 ? 'names' : 'name'} ${number}; the job page lists ${daily.length === 1 ? 'it' : 'them'} with a "Create ${number}" button`);
  }
  if (policy.seesProcurement(b.authz, division)) {
    const pc = await procurementCount(b, order.id);
    if (pc) stays.push(tagged(`${pc} Procurement ${pc === 1 ? 'row' : 'rows'} linked to this order will show "removed"`, 'procurement'));
  }
  const files = await fileCount(b, order.id);
  if (files) stays.push(`Its ${files} attached ${files === 1 ? 'file stays' : 'files stay'} in Documents`);
  section(card, 'stays', 'Stays', stays);
  section(card, 'afterwards', 'Afterwards', [
    `${number} is retired: Mathis will not give it to a new order`,
    'A level 3 user can restore it later from its saved copy',
    `If ${number} has been used again by then, the restored order gets a new number`,
  ]);
  card.confirm = { label: 'Delete', typed: number, prompt: `Type ${number} to delete` };
  const projection = { fields: SUMMARY_FIELDS, lines: 'raised', dailyCount: true };
  const print = poSync.orderFingerprint(order, projection);
  return {
    kind, verb: 'delete', division, record: number, card,
    items: [{
      kind, division, recordId: String(order.id), basePrint: print, before: stripOrder(order), after: null,
      request: {
        call: { handler: 'purchase-orders', method: 'DELETE', query: { division, id: String(order.id) }, body: {} },
        knobs: { expectOrder: { projection, print } },
        projection,
        undoProjection: null,
        expect: { present: false },
        confirmText: number,
      },
    }],
  };
}

// ── Delete one delivery ─────────────────────────────────────────────────────

async function locateDelivery(b, input, kind, order, division, jobOf) {
  const ref = String(input.delivery || '').trim();
  const typedDates = b.typed.flatMap(t => R.datesIn(t, b.today));
  const refDates = R.datesIn(ref, b.today);
  const anchored = b.inTyped(ref) || (refDates.length && refDates.every(x => typedDates.some(y => y.m === x.m && y.d === x.d)));
  if (!ref || !anchored) return { error: 'Name the delivery as the user did (its invoice number, or its date).' };
  const m = await findDelivery(b, division, order, order.lines || [], ref, { cost_code: input.cost_code, sub_code: input.sub_code },
    { question: `Which delivery on ${order.po_number || 'the order'}?`, jobOf });
  return m.line ? m : Object.assign(m, { kind });
}

/**
 * A delivery choice as the question shows it: its date, figures and invoice,
 * and — where the order books its job under several sub codes, or it is on
 * another of the order's jobs — the row it is charged to. Two deliveries of
 * one invoice on a job's Flatwork and Curb read apart only by that.
 */
async function deliveryChoiceText(b, division, order, l, where) {
  const base = R.lineLabel(l);
  if (!where || !where.project_id) return base;
  const n = poSync.jobEntriesOn(order, where.project_id).length;
  if (n === 1 && txt(order.project_id) === where.project_id && !txt(where.split)) return base;
  if (n === 1) return `${base} \u00b7 ${await b.jobName(division, where.project_id)}`;
  return `${base} \u00b7 ${await entryText(b, division, where)}`;
}

/**
 * Which of `lines` the user named (`ref`, already checked to be their words):
 *   { line } | needs (its choices naming each delivery's row) | { error }.
 * A choice of an earlier question sent back is taken whole, by its text. Then
 * the invoice number, date and quantity (R.matchDelivery); where that leaves
 * several, what else the user typed tells them apart: the unit cost or the
 * amount, and the row's sub code — its description ("curb") or the code as a
 * code — from `ref` or from `codes` ({ cost_code, sub_code } as the model gave
 * them). Only what the user typed narrows: a delivery is a record pick.
 * `jobOf(line)` is where a delivery is charged (default: its row on `order`).
 */
async function findDelivery(b, division, order, lines, ref, codes, { question, jobOf } = {}) {
  const all = (lines || []).filter(l => l && l.id != null);
  const where = l => (jobOf ? jobOf(l) : null) || poSync.lineJob(order, l);
  const labelled = [];
  for (const l of all) labelled.push({ l, label: await deliveryChoiceText(b, division, order, l, where(l)) });
  const ask = pool => needs('delivery', question || 'Which delivery?',
    pool.slice(0, R.MAX_CHOICES).map(x => ({ label: x.label, value: `the ${x.label} delivery` })));
  // A choice sent back: "the <label> delivery", or the label alone — taken
  // whole only where the user's own words carry all of it (the choice they
  // picked comes back as their message). A reference anchored by its date
  // alone may not pick a row by the rest of a label the user never sent.
  const bare = R.norm(String(ref || '').replace(/^\s*the\s+/i, '').replace(/\s+delivery\s*$/i, ''));
  const byLabel = b.inTyped(ref) ? labelled.filter(x => R.norm(x.label) === bare) : [];
  if (byLabel.length === 1) return { line: byLabel[0].l };
  const m = R.matchDelivery(all, ref, b.today);
  if (m.line) return { line: m.line };
  let pool = labelled.filter(x => (m.choices || []).includes(x.l));
  if (pool.length < 2) return ask(pool.length ? pool : labelled);
  // The amount or the unit cost, typed.
  const nums = R.numbersIn(String(ref).replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ').replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' '))
    .filter(n => R.anchoredNumber(n, b.typed));
  if (nums.length) {
    const near = (x, n) => x != null && Math.abs(x - n) < 0.005;
    const hit = pool.filter(x => nums.some(n => near(R.num(x.l.unit_cost), n) || near(poSync.lineAmt(x.l), n)));
    if (hit.length) pool = hit;
  }
  // The row's sub code: its description in the user's words, or the code
  // typed as a code.
  if (pool.length > 1) {
    const rows = [];
    for (const x of pool) {
      const w = where(x.l);
      const p = await b.job(division, w.project_id);
      const hit = p && (p.codes || []).find(c => txt(c.cost_code) === txt(w.cost_code) && txt(c.sub_code) === txt(w.sub_code));
      rows.push({ x, cost_code: txt(w.cost_code), sub_code: txt(w.sub_code), description: hit ? txt(hit.description) : '' });
    }
    const words = new Set(R.tokens(ref));
    const byDesc = rows.filter(r => r.description && R.tokens(r.description).every(w => words.has(w)) && b.inTyped(r.description));
    if (byDesc.length && byDesc.length < rows.length) pool = byDesc.map(r => r.x);
    else {
      const cc = txt(codes && codes.cost_code).trim(), sc = txt(codes && codes.sub_code).trim();
      if ((cc || sc) && (!cc || b.codeInTyped(cc)) && (!sc || b.codeInTyped(sc, [cc].concat(rows.map(r => r.cost_code)).filter(Boolean)))) {
        const mc = R.matchCodes({ codes: rows }, cc, sc);
        const picked = mc.code ? [mc.code] : (mc.choices && !mc.none ? mc.choices : []);
        if (picked.length && picked.length < rows.length) pool = picked.map(r => r.x);
      }
    }
  }
  if (pool.length === 1) return { line: pool[0].l };
  return ask(pool);
}

async function buildDeliveryDelete(b, input, preset) {
  const kind = 'po.delivery.delete';
  const loc = preset || await locateOrder(b, input, kind);
  if (!loc.order) return Object.assign(loc, { kind, division: loc.division || null });
  const { division, order } = loc;
  const ok = policy.allowed(b.authz, kind, division);
  if (!ok.ok) return { refused: ok.reason, kind, division };
  const found = preset && preset.line ? { line: preset.line } : await locateDelivery(b, input, kind, order, division);
  if (!found.line) return Object.assign(found, { division });
  const line = found.line;
  if (poSync.isDailyLine(line)) {
    return { error: 'That delivery comes from a Daily Tracking row. It comes off the order when the row\'s PO # is cleared on the job page; Mathis does not delete it from the order.' };
  }
  const number = txt(order.po_number) || txt(order.title) || String(order.id);
  const after = stripOrder(order);
  after.lines = (after.lines || []).filter(l => String(l.id) !== String(line.id));
  const card = baseCard(b, { kind, division, title: `Delete a delivery from ${number} · ${policy.divisionLabel(division)}`, record: number, summary: await summaryOf(b, division, order) });
  const jt = await lineJobText(b, division, order, line);
  card.blocks.push({ heading: number, summary: card.summary, rows: [row('delivery', `Delivery ${lineDay(line)}`, 'Deleted', { before: deliveryText(line, jt) })] });
  const deleted = [`Delivery ${lineDay(line)}: ${deliveryText(line, jt)}`];
  if (line.po_row_id) deleted.push(...await costRowStatements(b, division, order, [line], 'remove'));
  section(card, 'deleted', 'Deleted', deleted);
  section(card, 'afterwards', 'Afterwards', ['A level 2 user or above can bring the delivery back']);
  card.notes.push('Nothing else on the order changes.');
  card.confirm = { label: 'Delete', typed: number, prompt: `Type ${number} to delete this delivery` };
  const projection = { fields: SUMMARY_FIELDS, lines: [String(line.id)] };
  const print = poSync.orderFingerprint(order, projection);
  return {
    kind, verb: 'delete', division, record: number, card,
    items: [{
      kind, division, recordId: String(order.id), basePrint: print, before: stripOrder(order), after,
      request: {
        call: {
          handler: 'purchase-orders', method: 'POST', query: { division },
          body: { purchaseOrder: after, deletedLineIds: [String(line.id)], editedFields: [], editedLineIds: [], editedLineFields: {} },
        },
        knobs: { expectOrder: { projection, print }, rowSeed: b.ctx.actionId },
        projection,
        undoProjection: { fields: SUMMARY_FIELDS, lines: [String(line.id)] },
        expect: { present: true, lines: { [line.id]: { present: false } } },
        lineId: String(line.id),
        confirmText: number,
      },
    }],
  };
}

// ── Restore an order ────────────────────────────────────────────────────────

async function deletedOrders(b, division) {
  try {
    return await b.sql`
      SELECT record_id, po_number, snapshot, deleted_at, deleted_by, via FROM record_tombstones
      WHERE company_code = ${b.co} AND kind = 'po' AND scope = ${division} AND reason = 'deleted'
      ORDER BY deleted_at DESC LIMIT 500
    `;
  } catch { return []; }
}

async function lateEdits(b, kind, scope, recordId) {
  try {
    const r = await b.sql`
      SELECT username, created_at, payload FROM record_tombstone_rejects
      WHERE company_code = ${b.co} AND kind = ${kind} AND scope = ${scope} AND record_id = ${String(recordId)}
      ORDER BY created_at LIMIT 20
    `;
    return r;
  } catch { return []; }
}

function changedKeys(snapshot, payload) {
  const p = payload && payload.order ? payload.order : payload;
  if (!p || typeof p !== 'object' || !snapshot) return [];
  const out = [];
  for (const k of HEADER_KEYS) if (k in p && txt(p[k]) !== txt(snapshot[k])) out.push(k.replace(/_/g, ' '));
  if (payload && payload.line) out.push('a delivery');
  else if (Array.isArray(p.lines) && JSON.stringify(p.lines.map(l => [l && l.id, l && l.qty, l && l.unit_cost]))
    !== JSON.stringify((snapshot.lines || []).map(l => [l && l.id, l && l.qty, l && l.unit_cost]))) out.push('its deliveries');
  return out;
}

async function buildRestore(b, input, preset) {
  const kind = 'po.restore';
  const ref = String((input && input.po) || '').trim();
  let division = input && input.division;
  let hit = preset || null;
  if (!hit) {
    const n = R.poNumberOf(ref);
    if (!ref || (n != null ? !R.anchoredNumber(n, b.typed) : !b.inTyped(ref))) return { error: 'Use the PO number or description the user typed.' };
    const pool = division && divisionTyped(b, division) ? [division] : policy.readableDivisions(b.authz);
    const found = [];
    for (const d of pool) {
      for (const t of await deletedOrders(b, d)) {
        const snap = t.snapshot || {};
        const match = n != null ? R.poNumberNum(t.po_number || snap.po_number) === n
          : (R.norm(snap.title) === R.norm(ref) || R.norm(t.po_number) === R.norm(ref));
        if (match) found.push({ division: d, tomb: t });
      }
    }
    if (!found.length) return { error: `No deleted purchase order matching "${ref.slice(0, 60)}" in the lists this user can see.` };
    if (found.length > 1) {
      return needs('po', `More than one deleted order matches "${ref.slice(0, 40)}". Which one?`,
        found.slice(0, R.MAX_CHOICES).map(f => {
          const when = f.tomb.deleted_at ? new Date(f.tomb.deleted_at).toISOString().slice(0, 10) : '';
          const lab = `${f.tomb.po_number || (f.tomb.snapshot || {}).title || 'Order'} · ${policy.divisionLabel(f.division)}${when ? ` · deleted ${when}` : ''}`;
          return { label: lab, value: lab };
        }), { kind, division: null });
    }
    hit = found[0];
  }
  division = hit.division;
  const ok = policy.allowed(b.authz, kind, division);
  if (!ok.ok) return { refused: ok.reason, kind, division };
  const l = await b.list(division);
  if (l.error) return { error: l.error };
  const snap = stripOrder(hit.tomb.snapshot || {});
  if (!snap.id) return { error: 'That order\'s saved copy is missing, so it cannot be restored.' };
  if (l.list.some(o => o && o.id === snap.id)) return { error: `${snap.po_number || 'That order'} is on the list already: it is not deleted.` };
  // The cleared leftover of a half-landed move: the order lives on in another
  // division, and putting this copy back would charge its deliveries twice.
  // Named only when this reader may see that division's list.
  const away = await poSync.livesElsewhere(b.sql, b.co, division, snap.id);
  if (away) {
    const where = policy.readableDivisions(b.authz).includes(away.division)
      ? `${policy.divisionLabel(away.division)}${away.poNumber ? ` as ${away.poNumber}` : ''}` : 'another division';
    return { error: `${snap.po_number || 'That order'} lives on in ${where}, so it is not restored in ${policy.divisionLabel(division)}.` };
  }
  const order = clone(snap);
  const dailyDropped = (order.lines || []).filter(poSync.isDailyLine);
  order.lines = (order.lines || []).filter(x => !poSync.isDailyLine(x)).map(x => Object.assign({}, x, { po_row_id: null }));
  const oldNumber = txt(snap.po_number);
  const norm = s => String(s || '').trim().toLowerCase();
  const taken = oldNumber && l.list.some(o => o && norm(o.po_number) === norm(oldNumber));
  if (taken || !oldNumber) order.po_number = R.mintNumber(l.list, l.retired);
  const label = policy.divisionLabel(division);
  const card = baseCard(b, { kind, division, title: `Restore purchase order ${order.po_number} · ${label}`, record: order.po_number, summary: await summaryOf(b, division, order) });
  const rows = [row('po_number', 'PO #', order.po_number, taken ? { before: oldNumber, badge: 'new number' } : {})];
  if (auth.PO_JOB_DIVISIONS.includes(division)) rows.push(row('job', 'Job', await b.jobName(division, order.project_id) || 'None'));
  rows.push(row('supplier', 'Vendor', order.supplier || 'None'), row('title', 'Description', order.title || 'None'),
    row('status', 'Status', cap(txt(order.status) || 'pending')));
  for (const x of order.lines) rows.push(row('delivery', `Delivery ${lineDay(x)}`, deliveryText(x, await lineJobText(b, division, order, x))));
  card.blocks.push({ heading: order.po_number, summary: card.summary, rows });
  const returns = [`The order comes back with its ${order.lines.length} ${order.lines.length === 1 ? 'delivery' : 'deliveries'}`];
  const withRows = order.lines.filter(poSync.lineHasCost);
  returns.push(...await costRowStatements(b, division, order, withRows, 'add'));
  if (policy.seesProcurement(b.authz, division)) {
    const pc = await procurementCount(b, order.id);
    if (pc) returns.push(tagged(`${pc} Procurement ${pc === 1 ? 'row' : 'rows'} linked to it read "linked" again`, 'procurement'));
  }
  section(card, 'returns', 'Comes back', returns);
  const notBack = [];
  if (withRows.length) notBack.push('Its cost rows are raised again as new rows: re-coding done on the old rows is not brought back');
  if (taken) notBack.push(`${oldNumber} is now used by another order, so it gets the new number ${order.po_number}; Daily Tracking rows naming ${oldNumber} stay with that order`);
  else if (dailyDropped.length || auth.PO_JOB_DIVISIONS.includes(division)) notBack.push(`Daily Tracking rows that still name ${oldNumber} are recorded on it again while it keeps that number`);
  section(card, 'not_returning', 'Does not come back', notBack);
  const late = await lateEdits(b, 'po', division, snap.id);
  if (late.length) {
    section(card, 'late_edits', `${late.length} ${late.length === 1 ? 'edit' : 'edits'} from open tabs arrived after the delete (not applied)`, late.map(r => {
      const keys = changedKeys(snap, r.payload);
      const when = r.created_at ? new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';
      return `${r.username || 'Someone'}${when ? ` (${when})` : ''}: ${keys.length ? `changed ${keys.join(', ')}` : 'saved it unchanged'}`;
    }));
  }
  card.confirm = { label: 'Restore', typed: null, prompt: null };
  const print = poSync.orderFingerprint(null, null);
  return {
    kind, verb: 'restore', division, record: order.po_number, card,
    items: [{
      kind, division, recordId: String(order.id), basePrint: print, before: null, after: order,
      request: {
        call: { handler: 'purchase-orders', method: 'POST', query: { division }, body: { purchaseOrder: order } },
        knobs: { restore: { order: true }, rowSeed: b.ctx.actionId, requireUniqueNumber: true },
        projection: null,
        undoProjection: { fields: HEADER_KEYS, lines: 'raised' },
        expect: { present: true },
        rowLines: withRows.map(x => x.id),
      },
    }],
  };
}

// ── Restore one delivery ────────────────────────────────────────────────────

async function buildDeliveryRestore(b, input, preset) {
  const kind = 'po.delivery.restore';
  const loc = preset || await locateOrder(b, input, kind);
  if (!loc.order) return Object.assign(loc, { kind, division: loc.division || null });
  const { division, order } = loc;
  const ok = policy.allowed(b.authz, kind, division);
  if (!ok.ok) return { refused: ok.reason, kind, division };
  let tombs = [];
  try {
    tombs = await b.sql`
      SELECT record_id, snapshot, deleted_at, deleted_by FROM record_tombstones
      WHERE company_code = ${b.co} AND kind = 'po_line' AND parent_id = ${String(order.id)} AND reason = 'deleted'
      ORDER BY deleted_at DESC LIMIT 200
    `;
  } catch { tombs = []; }
  const lines = tombs.map(t => Object.assign({}, t.snapshot || {}, { _tomb: t })).filter(x => x.id != null
    && !(order.lines || []).some(l => String(l.id) === String(x.id)));
  if (!lines.length) return { error: `No deleted delivery of ${order.po_number || 'that order'} can be brought back.` };
  let line;
  if (preset && preset.lineId) line = lines.find(x => String(x.id) === String(preset.lineId));
  else {
    // Each named by the row it was charged to when it went (its tombstone).
    const f = await locateDelivery(b, input, kind, Object.assign({}, order, { lines }), division,
      l => (l.charged_to && l.charged_to.project_id ? { project_id: txt(l.charged_to.project_id), cost_code: txt(l.charged_to.cost_code),
        sub_code: txt(l.charged_to.sub_code), split: txt(l.split) } : null));
    if (!f.line) return Object.assign(f, { division });
    line = f.line;
  }
  if (!line) return { error: 'That delivery cannot be brought back.' };
  const restored = Object.assign({}, line, { po_row_id: null });
  delete restored._tomb;
  delete restored.charged_to;
  // Where it comes back: on the row of the order it was on, charged as its
  // deleted cost row was. That row may have changed since — come off the
  // order, been re-coded (Curb to Walls) or pointed at another job — and put
  // back as it is, the delivery would land under codes or on a job nobody
  // chose. Its deleted cost row says where it was charged: the row of the
  // order now under that job and those codes takes it, and with none there it
  // is not restored.
  const wasOn = txt(restored.split).trim();
  let charged = null;
  if (line.po_row_id) {
    try {
      const t = await b.sql`
        SELECT snapshot FROM record_tombstones
        WHERE company_code = ${b.co} AND kind = 'daily_row' AND record_id = ${String(line.po_row_id)}
        LIMIT 1
      `;
      const snap = t[0] && t[0].snapshot;
      if (snap && snap.project_id) charged = { project_id: txt(snap.project_id), cost_code: txt(snap.cost_code), sub_code: txt(snap.sub_code) };
    } catch { charged = null; }
  }
  // The order's row it was on, as it was when the delivery went (its
  // tombstone says, since this was added; before, its cost row's codes stand
  // in). A re-code made on the job's cost tab is not brought back.
  const ct = line.charged_to && typeof line.charged_to === 'object' && line.charged_to.project_id
    ? { project_id: txt(line.charged_to.project_id), cost_code: txt(line.charged_to.cost_code), sub_code: txt(line.charged_to.sub_code) } : null;
  if (ct) charged = ct;
  const lands = poSync.lineJob(order, restored);
  const rowGone = wasOn && !poSync.poSplits(order).some(s => s.id === wasOn && s.project_id);
  if (charged ? !poSync.sameJobCodes(lands, charged) || rowGone : rowGone) {
    const back = charged && poSync.jobEntriesOn(order, charged.project_id).find(e => poSync.sameJobCodes(e, charged));
    if (!back) {
      if (!charged) return { error: `The job row that delivery was on is no longer on ${order.po_number || 'the order'}. Add it back to the order first, then restore the delivery.` };
      return { error: `That delivery was charged to ${await b.jobName(division, charged.project_id)} under ${await b.codesText(division, charged.project_id, charged.cost_code, charged.sub_code) || 'no sub code'}, and that row is no longer on ${order.po_number || 'the order'}. Add it back to the order first, then restore the delivery.` };
    }
    if (back.id) restored.split = back.id; else delete restored.split;
  }
  const after = stripOrder(order);
  after.lines = (after.lines || []).concat([restored]);
  const number = txt(order.po_number) || txt(order.title);
  const card = baseCard(b, { kind, division, title: `Restore a delivery on ${number} · ${policy.divisionLabel(division)}`, record: number, summary: await summaryOf(b, division, order) });
  const jt = await lineJobText(b, division, after, restored);
  card.blocks.push({ heading: number, summary: card.summary, rows: [row('delivery', `Delivery ${lineDay(restored)}`, deliveryText(restored, jt), { before: 'Deleted' })] });
  const returns = [`Delivery ${lineDay(restored)} comes back on ${number}`];
  if (poSync.lineHasCost(restored)) returns.push(...await costRowStatements(b, division, after, [restored], 'add'));
  section(card, 'returns', 'Comes back', returns);
  if (poSync.lineHasCost(restored)) section(card, 'not_returning', 'Does not come back', ['Its cost row is raised again as a new row: re-coding done on the old row is not brought back']);
  card.confirm = { label: 'Restore', typed: null, prompt: null };
  const lid = String(restored.id);
  const projection = { fields: SUMMARY_FIELDS, lines: [lid] };
  const print = poSync.orderFingerprint(order, projection);
  return {
    kind, verb: 'restore', division, record: number, card,
    items: [{
      kind, division, recordId: String(order.id), basePrint: print, before: stripOrder(order), after,
      request: {
        call: {
          handler: 'purchase-orders', method: 'POST', query: { division },
          body: { purchaseOrder: after, editedFields: [], editedLineIds: [lid], editedLineFields: { [lid]: LINE_KEYS.slice() }, deletedLineIds: [] },
        },
        knobs: { expectOrder: { projection, print }, restore: { lineIds: [lid] }, rowSeed: b.ctx.actionId },
        projection,
        undoProjection: projection,
        expect: { present: true, lines: { [lid]: { present: true } } },
        lineId: lid,
      },
    }],
  };
}

// ── Dispatch ────────────────────────────────────────────────────────────────

const BUILDERS = {
  propose_purchase_order: buildCreate,
  propose_purchase_order_from_daily: buildFromDaily,
  propose_purchase_order_change: buildChange,
  propose_purchase_order_delete: buildDelete,
  propose_delivery_delete: buildDeliveryDelete,
  propose_purchase_order_restore: buildRestore,
  propose_delivery_restore: buildDeliveryRestore,
  // The filing tools (PR 1F), in ./files.js. Required when called: files.js
  // builds its cards with this module's pieces.
  propose_attach_to_purchase_order: (b, input) => require('./files').buildAttach(b, input),
  propose_file_to_documents:        (b, input) => require('./files').buildDocs(b, input),
  // docs8 B: a PDF posted to the Safety Center (a file kind, ./files.js).
  propose_safety_document:          (b, input) => require('./files').buildSafety(b, input),
};
// The row kinds' builders (PR 3, ./kinds): built with this module's pieces.
Object.assign(BUILDERS, rowKinds.BUILDERS);

module.exports = {
  Build, BUILDERS, SUMMARY_FIELDS,
  buildCreate, buildFromDaily, buildChange, buildMove, buildDelete, buildDeliveryDelete, buildRestore, buildDeliveryRestore,
  filterCard, cardAllow, cardHidden, modelView, baseCard, section, row, deliveryText, lineJobText, entryText, orderJobs, resolveEntry, summaryOf, locateOrder,
  divisionTyped, stripOrder, needs, divisionChoices, jobChoices, touchedOut, resolveJob, resolveCodes,
};
