'use strict';
/**
 * Saves from a job page that is out of date (api/lib/page-rev.js) that change
 * nothing: answered as saved, and nothing is written.
 *
 * Such a page's job save, schedule save and bonus save are refused: it holds
 * a copy read before the update, and written, it would undo a colleague's
 * newer work. But some of its saves of a job follow another save of its own
 * that is taken, and carry nothing of their own: an Inventory entry's edit
 * saves the entry and its Daily Tracking row (both taken), then the job, as
 * it reads it. Refused, that job save showed "the change was not saved" for
 * a change that was. And opening a construction schedule saves the one-time
 * cleanup the page makes of its rows (a code of "Task" cleared, a duration
 * on a row with both dates cleared), which a current page makes too as it
 * reads the schedule: refused with a 401, it signed the tab out though the
 * person had changed nothing.
 *
 * So where what the page sends is what it was sent, the job's record as the
 * server shows it to this caller (sameJobCopy), or the stored schedule with
 * only that cleanup (scheduleCleanupOnly), it is answered ok and nothing is
 * written: the record stays as stored, which is what the page holds.
 */

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const NUM_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

// One text per value, as the job pages compare them: every empty value ('',
// null, absent, [] and {}) the same, a number and its text the same, strings
// trimmed, an object's keys in order and its empty ones left out.
function canon(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? 'n' + v : '';
  if (typeof v === 'boolean') return v ? 'T' : 'F';
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return '';
    return NUM_RE.test(t) ? 'n' + Number(t) : 's' + JSON.stringify(t);
  }
  if (Array.isArray(v)) { const a = v.map(canon); return a.length ? '[' + a.join(',') + ']' : ''; }
  if (isObj(v)) {
    const ks = Object.keys(v).sort().map(k => [k, canon(v[k])]).filter(x => x[1] !== '');
    return ks.length ? '{' + ks.map(x => JSON.stringify(x[0]) + ':' + x[1]).join(',') + '}' : '';
  }
  return 's' + JSON.stringify(String(v));
}

// What a job page keeps beside a job and never saves as part of it.
const PAGE_ONLY_JOB_KEYS = ['dailyRows', '_drFullLoaded'];
const withoutPageOnly = v => {
  if (!isObj(v)) return v;
  const out = Object.assign({}, v);
  PAGE_ONLY_JOB_KEYS.forEach(k => { delete out[k]; });
  return out;
};

/**
 * Whether the job record `sent` is the copy `shown`: the record as the server
 * sends it to this caller (redacted below level 3), compared as the pages
 * compare values. No: where either is not a record.
 */
function sameJobCopy(sent, shown) {
  if (!isObj(sent) || !isObj(shown)) return false;
  return canon(withoutPageOnly(sent)) === canon(withoutPageOnly(shown));
}

// A schedule's date as the pages read it (_csParseDate): 2027-03-01, or
// 3/1/27 and 3/1/2027.
function readsAsDate(s) {
  if (!s) return false;
  const t = String(s);
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return !isNaN(new Date(t + 'T00:00:00').getTime());
  const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (!m) return false;
  let y = +m[3]; if (y < 100) y += 2000;
  return !isNaN(new Date(y, +m[1] - 1, +m[2]).getTime());
}
// A schedule row with the pages' one-time cleanup made (_csLoadJob, and
// _csLoadSteps on a current page).
function cleanedRow(r) {
  if (!isObj(r) || r.kind !== 'task') return r;
  const out = Object.assign({}, r);
  if (out.code === 'Task') out.code = '';
  if (out.duration && readsAsDate(out.start) && readsAsDate(out.end)) out.duration = '';
  return out;
}
// A schedule's own stamps, which every save sets anew.
const SCHEDULE_STAMPS = ['updatedAt', 'projectId'];

// Whether `v` is what a page fills header field `hk` with where the stored
// one is blank (_csAutofillHeader), for the job `fill.job`, the caller's
// company and today (`fill.now`, a time in milliseconds): anything else
// there is a person's own entry.
function filledByPage(hk, v, fill) {
  const s = x => String(x == null ? '' : x).trim();
  const t = s(v);
  if (!t) return true;
  const job = isObj(fill && fill.job) ? fill.job : {};
  if (hk === 'heading') return t === s(job.client || job['project-name'] || '');
  if (hk === 'projectTitle') return t === s(job['project-name']);
  if (hk === 'pm') return t === s(job.pm);
  if (hk === 'company') return t === s(fill && fill.companyName) || t === s(fill && fill.companyCode);
  if (hk === 'date') {
    // Today as the page's computer has it (M/D/YY): within a day of the server's.
    const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})$/);
    if (!m) return false;
    const at = Date.UTC(2000 + Number(m[3]), Number(m[1]) - 1, Number(m[2]));
    const now = Number(fill && fill.now) || Date.now();
    return Math.abs(at - now) < 2 * 86400000;
  }
  return false;
}

/**
 * Whether the schedule `sent` is the stored one (`stored`) with nothing
 * changed but the pages' one-time cleanup of its rows and the header fields
 * a page fills where the stored one has them blank (_csAutofillHeader, for
 * `fill`: { job, companyName, companyCode, now }): the same rows in the same
 * order, each as stored or as cleaned; its stamps aside.
 */
function scheduleCleanupOnly(sent, stored, fill) {
  if (!isObj(sent) || !isObj(stored) || !Array.isArray(sent.rows) || !Array.isArray(stored.rows)) return false;
  if (sent.rows.length !== stored.rows.length) return false;
  for (let i = 0; i < sent.rows.length; i++) {
    const c = canon(sent.rows[i]);
    if (c !== canon(stored.rows[i]) && c !== canon(cleanedRow(stored.rows[i]))) return false;
  }
  for (const k of new Set([...Object.keys(sent), ...Object.keys(stored)])) {
    if (k === 'rows' || SCHEDULE_STAMPS.includes(k)) continue;
    if (k === 'header') {
      const sh = isObj(sent.header) ? sent.header : {}, th = isObj(stored.header) ? stored.header : {};
      for (const hk of new Set([...Object.keys(sh), ...Object.keys(th)])) {
        if (canon(th[hk]) !== '' ? canon(sh[hk]) !== canon(th[hk]) : !filledByPage(hk, sh[hk], fill)) return false;
      }
      continue;
    }
    if (canon(sent[k]) !== canon(stored[k])) return false;
  }
  return true;
}

module.exports = { sameJobCopy, scheduleCleanupOnly, canon };
