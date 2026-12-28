'use strict';
/**
 * The phone Daily Entry form's save, run in a vm over stand-in form fields,
 * with the page's own drPostBulk and _drOut putting together what goes to
 * POST /api/daily-rows. Used by scripts/test-qty-once-sql.js, which sends that
 * body to the real api/daily-rows.js.
 *
 *   runForm({ pageSrc, submitSrc, spec, costFree, lists, job, uidAt })
 *     pageSrc    a job page's source: drPostBulk, _drOut, _mobCollectEquipBlocks,
 *                uid and qfmt are lifted from it
 *     submitSrc  the submitMobileEntry to run (the page's own, or the old one
 *                in scripts/fixtures/old-phone-form-cb7223c.js); the page's
 *                own when left out
 *     spec       what the foreman picked: { projectId, date, fieldType, notes,
 *                crew: [names, in the Crew list's order], blocks: [{ cc, sc,
 *                hours, qty, jobClass }], equip: [{ name, uc, hours, operator }] }
 *     costFree   the form as level 1 and 2 have it (no money read or sent)
 *     uidAt      the clock uid() reads (ms); the real clock when left out
 *     offline    the save does not reach the server: its rows stay in the
 *                write-ahead log (wal), to be sent again one by one
 *   Answers { alerts, posts: [{ url, body }], wal: { id: entry }, msg }.
 */
const vm = require('vm');
const { requireFn } = require('./fn-source');

function liftAsync(src, name) {
  const fn = requireFn(src, name);
  const at = src.indexOf(`async function ${name}(`);
  return at >= 0 && src.slice(at + 6, at + 6 + fn.length) === fn ? 'async ' + fn : fn;
}

function el(value) { return { value: value == null ? '' : String(value) }; }

function fakeDocument(spec) {
  const byId = {
    'mob-project': el(spec.projectId), 'mob-date': el(spec.date),
    'mob-field-type': el(spec.fieldType || ''), 'mob-notes': el(spec.notes || ''),
  };
  const blocks = (spec.blocks || []).map((b, i) => ({
    dataset: { blockIdx: String(i) },
    querySelector(sel) {
      if (sel.startsWith('.mob-cc-sel')) return el(b.cc);
      if (sel.startsWith('.mob-sc-sel')) return el(b.sc);
      if (sel.startsWith('.mob-hrs-inp')) return el(b.hours);
      if (sel.startsWith('.mob-jc-sel')) return el(b.jobClass || '');
      if (sel.startsWith('.mob-rate-inp')) return el('0');
      if (sel.startsWith('.mob-qty-inp')) return el(b.qty);
      return null;
    },
  }));
  const equip = (spec.equip || []).map(e => ({
    querySelector(sel) {
      if (sel === '.mob-eq-sel') return el(e.name);
      if (sel === '.mob-eq-uc') return el(e.uc || 0);
      if (sel === '.mob-eq-hrs') return el(e.hours);
      if (sel === '.mob-eq-op') return el(e.operator || '');
      return null;
    },
  }));
  return {
    getElementById: id => byId[id] || null,
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel === '.mob-emp-cb:checked') return (spec.crew || []).map(n => ({ value: n }));
      if (sel === '#mob-code-blocks .mob-code-block') return blocks;
      if (sel === '#mob-equip-blocks .mob-equip-block') return equip;
      return [];
    },
  };
}

async function runForm({ pageSrc, submitSrc, spec, costFree = false, lists, job, uidAt, offline = false }) {
  const alerts = [], posts = [], wal = {};
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    JSON, Math, Object, Array, String, Number, Boolean, Set, Map, Promise, parseFloat, parseInt, isNaN, Error,
    Date: uidAt == null ? Date : class extends Date { static now() { return uidAt++; } },
    document: fakeDocument(spec),
    alert: m => alerts.push(String(m)),
    perm: { canSeeJobCost: !costFree, canEdit: true },
    lists: lists || { employees: [] },
    getProj: id => (String(id) === String(job && job.id) ? job : null),
    localStorage: { setItem() {}, getItem() { return null; } },
    _fctSetMakingRoom() {},
    _projectsLoaded: true,
    saveProjectIndex() {},
    updateMobEntryBadge() {},
    renderMobileEntryForm(m) { ctx.__msg = m; },
    _deletedRowIds: new Set(),
    _aggCacheRowCount: 0, _projSubAggCacheRowCount: 0,
    _walAdd(id, entry) { wal[id] = JSON.parse(JSON.stringify(entry)); },
    _walRemove(id) { delete wal[id]; },
    _drSaveStart() {}, _drSaveOk() {}, _drSaveFail() {}, _drAdoptPO() {}, _drDropRowLocally() {}, _drLanded() {},
    _drTrackWrite: (id, p) => p,
    API_BASE: '/api', DIVISION: 'turf', fctToken: 'tok',
    _fetchRetry(url, init) {
      posts.push({ url, body: JSON.parse(init.body) });
      if (offline) return Promise.reject(new TypeError('Failed to fetch'));
      const res = { ok: true, status: 200, json: async () => ({ ok: true }) };
      res.clone = () => res;
      return Promise.resolve(res);
    },
  });
  const code = [
    requireFn(pageSrc, '_drIsInjectedRow'), requireFn(pageSrc, '_drOut'), liftAsync(pageSrc, 'drPostBulk'),
    requireFn(pageSrc, '_mobCollectEquipBlocks'), requireFn(pageSrc, 'uid'), requireFn(pageSrc, 'qfmt'),
    submitSrc || liftAsync(pageSrc, 'submitMobileEntry'),
  ].join('\n');
  vm.runInContext(code, ctx);
  await vm.runInContext('submitMobileEntry()', ctx);
  return { alerts, posts, wal, msg: ctx.__msg || null };
}

module.exports = { runForm };
