'use strict';
/* Mathis — the data engine.
 *
 * The digests in ../mathis-digests.js answer the questions they were built
 * for: a division's jobs and their profit, a quarry's tons, a payroll period.
 * Everything else somebody might ask — "man-hours per ton on Paving by week
 * since September", "which vendors did we spend the most with on Kiewit
 * jobs", "every day Hector ran the 315 in November" — is a filter, a grouping
 * and a total over records the company already keeps. This engine is how the
 * model asks for one of those without ever writing a query.
 *
 * The model names a DATASET, the FIELDS to filter on, group by and total, and
 * this file does the rest. It holds three things up.
 *
 *   NO MODEL-WRITTEN SQL, AND NONE BUILT FROM ITS INPUT. Each dataset loads
 *   its rows with a fixed, parameterised query (or the same readers the pages
 *   use) scoped to the company and to the divisions this caller may see. The
 *   model's filters, groupings and totals run over those rows here, in
 *   JavaScript. Field names it sends are looked up in the dataset's own list
 *   and anything else is refused, so nothing it writes reaches a database.
 *
 *   TIERED THE WAY THE PAGES ARE. Every dataset says which divisions it covers
 *   and the lowest level that may read it; every field says the level it
 *   needs. A caller's level is worked out per division from roles re-read this
 *   turn: SALES (job identity only), BASIC (level 1 and 2) and FULL (level 3,
 *   admin and platform admins: everything, pay rates and row-level cost
 *   included). In the four job divisions a level is not enough on its own:
 *   every field also names the job-page tab(s) that show it (`tabs`, on the
 *   field or the dataset), and is read only where one of them is open to the
 *   caller's level (mathis-context.js JOB_PAGE_TABS, the owner's decision of
 *   2026-12-16). So level 1 and 2 get what their tabs show — job details and
 *   contract, purchase orders, Procurement, trucking, documents, production
 *   quantities, the schedule — and no job money: projected cost
 *   and profit, bid budgets, unit costs and daily-entry costs are Cost
 *   Tracking's and Financials', which no job page opens below level 3. A query
 *   is run only over the divisions where the caller holds the level, and the
 *   tab, every field it touches needs; the others are named back as left out,
 *   with the reason, never mixed in as blanks. A total over some divisions'
 *   rows with others silently missing is exactly the confident wrong figure
 *   this whole feature exists to avoid.
 *
 *   UNKNOWN IS NOT ZERO. A field with no value stays null. Totals skip nulls,
 *   and a total of nothing but nulls is null, not 0.
 *
 *   NO TOTAL THAT MEANS NOTHING. A field may say which totals make no sense
 *   for it — `noSum` on a reading, a per-unit price or a percent; `noAvg` on
 *   a reading; `notPer` on a pairing the page does not divide (quantity
 *   over every labor hour, hauling included) — and a query asking for one is refused
 *   with the right method, so a "Total Odometer" or a sum of unit prices is
 *   never computed at all. A field marked `rateNeedsPositive` (site hours)
 *   gives no rate where its total is zero or below, as the page shows none.
 *
 *   THE OFFICE'S DAY. "Today" and the day of a timestamp are the office's
 *   (America/New_York), never the server's UTC day, which turns over at
 *   7 pm Eastern.
 *
 *   A MISTYPED JOB IS SAID, NOT GUESSED. Text filters stay exact. When a
 *   filter on a job's name (a field marked `jobName`) finds no job and the
 *   query comes back empty, the model is told which names it could have meant
 *   — taken only from what this query already read for this caller: its rows
 *   and the job lists its loader read (`jobNames`) (./fuzzy.js) — and asks
 *   again with the one it means, saying so. It never silently answers about a
 *   different job, and a name it may not read is never offered. A dataset
 *   whose loader reads no job list (a job typed as free text) is never
 *   corrected: with no list, a real job with no rows cannot be told from a
 *   misspelt one. Nor is a query that left out a division this login holds
 *   (its level or tabs, or the dataset's floor): the job may be that
 *   division's, and the empty answer names the division and why.
 *
 *   A FILE IS A LINK, NEVER ITS KEY IN A COLUMN. A dataset that lists files
 *   may declare `link` ({ column, of(row) }): a plain list of its rows then
 *   carries `links`, parallel to `rows`, each null or { kind: 'vault',
 *   division, id }, and `linkColumn`, the column they belong to. The id is
 *   never a field, so it is never a column, a filter or a total; the server
 *   strips `links` from the copy the model reads, and the browser opens a
 *   file only through the download endpoint, which checks the login again.
 */

const ctx  = require('../mathis-context');
const auth = require('../auth');
const officeTime = require('../report-schedule-time');
const fuzzy = require('./fuzzy');
const share = require('../mathis-share');

const { safeText, money } = ctx;

// ── The office's day ──────────────────────────────────────────────────────

const OFFICE_TZ = officeTime.DEFAULT_TZ;

/** Today as the office counts it, YYYY-MM-DD. */
function officeToday(now) {
  return officeTime.localDate(now instanceof Date ? now : new Date(), OFFICE_TZ);
}

// An ISO-style timestamp that carries its zone: "2026-12-17T01:30:00Z",
// "2026-12-17 01:30:00.123+00", "2026-12-16T20:30:00-05:00".
const ZONED_TS = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)$/i;
const PLAIN_DAY = /^(\d{4}-\d{2}-\d{2})/;

function zonedInstant(m) {
  let z = m[6].toUpperCase();
  if (z !== 'Z') {
    const digits = z.slice(1).replace(':', '');
    z = `${z[0]}${digits.slice(0, 2)}:${(digits.slice(2) || '00').padEnd(2, '0')}`;
  }
  const t = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4] || '00'}${m[5] || ''}${z}`);
  return Number.isNaN(t.getTime()) ? null : t;
}

/**
 * The office's calendar day of a moment in time — a timestamp column, a
 * `created_at`/`sent_at` a page stamped with toISOString(). A plain
 * YYYY-MM-DD is a day already and comes back as it is; a timestamp with no
 * zone is a wall-clock time and keeps its own date.
 */
function officeDayOf(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : officeTime.localDate(v, OFFICE_TZ);
  const s = String(v).trim();
  const m = ZONED_TS.exec(s);
  if (m) {
    const t = zonedInstant(m);
    return t ? officeTime.localDate(t, OFFICE_TZ) : null;
  }
  const d = PLAIN_DAY.exec(s);
  return d ? d[1] : null;
}

/**
 * A value that is MEANT to be a calendar day (a date field): YYYY-MM-DD as it
 * is; a zoned timestamp at exactly midnight UTC is a DATE that went through a
 * JSON round trip and keeps its date; any other zoned timestamp is a moment,
 * and its day is the office's.
 */
function calendarDay(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    // A Date here usually came from a driver that parsed a DATE column at
    // midnight (UTC on the server, or the process's own zone): its fields at
    // that midnight are the calendar day. Anything else is a moment.
    if (!v.getUTCHours() && !v.getUTCMinutes() && !v.getUTCSeconds() && !v.getUTCMilliseconds()) return v.toISOString().slice(0, 10);
    if (!v.getHours() && !v.getMinutes() && !v.getSeconds() && !v.getMilliseconds()) {
      return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
    }
    return officeTime.localDate(v, OFFICE_TZ);
  }
  const s = String(v).trim();
  const m = ZONED_TS.exec(s);
  if (m) {
    const midnightUtc = m[2] === '00' && m[3] === '00' && (!m[4] || m[4] === '00') && (!m[5] || /^\.0*$/.test(m[5]))
      && /^(z|[+-]00(:?00)?)$/i.test(m[6]);
    if (midnightUtc) return m[1];
    const t = zonedInstant(m);
    return t ? officeTime.localDate(t, OFFICE_TZ) : null;
  }
  const d = PLAIN_DAY.exec(s);
  return d ? d[1] : null;
}

// ── Levels ────────────────────────────────────────────────────────────────

const TIER_RANK = { sales: 1, basic: 2, full: 3 };
const TIER_WORDS = {
  sales: 'the sales level',
  basic: 'level 1 or level 2',
  full:  'level 3 or admin',
};

/**
 * This caller's level in one division, or null for none at all.
 *
 * The three answers map onto what the pages already do: a sales login sees
 * job names and statuses but no money (isSalesIn), level 1 and 2 see a job's
 * figures but no pay (canSeePay is false), level 3 and admin see everything.
 */
function tierIn(authz, division) {
  if (!authz || !division) return null;
  if (ctx.resolveDivision(division, authz) !== division) return null;
  if (auth.isSalesIn(authz, division)) return 'sales';
  return ctx.canSeePay(authz, division) ? 'full' : 'basic';
}

/** Does this caller hold division d at a level that counts: held, and not the sales level? */
const holdsAbove = (authz, d) => Boolean(authz) && ctx.resolveDivision(d, authz) === d && !auth.isSalesIn(authz, d);

/**
 * A dataset's tier in its home division for a caller who may reach it
 * through other divisions too (`readVia`): the intercompany list, which
 * Trucking and Dust Control send their entries into and whose pages read it
 * whole. Only divisions the caller HOLDS count, never at the sales level
 * (a sales value there is no access), so a users.role of admin with no role
 * in any of them reads nothing: canSeePay looks at no division by itself.
 * 'full' where the caller is level 3 or admin in one they hold, else
 * 'basic'; null when they hold none.
 */
function tierVia(authz, home, via) {
  if (!authz || !home) return null;
  const held = [home].concat(Array.isArray(via) ? via : []).filter(d => holdsAbove(authz, d));
  if (!held.length) return null;
  return held.some(d => ctx.canSeePay(authz, d)) ? 'full' : 'basic';
}

// The lowest level a dataset's floor lets in, for a reason that names it.
const FLOOR_WORDS = {
  sales: 'the sales level or above',
  basic: 'level 1 or above',
  full:  'level 3 or admin',
};
// A login's own level in one division, as Manage Users names it.
const LEVEL_WORDS = {
  sales: 'the sales level', level1: 'level 1', level2: 'level 2', level3: 'level 3', admin: 'admin',
};

const atLeast = (have, need) => Boolean(have) && TIER_RANK[have] >= TIER_RANK[need || 'basic'];
const maxTier = list => list.reduce((m, t) => (TIER_RANK[t] > TIER_RANK[m] ? t : m), 'sales');

// ── Job-page tabs ─────────────────────────────────────────────────────────

/** The tab(s) a field's figures come from: its own `tabs`, else its dataset's; 'any' for none. */
function tabsOf(ds, field) {
  const f = ds.fields[field];
  const t = f && f.tabs != null ? f.tabs : ds.tabs;
  return t == null ? 'any' : t;
}

/**
 * Is a figure on `tabs` open to this caller in division d?
 *
 * The job page's tab rule is what a HOLDER of the division sees on it. A
 * division reached through another grant — central purchasing's orders, the
 * Executive division's machines — is let in by the dataset's own gate, which
 * is that other page's; the job page has no say there.
 */
function tabsOpen(authz, d, tabs) {
  if (tabs === 'any' || tabs == null) return true;
  if (!ctx.isJobPage(d)) return true;
  if (ctx.resolveDivision(d, authz) !== d) return true;
  return ctx.tabVisible(authz, d, tabs);
}

/**
 * A field that says `payIn: d` is open only where this caller is level 3 or
 * admin in division d, whatever their tier in the row's division: the
 * intercompany amount, which a Trucking level 3 reaching the intercompany
 * list does not read (owner's decision 9). A platform admin passes.
 */
function payOpen(ds, authz, field) {
  const d = ds.fields[field] && ds.fields[field].payIn;
  return !d || tierIn(authz, d) === 'full';
}

/** May this caller read this one field in division d, held at tier t? Level, tab and payIn. */
function fieldOpen(ds, authz, d, t, field) {
  return atLeast(t, ds.fields[field].need) && tabsOpen(authz, d, tabsOf(ds, field)) && payOpen(ds, authz, field);
}

const fieldLabel = (ds, f) => (ds.fields[f] && ds.fields[f].label) || f.replace(/_/g, ' ');

const nameOf = (ds, d) => (ds.divisionLabel ? ds.divisionLabel(d) : d);

/**
 * Why a field shut by its `payIn` is refused, in level names: "IC amount
 * needs level 3 or admin in Intercompany; this login holds level 1 there".
 * Null when it is open.
 */
function payShutReason(ds, authz, field) {
  if (payOpen(ds, authz, field)) return null;
  const d = ds.fields[field].payIn;
  const where = nameOf(ds, d);
  const holds = ctx.resolveDivision(d, authz) === d;
  return `${fieldLabel(ds, field)} needs level 3 or admin in ${where}; `
    + (holds ? `this login holds ${LEVEL_WORDS[auth.levelFor(authz, d)] || 'a lower level'} there` : `this login does not hold ${where}`);
}

/**
 * The login's level in each division a `readVia` dataset reaches it
 * through: "level 1 in Intercompany and level 2 in Trucking".
 */
function viaLevels(ds, authz) {
  const held = [ds.divisions[0]].concat(ds.readVia).filter(d => holdsAbove(authz, d))
    .map(d => `${LEVEL_WORDS[auth.levelFor(authz, d)] || 'a level that does not include it'} in ${nameOf(ds, d)}`);
  return held.length ? held.join(' and ') : 'no level that reaches it';
}

/**
 * A dataset's limits for this caller and this read: a plain line for
 * everyone, a `{ text, payIn: d }` line only where the caller is level 3 or
 * admin in d, a `{ text, payOut: d }` line only where they are not. So the
 * lines that explain a figure (and the rates behind it) go only to those it
 * is offered to.
 *
 * A line that also says `onlyIn: d` is that division's alone (Kiewit's
 * 4-hour machine minimum): it goes only on a read that covered d —
 * `divisions`, the divisions the load was asked for, which are the ones the
 * answer is keyed by when it is shared. So an answer about Turf never
 * carries another division's rule. Told no divisions, no such line.
 * checkDataset makes every line gated on one of a dataset's own divisions
 * say onlyIn when the dataset has more than one.
 */
function limitsFor(ds, authz, divisions) {
  const read = new Set(Array.isArray(divisions) ? divisions : []);
  return (ds.limits || []).filter(l => {
    if (typeof l === 'string') return true;
    if (l.onlyIn != null && !read.has(l.onlyIn)) return false;
    const full = tierIn(authz, l.payIn || l.payOut) === 'full';
    return l.payIn ? full : !full;
  }).map(l => (typeof l === 'string' ? l : l.text));
}

/**
 * Why `fields` (each open at this level) are shut in division d by their
 * tabs, grouped by the tabs they share: "Projected profit and Bid budget are
 * on the Cost Tracking and Financials tabs, none of which level 1 opens in
 * Turf Management". Null when none is shut.
 */
function tabBlockReason(ds, authz, d, fields) {
  const byTabs = new Map();
  for (const f of fields) {
    const tabs = tabsOf(ds, f);
    if (tabsOpen(authz, d, tabs)) continue;
    const k = JSON.stringify(tabs);
    if (!byTabs.has(k)) byTabs.set(k, { tabs, fields: [] });
    byTabs.get(k).fields.push(f);
  }
  if (!byTabs.size) return null;
  return [...byTabs.values()].map(({ tabs, fields: fs }) => {
    const names = fs.map(f => fieldLabel(ds, f));
    const what = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    return ctx.tabReason(authz, d, what, tabs, names.length > 1);
  }).join('; ');
}

/**
 * The best level at which this caller reads EVERY field of that level in
 * division d: their tier, lowered while a field it would give them is shut
 * by its tab. Level 1 holds 'basic' in Turf, but the job list's basic fields
 * are its money, so on jobs it reads like 'sales' there.
 */
function effectiveTier(ds, authz, d, t) {
  let have = t;
  while (have) {
    const shut = Object.keys(ds.fields).some(f => {
      const need = ds.fields[f].need || 'basic';
      return TIER_RANK[need] <= TIER_RANK[have] && !tabsOpen(authz, d, tabsOf(ds, f));
    });
    if (!shut) return have;
    have = Object.keys(TIER_RANK).find(k => TIER_RANK[k] === TIER_RANK[have] - 1) || null;
  }
  return 'sales';
}

/**
 * What a dataset's floor asks for in division d, in level names. In a job
 * division the floor alone can say too little: a dataset whose floor is
 * level 1 but whose rows sit only on a tab level 1 does not open (Paving's
 * and Kiewit's Home, shown from level 2) would send a login with "level 1 or
 * above" to a level that still cannot read it. There the words name the
 * lowest level whose tabs show the dataset (mathis-context.js JOB_PAGE_TABS).
 */
const OPEN_RANK  = { sales: 0, level1: 1, level2: 2, full: 3 };
const OPEN_WORDS = { sales: FLOOR_WORDS.sales, level1: FLOOR_WORDS.basic, level2: 'level 2 or above', full: FLOOR_WORDS.full };

/** The lowest level ('sales' | 'level1' | 'level2' | 'full') whose tier meets
 *  `need` and, in a job division, whose page opens one of `tabs`. */
function lowestOpening(need, tabs, d) {
  const page = ctx.isJobPage(d) && tabs != null && tabs !== 'any' ? ctx.JOB_PAGE_TABS[d] : null;
  const want = Array.isArray(tabs) ? tabs : [tabs];
  const opens = lvl => !page || (page[lvl] || []).some(t => want.includes(t));
  if (atLeast('sales', need) && opens('sales')) return 'sales';
  if (atLeast('basic', need) && opens('level1')) return 'level1';
  if (atLeast('basic', need) && opens('level2')) return 'level2';
  return 'full';
}

function floorWordsFor(ds, d) {
  return OPEN_WORDS[lowestOpening(ds.minTier || 'basic', ds.tabs, d)];
}

/**
 * What a query touching `fields` needs in division d, in level names: the
 * highest of each field's lowest opening level. "Projected profit needs level
 * 3 or admin" to a sales login, not "level 1 or level 2", which would send it
 * to a level that cannot read it either.
 */
function needWordsFor(ds, authz, d, fields) {
  const held = ctx.resolveDivision(d, authz) === d;
  let worst = lowestOpening(ds.minTier || 'basic', held ? ds.tabs : 'any', d);
  for (const f of fields) {
    const o = lowestOpening(ds.fields[f].need || 'basic', held ? tabsOf(ds, f) : 'any', d);
    if (OPEN_RANK[o] > OPEN_RANK[worst]) worst = o;
  }
  return OPEN_WORDS[worst];
}

/**
 * The divisions of one dataset this caller may read at all, each with their
 * level. A dataset with no divisions of its own (suppliers, the company
 * board) answers through its own `access(authz)`, under the key '*'.
 */
function reachOf(ds, authz) {
  const out = new Map();
  if (Array.isArray(ds.divisions) && ds.divisions.length) {
    for (const d of ds.divisions) {
      let t = ds.tierIn ? ds.tierIn(authz, d) : tierIn(authz, d);
      // A dataset reached through other divisions (readVia) stands only for
      // a caller who holds its home division or one of those, whatever its
      // own tierIn says.
      if (t && ds.readVia && ![d].concat(ds.readVia).some(x => holdsAbove(authz, x))) t = null;
      // In a job division the dataset's own tab must be open too: the CRM's
      // rows are on the CRM tab, which Turf and Paving do not open at level 1
      // or 2.
      if (t && atLeast(t, ds.minTier) && tabsOpen(authz, d, ds.tabs == null ? 'any' : ds.tabs)) out.set(d, t);
    }
  } else if (typeof ds.access === 'function') {
    const t = ds.access(authz);
    if (t && atLeast(t, ds.minTier)) out.set('*', t);
  }
  return out;
}

/**
 * The divisions of a dataset this caller HOLDS but may not read it in —
 * below its floor, shut out by its own gate, or (in a job division) on a tab
 * their level does not open — each with the reason, so a query can name them
 * as left out rather than let them vanish. Only a division the caller holds
 * is ever named: one they do not hold is not theirs to be told about.
 *
 * A dataset with its own tierIn names its gate's refusals only when it says,
 * in `needWords`, what that gate asks for; the engine cannot word another
 * gate. A closed tab it can always word.
 */
function heldBelow(ds, authz, reach) {
  const out = [];
  if (!Array.isArray(ds.divisions) || !authz) return out;
  for (const d of ds.divisions) {
    if (reach.has(d)) continue;
    if (ctx.resolveDivision(d, authz) !== d) continue;   // not theirs: never named
    const t = ds.tierIn ? ds.tierIn(authz, d) : tierIn(authz, d);
    if (t && atLeast(t, ds.minTier)) {
      // Held at a level the floor lets in: shut by the dataset's tab.
      out.push({ division: d, reason: ctx.tabReason(authz, d, ds.label, ds.tabs) });
      continue;
    }
    // Reached through other divisions too: its floor, in each of them. Its
    // needWords say what its level-3 figures ask for, not the floor.
    if (ds.readVia) {
      const names = [d].concat(ds.readVia).map(x => nameOf(ds, x));
      const where = `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
      const level = LEVEL_WORDS[auth.levelFor(authz, d)] || 'a level that does not include it';
      out.push({ division: d, reason: `${ds.label} needs ${FLOOR_WORDS[ds.minTier || 'basic']} in ${where}; this login holds ${level} in ${nameOf(ds, d)}` });
      continue;
    }
    if (ds.tierIn && !ds.needWords) continue;
    const words = typeof ds.needWords === 'function' ? ds.needWords(d, authz)
      : (ds.needWords || floorWordsFor(ds, d));
    if (!words) continue;
    const level = LEVEL_WORDS[auth.levelFor(authz, d)] || 'a level that does not include it';
    out.push({ division: d, reason: `${ds.label} needs ${words} in this division; this login holds ${level}` });
  }
  return out;
}

// ── Values ────────────────────────────────────────────────────────────────

// 'price' is a per-unit price or rate ($/unit, $/hr, $/gal): money, but kept
// to four decimals, because a PO line at $0.045 a unit or fuel at $3.459 a
// gallon is not $0.05 or $3.46. Totals of money ('money') round to cents.
const FIELD_TYPES = new Set(['text', 'number', 'money', 'price', 'date', 'bool']);
// The longest a text field's own `cap` may let a value run.
const MAX_TEXT_CAP = 1000;
const NUMERIC = new Set(['number', 'money', 'price']);

const r4 = v => (v == null ? null : Math.round(v * 10000) / 10000);

function toNumber(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** A date field's value as YYYY-MM-DD: a day as it is, a moment as the office's day. */
function toDate(v) {
  return calendarDay(v);
}

/**
 * A value as the field list types it. A text field is capped at the length a
 * colleague's typing may reach the model (safeText, 120 characters) unless
 * the field sets its own `cap` (a job's scope or notes, which run longer on
 * the page): a value cut short there ends in '…'.
 */
function cleanValue(type, v, cap) {
  switch (type) {
    case 'money':  { const n = toNumber(v); return n == null ? null : money(n); }
    case 'price':  { const n = toNumber(v); return n == null ? null : r4(n); }
    case 'number': { const n = toNumber(v); return n == null ? null : Math.round(n * 10000) / 10000; }
    case 'date':   return toDate(v);
    case 'bool':   return v == null ? null : Boolean(v);
    default: {
      if (v == null) return null;
      const s = cap ? safeText(v, cap) : safeText(v);
      return s === '' ? null : s;
    }
  }
}

// ── Dates and buckets ─────────────────────────────────────────────────────

const BUCKETS = ['day', 'week', 'month', 'quarter', 'year'];

function bucketDate(iso, bucket) {
  if (!iso) return null;
  switch (bucket) {
    case 'year':    return iso.slice(0, 4);
    case 'month':   return iso.slice(0, 7);
    case 'quarter': return `${iso.slice(0, 4)}-Q${Math.floor((Number(iso.slice(5, 7)) - 1) / 3) + 1}`;
    case 'week': {
      // The Monday that starts the week, as a date. Worked in UTC on purpose:
      // these are calendar days, and the server's own zone has no say in them.
      const d = new Date(`${iso}T00:00:00Z`);
      if (Number.isNaN(d.getTime())) return null;
      const back = (d.getUTCDay() + 6) % 7;
      d.setUTCDate(d.getUTCDate() - back);
      return d.toISOString().slice(0, 10);
    }
    default: return iso;
  }
}

const isIsoDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && !Number.isNaN(new Date(`${s}T00:00:00Z`).getTime());

// ── Query shape ───────────────────────────────────────────────────────────

const OPS = ['eq', 'ne', 'in', 'not_in', 'contains', 'not_contains', 'starts_with',
             'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'not_empty'];
const FNS = ['count', 'count_distinct', 'sum', 'avg', 'min', 'max', 'ratio', 'per_day'];

const MAX_FILTERS  = 12;
const MAX_GROUP_BY = 3;
const MAX_METRICS  = 8;
const MAX_COLUMNS  = 20;
const DEFAULT_GROUP_ROWS = 50;
const MAX_GROUP_ROWS     = 200;
const DEFAULT_RAW_ROWS   = 40;
const MAX_RAW_ROWS       = 100;
const MAX_IN_VALUES      = 50;

class QueryError extends Error {}

/** `field` or `field:bucket` → { field, bucket }. */
function parseRef(ref) {
  const s = String(ref == null ? '' : ref).trim();
  const i = s.indexOf(':');
  if (i < 0) return { field: s, bucket: null };
  return { field: s.slice(0, i), bucket: s.slice(i + 1).toLowerCase() };
}

/**
 * Check what the model sent against the dataset and turn it into a plan.
 * Every name is looked up; anything unknown is a QueryError whose message is
 * written for the model, naming what IS there, so its next call can be right.
 */
function normalise(ds, input, visibleFields, shutReason) {
  const q = input && typeof input === 'object' ? input : {};
  const fieldNames = Object.keys(ds.fields);
  const known = name => Object.prototype.hasOwnProperty.call(ds.fields, name);
  const unknown = name => new QueryError(
    `"${String(name).slice(0, 40)}" is not a field of ${ds.key}. Its fields are: ${visibleFields.join(', ')}.`);
  const touched = new Set();

  // Filters.
  const rawFilters = Array.isArray(q.filters) ? q.filters : [];
  if (rawFilters.length > MAX_FILTERS) throw new QueryError(`At most ${MAX_FILTERS} filters.`);
  const filters = rawFilters.map(f => {
    const field = String((f && f.field) || '').trim();
    if (!known(field)) throw unknown(field);
    const op = String((f && f.op) || 'eq').toLowerCase();
    if (!OPS.includes(op)) throw new QueryError(`"${op.slice(0, 20)}" is not a filter. Use one of: ${OPS.join(', ')}.`);
    const type = ds.fields[field].type;
    let value = f ? f.value : undefined;
    if (op === 'in' || op === 'not_in') {
      if (!Array.isArray(value) || !value.length) throw new QueryError(`"${op}" on ${field} needs a list of values.`);
      if (value.length > MAX_IN_VALUES) throw new QueryError(`At most ${MAX_IN_VALUES} values in one "${op}".`);
      value = value.map(v => coerceFilterValue(type, v, field, op));
    } else if (op === 'between') {
      if (!Array.isArray(value) || value.length !== 2) throw new QueryError(`"between" on ${field} needs [low, high].`);
      value = value.map(v => coerceFilterValue(type, v, field, op));
    } else if (op !== 'is_empty' && op !== 'not_empty') {
      value = coerceFilterValue(type, value, field, op);
    }
    touched.add(field);
    return { field, op, value, type };
  });

  // Date window, on the dataset's own date field.
  const dateFrom = q.date_from == null || q.date_from === '' ? null : String(q.date_from).trim();
  const dateTo   = q.date_to   == null || q.date_to   === '' ? null : String(q.date_to).trim();
  if ((dateFrom || dateTo) && !ds.dateField) {
    throw new QueryError(`${ds.key} has no date to window on. Filter on one of its fields instead.`);
  }
  if (dateFrom && !isIsoDate(dateFrom)) throw new QueryError('date_from must be YYYY-MM-DD.');
  if (dateTo   && !isIsoDate(dateTo))   throw new QueryError('date_to must be YYYY-MM-DD.');
  if (dateFrom && dateTo && dateFrom > dateTo) throw new QueryError('date_from is after date_to.');
  if (dateFrom || dateTo) touched.add(ds.dateField);

  // Grouping.
  const rawGroup = Array.isArray(q.group_by) ? q.group_by : (q.group_by ? [q.group_by] : []);
  if (rawGroup.length > MAX_GROUP_BY) throw new QueryError(`Group by at most ${MAX_GROUP_BY} fields.`);
  const groupBy = rawGroup.map(ref => {
    const { field, bucket } = parseRef(ref);
    if (!known(field)) throw unknown(field);
    if (bucket) {
      if (ds.fields[field].type !== 'date') throw new QueryError(`Only a date can be grouped by ${bucket}; ${field} is not a date.`);
      if (!BUCKETS.includes(bucket)) throw new QueryError(`A date groups by one of: ${BUCKETS.join(', ')}.`);
    }
    touched.add(field);
    return { field, bucket, key: bucket ? `${field}_${bucket}` : field };
  });

  // Totals.
  const rawMetrics = Array.isArray(q.metrics) ? q.metrics : [];
  if (rawMetrics.length > MAX_METRICS) throw new QueryError(`At most ${MAX_METRICS} metrics.`);
  const metrics = rawMetrics.map(m => {
    const fn = String((m && m.fn) || '').toLowerCase();
    if (!FNS.includes(fn)) throw new QueryError(`"${fn.slice(0, 20)}" is not a metric. Use one of: ${FNS.join(', ')}.`);
    if (fn === 'count') return { fn, field: null, per: null, key: 'count' };
    const field = String((m && m.field) || '').trim();
    if (!known(field)) throw unknown(field);
    const type = ds.fields[field].type;
    if (['sum', 'avg', 'ratio', 'per_day'].includes(fn) && !NUMERIC.has(type)) {
      throw new QueryError(`${fn} needs a number; ${field} is ${type}.`);
    }
    if ((fn === 'min' || fn === 'max') && !(NUMERIC.has(type) || type === 'date')) {
      throw new QueryError(`${fn} needs a number or a date; ${field} is ${type}.`);
    }
    // A total that means nothing for this field is refused, with the right
    // method — never computed and labelled. sum, per_day and ratio all add
    // the field up; avg is refused only where the field says so.
    const def = ds.fields[field];
    if ((fn === 'sum' || fn === 'per_day' || fn === 'ratio') && def.noSum) {
      throw new QueryError(`${fn} of ${field} is refused — it adds ${field} up, and ${def.noSum}`);
    }
    if (fn === 'avg' && def.noAvg) throw new QueryError(`avg of ${field} is refused — ${def.noAvg}`);
    touched.add(field);
    if (fn === 'ratio') {
      const per = String((m && m.per) || '').trim();
      if (!known(per)) throw per ? unknown(per) : new QueryError('ratio needs `per`: the field to divide by.');
      if (!NUMERIC.has(ds.fields[per].type)) throw new QueryError(`ratio divides by a number; ${per} is ${ds.fields[per].type}.`);
      if (ds.fields[per].noSum) {
        throw new QueryError(`ratio per ${per} is refused — it adds ${per} up, and ${ds.fields[per].noSum}`);
      }
      // A pairing the page does not divide (quantity over every labor hour,
      // hauling included, where Cost Tracking leaves hauling out) is refused
      // with the one it does use — never computed as a rate it does not show.
      if (def.notPer && Object.prototype.hasOwnProperty.call(def.notPer, per)) {
        throw new QueryError(`ratio of ${field} per ${per} is refused — ${def.notPer[per]}`);
      }
      touched.add(per);
      return { fn, field, per, key: `${field}_per_${per}` };
    }
    if (fn === 'per_day') {
      if (!ds.dateField) throw new QueryError(`${ds.key} has no date, so there is nothing to count days by.`);
      touched.add(ds.dateField);
      return { fn, field, per: null, key: `${field}_per_day` };
    }
    return { fn, field, per: null, key: `${fn}_${field}` };
  });
  // The same total asked for twice would collide on its key.
  const seenKeys = new Set();
  for (const m of metrics) {
    if (seenKeys.has(m.key)) throw new QueryError(`${m.key} is asked for twice.`);
    seenKeys.add(m.key);
  }

  const grouped = groupBy.length > 0 || metrics.length > 0;
  if (grouped && !metrics.length) metrics.push({ fn: 'count', field: null, per: null, key: 'count' });

  // Columns, for a plain list of rows.
  let columns = null;
  if (!grouped) {
    const raw = Array.isArray(q.columns) ? q.columns : [];
    if (raw.length > MAX_COLUMNS) throw new QueryError(`At most ${MAX_COLUMNS} columns.`);
    columns = raw.map(c => String(c || '').trim()).filter(Boolean);
    for (const c of columns) { if (!known(c)) throw unknown(c); touched.add(c); }
  }

  // Order.
  let sort = null;
  if (q.sort && typeof q.sort === 'object' && q.sort.by) {
    const by = String(q.sort.by).trim();
    const dir = String(q.sort.dir || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const okGrouped = grouped && (groupBy.some(g => g.key === by || g.field === by) || metrics.some(m => m.key === by));
    if (grouped && !okGrouped) {
      throw new QueryError(`Sort a grouped result by a group or a metric: ${groupBy.map(g => g.key).concat(metrics.map(m => m.key)).join(', ')}.`);
    }
    if (!grouped && !known(by)) throw unknown(by);
    if (!grouped) touched.add(by);
    const g = grouped ? groupBy.find(x => x.key === by || x.field === by) : null;
    sort = { by: g ? g.key : by, dir };
  }

  const maxRows = grouped ? MAX_GROUP_ROWS : MAX_RAW_ROWS;
  const defRows = grouped ? DEFAULT_GROUP_ROWS : DEFAULT_RAW_ROWS;
  const want = Number(q.limit);
  const limit = Number.isFinite(want) && want >= 1 ? Math.min(Math.floor(want), maxRows) : defRows;

  // A field this caller's level elsewhere shuts (payIn) is refused by name,
  // with the level that would open it: never read as "not a field", and
  // never run as a column of blanks.
  if (typeof shutReason === 'function') {
    const why = [...touched].map(shutReason).filter(Boolean);
    if (why.length) {
      throw new QueryError(`Not at this user's access level: ${why.join('; ')}. Tell them their level does not include it and that an administrator can change it. Never estimate the figure, and never work it out from other figures.`);
    }
  }

  return { filters, dateFrom, dateTo, groupBy, metrics, columns, sort, limit, grouped, touched };
}

// The filters that ask whether a value IS one given.
const EXACT_OPS = new Set(['eq', 'ne', 'in', 'not_in']);

function coerceFilterValue(type, v, field, op) {
  if (v == null) throw new QueryError(`The filter on ${field} needs a value.`);
  if (NUMERIC.has(type)) {
    const n = toNumber(v);
    if (n == null) throw new QueryError(`${field} is a number; "${String(v).slice(0, 30)}" is not.`);
    // A price is matched (eq, ne, in, not_in) at the four decimals its rows
    // are kept to. A bound — gt, gte, lt, lte, between — is compared as
    // given: rounded, 0.04504 would become 0.045 and "under 0.04504" would
    // leave out the $0.045 line it should find.
    return type === 'price' && EXACT_OPS.has(op) ? r4(n) : n;
  }
  if (type === 'date') {
    const s = String(v).trim();
    if (!isIsoDate(s)) throw new QueryError(`${field} is a date; give it as YYYY-MM-DD.`);
    return s;
  }
  if (type === 'bool') {
    if (typeof v === 'boolean') return v;
    const s = String(v).trim().toLowerCase();
    if (['true', 'yes', '1'].includes(s)) return true;
    if (['false', 'no', '0'].includes(s)) return false;
    throw new QueryError(`${field} is true or false.`);
  }
  return String(v).trim().slice(0, 120);
}

// ── Running it ────────────────────────────────────────────────────────────

const lc = v => String(v == null ? '' : v).trim().toLowerCase();

function matches(row, f) {
  const v = row[f.field];
  const empty = v == null || v === '';
  if (f.op === 'is_empty')  return empty;
  if (f.op === 'not_empty') return !empty;
  // Every other test asks something of a value, and an unknown value answers
  // none of them — "cost under $500" must not sweep in the rows with no cost.
  if (empty) return f.op === 'ne' || f.op === 'not_in' || f.op === 'not_contains';

  if (NUMERIC.has(f.type) || f.type === 'date' || f.type === 'bool') {
    const a = v;
    switch (f.op) {
      case 'eq':  return a === f.value;
      case 'ne':  return a !== f.value;
      case 'in':  return f.value.includes(a);
      case 'not_in': return !f.value.includes(a);
      case 'gt':  return a >  f.value;
      case 'gte': return a >= f.value;
      case 'lt':  return a <  f.value;
      case 'lte': return a <= f.value;
      case 'between': return a >= f.value[0] && a <= f.value[1];
      case 'contains': case 'starts_with': return lc(a).includes(lc(f.value));
      case 'not_contains': return !lc(a).includes(lc(f.value));
      default: return false;
    }
  }
  const a = lc(v);
  switch (f.op) {
    case 'eq':  return a === lc(f.value);
    case 'ne':  return a !== lc(f.value);
    case 'in':  return f.value.some(x => lc(x) === a);
    case 'not_in': return !f.value.some(x => lc(x) === a);
    case 'contains':     return a.includes(lc(f.value));
    case 'not_contains': return !a.includes(lc(f.value));
    case 'starts_with':  return a.startsWith(lc(f.value));
    case 'gt':  return a >  lc(f.value);
    case 'gte': return a >= lc(f.value);
    case 'lt':  return a <  lc(f.value);
    case 'lte': return a <= lc(f.value);
    case 'between': return a >= lc(f.value[0]) && a <= lc(f.value[1]);
    default: return false;
  }
}

function newAcc() {
  return { count: 0, sum: new Map(), n: new Map(), min: new Map(), max: new Map(), distinct: new Map(), days: new Set(),
    ratio: new Map(), perDays: new Map(), heldDistinct: new Map() };
}

/**
 * Each field is added in ONCE per row, however many metrics read it: a sum
 * and an average of the same field asked together must not count it twice.
 */
function accFields(metrics) {
  const values = new Set(), distinct = new Set(), ratios = new Map(), perDays = new Set();
  for (const m of metrics) {
    if (m.fn === 'count') continue;
    if (m.fn === 'count_distinct') { distinct.add(m.field); continue; }
    values.add(m.field);
    if (m.per) values.add(m.per);
    if (m.fn === 'ratio') ratios.set(ratioKey(m.field, m.per), [m.field, m.per]);
    if (m.fn === 'per_day') perDays.add(m.field);
  }
  return { values: [...values], distinct: [...distinct], ratios: [...ratios.values()], perDays: [...perDays] };
}

const ratioKey = (field, per) => `${field}\u0000${per}`;

/**
 * One row into a bucket. `held` (a Set, or null) names the fields this
 * login's level does not show on this row: a ratio takes neither side of a
 * row where either side is held, and a per-day figure does not count that
 * row's day, so a rate is never the shown amounts over every row's hours.
 */
function accumulate(acc, row, fields, dateField, held) {
  acc.count++;
  if (dateField && row[dateField]) acc.days.add(row[dateField]);
  for (const [f, per] of fields.ratios || []) {
    if (held && (held.has(f) || held.has(per))) continue;
    const k = ratioKey(f, per);
    let r = acc.ratio.get(k);
    if (!r) acc.ratio.set(k, (r = { top: 0, nTop: 0, bot: 0, nBot: 0 }));
    if (typeof row[f] === 'number') { r.top += row[f]; r.nTop++; }
    if (typeof row[per] === 'number') { r.bot += row[per]; r.nBot++; }
  }
  for (const f of fields.perDays || []) {
    if (held && held.has(f)) continue;
    if (!acc.perDays.has(f)) acc.perDays.set(f, new Set());
    if (dateField && row[dateField]) acc.perDays.get(f).add(row[dateField]);
  }
  for (const f of fields.distinct) {
    // How many rows held it: over rows that ALL held it, a count of its
    // distinct values is not 0 but not shown (finishMetric).
    if (held && held.has(f)) acc.heldDistinct.set(f, (acc.heldDistinct.get(f) || 0) + 1);
    const v = row[f];
    if (v == null || v === '') continue;
    if (!acc.distinct.has(f)) acc.distinct.set(f, new Set());
    acc.distinct.get(f).add(lc(v));
  }
  for (const f of fields.values) {
    const v = row[f];
    if (v == null || v === '') continue;
    if (typeof v === 'number') {
      acc.sum.set(f, (acc.sum.get(f) || 0) + v);
      acc.n.set(f, (acc.n.get(f) || 0) + 1);
    }
    if (!acc.min.has(f) || v < acc.min.get(f)) acc.min.set(f, v);
    if (!acc.max.has(f) || v > acc.max.get(f)) acc.max.set(f, v);
  }
}

function finishMetric(ds, acc, m) {
  const type = m.field ? ds.fields[m.field].type : 'number';
  // Money to cents; a price (min, max or average of one) and every other
  // figure to four decimals.
  const out = v => (v == null ? null : (type === 'money' && m.fn !== 'ratio' ? money(v) : r4(v)));
  switch (m.fn) {
    case 'count': return acc.count;
    // Over rows that every one held the field, there are no values to count
    // (heldOn): blank (null), never 0 — HELD_FIGURES_LIMIT, and the panel's
    // "Not shown at your level" (groupedHeldMarks). Rows that show it, or
    // simply have nothing on file, count as before.
    case 'count_distinct':
      if (acc.distinct.has(m.field)) return acc.distinct.get(m.field).size;
      return acc.count && acc.heldDistinct.get(m.field) === acc.count ? null : 0;
    case 'sum': return acc.n.get(m.field) ? out(acc.sum.get(m.field)) : null;
    case 'avg': return acc.n.get(m.field) ? out(acc.sum.get(m.field) / acc.n.get(m.field)) : null;
    case 'min': return acc.min.has(m.field) ? (type === 'date' ? acc.min.get(m.field) : out(acc.min.get(m.field))) : null;
    case 'max': return acc.max.has(m.field) ? (type === 'date' ? acc.max.get(m.field) : out(acc.max.get(m.field))) : null;
    case 'ratio': {
      // Its own sums: over the rows that show both sides (accumulate).
      const r = acc.ratio.get(ratioKey(m.field, m.per)) || { nTop: 0, nBot: 0 };
      const top = r.nTop ? r.top : null;
      const bot = r.nBot ? r.bot : null;
      // Nothing to divide by is an unknown rate, not an infinite or a zero one.
      if (top == null || !bot) return null;
      // A field that is a rate's basis only above zero (site hours: where
      // correction rows leave a group's total at or below zero, Cost Tracking
      // shows no rate) gives no rate there either, on either side of it.
      const positive = f => !ds.fields[f].rateNeedsPositive || (f === m.field ? top : bot) > 0;
      if (!positive(m.field) || !positive(m.per)) return null;
      return r4(top / bot);
    }
    case 'per_day': {
      const top = acc.n.get(m.field) ? acc.sum.get(m.field) : null;
      // The days of the rows that show the figure (accumulate).
      const days = acc.perDays.get(m.field) || acc.days;
      return top == null || !days.size ? null : r4(top / days.size);
    }
    default: return null;
  }
}

/*
 * Held marks (the panel's "Not shown at your level"). A grouped row's or the
 * totals' cell is marked only where its figure is blank AND every row behind
 * it held that figure (heldOn): a group that mixes held rows with rows that
 * simply have nothing on file keeps the plain "no value on file" dash. A
 * count of rows never is (it is never blank); a count of distinct values is,
 * where every row behind it held its field (finishMetric leaves it blank
 * there, never 0). Nothing here reads a value the login is not shown: only
 * which fields heldOn named.
 */
const blankValue = v => v == null || v === '';
function newHeldCount() { return { n: 0, by: new Map() }; }
const heldMetric = m => m.fn !== 'count' && typeof m.field === 'string';
function countHeld(t, plan, h) {
  t.n++;
  if (!h) return;
  const add = k => t.by.set(k, (t.by.get(k) || 0) + 1);
  for (const g of plan.groupBy) if (h.has(g.field)) add(`g:${g.key}`);
  for (const m of plan.metrics) {
    if (heldMetric(m) && (h.has(m.field) || (m.fn === 'ratio' && m.per && h.has(m.per)))) add(`m:${m.key}`);
  }
}
function heldKeysOf(plan, o, t) {
  if (!t || !t.n || !t.by.size) return [];
  const every = k => t.by.get(k) === t.n;
  const keys = [];
  for (const g of plan.groupBy) if (blankValue(o[g.key]) && every(`g:${g.key}`)) keys.push(g.key);
  for (const m of plan.metrics) if (heldMetric(m) && blankValue(o[m.key]) && every(`m:${m.key}`)) keys.push(m.key);
  return keys;
}
function groupedHeldMarks(plan, rows, [totals, allHeld]) {
  const rowMarks = rows.map(([o, t]) => { const k = heldKeysOf(plan, o, t); return k.length ? k : null; });
  const totalMarks = heldKeysOf(plan, totals, allHeld).filter(k => plan.metrics.some(m => m.key === k));
  if (!rowMarks.some(Boolean) && !totalMarks.length) return null;
  return { rows: rowMarks, ...(totalMarks.length ? { totals: totalMarks } : {}) };
}

function compare(a, b) {
  if (a == null && b == null) return 0;
  if (a == null) return 1;           // unknowns last, whichever way
  if (b == null) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

function columnInfo(ds, key, label) {
  const f = ds.fields[key];
  return { key, label: label || (f && f.label) || key.replace(/_/g, ' '), type: f ? f.type : 'number' };
}

function metricLabel(ds, m) {
  const name = f => (ds.fields[f] && ds.fields[f].label) || f.replace(/_/g, ' ');
  switch (m.fn) {
    case 'count': return 'Records';
    case 'count_distinct': return `Distinct ${name(m.field)}`;
    case 'sum': return `Total ${name(m.field)}`;
    case 'avg': return `Average ${name(m.field)}`;
    case 'min': return `Lowest ${name(m.field)}`;
    case 'max': return `Highest ${name(m.field)}`;
    case 'ratio': return `${name(m.field)} per ${name(m.per)}`;
    case 'per_day': return `${name(m.field)} per day`;
    default: return m.key;
  }
}

function metricType(ds, m) {
  if (m.fn === 'count' || m.fn === 'count_distinct' || m.fn === 'ratio' || m.fn === 'per_day') return 'number';
  return ds.fields[m.field] ? ds.fields[m.field].type : 'number';
}

const BASE_LIMITS = [
  'These rows are the company\'s own records, filtered, grouped and totalled by this server exactly as the `query` echoed here says. Every figure in them is real. Anything you work out from them — a difference, a share, a rate — show the figures it came from.',
  'A null is UNKNOWN, never zero: a total of nothing but blanks is null, and a row with no value was left out of a sum rather than counted as 0. Say "not recorded" rather than "none".',
  'If `excludedDivisions` is not empty, those divisions\' rows are NOT in these figures, for the reason given. Never present a total as company-wide or division-wide when a division was left out — say which one and why.',
  'If `loadCapped` is true the read stopped at its row ceiling, so totals are a floor, not the figure. Ask again with a narrower date_from/date_to or a filter.',
  'If `truncated` is true there are more groups or rows than were returned; `matchedRows` / `groupCount` say how many. The totals in `totals` cover everything matched, not just the rows shown.',
  'If `unreadable` is not empty, what it names was there but could not be read just now, and its rows are NOT in these figures. Say which, and never report it as having nothing.',
];

// Added only to a digest that carries `notCovered`.
const NOT_COVERED_LIMIT = '`notCovered` names part of what was asked for that this record does not keep at all (not a failed read): nothing from it is in these figures, so never answer "none" or "nobody" for that part — say the record does not cover it.';

// ── A file's link ─────────────────────────────────────────────────────────

const LINK_KINDS = new Set(['vault']);
const LINK_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * The link a dataset's `link.of` gives for one loaded row, checked: a known
 * kind, the row's own division (one this caller was cleared for, since every
 * other row has been dropped already) and an id of plain characters. Anything
 * else is no link at all.
 */
function cleanLink(ds, raw) {
  let l;
  try { l = ds.link.of(raw); } catch { return null; }
  if (!l || typeof l !== 'object' || !LINK_KINDS.has(l.kind)) return null;
  const division = String(l.division == null ? '' : l.division);
  const id = String(l.id == null ? '' : l.id);
  if (!LINK_ID.test(id)) return null;
  if (ds.divisions && (!ds.divisions.includes(division) || division !== raw.division)) return null;
  // The file's size in bytes, where the dataset knows it (a positive whole
  // number, else left out): the widget's preview uses it only to decide
  // whether a file is small enough to show under an answer without a tap. It
  // is the same figure the row's own size column carries.
  const size = Number(l.sizeBytes);
  return Number.isSafeInteger(size) && size > 0 ? { kind: l.kind, division, id, sizeBytes: size } : { kind: l.kind, division, id };
}

// ── A job name that matched nothing ───────────────────────────────────────

// The filters that ask for a job BY NAME. A negative one (ne, not_in,
// not_contains) finding nothing is not a misspelt job.
const NAME_OPS = new Set(['eq', 'contains', 'starts_with', 'in']);

/**
 * When a query found nothing, the QueryError that says which job it may have
 * meant, or null. For each filter on a `jobName` field whose typed name no
 * job read here carries — neither a row nor a job on the lists the loader
 * read (`listed`); a name one of them carries is not a typo, and the empty
 * answer stands — the names among those that come close
 * (fuzzy.closestNames). Both are only what this query loaded for the
 * divisions this caller may read, so a job it may not read is never named.
 * Nothing close is no correction: the empty result stands.
 */
function jobNameCorrection(ds, plan, rows, listed = []) {
  const parts = [];
  let field = null;
  for (const f of plan.filters) {
    const def = ds.fields[f.field];
    if (!def || def.jobName !== true || def.type !== 'text' || !NAME_OPS.has(f.op)) continue;
    let names = null;
    for (const typed of Array.isArray(f.value) ? f.value : [f.value]) {
      const one = { field: f.field, op: f.op === 'in' ? 'eq' : f.op, value: typed, type: f.type };
      if (rows.some(r => matches(r, one)) || listed.some(n => matches({ [f.field]: n }, one))) continue;
      if (!names) names = [...new Set(rows.map(r => r[f.field]).concat(listed).filter(v => v != null && v !== ''))];
      const close = fuzzy.closestNames(typed, names);
      if (!close.length) continue;
      parts.push(`No job matches "${safeText(typed, 120)}". The closest job names this user can read: ${close.map(n => `"${n}"`).join(', ')}.`);
      if (!field) field = f.field;
    }
  }
  if (!parts.length) return null;
  return new QueryError(`${parts.join(' ')} Ask again with ${field} eq the name you mean, and say in your answer which job you used.`);
}

/**
 * The job names a query asked for that match no job this caller can read and
 * are close to none of them either: the empty answer stands (never "does not
 * exist"), but the model is told the name matched no job, so an empty list of
 * a job's invoices or cost is never read as that job having none.
 */
function unmatchedJobNames(ds, plan, listed) {
  const out = [];
  for (const f of plan.filters) {
    const def = ds.fields[f.field];
    if (!def || def.jobName !== true || def.type !== 'text' || !NAME_OPS.has(f.op)) continue;
    for (const typed of Array.isArray(f.value) ? f.value : [f.value]) {
      const one = { field: f.field, op: f.op === 'in' ? 'eq' : f.op, value: typed, type: f.type };
      if (!listed.some(n => matches({ [f.field]: n }, one))) out.push(safeText(typed, 120));
    }
  }
  return out;
}
/**
 * The archived jobs a query's job filter names, from the archived jobs' names
 * its loader read with the job lists (`archivedJobs`, only for a login that
 * may see them): an archived job is off the job list, so its name matches no
 * listed job, and the answer is that it is archived — never the nearest
 * listed job, never "no rows".
 */
function archivedJobsAsked(ds, plan, listed, archived) {
  if (!Array.isArray(archived) || !archived.length) return [];
  const names = archived.map(n => cleanValue('text', n)).filter(Boolean);
  const out = [];
  for (const f of plan.filters) {
    const def = ds.fields[f.field];
    if (!def || def.jobName !== true || def.type !== 'text' || !NAME_OPS.has(f.op)) continue;
    for (const typed of Array.isArray(f.value) ? f.value : [f.value]) {
      const one = { field: f.field, op: f.op === 'in' ? 'eq' : f.op, value: typed, type: f.type };
      if (listed.some(n => matches({ [f.field]: n }, one))) continue;
      for (const n of names) if (matches({ [f.field]: n }, one) && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

/**
 * Does this query's filter name a job, by a field marked jobName, that no
 * listed job matches? Only then can the answer be that the job is archived.
 */
function unlistedJobNameAsked(ds, plan, listed) {
  return plan.filters.some(f => {
    const def = ds.fields[f.field];
    if (!def || def.jobName !== true || def.type !== 'text' || !NAME_OPS.has(f.op)) return false;
    return (Array.isArray(f.value) ? f.value : [f.value]).some(typed => {
      const one = { field: f.field, op: f.op === 'in' ? 'eq' : f.op, value: typed, type: f.type };
      return !listed.some(n => matches({ [f.field]: n }, one));
    });
  });
}

// ── One-job reads ─────────────────────────────────────────────────────────
//
// A question about one job (or a few) used to read every listed job's rows
// and keep that job's only after the load: slow, and on a read with a row
// ceiling (daily_entries' DAILY_ROW_CAP) a company's newer entries could
// push the asked-for job's older ones out of the read. A dataset whose rows
// each belong to one job on the job lists its loader reads may declare
// `jobFields`: the fields every row takes from its job's record alone (the
// job's name, its number), so a row's value there is its job's. Its loader
// is then handed `scope.jobsWanted`, and may leave out of its read the jobs
// no row of which could be in the answer.
//
// THE RULE. A row is in the answer only if every filter passes on it (the
// filters are ANDed; there is no OR). For a filter on a jobFields field, the
// row's value is its job's value, shaped by cleanValue exactly as the row
// will be, so matches() over the job's own values answers for every row of
// that job. A job that fails such a filter has no row in the answer, and
// leaving its id out of the read changes nothing in it. So a job is kept iff
// every such filter passes on its own values — the engine's own matches()
// and cleanValue(), nothing written twice — and it narrows only where that
// is decided by the job record alone:
//   - only filters on jobFields with eq, in, contains or starts_with. A
//     negation (ne, not_in, not_contains), a blank test, a range, or any
//     filter on another field (a row's cost code, employee, date, text)
//     narrows nothing; with no filter of the first kind nothing is narrowed.
//   - never where a job name asked for (a jobName filter, NAME_OPS) matches
//     no listed job — a misspelt, archived or unlisted name. The answer is
//     then worked out from every row read (jobNameCorrection takes its
//     candidates from the rows in read order before the lists), so that
//     read stays whole, exactly as it was.
// Narrowing only ever removes ids from the ones the loader already read off
// the lists for the divisions this login was cleared for; it never adds one,
// and the division, level and tab scoping is untouched. Where no job is left
// the read finds no rows, which is what the filter would have left.
//
// jobsWanted(listed) → null (read every listed job, as before) or a test of
// one job's row values ({ [field]: value } for the jobFields), true to keep.
// `listed` must be the job names the loader hands back as `jobNames`: the
// engine checks, and reads again without narrowing where they differ. A
// jobFields field is one the loader never holds back on a row (heldOn).
const NARROW_OPS = new Set(['eq', 'in', 'contains', 'starts_with']);
// Test-only: scripts/test-mathis-one-job-reads-sql.js turns this off to run
// the read every listed job takes beside the narrowed one. Never at run time.
const oneJobReads = { on: true };

function jobsWantedFor(ds, plan) {
  if (!oneJobReads.on || !Array.isArray(ds.jobFields) || !ds.jobFields.length) return null;
  const by = plan.filters.filter(f => ds.jobFields.includes(f.field) && NARROW_OPS.has(f.op));
  if (!by.length) return null;
  return listed => {
    const names = (Array.isArray(listed) ? listed : []).map(n => cleanValue('text', n)).filter(Boolean);
    if (unlistedJobNameAsked(ds, plan, names)) return null;
    return job => {
      if (!job || typeof job !== 'object') return true;
      const o = {};
      for (const f of by) o[f.field] = cleanValue(ds.fields[f.field].type, job[f.field], ds.fields[f.field].cap);
      return by.every(f => matches(o, f));
    };
  };
}

const sameList = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);

const ARCHIVED_JOB_LIMIT = '`archivedJobs` names a job asked for that is ARCHIVED: it is off the job list, so none of its figures are in these rows. Say it is archived and that the Jobs tab lists it under Archived jobs — never that it has nothing, and never answer with another job.';
const UNREAD_FIGURES_LIMIT = '`unreadFigures` names something that could not be read just now on rows that ARE here: every row is in the answer, but the figure it gives is blank (null) on them. Say that figure could not be read — never 0, never "none", and never that the rows are missing. A filter or group on it could not be applied, so an empty answer filtered on it is "could not be read", not none.';

const HELD_FIGURES_LIMIT = '`heldFigures` names a figure left blank (null) on some rows because this login\'s level does not show it there: the rows are real and counted, but on those rows that figure is not shown. Say it is not shown at their level, and which level would show it — never 0, never "none", never that it could not be read, and never work it out from other figures. A total, average or rate on it covers only the rows that show it; a group or sort on it puts the rows that do not show it under a blank, which means not shown, never none. A filter on it cannot be checked on the rows that do not show it, so those rows are left out of the answer and counted in heldFigures: an empty or smaller answer filtered on it is not "none". Each held figure is also listed in `excludedDivisions` (what, and why), which is how the panel under the table shows it: there it means that figure on those rows is not in these figures, not that the rows are missing.';

// The reason a held figure gives when its loader names none.
const HELD_WHY = 'not shown at this login\'s level';

const UNMATCHED_JOB_LIMIT = '`unmatchedJobs` names a job asked for that matches no job this user can read, under any spelling close to it. The empty answer is about that name, not about a job: never say the job has no rows (no invoices, no cost, nothing logged). Ask the user which job they mean — never say the job does not exist.';

// ── What the document maker reads (server only) ──────────────────────────
// Which cells of a result this login's level holds back, for
// api/lib/doc-make.js. It rides on `made`, beside `digest` and `used`: never
// serialised, never in the model's copy or the page's. A grouped cell is
// all-held when every row it was fed holds the metric's field (or a ratio's
// `per`) back: its figure (blank, as finishMetric leaves a distinct count
// over such rows) says nothing, so the maker prints the held words there. A bare count reads no
// field and is never held. A group's key is held when a row it was fed holds
// the grouped field back (the loader blanks it, so those rows fall into the
// blank group): the maker prints the held words there too, never "—".
const MADE_MONEY = new Set(['money', 'price']);
function madeTally(ds, metrics, groupBy) {
  const watch = metrics.filter(m => m.fn !== 'count' && m.field)
    .map(m => [m.key, [m.field].concat(m.per ? [m.per] : [])]);
  const keyWatch = (groupBy || []).filter(g => g && g.field).map(g => [g.key, g.field]);
  return {
    fresh: () => ({ rows: 0, held: new Map(), keys: new Map() }),
    add(t, held) {
      t.rows++;
      if (!held) return;
      for (const [k, fs] of watch) if (fs.some(f => held.has(f))) t.held.set(k, (t.held.get(k) || 0) + 1);
      for (const [k, f] of keyWatch) if (held.has(f)) t.keys.set(k, (t.keys.get(k) || 0) + 1);
    },
    all: (t, k) => Boolean(t) && t.rows > 0 && t.held.get(k) === t.rows,
    some: (t, k) => Boolean(t) && (t.held.get(k) || 0) > 0 && t.held.get(k) < t.rows,
    // A key held on every row of its group ('all'), or on some of them, the
    // others with no value on file ('some').
    key: (t, k) => (!t || !(t.keys.get(k) > 0) ? null : t.keys.get(k) === t.rows ? 'all' : 'some'),
    // A metric that carries dollars: a sum, average, extreme or per-day of a
    // money or price field, or a ratio with one on either side.
    money: m => m.fn !== 'count' && m.fn !== 'count_distinct'
      && [m.field, m.per].some(f => f && ds.fields[f] && MADE_MONEY.has(ds.fields[f].type)),
  };
}

/**
 * Run one query for this caller. Returns { digest } or { error } — the error
 * a sentence addressed to the model, never a thrown exception — and, beside
 * either, `used`: the keys of what this return drew on (../mathis-share.js
 * engineKeys), never inside the digest and never shown to the model.
 */
async function runQuery(c, registry, input) {
  const key = String((input && input.dataset) || '').trim();
  const ds = registry.get(key);
  // The keys of one return, by which return it is; a builder that fails
  // makes this call the owner's only (share.safeKeys).
  const usedAt = (stage, s) => share.safeKeys(
    () => share.engineKeys(stage, ds, Object.assign({ authz: c && c.authz }, s)), c && c.authz ? c.authz.userId : undefined);
  if (!ds) {
    const offered = [...registry.values()].filter(d => reachOf(d, c.authz).size).map(d => d.key);
    return { error: `There is no dataset called "${key.slice(0, 40)}" available to this user. Available: ${offered.join(', ') || 'none'}.`,
      used: usedAt('no-dataset', { offered }) };
  }
  const human = d => (ds.divisionLabel ? ds.divisionLabel(d) : d);
  const reach = reachOf(ds, c.authz);
  // Divisions this caller holds that the dataset's floor or gate shuts out:
  // named back with the reason, never left to vanish from the answer.
  const below = heldBelow(ds, c.authz, reach);
  if (!reach.size) {
    // A dataset kept only for divisions this login holds none of (Turf's
    // contract by year, to a Paving login): no level of theirs would get
    // it, so it is never put down to their level.
    if (Array.isArray(ds.divisions) && ds.divisions.length && c.authz
      && !ds.divisions.some(d => ctx.resolveDivision(d, c.authz) === d)) {
      return { error: 'That dataset is not available to this user: it is kept only for divisions they do not work in, so it is not a matter of their access level. Tell them it is not kept for their divisions — do not name divisions they cannot see.',
        used: usedAt('kept-elsewhere', {}) };
    }
    const why = below.length ? ` (${below.map(b => `${human(b.division)}: ${b.reason}`).join('; ')})` : '';
    return { error: `That dataset is not available at this user's access level${why}. Tell them so — do not name divisions they cannot see.`,
      used: usedAt('below', { below }) };
  }

  // What the caller could see in the most generous of their divisions bounds
  // which field names they are even told about: a field open — level and
  // tab — in at least one of them.
  const visibleFields = Object.keys(ds.fields).filter(f => [...reach].some(([d, t]) => fieldOpen(ds, c.authz, d, t, f)));

  // The fields refused by their payIn (each named with this login's level in
  // that division, payShutReason): their keys record that division too.
  const payShut = [];
  let plan;
  try {
    plan = normalise(ds, input, visibleFields, f => {
      const why = payShutReason(ds, c.authz, f);
      if (why) payShut.push(f);
      return why;
    });
  } catch (err) {
    if (err instanceof QueryError) return { error: err.message, used: usedAt('fields', { visibleFields, payShut }) };
    throw err;
  }

  // A plain list with no columns named shows the dataset's usual columns that
  // this caller may see — level and tab — in EVERY division they reach, so
  // the default never costs them a division.
  if (!plan.grouped && !plan.columns.length) {
    plan.columns = (ds.defaultColumns || Object.keys(ds.fields))
      .filter(f => ds.fields[f] && [...reach].every(([d, t]) => fieldOpen(ds, c.authz, d, t, f))).slice(0, MAX_COLUMNS);
    plan.columns.forEach(f => plan.touched.add(f));
  }

  // The level this query needs: the dataset's floor and every field it touches.
  let need = ds.minTier || 'basic';
  for (const f of plan.touched) {
    const n = ds.fields[f].need || 'basic';
    if (TIER_RANK[n] > TIER_RANK[need]) need = n;
  }
  const fieldsNeeding = [...plan.touched].filter(f => TIER_RANK[ds.fields[f].need || 'basic'] > TIER_RANK[ds.minTier || 'basic']);

  // Rows carry a division's KEY; a filter may name it by its label
  // ("Kiewit Pinetree") as the user would. Either is turned into the key here,
  // so the filter below and the narrowing that follows agree.
  if (ds.divisions) {
    const toKey = v => {
      const s = lc(v);
      const hit = ds.divisions.find(d => d === s || lc(ds.divisionLabel ? ds.divisionLabel(d) : d) === s);
      return hit || v;
    };
    for (const f of plan.filters) {
      if (f.field !== 'division' || f.value == null) continue;
      f.value = Array.isArray(f.value) ? f.value.map(toKey) : toKey(f.value);
    }
  }

  // A division filter narrows which divisions are read at all.
  let divisionsWanted = null;
  if (ds.divisions) {
    const df = plan.filters.find(f => f.field === 'division' && (f.op === 'eq' || f.op === 'in'));
    if (df) {
      const want = (Array.isArray(df.value) ? df.value : [df.value]).map(lc);
      divisionsWanted = new Set(ds.divisions.filter(d => want.includes(d)));
    }
  }

  const allowed = [];
  const excluded = [];
  for (const [d, t] of reach) {
    if (divisionsWanted && !divisionsWanted.has(d)) continue;
    if (!atLeast(t, need)) {
      const what = fieldsNeeding.map(f => fieldLabel(ds, f)).join(', ') || 'this data';
      excluded.push({
        division: d,
        // Named by their labels, as the page names them: the reason reaches
        // the user, who never sees a field's id.
        reason: ds.readVia
          // Reached through other divisions: what its figures ask for, in
          // the dataset's own words, and this login's level in each
          // division it reaches it through.
          ? `${what} needs ${typeof ds.needWords === 'function' ? ds.needWords(d, c.authz) : ds.needWords}; this login holds ${viaLevels(ds, c.authz)}`
          : `${what} needs ${needWordsFor(ds, c.authz, d, [...plan.touched])} in this division; `
            + (ctx.resolveDivision(d, c.authz) === d
              ? `this login holds ${LEVEL_WORDS[auth.levelFor(c.authz, d)] || TIER_WORDS[t]}`
              : `the user holds ${TIER_WORDS[t]}`),
      });
      continue;
    }
    // The level is enough; a field it touches may still be on a tab this
    // level does not open in a job division (job money, at level 1 and 2).
    const shut = tabBlockReason(ds, c.authz, d, [...plan.touched]);
    if (shut) excluded.push({ division: d, reason: shut });
    else allowed.push(d);
  }
  // A division held below the dataset's floor is left out of every query on
  // it, and named — a filter naming it gets the reason, not "not available".
  for (const b of below) {
    if (divisionsWanted && !divisionsWanted.has(b.division)) continue;
    excluded.push(b);
  }
  if (ds.divisions) excluded.sort((a, b) => ds.divisions.indexOf(a.division) - ds.divisions.indexOf(b.division));
  if (!allowed.length) {
    if (excluded.length) {
      return { error: `Not at this user's access level: ${excluded.map(e => e.reason).join('; ')}. Tell them their level does not include it and that an administrator can change it. Never estimate the figure.`,
        used: usedAt('excluded', { excluded }) };
    }
    return { error: 'None of the divisions that filter names are available to this user. Tell them you cannot see it — do not name other divisions.',
      used: usedAt('none-named', { named: divisionsWanted ? [...divisionsWanted] : [] }) };
  }
  // What a read of `allowed` drew on, for every return from here on.
  const read = () => ({ reach, plan, allowed });

  // Load. A dataset reads only the divisions in `allowed` and the window; a
  // division that could not be read comes back in `unreadable`, never as no
  // rows.
  let loaded;
  // One-job reads (jobsWantedFor): the job names a loader narrowed its read
  // with, held against the names it hands back.
  const jobsWanted = jobsWantedFor(ds, plan);
  let narrowedWith = null;
  const scopeOf = narrow => ({
    divisions: ds.divisions ? allowed : null,
    from: plan.dateFrom, to: plan.dateTo,
    tiers: new Map(allowed.map(d => [d, reach.get(d)])),
    // The fields this query touches: a loader may skip a read that only
    // fields not asked for would use. Never a reason to give one more.
    fields: [...plan.touched],
    ...(narrow && jobsWanted ? {
      jobsWanted: listed => {
        const test = jobsWanted(listed);
        if (test) narrowedWith = listed;
        return test;
      },
    } : {}),
  });
  try {
    loaded = await ds.load(c, scopeOf(true));
    if (narrowedWith && !sameList(narrowedWith, loaded && loaded.jobNames)) {
      console.error(`[mathis-data] ${ds.key}: narrowed with job names other than the ones it read; reading every listed job`);
      narrowedWith = null;
      loaded = await ds.load(c, scopeOf(false));
    }
  } catch (err) {
    // A loader that knows its record does not hold what was asked (not a
    // failed read) says so in its own words.
    if (err instanceof QueryError) return { error: err.message, used: usedAt('read', read()) };
    console.error(`[mathis-data] ${ds.key} load failed:`, err.message);
    return { error: `${ds.label} could not be read just now. Say so — do not answer from anything else.`, used: usedAt('read', read()) };
  }
  let rawRows = Array.isArray(loaded) ? loaded : (loaded && loaded.rows) || [];
  // Every loader is asked for `allowed` only, and every one reads only that.
  // This holds them to it: a row from any other division is dropped here, so
  // one loader that forgets to narrow is a bug in a log, not another
  // division's figures in an answer.
  if (ds.divisions) {
    const ok = new Set(allowed);
    const kept = rawRows.filter(r => r && ok.has(r.division));
    if (kept.length !== rawRows.length) {
      console.error(`[mathis-data] ${ds.key}: dropped ${rawRows.length - kept.length} row(s) outside the divisions this caller may read`);
      rawRows = kept;
    }
  }
  const loadCapped = Boolean(loaded && loaded.capped);
  // What could not be read, as the model is told it: a division by its label,
  // anything else (a book, a job, a rate) as text — and every one through
  // safeText, since a job name in it is whatever a colleague typed.
  const unreadable = ((loaded && loaded.unreadable) || []).map(u => safeText(human(u)));
  // A figure that could not be read on rows that ARE here (a division's
  // bonus percentages, so its jobs' bonus amount): every row is in the
  // answer with that figure blank. Not `unreadable`, which says rows are
  // missing, and no reason to stop the job-name checks below — the job list
  // itself was read.
  const unreadFigures = (loaded && Array.isArray(loaded.unreadFigures) ? loaded.unreadFigures : []).map(u => safeText(u));
  // The fields of those figures, where the loader names them and they could
  // not be read on EVERY row (unreadFields): the panel draws a blank in
  // their columns as "could not be read", never as nothing on file.
  const unreadFields = new Set(unreadFigures.length && loaded && Array.isArray(loaded.unreadFields)
    ? loaded.unreadFields.filter(f => typeof f === 'string' && Object.prototype.hasOwnProperty.call(ds.fields, f)) : []);
  // What the record does not keep at all (days before today on a board that
  // starts today). Shown, but never counted as a failed read.
  const notCovered = (loaded && Array.isArray(loaded.notCovered) ? loaded.notCovered : []).map(u => safeText(u));
  if (unreadable.length && unreadable.length >= allowed.length && !rawRows.length) {
    return { error: `${ds.label} could not be read just now (${unreadable.join(', ')}). Say so — do not answer from anything else, and never as zero.`,
      used: usedAt('read', read()) };
  }

  // Shape every row through the field list: types fixed, text made safe.
  // A file's link is read off the loaded row here, and kept beside the shaped
  // row rather than in it: nothing outside the field list is ever a column.
  const linkOf = new WeakMap();
  // The loaded row behind each shaped one, for a loader whose held-figures
  // note is worked out over the rows the query matched.
  const rawOf = new WeakMap();
  const rows = rawRows.map(r => {
    const o = {};
    for (const [name, f] of Object.entries(ds.fields)) o[name] = cleanValue(f.type, r[name], f.cap);
    if (ds.link) {
      const l = cleanLink(ds, r);
      if (l) linkOf.set(o, l);
    }
    rawOf.set(o, r);
    return o;
  });

  const dateField = ds.dateField;
  const inWindow = r => {
    if (!plan.dateFrom && !plan.dateTo) return true;
    const d = r[dateField];
    if (!d) return false;
    return (!plan.dateFrom || d >= plan.dateFrom) && (!plan.dateTo || d <= plan.dateTo);
  };
  // The fields this login's level does not show on a row (`heldOn`, the
  // loader's): blank there, but not because nothing is on file. A filter on
  // one cannot be checked on that row, so the row is not matched — "no
  // invoice number" and "not paid" must not sweep it in — and it is named in
  // the held note instead, so an empty answer is never "none".
  const heldOf = new WeakMap();
  const heldOn = r => {
    if (!loaded || typeof loaded.heldOn !== 'function') return null;
    if (heldOf.has(r)) return heldOf.get(r);
    let h = null;
    try {
      const list = loaded.heldOn(rawOf.get(r));
      if (list && typeof list[Symbol.iterator] === 'function') { h = new Set(list); if (!h.size) h = null; }
    } catch (err) { console.error(`[mathis-data] ${ds.key}: held fields failed:`, err.message); }
    heldOf.set(r, h);
    return h;
  };
  const heldFilter = (r, f) => { const h = heldOn(r); return Boolean(h && h.has(f.field)); };
  const filtered = rows.filter(r => inWindow(r) && plan.filters.every(f => !heldFilter(r, f) && matches(r, f)));
  // The rows the answer would hold were their held figures shown: the
  // matched ones, and those a filter on a held figure could not be checked on.
  const couldMatch = plan.filters.length && loaded && typeof loaded.heldOn === 'function'
    ? rows.filter(r => inWindow(r) && plan.filters.every(f => heldFilter(r, f) || matches(r, f))) : filtered;

  // A figure left blank on some rows that ARE here because this login's
  // level does not show it there (an intercompany entry's charge, to a
  // Trucking level 3, on an entry Dust Control sent): not a failed read, and
  // never 0. A loader may hand a list, or a function of the loaded rows this
  // query could match, so the note names only rows in the answer (or left
  // out of it only because a filter named the held figure). Each note is
  // text, or { what, why }: the panel under the table also lists it (as
  // "Not included: what — why"), so a total beside a count is never read as
  // the whole.
  let held = [];
  if (loaded && typeof loaded.heldFigures === 'function') {
    try { held = loaded.heldFigures(couldMatch.map(r => rawOf.get(r))); }
    catch (err) { console.error(`[mathis-data] ${ds.key}: held figures failed:`, err.message); held = []; }
  } else if (loaded && Array.isArray(loaded.heldFigures)) held = loaded.heldFigures;
  held = (Array.isArray(held) ? held : []).filter(h => (typeof h === 'string' && h) || (h && typeof h === 'object' && h.what));
  const heldFigures = held.map(h => safeText(typeof h === 'string' ? h : `${h.what}: ${h.why || HELD_WHY}`, 400));
  const heldPanel = held.map(h => (typeof h === 'string'
    ? { division: safeText(h, 400), reason: HELD_WHY }
    : { division: safeText(h.what, 240), reason: safeText(h.why || HELD_WHY, 240) }));

  // Nothing matched, and a job name was asked for that no job read here
  // carries: say which names come close, so the next call names the job
  // meant, rather than answer "none" about a job that exists under its real
  // spelling. Only where the loader read the job lists of the divisions it
  // was cleared for and hands their names back (`jobNames`): rows alone hold
  // only the jobs that have something here, and a real job with nothing on
  // it must get the empty answer, not "no job matches" and another job's
  // name. Not where part of the read failed or stopped at its ceiling
  // either — the job may be in what was not read. Nor where a division this
  // login holds was left out of the query (its level or tabs do not reach a
  // field asked for, or it is held below the dataset's floor): the job may be
  // that division's, and the answer is the empty digest naming it as left
  // out, with its reason — never another division's job of a like name.
  const listedJobs = loaded && Array.isArray(loaded.jobNames)
    ? loaded.jobNames.map(n => cleanValue('text', n)).filter(Boolean) : null;
  let unmatchedJobs = [];
  let archivedAsked = [];
  if (!filtered.length && listedJobs && !unreadable.length && !loadCapped && !excluded.length) {
    // The archived jobs' names are read only here, when nothing matched and
    // a job name was asked for that no listed job carries (a loader hands a
    // function for them), never on a question a listed job answers. A read
    // that fails loses only this note.
    let archivedNames = loaded && loaded.archivedJobs;
    if (typeof archivedNames === 'function') {
      archivedNames = unlistedJobNameAsked(ds, plan, listedJobs) ? await Promise.resolve().then(archivedNames).catch(err => {
        console.error(`[mathis-data] ${ds.key}: archived job names failed:`, err.message);
        return [];
      }) : [];
    }
    archivedAsked = archivedJobsAsked(ds, plan, listedJobs, archivedNames);
    if (!archivedAsked.length) {
      const fix = jobNameCorrection(ds, plan, rows, listedJobs);
      if (fix) return { error: fix.message, used: usedAt('read', read()) };
      unmatchedJobs = unmatchedJobNames(ds, plan, listedJobs);
    }
  }

  // Rows a loader held back from this login (a bid line's quantity change
  // orders, below the Bid Items view): where any of them could have answered
  // this query, its division is named as left out, with the loader's reason
  // — so the answer never reads as there being none. A held-back row carries
  // only the fields this login may be told about it; a filter or date window
  // on any other field is not applied to it (it may have matched), so the
  // note never turns on what the login may not read. None of it is shown.
  const withheldReason = loaded && loaded.withheldReason && typeof loaded.withheldReason === 'object' ? loaded.withheldReason : {};
  if (loaded && Array.isArray(loaded.withheld) && loaded.withheld.length) {
    const ok = new Set(allowed);
    const hit = new Set();
    for (const r0 of loaded.withheld) {
      if (!r0 || !ok.has(r0.division) || hit.has(r0.division) || typeof withheldReason[r0.division] !== 'string') continue;
      const o = {};
      for (const [name, f] of Object.entries(ds.fields)) if (Object.prototype.hasOwnProperty.call(r0, name)) o[name] = cleanValue(f.type, r0[name], f.cap);
      const kept = f => Object.prototype.hasOwnProperty.call(o, f.field);
      if ((!dateField || !(dateField in o) || inWindow(o)) && plan.filters.every(f => !kept(f) || matches(o, f))) hit.add(r0.division);
    }
    for (const d of hit) {
      if (!excluded.some(e => e.division === d)) excluded.push({ division: d, reason: safeText(withheldReason[d], 400) });
    }
    if (hit.size && ds.divisions) excluded.sort((a, b) => ds.divisions.indexOf(a.division) - ds.divisions.indexOf(b.division));
  }

  let columns, outRows, truncated, groupCount = null, totals = null;
  let links = null;
  // Which blank cells are blank because this login's level does not show
  // them (heldOn), for the panel's hover only: column keys, never a value.
  let heldMarks = null;
  // The maker's server-only notes (madeTally): held cells by row and column.
  const made = { held: [], heldAll: [], heldSome: [], totalsHeldAll: [], totalsHeldSome: [], keysHeld: [], money: [] };
  if (plan.grouped) {
    const groups = new Map();
    const all = newAcc();
    const fields = accFields(plan.metrics);
    const allHeld = newHeldCount();
    const groupHeld = new WeakMap();
    const tally = madeTally(ds, plan.metrics, plan.groupBy);
    const allTally = tally.fresh();
    const tallyOf = new WeakMap();
    for (const r of filtered) {
      accumulate(all, r, fields, dateField, heldOn(r));
      tally.add(allTally, heldOn(r));
      const keyVals = plan.groupBy.map(g => (g.bucket ? bucketDate(r[g.field], g.bucket) : r[g.field]));
      const k = JSON.stringify(keyVals.map(v => (typeof v === 'string' ? v.toLowerCase() : v)));
      let g = groups.get(k);
      if (!g) groups.set(k, (g = { vals: keyVals, acc: newAcc(), held: newHeldCount(), tally: tally.fresh() }));
      accumulate(g.acc, r, fields, dateField, heldOn(r));
      countHeld(g.held, plan, heldOn(r));
      countHeld(allHeld, plan, heldOn(r));
      tally.add(g.tally, heldOn(r));
    }
    let list = [...groups.values()].map(g => {
      const o = {};
      plan.groupBy.forEach((gb, i) => { o[gb.key] = g.vals[i] == null ? null : g.vals[i]; });
      plan.metrics.forEach(m => { o[m.key] = finishMetric(ds, g.acc, m); });
      groupHeld.set(o, g.held);
      tallyOf.set(o, g.tally);
      return o;
    });
    const sortBy = plan.sort ? plan.sort.by : (plan.groupBy.some(g => g.bucket) && !plan.sort
      ? plan.groupBy.find(g => g.bucket).key : plan.metrics[0].key);
    const dir = plan.sort ? plan.sort.dir : (plan.groupBy.some(g => g.bucket) ? 'asc' : 'desc');
    list.sort((a, b) => {
      const c0 = compare(a[sortBy], b[sortBy]);
      if (a[sortBy] == null || b[sortBy] == null) return c0;
      return dir === 'asc' ? c0 : -c0;
    });
    groupCount = list.length;
    truncated = list.length > plan.limit;
    outRows = list.slice(0, plan.limit);
    columns = plan.groupBy.map(g => columnInfo(ds, g.key, g.bucket
      ? `${(ds.fields[g.field].label || g.field)} (${g.bucket})` : null))
      .map((c0, i) => (plan.groupBy[i].bucket ? { ...c0, type: 'text' } : c0))
      .concat(plan.metrics.map(m => ({ key: m.key, label: metricLabel(ds, m), type: metricType(ds, m) })));
    totals = {};
    plan.metrics.forEach(m => { totals[m.key] = finishMetric(ds, all, m); });
    heldMarks = groupedHeldMarks(plan, outRows.map(o => [o, groupHeld.get(o)]), [totals, allHeld]);
    outRows.forEach((o, gi) => plan.metrics.forEach(m => {
      if (tally.all(tallyOf.get(o), m.key)) made.heldAll.push([gi, m.key]);
      else if (tally.some(tallyOf.get(o), m.key)) made.heldSome.push([gi, m.key]);
    }));
    outRows.forEach((o, gi) => plan.groupBy.forEach(gb => {
      const how = tally.key(tallyOf.get(o), gb.key);
      if (how) made.keysHeld.push([gi, gb.key, how]);
    }));
    plan.metrics.forEach(m => {
      if (tally.all(allTally, m.key)) made.totalsHeldAll.push(m.key);
      else if (tally.some(allTally, m.key)) made.totalsHeldSome.push(m.key);
      if (tally.money(m)) made.money.push(m.key);
    });
  } else {
    let list = filtered;
    const sortBy = plan.sort ? plan.sort.by : (dateField || null);
    const dir = plan.sort ? plan.sort.dir : 'desc';
    if (sortBy) {
      list = list.slice().sort((a, b) => {
        const c0 = compare(a[sortBy], b[sortBy]);
        if (a[sortBy] == null || b[sortBy] == null) return c0;
        return dir === 'asc' ? c0 : -c0;
      });
    }
    truncated = list.length > plan.limit;
    columns = plan.columns.map(k => columnInfo(ds, k));
    // A list whose dataset names a total for it (a job's invoices: the card's
    // Invoiced to Date) carries that total over every row matched, for the
    // columns asked for only: a column the query was refused never reaches it.
    const listTotals = (ds.listTotals || []).filter(k => plan.columns.includes(k));
    if (listTotals.length) {
      const acc = newAcc();
      const fields = { values: listTotals, distinct: [] };
      for (const r of filtered) accumulate(acc, r, fields, dateField);
      totals = {};
      listTotals.forEach(k => { totals[k] = finishMetric(ds, acc, { fn: 'sum', field: k, key: k }); });
    }
    const shownRows = list.slice(0, plan.limit);
    outRows = shownRows.map(r => {
      const o = {};
      plan.columns.forEach(k => { o[k] = r[k]; });
      return o;
    });
    // A shown column left blank on a row because heldOn names it there.
    const rowMarks = shownRows.map(r => {
      const h = heldOn(r);
      const keys = h ? plan.columns.filter(k => h.has(k) && blankValue(r[k])) : [];
      return keys.length ? keys : null;
    });
    if (rowMarks.some(Boolean)) heldMarks = { rows: rowMarks };
    shownRows.forEach((r, i) => {
      const h = heldOn(r);
      if (h) plan.columns.forEach(k => { if (h.has(k)) made.held.push([i, k]); });
    });
    // A list's totals over every matched row: held whole when every row
    // holds the field back, partly when some do.
    listTotals.forEach(k => {
      const n = filtered.filter(r => { const h = heldOn(r); return Boolean(h) && h.has(k); }).length;
      if (n && n === filtered.length) made.totalsHeldAll.push(k);
      else if (n) made.totalsHeldSome.push(k);
    });
    // Links only on a plain list that shows the column they belong to: a
    // grouped row is many files, and a link with no column to sit on would
    // have nowhere to be drawn.
    if (ds.link && plan.columns.includes(ds.link.column)) {
      const l = shownRows.map(r => linkOf.get(r) || null);
      if (l.some(Boolean)) links = l;
    }
  }

  // Which columns hold a figure that could not be read on any row
  // (unreadFields): column keys, never a value, for the panel only.
  const unreadColumns = !unreadFields.size ? [] : plan.grouped
    ? plan.groupBy.filter(g => unreadFields.has(g.field)).map(g => g.key)
      .concat(plan.metrics.filter(m => m.fn !== 'count' && (unreadFields.has(m.field) || (m.per && unreadFields.has(m.per)))).map(m => m.key))
    : plan.columns.filter(k => unreadFields.has(k));

  const limits = BASE_LIMITS.concat(notCovered.length ? [NOT_COVERED_LIMIT] : [], unmatchedJobs.length ? [UNMATCHED_JOB_LIMIT] : [],
    archivedAsked.length ? [ARCHIVED_JOB_LIMIT] : [], unreadFigures.length ? [UNREAD_FIGURES_LIMIT] : [],
    heldFigures.length ? [HELD_FIGURES_LIMIT] : [], limitsFor(ds, c.authz, ds.divisions ? allowed : null));
  return {
    digest: {
      kind: 'query',
      dataset: ds.key,
      label: ds.label,
      covers: [ds.about],
      query: {
        filters: plan.filters.map(f => ({ field: f.field, op: f.op, ...(f.op === 'is_empty' || f.op === 'not_empty' ? {} : { value: f.value }) })),
        ...(plan.dateFrom ? { date_from: plan.dateFrom } : {}),
        ...(plan.dateTo ? { date_to: plan.dateTo } : {}),
        ...(plan.grouped ? { group_by: plan.groupBy.map(g => g.key), metrics: plan.metrics.map(m => m.key) } : {}),
        ...(plan.sort ? { sort: plan.sort } : {}),
        limit: plan.limit,
      },
      ...(ds.divisions ? { divisions: allowed.map(human) } : {}),
      // A held figure is listed here too, after the divisions left out:
      // the panel draws each entry as "Not included: <what> — <why>", the
      // one line it shows under a table (HELD_FIGURES_LIMIT tells the model).
      excludedDivisions: excluded.map(e => ({ division: human(e.division), reason: e.reason })).concat(heldPanel),
      unreadable,
      ...(unreadFigures.length ? { unreadFigures } : {}),
      ...(heldFigures.length ? { heldFigures } : {}),
      ...(notCovered.length ? { notCovered } : {}),
      ...(unmatchedJobs.length ? { unmatchedJobs } : {}),
      ...(archivedAsked.length ? { archivedJobs: archivedAsked.map(n => safeText(n, 120)) } : {}),
      columns,
      rows: outRows,
      // For the browser only: api/ai/mathis.js strips both from the copy the
      // model reads.
      ...(links ? { links, linkColumn: ds.link.column } : {}),
      matchedRows: filtered.length,
      ...(plan.grouped ? { groupCount, totals } : (totals ? { totals } : {})),
      shown: outRows.length,
      truncated,
      loadCapped,
      limits,
      // For the browser only (the "Not shown at your level" hover, and the
      // "could not be read" cells): api/ai/mathis.js strips both from the
      // copy the model reads.
      ...(heldMarks ? { heldMarks } : {}),
      ...(unreadColumns.length ? { unreadMarks: { columns: unreadColumns } } : {}),
    },
    used: usedAt('done', Object.assign(read(), { excluded })),
    made: Object.assign(made, {
      // Every column's type, and the money columns of a plain list or a
      // group key (a metric's were found above).
      types: Object.fromEntries(columns.map(c0 => [c0.key, c0.type])),
      money: made.money.concat(columns.filter(c0 => MADE_MONEY.has(c0.type) && !made.money.includes(c0.key)).map(c0 => c0.key)),
      divisions: [...new Set(filtered.map(r => r.division).filter(d => typeof d === 'string' && d))],
    }),
  };
}

/**
 * The catalogue as the model is told it: each dataset this caller can reach,
 * with the fields they could use somewhere. A field above every level they
 * hold is not mentioned — asking for it could only ever be refused.
 *
 * `bestTier` is the highest level ('sales' | 'basic' | 'full') at which this
 * login reads every field of that level in some division within the
 * dataset's reach — its level there, lowered in a job division while a field
 * of that level is on a tab it does not open (for a dataset gated by
 * access(), the level access() gives) — so a page can offer only questions
 * the login can actually ask.
 */
function describeFor(registry, authz) {
  const out = [];
  for (const ds of registry.values()) {
    const reach = reachOf(ds, authz);
    if (!reach.size) continue;
    // In a job division the level is lowered to what the caller's tabs give
    // them (effectiveTier): a level 1 whose job-list figures are all money
    // reads it like sales, so a page never offers "which jobs will finish
    // over budget" to a login that would only be refused it.
    const best = maxTier([...reach].map(([d, t]) => effectiveTier(ds, authz, d, t)));
    const fields = Object.keys(ds.fields).filter(f => [...reach].some(([d, t]) => fieldOpen(ds, authz, d, t, f)));
    out.push({
      key: ds.key,
      label: ds.label,
      about: ds.about,
      dateField: ds.dateField || null,
      fields: fields.map(f => `${f}${ds.fields[f].type === 'text' ? '' : ` (${ds.fields[f].type})`}`),
      bestTier: best,
    });
  }
  return out;
}

// A numeric field whose name says it is a reading (an odometer), a per-unit
// price or rate, or a percent must say what totals make sense for it: noSum
// (with the right method) or, where adding it up IS the method, `additive`
// with why. A new dataset cannot forget it.
const NON_ADDITIVE_NAME = /odometer|(^|_)(rate|price|fee|ppg)(_|$)|unit_cost|price_per|_per_|(^|_)(pct|percent)(_|$)|margin/;

/** Check a dataset definition when it is registered, so a typo fails a test rather than a question. */
function checkDataset(ds) {
  const where = `dataset ${ds && ds.key}`;
  if (!ds || !ds.key || !/^[a-z][a-z0-9_]*$/.test(ds.key)) throw new Error(`${where}: bad key`);
  if (!ds.label || !ds.about) throw new Error(`${where}: label and about are required`);
  if (typeof ds.load !== 'function') throw new Error(`${where}: load() is required`);
  if (!ds.divisions && typeof ds.access !== 'function') throw new Error(`${where}: needs divisions or access()`);
  if (ds.minTier && !TIER_RANK[ds.minTier]) throw new Error(`${where}: bad minTier`);
  if (!ds.fields || !Object.keys(ds.fields).length) throw new Error(`${where}: no fields`);
  for (const [name, f] of Object.entries(ds.fields)) {
    if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`${where}: bad field name ${name}`);
    if (!FIELD_TYPES.has(f.type)) throw new Error(`${where}: field ${name} has bad type ${f.type}`);
    if (f.need && !TIER_RANK[f.need]) throw new Error(`${where}: field ${name} has bad need ${f.need}`);
    if (TIER_RANK[f.need || 'basic'] < TIER_RANK[ds.minTier || 'basic']) {
      throw new Error(`${where}: field ${name} needs less than the dataset's own floor`);
    }
    for (const k of ['noSum', 'noAvg', 'additive', 'rateNeedsPositive']) {
      if (f[k] == null) continue;
      if (typeof f[k] !== 'string' || !f[k].trim()) throw new Error(`${where}: field ${name}'s ${k} must say why, in words`);
      if (!NUMERIC.has(f.type)) throw new Error(`${where}: field ${name} has ${k} but is not a number`);
    }
    if (f.notPer != null) {
      if (!NUMERIC.has(f.type)) throw new Error(`${where}: field ${name} has notPer but is not a number`);
      if (typeof f.notPer !== 'object' || Array.isArray(f.notPer) || !Object.keys(f.notPer).length) {
        throw new Error(`${where}: field ${name}'s notPer must map each refused divisor to why`);
      }
      for (const [per, why] of Object.entries(f.notPer)) {
        if (!ds.fields[per]) throw new Error(`${where}: field ${name}'s notPer names ${per}, which is not a field`);
        if (typeof why !== 'string' || !why.trim()) throw new Error(`${where}: field ${name}'s notPer.${per} must say why, in words`);
      }
    }
    if (f.additive && (f.noSum || f.noAvg)) throw new Error(`${where}: field ${name} cannot be additive and refuse a total`);
    if (f.cap != null && (f.type !== 'text' || !Number.isInteger(f.cap) || f.cap < 1 || f.cap > MAX_TEXT_CAP)) {
      throw new Error(`${where}: field ${name}'s cap is a whole number of characters, 1 to ${MAX_TEXT_CAP}, on a text field`);
    }
    if (f.jobName != null && (f.jobName !== true || f.type !== 'text')) {
      throw new Error(`${where}: field ${name}'s jobName marks a text field that holds a job's name, so it is true on a text field or absent`);
    }
    if (f.type === 'price' && !f.noSum) {
      throw new Error(`${where}: field ${name} is a per-unit price, so it needs noSum (a total of prices means nothing)`);
    }
    if (NUMERIC.has(f.type) && NON_ADDITIVE_NAME.test(name) && !f.noSum && !f.additive) {
      throw new Error(`${where}: field ${name} looks like a reading, a price or rate, or a percent — say noSum (and the right method) or additive (and why)`);
    }
  }
  // A list total sums a field that adds up: a number or money field that
  // refuses no total.
  if (ds.listTotals != null) {
    if (!Array.isArray(ds.listTotals) || !ds.listTotals.length) throw new Error(`${where}: listTotals is a list of the fields a plain list totals`);
    for (const k of ds.listTotals) {
      const f = ds.fields[k];
      if (!f || !['money', 'number'].includes(f.type) || f.noSum) {
        throw new Error(`${where}: listTotals names ${k}, which is not a money or number field that adds up`);
      }
    }
  }
  // Tabs: 'any', or a list of the job pages' own tab keys.
  const goodTabs = t => t === 'any' || (Array.isArray(t) && t.length > 0 && t.every(k => Object.prototype.hasOwnProperty.call(ctx.TAB_LABEL, k)));
  if (ds.tabs != null && !goodTabs(ds.tabs)) throw new Error(`${where}: tabs must be 'any' or a list of job-page tabs`);
  for (const [name, f] of Object.entries(ds.fields)) {
    if (f.tabs != null && !goodTabs(f.tabs)) throw new Error(`${where}: field ${name} has bad tabs`);
  }
  // A dataset that reaches a job division says which tab its rows are on, and
  // every money figure in it below level 3 says which tab shows it: a new
  // one cannot hand level 1 a dollar no tab of theirs carries.
  if (Array.isArray(ds.divisions) && ds.divisions.some(d => ctx.isJobPage(d))) {
    if (ds.tabs == null) throw new Error(`${where}: reaches a job division, so it needs tabs ('any' or the job-page tabs its rows are on)`);
    for (const [name, f] of Object.entries(ds.fields)) {
      const t = f.tabs != null ? f.tabs : ds.tabs;
      if ((f.type === 'money' || f.type === 'price') && (f.need || 'basic') !== 'full' && t === 'any') {
        throw new Error(`${where}: field ${name} is money below level 3 in a job division, so it must name the tab that shows it`);
      }
    }
  }
  if (ds.dateField && (!ds.fields[ds.dateField] || ds.fields[ds.dateField].type !== 'date')) {
    throw new Error(`${where}: dateField must be a date field`);
  }
  // One-job reads (jobsWantedFor): the fields a row takes from its job's
  // record alone, each a text field of the dataset.
  if (ds.jobFields != null) {
    if (!Array.isArray(ds.jobFields) || !ds.jobFields.length
      || !ds.jobFields.every(f => typeof f === 'string' && ds.fields[f] && ds.fields[f].type === 'text')) {
      throw new Error(`${where}: jobFields lists the text fields a row takes from its job's record alone`);
    }
  }
  // A dataset whose rows turn on who is asking beyond the division and
  // level its query keys record (a crew list named only where it is held,
  // rows a tab shows) says so, and which keys record it: shapedBy(authz,
  // divisions read) gives them (../mathis-share.js queryKeys).
  // scripts/test-mathis-turn-sources.js finds such datasets by running each
  // one for logins of the same reach and fails on one that does not say so.
  if (ds.askerShaped != null && ds.askerShaped !== true) throw new Error(`${where}: askerShaped is true or absent`);
  if (ds.askerShaped && typeof ds.shapedBy !== 'function') throw new Error(`${where}: askerShaped needs shapedBy(authz, divisions), the keys of what shaped its rows`);
  if (!ds.askerShaped && ds.shapedBy != null) throw new Error(`${where}: shapedBy is only for a dataset that is askerShaped`);
  if (ds.divisions && !ds.fields.division) throw new Error(`${where}: a division-scoped dataset needs a division field`);
  for (const c of ds.defaultColumns || []) {
    if (!ds.fields[c]) throw new Error(`${where}: default column ${c} is not a field`);
  }
  if (ds.link != null) {
    const l = ds.link;
    if (typeof l !== 'object' || typeof l.of !== 'function' || !ds.fields[l.column] || ds.fields[l.column].type !== 'text') {
      throw new Error(`${where}: link must be { column: a text field, of(row) }`);
    }
  }
  // Reached through other divisions: a list of known divisions beside one
  // home division it does not repeat, and the dataset's own tierIn, which
  // decides the tier (the engine's would refuse everyone who does not hold
  // the home division).
  const knownDivision = d => typeof d === 'string' && auth.ALL_DIVISIONS.includes(d);
  if (ds.readVia != null) {
    if (!Array.isArray(ds.divisions) || ds.divisions.length !== 1) throw new Error(`${where}: readVia needs exactly one home division in divisions`);
    if (!Array.isArray(ds.readVia) || !ds.readVia.length || !ds.readVia.every(knownDivision)) {
      throw new Error(`${where}: readVia must be a non-empty list of known divisions`);
    }
    if (ds.readVia.includes(ds.divisions[0])) throw new Error(`${where}: readVia names its own home division`);
    if (typeof ds.tierIn !== 'function') throw new Error(`${where}: readVia needs the dataset's own tierIn`);
    if (typeof ds.needWords !== 'function' && !(typeof ds.needWords === 'string' && ds.needWords.trim())) {
      throw new Error(`${where}: readVia needs needWords, what its level-3 figures ask for`);
    }
  }
  for (const [name, f] of Object.entries(ds.fields)) {
    if (f.payIn != null && !knownDivision(f.payIn)) throw new Error(`${where}: field ${name}'s payIn must name a known division`);
  }
  for (const l of ds.limits || []) {
    if (typeof l === 'string') continue;
    const gates = l && typeof l === 'object' ? ['payIn', 'payOut'].filter(k => l[k] != null) : [];
    if (!l || typeof l !== 'object' || typeof l.text !== 'string' || !l.text.trim() || gates.length !== 1 || !knownDivision(l[gates[0]])
      || Object.keys(l).some(k => !['text', 'payIn', 'payOut', 'onlyIn'].includes(k))) {
      throw new Error(`${where}: a limits entry is a line of text, or { text, payIn: division } or { text, payOut: division }, either one optionally with onlyIn: one of the dataset's own divisions`);
    }
    // A division's own line names one of the dataset's divisions: a read
    // covers only those, so any other would never be said, or be said
    // where it does not belong.
    if (l.onlyIn != null && !(knownDivision(l.onlyIn) && Array.isArray(ds.divisions) && ds.divisions.includes(l.onlyIn))) {
      throw new Error(`${where}: a limits entry's onlyIn must name one of the dataset's own divisions`);
    }
    // In a dataset of more than one division, a line gated on one of them
    // is that division's alone: it says onlyIn: that same division, so a
    // read of the others (and the answer keyed by them when it is shared)
    // never carries it.
    const gate = l[gates[0]];
    if (Array.isArray(ds.divisions) && ds.divisions.length > 1 && ds.divisions.includes(gate) && l.onlyIn !== gate) {
      throw new Error(`${where}: a limits entry gated on ${gate}, in a dataset of more than one division, must also say onlyIn: '${gate}'`);
    }
  }
  return ds;
}

module.exports = {
  TIER_RANK,
  OPS,
  FNS,
  BUCKETS,
  MAX_GROUP_ROWS,
  MAX_RAW_ROWS,
  BASE_LIMITS,
  QueryError,
  NAME_OPS,
  FIELD_TYPES,
  NON_ADDITIVE_NAME,
  HELD_FIGURES_LIMIT,
  tierIn,
  tierVia,
  atLeast,
  reachOf,
  heldBelow,
  tabsOf,
  tabsOpen,
  floorWordsFor,
  fieldOpen,
  limitsFor,
  effectiveTier,
  officeToday,
  officeDayOf,
  calendarDay,
  bucketDate,
  cleanValue,
  normalise,
  jobNameCorrection,
  jobsWantedFor,
  _oneJobReads: oneJobReads,
  runQuery,
  describeFor,
  checkDataset,
};
