'use strict';
/**
 * docs8 E: tagging people on a library file. A tag is a pointer, never a
 * grant: it puts a file on someone's "Shared with me" list and nothing else.
 *
 *   tagPeople(sql, authz, docId, people, note)   the tags a confirmed card stores
 *   untag(sql, authz, docId, { userIds, tagIds, manages })
 *                                                  tombstones (removed_at, removed_by)
 *   restoreTags(sql, authz, docId, tagIds, userIds) a removal's Undo
 *   attempted(sql, row, ref)                      did a change card's attempt reach the store?
 *   untagUndo(sql, authz, docId)                  the drawer's "Removed. Undo"
 *   taggedList / taggedCount                      Shared with me, and its unseen count
 *   markSeen(sql, authz, docId)                   opened, downloaded or read
 *   tagStatus(sql, authz, docId)                  "Opened" / "Not yet", to a manager
 *   tagStatusMine(sql, authz)                     the same for every file it tagged people on (F2's drawer)
 *   lookUp, rosterLinks, opensFor                 the card's picker and its checks
 *
 * Every read still runs the library's own rule for the person reading
 * (readableFilter and the folder chain read with the row, ./mathis-library.js),
 * and for a file Mathis made, its keys against their access now
 * (./mathis-made-audience.js readsMade). Nothing here changes that rule: a tag
 * on a file someone cannot open shows them nothing, not even its title, and
 * is not counted. The list and the count are one function (taggedRows), so
 * the two can never disagree.
 *
 * A tagged person read as a reader is { ...accessFromRow(their row), userId,
 * companyCode, username }: the access the account holds now, in the shape a
 * sign-in carries. Bare access (no userId, no company) has no library at all.
 *
 * Company only: a person is a login of the asker's own company with a Mathis
 * library, never the asker. The inserting statement checks the company and
 * the asker itself, so a call with another company's id stores nothing.
 */

const auth = require('./auth');

const lib = () => require('./mathis-library');
const rosterOf = () => require('./roster');
const shareOf = () => require('./mathis-share');

const TAGS_PER_CARD = 25;
const TAGS_PER_FILE = 50;
const TAG_CHANGES_PER_HOUR = 30;
const LOOKUPS_PER_DAY = 200;
const PREFIX_MIN = 3;
const MATCHES_MAX = 8;
const NOTE_MAX = 300;
// The newest tags a Shared with me list reads (its count is of the same rows).
const LIST_MAX = 500;
const UNDO_MS = 24 * 3600 * 1000;

const NO_SUCH_PERSON = 'No such person in your company.';
const noLibraryOf = name => `${name} has no Mathis library.`;
const ONLY_OPENERS = 'Only people who can already open it will see it.';
const TOO_MANY_CHANGES = `A login can tag at most ${TAG_CHANGES_PER_HOUR} people an hour. Try again in a little while.`;
const TOO_MANY_ON_FILE = `A file can have at most ${TAGS_PER_FILE} people tagged on it.`;
const TOO_MANY_ON_CARD = `A card can tag at most ${TAGS_PER_CARD} people.`;
const TOO_MANY_LOOKUPS = `You have looked up ${LOOKUPS_PER_DAY} names today. Try again tomorrow.`;
const SHORT_NAME = `Type at least ${PREFIX_MIN} letters of their username.`;
const NOT_OPEN = 'That file is no longer one you can open.';
const TAKEN_OFF = 'It was taken off your list by the person who shared it or someone who manages the file, so there is nothing to put back.';
const NO_DOC = 'No such document.';

const TIER_RANK = { sales: 1, basic: 2, full: 3 };
const atLeast = (have, need) => Boolean(have) && Boolean(TIER_RANK[need]) && TIER_RANK[have] >= TIER_RANK[need];
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);
const txt = v => (v == null ? '' : String(v));
const toId = v => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const coOf = authz => String(authz.companyCode).toUpperCase();

// What a login's access is made of, as one value: a person read when the card
// is made and stored at Confirm only while it is still the same.
const ACCESS_PRINT = "md5(concat_ws('|', coalesce(u.division_roles::text, ''), coalesce(u.divisions::text, ''), coalesce(u.role, ''), "
  + "coalesce(u.is_platform_admin, false)::text, coalesce(c.allowed_divisions::text, '')))";

/** A login's row as a reader: its access now, in a sign-in's shape. */
function readerOf(row, companyCode) {
  return Object.assign(auth.accessFromRow(row), {
    userId: Number(row.id), companyCode: String(companyCode).toUpperCase(), username: txt(row.username),
  });
}

/*
 * A note in a conversation that read plans: every dollar amount out (doc-make's
 * scrubMoney), and also the ways a figure is written that it leaves: a sign
 * after the number ("1,200$", "1200 $") and a number with a size word or
 * letter ("45k", "3.5M", "1.2 million"), unless a unit of measure follows
 * ("50k sq ft", "45k tons"). Stricter than a figure needs, never looser.
 */
const PRICE_OUT = '[price left out]';
// What scrubMoney leaves of "1,200$": the number before the sign it took out.
const LEFT_BEFORE_RE = /\d[\d,]*(?:\.\d+)?\s*(?:[kK]|M{1,2}|million|billion|thousand)?\s*\[price left out\]/g;
const SIZE_UNIT = '(?:sq|sf|lf|cy|cf|sy|ft|feet|foot|yds?|yards?|in|inch(?:es)?|mi|miles?|tons?|lbs?|pounds?|gal|gallons?|acres?|psi|ksi|kips?|loads?|units?|hrs?|hours?|days?|square|cubic|linear)';
const SIZE_RE = new RegExp(`(?<![\\w.,])\\d[\\d,]*(?:\\.\\d+)?\\s?(?:[kK]|M{1,2}|(?:million|billion|thousand)s?)\\b(?!\\s*${SIZE_UNIT}\\b)`, 'gi');
function scrubNote(v) {
  return require('./doc-make').scrubMoney(String(v == null ? '' : v))
    .replace(LEFT_BEFORE_RE, PRICE_OUT)
    // "3.5M", "1.2 million": a size word or letter; "2.5 mm" or "100 m" (lower case) is a length.
    .replace(SIZE_RE, m => (/^\d[\d,]*(?:\.\d+)?\s?m{1,2}$/.test(m) ? m : PRICE_OUT));
}

/** A typed note: plain text, control characters out, at most NOTE_MAX. → string | null (too long). */
function cleanNote(v) {
  const t = txt(v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/g, ' ').replace(/[ \t]+/g, ' ').trim();
  return t.length > NOTE_MAX ? null : t;
}

// ── People ──────────────────────────────────────────────────────────────────

/**
 * Logins of the asker's company, never the asker, by id, with their access
 * and its print. → rows (id, username, …, access_print).
 */
async function peopleRows(sql, authz, ids) {
  const L = lib();
  const { F, run, raw } = L._plans;
  const list = [...new Set((ids || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  if (!list.length) return [];
  return rowsOf(await run(sql, F`SELECT u.id, u.username, u.company_code, u.division_roles, u.divisions, u.role, u.is_platform_admin,
           c.allowed_divisions, ${raw(ACCESS_PRINT)} AS access_print
      FROM users u JOIN companies c ON c.code = u.company_code
     WHERE u.company_code = ${coOf(authz)} AND u.id = ANY(${list}::int[]) AND u.id <> ${Number(authz.userId)}
     ORDER BY lower(u.username), u.id`));
}

/**
 * The logins each typed name may be, by username: the one it names exactly,
 * else (at least PREFIX_MIN characters) those it starts, at most
 * MATCHES_MAX + 1 (one more says there were more). Never the asker, never
 * another company's. Every name counts against the day's LOOKUPS_PER_DAY,
 * in the same statement that checks it.
 * → { refused } | { byName: Map(name → rows) }
 */
async function lookUp(sql, authz, names) {
  const L = lib();
  const { F, run, raw } = L._plans;
  const want = [...new Set((names || []).map(n => txt(n).trim().replace(/^@/, '')).filter(Boolean))];
  const byName = new Map(want.map(n => [n, []]));
  if (!want.length) return { byName };
  const co = coOf(authz);
  const me = Number(authz.userId);
  const lower = want.map(n => n.toLowerCase());
  const likes = lower.map(n => L.likeEscape(n));
  const rows = rowsOf(await run(sql, F`WITH counted AS (
        INSERT INTO mathis_usage (company_code, user_id, day, turns, tag_lookups)
        SELECT ${co}::text, ${me}::int, CURRENT_DATE, 0, ${want.length}::int WHERE ${want.length}::int <= ${LOOKUPS_PER_DAY}::int
        ON CONFLICT (company_code, user_id, day) DO UPDATE SET tag_lookups = mathis_usage.tag_lookups + EXCLUDED.tag_lookups
         WHERE mathis_usage.tag_lookups + EXCLUDED.tag_lookups <= ${LOOKUPS_PER_DAY}::int
        RETURNING tag_lookups
      ), want AS (
        SELECT w.name, w.lk, w.ord FROM unnest(${lower}::text[], ${likes}::text[]) WITH ORDINALITY AS w(name, lk, ord)
      ), hits AS (
        SELECT want.ord, u.id, u.username, u.division_roles, u.divisions, u.role, u.is_platform_admin, c.allowed_divisions,
               ${raw(ACCESS_PRINT)} AS access_print,
               row_number() OVER (PARTITION BY want.ord ORDER BY (lower(u.username) = want.name) DESC, lower(u.username), u.id) AS n
          FROM want
          JOIN users u ON u.company_code = ${co} AND u.id <> ${me}
           AND (lower(u.username) = want.name OR (length(want.name) >= ${PREFIX_MIN}::int AND lower(u.username) LIKE want.lk || '%'))
          JOIN companies c ON c.code = u.company_code
         WHERE EXISTS (SELECT 1 FROM counted)
      )
      SELECT (SELECT count(*) FROM counted)::int AS counted,
             COALESCE((SELECT json_agg(json_build_object('ord', h.ord, 'id', h.id, 'username', h.username, 'division_roles', h.division_roles,
                 'divisions', h.divisions, 'role', h.role, 'is_platform_admin', h.is_platform_admin, 'allowed_divisions', h.allowed_divisions,
                 'access_print', h.access_print) ORDER BY h.ord, h.n)
               FROM hits h WHERE h.n <= ${MATCHES_MAX + 1}::int), '[]'::json)::text AS hits`));
  const r = rows[0] || {};
  if (!Number(r.counted)) return { refused: TOO_MANY_LOOKUPS };
  let hits = [];
  try { hits = JSON.parse(r.hits || '[]'); } catch { hits = []; }
  for (const h of hits) {
    const name = want[Number(h.ord) - 1];
    if (name != null) byName.get(name).push(h);
  }
  return { byName };
}

// Which division's crew list a roster row comes from (api/lib/roster.js's sources).
const ROSTER_DIVISION = { employees: 'turf', paving: 'paving', kiewit: 'kiewit', mansio: 'mansio', quarry: 'quarry' };

/**
 * The crew names an admin linked to logins (roster.js readLoginLinks), for an
 * asker whose level shows that crew list's division (SHARE_FLOOR's employees
 * floor: level 1 and up; sales sees none). A link to someone no longer on
 * the roster is no link. → Map(lowercased login → the person's name).
 */
async function rosterLinks(sql, s) {
  const out = new Map();
  if (!s) return out;
  const floor = (shareOf().SHARE_FLOOR.datasets || {}).employees || 'basic';
  const held = new Set(Object.keys(s.tiers || {}).filter(d => atLeast(s.tiers[d], floor)));
  if (!held.size) return out;
  const R = rosterOf();
  let links, people;
  try {
    links = await R.readLoginLinks(sql, s.companyCode);
    people = await R.readEmployeeRoster(sql, s.companyCode);
  } catch (err) {
    console.error('[mathis-tags] the roster links could not be read:', err.message);
    return out;
  }
  const byName = new Map((people || []).map(p => [txt(p.name).toLowerCase(), p]));
  for (const [login, a] of Object.entries(links || {})) {
    const p = a && a.person ? byName.get(txt(a.person).toLowerCase()) : null;
    if (!p) continue;
    const d = ROSTER_DIVISION[p.source];
    if (d && held.has(d)) out.set(txt(login).toLowerCase(), p.name);
  }
  return out;
}

/** Logins of the asker's company by username (a roster link's), never the asker. */
async function rowsByUsername(sql, authz, usernames) {
  const L = lib();
  const { F, run, raw } = L._plans;
  const list = [...new Set((usernames || []).map(u => txt(u).toLowerCase()).filter(Boolean))];
  if (!list.length) return [];
  return rowsOf(await run(sql, F`SELECT u.id, u.username, u.division_roles, u.divisions, u.role, u.is_platform_admin, c.allowed_divisions,
           ${raw(ACCESS_PRINT)} AS access_print
      FROM users u JOIN companies c ON c.code = u.company_code
     WHERE u.company_code = ${coOf(authz)} AND lower(u.username) = ANY(${list}::text[]) AND u.id <> ${Number(authz.userId)}
     ORDER BY lower(u.username), u.id`));
}

// ── Who can open the file ───────────────────────────────────────────────────

/** The file's own sharing, in the drawer's words (LEVEL_WORDS). */
function sharingWords(row, s) {
  const L = lib();
  const lvl = L.LEVEL_WORDS[row.min_level || row.minLevel] || '';
  if (row.visibility === 'private') return s && Number(row.owner_id) === s.userId ? 'Only you' : 'private to its owner';
  if (row.visibility === 'division') return `${L.DIVISION_NAMES[row.division] || row.division}${lvl ? `, ${lvl}` : ''}`;
  if (row.visibility === 'company') return `the whole company${lvl ? `, ${lvl}` : ''}`;
  return 'its current filing';
}

/** The line a manager is shown for someone who cannot open the file. */
function cantOpenLine(username, why, row, s) {
  if (why === 'made') return `${username} can't open this file: it was made from records their level does not show.`;
  if (why === 'folder') return `${username} can't open this file at its current sharing (${sharingWords(row, s)}; its folder is narrower).`;
  return `${username} can't open this file at its current sharing (${sharingWords(row, s)}).`;
}

/**
 * Whether each person can open the file now, by the library's rule over the
 * row and the folder chain read with it (readableNow), and for a file Mathis
 * made by its keys against their access now (madeSeen). `row` is the asker's
 * read of the file (DOC_COLS with its folder_chain).
 * → Map(id → { ok, why: 'nolib'|'filing'|'folder'|'made' })
 */
async function opensFor(sql, row, people, companyCode) {
  const L = lib();
  const out = new Map();
  for (const p of people || []) {
    const R = readerOf(p, companyCode);
    const s = L.libraryScope(R);
    if (!s) { out.set(Number(p.id), { ok: false, why: 'nolib' }); continue; }
    if (!L._plans.readableNow(s, row)) {
      const own = L._plans.readableNow(s, Object.assign({}, row, { folder_id: null }));
      out.set(Number(p.id), { ok: false, why: own ? 'folder' : 'filing' });
      continue;
    }
    if (L._made.isMadeRow(row) && !(await L._made.madeSeen(sql, R, [row])).length) {
      out.set(Number(p.id), { ok: false, why: 'made' });
      continue;
    }
    out.set(Number(p.id), { ok: true });
  }
  return out;
}

/** The file as this login may read it now (the read rule, then a made file's keys), with its scope. */
async function readFile(sql, authz, docId) {
  const L = lib();
  const s0 = L.libraryScope(authz);
  const id = toId(docId);
  if (!s0 || !id) return { s: null, row: null };
  const s = await L.withFolders(sql, s0);
  const row = await L._made.madeRow(sql, authz, await L._plans.readableRow(sql, s, id));
  return { s, row };
}

// ── The store ───────────────────────────────────────────────────────────────

// The file's lock, then the login's: every writer here takes them in this order.
const lockFile = (sql, co, docId) => sql`SELECT pg_advisory_xact_lock(hashtext(${`mathis-tags-file:${co}:${docId}`})) IS NULL AS n`;
const lockUser = (sql, co, uid) => sql`SELECT pg_advisory_xact_lock(hashtext(${`mathis-tags-user:${co}:${uid}`})) IS NULL AS n`;

/*
 * The hour's limit counts what a login asked for, never what was stored, from
 * its own ledger (mathis_tag_changes), one row an attempt that passed, written
 * in the statement that checks it:
 *   - a tag counts the people it stores, or, for a tagger who is not told who
 *     could open the file, everyone the card named (stored or not), so no
 *     later card's answer can turn on who among them could open it;
 *   - a put-back (a removal's Undo) counts the same way;
 *   - taking tags off counts nothing and is never refused: a card's Undo
 *     right after a mistake always works, and so does a person tidying their
 *     own Shared with me list. Taking off and putting back again counts each
 *     put-back, so the two cannot repeat past the limit.
 * A change card's attempt carries its ref, so a card cut off after its
 * change was saved reads as done whatever was stored (attempted).
 */
const hourCount = (F, co, me) => F`(SELECT COALESCE(sum(c.counted), 0) FROM mathis_tag_changes c
     WHERE c.company_code = ${co} AND c.user_id = ${me} AND c.created_at > NOW() - interval '1 hour')`;
// Each login's own rows older than a week go as it writes new ones.
const pruneOld = (F, co, me) => F`DELETE FROM mathis_tag_changes WHERE company_code = ${co} AND user_id = ${me} AND created_at < NOW() - interval '7 days' RETURNING 1`;
const refText = ref => (ref == null || ref === '' ? null : String(ref).slice(0, 120));

/**
 * Tag people on a file, in one statement under the file's and the tagger's
 * locks: only logins of this company, never the tagger, whose access is
 * still the print the card read; not those already tagged; never past
 * TAGS_PER_FILE live tags on the file or TAG_CHANGES_PER_HOUR in the
 * tagger's hour (then nothing is stored). The caller has already checked
 * that each can open the file; a trashed file takes no tag.
 * people: [{ id, print }]
 * `asked`: how many people the card named, for a tagger who is not told who
 * could open it. The hour counts that many, stored or not, and the file's
 * limit stores nothing past it without a refusal, so whether this card or
 * any later one is refused never turns on who among them can open the file.
 * `ref`: the change card's attempt (attempted).
 * → { made: [{ tagId, userId }], stale: [userId] } | { refused }
 */
async function tagPeople(sql, authz, docId, people, note, { asked, ref } = {}) {
  const L = lib();
  const { F, run, raw } = L._plans;
  const co = coOf(authz);
  const me = Number(authz.userId);
  const doc = toId(docId);
  const list = (people || []).filter(p => p && toId(p.id));
  if (!doc) return { refused: NOT_OPEN };
  const blind = Number.isSafeInteger(Number(asked)) && Number(asked) > 0;
  const named = Math.max(list.length, blind ? Number(asked) : 0);
  // Nothing to store and no attempt to note: a manager whose people none of them can open it.
  if (!named && !refText(ref)) return { made: [], stale: [] };
  if (named > TAGS_PER_CARD) return { refused: TOO_MANY_ON_CARD };
  const n = cleanNote(note);
  if (n == null) return { refused: `A note can be at most ${NOTE_MAX} characters.` };
  const ids = list.map(p => Number(p.id));
  const prints = list.map(p => txt(p.print));
  const [, , rows] = await sql.transaction([
    lockFile(sql, co, doc),
    lockUser(sql, co, me),
    run(sql, F`WITH want AS (
        SELECT w.uid, w.print FROM unnest(${ids}::int[], ${prints}::text[]) AS w(uid, print)
      ), strangers AS (
        SELECT want.uid FROM want
         WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = want.uid AND u.company_code = ${co} AND u.id <> ${me})
      ), doc AS (
        SELECT d.id FROM mathis_library_docs d
         WHERE d.id = ${doc} AND d.company_code = ${co} AND d.deleted_at IS NULL
      ), people AS (
        SELECT DISTINCT u.id FROM want
          JOIN users u ON u.id = want.uid AND u.company_code = ${co} AND u.id <> ${me}
          JOIN companies c ON c.code = u.company_code
         WHERE ${raw(ACCESS_PRINT)} = want.print
           AND NOT EXISTS (SELECT 1 FROM mathis_library_tags t WHERE t.doc_id = ${doc} AND t.user_id = u.id AND t.removed_at IS NULL)
      ), stale AS (
        SELECT want.uid FROM want
          JOIN users u ON u.id = want.uid AND u.company_code = ${co} AND u.id <> ${me}
          JOIN companies c ON c.code = u.company_code
         WHERE ${raw(ACCESS_PRINT)} <> want.print
      ), lim AS (
        SELECT (SELECT count(*) FROM mathis_library_tags t WHERE t.doc_id = ${doc} AND t.removed_at IS NULL) AS on_file,
               ${hourCount(F, co, me)} AS changes,
               (SELECT count(*) FROM people) AS storing,
               (CASE WHEN ${blind}::boolean THEN ${named}::int ELSE (SELECT count(*) FROM people)::int END) AS counting
      ), go AS (
        SELECT 1 AS ok FROM lim, doc
         WHERE NOT EXISTS (SELECT 1 FROM strangers)
           AND (${blind}::boolean OR lim.on_file + lim.storing <= ${TAGS_PER_FILE}::int)
           AND lim.changes + lim.counting <= ${TAG_CHANGES_PER_HOUR}::int
      ), ins AS (
        INSERT INTO mathis_library_tags (company_code, doc_id, user_id, tagged_by, tagged_by_name, note)
        SELECT ${co}::text, doc.id, people.id, ${me}::int, ${txt(authz.username).slice(0, 60) || null}::text, ${n || null}::text
          FROM doc, people, lim, go
         WHERE lim.on_file + lim.storing <= ${TAGS_PER_FILE}::int
        ON CONFLICT (doc_id, user_id) WHERE removed_at IS NULL DO NOTHING
        RETURNING id, user_id
      ), logged AS (
        INSERT INTO mathis_tag_changes (company_code, user_id, doc_id, counted, ref)
        SELECT ${co}::text, ${me}::int, doc.id, lim.counting, ${refText(ref)}::text FROM doc, lim, go
        RETURNING id
      ), pruned AS (${pruneOld(F, co, me)})
      SELECT lim.on_file::int AS on_file, lim.changes::int AS changes, lim.storing::int AS storing, lim.counting::int AS counting,
             (SELECT count(*) FROM doc)::int AS docs, (SELECT count(*) FROM strangers)::int AS strangers,
             COALESCE((SELECT json_agg(stale.uid) FROM stale), '[]'::json)::text AS stale,
             COALESCE((SELECT json_agg(json_build_array(ins.id, ins.user_id)) FROM ins), '[]'::json)::text AS made
        FROM lim`),
  ], { isolationLevel: 'ReadCommitted' });
  const r = rowsOf(rows)[0] || {};
  if (Number(r.strangers)) return { refused: NO_SUCH_PERSON };
  if (!Number(r.docs)) return { refused: NOT_OPEN };
  if (!blind && Number(r.on_file) + Number(r.storing) > TAGS_PER_FILE) return { refused: TOO_MANY_ON_FILE };
  if (Number(r.changes) + Number(r.counting) > TAG_CHANGES_PER_HOUR) return { refused: TOO_MANY_CHANGES };
  let made = [], stale = [];
  try { made = JSON.parse(r.made || '[]').map(([tagId, userId]) => ({ tagId: Number(tagId), userId: Number(userId) })); } catch { made = []; }
  try { stale = JSON.parse(r.stale || '[]').map(Number); } catch { stale = []; }
  return { made, stale };
}

/**
 * Take tags off a file (tombstones: removed_at, removed_by), by tag id or by
 * person, only those this login may remove: ones it made, its own (it is the
 * one tagged), or any on a file it manages (`manages`, checked by the caller
 * on its read of the file). Under the file's and the login's locks. Never
 * refused for the hour: taking a tag off counts nothing. A change card's
 * `ref` is noted (counting 0) so its attempt reads as done whatever there
 * was to take off. → { removed: [{ tagId, userId }] }
 */
async function untag(sql, authz, docId, { userIds, tagIds, manages, ref } = {}) {
  const L = lib();
  const { F, run } = L._plans;
  const co = coOf(authz);
  const me = Number(authz.userId);
  const doc = toId(docId);
  const users = [...new Set((userIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const tags = [...new Set((tagIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const note = refText(ref);
  if (!doc || ((!users.length && !tags.length) && !note)) return { removed: [] };
  const [, , rows] = await sql.transaction([
    lockFile(sql, co, doc),
    lockUser(sql, co, me),
    run(sql, F`WITH targets AS (
        SELECT t.id FROM mathis_library_tags t
         WHERE t.company_code = ${co} AND t.doc_id = ${doc} AND t.removed_at IS NULL
           AND (t.id = ANY(${tags}::bigint[]) OR t.user_id = ANY(${users}::int[]))
           AND (t.tagged_by = ${me} OR t.user_id = ${me} OR ${Boolean(manages)}::boolean)
      ), upd AS (
        UPDATE mathis_library_tags t SET removed_at = NOW(), removed_by = ${me}
         WHERE t.id IN (SELECT id FROM targets)
        RETURNING t.id, t.user_id
      ), logged AS (
        INSERT INTO mathis_tag_changes (company_code, user_id, doc_id, counted, ref)
        SELECT ${co}::text, ${me}::int, ${doc}::bigint, 0, ${note}::text WHERE ${note}::text IS NOT NULL
        RETURNING id
      )
      SELECT COALESCE((SELECT json_agg(json_build_array(upd.id, upd.user_id)) FROM upd), '[]'::json)::text AS removed`),
  ], { isolationLevel: 'ReadCommitted' });
  const r = rowsOf(rows)[0] || {};
  let removed = [];
  try { removed = JSON.parse(r.removed || '[]').map(([tagId, userId]) => ({ tagId: Number(tagId), userId: Number(userId) })); } catch { removed = []; }
  return { removed };
}

/**
 * Put back tags this login took off (a removal card's Undo): only tombstones
 * it made within UNDO_MS, only for `userIds` (the people the caller found
 * can still open the file), never beside a live tag of the same person, and
 * never on a file in the trash. A put-back counts toward the hour as a tag
 * does: the people it puts back (this login's own tag counts nothing), or,
 * for a login not told who can open the file, `asked`, the people the
 * removal named. → { restored: [{ tagId, userId }] } | { refused }
 */
async function restoreTags(sql, authz, docId, tagIds, userIds, { asked, ref } = {}) {
  const L = lib();
  const { F, run } = L._plans;
  const co = coOf(authz);
  const me = Number(authz.userId);
  const doc = toId(docId);
  const tags = [...new Set((tagIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const users = [...new Set((userIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const blind = Number.isSafeInteger(Number(asked)) && Number(asked) > 0;
  const note = refText(ref);
  if (!doc || ((!tags.length || !users.length) && !note)) return { restored: [] };
  const [, , rows] = await sql.transaction([
    lockFile(sql, co, doc),
    lockUser(sql, co, me),
    run(sql, F`WITH targets AS (
        SELECT DISTINCT ON (t.user_id) t.id, t.user_id FROM mathis_library_tags t
         WHERE t.company_code = ${co} AND t.doc_id = ${doc} AND t.id = ANY(${tags}::bigint[]) AND t.user_id = ANY(${users}::int[])
           AND t.removed_at IS NOT NULL AND t.removed_by = ${me} AND t.removed_at > NOW() - interval '24 hours'
           AND NOT EXISTS (SELECT 1 FROM mathis_library_tags x WHERE x.doc_id = t.doc_id AND x.user_id = t.user_id AND x.removed_at IS NULL)
           AND EXISTS (SELECT 1 FROM mathis_library_docs d WHERE d.id = t.doc_id AND d.company_code = ${co} AND d.deleted_at IS NULL)
         ORDER BY t.user_id, t.removed_at DESC
      ), lim AS (
        SELECT ${hourCount(F, co, me)} AS changes,
               (CASE WHEN ${blind}::boolean THEN ${blind ? Number(asked) : 0}::int
                     ELSE (SELECT count(*) FROM targets WHERE targets.user_id <> ${me})::int END) AS counting
      ), go AS (
        SELECT 1 AS ok FROM lim WHERE lim.changes + lim.counting <= ${TAG_CHANGES_PER_HOUR}::int
      ), upd AS (
        UPDATE mathis_library_tags t SET removed_at = NULL, removed_by = NULL
          FROM go
         WHERE t.id IN (SELECT id FROM targets)
        RETURNING t.id, t.user_id
      ), logged AS (
        INSERT INTO mathis_tag_changes (company_code, user_id, doc_id, counted, ref)
        SELECT ${co}::text, ${me}::int, ${doc}::bigint, lim.counting, ${note}::text FROM lim, go
         WHERE lim.counting > 0 OR ${note}::text IS NOT NULL
        RETURNING id
      ), pruned AS (${pruneOld(F, co, me)})
      SELECT lim.changes::int AS changes, lim.counting::int AS counting,
             COALESCE((SELECT json_agg(json_build_array(upd.id, upd.user_id)) FROM upd), '[]'::json)::text AS restored
        FROM lim`),
  ], { isolationLevel: 'ReadCommitted' });
  const r = rowsOf(rows)[0] || {};
  if (Number(r.changes) + Number(r.counting) > TAG_CHANGES_PER_HOUR) return { refused: TOO_MANY_CHANGES };
  let restored = [];
  try { restored = JSON.parse(r.restored || '[]').map(([tagId, userId]) => ({ tagId: Number(tagId), userId: Number(userId) })); } catch { restored = []; }
  return { restored };
}

/** Did a change card's attempt reach the store? Its ref (`ref`), noted by this login in the statement that made the change. */
async function attempted(sql, row, ref) {
  const note = refText(ref);
  if (!note || !row) return false;
  const r = await sql`SELECT 1 AS x FROM mathis_tag_changes
    WHERE company_code = ${String(row.company_code).toUpperCase()} AND user_id = ${Number(row.user_id)} AND ref = ${note} LIMIT 1`;
  return rowsOf(r).length > 0;
}

/** Did a tag card's attempt land? This login's live tags on the file for these people, made since `since`. */
async function landedTags(sql, row, docId, userIds, since) {
  const users = [...new Set((userIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const doc = toId(docId);
  if (!doc || !users.length) return [];
  const r = await sql`SELECT id, user_id FROM mathis_library_tags
    WHERE company_code = ${String(row.company_code).toUpperCase()} AND doc_id = ${doc} AND tagged_by = ${Number(row.user_id)}
      AND user_id = ANY(${users}::int[]) AND removed_at IS NULL AND created_at >= ${since || new Date(0).toISOString()}::timestamptz`;
  return rowsOf(r).map(x => ({ tagId: Number(x.id), userId: Number(x.user_id) }));
}

/** The tags among `tagIds` still live (did a removal land?). */
async function liveTags(sql, row, docId, tagIds) {
  const tags = [...new Set((tagIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const doc = toId(docId);
  if (!doc || !tags.length) return [];
  const r = await sql`SELECT id, user_id FROM mathis_library_tags
    WHERE company_code = ${String(row.company_code).toUpperCase()} AND doc_id = ${doc} AND id = ANY(${tags}::bigint[]) AND removed_at IS NULL`;
  return rowsOf(r).map(x => ({ tagId: Number(x.id), userId: Number(x.user_id) }));
}

// ── Shared with me ──────────────────────────────────────────────────────────

/**
 * THE ONE READ behind the list and the count: this reader's live tags on
 * files they can read now — readableFilter in the statement, the folder
 * chain read with each row (confirmNow), a made file's keys against their
 * access now (madeSeen) — newest first. A file in the trash is left out by
 * readableFilter. R is a whole reader (a sign-in's authz, or readerOf).
 */
async function taggedRows(sql, R, { docId } = {}) {
  const L = lib();
  const { F, run, DOC_COLS, DOC_CHAIN, recheck, confirmNow } = L._plans;
  const s0 = L.libraryScope(R);
  if (!s0) return { s: null, rows: [] };
  const one = toId(docId);
  // Most logins hold no tag: one short read says so, before the folders are read.
  const any = rowsOf(await run(sql, F`SELECT 1 AS x FROM mathis_library_tags
    WHERE company_code = ${s0.companyCode} AND user_id = ${s0.userId} AND removed_at IS NULL ${one ? F`AND doc_id = ${one}` : F``} LIMIT 1`));
  if (!any.length) return { s: s0, rows: [] };
  const s = await L.withFolders(sql, s0);
  const rows = rowsOf(await run(sql, F`SELECT ${DOC_COLS}, ${DOC_CHAIN}, t.id AS tag_id, t.tagged_by_name, t.note AS tag_note,
           t.created_at AS tagged_at, t.seen_at AS tag_seen_at,
           EXISTS (SELECT 1 FROM users b WHERE b.id = t.tagged_by AND b.company_code = t.company_code) AS tagger_here
      FROM mathis_library_tags t
      JOIN mathis_library_docs d ON d.id = t.doc_id AND d.company_code = t.company_code
     WHERE t.company_code = ${s.companyCode} AND t.user_id = ${s.userId} AND t.removed_at IS NULL
       ${one ? F`AND t.doc_id = ${one}` : F``}
       AND ${L.readableFilter(s)}
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT ${LIST_MAX}`));
  return { s, rows: await L._made.madeSeen(sql, R, confirmNow(s, recheck(s, rows))) };
}

const iso = v => (v ? new Date(v).toISOString() : null);

/**
 * Shared with me: { tagged: [{ id, document, sharedBy, note, sharedAt, seen }], unseen }.
 * A tag made by a login since deleted stays (the file is still read by this
 * login's own rule), without that login's name or note: "Shared with you".
 */
async function taggedList(sql, authz) {
  const L = lib();
  const { s, rows } = await taggedRows(sql, authz);
  const here = r => r.tagger_here === true || r.tagger_here === 't';
  const tagged = rows.map(r => ({
    id: Number(r.id),
    document: L._plans.metaFor(r, s),
    sharedBy: here(r) ? txt(r.tagged_by_name) || null : null,
    note: here(r) ? txt(r.tag_note) || null : null,
    sharedAt: iso(r.tagged_at),
    seen: r.tag_seen_at != null,
  }));
  return { tagged, unseen: tagged.filter(t => !t.seen).length };
}

/** The unseen count: the list's own rows. */
async function taggedCount(sql, authz) {
  const { rows } = await taggedRows(sql, authz);
  return rows.filter(r => r.tag_seen_at == null).length;
}

/** Seen: this login's live tag on the file, set once. → how many were set (0 or 1). */
async function markSeen(sql, authz, docId) {
  const doc = toId(docId);
  if (!authz || !doc || !toId(authz.userId) || !authz.companyCode) return 0;
  const r = await sql`UPDATE mathis_library_tags SET seen_at = NOW()
    WHERE company_code = ${coOf(authz)} AND user_id = ${Number(authz.userId)} AND doc_id = ${doc}
      AND removed_at IS NULL AND seen_at IS NULL
    RETURNING id`;
  return rowsOf(r).length;
}

/** After a read that succeeded: markSeen, never failing the read. */
async function seenQuietly(sql, authz, docId) {
  if (typeof sql !== 'function') return 0;
  try { return await markSeen(sql, authz, docId); } catch (err) {
    console.error('[mathis-tags] seen not marked:', err.message);
    return 0;
  }
}

/** "Mark as seen" from the drawer: only a tag on a file this login can read now (else 404, as a missing file). */
async function seenAction(sql, authz, docId) {
  const { rows } = await taggedRows(sql, authz, { docId });
  if (!rows.length) throw new (lib().LibraryError)(404, NO_DOC);
  await markSeen(sql, authz, docId);
  return { ok: true, id: Number(rows[0].id) };
}

/**
 * "Remove from my list": this login's own tag, on a file it can read now
 * (else 404). Never held to the tagger's hour. Sent again after it landed
 * (a retry after a timeout), it answers the same: off the list, with its
 * Undo. Taken off by someone else in between, it says so (409), so the
 * drawer never offers an Undo that has nothing to put back.
 */
async function removeMine(sql, authz, docId) {
  const L = lib();
  const doc = toId(docId);
  const { rows } = await taggedRows(sql, authz, { docId: doc });
  if (rows.length) {
    const out = await untag(sql, authz, rows[0].id, { userIds: [Number(authz.userId)] });
    if (out.removed.length) return { ok: true, id: Number(rows[0].id) };
  }
  // Nothing live to take off: off already, by this login (the same answer again) or by someone else.
  const { row } = doc ? await readFile(sql, authz, doc) : { row: null };
  const last = row ? await lastRemoval(sql, authz, doc) : null;
  if (!last) throw new L.LibraryError(404, NO_DOC);
  if (last.mine) return { ok: true, id: doc };
  throw new L.LibraryError(409, TAKEN_OFF);
}

/** This login's newest tombstone on the file, when it has no live tag there and it is under a day old: who took it off. */
async function lastRemoval(sql, authz, doc) {
  const me = Number(authz.userId);
  const r = rowsOf(await sql`SELECT t.removed_by, (t.removed_at > NOW() - interval '24 hours') AS recent FROM mathis_library_tags t
    WHERE t.company_code = ${coOf(authz)} AND t.doc_id = ${doc} AND t.user_id = ${me} AND t.removed_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM mathis_library_tags x WHERE x.doc_id = t.doc_id AND x.user_id = t.user_id AND x.removed_at IS NULL)
    ORDER BY t.removed_at DESC, t.id DESC LIMIT 1`);
  return r.length && r[0].recent ? { mine: Number(r[0].removed_by) === me } : null;
}

/**
 * The drawer's "Removed. Undo": this login's own tag back, only one it took
 * off itself within UNDO_MS, and only while it can still read the file.
 */
async function untagUndo(sql, authz, docId) {
  const L = lib();
  const doc = toId(docId);
  if (!doc) throw new L.LibraryError(400, 'id is required.');
  const { row } = await readFile(sql, authz, doc);
  if (!row) throw new L.LibraryError(404, NO_DOC);
  const co = coOf(authz);
  const me = Number(authz.userId);
  const { F, run } = L._plans;
  const [, , rows] = await sql.transaction([
    lockFile(sql, co, doc),
    lockUser(sql, co, me),
    run(sql, F`WITH live AS (
        SELECT t.id FROM mathis_library_tags t WHERE t.doc_id = ${doc} AND t.user_id = ${me} AND t.removed_at IS NULL
      ), last AS (
        SELECT t.id, t.removed_by, t.removed_at FROM mathis_library_tags t
         WHERE t.company_code = ${co} AND t.doc_id = ${doc} AND t.user_id = ${me} AND t.removed_at IS NOT NULL
         ORDER BY t.removed_at DESC, t.id DESC LIMIT 1
      ), target AS (
        -- Only the newest removal, and only one this login made: an older Remove of its own never
        -- undoes a later one by the person who shared it or someone who manages the file.
        SELECT last.id FROM last
         WHERE last.removed_by = ${me} AND last.removed_at > NOW() - interval '24 hours' AND NOT EXISTS (SELECT 1 FROM live)
      ), upd AS (
        UPDATE mathis_library_tags t SET removed_at = NULL, removed_by = NULL WHERE t.id IN (SELECT id FROM target) RETURNING t.id
      )
      SELECT (SELECT count(*) FROM upd)::int AS restored, (SELECT count(*) FROM live)::int AS live`),
  ], { isolationLevel: 'ReadCommitted' });
  const r = rowsOf(rows)[0] || {};
  if (!Number(r.restored) && !Number(r.live)) {
    // Taken off by someone who manages the file (or its tagger) after this login's own Remove: theirs to put back.
    const last = await lastRemoval(sql, authz, doc);
    throw new L.LibraryError(409, last && !last.mine ? TAKEN_OFF : 'Undo was offered for 24 hours, and there is nothing to put back now.');
  }
  return { ok: true, id: doc };
}

/**
 * "Opened" or "Not yet" for each person this login tagged on the file, with
 * no times, only for a login that manages the file (manageableBy). Anyone
 * else, and a file this login cannot read, gets an empty list: the people
 * missing from it would be those who cannot open the file (Q5, Q6).
 */
async function tagStatus(sql, authz, docId) {
  const L = lib();
  const { s, row } = await readFile(sql, authz, docId);
  if (!row || !L.manageableBy(s, row)) return { tags: [] };
  const r = await sql`SELECT u.username, t.seen_at IS NOT NULL AS seen
    FROM mathis_library_tags t JOIN users u ON u.id = t.user_id
    WHERE t.company_code = ${s.companyCode} AND t.doc_id = ${Number(row.id)} AND t.tagged_by = ${s.userId} AND t.removed_at IS NULL
    ORDER BY lower(u.username), t.id`;
  return { tags: rowsOf(r).map(x => ({ username: txt(x.username), status: x.seen === true || x.seen === 't' ? 'Opened' : 'Not yet' })) };
}

/**
 * docs8 F2: tagStatus for every file this login tagged people on and manages
 * now, in one read, for the Library drawer's rows (one request, not one per
 * row). The same rule as tagStatus, file by file: the file read by this
 * login's own rule now (readableRows with the folder chain, a made file's
 * keys through madeSeen), managed by it (manageableBy), and only the tags it
 * made, with no times. Any other file is left out, as tagStatus answers it
 * with an empty list. → { files: [{ id, tags: [{ username, status }] }] }
 */
async function tagStatusMine(sql, authz) {
  const L = lib();
  const s0 = L.libraryScope(authz);
  if (!s0) return { files: [] };
  const mine = rowsOf(await sql`SELECT DISTINCT doc_id FROM mathis_library_tags
    WHERE company_code = ${s0.companyCode} AND tagged_by = ${s0.userId} AND removed_at IS NULL
    ORDER BY doc_id DESC LIMIT ${LIST_MAX}`).map(r => Number(r.doc_id));
  if (!mine.length) return { files: [] };
  const s = await L.withFolders(sql, s0);
  const rows = await L._made.madeSeen(sql, authz, await L.readableRows(sql, s, mine));
  const ids = rows.filter(r => L.manageableBy(s, r)).map(r => Number(r.id));
  if (!ids.length) return { files: [] };
  const r = await sql`SELECT t.doc_id, u.username, t.seen_at IS NOT NULL AS seen
    FROM mathis_library_tags t JOIN users u ON u.id = t.user_id
    WHERE t.company_code = ${s.companyCode} AND t.doc_id = ANY(${ids}::bigint[]) AND t.tagged_by = ${s.userId} AND t.removed_at IS NULL
    ORDER BY t.doc_id DESC, lower(u.username), t.id`;
  const byDoc = new Map();
  for (const x of rowsOf(r)) {
    const id = Number(x.doc_id);
    if (!byDoc.has(id)) byDoc.set(id, []);
    byDoc.get(id).push({ username: txt(x.username), status: x.seen === true || x.seen === 't' ? 'Opened' : 'Not yet' });
  }
  return { files: [...byDoc.entries()].map(([id, tags]) => ({ id, tags })) };
}

// ── A conversation that read plans (the note's money scrub) ─────────────────

/**
 * Did this conversation read a plan set, or a library file whose kind can no
 * longer be told (one in the trash or gone)? Or is one of `docIds` (the file
 * being tagged, this turn's attachments) a plan set? A read that fails counts
 * as yes, so the note loses its amounts rather than keep them.
 */
async function planConversation(sql, authz, threadId, docIds) {
  const ids = [...new Set((docIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const thread = toId(threadId);
  try {
    const r = await sql`SELECT (
        EXISTS (SELECT 1 FROM mathis_library_docs d
                 WHERE d.company_code = ${coOf(authz)} AND d.id = ANY(${ids}::bigint[]) AND d.kind = 'plans' AND d.deleted_at IS NULL)
        OR (${thread}::bigint IS NOT NULL AND EXISTS (
          SELECT 1 FROM mathis_messages m
            JOIN mathis_threads th ON th.id = m.thread_id
            JOIN mathis_turn_sources ts ON ts.message_id = m.id
           WHERE m.thread_id = ${thread}::bigint AND th.company_code = ${coOf(authz)} AND th.user_id = ${Number(authz.userId)}
             AND ts.source_key ~ '^doc:[0-9]+$'
             AND NOT EXISTS (SELECT 1 FROM mathis_library_docs d
                              WHERE d.company_code = th.company_code AND ts.source_key = 'doc:' || d.id::text
                                AND d.kind IS DISTINCT FROM 'plans' AND d.deleted_at IS NULL)))
      ) AS plans`;
    return rowsOf(r)[0] ? rowsOf(r)[0].plans === true || rowsOf(r)[0].plans === 't' : true;
  } catch (err) {
    console.error('[mathis-tags] plan reads not checked:', err.message);
    return true;
  }
}

module.exports = {
  TAGS_PER_CARD, TAGS_PER_FILE, TAG_CHANGES_PER_HOUR, LOOKUPS_PER_DAY, PREFIX_MIN, MATCHES_MAX, NOTE_MAX, LIST_MAX, UNDO_MS,
  NO_SUCH_PERSON, ONLY_OPENERS, TOO_MANY_CHANGES, TOO_MANY_ON_FILE, TOO_MANY_ON_CARD, TOO_MANY_LOOKUPS, SHORT_NAME, NOT_OPEN, TAKEN_OFF, noLibraryOf,
  readerOf, cleanNote, scrubNote, peopleRows, lookUp, rosterLinks, rowsByUsername, sharingWords, cantOpenLine, opensFor, readFile,
  tagPeople, untag, restoreTags, landedTags, liveTags, attempted,
  taggedRows, taggedList, taggedCount, markSeen, seenQuietly, seenAction, removeMine, untagUndo, tagStatus,
  // docs8 F2
  tagStatusMine,
  planConversation,
  _test: { ACCESS_PRINT, ROSTER_DIVISION },
};
