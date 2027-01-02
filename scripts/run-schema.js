/**
 * One-time script: applies the schema to the Neon database.
 * Run with: node scripts/run-schema.js
 *
 * auth-schema.sql FIRST, then neon-schema.sql. That order is not cosmetic —
 * auth-schema.sql creates `companies` and `users`, and the very first table in
 * neon-schema.sql that references companies(code) fails without them, taking
 * most of the file down with it. Running neon-schema alone against a fresh
 * database left 7 tables of 41. Both files are idempotent, so re-running this
 * against an existing database is a no-op.
 *
 * Lives outside api/ deliberately: every file under api/ is deployed as a
 * serverless function, and this one applies schema DDL at module load. In
 * api/ it was reachable as an unauthenticated GET /api/run-schema that ran
 * the whole schema and locked tables on each hit.
 */
'use strict';
const fs = require('fs');
const path = require('path');

// Strip -- line comments first so semicolons inside comments don't cause
// false splits, then split on semicolons and filter blank chunks.
function statementsIn(file) {
  const stripped = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n');
  return stripped
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

// Indexes on big, busy tables, built before neon-schema.sql runs without
// holding the table's writes up while they build (CREATE INDEX CONCURRENTLY),
// so the plain CREATE INDEX IF NOT EXISTS line for each in the file finds it
// there and does nothing. This runs on every build, previews included, against
// the live database. Each statement is sent alone: CONCURRENTLY cannot run
// inside a transaction or a script of several statements, which is why the
// file itself keeps the plain line. A concurrent build that fails part-way
// (cancelled, timed out, its request dropped) leaves its index behind marked
// invalid, which the plain line would take for built: one found so, before
// the build or after it failed, is dropped (concurrently too). Anything
// refused or failed is logged and the run goes on; the plain line then builds
// the index as before (holding the table's writes for that while). Where even
// the drop cannot be done, the log says so: the index stays unused until the
// next build drops and builds it.
const PREBUILT_INDEXES = [
  { name: 'idx_dt_company_division_updated', table: 'daily_tracking',
    create: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_dt_company_division_updated ON daily_tracking (company_code, division, updated_at)' },
  // Search over a person's own chats (Mathis, part 2): a GIN index over
  // every message's words, which would hold the chats' writes while it builds.
  { name: 'idx_mathis_messages_fts', table: 'mathis_messages',
    create: "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_mathis_messages_fts ON mathis_messages USING GIN (to_tsvector('english', content))" },
];

/** An index's state: true (valid), false (left invalid), or null (not there). */
async function indexValid(sql, name) {
  const [was] = await sql`
    SELECT i.indisvalid AS valid
    FROM   pg_class c JOIN pg_index i ON i.indexrelid = c.oid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE  c.relname = ${name} AND n.nspname = 'public'
  `;
  return was ? was.valid === true : null;
}

async function prebuildIndexes(sql, log = console.log) {
  const out = [];
  for (const ix of PREBUILT_INDEXES) {
    const one = { name: ix.name, built: false, dropped: false, skipped: false };
    out.push(one);
    try {
      const [t] = await sql`SELECT to_regclass(${'public.' + ix.table}) IS NOT NULL AS present`;
      if (!t || !t.present) { one.skipped = true; continue; }
      const was = await indexValid(sql, ix.name);
      if (was === true) { one.built = true; continue; }
      if (was === false) {
        await sql([`DROP INDEX CONCURRENTLY IF EXISTS ${ix.name}`]);
        one.dropped = true;
        log(`  dropped ${ix.name}, left invalid by a build that did not finish`);
      }
      await sql([ix.create]);
      one.built = true;
      log(`  built ${ix.name} (concurrently)`);
    } catch (err) {
      one.error = String((err && err.message) || err);
      // The failed build's own index, left invalid: dropped, so the plain
      // line builds it rather than taking it for built.
      let left = null;
      try { left = await indexValid(sql, ix.name); } catch { left = null; }
      if (left === false) {
        try {
          await sql([`DROP INDEX CONCURRENTLY IF EXISTS ${ix.name}`]);
          one.dropped = true;
          log(`  ${ix.name} not built concurrently (${one.error}); the unfinished index dropped, so the schema's own line builds it`);
        } catch (err2) {
          one.leftInvalid = true;
          log(`  ${ix.name} not built concurrently (${one.error}), and the unfinished index it left could not be dropped `
            + `(${String((err2 && err2.message) || err2)}); it stays unused until the next build drops and builds it`);
        }
        return out;
      }
      log(`  ${ix.name} not built concurrently (${one.error}); the schema's own line builds it`);
      return out;
    }
  }
  return out;
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '../api/.env') });
  const { neon } = require('@neondatabase/serverless');
  const sql = neon(process.env.DATABASE_URL);

  for (const file of ['auth-schema.sql', 'neon-schema.sql']) {
    if (file === 'neon-schema.sql') await prebuildIndexes(sql);
    console.log(`\n${file}`);
    for (const stmt of statementsIn(file)) {
      await sql([stmt]);
      const preview = stmt.slice(0, 60).replace(/\s+/g, ' ');
      console.log(`  OK: ${preview}...`);
    }
  }

  console.log('\nSchema applied successfully to Neon.');
}

if (require.main === module) {
  main().catch(err => { console.error('Schema error:', err.message); process.exit(1); });
}

module.exports = { prebuildIndexes, statementsIn, PREBUILT_INDEXES };
