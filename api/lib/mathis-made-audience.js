'use strict';
/**
 * docs8 D: who may read a file Mathis made, judged by what it was made from.
 *
 * A made file keeps the keys of the records its answer read
 * (api/lib/doc-make.js sourcesOf; mathis_library_docs.made_keys once it is
 * saved). Wherever it goes, the person with the least access there must meet
 * every key (spec 2.5):
 *
 *   readersFor(co, target)          the stand-in readers of a place, built
 *                                   through auth.accessFromRow (a map, never
 *                                   a legacy fallback to Turf)
 *   meetsTarget(sql, keys, target)  { ok, why }: every reader meets every key
 *   targetsMet(sql, authz, keys)    the library's targets (uploadTargets) that
 *                                   stay, each division with the levels that
 *                                   stay, and why each one left off was
 *   readsMade(sql, R, rows)         the made rows a real login may open or
 *                                   list now, its maker included
 *
 * Every key but doc: and lfold: is judged by share.meets as for anyone who is
 * not the owner (owner: false, so the share floor holds). A doc: or lfold:
 * key is met for a stand-in only where that file or folder is out of the
 * trash and its own filing and every folder above it reach the reader: the
 * rows are read in ONE statement, with their folder chains, and judged by the
 * library's own rule (readableNow, chainReadable) — what liveChecks gives a
 * real reader at read time, so the save and every later read agree. lib:,
 * only:, v: and any unknown key are never met by a stand-in, so a file made
 * after a library search, from a job file, or with no keys stays Only me.
 *
 * Nothing here writes. It does not change the share ledger.
 */

const auth = require('./auth');

const shareOf = () => require('./mathis-share');
const libOf = () => require('./mathis-library');

// A stand-in's library scope is read with an id no login has: it owns nothing.
const NOBODY = Number.MAX_SAFE_INTEGER;
const RANK = { sales: 1, basic: 2, full: 3 };
const LEVELS = ['sales', 'basic', 'full'];
// The role a stand-in holds for a library level in a division: sales exists
// only in Turf and Paving (auth.SALES_DIVISIONS); anywhere else "everyone" is
// a level 1 login, since sales there is no access.
const ROLE_FOR = { basic: 'level1', full: 'level3' };

const isStr = v => typeof v === 'string' && v.length > 0;
const idOf = v => (/^[0-9]{1,15}$/.test(String(v)) ? Number(v) : null);
const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const isMarker = key => {
  const M = shareOf().MARKERS;
  return key.startsWith(M.inhref) || key.startsWith(M.ver);
};

/** A made file's keys as stored, [{ key, detail }], or null when they cannot be read (fail closed). */
function keysOf(v) {
  let k = v;
  if (typeof k === 'string') { try { k = JSON.parse(k); } catch { return null; } }
  if (!Array.isArray(k)) return null;
  const out = [];
  for (const x of k) {
    const one = typeof x === 'string' ? { key: x } : x;
    if (!one || typeof one !== 'object' || !isStr(one.key)) return null;
    out.push({ key: one.key, detail: one.detail && typeof one.detail === 'object' && !Array.isArray(one.detail) ? one.detail : {} });
  }
  return out;
}

/** The keys judged as access: the markers are never judged (as ownerMeetsKeys leaves them out). */
const judged = list => (list || []).filter(k => !isMarker(k.key));

// ── The stand-in readers ────────────────────────────────────────────────────

/** A login holding exactly `roles` (division → stored level) in `companyCode`, and nothing else. */
function standIn(companyCode, roles) {
  return Object.assign(auth.accessFromRow({ division_roles: roles, role: 'level1', is_platform_admin: false }),
    { userId: null, companyCode: String(companyCode || '').toUpperCase(), username: '' });
}

/** The stored role of the least-entitled reader of a library level in `division`. */
function roleAt(division, level) {
  if (level === 'sales') return auth.SALES_DIVISIONS.includes(division) ? 'sales' : 'level1';
  return ROLE_FOR[level] || null;
}

/**
 * The least-entitled readers of a place, or null for Only me (nobody else
 * reads it, so nobody else is judged):
 *   { place: 'documents', division }          everyone who opens that
 *        division's Documents: sales in Turf and Paving, level 1 elsewhere
 *   { place: 'po', division }                 that reader, and central
 *        purchasing, which reads an order's files without holding the
 *        division; an order in the General list: purchasing alone
 *   { filings: [{ visibility, division, minLevel }] }   a library filing and
 *        every folder above it: one reader holding each division filing's
 *        level; any private filing is Only me; a company filing adds nothing,
 *        so filings of the company alone leave a reader of no division
 *   { visibility, division, minLevel }        one library filing
 * A reader holding less than every real reader is judged, never more.
 */
function readersFor(companyCode, target) {
  const t = target || {};
  const co = companyCode || t.companyCode;
  if (t.place === 'documents') return [standIn(co, { [t.division]: roleAt(t.division, 'sales') })];
  if (t.place === 'po') {
    const purchasing = standIn(co, { [auth.PO_GENERAL_DIVISION]: 'level1' });
    if (t.division === auth.PO_GENERAL_DIVISION) return [purchasing];
    return [standIn(co, { [t.division]: roleAt(t.division, 'sales') }), purchasing];
  }
  const filings = Array.isArray(t.filings) ? t.filings : [t];
  const roles = {};
  for (const f of filings) {
    if (!f || f.visibility === 'private') return null;
    if (f.visibility !== 'division') continue;
    const d = f.division;
    const role = roleAt(d, f.minLevel || 'basic');
    if (!d || !role) return [];
    const cur = roles[d];
    // Two filings of one division on a chain: the higher level of the two.
    if (!cur || roleRank(role) > roleRank(cur)) roles[d] = role;
  }
  return [standIn(co, roles)];
}
const roleRank = r => ({ sales: 1, level1: 2, level2: 3, level3: 4, admin: 5 }[r] || 0);

// ── Judging ─────────────────────────────────────────────────────────────────

/**
 * The library rows a list of keys names (doc: and lfold:), read in ONE
 * statement with their folder chains: documents out of the trash, folders.
 * No statement when no key names one. → { docs: Map, folders: Map }
 */
async function liveRows(sql, companyCode, list) {
  const docs = new Set(), folders = new Set();
  for (const k of list) {
    const p = k.key.split(':');
    const id = p.length === 2 ? idOf(p[1]) : null;
    if (id == null) continue;
    if (p[0] === 'doc') docs.add(id);
    else if (p[0] === 'lfold') folders.add(id);
  }
  const out = { docs: new Map(), folders: new Map() };
  if (!docs.size && !folders.size) return out;
  const L = libOf();
  const { F, run } = L._plans;
  const co = String(companyCode || '').toUpperCase();
  const rows = (await run(sql, F`SELECT 'doc' AS src, d.id, d.company_code, d.owner_id, d.visibility, d.division, d.min_level,
      d.folder_id, d.status, d.kind, d.deleted_at, d.title, ${L._plans.DOC_CHAIN}
    FROM mathis_library_docs d
    WHERE d.company_code = ${co} AND d.id = ANY(${[...docs]}::bigint[]) AND d.deleted_at IS NULL
    UNION ALL
    SELECT 'folder' AS src, f.id, f.company_code, f.owner_id, f.visibility, f.division, f.min_level,
      f.id, NULL::text, NULL::text, NULL::timestamptz, NULL::text, ${L._plans.folderChainOf('f.id', 'f.company_code')} AS folder_chain
    FROM mathis_library_folders f
    WHERE f.company_code = ${co} AND f.id = ANY(${[...folders]}::bigint[])`)) || [];
  for (const r of rows) (r.src === 'doc' ? out.docs : out.folders).set(Number(r.id), r);
  return out;
}

/** The library scope a stand-in would have (libraryScope, under an id no login has), or null. */
function scopeOf(R) {
  return libOf().libraryScope(Object.assign({}, R, { userId: NOBODY }));
}

/** Does stand-in R read that document or folder, as the rows were read? */
function standInReads(R, live, kind, id) {
  const L = libOf();
  const s = scopeOf(R);
  if (!s || id == null) return false;
  if (kind === 'doc') {
    const row = live.docs.get(id);
    return Boolean(row) && L._plans.readableNow(s, row);
  }
  const f = live.folders.get(id);
  return Boolean(f) && L._made.chainReadable(s, f.folder_chain, id);
}

/** Does stand-in R meet one key? */
function readerMeets(k, R, live) {
  const p = k.key.split(':');
  if (p[0] === 'doc' || p[0] === 'lfold') return p.length === 2 && standInReads(R, live, p[0], idOf(p[1]));
  return shareOf().meets(k, R, { owner: false });
}

const WHY = {
  company: 'no file Mathis made can be shared with the whole company yet.',
  lib: 'it was made from a library search, which only you were shown.',
  job: 'it was made from a job file, which only you were shown.',
  only: 'only you were shown some of what it was made from.',
  unknown: 'what it was made from cannot be judged for anyone else.',
  doc: 'it was made from a library file that not everyone there can open.',
  folder: 'it was made from a library folder that not everyone there can open.',
};

/** The division a key names, or null ('*' and the purchase-order area included as they are). */
function keyDivision(key) {
  const p = key.split(':');
  switch (p[0]) {
    case 'q': return p.length === 4 && p[2] !== '*' ? p[2] : null;
    case 'n': case 'nn': case 'pod': return p[1] || null;
    case 'tab': case 'tier': case 'x': return p[1] || null;
    case 'f': return p[1] === 'executive' || p[1] === 'purchase_orders' ? p[1] : (p[1] || null);
    case 'card': return p[2] || null;
    case 'v': return p[1] || null;
    default: return null;
  }
}

/** Who a stand-in is, in a refusal's words: "sales logins", "levels 1 and 2". */
function readerWords(R, division) {
  const role = R.divisionRoles && R.divisionRoles[division];
  if (role === 'sales') return 'sales logins';
  if (role === 'level1' || role === 'level2') return 'levels 1 and 2';
  return 'some of them';
}

/**
 * Why stand-in R does not meet key k, in words (lower case, ending in a
 * full stop). `asker`: the login asking; a file of their own that only they
 * can open is named to them, so they know what to share first.
 */
function whyOf(k, R, live, { asker, place } = {}) {
  const L = libOf();
  const p = k.key.split(':');
  if (p[0] === 'doc') {
    const row = live.docs.get(idOf(p[1]));
    const mine = row && asker && asker.userId != null && Number(row.owner_id) === Number(asker.userId) && row.visibility === 'private';
    if (mine) {
      const title = String(row.title || 'a file').replace(/\s+/g, ' ').trim().slice(0, 120);
      return `it was made from "${title}", which only you can open. Share that file with ${place || 'them'} first.`;
    }
    return WHY.doc;
  }
  if (p[0] === 'lfold') return WHY.folder;
  if (p[0] === 'lib') return WHY.lib;
  if (p[0] === 'v') return WHY.job;
  if (p[0] === 'only') return WHY.only;
  const d = keyDivision(k.key);
  if (!d) return WHY.unknown;
  if (!(R.allowedDivisions || []).includes(d)) return `it holds ${L.DIVISION_NAMES[d] || d} records.`;
  const figures = ['q', 'f', 'x', 'tier'].includes(p[0]) ? 'figures' : 'records';
  return `it holds ${figures} ${readerWords(R, d)} are not shown.`;
}

/** Every reader meets every key: { ok, why }. No key to judge is never met (fail closed). */
function judge(list, readers, live, opts) {
  if (readers === null) return { ok: true, why: null };
  const keys = judged(list);
  if (!keys.length || !readers.length) return { ok: false, why: WHY.unknown };
  for (const R of readers) {
    for (const k of keys) {
      if (!readerMeets(k, R, live)) return { ok: false, why: whyOf(k, R, live, opts) };
    }
  }
  return { ok: true, why: null };
}

/** Whether a set of filings reaches the company and no division (a made file never goes there yet, D-6). */
const companyOnly = filings => filings.some(f => f && f.visibility === 'company')
  && !filings.some(f => f && (f.visibility === 'division' || f.visibility === 'private'));

/**
 * meetsTarget(sql, keys, target): may a made file with these keys go to
 * `target` (readersFor's shapes, with companyCode)? → { ok, why }.
 * opts.asker: the login asking (only to name their own file in `why`);
 * opts.place: the place's name in `why`.
 */
async function meetsTarget(sql, keys, target, opts = {}) {
  const list = keysOf(keys);
  const t = target || {};
  const filings = Array.isArray(t.filings) ? t.filings : (t.place ? [] : [t]);
  if (!t.place && filings.some(f => f && f.visibility === 'private')) return { ok: true, why: null };
  if (!list) return { ok: false, why: WHY.unknown };
  if (!t.place && companyOnly(filings)) return { ok: false, why: WHY.company };
  const readers = readersFor(t.companyCode, t);
  const live = await liveRows(sql, t.companyCode, judged(list));
  return judge(list, readers, live, opts);
}

/** A level's place in words, short: "level 3", "level 1", "everyone". */
const LEVEL_SHORT = { sales: 'everyone', basic: 'level 1', full: 'level 3' };

/**
 * The library's targets for this login (uploadTargets), narrowed by a made
 * file's keys: Only me always; a division only where its readers at some
 * level up to the asker's own meet every key, with `levels` the levels that
 * stay; the company never (D-6). Each target left off, or kept only from a
 * higher level, carries why in words.
 * → { targets: [{ visibility, division, name, maxLevel, levels }], leftOff: [{ visibility, division, name, why, words, from }] }
 */
async function targetsMet(sql, authz, keys) {
  const L = libOf();
  const s = L.libraryScope(authz);
  if (!s) return { targets: [], leftOff: [] };
  const list = keysOf(keys);
  const live = list ? await liveRows(sql, s.companyCode, judged(list)) : { docs: new Map(), folders: new Map() };
  const targets = [];
  const leftOff = [];
  for (const t of L.uploadTargets(authz)) {
    if (t.visibility === 'private') { targets.push(Object.assign({}, t, { levels: null })); continue; }
    if (t.visibility === 'company') {
      leftOff.push({ visibility: 'company', division: null, name: t.name, why: WHY.company, from: null, words: `${t.name}: ${cap(WHY.company)}` });
      continue;
    }
    const ok = [];
    let why = null;
    for (const l of LEVELS.filter(x => RANK[x] <= RANK[t.maxLevel])) {
      const v = list ? judge(list, readersFor(s.companyCode, { visibility: 'division', division: t.division, minLevel: l }), live,
        { asker: authz, place: t.name }) : { ok: false, why: WHY.unknown };
      if (v.ok) ok.push(l);
      else if (!ok.length) why = v.why;
    }
    if (!ok.length) {
      leftOff.push({ visibility: 'division', division: t.division, name: t.name, why, from: null, words: `${t.name}: ${cap(why)}` });
      continue;
    }
    targets.push(Object.assign({}, t, { levels: ok }));
    // Kept only from a higher level than the lowest the login could share at.
    const lowest = LEVELS.find(x => RANK[x] <= RANK[t.maxLevel]);
    if (ok[0] !== lowest && why) {
      leftOff.push({ visibility: 'division', division: t.division, name: t.name, why, from: ok[0],
        words: `Shared with ${t.name} from ${LEVEL_SHORT[ok[0]]} only: ${why}` });
    }
  }
  return { targets, leftOff };
}

/**
 * The made rows a real login R may open or list now (a Set of ids). A row
 * of no made file is not judged here (the caller passes it untouched). A
 * made row with no keys recorded (made_from_tier alone) is its maker's only.
 * Its maker is judged as ownerMeetsKeys judges them (the live checks in
 * owner mode, so a source deleted since still counts); anyone else by
 * meets as a reader who is not the owner, with ONE liveChecks for the batch.
 */
async function readsMade(sql, R, rows) {
  const S = shareOf();
  const out = new Set();
  if (!R || R.userId == null) return out;
  const msg = keys => ({ sourcesRecorded: true, keys: keys.map(k => ({ ref: 'k', key: k.key, detail: k.detail }))
    .concat([{ ref: 'ver', key: `${S.MARKERS.ver}${S.LEDGER_VERSION}`, detail: {} }]) });
  const own = [], others = [];
  for (const r of rows || []) {
    if (!r || (r.made_keys == null && r.made_from_tier == null)) continue;
    const id = Number(r.id);
    const mine = Number(r.owner_id) === Number(R.userId);
    if (r.made_keys == null) { if (mine) out.add(id); continue; }
    const keys = keysOf(r.made_keys);
    const list = keys ? judged(keys) : [];
    if (!list.length) continue;
    (mine ? own : others).push({ id, list });
  }
  for (const [group, owner] of [[own, true], [others, false]]) {
    if (!group.length) continue;
    const live = await S.liveChecks(sql, R, group.map(g => msg(g.list)), { owner });
    for (const g of group) if (g.list.every(k => S.meets(k, R, { owner, live }))) out.add(g.id);
  }
  return out;
}

/** The library's refusal of a filing its keys refuse (D2). */
const madeRefused = why => `Mathis made this file from records that some of those readers are not shown, so it cannot be filed for them: ${why}`;

module.exports = {
  LEVELS, WHY, LEVEL_SHORT,
  keysOf, standIn, roleAt, readersFor, meetsTarget, targetsMet, readsMade, madeRefused,
  _test: { liveRows, judge, whyOf, keyDivision, scopeOf, NOBODY },
};
