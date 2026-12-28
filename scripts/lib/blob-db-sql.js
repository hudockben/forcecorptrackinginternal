'use strict';
/**
 * A real database behind a suite's mocked `sql`, for the cases that run the
 * payroll injections, removers and read-time sweeps (PR 7A G2). Those write
 * the stored lists through a compare-and-set and remove from them in one
 * locked statement (api/lib/injected-stores.js), which no text-routed mock can
 * answer honestly, so their statements run on the test database instead:
 *
 *   const { sql, store } = dbStore(makeSql(initial), { co, maps })
 *
 *   makeSql(initial)  the suite's own mock, kept for what the suite fixes:
 *                     rosters, dust config, timesheet entries, lists
 *   maps              { name: map kind } — each a part of the mock's store
 *                     that is now a table: appDataMap(), rowsMap(table,
 *                     columns), idSet(table), icBySource(), icById()
 *
 * `sql` runs every statement that names a stored list, a tombstone, a lease
 * or a mirror table on the test database (PG_TEST_URL), and every other one
 * on the mock. `store` is the mock's store with each name in `maps` a live
 * copy of its table, in the shape the mock kept (dates as written, numbers as
 * numbers): it follows every statement, and a set, add or delete on it is
 * written to the database before the next one. So the suite's assertions
 * read exactly as they did against the mock.
 *
 * One company's rows at a time: the instance a statement comes from has its
 * rows put back first when another instance ran last (the suites build a
 * second store for a second case and do not go back, but a return is
 * handled).
 */
const { Pool, types } = require('pg');

let pool = null;
function getPool() {
  if (pool) return pool;
  const url = process.env.PG_TEST_URL;
  if (!url) {
    console.error('This suite runs its injection and remover cases on a test database: set PG_TEST_URL (auth-schema.sql, then neon-schema.sql).');
    process.exit(1);
  }
  const db = (url.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(db)) {
    console.error(`Refusing to run: "${db}" does not look like a test database.`);
    process.exit(1);
  }
  pool = new Pool({ connectionString: url, max: 4, idleTimeoutMillis: 200, allowExitOnIdle: true });
  return pool;
}

// The live copies read dates as written and numbers as numbers: the values
// the mocks kept (the params the code passed).
const VIEW_TYPES = {
  getTypeParser(oid, format) {
    if (oid === 1082) return v => v;                                   // date
    if (oid === 1700) return v => (v === null ? null : Number(v));    // numeric
    return types.getTypeParser(oid, format);
  },
};
const view = (text, values = []) => getPool().query({ text, values, types: VIEW_TYPES }).then(r => r.rows);
const exec = (text, values = []) => getPool().query(text, values).then(r => r.rows);

const DB_TABLES = /\b(app_data|record_tombstones|record_tombstone_rejects|blob_write_leases|truck_division_entries|intercompany_billing_entries|dust_control_entries|quarry_daily_entries|quarry_crushing_entries|quarry_sales_entries)\b/;
const MIRRORS = ['truck_division_entries', 'intercompany_billing_entries', 'dust_control_entries',
  'quarry_daily_entries', 'quarry_crushing_entries', 'quarry_sales_entries'];

// A row the test seeds: only the table's own columns, blanks as NULL (a blank
// is not a date or a number), typed by the table.
const columnsOf = new Map();
async function tableColumns(table) {
  if (!columnsOf.has(table)) {
    const rows = await exec(`SELECT column_name FROM information_schema.columns WHERE table_name = $1`, [table]);
    columnsOf.set(table, new Set(rows.map(r => r.column_name)));
  }
  return columnsOf.get(table);
}
async function upsertRow(table, co, obj, conflict = 'id') {
  const cols = await tableColumns(table);
  const row = { company_code: co };
  for (const [k, v] of Object.entries(obj || {})) {
    if (cols.has(k) && k !== 'company_code') row[k] = v === '' || v === undefined ? null : v;
  }
  const names = Object.keys(row);
  const set = names.filter(n => n !== conflict && n !== 'company_code').map(n => `${n} = EXCLUDED.${n}`);
  await exec(
    `INSERT INTO ${table} (${names.join(', ')})
     SELECT ${names.join(', ')} FROM jsonb_populate_record(NULL::${table}, $1::jsonb)
     ON CONFLICT (${conflict}) DO ${set.length ? `UPDATE SET ${set.join(', ')}` : 'NOTHING'}`,
    [JSON.stringify(row)]);
}

// ── Map kinds ──────────────────────────────────────────────────────────────
// The server's own stamps on a stored list's entries (api/lib/blob-entries.js
// STAMPS): no page field, and nothing the mocks ever held.
const STAMPS = ['_c', '_t', '_l', '_r', '_a', '_ab'];
const unstamped = v => (Array.isArray(v)
  ? v.map(e => {
    if (!e || typeof e !== 'object' || Array.isArray(e) || !STAMPS.some(k => k in e)) return e;
    const o = Object.assign({}, e);
    for (const k of STAMPS) delete o[k];
    return o;
  })
  : v);

/**
 * app_data: key → value, its entries without the server's stamps (`stamps:
 * true` keeps them). A write moves the version on, as a page's save does.
 */
function appDataMap({ stamps = false } = {}) {
  return {
    kind: 'map',
    async load(co, keys) {
      const rows = await view(`SELECT key, value FROM app_data WHERE key LIKE $1 OR key = ANY($2::text[])`, [`${co}:%`, keys]);
      return rows.map(r => [r.key, stamps ? r.value : unstamped(r.value)]);
    },
    async write(co, key, value) {
      await exec(
        `INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, clock_timestamp())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value,
           updated_at = GREATEST(date_trunc('milliseconds', clock_timestamp()), date_trunc('milliseconds', app_data.updated_at) + interval '1 millisecond')`,
        [key, JSON.stringify(value === undefined ? null : value)]);
    },
    async remove(co, key) { await exec(`DELETE FROM app_data WHERE key = $1`, [key]); },
  };
}
/** A mirror table as id → its row, with the columns named (all of them when none are). */
function rowsMap(table, columns) {
  return {
    kind: 'map',
    async load(co) {
      const rows = await view(`SELECT * FROM ${table} WHERE company_code = $1 ORDER BY id`, [co]);
      return rows.map(r => {
        const o = {};
        for (const c of (columns || Object.keys(r).filter(k => !['company_code', 'created_at', 'updated_at'].includes(k)))) o[c] = r[c];
        return [r.id, o];
      });
    },
    async write(co, id, row) { await upsertRow(table, co, Object.assign({}, row, { id })); },
    async remove(co, id) { await exec(`DELETE FROM ${table} WHERE company_code = $1 AND id = $2`, [co, id]); },
  };
}
/** A mirror table as the set of its ids. */
function idSet(table) {
  return {
    kind: 'set',
    async load(co) {
      const rows = await view(`SELECT id FROM ${table} WHERE company_code = $1 ORDER BY id`, [co]);
      return rows.map(r => r.id);
    },
    async write(co, id) { await upsertRow(table, co, { id }); },
    async remove(co, id) { await exec(`DELETE FROM ${table} WHERE company_code = $1 AND id = $2`, [co, id]); },
  };
}
/**
 * A mirror table as the list of its rows, each `shape(row)`: for a mock that
 * kept the rows a statement inserted as an array. Read only.
 */
function rowsList(table, shape = r => r) {
  return {
    kind: 'list',
    async load(co) {
      const rows = await view(`SELECT * FROM ${table} WHERE company_code = $1 ORDER BY created_at, id`, [co]);
      return rows.map(shape);
    },
  };
}
// The source an injected row's billing entry carries, by the row's prefix.
const sourceOf = id => (/^tsd-/.test(id) ? 'dust' : /^tso-/.test(id) ? 'dust-other-billing' : /^tse-/.test(id) ? 'dust-ees-other' : 'trucking');
/** intercompany_billing_entries as source row id → what the mock held for it. */
function icBySource() {
  const held = new Map();
  return {
    kind: 'map',
    async load(co) {
      const rows = await view(`SELECT source_id FROM intercompany_billing_entries WHERE company_code = $1 ORDER BY id`, [co]);
      return rows.map(r => [r.source_id, held.has(r.source_id) ? held.get(r.source_id) : {}]);
    },
    async write(co, sourceId, value) {
      held.set(sourceId, value);
      await upsertRow('intercompany_billing_entries', co, { id: `ic-${sourceId}`, source: sourceOf(sourceId), source_id: sourceId });
    },
    async remove(co, sourceId) { await exec(`DELETE FROM intercompany_billing_entries WHERE company_code = $1 AND source_id = $2`, [co, sourceId]); },
  };
}
/** intercompany_billing_entries as its own id → the source row id. */
function icById() {
  return {
    kind: 'map',
    async load(co) {
      const rows = await view(`SELECT id, source_id FROM intercompany_billing_entries WHERE company_code = $1 ORDER BY id`, [co]);
      return rows.map(r => [r.id, r.source_id]);
    },
    async write(co, id, sourceId) { await upsertRow('intercompany_billing_entries', co, { id, source: sourceOf(String(sourceId)), source_id: sourceId }); },
    async remove(co, id) { await exec(`DELETE FROM intercompany_billing_entries WHERE company_code = $1 AND id = $2`, [co, id]); },
  };
}

// ── Live copies ────────────────────────────────────────────────────────────
// The Map or Set the case already holds, made the live copy in place, so every
// reference the case keeps to it reads the table (a new one when it held an
// array or nothing).
function liveCopy(kind, onChange, held) {
  if (kind === 'list') {
    const live = Array.isArray(held) ? held : [];
    live._replace = function (rows) { this.length = 0; this.push(...rows); };
    return live;
  }
  const Base = kind === 'set' ? Set : Map;
  const live = held instanceof Base ? held : new Base();
  live._loading = false;
  if (kind === 'set') {
    live.add = function (v) { Set.prototype.add.call(this, v); if (!this._loading) onChange(['set', v, true]); return this; };
  } else {
    live.set = function (k, v) { Map.prototype.set.call(this, k, v); if (!this._loading) onChange(['set', k, v]); return this; };
  }
  live.delete = function (k) { const had = Base.prototype.delete.call(this, k); if (!this._loading) onChange(['del', k]); return had; };
  live.clear = function () { for (const k of [...this.keys()]) this.delete(k); };
  live._replace = function (entries) {
    this._loading = true;
    try {
      Base.prototype.clear.call(this);
      for (const e of entries) {
        if (kind === 'set') Set.prototype.add.call(this, e);
        else Map.prototype.set.call(this, e[0], e[1]);
      }
    } finally { this._loading = false; }
  };
  return live;
}

let active = null;
let chain = Promise.resolve();
// Every key a case has held, a company's or not (the lists' old unprefixed
// keys): the next case starts without them.
const everyKey = new Set();
const serial = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

/**
 * The suite's mock with the parts named in `maps` moved onto the test
 * database (see the header). Answers { sql, store } like the mock.
 */
function dbStore(mock, { co, maps }) {
  const store = mock.store;
  const inst = { co, queue: [], live: {}, kinds: maps, appKeys: new Set() };
  for (const [name, kind] of Object.entries(maps)) {
    const before = store[name];
    const live = liveCopy(kind.kind, op => inst.queue.push([name, ...op]), before);
    // What the case seeded is the first state of the table.
    if (Array.isArray(before) && kind.kind !== 'list') live._replace(kind.kind === 'set' ? before : before.map(r => [r.id, r]));
    if (kind === maps.appData) for (const k of live.keys()) inst.appKeys.add(k);
    inst.live[name] = live;
    store[name] = live;
  }

  async function writeAll() {
    for (const [name, kind] of Object.entries(maps)) {
      const live = inst.live[name];
      if (kind.kind === 'list') continue;
      if (kind.kind === 'set') for (const v of live.values()) await kind.write(co, v);
      else for (const [k, v] of live.entries()) await kind.write(co, k, v);
    }
  }
  async function activate() {
    for (const k of inst.appKeys) everyKey.add(k);
    const keys = [...everyKey];
    await exec(`INSERT INTO companies (code, name) VALUES ($1, $1) ON CONFLICT (code) DO NOTHING`, [co]);
    // The company's keys, the old unprefixed ones (a test database's), and any
    // other a case held.
    await exec(`DELETE FROM app_data WHERE key LIKE $1 OR position(':' in key) = 0 OR key = ANY($2::text[])`, [`${co}:%`, keys]);
    for (const t of MIRRORS) await exec(`DELETE FROM ${t} WHERE company_code = $1`, [co]);
    await exec(`DELETE FROM record_tombstones WHERE company_code = $1`, [co]);
    await exec(`DELETE FROM record_tombstone_rejects WHERE company_code = $1`, [co]);
    await exec(`DELETE FROM blob_write_leases WHERE key LIKE $1`, [`${co}:%`]);
    await writeAll();
    inst.queue.length = 0;
    active = inst;
  }
  // What each map held when last read, so a value the case changed in place
  // (the mocks handed out their own objects) is written too.
  const seen = {};
  async function flush() {
    for (const [name, kind] of Object.entries(maps)) {
      if (kind.kind !== 'map' || !seen[name]) continue;
      for (const [k, v] of inst.live[name].entries()) {
        if (seen[name].has(k) && seen[name].get(k) !== JSON.stringify(v)) inst.queue.unshift([name, 'set', k, v]);
      }
    }
    while (inst.queue.length) {
      const [name, op, k, v] = inst.queue.shift();
      const kind = maps[name];
      if (kind === maps.appData && op === 'set') { inst.appKeys.add(k); everyKey.add(k); }
      if (op === 'set') await kind.write(co, k, v);
      else await kind.remove(co, k);
    }
  }
  async function refresh() {
    for (const [name, kind] of Object.entries(maps)) {
      inst.live[name]._replace(await kind.load(co, [...inst.appKeys]));
      if (kind.kind === 'map') seen[name] = new Map([...inst.live[name].entries()].map(([k, v]) => [k, JSON.stringify(v)]));
    }
  }

  const sql = (strings, ...values) => {
    if (!Array.isArray(strings)) return mock.sql(strings, ...values);
    const q = strings.join(' ').replace(/\s+/g, ' ').trim();
    if (!DB_TABLES.test(q)) return mock.sql(strings, ...values);
    if (Array.isArray(store.queries)) store.queries.push(q);
    const text = strings.reduce((acc, s, i) => acc + s + (i < values.length ? '$' + (i + 1) : ''), '');
    const params = values;
    return serial(async () => {
      if (active !== inst) await activate();
      await flush();
      const rows = await exec(text, params);
      await refresh();
      return rows;
    });
  };
  return { sql, store };
}

/** The rows the payroll removers and sweeps tombstoned, for a case that wants them. */
async function tombstonesOf(co, kind) {
  return view(`SELECT kind, scope, record_id, reason, via, deleted_by, snapshot FROM record_tombstones
                WHERE company_code = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY kind, record_id`, [co, kind || null]);
}

module.exports = { dbStore, appDataMap, rowsMap, rowsList, idSet, icBySource, icById, tombstonesOf, unstamped, getPool };
