'use strict';
/* Records saved before companies were separated.
 *
 * Truck Tracking and Dust Control were first saved under bare app_data keys
 * with no company in them: 'fct_truck_division', 'fct_truck_division_lists',
 * 'dust_settings' and 'dust_lists'. app_data has no company column, so
 * nothing in a row says whose it is. Every reader used to fall back to them
 * when a company had none of its own, so a company new to either division was
 * shown another company's hauls, customers, rates and rosters, and its first
 * save copied them under its own key.
 *
 * The owner's answers: show each company only its own records (2026-12-23);
 * the old records belong to the main workspace, and other companies' copies
 * stay as they are (2026-12-25).
 *
 *   - readOwn() reads only `<company>:<key>`. Every reader of these keys goes
 *     through it, so no other company is served the old rows.
 *   - OWNER_COMPANY is the main workspace, FORCECORP: the workspace the
 *     sign-in page is pinned to (index.html DEFAULT_COMPANY_CODE) and the one
 *     the dust and Turf recovery scripts run on. On production its first read
 *     of a key it holds nothing of its own for copies the old row under its
 *     own key, in one statement that never writes over a record of its own,
 *     and logs it. Nothing of its own: no row, a row that is not a record of
 *     that kind (JSON null), or for the haul list one holding only rows
 *     payroll approved (a payroll approval writes the haul list on any
 *     deployment, before anyone opened Truck Tracking): those rows are kept,
 *     after the old hauls. Its mirror tables do not stop the copy: it was
 *     served the old row in that case before, and the readers weigh the copy
 *     against the tables exactly as they weighed the old row. When it
 *     already holds a record of its own, that is recorded instead (logged
 *     once) and nothing is copied.
 *     Either way the decision is made once per key: a marker under its own
 *     name records it (in the copy's own statement), so hauls it deletes
 *     later never come back.
 *   - Other deployments than production (previews run against the live
 *     database) only show it the old row and copy nothing. Its saves there to
 *     a record it would be given the old one for are refused with a plain
 *     line (ownerSaveRefusal), so the copy on the live site still happens;
 *     on production that save first makes the copy and then lands on it.
 *     Its Intercompany billing saves there change no trucking entry while
 *     its haul list is still to be copied (keepIcTruckEntries), and payroll
 *     there prices and names from the old lists, as it always did.
 *   - dropOldTruckItems() / dropOldDustItems() keep a save from any other
 *     company (and the main workspace's own saves off production) from adding
 *     old items it does not already hold: a tab opened before this change, or
 *     one that keeps an old copy (the trucking poll keeps a larger copy than
 *     the answer), still sends them. A save is taken to come from such a tab
 *     only when it carries the old record's ids that the company does not
 *     hold; then its old names and prices are left out too, and a Truck
 *     Tracking save is laid over what is stored instead of replacing it, so
 *     that tab cannot wipe what colleagues saved since. Any other save is
 *     stored as sent.
 *   - Copies a company already holds stay with it: in its own records, its
 *     tables, or (hauls) its own Intercompany billing list. A tab opened
 *     before this change mirrors the old hauls it holds into that list beside
 *     every save: an Intercompany billing save carries no entry for an old
 *     haul the company does not hold (keepIcTruckEntries), so it never
 *     gains a copy that way.
 *   - The unprefixed rows are only ever read here, never changed or deleted.
 *
 * Tests name another owner through FCT_TEST_OLD_RECORDS_OWNER, read only when
 * NODE_ENV is 'test'.
 */

// The main workspace: the company the old records belong to (the owner's
// answer of 2026-12-25). index.html pins every sign-in to this code
// (window.DEFAULT_COMPANY_CODE), and login.js signs it upper-cased.
const OWNER_COMPANY = 'FORCECORP';

// Each old key, and the JSON type a usable old row has.
const OLD_KEYS = {
  fct_truck_division:       'array',
  fct_truck_division_lists: 'object',
  dust_settings:            'object',
  dust_lists:               'object',
};

function ownerCompany() {
  if (process.env.NODE_ENV === 'test' && process.env.FCT_TEST_OLD_RECORDS_OWNER) {
    return String(process.env.FCT_TEST_OLD_RECORDS_OWNER);
  }
  return OWNER_COMPANY;
}

function isOldRecordsOwner(companyCode) {
  const owner = ownerCompany();
  return Boolean(owner) && companyCode === owner;
}

const onProduction = () => process.env.VERCEL_ENV === 'production';

// The owner's saves are its own records, stored as sent: on production only.
// Elsewhere it is only shown the old records (readOwn), and a page that saves
// what it was shown (trucking.html saves on load when it tidies its rows)
// must not write them under its name from a preview (ownerSaveRefusal refuses
// such a save outright; any other is filtered as another company's is).
function savesUnfiltered(companyCode) {
  return isOldRecordsOwner(companyCode) && onProduction();
}

// The marker that records, under the company's own name, for which old
// records the copy was decided on production, and how: a time for a copy, or
// "held its own since <time>" for a record it already held. Decided at most
// once per key.
const copiedKey = companyCode => companyCode + ':old_records_copied';

function deployment() {
  const sha = process.env.VERCEL_GIT_COMMIT_SHA ? String(process.env.VERCEL_GIT_COMMIT_SHA).slice(0, 8) : '';
  return [process.env.VERCEL_ENV || 'local', sha, process.env.VERCEL_URL || ''].filter(Boolean).join(' ');
}

const asObj = v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : null;
const asArr = v => (Array.isArray(v) ? v : []);
const fits  = (key, v) => OLD_KEYS[key] === 'array'
  ? Array.isArray(v) && v.length > 0
  : Boolean(asObj(v)) && Object.keys(v).length > 0;

// A haul payroll approved (api/lib/truck-injected.js mints its id
// "tst-<entry id>-..."), and the same test in SQL.
const PAYROLL_ROW_RE = /^tst-\d+-/;
const isPayrollRow = e => Boolean(e) && typeof e === 'object' && PAYROLL_ROW_RE.test(String(e.id == null ? '' : e.id));

// Whether the main workspace's own value for `key` is a record of its own.
// Not one: a value of the wrong kind (JSON null, which app_data's column
// defaults to), and for the haul list one holding only payroll's rows. Before
// this change it was shown the old record in each of those cases.
function holdsOwn(key, value) {
  if (OLD_KEYS[key] === 'array') return Array.isArray(value) && !value.every(isPayrollRow);
  return Boolean(asObj(value));
}

// The old hauls with the payroll rows the main workspace holds after them
// (a row of its own wins over an old one with the same id).
function withPayrollRows(oldHauls, ownRows) {
  const mine = asArr(ownRows);
  const ownIds = new Set(mine.map(e => norm(e && e.id)).filter(Boolean));
  return [...asArr(oldHauls).filter(e => !ownIds.has(norm(e && e.id))), ...mine];
}

/**
 * The company's own row for `key`, as the rows of a SELECT ([] or
 * [{ value }]). Never the unprefixed row, except for the main workspace
 * (above); an answer it is only shown, on a deployment other than production,
 * carries `readThrough: true` so the caller copies nothing from it: no record
 * of its own or table row is written from it (payroll still prices and
 * names from it, as on production).
 */
async function readOwn(sql, companyCode, key) {
  const ownKey = companyCode + ':' + key;
  if (!OLD_KEYS[key] || !isOldRecordsOwner(companyCode)) {
    return sql`SELECT value FROM app_data WHERE key = ${ownKey}`;
  }
  // The main workspace: its own row, the marker's entry for this key, and
  // whether there is an old record to copy, in one read.
  const [st] = await sql`
    SELECT EXISTS (SELECT 1 FROM app_data WHERE key = ${ownKey}) AS has_own,
           (SELECT value FROM app_data WHERE key = ${ownKey}) AS own,
           (SELECT value -> ${key}::text FROM app_data WHERE key = ${copiedKey(companyCode)}) AS mark,
           EXISTS (SELECT 1 FROM app_data WHERE key = ${key} AND jsonb_typeof(value) = ${OLD_KEYS[key]}
                     AND value <> '[]'::jsonb AND value <> '{}'::jsonb) AS old
  `;
  const rows = st && st.has_own ? [{ value: st.own }] : [];
  // Decided already (on production): what it holds now is its own, even an
  // emptied haul list. Or there is no old record to give it.
  if (!st || st.mark != null || !st.old) return rows;
  const own = rows[0] && rows[0].value;
  const isHaulList = OLD_KEYS[key] === 'array';

  if (rows.length && holdsOwn(key, own)) {
    // It holds a record of its own: never written over. On production that
    // is recorded once (and logged), so the old record is not copied in
    // later either, should its haul list ever be emptied.
    if (onProduction()) {
      const marked = await sql`
        INSERT INTO app_data (key, value, updated_at)
        VALUES (${copiedKey(companyCode)}, jsonb_build_object(${key}::text, 'held its own since ' || NOW()::text), NOW())
        ON CONFLICT (key) DO UPDATE SET value = app_data.value || EXCLUDED.value, updated_at = NOW()
          WHERE (app_data.value -> ${key}::text) IS NULL
        RETURNING 1 AS marked
      `;
      if (marked.length) {
        console.log(`[own-records] the main workspace already holds its own ${key}; the old record was not copied (${companyCode}, deployment ${deployment()})`);
      }
    }
    return rows;
  }

  if (!onProduction()) {
    const old = await sql`SELECT value FROM app_data WHERE key = ${key}`;
    const value = old[0] && old[0].value;
    if (!fits(key, value)) return rows;
    console.log(`[own-records] showed ${companyCode} the old ${key} record without copying it (deployment ${deployment()})`);
    // The payroll rows it holds are shown with the old hauls, as the copy
    // on production will hold them.
    const shown = [{ value: isHaulList && Array.isArray(own) ? withPayrollRows(value, own) : value }];
    shown.readThrough = true;
    return shown;
  }

  // One statement: the marker is set first, and the copy is made only by the
  // statement that set it, so a key is copied at most once however often its
  // own row is emptied later, and two reads at once give one row. The copy
  // goes in only where the company has no record of its own (holdsOwn, the
  // same test in SQL, made on the row as it stands then), and a record of
  // its own is never written over; the payroll rows a haul list holds are
  // kept, after the old hauls.
  const copied = isHaulList ? await sql`
    WITH mark AS (
      INSERT INTO app_data (key, value, updated_at)
      VALUES (${copiedKey(companyCode)}, jsonb_build_object(${key}::text, NOW()::text), NOW())
      ON CONFLICT (key) DO UPDATE SET value = app_data.value || EXCLUDED.value, updated_at = NOW()
        WHERE (app_data.value -> ${key}::text) IS NULL
      RETURNING 1 AS marked
    )
    INSERT INTO app_data (key, value, updated_at)
    SELECT ${ownKey}, o.value, NOW() FROM app_data o, mark
    WHERE o.key = ${key} AND jsonb_typeof(o.value) = 'array' AND o.value <> '[]'::jsonb
    ON CONFLICT (key) DO UPDATE SET
      value = CASE WHEN jsonb_typeof(app_data.value) = 'array'
        THEN COALESCE((SELECT jsonb_agg(e ORDER BY i) FROM jsonb_array_elements(EXCLUDED.value) WITH ORDINALITY AS t(e, i)
                       WHERE NOT (app_data.value @> jsonb_build_array(jsonb_build_object('id', e -> 'id')))), '[]'::jsonb)
             || app_data.value
        ELSE EXCLUDED.value END,
      updated_at = NOW()
      WHERE CASE WHEN jsonb_typeof(app_data.value) <> 'array' THEN true
        ELSE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(app_data.value) p
                         WHERE COALESCE(p ->> 'id', '') !~ '^tst-[0-9]+-') END
    RETURNING value
  ` : await sql`
    WITH mark AS (
      INSERT INTO app_data (key, value, updated_at)
      VALUES (${copiedKey(companyCode)}, jsonb_build_object(${key}::text, NOW()::text), NOW())
      ON CONFLICT (key) DO UPDATE SET value = app_data.value || EXCLUDED.value, updated_at = NOW()
        WHERE (app_data.value -> ${key}::text) IS NULL
      RETURNING 1 AS marked
    )
    INSERT INTO app_data (key, value, updated_at)
    SELECT ${ownKey}, o.value, NOW() FROM app_data o, mark
    WHERE o.key = ${key} AND jsonb_typeof(o.value) = 'object' AND o.value <> '{}'::jsonb
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      WHERE jsonb_typeof(app_data.value) <> 'object'
    RETURNING value
  `;
  if (copied.length) {
    console.log(`[own-records] copied the old ${key} record to ${companyCode} once (deployment ${deployment()})`);
    return copied;
  }
  return sql`SELECT value FROM app_data WHERE key = ${ownKey}`;
}

// What a save by the main workspace off production is told when it would
// write a record it is only shown the old one for (see readOwn).
const PREVIEW_REFUSAL = 'Not saved: a preview does not save the main workspace\'s Truck Tracking or '
  + 'Dust Control records until they have been opened once on the live site.';
// The same, as Truck Tracking and the Intercompany page are told it. Both
// pages add "Your edits are kept locally." to every refusal they show, and
// both take up the stored records again at their next minute's refresh,
// which drops the change; so the line says when that is.
const TRUCK_PREVIEW_REFUSAL = PREVIEW_REFUSAL
  + ' Make this change on the live site: this page goes back to the saved records within a minute. Until then:';
// What a Truck Tracking save from another company's tab that still shows the
// old hauls is told (a tab opened before this change): the rest of its save
// was stored. A plain 200 told it "Saved" for edits to those hauls too.
const OLD_HAULS_LEFT_OUT = 'The hauls from before companies were separated that this page still shows were not saved: '
  + 'they belong to the main workspace. Everything else was saved. Reload this page to see only this company\'s own hauls.';

/**
 * Before a save by the main workspace that writes the records `keys`: the
 * refusal detail (a string) when the save would be refused, else null.
 * Off production a key it holds nothing of its own for, with an old record
 * still to be copied to it on production, refuses the save: written there,
 * a row of its own would stop the copy for good. On production the same read
 * makes the copy (or records that it holds its own) before the save, so the
 * save lands on the copy, whichever of a read or a save comes first. Every
 * other company: null, and nothing is read.
 */
async function ownerSaveRefusal(sql, companyCode, keys) {
  if (!isOldRecordsOwner(companyCode)) return null;
  for (const key of keys) {
    if (!OLD_KEYS[key]) continue;
    const rows = await readOwn(sql, companyCode, key);
    if (rows.readThrough) {
      console.warn(`[own-records] refused a save of ${key} by ${companyCode} off production: the old record has not been copied yet (deployment ${deployment()})`);
      return PREVIEW_REFUSAL;
    }
  }
  return null;
}

// ── Saves: keep old items out of a company that does not hold them ─────────

const norm = v => String(v == null ? '' : v).trim();
const nameOf = u => norm(u && typeof u === 'object' ? u.name : u);
const keysOf = v => Object.keys(asObj(v) || {}).map(norm).filter(Boolean);

// Drop from `list` the values (by `valueOf`) that the old list holds and the
// company's own stored values do not.
function dropOldValues(list, valueOf, oldValues, ownValues, dropped, label) {
  if (!Array.isArray(list)) return list;
  const old = new Set(oldValues.filter(Boolean));
  if (!old.size) return list;
  return list.filter(item => {
    const v = valueOf(item);
    if (v && old.has(v) && !ownValues.has(v)) { dropped.push(`${label} ${v}`); return false; }
    return true;
  });
}

function dropOldKeys(map, oldKeys, ownKeys, dropped, label) {
  const obj = asObj(map);
  if (!obj) return map;
  const old = new Set(oldKeys);
  let changed = false;
  const out = {};
  for (const k of Object.keys(obj)) {
    const n = norm(k);
    if (n && old.has(n) && !ownKeys.has(n)) { dropped.push(`${label} ${n}`); changed = true; continue; }
    out[k] = obj[k];
  }
  return changed ? out : map;
}

function logDrops(where, companyCode, droppedIds, droppedValues) {
  if (!droppedIds.length && !droppedValues.length) return;
  const show = a => a.slice(0, 20).join(', ') + (a.length > 20 ? ` and ${a.length - 20} more` : '');
  console.warn(`[own-records] ${where} for ${companyCode}: left out ${droppedIds.length} old item(s)`
    + (droppedIds.length ? ` (${show(droppedIds)})` : '')
    + (droppedValues.length ? ` and ${droppedValues.length} old list value(s) (${show(droppedValues)})` : '')
    + ' saved before companies were separated, which this company does not hold');
}

// A save from a tab that loaded the old record, laid over what is stored
// rather than replacing it. Such a tab never takes up the server's copy
// again (trucking.html's poll skips an answer much smaller than what it
// holds), so what it saves lacks everything colleagues saved since: hauls by
// id, the values of every list, the keys of every map. What it sends wins
// for what it holds; nothing stored is removed by it.
function mergeById(stored, sent) {
  const out = asArr(stored).slice();
  const at = new Map();
  out.forEach((e, i) => { const id = norm(e && e.id); if (id) at.set(id, i); });
  for (const e of asArr(sent)) {
    const id = norm(e && e.id);
    if (id && at.has(id)) out[at.get(id)] = e;
    else { if (id) at.set(id, out.length); out.push(e); }
  }
  return out;
}
function unionValues(stored, sent) {
  const out = asArr(stored).slice();
  const at = new Map();
  out.forEach((v, i) => { const n = nameOf(v); if (n) at.set(n, i); });
  for (const v of asArr(sent)) {
    const n = nameOf(v);
    if (n && at.has(n)) out[at.get(n)] = v;
    else { if (n) at.set(n, out.length); out.push(v); }
  }
  return out;
}
// Key order aside (jsonb keeps its own), are two values the same?
const canon = v => Array.isArray(v) ? v.map(canon)
  : (v && typeof v === 'object') ? Object.keys(v).sort().reduce((o, k) => (o[k] = canon(v[k]), o), {}) : v;
const sameValue = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
// A haul list or the Intercompany billing list as the pages read it: without
// the server's write stamps on its entries (`_c`, `_t`, `_l`, ...:
// lib/injected-stores.js withoutStamps), which no page is sent and so none
// sends back. A save is weighed against what is stored with them aside
// (loaded when weighed: the stores it defines load the write engine).
const bare = (key, v) => require('./injected-stores').withoutStamps(key, v);
// Lists with nothing in them: every list empty, every map empty.
const holdsNothing = v => Array.isArray(v) ? v.length === 0
  : (v && typeof v === 'object') ? Object.values(v).every(holdsNothing)
  : v == null || v === '';

function overStored(stored, sent) {
  const own = asObj(stored);
  const s = asObj(sent);
  if (!own) return sent;
  if (!s) return stored;
  const out = Object.assign({}, own);
  for (const f of Object.keys(s)) {
    // A list left empty (by the filter above) adds nothing the record lacks.
    if (!(f in own) && holdsNothing(s[f])) continue;
    if (Array.isArray(s[f]) && Array.isArray(own[f])) out[f] = unionValues(own[f], s[f]);
    else if (asObj(s[f]) && asObj(own[f])) out[f] = overStored(own[f], s[f]);
    else out[f] = s[f];
  }
  return out;
}

// The old `removed` record (names and units the old company deleted, with
// their numbers and types), less what the company's own record holds.
function dropOldRemoved(sentRemoved, oldRemoved, ownRemoved, dropped) {
  const sent = asObj(sentRemoved);
  const old = asObj(oldRemoved);
  if (!sent || !old) return sentRemoved;
  const own = asObj(ownRemoved) || {};
  const out = {};
  let changed = false;
  for (const f of Object.keys(sent)) {
    const v = sent[f];
    if (Array.isArray(v) && Array.isArray(old[f])) {
      out[f] = dropOldValues(v, nameOf, old[f].map(nameOf), new Set(asArr(own[f]).map(nameOf)), dropped, `removed ${f}`);
    } else if (asObj(v) && asObj(old[f])) {
      out[f] = dropOldKeys(v, keysOf(old[f]), new Set(keysOf(own[f])), dropped, `removed ${f}`);
    } else out[f] = v;
    if (out[f] !== v) changed = true;
  }
  return changed ? out : sentRemoved;
}

/**
 * A Truck Tracking save (PUT /api/truck-division), without the old record's
 * items this company does not already hold. Returns { entries, lists,
 * droppedIds, keepEntries, keepLists }: when the save carried such items,
 * entries and lists are what is stored with the save laid over them
 * (mergeById, overStored), and keepEntries / keepLists say that this leaves
 * the stored copy as it is (or, for a company with none, adds nothing of its
 * own), so nothing is to be written.
 */
async function dropOldTruckItems(sql, companyCode, entries, lists) {
  const unchanged = { entries, lists, droppedIds: [] };
  if (savesUnfiltered(companyCode)) return unchanged;
  const [oldIdRows, oldListRows] = await Promise.all([
    sql`SELECT jsonb_path_query_array(value, '$[*].id') AS ids FROM app_data
        WHERE key = 'fct_truck_division' AND jsonb_typeof(value) = 'array'`,
    sql`SELECT value FROM app_data WHERE key = 'fct_truck_division_lists'`,
  ]);
  const oldIds   = new Set(asArr(oldIdRows[0] && oldIdRows[0].ids).map(norm).filter(Boolean));
  const oldLists = asObj(oldListRows[0] && oldListRows[0].value);
  if (!oldIds.size) return unchanged;

  // Entries by id: an old id the company does not hold is the old record's,
  // never this company's. It holds a copy in its own record, its table, or
  // its own Intercompany billing list (the page rebuilds a haul from there
  // when its row is missing, and saves it: a copy the company has).
  const candidates = [...new Set(asArr(entries).map(e => norm(e && e.id)).filter(id => id && oldIds.has(id)))];
  if (!candidates.length) return unchanged;
  const [ownBlob, ownMirror, ownIc] = await Promise.all([
    sql`SELECT jsonb_path_query_array(value, '$[*].id') AS ids FROM app_data
        WHERE key = ${companyCode + ':fct_truck_division'} AND jsonb_typeof(value) = 'array'`,
    sql`SELECT id FROM truck_division_entries WHERE company_code = ${companyCode} AND id = ANY(${candidates})`,
    sql`SELECT jsonb_path_query_array(value, '$[*] ? (@.source == "trucking").source_id') AS ids FROM app_data
        WHERE key = ${companyCode + ':fct_intercompany_billing_entries'} AND jsonb_typeof(value) = 'array'`,
  ]);
  const ownIds = new Set();
  asArr(ownBlob[0] && ownBlob[0].ids).forEach(id => ownIds.add(norm(id)));
  ownMirror.forEach(r => ownIds.add(norm(r.id)));
  asArr(ownIc[0] && ownIc[0].ids).forEach(id => ownIds.add(norm(id)));
  const drop = new Set(candidates.filter(id => !ownIds.has(id)));
  // Only a save carrying old ids the company does not hold comes from a tab
  // that loaded the old record. Any other is stored as sent: a list that
  // happens to match an old one, or a name put back after it was removed, is
  // the company's own.
  if (!drop.size) return unchanged;
  const keptEntries = asArr(entries).filter(e => !(e && drop.has(norm(e.id))));

  const [storedRows, ownListRows, ddDrivers, ddCustomers, unitRows, oldNames] = await Promise.all([
    sql`SELECT value FROM app_data WHERE key = ${companyCode + ':fct_truck_division'}`,
    sql`SELECT value FROM app_data WHERE key = ${companyCode + ':fct_truck_division_lists'}`,
    sql`SELECT value FROM dropdown_lists WHERE company_code = ${companyCode} AND list_name = 'truck_drivers'`,
    sql`SELECT value FROM dropdown_lists WHERE company_code = ${companyCode} AND list_name = 'truck_customers'`,
    sql`SELECT name FROM truck_division_units WHERE company_code = ${companyCode}`,
    // The names on the old hauls themselves: the page adds a row's driver,
    // customer and unit to its lists when they are missing there.
    sql`SELECT jsonb_path_query_array(value, '$[*].driver') AS drivers,
               jsonb_path_query_array(value, '$[*].customer') AS customers,
               jsonb_path_query_array(value, '$[*].unit') AS units
        FROM app_data WHERE key = 'fct_truck_division' AND jsonb_typeof(value) = 'array'`,
  ]);
  const ownListsRaw = asObj(ownListRows[0] && ownListRows[0].value);
  const own = ownListsRaw || {};
  const onHauls = f => asArr(oldNames[0] && oldNames[0][f]).map(nameOf);

  // Its lists, by value: the old record's names, units and prices it does
  // not hold itself are left out.
  const droppedValues = [];
  let keptLists = lists;
  const sent = asObj(lists);
  if (sent) {
    const oldL = oldLists || {};
    const ownDrivers   = new Set([...asArr(own.drivers).map(norm), ...ddDrivers.map(r => norm(r.value))]);
    const ownCustomers = new Set([...asArr(own.customers).map(norm), ...ddCustomers.map(r => norm(r.value))]);
    const ownUnits     = new Set([...asArr(own.units).map(nameOf), ...unitRows.map(r => norm(r.name))]);
    keptLists = Object.assign({}, sent, {
      drivers:   dropOldValues(sent.drivers,   norm,   [...asArr(oldL.drivers).map(norm), ...onHauls('drivers')],     ownDrivers,   droppedValues, 'driver'),
      customers: dropOldValues(sent.customers, norm,   [...asArr(oldL.customers).map(norm), ...onHauls('customers')], ownCustomers, droppedValues, 'customer'),
      units:     dropOldValues(sent.units,     nameOf, [...asArr(oldL.units).map(nameOf), ...onHauls('units')],       ownUnits,     droppedValues, 'unit'),
    });
    if ('rates' in sent) {
      keptLists.rates = dropOldKeys(sent.rates, [...keysOf(oldL.rates), ...onHauls('customers')], new Set(keysOf(own.rates)), droppedValues, 'rate for');
    }
    if ('removed' in sent) keptLists.removed = dropOldRemoved(sent.removed, oldL.removed, own.removed, droppedValues);
    // The page's other name lists ride in the same record (locations,
    // materials, the sign-ins that are not drivers, the companies whose hauls
    // keep their own name for Intercompany): the same rule, against the
    // company's own stored copy of each.
    const otherLists = Object.keys(oldL).filter(f => !TRUCK_LIST_DONE.includes(f)
      && Array.isArray(oldL[f]) && Array.isArray(sent[f]));
    for (const f of otherLists) {
      const kept = dropOldValues(sent[f], nameOf, oldL[f].map(nameOf), new Set(asArr(own[f]).map(nameOf)), droppedValues, f);
      // A list the company never had stays absent rather than empty: for
      // some (icKeep) absent means "the default", and empty does not.
      if (!kept.length && sent[f].length && !Array.isArray(own[f])) delete keptLists[f];
      else keptLists[f] = kept;
    }
  }
  logDrops('Truck Tracking save', companyCode, [...drop], droppedValues);
  const storedEntries = storedRows[0] ? storedRows[0].value : undefined;
  const outEntries = mergeById(storedEntries, keptEntries);
  const outLists = ownListsRaw ? overStored(ownListsRaw, keptLists) : keptLists;
  return {
    entries: outEntries,
    lists: outLists,
    droppedIds: [...drop],
    // Nothing of its own to write: what is stored stays as it is, and a
    // company with no record of its own gets none made of nothing (a row
    // made here would also stand in for the old record the named owner is
    // to be given on production).
    keepEntries: storedEntries === undefined ? !outEntries.length
      : sameValue(bare('fct_truck_division', outEntries), bare('fct_truck_division', storedEntries)),
    keepLists: ownListsRaw ? sameValue(outLists, ownListsRaw) : holdsNothing(outLists),
  };
}

const TRUCK_LIST_DONE = ['drivers', 'customers', 'units', 'rates', 'removed'];

const IC_BILLING_KEY = 'fct_intercompany_billing_entries';
const isTruckIc = e => Boolean(e) && typeof e === 'object' && !Array.isArray(e)
  && e.source === 'trucking' && norm(e.source_id) !== '';
const IC_HAUL_FIELDS = ['source_id', 'company_id', 'company_name', 'task_number', 'actual_date', 'driver', 'unit',
  'actual_start', 'actual_end', 'total_hours', 'haul_fee', 'total', 'customer', 'customer_real', 'description',
  'division', 'notes'];

/**
 * An Intercompany billing save (PUT /api/data/fct_intercompany_billing_entries),
 * its trucking entries held to what the company holds. trucking.html mirrors
 * every billable haul its tab holds into this list beside each Truck Tracking
 * save, whatever that save was answered, and a haul in a company's own list
 * counts as a copy it holds (dropOldTruckItems above). So:
 *   - Every company but the main workspace on production: an entry for an
 *     old haul it does not hold (in its own record, its table, or this list
 *     as stored) is left out. Else a tab opened before this change wrote the
 *     old hauls into its company's list, and its next save kept them as the
 *     company's own.
 *   - The main workspace off production while its haul list is still to be
 *     copied (its Truck Tracking saves there are refused, ownerSaveRefusal):
 *     a save that adds, removes or changes the haul's part of a trucking
 *     entry is refused the same way (its invoice and payment fields stay
 *     free). Else a haul refused there still reached the live Intercompany
 *     list (previews run against the live database), and a live page rebuilt
 *     the haul from it.
 * Returns null to take the save as sent; { status, body } to refuse it;
 * { same: true, updatedAt } when what is left leaves the stored list as it
 * is; else { value } to store.
 */
async function keepIcTruckEntries(sql, companyCode, sent) {
  if (!Array.isArray(sent) || savesUnfiltered(companyCode)) return null;
  const frozen = isOldRecordsOwner(companyCode)
    && Boolean((await readOwn(sql, companyCode, 'fct_truck_division')).readThrough);
  if (!frozen && !sent.some(isTruckIc)) return null;
  const storedRows = await sql`SELECT value, updated_at FROM app_data WHERE key = ${companyCode + ':' + IC_BILLING_KEY}`;
  const stored = storedRows[0] ? storedRows[0].value : undefined;
  // Weighed without the server's write stamps (payroll's entries carry
  // them, and the Intercompany page is sent none: bare above).
  const storedBare = bare(IC_BILLING_KEY, stored);
  const storedTruck = asArr(storedBare).filter(isTruckIc);

  if (frozen) {
    // What the haul carries into its entry (trucking.html
    // _reconcileTruckingBilling): an entry added or removed, or one of these
    // changed. The Intercompany page's own fields (invoice and payment
    // dates, status) stay free to change.
    const entryKey = e => norm(e.id) || ('source ' + norm(e.source_id));
    const hauled = e => Object.fromEntries(IC_HAUL_FIELDS.map(f => [f, e[f] === undefined ? null : e[f]]));
    const changed = !sameValue(
      Object.fromEntries(sent.filter(isTruckIc).map(e => [entryKey(e), hauled(e)])),
      Object.fromEntries(storedTruck.map(e => [entryKey(e), hauled(e)])));
    if (!changed) return null;
    console.warn(`[own-records] refused an Intercompany billing save by ${companyCode} off production that changes trucking entries: its haul list has not been copied yet (deployment ${deployment()})`);
    return { status: 409, body: { error: 'Not saved on a preview', detail: TRUCK_PREVIEW_REFUSAL } };
  }

  const oldIdRows = await sql`SELECT jsonb_path_query_array(value, '$[*].id') AS ids FROM app_data
      WHERE key = 'fct_truck_division' AND jsonb_typeof(value) = 'array'`;
  const oldIds = new Set(asArr(oldIdRows[0] && oldIdRows[0].ids).map(norm).filter(Boolean));
  if (!oldIds.size) return null;
  const candidates = [...new Set(sent.filter(isTruckIc).map(e => norm(e.source_id)).filter(id => oldIds.has(id)))];
  if (!candidates.length) return null;
  const held = new Set(storedTruck.map(e => norm(e.source_id)));
  const [ownBlob, ownMirror] = await Promise.all([
    sql`SELECT jsonb_path_query_array(value, '$[*].id') AS ids FROM app_data
        WHERE key = ${companyCode + ':fct_truck_division'} AND jsonb_typeof(value) = 'array'`,
    sql`SELECT id FROM truck_division_entries WHERE company_code = ${companyCode} AND id = ANY(${candidates})`,
  ]);
  asArr(ownBlob[0] && ownBlob[0].ids).forEach(id => held.add(norm(id)));
  ownMirror.forEach(r => held.add(norm(r.id)));
  const drop = new Set(candidates.filter(id => !held.has(id)));
  if (!drop.size) return null;
  const out = sent.filter(e => !(isTruckIc(e) && drop.has(norm(e.source_id))));
  logDrops('Intercompany billing save', companyCode, [...drop].map(id => 'haul ' + id), []);
  if (sameValue(bare(IC_BILLING_KEY, out), storedBare === undefined ? [] : storedBare)) {
    return { same: true, updatedAt: storedRows[0] ? storedRows[0].updated_at : null };
  }
  return { value: out };
}

const DUST_VALUE_LISTS = [
  ['employees', 'dust_employees', 'employee'],
  ['materials', 'dust_materials', 'material'],
  ['states',    'dust_states',    'state'],
  ['mu',        'dust_mu',        'MU'],
];

/**
 * A Dust Control settings save (PUT /api/dust-config), its lists without the
 * old record's items this company does not already hold. Returns { lists,
 * droppedIds, keepLists }; keepLists: the save carried only such items and
 * the company has no lists of its own, so there is nothing to write.
 */
async function dropOldDustItems(sql, companyCode, lists) {
  const unchanged = { lists, droppedIds: [] };
  const sent = asObj(lists);
  if (!sent || savesUnfiltered(companyCode)) return unchanged;
  const oldRows = await sql`SELECT value FROM app_data WHERE key = 'dust_lists'`;
  const old = asObj(oldRows[0] && oldRows[0].value);
  if (!old) return unchanged;

  const [ownRows, coRows, eqRows, ddRows] = await Promise.all([
    sql`SELECT value FROM app_data WHERE key = ${companyCode + ':dust_lists'}`,
    sql`SELECT id FROM dust_companies WHERE company_code = ${companyCode}`,
    sql`SELECT id FROM dust_equipment WHERE company_code = ${companyCode}`,
    sql`SELECT list_name, value FROM dropdown_lists WHERE company_code = ${companyCode}
          AND list_name IN ('dust_employees', 'dust_materials', 'dust_states', 'dust_mu')`,
  ]);
  const ownRaw = asObj(ownRows[0] && ownRows[0].value);
  const own = ownRaw || {};
  const idsOf = v => asArr(v).map(x => norm(x && x.id)).filter(Boolean);

  // Customers (with their locations and men), equipment and cost codes by id.
  const droppedIds = [];
  const out = Object.assign({}, sent);
  for (const [field, mirror] of [['companies', coRows], ['equipment', eqRows], ['cost_codes', []]]) {
    const oldIds = new Set(idsOf(old[field]));
    if (!oldIds.size || !Array.isArray(sent[field])) continue;
    const ownIds = new Set([...idsOf(own[field]), ...mirror.map(r => norm(r.id))]);
    out[field] = sent[field].filter(x => {
      const id = norm(x && x.id);
      if (id && oldIds.has(id) && !ownIds.has(id)) { droppedIds.push(`${field} ${id}`); return false; }
      return true;
    });
  }
  // Values, only from a save that carried old ids the company does not hold
  // (as for Truck Tracking above): any other save is stored as sent.
  if (!droppedIds.length) return unchanged;

  const codeOf = c => norm(c && c.code);
  const droppedValues = [];
  for (const [f, listName, label] of DUST_VALUE_LISTS) {
    const ownValues = new Set([...asArr(own[f]).map(norm),
      ...ddRows.filter(r => r.list_name === listName).map(r => norm(r.value))]);
    out[f] = dropOldValues(out[f], norm, asArr(old[f]).map(norm), ownValues, droppedValues, label);
  }
  if ('employee_rates' in sent) {
    out.employee_rates = dropOldKeys(sent.employee_rates, keysOf(old.employee_rates), new Set(keysOf(own.employee_rates)), droppedValues, 'rate for');
  }
  out.cost_codes = dropOldValues(out.cost_codes, codeOf, asArr(old.cost_codes).map(codeOf), new Set(asArr(own.cost_codes).map(codeOf)), droppedValues, 'cost code');
  for (const f of Object.keys(out)) if (!(f in sent)) delete out[f];
  logDrops('Dust Control settings save', companyCode, droppedIds, droppedValues);
  return { lists: out, droppedIds, keepLists: !ownRaw && holdsNothing(out) };
}

// The numeric fields of a profit margin, as { field: number }.
function marginNumbers(pm) {
  const out = {};
  for (const [k, v] of Object.entries(asObj(pm) || {})) {
    if (v == null || v === '' || typeof v === 'boolean') continue;
    const n = Number(v);
    if (Number.isFinite(n)) out[k] = n;
  }
  return out;
}

/**
 * A Dust Control settings save's profit margin, left out when it is the old
 * record's and the company has no margin of its own. dust.html keeps the
 * margin it last loaded in the browser and, when the server sends none,
 * saves that copy back by itself on load: any browser that opened Dust
 * Control for this company while it was shown the old record holds the old
 * margin. Compared on its numbers, every one of them; a margin the company
 * types in differs in at least one. Returns the settings to store.
 */
async function dropOldDustMargin(sql, companyCode, settings, ownSettings) {
  const s = asObj(settings);
  if (!s || !('profit_margin' in s) || savesUnfiltered(companyCode)) return settings;
  const ownPm = asObj(ownSettings) && ownSettings.profit_margin;
  if (ownPm != null) return settings;
  const sentNums = marginNumbers(s.profit_margin);
  if (!Object.keys(sentNums).length) return settings;
  const oldRows = await sql`SELECT value -> 'profit_margin' AS pm FROM app_data WHERE key = 'dust_settings'`;
  const oldNums = marginNumbers(oldRows[0] && oldRows[0].pm);
  const keys = Object.keys(oldNums);
  if (!keys.length || keys.length !== Object.keys(sentNums).length
      || keys.some(k => !(k in sentNums) || Math.abs(sentNums[k] - oldNums[k]) > 1e-9)) return settings;
  const out = Object.assign({}, s);
  delete out.profit_margin;
  console.warn(`[own-records] Dust Control settings save for ${companyCode}: left out the old profit margin`
    + ' saved before companies were separated (a copy the browser kept), which this company does not hold');
  return out;
}

// Which of `ids` another company's mirror rows hold (a Set). A company's own
// key can carry such ids (copied before this change). Its sync leaves those
// rows alone, so they must not count as rows its mirror is missing, or it
// would re-sync on every read; and a reader that serves the mirror serves
// them from the company's own record instead (they never reach its mirror).
async function idsHeldByOthers(sql, table, companyCode, ids) {
  const list = [...new Set(asArr(ids).map(norm).filter(Boolean))];
  if (!list.length) return new Set();
  let rows = [];
  if (table === 'truck_division_entries') {
    rows = await sql`SELECT id FROM truck_division_entries WHERE id = ANY(${list}) AND company_code <> ${companyCode}`;
  } else if (table === 'dust_companies') {
    rows = await sql`SELECT id FROM dust_companies WHERE id = ANY(${list}) AND company_code <> ${companyCode}`;
  } else if (table === 'dust_equipment') {
    rows = await sql`SELECT id FROM dust_equipment WHERE id = ANY(${list}) AND company_code <> ${companyCode}`;
  }
  return new Set(rows.map(r => norm(r.id)));
}

async function heldByOthers(sql, table, companyCode, ids) {
  return (await idsHeldByOthers(sql, table, companyCode, ids)).size;
}

module.exports = {
  readOwn,
  ownerSaveRefusal,
  PREVIEW_REFUSAL,
  TRUCK_PREVIEW_REFUSAL,
  OLD_HAULS_LEFT_OUT,
  keepIcTruckEntries,
  dropOldTruckItems,
  dropOldDustItems,
  dropOldDustMargin,
  heldByOthers,
  idsHeldByOthers,
  isOldRecordsOwner,
  OLD_KEYS,
};
