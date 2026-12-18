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

const MAX_CHAIN = 5;

/**
 * ctx: { sql, authz, authorization, threadId, turnId, message, today, attachments, openNeeds, seenLibraryIds }
 *   seenLibraryIds  library document ids a library tool showed on this turn
 *                   (a filing card may name only those, PR 1F)
 */
async function propose(ctx, toolName, input) {
  const tool = registry.BY_NAME.get(toolName);
  if (!tool) return { error: 'There is no such tool.' };
  if (!ctx.threadId || !ctx.turnId) return { error: 'Changes can only be prepared in your own conversation in the Mathis console.' };
  const inp = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const bad = registry.checkInput(toolName, inp, ctx.authz);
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
  // The answers of an open question count as typed words of this request.
  const open = ctx.openNeeds && ctx.openNeeds.card ? ctx.openNeeds : null;
  const chain = open
    ? [].concat(Array.isArray(open.card._chain) ? open.card._chain : [], [String(open.source_text || '')]).filter(Boolean).slice(-MAX_CHAIN)
    : [];
  const b = new preview.Build({
    sql, authz, authorization: ctx.authorization, threadId: ctx.threadId, turnId: ctx.turnId, actionId,
    message: ctx.message, chain, today: ctx.today, attachments: ctx.attachments || [],
    // A filing question's answer turn files what the question was asked about
    // (the files on that turn, and the files it offered as choices).
    seenLibraryIds: Array.isArray(ctx.seenLibraryIds) ? ctx.seenLibraryIds : [],
    carriedAttached: open && Array.isArray(open.card._attached) ? open.card._attached : [],
    carriedSeen: open && Array.isArray(open.card._seen) ? open.card._seen : [],
  });
  let out;
  try {
    out = await preview.BUILDERS[toolName](b, inp);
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
    card._tool = toolName;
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
  // Kept with the item so a stale confirm can build the card again.
  out.items.forEach(it => { it.request.input = inp; it.request.tool = toolName; it.request.chain = chain; it.request.today = ctx.today; });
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
  const isCreate = ['po.create', 'po.create.from_daily'].includes(out.kind) || (registry.ROW_KINDS.includes(out.kind) && registry.VERB[out.kind] === 'create');
  const gone = await store.supersede(sql, {
    companyCode: co, userId: authz.userId, threadId: row.thread_id, kind: out.kind,
    recordId: out.items[0] && out.items[0].recordId, isCreate, exceptId: row.id,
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

module.exports = { propose, afterNewCard };
