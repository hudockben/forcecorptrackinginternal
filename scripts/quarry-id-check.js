#!/usr/bin/env node
'use strict';
/**
 * Read only: how many lines of each company's Quarry lists have no id, or an
 * id an earlier line of the same list already has (7B-1).
 *
 * The Quarry page mints a fresh random id for such a line every time it loads
 * the list, so the server's one-line changes (api/lib/quarry-entries.js) could
 * never name it. The server gives each its own id the first time the list is
 * read or changed (quarry-entries.js heal), whatever this script says: it is
 * here for the owner to run once, to see how many lines that will touch.
 *
 * Run:  DATABASE_URL=postgres://… node scripts/quarry-id-check.js [COMPANY]
 * Writes nothing. Names no line's contents: counts only.
 */

const KEYS = Object.freeze([
  'fct_quarry_sales', 'fct_quarry_daily', 'fct_quarry_crushing',
]);

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The counts for one stored list: { lines, noId, shared, notALine } — lines
 * with no id (missing, null or ''), lines whose id an earlier line has, and
 * entries that are not a line at all (left as they are by the heal).
 */
function countList(value) {
  const out = { lines: 0, noId: 0, shared: 0, notALine: 0 };
  if (!Array.isArray(value)) return out;
  const seen = new Set();
  for (const e of value) {
    if (!isObj(e)) { out.notALine++; continue; }
    out.lines++;
    const id = e.id === undefined || e.id === null || e.id === '' ? null : String(e.id);
    if (id === null) out.noId++;
    else if (seen.has(id)) out.shared++;
    else seen.add(id);
  }
  return out;
}

/** Every company's counts, per key: [{ company, key, lines, noId, shared, notALine }]. `query(text, values)` answers rows. */
async function countAll(query, company = null) {
  const scoped = [];
  const rows = await query(
    `SELECT key, value FROM app_data WHERE split_part(key, ':', 2) = ANY($1::text[])
       AND ($2::text IS NULL OR split_part(key, ':', 1) = $2::text) ORDER BY key`,
    [KEYS, company]);
  for (const r of rows) {
    const at = r.key.indexOf(':');
    scoped.push(Object.assign({ company: r.key.slice(0, at), key: r.key.slice(at + 1) }, countList(r.value)));
  }
  return scoped;
}

module.exports = { KEYS, countList, countAll };

if (require.main === module) {
  (async () => {
    const url = process.env.DATABASE_URL;
    if (!url) { console.error('Set DATABASE_URL.'); process.exit(1); }
    const { Client } = require('pg');
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      // Read only, whatever happens below.
      await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
      const list = await countAll((t, v) => client.query(t, v).then(r => r.rows), process.argv[2] || null);
      let touched = 0;
      for (const c of list) {
        touched += c.noId + c.shared;
        console.log(`${c.company}  ${c.key}: ${c.lines} line(s), ${c.noId} without an id, ${c.shared} sharing an id`
          + (c.notALine ? `, ${c.notALine} entr${c.notALine === 1 ? 'y' : 'ies'} that are not a line` : ''));
      }
      console.log(`\n${touched} line(s) would be given an id of their own the first time their list is read or changed.`);
    } finally {
      await client.end();
    }
  })().catch(err => { console.error(err.message); process.exit(1); });
}
