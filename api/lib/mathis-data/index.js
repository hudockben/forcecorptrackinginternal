'use strict';
/* Mathis data — the catalogue.
 *
 * Every dataset the query_data tool can read, registered once and checked
 * when it is registered. A dataset module exports `datasets: [...]`; adding
 * one is adding it to MODULES below. See ./engine.js for what a dataset
 * declares and how a query against it runs.
 */

const engine = require('./engine');

const MODULES = [
  require('./jobs'),
  require('./planning'),
  require('./ops'),
  require('./divisions'),
  require('./company'),
];

const registry = new Map();
for (const mod of MODULES) {
  for (const ds of mod.datasets || []) {
    engine.checkDataset(ds);
    if (registry.has(ds.key)) throw new Error(`mathis-data: dataset ${ds.key} is registered twice`);
    registry.set(ds.key, ds);
  }
}

/** The datasets this caller may read, as the model is told about them. */
function catalogFor(authz) {
  return engine.describeFor(registry, authz);
}

/** Run one query_data call. { digest } or { error }. */
function runQuery(c, input) {
  return engine.runQuery(c, registry, input);
}

module.exports = { registry, catalogFor, runQuery, engine };
