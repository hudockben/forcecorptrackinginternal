'use strict';
/**
 * The Mathis action layer (PLAN-actions PR 1): change cards for purchase
 * orders, proposed in the chat, confirmed by the user on the card, run
 * through the page's own handler as that user.
 *
 *   intent.js    which turns may be offered change tools
 *   registry.js  the kinds, their tools and the card allow-lists
 *   policy.js    who may make which change (the handler's own helper)
 *   resolve.js   names to records, without guessing; where values came from
 *   preview.js   the card, from a fresh read at the user's level
 *   propose.js   a tool call, end to end
 *   store.js     the rows, the confirm statement, the log, the limits
 *   invoke.js    the page's handler, in-process, as the user
 *   execute.js   confirm, cancel, undo, stuck rows, the sweep, the log view
 *   gateRecords  the reader's saved reports' names, for intent.js (G3)
 */

module.exports = {
  intent:   require('./intent'),
  registry: require('./registry'),
  policy:   require('./policy'),
  resolve:  require('./resolve'),
  preview:  require('./preview'),
  store:    require('./store'),
  invoke:   require('./invoke'),
  propose:  require('./propose').propose,
  execute:  require('./execute'),
  gateRecords: require('./kinds/reports').gateRecords,
  supplierHint: require('./kinds/lists').supplierHint,
};
