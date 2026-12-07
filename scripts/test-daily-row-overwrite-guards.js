#!/usr/bin/env node
'use strict';
/**
 * Two ways a daily tracking row could be overwritten by something the user
 * never aimed at. Both were found auditing a report of "labor hours and sub
 * codes look wiped" — neither caused that report, but both are real.
 *
 * Run: node scripts/test-daily-row-overwrite-guards.js
 *
 *   1. _syncPOHeaderToLines pushed the PO's cost_code and sub_code onto every
 *      linked daily row on ANY header edit. Renaming a PO's title, or fixing
 *      its supplier, silently undid a re-categorization the supervisor had
 *      made on the row. The codes now ride along only when the PO's own codes
 *      are what changed, which is the sub-code combobox commit and nothing
 *      else. Since the order's save took the row write over (2900213), the
 *      page shows the change on screen only and the server writes the row
 *      (writeTabRows in api/lib/po-sync.js), under the same rule: the codes
 *      only when the edit marked the order's codes as changed.
 *
 *   2. The fill-handle drag took its write range from data-i, which indexes
 *      p.dailyRows — but a column filter hides rows without renumbering the
 *      rest, so those indices have gaps. Dragging between two VISIBLE rows
 *      wrote to every hidden row caught between them. The write set now comes
 *      from the DOM, so it matches the rows the drag highlighted. It is taken
 *      by PLACE on screen, not by index range, because the table is drawn
 *      newest first: a higher index is not a lower row.
 *
 * No DB, no server, no browser: structural greps over the three division apps
 * plus both units evaluated in a vm sandbox with a hand-built DOM, and the
 * server's writeTabRows run over an in-memory stand-in for the job's row.
 */

const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');
const poSync = require('../api/lib/po-sync');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const FILES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html'];
const readApp = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');

// Pull a top-level function out of the HTML by its signature, up to the first
// closing brace in column 0.
function extractFn(src, sig) {
  const i = src.indexOf(sig);
  if (i < 0) return null;
  const end = src.indexOf('\n}\n', i);
  return end < 0 ? null : src.slice(i, end + 2);
}

// The fill-drag commit is an anonymous document-level listener, and tracker.html
// registers three of them. Anchor on the destructure that only this one does,
// then walk back to its addEventListener and forward to the matching close.
function extractFillDragCommit(src) {
  const anchor = src.indexOf('const { projId, field, srcIdx, endIdx, value } = _fillDrag;');
  if (anchor < 0) return null;
  const start = src.lastIndexOf("document.addEventListener('mouseup'", anchor);
  if (start < 0) return null;
  const end = src.indexOf('\n});', start);
  return end < 0 ? null : src.slice(start, end + 4);
}

// ─────────────────────────────────────────────────────────────────────
// 1) Structural — the same guards in every division app
// ─────────────────────────────────────────────────────────────────────

function structuralChecks(file) {
  console.log(`\n[structural — ${file}]`);
  const src = readApp(file);

  // — PO header sync —
  assert('_syncPOHeaderToLines takes a syncCodes flag',
    /function _syncPOHeaderToLines\(po, syncCodes\) \{/.test(src));
  // Under the flag, and only for the delivery's own job: `true` is the order's
  // own codes (a delivery on the order's job), a split's id that split's — see
  // "One order, several jobs" in api/lib/po-sync.js.
  assert('the codes are written only under that flag',
    /if \(syncCodes === true \? !job\.split : \(syncCodes && job\.split === String\(syncCodes\)\)\) \{\s*\n\s*r\.cost_code = job\.cost_code \|\| '';\s*\n\s*r\.sub_code  = job\.sub_code  \|\| '';\s*\n\s*\}/.test(src));
  assert('no unconditional code write survives',
    !/r\.supplier  = po\.supplier \|\| '';\s*\n\s*r\.cost_code = po\.cost_code/.test(src));
  // The order's number always reaches its rows. Its title and supplier reach
  // every row except one recorded FROM Daily Tracking, which keeps its own —
  // see _syncDailyRowToPO.
  assert('po_num still syncs unconditionally',
    /if \(!r\) return;\s*\n\s*r\.po_num    = po\.po_number\|\| '';/.test(src));
  assert('material / supplier sync on every line a PO raised',
    /if \(!_poLineFromDaily\(line\)\) \{\s*\n\s*r\.material  = po\.title    \|\| '';\s*\n\s*r\.supplier  = po\.supplier \|\| '';/.test(src));
  // The call is awaited-or-caught now, because the sync may have to read the
  // job's rows before it can safely write one — so the opt-in is no longer
  // followed by a bare semicolon.
  assert('the sub-code commit opts in to the code sync',
    /_syncPOHeaderToLines\(po, true\)(;|\.catch\()/.test(src));
  assert('exactly one call site opts in',
    (src.match(/_syncPOHeaderToLines\(po, true\)/g) || []).length === 1);
  assert('the title / supplier / date branch does not',
    /title \/ supplier \/ date_created changes[\s\S]{0,400}\n\s*_syncPOHeaderToLines\(po\)(;|\.catch\()/.test(src));

  // — fill-handle drag —
  assert('the drag no longer walks the raw index range',
    !/for \(let i = srcIdx \+ 1; i <= endIdx; i\+\+\)/.test(src));
  assert('the drag collects its targets from the DOM, by place on screen',
    /const targets = \[\];[\s\S]{0,480}const srcPos = at\.indexOf\(srcIdx\);\s*\n\s*const endPos = at\.indexOf\(endIdx\);[\s\S]{0,200}targets\.push\(\{ i: at\[pos\], tr: trs\[pos\] \}\);/.test(src));
  assert('the drag no longer compares raw indices to find its span',
    !/ri > srcIdx && ri <= endIdx/.test(src) && !/ri > _fillDrag\.srcIdx && ri <= _fillDrag\.endIdx/.test(src));
  assert('the highlight uses the same place-on-screen span',
    /const srcPos = at\.indexOf\(_fillDrag\.srcIdx\);\s*\n\s*const endPos = at\.indexOf\(_fillDrag\.endIdx\);/.test(src));
  assert('the drag writes only to those targets',
    /targets\.forEach\(\(\{ i, tr \}\) => \{/.test(src));
  assert('the injected-row whitelist still gates the drag',
    /if \(isInj && !INJECTED_EDITABLE_FIELDS\.has\(field\)\) return;/.test(src));
}

// ─────────────────────────────────────────────────────────────────────
// 2) Behavioural — _syncPOHeaderToLines in a sandbox, and the order's save
//    that persists the row
// ─────────────────────────────────────────────────────────────────────

// The division whose orders each page saves (purchase-orders?division=…).
const PO_DIVISION = { 'tracker.html': 'turf', 'paving.html': 'paving', 'kiewit-pinetree.html': 'kiewit' };

/* The order's save, as the server makes it for a division tab:
   PUT /api/purchase-orders calls writeTabRows (api/lib/po-sync.js) with the
   order as stored and the header fields the tab says it changed
   (editedFields). The database is one job row; the only statement understood
   is the header UPDATE writeTabRows sends for a row the order raised, and any
   other statement fails the save, so a new write cannot pass unseen. Answers
   the ids of the rows it wrote. */
async function orderSave(division, po, prevPO, headerEdits, row) {
  const written = [];
  const sql = (strings, ...vals) => {
    let q = '';
    strings.forEach((s, i) => { q += s; if (i < vals.length) q += `$${i + 1}`; });
    q = q.replace(/\s+/g, ' ').trim();
    const m = q.match(new RegExp('^UPDATE daily_tracking SET material = \\$(\\d+), supplier = \\$(\\d+), '
      + 'po_num = \\$(\\d+), cost_code = CASE WHEN \\$(\\d+) THEN \\$(\\d+) ELSE cost_code END, '
      + 'sub_code = CASE WHEN \\$(\\d+) THEN \\$(\\d+) ELSE sub_code END, updated_at = NOW\\(\\) '
      + 'WHERE company_code = \\$(\\d+) AND division = \\$(\\d+) AND project_id = \\$(\\d+) '
      + 'AND row_id = \\$(\\d+) AND timesheet_entry_id IS NULL$'));
    if (!m) return Promise.reject(new Error('a statement this stand-in does not know: ' + q));
    const p = n => vals[Number(n) - 1];
    if (p(m[8]) === row.company_code && p(m[9]) === row.division && p(m[10]) === row.project_id
        && p(m[11]) === row.row_id && !row.timesheet_entry_id) {
      Object.assign(row, { material: p(m[1]), supplier: p(m[2]), po_num: p(m[3]) });
      if (p(m[4])) row.cost_code = p(m[5]);
      if (p(m[6])) row.sub_code  = p(m[7]);
      written.push(row.row_id);
    }
    return Promise.resolve([]);
  };
  await poSync.writeTabRows(sql, {
    companyCode: 'FCT', division, po, prevPO,
    headerEdits: new Set(headerEdits), lineEdits: new Map(), rowsById: new Map(),
  });
  return written;
}

async function poSyncChecks(file) {
  console.log(`\n[behavioural: PO header sync — ${file}]`);
  const src = readApp(file);
  const division = PO_DIVISION[file];
  // Declared `async` now — it may have to read the job's rows before it can
  // safely write one — and extractFn matches from `function`, so the keyword
  // has to go back on or the await inside is a syntax error.
  const fn  = 'async ' + extractFn(src, 'function _syncPOHeaderToLines(po, syncCodes) {');
  assert('extracted _syncPOHeaderToLines', !!fn);
  if (!fn) return;
  // The helpers it finds each delivery's job with ("One order, several jobs").
  const helperSrc = ['_poSplits', '_poSplitById', '_poLineJob', '_poProjectIds']
    .map(n => extractFn(src, `function ${n}(`));
  assert('extracted the split helpers it uses', helperSrc.every(Boolean));
  const helpers = helperSrc.filter(Boolean).join('\n');

  // The supervisor re-categorized the material row after the PO created it:
  // the PO still says Paving / Base, the row says Excavation / Haul.
  const order = over => Object.assign({
    id: 'po1', project_id: 'p1', title: 'new title', supplier: 'new supplier',
    po_number: 'PO-1', cost_code: 'Paving', sub_code: 'Base',
    lines: [{ id: 'L1', po_row_id: 'r1' }],
  }, over || {});
  // drPutNow is what the page used to persist the row with; it must not now.
  async function run(syncCodes) {
    const row = {
      id: 'r1', material: 'old title', supplier: 'old supplier', po_num: 'PO-1',
      cost_code: 'Excavation', sub_code: 'Haul', labor_hours: '4',
    };
    const proj = { id: 'p1', dailyRows: [row] };
    const po = order();
    const puts = [];
    const sandbox = {
      console,
      _poLineFromDaily: l => Boolean(l && l.source === 'daily'),
      getProj: () => proj,
      drPutNow: (id, r) => puts.push({ id, cost_code: r.cost_code, sub_code: r.sub_code }),
      renderDailyTable: () => {},
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(helpers, sandbox);
    vm.runInContext(fn, sandbox);
    // proj.dailyRows already holds r1, so the "read the job's rows first"
    // branch is not taken.
    await sandbox._syncPOHeaderToLines(po, syncCodes);
    return { row, puts };
  }

  // The bug: editing the title used to drag the PO's codes along with it.
  {
    const { row, puts } = await run(undefined);
    assert('a header-only edit leaves cost_code alone', row.cost_code === 'Excavation', row.cost_code);
    assert('a header-only edit leaves sub_code alone',  row.sub_code  === 'Haul',       row.sub_code);
    assert('a header-only edit still pushes the title', row.material  === 'new title',  row.material);
    assert('a header-only edit still pushes the supplier', row.supplier === 'new supplier', row.supplier);
    // On screen only. The page used to PUT the row from here, WHOLE from its
    // own copy of the job, which nothing refreshes when purchasing or the job's
    // tab changes the row: retitling an order put back every delivery's old
    // quantity and cost. The order's save persists the row instead (below).
    assert('the page writes no row itself — the order\'s save does, on the server',
      puts.length === 0, JSON.stringify(puts));
  }

  // The behaviour that must survive: changing the PO's own codes still lands.
  {
    const { row, puts } = await run(true);
    assert('a code change propagates cost_code',        row.cost_code === 'Paving', row.cost_code);
    assert('a code change propagates sub_code',         row.sub_code  === 'Base',   row.sub_code);
    assert('…and the page writes no row for it either', puts.length === 0, JSON.stringify(puts));
  }

  // A PO whose codes were never set must not blank a row that has them.
  {
    const row  = { id: 'r1', cost_code: 'Excavation', sub_code: 'Haul' };
    const proj = { id: 'p1', dailyRows: [row] };
    const po   = { project_id: 'p1', title: 't', lines: [{ po_row_id: 'r1' }] };
    const sandbox = { console, _poLineFromDaily: l => Boolean(l && l.source === 'daily'),
                      getProj: () => proj, drPutNow: () => {}, renderDailyTable: () => {} };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(helpers, sandbox);
    vm.runInContext(fn, sandbox);
    await sandbox._syncPOHeaderToLines(po);
    assert('an uncoded PO cannot blank the row it is linked to',
      row.cost_code === 'Excavation' && row.sub_code === 'Haul',
      JSON.stringify(row));
  }

  // The row is persisted by the order's save: the edit marks the field it
  // changed (_poNoteEdit), the save sends the marks (editedFields), and the
  // server writes each row the order raised from the order as stored
  // (writeTabRows) — its codes only when the marks say the codes changed.
  const handler = extractFn(src, 'function _handlePOEvent(') || '';
  assert('a title / supplier edit marks only its own field for the order\'s save',
    /\} else \{\s*\n(?:\s*\/\/[^\n]*\n)*\s*if \(po\[field\] === el\.value\) return;\s*\n\s*po\[field\] = el\.value;\s*\n\s*_poNoteEdit\(po\.id, field\);\s*\n\s*\}/.test(handler));
  assert('the sub-code commit marks the order\'s codes, and saves, before it syncs the rows on screen',
    /_poNoteEdit\(po\.id, 'cost_code', 'sub_code'\);\s*\n\s*savePurchaseOrders\(\);[\s\S]{0,300}?_syncPOHeaderToLines\(po, true\)/.test(handler));
  const named = src.match(/purchase-orders\?division=[a-z_]+/g) || [];
  assert(`the page saves its orders to the ${division} division`,
    new RegExp(`^const DIVISION\\s*=\\s*'${division}';`, 'm').test(src)
    && named.length > 0 && named.every(u => u === `purchase-orders?division=${division}`), named.join());

  const storedRow = () => ({
    row_id: 'r1', project_id: 'p1', company_code: 'FCT', division, timesheet_entry_id: null,
    material: 'old title', supplier: 'old supplier', po_num: 'PO-1',
    cost_code: 'Excavation', sub_code: 'Haul',
  });
  {
    const row = storedRow();
    const written = await orderSave(division, order(), order({ title: 'old title', supplier: 'old supplier' }),
      ['title', 'supplier'], row);
    assert('the row is still persisted',
      written.length === 1 && row.material === 'new title' && row.supplier === 'new supplier', JSON.stringify(row));
    assert('the persisted row carries the kept codes',
      row.cost_code === 'Excavation' && row.sub_code === 'Haul', JSON.stringify(row));
  }
  {
    const row = storedRow();
    const written = await orderSave(division, order(), order({ sub_code: 'Binder' }), ['cost_code', 'sub_code'], row);
    assert('the persisted row carries the new codes',
      written.length === 1 && row.cost_code === 'Paving' && row.sub_code === 'Base', JSON.stringify(row));
  }
  {
    const row = storedRow();
    const uncoded = order({ title: 't', cost_code: '', sub_code: '' });
    const written = await orderSave(division, uncoded, order({ cost_code: '', sub_code: '' }), ['title'], row);
    assert('…nor can an uncoded PO\'s save blank the row on the server',
      written.length === 1 && row.cost_code === 'Excavation' && row.sub_code === 'Haul', JSON.stringify(row));
  }
}

// ─────────────────────────────────────────────────────────────────────
// 3) Behavioural — the fill-handle drag in a sandbox
// ─────────────────────────────────────────────────────────────────────

function fillDragChecks(file) {
  console.log(`\n[behavioural: fill-handle drag — ${file}]`);
  const src  = readApp(file);
  const body = extractFillDragCommit(src);
  assert('extracted the fill-drag commit handler', !!body);
  if (!body) return;

  // rows: every row in p.dailyRows. visible: the indices the filter left on
  // screen, in render order — which is what the drag can actually span.
  function run({ rows, visible, field, srcIdx, endIdx, value }) {
    const puts = [];
    const cells = {};
    const trFor = i => ({
      querySelector(sel) {
        if (sel === `[data-proj="p1"][data-f]`) return { dataset: { i: String(i) } };
        if (sel === `[data-f="${field}"]`) return (cells[i] = cells[i] || { value: rows[i][field] });
        return null;
      },
    });
    const tbody = { children: visible.map(trFor) };
    const proj  = { id: 'p1', dailyRows: rows };

    const handlers = {};
    const sandbox = {
      console,
      INJECTED_EDITABLE_FIELDS: new Set(['cost_code', 'sub_code', 'job_class', 'quantity']),
      getProj: () => proj,
      drPutNow: (id, row) => puts.push({ id, value: row[field] }),
      renderDailyCalcCells: () => {},
      document: {
        addEventListener: (type, fn) => { handlers[type] = fn; },
        getElementById: id => (id === 'daily-tbody-p1' ? tbody : null),
        querySelectorAll: () => [],
        body: { style: {} },
      },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    // _fillDrag is `let` in the app, which never lands on the sandbox object.
    // Declare it here with the state mousedown/mousemove would have left.
    vm.runInContext(
      `var _fillDrag = ${JSON.stringify({ projId: 'p1', field, srcIdx, endIdx, value })};\n${body}`,
      sandbox,
    );
    handlers.mouseup();
    return { rows, puts, cells };
  }

  const mk = (i, over) => Object.assign({ id: 'r' + i, sub_code: 'keep' + i }, over);

  // No filter: rows 0..4 all on screen, drag 0 → 3.
  {
    const rows = [0, 1, 2, 3, 4].map(i => mk(i));
    const { puts } = run({ rows, visible: [0, 1, 2, 3, 4], field: 'sub_code', srcIdx: 0, endIdx: 3, value: 'X' });
    assert('unfiltered drag fills every row in the span',
      rows[1].sub_code === 'X' && rows[2].sub_code === 'X' && rows[3].sub_code === 'X');
    assert('unfiltered drag leaves the source row alone',  rows[0].sub_code === 'keep0');
    assert('unfiltered drag stops at the end of the span', rows[4].sub_code === 'keep4');
    assert('unfiltered drag persists exactly the filled rows', puts.length === 3, JSON.stringify(puts));
  }

  // The bug: rows 1 and 2 are filtered out. Dragging from visible row 0 to
  // visible row 3 used to write to the two hidden rows in between.
  {
    const rows = [0, 1, 2, 3, 4].map(i => mk(i));
    const { puts } = run({ rows, visible: [0, 3, 4], field: 'sub_code', srcIdx: 0, endIdx: 3, value: 'X' });
    assert('filtered drag fills the visible target',   rows[3].sub_code === 'X');
    assert('filtered drag skips hidden row 1',         rows[1].sub_code === 'keep1', rows[1].sub_code);
    assert('filtered drag skips hidden row 2',         rows[2].sub_code === 'keep2', rows[2].sub_code);
    assert('filtered drag persists only the visible row', puts.length === 1, JSON.stringify(puts));
    assert('the persisted row is the visible one',     puts[0] && puts[0].id === 'r3', JSON.stringify(puts[0]));
  }

  // An injected row inside the span: editable fields fill, locked ones do not.
  {
    const rows = [mk(0), mk(1, { timesheet_entry_id: '42' }), mk(2)];
    run({ rows, visible: [0, 1, 2], field: 'sub_code', srcIdx: 0, endIdx: 2, value: 'X' });
    assert('a whitelisted field still fills an injected row', rows[1].sub_code === 'X');
  }
  {
    const rows = [
      { id: 'r0', labor_hours: '1' },
      { id: 'r1', labor_hours: '2', timesheet_entry_id: '42' },
      { id: 'r2', labor_hours: '3' },
    ];
    const { puts } = run({ rows, visible: [0, 1, 2], field: 'labor_hours', srcIdx: 0, endIdx: 2, value: '9' });
    assert('a locked field cannot be dragged onto an injected row', rows[1].labor_hours === '2', rows[1].labor_hours);
    assert('the ordinary row beside it still fills',                rows[2].labor_hours === '9');
    assert('the injected row is not persisted',                     puts.length === 1 && puts[0].id === 'r2',
      JSON.stringify(puts));
  }

  // Dragging upward is a no-op — an end row above the source bails before any write.
  {
    const rows = [0, 1, 2].map(i => mk(i));
    const { puts } = run({ rows, visible: [0, 1, 2], field: 'sub_code', srcIdx: 2, endIdx: 0, value: 'X' });
    assert('an upward drag writes nothing',
      puts.length === 0 && rows.every((r, i) => r.sub_code === 'keep' + i));
  }

  // The table is drawn newest first, so the screen runs from the HIGHEST index
  // down. Dragging the top row down two rows must fill those two rows — under
  // the old index-range rule (endIdx <= srcIdx) it wrote nothing at all.
  {
    const rows = [0, 1, 2, 3, 4].map(i => mk(i));
    const { puts } = run({ rows, visible: [4, 3, 2, 1, 0], field: 'sub_code', srcIdx: 4, endIdx: 2, value: 'X' });
    assert('newest-first: dragging down fills the rows below on screen',
      rows[3].sub_code === 'X' && rows[2].sub_code === 'X', JSON.stringify(rows.map(r => r.sub_code)));
    assert('newest-first: the source row is left alone',  rows[4].sub_code === 'keep4');
    assert('newest-first: rows past the end are left alone',
      rows[1].sub_code === 'keep1' && rows[0].sub_code === 'keep0');
    assert('newest-first: exactly the filled rows are persisted',
      puts.length === 2 && puts[0].id === 'r3' && puts[1].id === 'r2', JSON.stringify(puts));
  }

  // And dragging the bottom row UP must write nothing. Under the old rule
  // (index range) this overwrote every row above it.
  {
    const rows = [0, 1, 2, 3, 4].map(i => mk(i));
    const { puts } = run({ rows, visible: [4, 3, 2, 1, 0], field: 'sub_code', srcIdx: 0, endIdx: 3, value: 'X' });
    assert('newest-first: an upward drag writes nothing',
      puts.length === 0 && rows.every((r, i) => r.sub_code === 'keep' + i), JSON.stringify(puts));
  }

  // A mixed order, which is what a load really leaves: sorted by date, the
  // drawn indices are not monotonic at all. The span is still what is between
  // the two ends ON SCREEN, filters included.
  {
    const rows = [0, 1, 2, 3, 4, 5].map(i => mk(i));
    const { puts } = run({ rows, visible: [2, 5, 0, 4, 1], field: 'sub_code', srcIdx: 5, endIdx: 4, value: 'X' });
    assert('mixed order: fills exactly the rows between the ends on screen',
      rows[0].sub_code === 'X' && rows[4].sub_code === 'X' &&
      ['keep1', 'keep2', 'keep3', 'keep5'].every((v, k) => rows[[1, 2, 3, 5][k]].sub_code === v),
      JSON.stringify(rows.map(r => r.sub_code)));
    assert('mixed order: a hidden row is never written', rows[3].sub_code === 'keep3');
    assert('mixed order: persisted in screen order',
      puts.map(p => p.id).join() === 'r0,r4', JSON.stringify(puts));
  }
}

// ─────────────────────────────────────────────────────────────────────

(async function main() {
  for (const f of FILES) {
    structuralChecks(f);
    await poSyncChecks(f);
    fillDragChecks(f);
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
