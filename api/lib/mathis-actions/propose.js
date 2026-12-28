'use strict';
/**
 * A propose_* tool call from the model, end to end (PLAN 1.2 steps 3-5):
 * check the input, return the card this turn already made, apply the
 * proposal rate limits, build the card (preview.js), store it, supersede older
 * cards, close answered questions, and log it.
 *
 * Answers { card, modelText } (the card as this login may see it, and what the
 * model is told: the same card, no id, "awaiting the user's confirm") or
 * { error } (a sentence for the model).
 */

const registry = require('./registry');
const preview = require('./preview');
const store = require('./store');
const rowKinds = require('./kinds');

// A question chain's typed words: the request that began it, always (it holds
// the values asked for, "QX-55", and the job), and its answers after it. A
// list of up to 25 records can ask about each in turn (kinds/multi.js
// buildMany), so every answer of such a chain is kept, newest first within
// CHAIN_CHARS (a long typed answer drops the oldest answers, never the request).
const MAX_CHAIN = 26;
const CHAIN_CHARS = 12000;

// The answer a file question's button sends ("file #12"), and the inputs that name files.
const FILE_ANSWER = /^\s*file\s*#\s*\d{1,15}\s*$/i;
const FILE_KEYS = new Set(['file', 'files', 'document', 'attach']);

/** The typed words an open question carries into its answer's turn. */
function chainOf(open) {
  const all = [].concat(Array.isArray(open.card._chain) ? open.card._chain : [], [String(open.source_text || '')]).filter(Boolean).map(String);
  if (!all.length) return [];
  const first = all[0];
  const kept = [];
  let n = first.length;
  for (const t of all.slice(1).slice(-(MAX_CHAIN - 1)).reverse()) {
    if (n + t.length > CHAIN_CHARS) break;
    kept.unshift(t);
    n += t.length;
  }
  return [first].concat(kept);
}

/**
 * The model's input for this call, with what the request asked for besides
 * the file filled in where the model left it out, when this message is a
 * file question's button ("file #<id>", as "Which of the files you sent
 * earlier?" sends it) answering a question this tool asked: the button says
 * only which file, so who, division, folder and the order's details stand as
 * the request gave them. Never over what the model sent, never a file, and
 * the model's own input object is not changed; every value is still checked
 * against the user's typed words by the builder, as on the request's turn.
 * A question saved before this (no `_input`) is answered as before.
 */
function withRequestInput(open, toolName, raw, message) {
  const kept = open && open.card && open.card._tool === toolName ? open.card._input : null;
  if (!kept || typeof kept !== 'object' || Array.isArray(kept) || !FILE_ANSWER.test(String(message || ''))) return raw;
  const filled = Object.assign({}, raw);
  for (const [k, v] of Object.entries(kept)) {
    if (FILE_KEYS.has(k)) continue;
    if (filled[k] == null || filled[k] === '') filled[k] = v;
  }
  return filled;
}

/**
 * ctx: { sql, authz, authorization, threadId, turnId, message, today, attachments, openNeeds, seenLibraryIds, multi }
 *   seenLibraryIds  library document ids a library tool showed on this turn
 *                   (a filing card may name only those, PR 1F)
 *   multi           the console draws a card of several records (G6: it
 *                   claims 'multi'); an older one gets one record per card
 */
async function propose(ctx, toolName, input) {
  const tool = registry.BY_NAME.get(toolName);
  if (!tool) return { error: 'There is no such tool.' };
  if (!ctx.threadId || !ctx.turnId) return { error: 'Changes can only be prepared in your own conversation in the Mathis console.' };
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  // The answers of an open question count as typed words of this request.
  const open = ctx.openNeeds && ctx.openNeeds.card ? ctx.openNeeds : null;
  const inp = withRequestInput(open, toolName, raw, ctx.message);
  const bad = registry.checkInput(toolName, inp, ctx.authz, ctx.caps);
  if (bad) return { error: `The request was not in the right shape: ${bad}` };
  const { sql, authz } = ctx;
  const co = authz.companyCode;

  // A re-sent turn gets the card it already made.
  const prior = await store.findByTurn(sql, { companyCode: co, userId: authz.userId, turnId: ctx.turnId });
  if (prior && prior.status !== 'needs') {
    const card = preview.filterCard(Object.assign({}, prior.card, { status: prior.status }), authz);
    return { card, modelText: preview.modelView(card, { existing: true }), existing: true };
  }

  const u = await store.usage(sql, { companyCode: co, userId: authz.userId });
  const limit = store.proposalLimit(u, tool.danger);
  if (limit) return { error: limit };

  const actionId = store.newActionId();
  const chain = open ? chainOf(open) : [];
  // The words of this same tool's questions in a row (the request the first
  // was asked of and the answers since): a card tells its own question's
  // words from another kind's (kinds/jobs.js atConfirm).
  const ownChain = open && open.card._tool === toolName ? chainOf({ card: { _chain: open.card._ownChain }, source_text: open.source_text }) : [];
  const b = new preview.Build({
    sql, authz, authorization: ctx.authorization, threadId: ctx.threadId, turnId: ctx.turnId, actionId,
    message: ctx.message, chain, ownChain, today: ctx.today, attachments: ctx.attachments || [],
    // A filing question's answer turn files what the question was asked about
    // (the files on that turn, and the files it offered as choices).
    seenLibraryIds: Array.isArray(ctx.seenLibraryIds) ? ctx.seenLibraryIds : [],
    carriedAttached: open && Array.isArray(open.card._attached) ? open.card._attached : [],
    carriedSeen: open && Array.isArray(open.card._seen) ? open.card._seen : [],
    // G6: the console draws a card of several records (it claims 'multi').
    multi: Boolean(ctx.multi),
    // docs8 B: the console files into the library, the Safety Center and the
    // report logo (it claims 'places').
    places: Boolean(ctx.places),
    // docs8 D: a pressed Save… button's draft (the chat handler checked it is a live draft of this login here).
    saveDraft: ctx.saveDraft || null,
    // docs8 E: a plan set was read earlier on this turn (a tag card's note loses its amounts).
    planTurn: ctx.planTurn === true,
  });
  // Lane G: the order (or delivery) and the document it was read from, on
  // one card, for a console that draws it ('po-file').
  const composite = require('./composite');
  const both = composite.wanted(ctx, toolName, inp);
  let out;
  try {
    // A login that may not make the order is refused before any question about its file.
    const first = both ? composite.levelFirst(b, toolName, inp) : null;
    const prep = both && !first ? await composite.prepare(b, ctx, inp) : (first ? { stop: first } : null);
    if (prep && prep.stop) out = prep.stop.needs ? Object.assign(prep.stop, { kind: tool.kind, stash: require('./files').stashOf(b, prep.stop.seen) }) : prep.stop;
    else {
      out = await preview.BUILDERS[toolName](b, inp);
      if (both) out = await composite.wrap(b, ctx, toolName, inp, out, prep);
      else if (out && !out.needs && !out.refused && !out.error) await composite.plainAlready(b, out);
    }
  } catch (err) {
    console.error('[mathis-actions] preview failed:', err.message);
    return { error: 'The card could not be prepared just now. Try again.' };
  }
  const kind = out.kind || tool.kind;
  if (out.refused) {
    await store.log(sql, { companyCode: co, actionId, event: 'propose_refused', userId: authz.userId, username: authz.username,
      division: out.division || null, detail: { kind, reason: out.refused, tool: toolName } });
    return { error: `${out.refused} Nothing was prepared.` };
  }
  if (out.error) return { error: out.error };

  const sourceText = String(ctx.message || '').slice(0, 4000);
  if (out.needs) {
    const card = preview.baseCard(b, { kind, division: out.division || '', title: 'A question before the card', record: null });
    card.status = 'needs';
    card.expiresAt = new Date(Date.now() + store.NEEDS_TTL_MS).toISOString();
    card.needs = Object.assign({}, out.needs, { expiresAt: card.expiresAt });
    card._chain = chain;
    card._ownChain = ownChain;
    card._tool = toolName;
    // The request's input, for the answer to a file question (above).
    card._input = inp;
    // Server-only keys a builder keeps for the answer's turn (files.js: _attached, _seen).
    for (const [k, v] of Object.entries(out.stash || {})) if (k.startsWith('_')) card[k] = v;
    const saved = await store.saveForTurn(sql, {
      id: actionId, companyCode: co, userId: authz.userId, username: authz.username, threadId: ctx.threadId,
      turnId: ctx.turnId, sourceText, kind, verb: registry.VERB[kind] || tool.verb, division: out.division || '',
      status: 'needs', card,
    }, []);
    const row = saved.row || saved.existing;
    if (!row) return { error: 'The question could not be saved just now.' };
    if (saved.row) {
      await store.log(sql, { companyCode: co, actionId: row.id, event: 'needs', userId: authz.userId, username: authz.username,
        division: out.division || null, detail: { kind, field: out.needs.field } });
    }
    const filtered = preview.filterCard(Object.assign({}, row.card, { status: row.status }), authz);
    return { card: filtered, modelText: preview.modelView(filtered) };
  }

  if ((out.items || []).length > store.LIMITS.recordsPerCard) return { error: 'A card can change at most 25 records.' };
  // Several records on one card (G6, PLAN 1.12 rule 2): an edit with an Undo
  // only, never a delete, and only where this level could put every one of
  // them back (Undo rights up front); else one card per record. A console
  // that cannot draw such a card (an older tab) is told to reload.
  if ((out.items || []).length > 1 && registry.ROW_KINDS.includes(kind)) {
    const why = rowKinds.multiProblem(kind, out.items, authz, out.division)
      || (ctx.multi ? null : `This Mathis tab cannot show a card of several records. Ask the user to reload the page, or: ${require('./kinds/multi').NEXT_BY_NAME}`);
    if (why) {
      await store.log(sql, { companyCode: co, actionId, event: 'propose_refused', userId: authz.userId, username: authz.username,
        division: out.division || null, detail: { kind, reason: why, tool: toolName, records: out.items.length } });
      return { error: `${why} Nothing was prepared.` };
    }
  }
  // Kept with the item so a stale confirm can build the card again.
  out.items.forEach(it => {
    it.request.input = inp; it.request.tool = toolName; it.request.chain = chain; it.request.today = ctx.today;
    if (ownChain.length) it.request.ownChain = ownChain;
    if (ctx.multi) it.request.multiOk = true;
  });
  const saved = await store.saveForTurn(sql, {
    id: actionId, companyCode: co, userId: authz.userId, username: authz.username, threadId: ctx.threadId,
    turnId: ctx.turnId, sourceText, kind: out.kind, verb: out.verb, division: out.division, status: 'proposed', card: out.card,
  }, out.items);
  if (saved.existing) {
    const card = preview.filterCard(Object.assign({}, saved.existing.card, { status: saved.existing.status }), authz);
    return { card, modelText: preview.modelView(card, { existing: true }), existing: true };
  }
  const row = saved.row;
  await afterNewCard(sql, authz, row, out);
  const filtered = preview.filterCard(Object.assign({}, row.card, { status: row.status }), authz);
  return { card: filtered, modelText: preview.modelView(filtered) };
}

/** Supersede, close answered questions, log. Shared with the stale rebuild and undo. */
async function afterNewCard(sql, authz, row, out) {
  const co = authz.companyCode;
  // A create card replaces the thread's earlier unconfirmed card of its kind
  // (the purchase-order creates, and a row kind's create, PR 3).
  const isCreate = ['po.create', 'po.create.from_daily', 'po.create.files'].includes(out.kind) || (registry.ROW_KINDS.includes(out.kind) && registry.VERB[out.kind] === 'create');
  // A new order with its file and one without are one purchase: each replaces the other.
  const PO_CREATES = ['po.create', 'po.create.files'];
  const gone = await store.supersede(sql, {
    companyCode: co, userId: authz.userId, threadId: row.thread_id, kind: out.kind, kinds: PO_CREATES.includes(out.kind) ? PO_CREATES : null,
    recordId: out.items[0] && out.items[0].recordId, recordIds: (out.items || []).map(i => i.recordId), isCreate, exceptId: row.id,
  });
  for (const g of gone) {
    await store.log(sql, { companyCode: co, actionId: g.id, event: 'superseded', userId: authz.userId, username: authz.username,
      division: g.division, detail: { by: row.id } });
  }
  await store.closeNeeds(sql, { companyCode: co, userId: authz.userId, threadId: row.thread_id, exceptId: row.id });
  await store.log(sql, { companyCode: co, actionId: row.id, event: 'proposed', userId: authz.userId, username: authz.username,
    division: out.division, detail: { kind: out.kind, danger: registry.DANGER.has(out.kind), record: out.record || null,
      source_text: row.source_text, undo_of: row.undo_of || null } });
}

module.exports = { propose, afterNewCard, chainOf, withRequestInput, MAX_CHAIN };
