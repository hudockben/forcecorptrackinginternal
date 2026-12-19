'use strict';
/**
 * What happens after the card: confirm, cancel and undo (PLAN 1.6-1.8,
 * 1.13, 1.14), the stuck-row check and the sweep (1.7), and the reads the
 * console and the division change log make (1.16).
 *
 * A confirm:
 *   1. checks the typed record number for a delete, and the confirm limits;
 *   2. flips the row to executing in ONE statement scoped to the company,
 *      the user who asked and the action's own thread (store.claimConfirm) —
 *      a double click writes once, and both clicks get the same answer;
 *   3. checks the policy again with the roles re-read on this request;
 *   4. re-reads the record through the page's own GET and compares the
 *      fingerprint of what the card showed (stale: nothing written, a new card);
 *   5. runs the page's own handler in-process as the user (invoke.js), with
 *      the same fingerprint inside the write (req.mathis.expectOrder);
 *   6. stores before, after and the answer, and logs it.
 * "Already gone" is reported as such, never as done by Mathis.
 */

const poSync = require('../po-sync');
const auth = require('../auth');
const policy = require('./policy');
const registry = require('./registry');
const preview = require('./preview');
const store = require('./store');
const R = require('./resolve');
const { invoke } = require('./invoke');
const { afterNewCard } = require('./propose');
// The file cards' runner (PR 1F): po.attach, po.delivery.attach, docs.file
// and their take-back cards. Dispatched before anything PO-specific here.
const files = require('./files');
// The row kinds (PR 3): their own preflight, run, landed and undo (./kinds).
const rowKinds = require('./kinds');
const { typeable } = require('./kinds/common');

const NOT_FOUND = { status: 404, body: { error: 'No such change card.' } };
const POLL_MS = 500;
const POLL_FOR_MS = 20 * 1000;
const LOG_CAP = 60 * 1024;

const sleep = ms => new Promise(r => setTimeout(r, ms));

function capJson(v) {
  try {
    const s = JSON.stringify(v);
    if (s === undefined) return null;
    if (s.length <= LOG_CAP) return v;
    return { truncated: true, size: s.length, head: s.slice(0, LOG_CAP - 1024) };
  } catch { return { unreadable: true }; }
}

/**
 * The status a reader is shown. A card being cleaned up ('releasing', a few
 * milliseconds normally) reads as being saved: the console then polls until
 * it reads cancelled, and nothing on it can be pressed meanwhile.
 */
function shownStatus(s, kind) {
  // A file card's cancel takes stored copies back, which can take a while:
  // its console (m13) says so and polls it ('releasing'); every other card
  // reads as being saved.
  if (s === 'releasing' && registry.FILE_KINDS.has(kind)) return 'releasing';
  return s === 'releasing' ? 'executing' : s;
}

/**
 * Can the console that sent this request draw a file card (m13 sends caps:
 * ['files'])? A tab opened before would confirm a card whose files it cannot
 * show, and never show what a part-filed card filed: refused, here, for every
 * open tab (no reload is relied on).
 */
const OLD_CONSOLE = 'This card files documents. This Mathis tab is out of date: reload the page, then confirm it again.';
function oldConsoleFor(row, items, caps) {
  return registry.isFileCard(row.kind, items) && !(Array.isArray(caps) && caps.includes('files'));
}

function clientCard(row, authz) {
  if (!row) return null;
  let card = Object.assign({}, row.card, { status: shownStatus(row.status, row.kind) });
  // A file card is redacted for every reader but its asker (PR 1F, 3.7).
  if (registry.FILE_KINDS.has(row.kind)) card = files.viewFor(card, row, authz);
  return preview.filterCard(card, authz);
}
files.__clientCard.clientCard = clientCard;

// What is typed on a red card, read as the card asks it: a keyboard's
// hyphen and straight quotes for the name's dashes and curly quotes
// (kinds/common.js typeable), any case and spacing.
function normTyped(s) {
  return typeable(String(s == null ? '' : s)).trim().replace(/\s+/g, ' ').toUpperCase();
}

/** The undo a done card offers, for this reader now. */
const INVERSE = {
  'po.create': 'po.delete', 'po.create.from_daily': 'po.delete', 'po.restore': 'po.delete',
  'po.delete': 'po.restore', 'po.delivery.delete': 'po.delivery.restore', 'po.delivery.restore': 'po.delivery.delete',
  'po.edit': 'po.edit', 'po.delivery': 'po.edit', 'po.move': null,
};

function undoOffer(authz, row, item, resultOk, noop) {
  if (rowKinds.isRowKind(row.kind)) return rowUndoOffer(authz, row, item, resultOk, noop);
  const inv = INVERSE[row.kind];
  if (!resultOk || noop) return { offered: false, note: '' };
  if (!inv) return { offered: false, note: 'No Undo for a move. Moving it back is a new move.' };
  const ok = policy.allowed(authz, inv, row.division);
  const record = row.card && row.card.record ? row.card.record : 'it';
  if (!ok.ok) {
    return {
      offered: false,
      note: inv === 'po.delete'
        ? `Undo is not available at your level. Ask a level 3 user to delete ${record}.`
        : inv === 'po.restore' ? `Undo is not available at your level. Ask a level 3 user to restore ${record}.`
          : 'Undo is not available at your level.',
    };
  }
  const until = new Date(Date.now() + store.UNDO_MS).toISOString();
  const what = inv === 'po.delete' ? 'a delete card' : /restore/.test(inv) ? 'a restore card' : 'a change card';
  return { offered: true, until, note: `Offered for 24 hours, while no one changes ${record}. Undo opens ${what} to confirm.` };
}

function resultLines(card) {
  const out = [];
  for (const s of (card.sections || [])) {
    if (['also', 'deleted', 'returns'].includes(s.key)) out.push(...(s.items || []));
  }
  return out;
}

function linkFor(division, orderId) {
  return { href: `purchase-orders.html?division=${encodeURIComponent(division)}&po=${encodeURIComponent(orderId)}`, label: 'Open in Purchase Orders' };
}

function doneMessage(row, item, after) {
  const label = policy.divisionLabel(row.division);
  const num = (after && after.po_number) || (row.card && row.card.record) || 'the order';
  switch (row.kind) {
    case 'po.create':
    case 'po.create.from_daily': return `Created ${num} in ${label}.`;
    case 'po.edit':
    case 'po.delivery': return `Changed ${num} in ${label}.`;
    case 'po.move': return `Moved to ${policy.divisionLabel(item.request.target)} as ${num}.`;
    case 'po.delete': return `Deleted ${num} from ${label}.`;
    case 'po.delivery.delete': return `Deleted the delivery from ${num}.`;
    case 'po.restore': return `Restored ${num} in ${label}.`;
    case 'po.delivery.restore': return `Restored the delivery on ${num}.`;
    default: return 'Done.';
  }
}

/** The order the card is about, as the page reads it now (null when absent). */
async function currentOrder(authorization, item) {
  const division = item.division;
  const l = await R.loadList(authorization, division);
  if (l.error) return { error: l.error, status: l.status };
  return { order: l.list.find(o => o && String(o.id) === String(item.record_id)) || null, list: l.list };
}

function uniqDivs(list) {
  return [...new Set(list.filter(d => typeof d === 'string' && d))];
}

/**
 * The Undo a done row-kind card offers this reader now (owner: 24 hours,
 * only while the record is as the change left it, at the inverse's own tier).
 */
function rowUndoOffer(authz, row, item, resultOk, noop) {
  const K = rowKinds.spec(row.kind);
  if (!resultOk || noop || !K || !item) return { offered: false, note: '' };
  const inv = K.inverse(item);
  if (!inv) return { offered: false, note: (typeof K.noUndoNote === 'function' && K.noUndoNote(item)) || 'No Undo for this change.' };
  const IK = rowKinds.spec(inv);
  if (!IK || !IK.policy(authz, row.division).ok) return { offered: false, note: K.noUndoAtLevel(item) };
  const until = new Date(Date.now() + store.UNDO_MS).toISOString();
  const record = row.card && row.card.record ? row.card.record : 'it';
  const what = IK.danger ? (IK.verb === 'archive' ? 'an archive card' : IK.verb === 'delete' && /clear/.test(inv) ? 'a card that clears it' : 'a delete card')
    : /restore/.test(inv) ? 'a card that brings it back' : 'a change card';
  return { offered: true, until, note: `Offered for 24 hours, while no one changes ${record}. Undo opens ${what} to confirm.` };
}

async function finish(sql, row, authz, { status, ok, message, item, after, afterPrint, noop, answer, lines, event, detail, link }) {
  const card = Object.assign({}, row.card, { status });
  const K = rowKinds.spec(row.kind);
  // A row kind's Undo reads what the change left (its after), not the card's guess.
  const undoItem = K && item ? Object.assign({}, item, after !== undefined ? { after } : {}) : item;
  const undo = status === 'done' ? undoOffer(authz, row, undoItem, ok, noop) : { offered: false, note: '' };
  // What a done change touched, for the console's 'fct-records' message
  // ({ kind, division, ids }), which open Purchase Orders tabs listen for —
  // and, for a row kind, the job pages (procurement, supplier-contact).
  let touched = null;
  if (status === 'done' && !noop && item && K) touched = K.touched(row, undoItem, after);
  else if (status === 'done' && !noop && item && item.record_id) {
    touched = { kind: 'po', divisions: uniqDivs([row.division, item.request && item.request.target]), ids: [String(item.record_id)] };
  }
  card.result = { ok: Boolean(ok), message, lines: lines || (status === 'done' && !noop ? resultLines(row.card) : []),
    ...(noop ? { noop: true } : {}), ...(link ? { link } : {}), ...(touched ? { touched } : {}), undo };
  if (status === 'done') {
    card.confirmedBy = authz.username;
    card.confirmedAt = new Date().toISOString();
  }
  const result = { ok: Boolean(ok), message, noop: Boolean(noop), answer: answer ? capJson(answer) : null };
  const saved = await store.setState(sql, row.id, { status, card, result, finished: true, fromStatus: 'executing' });
  // A file item's per-file state is store.patchItem's alone: finish() would
  // replace result.file with { ok, noop } (PR 1F, 3.5).
  if (item && !registry.FILE_KINDS.has(item.kind)) {
    await store.setItem(sql, row.id, item.seq, { status, after: after === undefined ? null : after, afterPrint, result: { ok, noop: Boolean(noop) } });
  }
  await store.log(sql, {
    companyCode: row.company_code, actionId: row.id, seq: item ? item.seq : null, event: event || status,
    userId: authz.userId, username: authz.username, division: row.division, detail: capJson(detail || { message }),
  });
  return saved || Object.assign({}, row, { status, card, result });
}

/** Build the card again from the same request, after a stale confirm. */
async function rebuild(sql, authz, authorization, row, item) {
  const req = item.request || {};
  if (!req.tool || !preview.BUILDERS[req.tool]) return null;
  const actionId = store.newActionId();
  const b = new preview.Build({
    sql, authz, authorization, threadId: Number(row.thread_id), turnId: null, actionId,
    message: row.source_text, chain: req.chain || [], today: req.today || new Date().toISOString().slice(0, 10), attachments: [],
  });
  let out;
  try { out = await preview.BUILDERS[req.tool](b, req.input || {}); } catch { return null; }
  if (!out || !out.card) return null;
  out.items.forEach(it => { it.request.input = req.input; it.request.tool = req.tool; it.request.chain = req.chain; it.request.today = req.today; });
  // The card it replaces: a conversation opened again draws this one right
  // under that one, where it was drawn live (as an undo card under the card
  // it undoes), not after whatever answer came next.
  out.card.follows = row.id;
  const saved = await store.saveForTurn(sql, {
    id: actionId, companyCode: authz.companyCode, userId: authz.userId, username: authz.username, threadId: row.thread_id,
    turnId: null, sourceText: row.source_text, kind: out.kind, verb: out.verb, division: out.division, status: 'proposed',
    card: out.card, undoOf: row.undo_of || null,
  }, out.items);
  if (!saved.row) return null;
  await afterNewCard(sql, authz, saved.row, out);
  return saved.row;
}

async function staleAnswer(sql, authz, authorization, row, item, why, detail) {
  const rec = (row.card && row.card.record) || 'The order';
  const msg = why || `${rec} changed since this card was made. Nothing was changed.`;
  const staleRow = await finish(sql, row, authz, { status: 'stale', ok: false, message: msg, item, event: 'stale', detail: detail || { message: msg } });
  const next = await rebuild(sql, authz, authorization, row, item);
  return {
    status: 409,
    body: {
      ok: false, error: 'Changed', card: clientCard(staleRow, authz),
      ...(next ? { next: clientCard(next, authz) } : {}),
    },
  };
}

/**
 * POST op confirm.
 */
async function confirm({ sql, authz, authorization }, { id, thread, confirmText, acks, caps }) {
  const co = authz.companyCode;
  const threadId = store.threadNum(thread);
  const row = await store.getAction(sql, { id, companyCode: co, userId: authz.userId });
  if (!row || !threadId || Number(row.thread_id) !== threadId) return NOT_FOUND;
  const items = await store.getItems(sql, row.id);
  const item = items[0] || null;
  // A red kind's card, or a red card of an edit kind (a file detached from a
  // Procurement row or a delivery, G2: the page asks first): its name typed.
  const typedCard = registry.DANGER.has(row.kind) || Boolean(row.card && row.card.danger === true && row.card.confirm && row.card.confirm.typed);
  if (row.status === 'proposed' && item && typedCard) {
    const want = (item.request && item.request.confirmText) || (row.card && row.card.record) || '';
    if (normTyped(confirmText) !== normTyped(want)) {
      // A reader whose level sees nothing of the card now is not told its name.
      const said = preview.cardHidden(row.card, authz) ? 'the name the card asked for' : `\u201c${want}\u201d`;
      return { status: 400, body: { ok: false, error: `Type ${said} to ${['docs.trash', 'docs.delete'].includes(row.kind) ? 'move it to the trash' : row.kind === 'docs.edit' ? 'detach it' : 'delete'}.`, card: clientCard(row, authz) } };
    }
  }
  // A file card whose library file reaches more people in the vault than in
  // the library (rule D) needs its tick box: refused before the claim, with
  // nothing written, so the card stays open to tick and confirm.
  const fileCard = registry.isFileCard(row.kind, items);
  if (fileCard && ['proposed', 'interrupted'].includes(row.status)) {
    if (oldConsoleFor(row, items, caps)) return { status: 409, body: { ok: false, error: OLD_CONSOLE, card: clientCard(row, authz) } };
    const ack = files.ackProblem(items, acks);
    if (ack) return { status: 400, body: { ok: false, error: ack, card: clientCard(row, authz) } };
    // The per-user file budget (D12), for the files this confirm would file.
    const over = await files.budgetProblem(sql, authz, row, items);
    if (over) return { status: 429, body: { ok: false, error: over, card: clientCard(row, authz) } };
  }
  if (['proposed', 'interrupted'].includes(row.status)) {
    const lim = store.confirmLimit(await store.usage(sql, { companyCode: co, userId: authz.userId }));
    if (lim) return { status: 429, body: { ok: false, error: lim, card: clientCard(row, authz) } };
  }
  const claimed = await store.claimConfirm(sql, { id: row.id, companyCode: co, userId: authz.userId, threadId });
  if (!claimed) return answerFromState(sql, authz, row);
  await store.log(sql, { companyCode: co, actionId: row.id, event: 'confirmed', userId: authz.userId, username: authz.username,
    division: row.division, detail: { attempt: claimed.attempts } });
  if (!item) {
    const r = await finish(sql, claimed, authz, { status: 'refused', ok: false, message: 'This card has nothing to change.', event: 'refused' });
    return { status: 409, body: { ok: false, card: clientCard(r, authz) } };
  }
  // Dispatch first: a file card never reaches the PO path (landed(),
  // currentOrder()), and its runner gets every item, not the first.
  if (fileCard) return files.run(sql, authz, authorization, claimed, items, { acks });
  return execute(sql, authz, authorization, claimed, item);
}

async function answerFromState(sql, authz, row) {
  let cur = await store.getAction(sql, { id: row.id, companyCode: row.company_code, userId: authz.userId });
  if (cur && cur.status === 'proposed' && Date.parse(cur.expires_at) <= Date.now()) {
    await store.expireOld(sql, { companyCode: cur.company_code, userId: authz.userId, threadId: cur.thread_id });
    cur = await store.getAction(sql, { id: row.id, companyCode: row.company_code, userId: authz.userId });
  }
  // Being saved, or being cleaned up after Cancel or the sweep claimed it:
  // wait for the outcome rather than answer a state that is about to change.
  const busy = c => c && (c.status === 'executing' || c.status === 'releasing');
  if (busy(cur)) {
    const until = Date.now() + POLL_FOR_MS;
    while (busy(cur) && Date.now() < until) {
      await sleep(POLL_MS);
      cur = await store.getAction(sql, { id: row.id, companyCode: row.company_code, userId: authz.userId });
    }
    if (busy(cur)) return { status: 202, body: { ok: false, executing: true, card: clientCard(cur, authz) } };
  }
  const card = clientCard(cur, authz);
  return { status: 200, body: { ok: Boolean(cur && cur.status === 'done' && cur.result && cur.result.ok), card } };
}

async function execute(sql, authz, authorization, row, item) {
  // A file card is the file runner's, before the policy line, landed() and
  // currentOrder() (PR 1F, 3.5).
  if (registry.isFileCard(row.kind, [item])) return files.run(sql, authz, authorization, row, await store.getItems(sql, row.id), {});
  // A row kind is its own module's (PR 3): never the PO path below.
  if (rowKinds.isRowKind(row.kind)) return executeRow(sql, authz, authorization, row, item);
  const req = item.request || {};
  // The policy again, on the roles re-read for this request.
  const pol = policy.allowed(authz, row.kind, row.division, { target: req.target });
  if (!pol.ok) {
    const r = await finish(sql, row, authz, { status: 'refused', ok: false, message: pol.reason, item, event: 'refused', detail: { reason: pol.reason, stage: 'policy' } });
    return { status: 403, body: { ok: false, error: pol.reason, card: clientCard(r, authz) } };
  }
  // Confirm again after an interrupted attempt: the change may have landed
  // after all (the function died after the write). Then it is done.
  if (Number(row.attempts) > 1) {
    const l = await landed(sql, row, item).catch(() => ({ landed: false }));
    if (l.landed) {
      const settled = await settleRow(sql, row, authz);
      return { status: 200, body: { ok: true, card: clientCard(settled, authz) } };
    }
  }
  // The stale check, in the action layer.
  const cur = await currentOrder(authorization, item);
  if (cur.error) {
    if (cur.status === 401 || cur.status === 403) {
      const r = await finish(sql, row, authz, { status: 'refused', ok: false, message: cur.error, item, event: 'refused', detail: { reason: cur.error, stage: 'read' } });
      return { status: 403, body: { ok: false, error: cur.error, card: clientCard(r, authz) } };
    }
    const r = await finish(sql, row, authz, { status: 'interrupted', ok: false, message: 'The order list could not be read, so nothing was changed. Confirm again, or cancel.', item, event: 'interrupted' });
    return { status: 503, body: { ok: false, card: clientCard(r, authz) } };
  }
  const printNow = poSync.orderFingerprint(cur.order, req.projection || null);
  if (item.base_print && printNow !== item.base_print) {
    if (['po.delete'].includes(row.kind) && !cur.order) {
      return alreadyGone(sql, authz, row, item);
    }
    return staleAnswer(sql, authz, authorization, row, item, null, { stage: 'preflight' });
  }

  const call = req.call || {};
  const knobs = Object.assign({}, req.knobs || {});
  if (knobs.rowSeed) knobs.rowSeed = row.id;
  let answer;
  try {
    answer = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization, mathis: knobs });
  } catch (err) {
    console.error('[mathis-actions] handler threw:', err.message);
    answer = { status: 500, body: { error: 'The change did not finish.' } };
  }
  const detail = {
    before: capJson(item.before), source_text: row.source_text, confirmer: authz.username,
    handler: call.handler, method: call.method, query: call.query, body: capJson(call.body),
    answer: { status: answer.status, body: capJson(answer.body) },
  };
  const body = answer.body || {};

  if (answer.status === 409 && body.error === 'Changed' && body.reason === 'elsewhere') {
    // A restore of an order that lives on in another division (the cleared
    // leftover of a half-landed move): refused, and where only if this
    // reader may see that division's list.
    const where = body.division && policy.readableDivisions(authz).includes(body.division)
      ? policy.divisionLabel(body.division) : 'another division';
    const msg = `${(row.card && row.card.record) || 'The order'} lives on in ${where}, so it was not restored in ${policy.divisionLabel(row.division)}. Nothing was changed.`;
    const r = await finish(sql, row, authz, { status: 'refused', ok: false, message: msg, item, event: 'refused',
      detail: Object.assign(detail, { stage: 'write', reason: 'elsewhere' }) });
    return { status: 409, body: { ok: false, error: msg, card: clientCard(r, authz) } };
  }
  if (answer.status === 409 && body.error === 'Changed') {
    const why = body.reason === 'number-taken'
      ? `${(row.card && row.card.record) || 'That number'} was taken by another order since this card was made. Nothing was changed.`
      : null;
    return staleAnswer(sql, authz, authorization, row, item, why, Object.assign(detail, { stage: 'write' }));
  }
  if (answer.status === 403 || answer.status === 400 || answer.status === 401) {
    const msg = String(body.error || 'The change was refused.');
    const r = await finish(sql, row, authz, { status: 'refused', ok: false, message: msg, item, event: 'refused', detail });
    return { status: answer.status === 400 ? 400 : 403, body: { ok: false, error: msg, card: clientCard(r, authz) } };
  }
  if (answer.status === 409 || answer.status >= 500) {
    const msg = answer.status === 409
      ? 'Someone else was saving this division\'s purchase orders at the same moment, so nothing was changed. Confirm again.'
      : 'The change did not finish. Confirm again, or cancel.';
    const r = await finish(sql, row, authz, { status: 'interrupted', ok: false, message: msg, item, event: 'interrupted', detail });
    return { status: answer.status === 409 ? 409 : 503, body: { ok: false, card: clientCard(r, authz) } };
  }

  if (call.method === 'DELETE') {
    if (body.found === false) return alreadyGone(sql, authz, row, item, detail);
    const r = await finish(sql, row, authz, {
      status: 'done', ok: true, message: doneMessage(row, item, item.before), item, after: null, event: 'executed',
      detail: Object.assign(detail, { after: null }),
    });
    return { status: 200, body: { ok: true, card: clientCard(r, authz) } };
  }
  if (body.deleted || body.moved) {
    const msg = body.moved
      ? `${(row.card && row.card.record) || 'The order'} was moved to ${policy.divisionLabel(body.division)} since this card was made. Nothing was changed.`
      : `${(row.card && row.card.record) || 'The order'} was deleted${body.deletedBy ? ` by ${body.deletedBy}` : ''} since this card was made. Nothing was changed.`;
    const r = await finish(sql, row, authz, { status: 'stale', ok: false, message: msg, item, event: 'stale', detail });
    return { status: 409, body: { ok: false, error: 'Changed', card: clientCard(r, authz) } };
  }
  let after = body.purchaseOrder || item.after;
  // A delivery deleted from an order comes back from the save as a Daily
  // Tracking line read from its own row a moment before the row went (the
  // page's delete does the same, and its next load's reconcile drops it). The
  // card says the delivery is gone, so the division's reconcile runs now and
  // the order is taken from its answer. Failing that, the save's copy stands.
  if (call.method === 'POST' && Array.isArray(call.body && call.body.deletedLineIds) && call.body.deletedLineIds.length
      && after && Array.isArray(after.lines) && after.lines.some(l => poSync.isDailyLine(l))) {
    try {
      const rec = await invoke('purchase-orders', { method: 'POST', query: { division: row.division, reconcile: '1' }, body: {}, authorization });
      const fresh = rec.status === 200 && rec.body && Array.isArray(rec.body.purchaseOrders)
        ? rec.body.purchaseOrders.find(o => o && String(o.id) === String(after.id)) : null;
      if (fresh) after = fresh;
    } catch (err) {
      console.error('[mathis-actions] reconcile after a delivery delete failed:', err.message);
    }
  }
  const afterPrint = req.undoProjection ? poSync.orderFingerprint(after, req.undoProjection) : null;
  const division = row.kind === 'po.move' ? req.target : row.division;
  const r = await finish(sql, row, authz, {
    status: 'done', ok: true, message: doneMessage(row, item, after), item, after, afterPrint, event: 'executed',
    detail: Object.assign(detail, { after: capJson(after) }), link: linkFor(division, item.record_id),
  });
  return { status: 200, body: { ok: true, card: clientCard(r, authz) } };
}

/**
 * A row kind's confirm (PR 3): the kind's policy again on the roles re-read
 * now; an interrupted attempt that landed after all is done; the record
 * re-read through the page's own GET and its fingerprint compared (stale:
 * nothing written, a new card from the state now); then the page's own
 * handler as the user, with the handler's own compare where it has one; the
 * answer stored with before, after and the after-print Undo reads.
 */
async function executeRow(sql, authz, authorization, row, item) {
  const K = rowKinds.spec(row.kind);
  const ctx = { sql, authz, authorization };
  const pol = K.policy(authz, row.division);
  if (!pol.ok) {
    const r = await finish(sql, row, authz, { status: 'refused', ok: false, message: pol.reason, item, event: 'refused', detail: { reason: pol.reason, stage: 'policy' } });
    return { status: 403, body: { ok: false, error: pol.reason, card: clientCard(r, authz) } };
  }
  if (Number(row.attempts) > 1) {
    const l = await K.landed(sql, row, item).catch(() => ({ landed: false }));
    if (l.landed) {
      const settled = await settleRow(sql, row, authz);
      return { status: 200, body: { ok: true, card: clientCard(settled, authz) } };
    }
  }
  let pre;
  try { pre = await K.preflight(ctx, row, item); } catch (err) {
    console.error('[mathis-actions] row preflight failed:', err.message);
    pre = { error: 'The record could not be read.', status: 500 };
  }
  if (pre.error) {
    if (pre.status === 401 || pre.status === 403) {
      const r = await finish(sql, row, authz, { status: 'refused', ok: false, message: pre.error, item, event: 'refused', detail: { reason: pre.error, stage: 'read' } });
      return { status: 403, body: { ok: false, error: pre.error, card: clientCard(r, authz) } };
    }
    const r = await finish(sql, row, authz, { status: 'interrupted', ok: false, message: `${pre.error} Nothing was changed. Confirm again, or cancel.`, item, event: 'interrupted' });
    return { status: 503, body: { ok: false, card: clientCard(r, authz) } };
  }
  if (pre.gone) return rowAlreadyGone(sql, authz, row, item, K, { stage: 'preflight' });
  if (pre.stale) return staleAnswer(sql, authz, authorization, row, item, pre.why || null, { stage: 'preflight' });

  let out;
  try { out = await K.run(ctx, row, item, pre.current); } catch (err) {
    console.error('[mathis-actions] row handler threw:', err.message);
    out = { outcome: 'error', answer: { status: 500, body: { error: 'The change did not finish.' } } };
  }
  const a = out.answer || {};
  const call = (item.request && item.request.call) || {};
  const detail = {
    before: capJson(item.before), source_text: row.source_text, confirmer: authz.username,
    handler: call.handler || null, method: call.method || null, query: call.query || null, body: capJson(call.body),
    answer: a.status ? { status: a.status, body: capJson(a.body) } : null,
  };
  if (out.outcome === 'landed' || out.outcome === 'noop') {
    const r = await finish(sql, row, authz, {
      status: 'done', ok: true, noop: out.outcome === 'noop', message: out.message || 'Done.', item, after: out.after === undefined ? null : out.after,
      afterPrint: out.afterPrint || null, event: 'executed', lines: out.lines || [], link: out.link || null,
      detail: Object.assign(detail, { after: capJson(out.after === undefined ? null : out.after) }),
    });
    return { status: 200, body: { ok: true, card: clientCard(r, authz) } };
  }
  if (out.outcome === 'gone') return rowAlreadyGone(sql, authz, row, item, K, Object.assign(detail, { stage: 'write' }));
  if (out.outcome === 'stale') return staleAnswer(sql, authz, authorization, row, item, out.why || null, Object.assign(detail, { stage: 'write' }));
  if (out.outcome === 'refused') {
    const msg = String(out.message || 'The change was refused.');
    const r = await finish(sql, row, authz, { status: 'refused', ok: false, message: msg, item, event: 'refused', detail });
    return { status: a.status === 400 ? 400 : a.status === 409 ? 409 : 403, body: { ok: false, error: msg, card: clientCard(r, authz) } };
  }
  const msg = out.message || 'The change did not finish. Confirm again, or cancel.';
  const r = await finish(sql, row, authz, { status: 'interrupted', ok: false, message: msg, item, event: 'interrupted', detail });
  return { status: 503, body: { ok: false, card: clientCard(r, authz) } };
}

async function rowAlreadyGone(sql, authz, row, item, K, detail) {
  const rec = (row.card && row.card.record) || 'It';
  const msg = K.goneMessage ? K.goneMessage(row, item) : `${rec} was already gone. Nothing more was changed.`;
  const r = await finish(sql, row, authz, { status: 'done', ok: true, noop: true, message: msg, item, after: null, event: 'executed',
    detail: Object.assign(detail || {}, { noop: true }), lines: [] });
  return { status: 200, body: { ok: true, noop: true, card: clientCard(r, authz) } };
}

async function alreadyGone(sql, authz, row, item, detail) {
  const t = await poSync.readTombstones(sql, row.company_code, [{ kind: poSync.TOMB_PO, scope: row.division, record_id: item.record_id }]);
  const tomb = [...t.values()][0];
  const rec = (row.card && row.card.record) || 'The order';
  let msg;
  if (tomb && tomb.reason === 'moved') msg = `${rec} was already moved to ${policy.divisionLabel(tomb.moved_to)}; nothing was deleted.`;
  else if (tomb) {
    const when = tomb.deleted_at ? new Date(tomb.deleted_at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';
    msg = `${rec} was already deleted${tomb.deleted_by ? ` (by ${tomb.deleted_by}${when ? `, ${when}` : ''})` : when ? ` (${when})` : ''}. Nothing more was deleted.`;
  } else msg = `${rec} was not in ${policy.divisionLabel(row.division)}'s list. Nothing was deleted.`;
  const r = await finish(sql, row, authz, { status: 'done', ok: true, noop: true, message: msg, item, after: null, event: 'executed',
    detail: Object.assign(detail || {}, { noop: true }), lines: [] });
  return { status: 200, body: { ok: true, noop: true, card: clientCard(r, authz) } };
}

/**
 * The cost rows an interrupted attempt of this card may have raised, and the
 * division they are in: every delivery of the order the card sends (and the
 * create's own list, rowLines), under the ids derivedRowId gives for this
 * action — an edit that moved a delivery's job raises them as a create does.
 * A move raises them in the division it moves to. Rows the stored list names
 * are never taken (releaseActionRows checks that in its DELETE), so a delivery
 * whose row was not raised by this card costs nothing to name.
 */
function releasePlan(row, item) {
  const req = (item && item.request) || {};
  if (!req.knobs || !req.knobs.rowSeed || !store.RELEASE_KINDS.includes(row.kind)) return null;
  const call = req.call || {};
  const division = (call.query && call.query.division) || item.division;
  const po = call.body && call.body.purchaseOrder;
  const lines = new Set((Array.isArray(req.rowLines) ? req.rowLines : []).map(String));
  if (po && Array.isArray(po.lines)) {
    for (const l of po.lines) if (l && l.id != null && !poSync.isDailyLine(l) && poSync.lineHasCost(l)) lines.add(String(l.id));
  }
  const orderId = String(item.record_id);
  if (!auth.PO_JOB_DIVISIONS.includes(division)) return { division, orderId, rowIds: [], restore: null };
  // The rows the stored order already owned, which the attempt may have
  // updated in place (re-coded, re-figured): written back as the stored order
  // has them (poSync.restoreActionRows). Not for a move: it raises every row
  // anew in the division it moves to, and touches none in place.
  const restore = po && typeof po === 'object' && !(call.query && call.query.from) ? {
    sent: po,
    figureLineIds: [...poSync.rowEditedLineIds(poSync.editedLineFieldMap((call.body && call.body.editedLineFields) || {}) || new Map())],
  } : null;
  return { division, orderId, rowIds: [...lines].map(lid => poSync.derivedRowId(row.id, item.record_id, lid)), restore };
}

/**
 * What a clean-up did, for its card: the cost rows the interrupted attempt
 * raised that came off, and those of the order's it had changed in place that
 * were set back as the order has them. Empty when it did neither.
 */
function releasedText(released, restored) {
  const bits = [];
  if (released) bits.push(`${released} cost ${released === 1 ? 'row' : 'rows'} the interrupted attempt had raised came off`);
  if (restored) bits.push(`${restored} cost ${restored === 1 ? 'row' : 'rows'} it had changed ${restored === 1 ? 'was' : 'were'} set back as the order has ${restored === 1 ? 'it' : 'them'}`);
  return bits.length ? `: ${bits.join('; ')}` : '';
}

/** Put a card the clean-up claimed back to interrupted (it could not finish). */
async function unclaimRelease(sql, row) {
  await store.setState(sql, row.id, { status: 'interrupted', fromStatus: 'releasing' });
}

/**
 * POST op cancel. A proposed card or an open question is cancelled. An
 * interrupted card is first claimed for its clean-up (store.claimRelease), so
 * a "Confirm again" from another tab cannot run under it; then, unless the
 * change did land after all (then it is done), the cost rows its attempt
 * raised under the action's own ids are taken off (req.mathis.release).
 */
async function cancel({ sql, authz, authorization }, { id, thread, caps }) {
  const co = authz.companyCode;
  const threadId = store.threadNum(thread);
  const row = await store.getAction(sql, { id, companyCode: co, userId: authz.userId });
  if (!row || !threadId || Number(row.thread_id) !== threadId) return NOT_FOUND;
  if ((row.status === 'interrupted' || row.status === 'releasing') && registry.FILE_KINDS.has(row.kind)) {
    if (oldConsoleFor(row, null, caps)) return { status: 409, body: { ok: false, error: OLD_CONSOLE, card: clientCard(row, authz) } };
    if (registry.TAKEBACK_KINDS.includes(row.kind)) {
      const r = await store.setState(sql, row.id, { status: 'cancelled', finished: true, fromStatus: 'interrupted' });
      if (!r) return { status: 409, body: { ok: false, error: 'This card can no longer be cancelled.', card: clientCard(row, authz) } };
      await store.log(sql, { companyCode: co, actionId: row.id, event: 'cancelled', userId: authz.userId, username: authz.username, division: row.division });
      return { status: 200, body: { ok: true, card: clientCard(r, authz) } };
    }
    return files.cancelFiles({ sql, authz, authorization }, row, threadId);
  }
  if (row.status === 'interrupted' || row.status === 'releasing') {
    const claimed = await store.claimRelease(sql, { id: row.id, companyCode: co, userId: authz.userId, threadId });
    if (!claimed) {
      // A confirm (or the sweep) got there first: answer from what it left.
      const now = await answerFromState(sql, authz, row);
      const st = now.body && now.body.card && now.body.card.status;
      if (st === 'cancelled') return { status: 200, body: { ok: true, card: now.body.card } };
      return { status: 409, body: { ok: false, error: st === 'done' ? 'That change had landed: it is done.' : 'This card can no longer be cancelled.', card: now.body.card } };
    }
    let released = 0, restored = 0;
    try {
      const items = await store.getItems(sql, claimed.id);
      const item = items[0];
      const K = rowKinds.spec(claimed.kind);
      if (item && K) {
        const l = await K.landed(sql, claimed, item);
        if (l.landed) {
          const settled = await settleRow(sql, claimed, authz);
          return { status: 409, body: { ok: false, error: 'That change had landed: it is done.', card: clientCard(settled, authz) } };
        }
        // Nothing is held back for a row kind; what an ordered card did make stays, and the card says so.
        const said = K.cancelMessage ? await K.cancelMessage(sql, claimed, item) : null;
        if (said) {
          const card = Object.assign({}, claimed.card, { status: 'cancelled' });
          card.result = { ok: false, message: said, lines: [], undo: { offered: false, note: '' } };
          const r = await store.setState(sql, row.id, { status: 'cancelled', card, finished: true, fromStatus: 'releasing' });
          await store.log(sql, { companyCode: co, actionId: row.id, event: 'cancelled', userId: authz.userId, username: authz.username, division: row.division });
          return { status: 200, body: { ok: true, card: clientCard(r || Object.assign({}, claimed, { status: 'cancelled', card }), authz) } };
        }
      } else if (item) {
        const l = await landed(sql, claimed, item);
        if (l.landed) {
          const settled = await settleRow(sql, claimed, authz);
          return { status: 409, body: { ok: false, error: 'That change had landed: it is done.', card: clientCard(settled, authz) } };
        }
        const plan = releasePlan(claimed, item);
        if (plan && (plan.rowIds.length || plan.restore)) {
          const rel = await invoke('purchase-orders', { method: 'POST', query: { division: plan.division }, body: {}, authorization,
            mathis: { release: { orderId: plan.orderId, rowIds: plan.rowIds, restore: plan.restore } } });
          if (rel.status !== 200) {
            await unclaimRelease(sql, claimed);
            return { status: 503, body: { ok: false, error: 'The cancel did not finish. Try again.', card: clientCard(row, authz) } };
          }
          released = Number(rel.body && rel.body.released) || 0;
          restored = Number(rel.body && rel.body.restored) || 0;
          await store.log(sql, { companyCode: co, actionId: row.id, event: 'released', userId: authz.userId, username: authz.username,
            division: plan.division, detail: { released: rel.body && rel.body.released, rowIds: rel.body && rel.body.rowIds,
              restored: rel.body && rel.body.restored, restoredIds: rel.body && rel.body.restoredIds } });
        }
      }
    } catch (err) {
      console.error('[mathis-actions] cancel clean-up failed:', err.message);
      await unclaimRelease(sql, claimed).catch(() => {});
      return { status: 503, body: { ok: false, error: 'The cancel did not finish. Try again.', card: clientCard(row, authz) } };
    }
    const card = Object.assign({}, claimed.card, { status: 'cancelled' });
    card.result = { ok: false, message: `Cancelled${releasedText(released, restored)}. Nothing was saved.`,
      lines: [], undo: { offered: false, note: '' } };
    const r = await store.setState(sql, row.id, { status: 'cancelled', card, finished: true, fromStatus: 'releasing' });
    await store.log(sql, { companyCode: co, actionId: row.id, event: 'cancelled', userId: authz.userId, username: authz.username, division: row.division });
    return { status: 200, body: { ok: true, card: clientCard(r || Object.assign({}, claimed, { status: 'cancelled', card }), authz) } };
  }
  const r = await store.claimCancel(sql, { id: row.id, companyCode: co, userId: authz.userId, threadId });
  if (!r) return { status: 409, body: { ok: false, error: 'This card can no longer be cancelled.', card: clientCard(row, authz) } };
  const card = Object.assign({}, r.card, { status: 'cancelled' });
  const saved = await store.setState(sql, r.id, { status: 'cancelled', card });
  await store.log(sql, { companyCode: co, actionId: r.id, event: 'cancelled', userId: authz.userId, username: authz.username, division: r.division });
  return { status: 200, body: { ok: true, card: clientCard(saved || r, authz) } };
}

/**
 * POST op undo: a new card that reverses a done change (PLAN 1.14). Offered
 * for 24 hours, only while the record still matches what the change left
 * (after_print), only where the reader's level allows the inverse, never for
 * a move. The undo is a change of its own, with its own confirm.
 */
async function undo({ sql, authz, authorization }, { id, thread, today, seq, mode, caps }) {
  const co = authz.companyCode;
  const threadId = store.threadNum(thread);
  const row = await store.getAction(sql, { id, companyCode: co, userId: authz.userId });
  if (!row || !threadId || Number(row.thread_id) !== threadId) return NOT_FOUND;
  // A file card's take-back: Undo to the trash, or "Take off the order".
  if (registry.FILE_KINDS.has(row.kind)) {
    if (oldConsoleFor(row, null, caps)) return { status: 409, body: { ok: false, error: OLD_CONSOLE, card: clientCard(row, authz) } };
    return files.takeBack({ sql, authz, authorization }, row, { threadId, seq, mode });
  }
  const refuse = (status, error) => ({ status, body: { ok: false, error, card: clientCard(row, authz) } });
  if (row.status !== 'done' || !row.result || !row.result.ok || row.result.noop) return refuse(409, 'There is nothing to undo on this card.');
  if (rowKinds.isRowKind(row.kind)) return undoRow({ sql, authz, authorization }, row, { threadId, today, refuse });
  const inv = INVERSE[row.kind];
  if (!inv) return refuse(409, 'No Undo for a move. Moving it back is a new move.');
  if (!row.finished_at || Date.now() - Date.parse(row.finished_at) > store.UNDO_MS) return refuse(409, 'Undo was offered for 24 hours, and that time is up.');
  const ok = policy.allowed(authz, inv, row.division);
  if (!ok.ok) return refuse(403, ok.reason);
  const items = await store.getItems(sql, row.id);
  const item = items[0];
  if (!item) return refuse(409, 'There is nothing to undo on this card.');
  const req = item.request || {};
  const cur = await currentOrder(authorization, item);
  if (cur.error) return refuse(503, cur.error);
  const rec = (row.card && row.card.record) || 'The order';
  if (row.kind === 'po.delete') {
    if (cur.order) return refuse(409, `${rec} is on the list again, so there is nothing to undo.`);
  } else if (req.undoProjection) {
    if (!cur.order || poSync.orderFingerprint(cur.order, req.undoProjection) !== item.after_print) {
      return refuse(409, `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.`);
    }
  }
  const actionId = store.newActionId();
  const b = new preview.Build({ sql, authz, authorization, threadId, turnId: null, actionId,
    message: `Undo: ${row.card && row.card.title}`, chain: [], today: today || new Date().toISOString().slice(0, 10), attachments: [] });
  let out;
  if (inv === 'po.delete') out = await preview.buildDelete(b, null, { division: row.division, order: cur.order });
  else if (inv === 'po.restore') {
    const t = await sql`
      SELECT record_id, po_number, snapshot, deleted_at, deleted_by, via FROM record_tombstones
      WHERE company_code = ${co} AND kind = 'po' AND scope = ${row.division} AND record_id = ${String(item.record_id)} AND reason = 'deleted'
      LIMIT 1
    `;
    if (!t.length) return refuse(409, `${rec} has no saved copy to restore.`);
    out = await preview.buildRestore(b, null, { division: row.division, tomb: t[0] });
  } else if (inv === 'po.delivery.restore') {
    out = await preview.buildDeliveryRestore(b, null, { division: row.division, order: cur.order, lineId: req.lineId });
  } else if (inv === 'po.delivery.delete') {
    const line = (cur.order.lines || []).find(l => String(l.id) === String(req.lineId));
    if (!line) return refuse(409, 'That delivery is not on the order any more.');
    out = await preview.buildDeliveryDelete(b, null, { division: row.division, order: cur.order, line });
  } else {
    out = await buildRevert(b, row, item, cur.order);
  }
  if (!out || !out.card) return refuse(409, (out && (out.error || out.refused)) || 'An undo card could not be made.');
  out.card.undoOf = row.id;
  out.card.title = `Undo: ${out.card.title}`;
  const saved = await store.saveForTurn(sql, {
    id: actionId, companyCode: co, userId: authz.userId, username: authz.username, threadId, turnId: null,
    sourceText: `Undo of ${row.id}`, kind: out.kind, verb: out.verb, division: out.division, status: 'proposed', card: out.card,
    undoOf: row.id,
  }, out.items);
  if (!saved.row) return refuse(503, 'The undo card could not be saved.');
  await afterNewCard(sql, authz, saved.row, out);
  return { status: 200, body: { ok: true, card: clientCard(saved.row, authz) } };
}

/**
 * A row kind's Undo (PR 3): a new card of the inverse kind, offered for 24
 * hours, only while the record still has the after-print the change left,
 * and only where the reader's level allows the inverse now.
 */
async function undoRow({ sql, authz, authorization }, row, { threadId, today, refuse }) {
  const K = rowKinds.spec(row.kind);
  const items = await store.getItems(sql, row.id);
  const item = items[0];
  if (!item) return refuse(409, 'There is nothing to undo on this card.');
  const inv = K.inverse(item);
  if (!inv) return refuse(409, 'No Undo for this change.');
  if (!row.finished_at || Date.now() - Date.parse(row.finished_at) > store.UNDO_MS) return refuse(409, 'Undo was offered for 24 hours, and that time is up.');
  const IK = rowKinds.spec(inv);
  const ok = IK ? IK.policy(authz, row.division) : { ok: false };
  if (!ok.ok) return refuse(403, K.noUndoAtLevel(item));
  const ctx = { sql, authz, authorization };
  const check = await K.undoCheck(ctx, row, item);
  if (!check.ok) return refuse(check.status || 409, check.reason);
  const actionId = store.newActionId();
  const b = new preview.Build({ sql, authz, authorization, threadId, turnId: null, actionId,
    message: `Undo: ${row.card && row.card.title}`, chain: [], today: today || new Date().toISOString().slice(0, 10), attachments: [] });
  let out;
  try { out = await K.buildUndo(b, row, item, check); } catch (err) {
    console.error('[mathis-actions] row undo card failed:', err.message);
    out = null;
  }
  if (!out || !out.card) return refuse(409, (out && (out.error || out.refused)) || 'An undo card could not be made.');
  out.card.undoOf = row.id;
  out.card.title = `Undo: ${out.card.title}`;
  const saved = await store.saveForTurn(sql, {
    id: actionId, companyCode: authz.companyCode, userId: authz.userId, username: authz.username, threadId, turnId: null,
    sourceText: `Undo of ${row.id}`, kind: out.kind, verb: out.verb, division: out.division, status: 'proposed', card: out.card,
    undoOf: row.id,
  }, out.items);
  if (!saved.row) return refuse(503, 'The undo card could not be saved.');
  await afterNewCard(sql, authz, saved.row, out);
  return { status: 200, body: { ok: true, card: clientCard(saved.row, authz) } };
}

/**
 * The change card that sets an edit back: its header fields and the edited
 * deliveries' keys to their before-values, deliveries it added taken off, and
 * the order's other jobs as they were.
 */
async function buildRevert(b, row, item, current) {
  const kind = 'po.edit';
  const division = row.division;
  const ok = policy.allowed(b.authz, kind, division);
  if (!ok.ok) return { refused: ok.reason };
  const before = item.before || {};
  const body = (item.request && item.request.call && item.request.call.body) || {};
  const after = preview.stripOrder(current);
  const editedFields = [];
  const editedLineIds = [];
  const editedLineFields = {};
  const deletedLineIds = [];
  const rows = [];
  for (const k of (body.editedFields || [])) {
    if (poSync.HEADER_KEYS.includes(k)) {
      if (String(after[k] == null ? '' : after[k]) !== String(before[k] == null ? '' : before[k])) {
        rows.push(preview.row(k === 'project_id' ? 'job' : ['cost_code', 'sub_code'].includes(k) ? 'codes' : k,
          k === 'project_id' ? 'Job' : k.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()),
          k === 'project_id' ? await b.jobName(division, before[k]) : String(before[k] == null ? '' : before[k]),
          { before: k === 'project_id' ? await b.jobName(division, after[k]) : String(after[k] == null ? '' : after[k]) }));
      }
      after[k] = before[k] == null ? '' : before[k];
      editedFields.push(k);
      if (k === 'status') { after.status_changed_at = new Date().toISOString(); after.status_changed_by = b.username || ''; }
    }
  }
  const splitMarks = (body.editedFields || []).filter(k => /^split:/.test(k));
  // Each of the order's rows the revert changes, named by its job and codes
  // before and after (as the change card named them), and the deliveries'
  // cost rows that follow it.
  const also = [];
  const rowsOn = id => (current.lines || []).filter(l => !poSync.isDailyLine(l) && l.po_row_id && String(l.split || '').trim() === id);
  if (splitMarks.length) {
    const was = poSync.poSplits(before);
    const now = poSync.poSplits(after);
    for (const s of now) {
      if (was.some(x => x.id === s.id)) continue;
      // A row the change added is taken off only with nothing on it: a
      // delivery put on it since — raised, or a Daily Tracking one listed
      // under its codes — would keep it on the order, or go with it.
      const on = (current.lines || []).filter(l => l && String(l.split || '').trim() === s.id);
      if (on.length) {
        const daily = on.filter(poSync.isDailyLine).length;
        const what = on.length === 1 ? (daily ? 'a Daily Tracking delivery' : 'a delivery') : `${on.length} deliveries`;
        return { error: `${await preview.entryText(b, division, s)} has ${what} on it now, so Undo cannot take it off the order.`
          + (daily === on.length ? ' A Daily Tracking delivery is listed under the row for its own codes; it comes off only when its row on the job page changes.'
            : ` Move or delete ${on.length === 1 ? 'it' : 'them'} first.`) };
      }
      editedFields.push(`split:${s.id}:remove`);
      rows.push(preview.row('split', 'Also books to', 'Taken off', { before: await preview.entryText(b, division, s) }));
    }
    for (const s of was) {
      const n = now.find(x => x.id === s.id);
      if (!n) {
        editedFields.push(`split:${s.id}:add`);
        rows.push(preview.row('split', 'Also books to', await preview.entryText(b, division, s), { before: '', badge: 'new' }));
        continue;
      }
      const jobBack = n.project_id !== s.project_id;
      const codesBack = n.cost_code !== s.cost_code || n.sub_code !== s.sub_code;
      if (jobBack) editedFields.push(`split:${s.id}:job`);
      if (codesBack) editedFields.push(`split:${s.id}:codes`);
      if (!jobBack && !codesBack) continue;
      rows.push(preview.row('split', 'Also books to', await preview.entryText(b, division, s), { before: await preview.entryText(b, division, n) }));
      const on = rowsOn(s.id);
      if (on.length) {
        also.push(jobBack
          ? `Moves ${on.length} Material cost ${on.length === 1 ? 'row' : 'rows'} from ${await b.jobName(division, n.project_id)} to ${await b.jobName(division, s.project_id)} (raised again there as new rows)`
          : `Re-codes ${on.length} Material cost ${on.length === 1 ? 'row' : 'rows'} on ${await b.jobName(division, s.project_id)} to ${await b.codesText(division, s.project_id, s.cost_code, s.sub_code) || 'no sub code'}`);
      }
    }
    if (was.length) after.splits = was; else delete after.splits;
  }
  const beforeLines = new Map((before.lines || []).map(l => [String(l.id), l]));
  for (const lid of (body.editedLineIds || [])) {
    const was = beforeLines.get(String(lid));
    const nowIdx = (after.lines || []).findIndex(l => String(l.id) === String(lid));
    if (!was) {
      if (nowIdx >= 0) {
        const gone = after.lines[nowIdx];
        after.lines.splice(nowIdx, 1);
        deletedLineIds.push(String(lid));
        rows.push(preview.row('delivery', `Delivery ${R.shortDate(gone.date)}`, 'Taken off',
          { before: preview.deliveryText(gone, await preview.lineJobText(b, division, current, gone)) }));
      }
      continue;
    }
    if (nowIdx < 0) continue;
    const keys = ((body.editedLineFields || {})[lid] || []).filter(k => poSync.LINE_KEYS.includes(k));
    const line = after.lines[nowIdx];
    const prev = Object.assign({}, line);
    keys.forEach(k => { if (k in was) line[k] = was[k]; else delete line[k]; });
    editedLineIds.push(String(lid));
    editedLineFields[lid] = keys;
    // Named with where each is charged: a delivery moved between two of a
    // job's sub codes reads the same otherwise, before and after.
    rows.push(preview.row('delivery', `Delivery ${R.shortDate(was.date)}`, preview.deliveryText(line, await preview.lineJobText(b, division, after, line)),
      { before: preview.deliveryText(prev, await preview.lineJobText(b, division, current, prev)) }));
  }
  if (!rows.length) return { error: 'Nothing would change.' };
  const card = preview.baseCard(b, { kind, division, title: `Edit purchase order ${current.po_number || ''} · ${policy.divisionLabel(division)}`,
    record: current.po_number || null, summary: await preview.summaryOf(b, division, current) });
  card.blocks.push({ heading: current.po_number || 'Purchase order', summary: card.summary, rows });
  card.notes.push('Sets back what the earlier change set. Nothing else on the order changes.');
  preview.section(card, 'also', 'Also changes', also);
  // Only where a delivery's row goes back to another job: raised there anew.
  if ((current.lines || []).some(l => !poSync.isDailyLine(l) && l.po_row_id
      && poSync.lineJob(current, l).project_id !== poSync.lineJob(after, l).project_id)) {
    preview.section(card, 'not_returning', 'Does not come back', [
      'The cost rows are raised again on the old job as new rows: re-coding done on the job\'s cost tab since is not restored',
    ]);
  }
  const existing = editedLineIds.filter(id => beforeLines.has(String(id)));
  const fields = [...new Set(preview.SUMMARY_FIELDS.concat(editedFields.filter(k => poSync.HEADER_KEYS.includes(k))))];
  // A revert that puts the order's rows back (a split, its job or codes, the
  // order's own job or codes) is confirmed only while every delivery still
  // reads as it did when the card was made: one put on a row since — raised,
  // or from Daily Tracking — would be taken off with it, or moved to another
  // code or job, by a card that never named it.
  const rowsBack = splitMarks.length || editedFields.some(k => ['project_id', 'cost_code', 'sub_code'].includes(k));
  const projection = rowsBack ? { fields, lines: 'raised', dailyCount: true } : { fields, lines: existing.concat(deletedLineIds) };
  const print = poSync.orderFingerprint(current, projection);
  const expectFields = {};
  editedFields.filter(k => poSync.HEADER_KEYS.includes(k)).forEach(k => { expectFields[k] = String(after[k] == null ? '' : after[k]); });
  const expectLines = {};
  deletedLineIds.forEach(id => { expectLines[id] = { present: false }; });
  return {
    kind, verb: 'edit', division, record: current.po_number || null, card,
    items: [{
      kind, division, recordId: String(current.id), basePrint: print, before: preview.stripOrder(current), after,
      request: {
        call: { handler: 'purchase-orders', method: 'POST', query: { division }, body: { purchaseOrder: after, editedFields, editedLineIds, editedLineFields, deletedLineIds } },
        knobs: { expectOrder: { projection, print }, rowSeed: b.ctx.actionId },
        projection, undoProjection: projection,
        expect: { present: true, fields: expectFields, lines: expectLines },
      },
    }],
  };
}

// ── Stuck rows ──────────────────────────────────────────────────────────────

/** Does the stored list show the change landed? Read directly (the sweep holds no sign-in). */
async function landed(sql, row, item) {
  const req = item.request || {};
  const exp = req.expect || {};
  const division = exp.inDivision || item.division;
  const { list } = await poSync.readPOBlob(sql, poSync.blobKeyFor(row.company_code, division));
  const order = list.find(o => o && String(o.id) === String(item.record_id)) || null;
  if (exp.present === false) {
    if (order) return { landed: false };
    const t = await poSync.readTombstones(sql, row.company_code, [{ kind: poSync.TOMB_PO, scope: division, record_id: item.record_id }]);
    return { landed: t.size > 0, order: null };
  }
  if (!order) return { landed: false };
  for (const [k, v] of Object.entries(exp.fields || {})) {
    if (String(order[k] == null ? '' : order[k]) !== String(v)) return { landed: false, order };
  }
  for (const [lid, want] of Object.entries(exp.lines || {})) {
    const l = (order.lines || []).find(x => String(x.id) === String(lid));
    if (want.present === false ? Boolean(l) : !l) return { landed: false, order };
    for (const [k, v] of Object.entries((want && want.fields) || {})) {
      if (String(l[k] == null ? '' : l[k]) !== String(v)) return { landed: false, order };
    }
  }
  return { landed: true, order };
}

/**
 * Settle a row left executing: done when the record shows the change, else
 * interrupted (Confirm again re-runs the same request; the same row ids are
 * written over). `actor` is who is looking (the owner, or the sweep).
 */
async function settleRow(sql, row, actor) {
  // Kind-aware: a file card is done only when every file landed with its
  // links; the PO-only landed() would call any card on an existing order done.
  if (registry.FILE_KINDS.has(row.kind)) return files.settleFileRow(sql, row, actor);
  if (rowKinds.isRowKind(row.kind)) return settleRowKind(sql, row, actor);
  const items = await store.getItems(sql, row.id);
  const item = items[0];
  if (!item) return row;
  let l;
  try { l = await landed(sql, row, item); } catch (err) {
    console.error('[mathis-actions] stuck check failed:', err.message);
    return row;
  }
  const who = actor || { userId: null, username: 'mathis-sweep' };
  const from = row.status;
  if (l.landed) {
    const after = l.order || null;
    const req = item.request || {};
    const afterPrint = after && req.undoProjection ? poSync.orderFingerprint(after, req.undoProjection) : null;
    const card = Object.assign({}, row.card, { status: 'done' });
    const ownerAuthz = actor && actor.companyCode ? actor : null;
    card.result = {
      ok: true, message: doneMessage(row, item, after || item.before), lines: resultLines(row.card),
      ...(after ? { link: linkFor(req.expect && req.expect.inDivision || row.division, item.record_id) } : {}),
      undo: ownerAuthz ? undoOffer(ownerAuthz, row, item, true, false) : { offered: false, note: 'Undo is offered from the card once it is opened again.' },
    };
    const saved = await store.setState(sql, row.id, { status: 'done', card, result: { ok: true, message: card.result.message, settled: true }, finished: true, fromStatus: from });
    await store.setItem(sql, row.id, item.seq, { status: 'done', after, afterPrint });
    await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'settled_done', userId: who.userId, username: who.username, division: row.division });
    return saved || row;
  }
  if (from !== 'executing') return row;
  const card = Object.assign({}, row.card, { status: 'interrupted' });
  card.result = { ok: false, message: 'The last attempt did not finish. Confirm again, or cancel.', lines: [], undo: { offered: false, note: '' } };
  const saved = await store.setState(sql, row.id, { status: 'interrupted', card, fromStatus: 'executing' });
  await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'interrupted', userId: who.userId, username: who.username, division: row.division });
  return saved || row;
}

/** settleRow for a row kind: done when its own landed() reads the change in the store, else interrupted. */
async function settleRowKind(sql, row, actor) {
  const K = rowKinds.spec(row.kind);
  const items = await store.getItems(sql, row.id);
  const item = items[0];
  if (!item) return row;
  let l;
  try { l = await K.landed(sql, row, item); } catch (err) {
    console.error('[mathis-actions] stuck check failed:', err.message);
    return row;
  }
  const who = actor || { userId: null, username: 'mathis-sweep' };
  const from = row.status;
  if (l.landed) {
    const ownerAuthz = actor && actor.companyCode ? actor : null;
    const after = l.after === undefined ? null : l.after;
    const card = Object.assign({}, row.card, { status: 'done' });
    const undoItem = Object.assign({}, item, { after });
    card.result = {
      ok: true, message: l.message || 'Done.', lines: l.lines || [], ...(l.link ? { link: l.link } : {}),
      touched: K.touched(row, undoItem, after),
      undo: ownerAuthz ? rowUndoOffer(ownerAuthz, row, undoItem, true, false) : { offered: false, note: 'Undo is offered from the card once it is opened again.' },
    };
    const saved = await store.setState(sql, row.id, { status: 'done', card, result: { ok: true, message: card.result.message, settled: true }, finished: true, fromStatus: from });
    await store.setItem(sql, row.id, item.seq, { status: 'done', after, afterPrint: l.afterPrint || null });
    await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'settled_done', userId: who.userId, username: who.username, division: row.division });
    return saved || row;
  }
  if (from !== 'executing') return row;
  const card = Object.assign({}, row.card, { status: 'interrupted' });
  card.result = { ok: false, message: 'The last attempt did not finish. Confirm again, or cancel.', lines: [], undo: { offered: false, note: '' } };
  const saved = await store.setState(sql, row.id, { status: 'interrupted', card, fromStatus: 'executing' });
  await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'interrupted', userId: who.userId, username: who.username, division: row.division });
  return saved || row;
}

async function settleStuck(sql, scope, actor) {
  const rows = await store.stuckRows(sql, scope);
  const out = [];
  for (const r of rows) out.push(await settleRow(sql, r, actor));
  return out;
}

/** The sweep (api/cron/mathis-actions-sweep.js): expire, settle, clean up. */
async function sweep(sql) {
  const expired = await store.expireOld(sql, {});
  for (const e of expired) {
    await store.log(sql, { companyCode: e.company_code, actionId: e.id, event: 'expired', userId: e.user_id, username: 'mathis-sweep', division: e.division });
  }
  const stuck = await settleStuck(sql, {}, null);
  let released = 0;
  for (const snap of await store.releasableRows(sql)) {
    // The list is a snapshot: the owner may have pressed "Confirm again" (or
    // Cancel) since. Nothing is touched unless this claim takes the card.
    const row = await store.claimRelease(sql, { id: snap.id, sweep: true });
    if (!row) continue;
    if (registry.FILE_KINDS.has(row.kind)) {
      try { await files.sweepFileRow(sql, row); released++; } catch (err) {
        console.error('[mathis-actions] sweep of a file card failed:', err.message);
        await unclaimRelease(sql, row).catch(() => {});
      }
      continue;
    }
    const items = await store.getItems(sql, row.id);
    const item = items[0];
    let l;
    try { l = item ? await landed(sql, row, item) : { landed: false }; } catch (err) {
      console.error('[mathis-actions] sweep could not read the list:', err.message);
      await unclaimRelease(sql, row).catch(() => {});
      continue;
    }
    if (l.landed) { await settleRow(sql, row, null); continue; }
    const plan = item ? releasePlan(row, item) : null;
    let out = { released: 0, rowIds: [] };
    let back = { restored: 0, rowIds: [] };
    if (plan && (plan.rowIds.length || plan.restore)) {
      try {
        if (plan.rowIds.length) {
          out = await poSync.releaseActionRows(sql, { companyCode: row.company_code, division: plan.division, orderId: plan.orderId,
            rowIds: plan.rowIds, username: row.username, via: 'mathis-release' });
        }
        if (plan.restore) {
          back = await poSync.restoreActionRows(sql, { companyCode: row.company_code, division: plan.division, orderId: plan.orderId,
            sent: plan.restore.sent, figureLineIds: plan.restore.figureLineIds });
        }
      } catch (err) {
        console.error('[mathis-actions] sweep release failed:', err.message);
        await unclaimRelease(sql, row).catch(() => {});
        continue;
      }
    }
    released += out.released || 0;
    const card = Object.assign({}, row.card, { status: 'cancelled' });
    card.result = { ok: false, message: `The interrupted change was cleaned up after an hour with no answer${releasedText(out.released || 0, back.restored || 0)}. Nothing was saved.`, lines: [], undo: { offered: false, note: '' } };
    await store.setState(sql, row.id, { status: 'cancelled', card, finished: true, fromStatus: 'releasing' });
    await store.log(sql, { companyCode: row.company_code, actionId: row.id, event: 'released', userId: null, username: 'mathis-sweep',
      division: plan ? plan.division : row.division, detail: { released: out.released || 0, rowIds: out.rowIds || [],
        restored: back.restored || 0, restoredIds: back.rowIds || [] } });
  }
  return { expired: expired.length, stuck: stuck.length, released };
}

// ── Reads ───────────────────────────────────────────────────────────────────

async function readOne({ sql, authz }, { id, thread }) {
  const threadId = store.threadNum(thread);
  let row = await store.getAction(sql, { id, companyCode: authz.companyCode, userId: authz.userId });
  if (!row || (threadId && Number(row.thread_id) !== threadId)) return NOT_FOUND;
  if (row.status === 'executing') {
    const s = await settleStuck(sql, { id: row.id }, authz);
    if (s.length) row = s[0];
  }
  if (['proposed', 'needs'].includes(row.status) && Date.parse(row.expires_at) <= Date.now()) {
    await store.expireOld(sql, { companyCode: authz.companyCode, userId: authz.userId, threadId: row.thread_id });
    row = await store.getAction(sql, { id, companyCode: authz.companyCode, userId: authz.userId });
  }
  return { status: 200, body: { ok: true, card: clientCard(row, authz) } };
}

async function readThread({ sql, authz }, { thread }) {
  const threadId = store.threadNum(thread);
  if (!threadId) return { status: 400, body: { error: 'thread is required' } };
  await settleStuck(sql, { companyCode: authz.companyCode, userId: authz.userId, threadId }, authz);
  await store.expireOld(sql, { companyCode: authz.companyCode, userId: authz.userId, threadId });
  const rows = await store.threadRows(sql, { companyCode: authz.companyCode, userId: authz.userId, threadId });
  return { status: 200, body: { ok: true, cards: rows.filter(r => r.status !== 'answered').map(r => clientCard(r, authz)) } };
}

/** May this login read the division's change log? Its division admins and platform admins. */
function mayReadLog(authz, division) {
  if (!authz || !division) return false;
  if (authz.isPlatformAdmin) return true;
  // Company-wide row kinds (PR 3) are filed under 'company': its company admins.
  if (division === 'company') return policy.companyAdmin(authz);
  return auth.hasDivisionAccess(authz, division) && auth.levelFor(authz, division) === 'admin';
}

// The divisions a change card can be filed under: the PO lists, 'company'
// for the company-wide row kinds, the Safety Center's and the Scheduler's
// own (PR 3, G3), and the Timesheet's and Payroll's (G4), read by their
// admins as any division's.
const LOG_DIVISIONS = policy.PO_STORABLE.concat(['company', 'safety', 'scheduler', 'timesheet', 'payroll',
  'fuel', 'fuel_admin', 'driver', 'quarry_sales']);

async function divisionLog({ sql, authz }, { division }) {
  const d = String(division || '').trim().toLowerCase();
  if (!LOG_DIVISIONS.includes(d) || !mayReadLog(authz, d)) {
    return { status: 403, body: { error: 'The change log of a division is for its administrators.' } };
  }
  const actions = await sql`
    SELECT * FROM mathis_actions
    WHERE company_code = ${authz.companyCode} AND division = ${d} AND status NOT IN ('needs', 'answered')
    ORDER BY created_at DESC LIMIT 200
  `;
  const eventRows = await sql`
    SELECT action_id, seq, event, username, created_at FROM mathis_action_log
    WHERE company_code = ${authz.companyCode} AND division = ${d}
    ORDER BY id DESC LIMIT 500
  `;
  // A card this reader may not see (a private report's, an Auto Report of a
  // division the reader cannot use: kinds' readerSees) is left out, with its
  // events; so are the events of such a card older than the list above.
  const hidden = new Set(actions.filter(r => !rowKinds.readerSees(r, authz)).map(r => String(r.id)));
  const listed = new Set(actions.map(r => String(r.id)));
  const older = [...new Set(eventRows.map(e => String(e.action_id)).filter(id => !listed.has(id)))];
  if (older.length) {
    const rows = await sql`SELECT id, kind, user_id, card FROM mathis_actions WHERE company_code = ${authz.companyCode} AND id::text = ANY(${older}::text[])`;
    for (const r of rows) if (!rowKinds.readerSees(r, authz)) hidden.add(String(r.id));
  }
  const events = eventRows.filter(e => !hidden.has(String(e.action_id)));
  let rejects = [];
  try {
    rejects = await sql`
      SELECT id, kind, scope, record_id, division, answer, username, via, created_at FROM record_tombstone_rejects
      WHERE company_code = ${authz.companyCode} AND division = ${d}
      ORDER BY created_at DESC LIMIT 200
    `;
  } catch { rejects = []; }
  return {
    status: 200,
    body: {
      ok: true, division: d,
      actions: actions.filter(r => !hidden.has(String(r.id))).map(r => ({
        id: r.id, username: r.username, kind: r.kind, verb: r.verb, status: shownStatus(r.status, r.kind),
        createdAt: r.created_at, confirmedAt: r.confirmed_at, finishedAt: r.finished_at,
        card: clientCard(r, authz),
      })),
      events: events.map(e => ({ actionId: e.action_id, seq: e.seq, event: e.event, username: e.username, at: e.created_at })),
      rejects: rejects.map(r => ({ id: Number(r.id), kind: r.kind, recordId: r.record_id, answer: r.answer, username: r.username, via: r.via, at: r.created_at })),
    },
  };
}

/**
 * Server-written lines for the model about this thread's cards (PLAN 1.10
 * item 5), from the rows only — never from message text.
 */
function statusLines(rows) {
  const words = {
    proposed: 'proposed, waiting for the user to confirm on the card (nothing changed yet)',
    needs: 'a question to the user, not answered yet',
    executing: 'being saved',
    releasing: 'being cancelled: what its interrupted attempt raised is being taken off (nothing will be saved)',
    done: 'done',
    interrupted: 'interrupted: the last attempt did not finish; the user can confirm again or cancel',
    stale: 'not done: the record changed before the confirm',
    refused: 'refused',
    expired: 'expired unconfirmed (nothing changed)',
    cancelled: 'cancelled by the user (nothing changed)',
    superseded: 'replaced by a newer card (nothing changed)',
    partial: 'partly done: some files were filed and some were not; the card lists which',
  };
  const out = [];
  const list = (rows || []).filter(r => r.status !== 'answered').slice(-10);
  list.forEach((r, i) => {
    const c = r.card || {};
    const what = c.needs ? `question "${String(c.needs.question || '').slice(0, 160)}"` : String(c.title || r.kind).slice(0, 160);
    const res = r.status === 'done' && r.result && r.result.message ? `: ${String(r.result.message).slice(0, 200)}` : '';
    out.push(`Change card ${i + 1}: ${what} — ${words[r.status] || r.status}${res}.`);
  });
  return out;
}

module.exports = {
  confirm, cancel, undo, readOne, readThread, divisionLog, mayReadLog, sweep, settleRow, settleStuck, statusLines,
  undoOffer, INVERSE, NOT_FOUND, clientCard, execute, finish,
};
