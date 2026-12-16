'use strict';
/**
 * Tolerant name matching, for CORRECTIONS only.
 *
 * People type job names the way they say them: "haymker" for Haymaker,
 * "hay maker", "rt 9" for Route 9 is too far and is not guessed. Every exact
 * lookup in Mathis (the data engine's text filters, the job search of the
 * division digest) stays exact. When an exact lookup on a name finds nothing,
 * the caller may ask this module which names it holds come close, and offer
 * them back ("no job matches haymker; the closest is Haymaker"). A close name
 * is never used in place of the one asked for without saying so.
 *
 * The caller passes only names the login may read. This module never reads
 * anything itself, so it can never put a name in front of someone who could
 * not have seen it.
 */

/** Lower case, letters and digits only, words separated by one space. */
function norm(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** The same with no spaces at all: "Hay-Maker" and "haymaker" agree. */
function compact(s) { return norm(s).replace(/ /g, ''); }

/**
 * Damerau-Levenshtein distance (optimal string alignment): insertions,
 * deletions, substitutions and swaps of two neighbouring letters each cost 1.
 * Stops early, returning cap + 1, once the distance must exceed `cap`.
 */
function distance(a, b, cap) {
  if (a === b) return 0;
  const max = cap == null ? Infinity : cap;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = a.length, m = b.length;
  let prev2 = null;
  let prev = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1);
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[m];
}

// Words people add around a job's name when they ask about it ("the
// haymaker project"). One of these that the name does not carry is skipped.
const FILLER = new Set(['the', 'project', 'projects', 'job', 'jobs', 'site', 'jobsite']);

/** How many typing slips a word of this length may carry and still count. */
function allowance(len) {
  if (len >= 8) return 2;
  if (len >= 4) return 1;
  return 0;
}

/**
 * How far `name` is from what was typed, or null when it is not close.
 *
 * Close means one of:
 *  - the typed text, run together, is inside the name run together
 *    ("haymaker" in "Haymaker Park", "hay maker" in "Haymaker"): distance 0;
 *  - every typed word of 4+ letters is within its allowance of some word of
 *    the name (or of the whole name run together), and every shorter typed
 *    word is a word of the name or the start of one: the sum of the slips.
 *    "project", "job" and the like are skipped where the name lacks them.
 *
 * Typed text under 4 letters and digits in all is never matched loosely:
 * "a" or "rt" would be close to half the company's jobs.
 */
function closeness(typed, name) {
  const t = compact(typed);
  if (t.length < 4) return null;
  const n = compact(name);
  if (!n) return null;
  if (n.includes(t)) return 0;
  const words = norm(name).split(' ').filter(Boolean);
  const targets = words.concat(n);
  let total = 0;
  const typedWords = norm(typed).split(' ').filter(Boolean);
  // Run together without its filler words, the typed text may still sit
  // inside the name ("the hay maker job" in Haymaker Park).
  const core = typedWords.filter(w => !FILLER.has(w) || words.includes(w)).join('');
  if (core.length >= 4 && n.includes(core)) return 0;
  let used = 0;
  for (const w of typedWords) {
    if (FILLER.has(w) && !words.includes(w)) continue;
    used++;
    if (w.length < 4) {
      if (!words.some(x => x === w || x.startsWith(w))) return null;
      continue;
    }
    const cap = allowance(w.length);
    let best = cap + 1;
    for (const x of targets) {
      if (x.includes(w)) { best = 0; break; }
      // A typed word may be the start of a longer name word, slips and all
      // ("haymk" for Haymaker).
      const d = Math.min(distance(w, x, cap),
        x.length > w.length ? distance(w, x.slice(0, w.length), cap) : cap + 1);
      if (d < best) best = d;
    }
    if (best > cap) return null;
    total += best;
  }
  // Filler alone ("the project") names no job.
  return used ? total : null;
}

/**
 * Up to `limit` of `names` that come close to `typed`, closest first (fewest
 * slips, then the shorter name, then alphabetical), each name once. Names are
 * returned as given. An exact match is the caller's business: this is for
 * when there was none.
 */
function closestNames(typed, names, limit = 3) {
  const seen = new Set();
  const scored = [];
  for (const raw of names || []) {
    if (raw == null) continue;
    const name = String(raw);
    const key = name.toLowerCase();
    if (!name.trim() || seen.has(key)) continue;
    seen.add(key);
    const d = closeness(typed, name);
    if (d != null) scored.push({ name, d });
  }
  scored.sort((a, b) => a.d - b.d || a.name.length - b.name.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return scored.slice(0, Math.max(0, limit)).map(s => s.name);
}

module.exports = { norm, compact, distance, closeness, closestNames };
