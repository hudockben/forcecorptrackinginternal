#!/usr/bin/env node
'use strict';
/**
 * Tests for the Analytics ▸ Financials subtab.
 *
 * Run: node scripts/test-financials.js
 *
 * One row per job: contract, bid, actual, projected, profit, status. The two
 * things worth pinning down are the ones a reader would otherwise have to take
 * on trust:
 *
 *   Profit is contract minus PROJECTED final cost, not minus cost-to-date.
 *   The rest of the app defines it that way (bid view header, PDF export, the
 *   Home projects table), and cost-to-date would flatter a half-spent job into
 *   looking twice as profitable as it will finish. Projected is shown on the
 *   row so the subtraction is visible rather than asserted.
 *
 *   A job with no contract amount has no revenue to subtract from, so its
 *   profit cell is "—" and it stays out of the profit total. Treating a blank
 *   contract as $0 would post the job's entire cost as a loss on a job that
 *   simply hasn't had its contract keyed in yet.
 *
 * The renderer is lifted out of each division page and run against a stub DOM,
 * so these assert on the HTML actually produced.
 */

const fs   = require('fs');
const path = require('path');
const { sliceSource } = require('./lib/fn-source');

// The print path calls dwWrite(), which report-branding.js defines on window.
// The real module is loaded rather than stubbed: printFinancials() produces a
// document a person receives on paper, and a fake dwWrite would let this file
// and scripts/test-report-branding.js drift apart over what branding actually
// does to it. The IIFE only reads `window`, so a bare object is enough.
const BRANDING = (() => {
  const win = {};
  new Function('window', fs.readFileSync(path.resolve(__dirname, '..', 'report-branding.js'), 'utf8'))(win);
  if (typeof win.dwWrite !== 'function') throw new Error('report-branding.js no longer defines dwWrite');
  return win;
})();
// The print path opens its tab through dwReportTab(), which report-tab.js
// defines. It is loaded the same way, per page, against that page's stand-in
// window (see loadFinancials): with no BroadcastChannel there, it opens the
// window the old way and writes the report through the real dwWrite, which
// is what captured.print records.
const REPORT_TAB = fs.readFileSync(path.resolve(__dirname, '..', 'report-tab.js'), 'utf8');

const FILES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html'];
// Each division's project card names the job's area in its own unit — turf
// keys square feet, paving and kiewit square yards — and saves its bonus
// percentages under its own key.
const DIVISION = {
  'tracker.html':         { area: 'Sq Ft', key: 'fct_fin_settings',        division: 'turf' },
  'paving.html':          { area: 'Sq Yd', key: 'fct_paving_fin_settings', division: 'paving' },
  'kiewit-pinetree.html': { area: 'Sq Yd', key: 'fct_kiewit_fin_settings', division: 'kiewit' },
};
const finHeaders = file => ['Job Name', 'Job #', 'Status', DIVISION[file].area, 'Contract Value', 'Bid Budget', 'Actual',
  'Projected Cost', 'Projected Profit', 'GP Earned to Date', 'Invoiced', 'Net Profit', 'Man Hours', 'OT Hours', 'Bonus Amount'];
// The export carries the worked dates as columns of their own after the money.
const WORKED_HEADERS = ['First Worked', 'Last Worked', 'Days Worked'];

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const near = (a, b) => Math.abs(a - b) < 0.01;

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let j = src.indexOf('{', start); j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`${name} is not closed`);
}

// The whole Financials block — filter state, table, export and print all live
// together — plus the real projection chain it depends on, over a stub DOM.
const CHAIN = ['_codeKey', '_bidLineMatcher', 'offBidForProject', 'projIsDone', 'projForBidItem', 'projectedCostForProject', 'gpEarnedToDate', 'statusBadgeClass', '_rowIsWorkDay'];
// Lifted where a page has them: paving's offBidForProject reads its pieces
// (equipment on a Labor row counted on the Equipment line) through the first,
// and its projectedCostForProject adds every line up off one walk of the rows
// with the second.
const OWN_CHAIN = ['_bidEachCostPiece', '_bidCodeTotals'];

// paving.html routes every contract read through projectContract(), which
// folds in contract change orders; the other division files still inline the
// fallback chain. Pull the real helpers in where they exist so this exercises
// production code either way.
const CONTRACT_HELPERS = ['contractCOs', 'contractCOTotal', 'originalContract', 'revisedContract', 'projectContract'];
function contractHelperCode(src) {
  if (!src.includes('function projectContract(')) {
    return `function projectContract(p) { return parseFloat(p['revised-amount']) || parseFloat(p['contract-amount']) || parseFloat(p['contract-value']) || 0; }`;
  }
  return CONTRACT_HELPERS.map(n => extractFunction(src, n)).join('\n');
}

// What a job billed reads from its invoice lines (p.invoices), or the one
// Invoiced to Date figure of a job keyed in before them: the page's own
// helpers, from the head of their block down to the project card's list.
function invoiceHelperCode(src) {
  const a = src.indexOf('/* ── Invoices: what a job billed, and when');
  const b = src.indexOf('function _invTotalText(');
  if (a < 0 || b < a) throw new Error('invoice helpers not found');
  return src.slice(a, b);
}

// opts.canEdit  — the viewer's perm.canEdit (default true)
// opts.cache    — what localStorage already holds for the settings key
// opts.server   — what the server hands back for it: { ok, value }, or a
//                 function returning that (or a promise of it)
// opts.put      — a function standing in for the save's promise
// opts.ot       — what /api/job-overtime answers: { jobs } or { status } for a
//                 failure, or a function returning that (or a promise of it)
function loadFinancials(file, projects, opts = {}) {
  const src   = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const start = src.indexOf('/* ── Financials ───');
  const end   = src.indexOf('function renderSubCodePerf');
  if (start < 0 || end < 0) throw new Error(`Financials block not found in ${file}`);
  // A page with the job saves (G1b, Turf) saves the bonus figures on the
  // version it read of them, through the block's save and its parts: the
  // block lifted, with the page's helpers it reaches here (no job is saved),
  // its minute timer held, and its messages kept on the window.
  const jobSaves = /\/\* ══ JOB SAVES: begin/.test(src);
  const jobSavesCode = !jobSaves ? '' : [
    'const setInterval = () => 0, _fctSessionOver = () => false, _projBlob = p => p;',
    'const _saveProjTimers = {}, _biSavePending = {}, _biSaveTimers = {}; let _loggingOut = false;',
    extractFunction(src, '_keepaliveTake'),
    (src.match(/\nconst _JOB_KEY = [^\n]+\n/) || [''])[0],
    sliceSource(src, '/* ══ JOB SAVES: begin', '/* ══ JOB SAVES: end', file + "'s job saves block"),
    '_jobNotice = (key, text) => { (window.__notices = window.__notices || []).push([key, text]); }; _jobNoticeClear = () => {};',
  ].join('\n');
  const code = contractHelperCode(src) + '\n\n' + invoiceHelperCode(src) + '\n\n'
             + CHAIN.concat(OWN_CHAIN.filter(n => src.includes(`function ${n}(`)))
                 .map(n => extractFunction(src, n)).join('\n\n') + '\n\n' + jobSavesCode + '\n\n' + src.slice(start, end);

  const bar = { innerHTML: '' }, table = { innerHTML: '' };
  // The range menu: finSetDate() points it at Custom without a redraw.
  const preset = { value: '', style: {} };
  // rowCost counts how often the per-project cost walk runs, which is how the
  // cost of a re-render is measured below.
  const captured = { csv: null, print: '', alerts: [], download: null, rowCost: 0, puts: [], gets: [], fetches: [] };
  // The bonus boxes and their note, as the page's DOM would hold them, so the
  // in-place updates can be read back. listeners: unload/visibility hooks.
  const boxes = { overhead: { value: '', disabled: true }, target: { value: '', disabled: true },
                  share: { value: '', disabled: true }, note: { textContent: '' },
                  excel: { disabled: true }, print: { disabled: true } };
  const listeners = {};
  const on = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  const doc = { visibilityState: 'visible' };
  const store = new Map(opts.cache === undefined ? [] : [[DIVISION[file].key, JSON.stringify(opts.cache)]]);
  // Timers are held rather than run, so a test decides when the debounced
  // save lands.
  const timers = new Map();
  let timerId = 0;
  // Enough of the job-name dropdown for its real open/apply/clear to run.
  const dd = {
    panel:  { style: { display: 'none' } },
    list:   { innerHTML: '', querySelectorAll: () => dd.boxes },
    search: { value: '', oninput: null },
    all:    { checked: true, addEventListener() {} },
    boxes:  [],
  };

  // The page's window: the print view opens on it, through the real
  // report-tab.js and report-branding.js.
  const win = {
    open: () => ({ document: { write: (...chunks) => { captured.print += chunks.join(''); }, close() {} } }),
    addEventListener: on,
    dwWrite: BRANDING.dwWrite, dwBrand: BRANDING.dwBrand,
  };
  new Function('window', REPORT_TAB)(win);
  if (typeof win.dwReportTab !== 'function') throw new Error('report-tab.js no longer defines dwReportTab');

  const api = new Function(
    'projectsList', 'document', 'window', 'alert', 'Blob', 'URL',
    'dailyRowCost', 'fmt', 'esc',
    'actualForBidItem', 'runningQtyForBidItem', 'bidItemComplete', 'getProj',
    'dwWrite', 'dwBrand', 'dwReportTab',
    'perm', 'localStorage', 'apiGetChecked', 'apiPut', 'setTimeout', 'clearTimeout',
    'fetch', 'API_BASE', 'fctToken', 'DIVISION',
    `${code}
     return {
       renderFinancials, exportFinancialsCSV, printFinancials,
       bonus: () => finBonus, setBonus: finSetBonus, loadBonus: _finLoadBonus, bonusFor: _finBonusFor,
       settingsKey: FIN_SETTINGS_KEY, isTravel: _finIsTravel,
       setFilters: f => { finFilters = { q: f.q || '', statuses: f.statuses || null, names: f.names || null,
                                         from: f.from || '', to: f.to || '', preset: f.preset || '' }; },
       range: () => ({ from: finFilters.from, to: finFilters.to, preset: finFilters.preset }),
       setPreset: finSetPreset, setDate: finSetDate, clearAll: finClearFilters,
       presetRange: _finPresetRange, rangeOptions: _finRangeOptions, rangeLabel: _finRangeLabel,
       pickNames: n => { finFilters.names = n ? new Set(n) : null; },
       picked: () => finFilters.names ? [...finFilters.names] : null,
       applyNames: applyFinFilter, clearNames: clearFinFilter,
       openNames: btn => openFinFilter('names', btn), openStatuses: btn => openFinFilter('statuses', btn),
       pickStatuses: v => { finFilters.statuses = v ? new Set(v) : null; },
       pickedStatuses: () => finFilters.statuses ? [...finFilters.statuses] : null,
       rows: _financialsRows, filtered: _financialsFiltered,
       totals: _financialsTotals, renderTable: _renderFinancialsTable,
     };`
  )(
    projects,
    {
      getElementById: id => ({
        'fin-content': bar,
        'fin-table': table,
        'fin-filter-dd': dd.panel,
        'finff-list': dd.list,
        'finff-search': dd.search,
        'finff-all': dd.all,
        'fin-preset': preset,
        'fin-bonus-overhead': boxes.overhead,
        'fin-bonus-target': boxes.target,
        'fin-bonus-share': boxes.share,
        'fin-bonus-note': boxes.note,
        'fin-excel': boxes.excel,
        'fin-print': boxes.print,
      }[id] || null),
      addEventListener: on,
      get visibilityState() { return doc.visibilityState; },
      // The job-name checklist queries its boxes by class.
      querySelectorAll: sel => (sel === '.finff-val-cb' ? dd.boxes : []),
      createElement: () => ({ href: '', download: '', click() { captured.download = this.download; } }),
    },
    win,
    m => captured.alerts.push(m),
    function (parts) { captured.csv = parts.join(''); },
    { createObjectURL: () => 'blob:stub', revokeObjectURL: () => {} },
    r => { captured.rowCost++; return r.cost || 0; },
    (n, d = 2) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }),
    // The page's own esc(), so what the financials draw is escaped as the page does.
    new Function(extractFunction(src, 'esc') + '\nreturn esc;')(),
    (b, id) => (b._actual || 0),
    (b, id) => (b._rqty || 0),
    (b, id) => !!b._done,
    () => null,
    BRANDING.dwWrite, BRANDING.dwBrand, win.dwReportTab,
    { canEdit: opts.canEdit !== false },
    { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
    async (key, o) => {
      captured.gets.push(key);
      const got = await (typeof opts.server === 'function' ? opts.server() : (opts.server || { ok: true, value: null }));
      // A read with versions=1 (Turf, G1b) says the version it read.
      return o && o.versions && got && got.ok ? Object.assign({ version: 'v-read' + captured.gets.length }, got) : got;
    },
    (key, value, o) => {
      captured.puts.push({ key, value: JSON.parse(JSON.stringify(value)), keepalive: !!(o && o.keepalive) });
      return opts.put ? opts.put() : undefined;
    },
    (fn) => { timers.set(++timerId, fn); return timerId; },
    (id) => { timers.delete(id); },
    async (url, init) => {
      // The bonus figures saved through the job saves' save (Turf, G1b): kept
      // as apiPut's are, answered with the version written.
      if (init && init.method === 'PUT' && /\/data\//.test(url)) {
        const body = JSON.parse(init.body);
        captured.puts.push({ key: decodeURIComponent(url.split('/data/')[1].split('?')[0]), value: body.value, keepalive: !!init.keepalive, baseVersion: body.baseVersion });
        await (opts.put ? opts.put() : undefined);
        return { ok: true, status: 200, json: async () => ({ ok: true, version: 'v-saved' + captured.puts.length }) };
      }
      captured.fetches.push({ url, auth: init && init.headers && init.headers.Authorization });
      // Honours the abort the page sends when a read hangs, as fetch does.
      const signal = init && init.signal;
      const aborted = new Promise((_, reject) => signal && signal.addEventListener('abort', () => reject(new Error('aborted'))));
      const o = await Promise.race([typeof opts.ot === 'function' ? opts.ot() : (opts.ot || { jobs: {} }), aborted]);
      if (o.status && o.status !== 200) return { ok: false, status: o.status, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ division: DIVISION[file].division, jobs: o.jobs }) };
    },
    '/api', 'tok.en.x', DIVISION[file].division,
  );

  return {
    ...api,
    captured,
    dd,
    preset,
    store,
    boxes,
    // What the browser does when the page is closed or hidden.
    fire: (type, state) => { if (state) doc.visibilityState = state; (listeners[type] || []).forEach(f => f({ preventDefault() {}, returnValue: undefined })); },
    // Run whatever is waiting — the debounced settings save.
    flushTimers: () => { const fns = [...timers.values()]; timers.clear(); fns.forEach(f => f()); },
    pendingTimers: () => timers.size,
    // Stand the checklist up as if the user had ticked these boxes, so Apply's
    // real logic runs against it.
    tickBoxes: (names, ticked) => {
      dd.boxes = names.map(v => ({ value: v, checked: ticked.includes(v), addEventListener() {} }));
      dd.all.checked = dd.boxes.every(b => b.checked);
    },
    // What the user sees: filter bar plus the table it controls.
    html: () => bar.innerHTML + table.innerHTML,
    bar: () => bar.innerHTML,
  };
}

// Back-compat helper for the assertions that only care about rendered HTML.
function render(file, projects) {
  const f = loadFinancials(file, projects);
  f.renderFinancials();
  return f.html();
}

// A complete bid line projects at exactly its actual, which keeps the
// arithmetic in most expectations obvious. rqty/done are overridable so a job
// can be left mid-flight, where Projected Profit and GP Earned to Date diverge.
const job = (o) => ({
  id: o.id, 'project-name': o.name, 'job-number': o.job, status: o.status,
  'contract-amount': o.contract,
  bidItems: [{
    cost_code: 'CC', sub_code: 'S1', quantity: 1, unit_cost: o.bid,
    _actual: o.actual, _rqty: o.rqty === undefined ? 1 : o.rqty,
    _done: o.done === undefined ? true : o.done,
  }],
  dailyRows: [{ cost_code: 'CC', sub_code: 'S1', cost: o.actual }],
});

const JOBS = [
  job({ id: 'a', name: 'Franklin Regional Tennis Court', job: '1042', status: 'In Progress',   contract: 479312.32, bid: 375931.05, actual: 261562.30 }),
  job({ id: 'b', name: 'Saint Edmunds Field',            job: '1039', status: 'Complete', contract: 210000,    bid: 180000,    actual: 195000 }),
  job({ id: 'c', name: 'No Contract Yet',                job: '1044', status: 'In Progress',   contract: 0,         bid: 50000,     actual: 12000 }),
  // A quarter of the quantity down: projects to $400,000 against $100,000 spent,
  // so the two profit columns must not agree.
  job({ id: 'd', name: 'Half Built Job',                 job: '1001', status: 'In Progress',   contract: 1000000,   bid: 500000,    actual: 100000, rqty: 0.25, done: false }),
  // Contract signed, nothing spent — the case that would read as pure margin
  // if GP Earned to Date were contract minus zero.
  job({ id: 'e', name: 'Not Started Job',                job: '1002', status: 'In Progress',   contract: 800000,    bid: 600000,    actual: 0,      rqty: 0,    done: false }),
];

for (const file of FILES) {
  console.log(`\n══════════ ${file} ══════════`);
  const html = render(file, JOBS);
  const rowOf = name => {
    const i = html.indexOf(name);
    if (i < 0) return '';
    const start = html.lastIndexOf('<tr', i);
    return html.slice(start, html.indexOf('</tr>', i));
  };

  console.log('\n[every job is listed with the agreed column names]');
  assert('the header uses the agreed vocabulary',
    ['Job Name', 'Job #', 'Status', 'Contract Value', 'Bid Budget', 'Actual', 'Projected Cost', 'Projected Profit', 'GP Earned to Date']
      .every(h => html.includes(`>${h}</th>`)));
  assert('  the old names are gone',
    !/>Contract<\/th>|>Bid<\/th>|>Projected<\/th>|>Profit<\/th>|>Actual Profit<\/th>|>Gross Profit<\/th>/.test(html));
  assert('every job appears', JOBS.every(j => html.includes(j['project-name'])));
  assert('the count is shown in the heading', html.includes('(5 jobs)'));

  console.log('\n[a job in progress]');
  const a = rowOf('Franklin Regional Tennis Court');
  assert('shows its job number',      a.includes('1042'));
  assert('shows its status',          a.includes('In Progress'));
  assert('shows the contract amount', a.includes('$479,312.32'), a);
  assert('shows the bid amount',      a.includes('$375,931.05'));
  assert('shows the actual cost',     a.includes('$261,562.30'));
  // Complete line → projection settles at actual → profit = 479,312.32 - 261,562.30.
  assert('profit is contract minus projected, not minus bid',
    a.includes('$217,750.02'), a);
  assert('  and carries a margin percentage', /\(45\.4%\)/.test(a));

  console.log('\n[a finished job that went over]');
  const b = rowOf('Saint Edmunds Field');
  assert('a completed job costs what it cost', b.includes('$195,000.00'));
  assert('profit is $15,000 on a $210,000 contract', b.includes('$15,000.00'));

  console.log('\n[a job with no contract amount]');
  const c = rowOf('No Contract Yet');
  assert('its costs are still listed', c.includes('$12,000.00') && c.includes('$50,000.00'));
  assert('neither profit is a fabricated loss',
    !c.includes('-$12,000.00'), c);
  assert('the table says why it is excluded from the total',
    html.includes('no contract amount'));

  console.log('\n[the two profit columns are different numbers]');
  const d = rowOf('Half Built Job');
  assert('a quarter-built job projects $400,000', d.includes('$400,000.00'), d);
  assert('Projected Profit is contract minus projected ($600,000)', d.includes('$600,000.00'), d);
  // A quarter of the projected cost is in, so a quarter of the contract is
  // earned: $250,000 earned less $100,000 spent. Contract minus spend would
  // have posted $900,000 — ninety cents of profit on every dollar not yet built.
  assert('GP Earned to Date is the contract earned so far less spend ($150,000)',
    d.includes('$150,000.00') && !d.includes('$900,000.00'), d);
  assert('  its margin is on revenue earned, so it matches the projected margin (60.0%)',
    /\$150,000\.00 <span[^>]*>\(60\.0%\)/.test(d), d);
  assert('  and the hover says how far along the job is',
    d.includes('title="25.0% complete · $250,000.00 of the contract earned"'), d);

  console.log('\n[a signed job that has not started]');
  const e = rowOf('Not Started Job');
  assert('it still projects its bid', e.includes('$600,000.00'));
  assert('Projected Profit is contract minus bid ($200,000)', e.includes('$200,000.00'));
  assert('GP Earned to Date stays blank rather than posting the contract as margin',
    !e.includes('$800,000.00</span>') && !/\(100\.0%\)/.test(e), e);

  console.log('\n[totals]');
  assert('contract total sums every job',   html.includes('$2,489,312.32'));
  assert('actual total sums every job',     html.includes('$568,562.30'));
  assert('project cost total sums every job', html.includes('$1,468,562.30'));
  assert('Projected Profit total covers only jobs with a contract',
    html.includes('$1,032,750.02'), 'expected 217,750.02 + 15,000 + 600,000 + 200,000');
  assert('GP Earned to Date total covers only jobs with a contract AND spend',
    html.includes('$382,750.02'), 'expected 217,750.02 + 15,000 + 150,000');
  assert('  with its margin on the revenue those jobs have earned (40.7%)',
    /\$382,750\.02 <span[^>]*>\(40\.7%\)/.test(html), 'base 479,312.32 + 210,000 + 250,000');

  console.log('\n[ordering and behaviour]');
  assert('live jobs sort above finished ones',
    html.indexOf('Franklin Regional') < html.indexOf('Saint Edmunds'));
  assert('  newest job number first among live jobs',
    html.indexOf('No Contract Yet') < html.indexOf('Franklin Regional'));
  assert('rows open the project', html.includes(`goToProject('a')`));
  assert('both profit bases are stated on screen',
    /Projected Profit is contract value minus <strong>projected<\/strong> final cost/.test(html)
    && /GP Earned to Date is the gross profit on the work done <strong>so far<\/strong>/.test(html));

  console.log('\n[a total with nothing to total is unknown, not zero]');
  // Rendering "$0.00" in profit-green across a portfolio where no job carries
  // a contract asserts break-even on figures nobody has entered yet.
  const noneHtml = render(file, [
    job({ id: 'x', name: 'Unpriced One', job: '900', status: 'In Progress', contract: 0, bid: 1000, actual: 500 }),
    job({ id: 'y', name: 'Unpriced Two', job: '901', status: 'In Progress', contract: 0, bid: 2000, actual: 900 }),
  ]);
  const foot = noneHtml.slice(noneHtml.indexOf('<tfoot>'));
  assert('neither profit total claims $0.00 when no job has a contract',
    !/\$0\.00/.test(foot), foot);
  assert('  both dash instead', (foot.match(/—/g) || []).length >= 2);
  assert('  and the cost columns still total',
    foot.includes('$3,000.00') && foot.includes('$1,400.00'));
  // The spend-only exclusion is separate from the contract-only one.
  const noSpendHtml = render(file, [
    job({ id: 'z', name: 'Signed Not Started', job: '902', status: 'In Progress', contract: 500000, bid: 400000, actual: 0, rqty: 0, done: false }),
  ]);
  const noSpendFoot = noSpendHtml.slice(noSpendHtml.indexOf('<tfoot>'));
  assert('Projected Profit still totals when a job has a contract but no spend',
    noSpendFoot.includes('$100,000.00'), noSpendFoot);
  assert('  while GP Earned to Date dashes', /—/.test(noSpendFoot));

  console.log('\n[empty state]');
  assert('no projects renders an empty state, not a broken table',
    /No projects yet/.test(render(file, [])));
}

// Wiring: the subtab has to be reachable, and its financial figures should not
// be handed to the restricted roles by default.
console.log('\n══════════ wiring ══════════');
for (const file of FILES) {
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  console.log(`\n[${file}]`);
  assert('the Analytics menu offers Financials',
    /id="analytics-item-financials" onclick="analyticsSwitchTab\('financials'\)"/.test(src));
  assert('the panel exists', /<div class="tab-panel" id="tab-financials">/.test(src)
    && /id="fin-content"/.test(src));
  // fresh: opening the tab re-reads the saved bonus percentages.
  assert('switching to it renders', /if \(tab === 'financials'\) renderFinancials\(\{ fresh: true \}\);/.test(src));
  assert('restricted roles do not get it',
    /'financials'\]/.test(src) || /!perm\.visibleTabs\.has\('financials'\)/.test(src));
}

// ── Filters, Excel export and print ─────────────────────────────────────────
// The three have to agree: what you filter to is what you export and what you
// print. An export that quietly ships all 55 jobs when the screen shows 4 is
// the kind of thing nobody notices until it is in someone else's inbox.
console.log('\n══════════ filters, excel and print ══════════');
for (const file of FILES) {
  console.log(`\n[${file}]`);

  const withFilters = (f) => { const m = loadFinancials(file, JOBS); m.setFilters(f); m.renderFinancials(); return m; };

  console.log('  — status filter —');
  const done = withFilters({ q: '', statuses: new Set(['Complete']) });
  assert('filtering to Complete keeps only that job',
    done.html().includes('Saint Edmunds Field') && !done.html().includes('Franklin Regional Tennis Court'));
  assert('  the count shows the filtered share', done.html().includes('1 of 5 jobs'));
  assert('  totals cover the filtered rows, not all of them',
    done.html().includes('$210,000.00') && !done.html().includes('$2,489,312.32'), 'contract total should be just the one job');
  assert('  and the table says the totals are filtered',
    /Totals cover the filtered rows only/.test(done.html()));

  console.log('  — search box —');
  const searched = withFilters({ q: 'franklin' });
  assert('search matches on job name', searched.html().includes('Franklin Regional Tennis Court'));
  assert('  and excludes the rest', !searched.html().includes('Saint Edmunds Field'));
  assert('search matches on job number',
    withFilters({ q: '1039' }).html().includes('Saint Edmunds Field'));
  assert('search is case-insensitive',
    withFilters({ q: 'FRANKLIN' }).html().includes('Franklin Regional Tennis Court'));
  assert('a filter matching nothing says so instead of rendering an empty table',
    /No jobs match these filters/.test(withFilters({ q: 'zzzznope' }).html()));

  console.log('  — the unfiltered view is unchanged —');
  const plain = withFilters({ q: '' });
  assert('no filter shows every job and the plain count', plain.html().includes('(5 jobs)'));
  assert('  and does not claim the totals are filtered',
    !/Totals cover the filtered rows only/.test(plain.html()));
  assert('the status control is a multi-select checklist, not a single-pick dropdown',
    /data-fin-f="statuses"/.test(done.html()) && !/onchange="finSetFilter\('status'/.test(done.html()));

  console.log('  — job name filter —');
  // The Purchase Orders pattern: a checklist of job names. Picking narrows the
  // table, and the totals, export and printout follow it.
  const pick = loadFinancials(file, JOBS);
  pick.pickNames(['Franklin Regional Tennis Court', 'Saint Edmunds Field']);
  pick.renderFinancials();
  const pk = pick.html();
  assert('only the picked jobs are listed',
    pk.includes('Franklin Regional Tennis Court') && pk.includes('Saint Edmunds Field')
    && !pk.includes('Half Built Job') && !pk.includes('No Contract Yet'), pk.slice(0, 200));
  assert('  the heading counts them', pk.includes('2 of 5 jobs'));
  assert('  the filter button shows how many are picked', /Job Name \(2\)/.test(pk));
  assert('  and reads as active', /class="cfb finfb active"/.test(pk));
  assert('totals cover only the picked jobs',
    pk.includes('$689,312.32') && !pk.includes('$2,489,312.32'), 'expected 479,312.32 + 210,000');
  assert('  and the table says the totals are filtered',
    /Totals cover the filtered rows only/.test(pk));

  console.log('  — the filter drives export and print —');
  pick.exportFinancialsCSV();
  const pkCsv = pick.captured.csv.split('\r\n');
  assert('the export ships only the picked jobs', pkCsv.length === 4, pkCsv.length + ' lines');
  assert('  and totals them', pkCsv[3].startsWith('Totals,,,,689312.32'), pkCsv[3]);
  pick.printFinancials();
  assert('the printout carries only the picked jobs',
    pick.captured.print.includes('Saint Edmunds Field') && !pick.captured.print.includes('Half Built Job'));
  assert('  and names the pick on the page', /2 selected jobs/.test(pick.captured.print));

  console.log('  — no pick means every job —');
  const noPick = loadFinancials(file, JOBS);
  noPick.renderFinancials();
  assert('with nothing picked every job is listed', JOBS.every(j => noPick.html().includes(j['project-name'])));
  assert('  the button is not marked active', !/class="cfb finfb active"/.test(noPick.html()));
  assert('  and the button carries no count', /Job Name<\/button>|Job Name ▼/.test(noPick.html()));

  console.log('  — clearing the pick —');
  pick.clearNames();
  assert('clearing restores every job',
    pick.picked() === null && JOBS.every(j => pick.html().includes(j['project-name'])));

  console.log('  — more than one status at once —');
  const multi = loadFinancials(file, JOBS);
  multi.pickStatuses(['In Progress', 'Complete']);
  multi.renderFinancials();
  assert('two statuses keep the jobs in either',
    multi.filtered().length === JOBS.length, `${multi.filtered().length} of ${JOBS.length}`);
  multi.pickStatuses(['Complete']);
  multi.renderFinancials();
  assert('narrowing to one keeps only that one',
    multi.filtered().length === 1 && multi.filtered()[0].status === 'Complete');
  multi.pickStatuses(['Bidding', 'Awarded']);
  multi.renderFinancials();
  assert('statuses no job holds match nothing', multi.filtered().length === 0);
  assert('  and the table says so, rather than showing everything',
    /No jobs match these filters/.test(multi.html()));
  multi.pickStatuses(null);
  multi.renderFinancials();
  assert('no pick means every status', multi.filtered().length === JOBS.length);
  assert('  and the button carries the count when some are picked', (() => {
    const m2 = loadFinancials(file, JOBS);
    m2.pickStatuses(['In Progress', 'Complete']);
    m2.renderFinancials();
    return /Status \(2\)/.test(m2.html()) && /class="cfb finfb active" data-fin-f="statuses"/.test(m2.html());
  })());
  // A blank status has to stay reachable, or such a job can never be included.
  const blankJobs = JOBS.concat([job({ id: 'nostatus', name: 'No Status Job', job: '999', status: '', contract: 1000, bid: 900, actual: 800 })]);
  const blank = loadFinancials(file, blankJobs);
  blank.pickStatuses(['']);
  blank.renderFinancials();
  assert('a job with no status can still be picked',
    blank.filtered().length === 1 && blank.filtered()[0].name === 'No Status Job');
  blank.openStatuses({ getBoundingClientRect: () => ({ left: 0, bottom: 0 }) });
  assert('  and the checklist lists it as (blank)', /\(blank\)/.test(blank.dd.list.innerHTML));

  console.log('  — one dropdown, two fields —');
  const two = loadFinancials(file, JOBS);
  two.renderFinancials();
  two.openStatuses({ getBoundingClientRect: () => ({ left: 0, bottom: 0 }) });
  const statusList = two.dd.list.innerHTML;
  assert('opening Status lists statuses, not job names',
    statusList.includes('In Progress') && !statusList.includes('Half Built Job'));
  two.tickBoxes(['In Progress', 'Complete'], ['Complete']);
  two.applyNames();
  assert('  Apply commits to whichever field was opened',
    two.pickedStatuses() && two.pickedStatuses()[0] === 'Complete' && two.picked() === null,
    'the job-name filter must be untouched');
  two.openNames({ getBoundingClientRect: () => ({ left: 0, bottom: 0 }) });
  assert('opening Job Name lists job names again',
    two.dd.list.innerHTML.includes('Half Built Job'));

  console.log('  — the checklist itself —');
  const dd = loadFinancials(file, JOBS);
  dd.renderFinancials();
  dd.openNames({ getBoundingClientRect: () => ({ left: 10, bottom: 20 }) });
  assert('opening it lists every job name once',
    JOBS.every(j => dd.dd.list.innerHTML.includes(j['project-name'])));
  assert('  with a Select All row', dd.dd.list.innerHTML.includes('(Select All)'));
  assert('  and opens the panel', dd.dd.panel.style.display === 'flex');
  const names = JOBS.map(j => j['project-name']);
  dd.tickBoxes(names, ['Saint Edmunds Field']);
  dd.applyNames();
  assert('Apply commits just the ticked names',
    dd.picked().length === 1 && dd.picked()[0] === 'Saint Edmunds Field');
  assert('  and closes the panel', dd.dd.panel.style.display === 'none');
  assert('  and the table follows', dd.html().includes('Saint Edmunds Field') && !dd.html().includes('Half Built Job'));
  // Everything ticked excludes nothing, so it must clear rather than store a
  // set of every name — otherwise the button reads "filtered" while it is not.
  dd.tickBoxes(names, names);
  dd.applyNames();
  assert('ticking every name is stored as no filter at all', dd.picked() === null);
  assert('  so the button is not marked active', !/class="cfb finfb active"/.test(dd.html()));

  console.log('  — the pick composes with the other filters —');
  const both2 = loadFinancials(file, JOBS);
  both2.pickNames(['Franklin Regional Tennis Court', 'Saint Edmunds Field']);
  both2.setFilters({ q: '', statuses: new Set(['Complete']), names: both2.picked() ? new Set(both2.picked()) : null });
  both2.renderFinancials();
  assert('a picked job that fails the status filter drops out',
    both2.html().includes('Saint Edmunds Field') && !both2.html().includes('Franklin Regional Tennis Court'));

  console.log('  — status colours —');
  // There is no 'Active' status in this app. The set is Bidding / Awarded /
  // In Progress / Substantially Complete / Complete / On Hold, so a colour map
  // keyed on 'Active' left In Progress — the commonest status — rendered as
  // muted grey alongside everything else it failed to match.
  const statusHtml = render(file, ['Bidding', 'Awarded', 'In Progress', 'Substantially Complete', 'Complete', 'On Hold']
    .map((s, i) => job({ id: 's' + i, name: 'Job ' + s, job: String(900 + i), status: s, contract: 100, bid: 90, actual: 80 })));
  for (const [s, cls] of [['Bidding', 'badge-bidding'], ['Awarded', 'badge-awarded'], ['In Progress', 'badge-in-progress'],
                          ['Substantially Complete', 'badge-substantially'], ['Complete', 'badge-complete'], ['On Hold', 'badge-on-hold']]) {
    assert(`${s} gets its own colour`, statusHtml.includes(`proj-badge ${cls}">${s}<`), `expected ${cls}`);
  }
  assert('  no status falls through to the default badge',
    !statusHtml.includes('badge-default'));

  console.log('  — excel export —');
  const exp = withFilters({ q: '' });
  exp.exportFinancialsCSV();
  const csv = exp.captured.csv;
  const csvRows = csv.split('\r\n');
  assert('the export produces a CSV', !!csv);
  assert('  headers match the table, then the worked dates',
    csvRows[0].replace(/^﻿/, '') === finHeaders(file).concat(WORKED_HEADERS).join(','), csvRows[0]);
  assert('  one row per job plus a header and a totals row', csvRows.length === JOBS.length + 2);
  assert('  numbers go out raw so Excel can total them',
    /,479312\.32,375931\.05,261562\.30,/.test(csv), csvRows[1]);
  assert('  no currency symbols or thousands separators to break the parse',
    !/[$]/.test(csv) && !/\d,\d\d\d\./.test(csv));
  // Read by position: the worked-date columns after the profits are blank on
  // an undated job too, so a trailing ',,' alone would prove nothing.
  const ncCells = csvRows.find(l => l.startsWith('No Contract Yet')).split(',');
  const col = h => finHeaders(file).indexOf(h);
  assert('  a not-applicable profit is blank, not zero',
    ncCells[col('Projected Profit')] === '' && ncCells[col('GP Earned to Date')] === '', ncCells.join(','));
  assert('  the last row totals', csvRows[csvRows.length - 1].startsWith('Totals,,,,2489312.32'), csvRows[csvRows.length - 1]);
  assert('  a name containing a comma is quoted', (() => {
    const m = loadFinancials(file, [job({ id: 'q', name: 'Smith, Jones & Co', job: '1', status: 'In Progress', contract: 100, bid: 90, actual: 80 })]);
    m.renderFinancials(); m.exportFinancialsCSV();
    return m.captured.csv.includes('"Smith, Jones & Co"');
  })());
  assert('  the filename names the division and the date',
    /^financials-.*-\d{4}-\d{2}-\d{2}\.csv$/.test(exp.captured.download), exp.captured.download);
  // A cost the table shows as "—" must not export as 0.00. Zero and
  // not-entered are different claims, and the export is what gets summed.
  assert('  a cost the table dashes exports blank, not 0.00',
    ncCells[col('Contract Value')] === '' && ncCells[col('Bid Budget')] === '50000.00', ncCells.join(','));
  assert('  but a genuine $0.00 profit still exports as 0.00', (() => {
    const m = loadFinancials(file, [job({ id: 'be', name: 'Break Even', job: '1', status: 'Complete', contract: 5000, bid: 5000, actual: 5000 })]);
    m.renderFinancials(); m.exportFinancialsCSV();
    return /,0\.00,0\.00\r?\n?/.test(m.captured.csv.split('\r\n')[1] + '\n');
  })(), 'break-even is a fact, not a blank');

  console.log('  — export follows the filter —');
  const expFiltered = withFilters({ q: '', statuses: new Set(['Complete']) });
  expFiltered.exportFinancialsCSV();
  const fcsv = expFiltered.captured.csv.split('\r\n');
  assert('a filtered export ships only the filtered rows', fcsv.length === 3, `${fcsv.length} lines`);
  assert('  and its totals match the filtered set', fcsv[2].startsWith('Totals,,,,210000.00'), fcsv[2]);

  console.log('  — print view —');
  const pr = withFilters({ q: '' });
  pr.printFinancials();
  const doc = pr.captured.print;
  assert('the print view opens a document', !!doc && doc.includes('<!DOCTYPE html>'));
  // The reason this whole section could not run before: printFinancials goes
  // through dwWrite, so the harness has to supply the real report-branding.js
  // rather than a stub. Pinning the band here keeps that wiring load-bearing —
  // a fake dwWrite would satisfy every other assertion below and quietly send
  // an unbranded report to the printer.
  assert('  and it goes out branded, as the print path brands it',
    /data-dw-brand/.test(doc) && /DataWatch/.test(doc),
    'printFinancials writes through dwWrite');
  assert('  it prints itself on load', /window\.print\(\)/.test(doc));
  assert('  it carries every column', finHeaders(file).every(h => doc.includes(`>${h}</th>`)));
  assert('  every job is on it', JOBS.every(j => doc.includes(j['project-name'])));
  assert('  it totals', doc.includes('$2,489,312.32'));
  assert('  it prints on white, not the dark app theme', /background:\s*#fff/.test(doc));
  assert('  the division reads as a name, not a lowercase key',
    /<h2>Financials — [A-Z]/.test(doc), (doc.match(/<h2>[^<]*/) || [''])[0]);
  assert('  the header repeats across pages', /thead\s*\{\s*display:\s*table-header-group/.test(doc));
  const prF = withFilters({ q: '', statuses: new Set(['Complete']) });
  prF.printFinancials();
  assert('a filtered print names the filter on the page',
    /Status:\s*Complete/.test(prF.captured.print), 'so a printout cannot be mistaken for the full book');
  assert('  and prints only those rows',
    !prF.captured.print.includes('Franklin Regional Tennis Court'));

  console.log('  — nothing to export —');
  const none = withFilters({ q: 'zzzznope' });
  none.exportFinancialsCSV();
  none.printFinancials();
  assert('exporting an empty result warns instead of shipping an empty file',
    none.captured.csv === null && none.captured.alerts.length === 2, JSON.stringify(none.captured.alerts));
}

// ── Date range and the worked line ──────────────────────────────────────────
// "When was that job in the ground?" is the question months later. Two rules
// carry the weight here: a range keeps the jobs WORKED inside it — a dated
// entry there, not a first-to-last span that merely straddles it — and the
// money columns stay whole-job, with the range's own spend in a column of its
// own, because contract minus one quarter's spend is not a profit of anything.
console.log('\n══════════ date range and worked dates ══════════');

// Several dated entries on one complete bid line, so projected = actual and
// the whole-job columns are easy to read off.
const dated = (o) => ({
  id: o.id, 'project-name': o.name, 'job-number': o.job, status: o.status || 'In Progress',
  'contract-amount': o.contract,
  bidItems: [{ cost_code: 'CC', sub_code: 'S1', quantity: 1, unit_cost: o.bid,
    _actual: o.days.reduce((s, d) => s + d[1], 0), _rqty: 1, _done: true }],
  dailyRows: o.days.map(([date, cost, extra]) => ({ cost_code: 'CC', sub_code: 'S1', date, cost, labor_hours: 8, ...(extra || {}) })),
});

const DATED = [
  // Worked in March and again in June — never in April.
  dated({ id: 'sp', name: 'Juniata Softball', job: '26094', contract: 10000, bid: 8000,
    days: [['2026-03-04', 1000], ['2026-03-05', 1500], ['2026-06-18', 2000]] }),
  // Straddles New Year.
  dated({ id: 'wh', name: 'Woodland Hills', job: '25008', contract: 5000, bid: 4000,
    days: [['2025-11-12', 500], ['2026-02-03', 700]] }),
  dated({ id: 'mt', name: 'Moon Township', job: '26004', contract: 20000, bid: 15000,
    days: [['2026-07-01', 3000], ['2026-09-30', 4000]] }),
  // A row keyed with a date and never filled in, plus real spend with no date.
  // Neither says when the job was worked.
  dated({ id: 'pt', name: 'Penn Trafford', job: '26093', contract: 3000, bid: 2500,
    days: [['2026-04-10', 0, { labor_hours: 0 }], ['', 900]] }),
  // A material delivery: real spend on a date, but no hours or quantity, so it
  // dates the job without counting as a day worked.
  dated({ id: 'md', name: 'Material Only', job: '26001', contract: 1000, bid: 900,
    days: [['2026-05-01', 250, { labor_hours: 0 }]] }),
];

for (const file of FILES) {
  console.log(`\n[${file}]`);
  const load = f => { const m = loadFinancials(file, DATED); if (f) m.setFilters(f); m.renderFinancials(); return m; };
  const rowIn = (html, name) => {
    const i = html.indexOf(name);
    if (i < 0) return '';
    return html.slice(html.lastIndexOf('<tr', i), html.indexOf('</tr>', i));
  };

  console.log('  — the worked line under each job —');
  const plain = load();
  const ph = plain.html();
  assert('a job shows the dates it was worked and how many days',
    rowIn(ph, 'Juniata Softball').includes('Mar 4 – Jun 18, 2026 · 3 days worked'), rowIn(ph, 'Juniata Softball'));
  assert('  a span across New Year writes both years',
    rowIn(ph, 'Woodland Hills').includes('Nov 12, 2025 – Feb 3, 2026 · 2 days worked'), rowIn(ph, 'Woodland Hills'));
  assert('  it is the quiet meta line, not a column of its own',
    /<div class="pt-meta" title="First entry Mar 4, 2026 · last entry Jun 18, 2026/.test(ph)
    && !/>Worked<\/th>|>First Worked<\/th>/.test(ph));
  assert('a blank dated row and undated spend give no worked line',
    !/day|2026/.test(rowIn(ph, 'Penn Trafford').replace(/26093/g, '')), rowIn(ph, 'Penn Trafford'));
  assert('  but the undated spend still counts toward Actual', rowIn(ph, 'Penn Trafford').includes('$900.00'));
  assert('a dated delivery with no hours dates the job without claiming a day worked',
    rowIn(ph, 'Material Only').includes('May 1, 2026') && !/days? worked/.test(rowIn(ph, 'Material Only')));
  assert('no range means no Actual in Range column', !ph.includes('Actual in Range'));

  console.log('  — worked inside, not merely spanning —');
  const april = load({ from: '2026-04-01', to: '2026-04-30' });
  assert('a job worked in March and June is not in April',
    !april.html().includes('Juniata Softball'), april.html().slice(0, 300));
  assert('  nor is the job whose only April row was left blank', !april.html().includes('Penn Trafford'));
  assert('  and the empty result says so', /No jobs match these filters/.test(april.html()));

  console.log('  — a quarter —');
  const q1 = loadFinancials(file, DATED);
  q1.renderFinancials();
  q1.setPreset('q2026-1');
  const qh = q1.html();
  assert('picking Q1 2026 fills the dates', JSON.stringify(q1.range()) === JSON.stringify({ from: '2026-01-01', to: '2026-03-31', preset: 'q2026-1' }),
    JSON.stringify(q1.range()));
  assert('  keeps the jobs worked in it',
    qh.includes('Juniata Softball') && qh.includes('Woodland Hills')
    && !qh.includes('Moon Township') && !qh.includes('Material Only') && !qh.includes('Penn Trafford'));
  assert('  counts them against the whole book', qh.includes('2 of 5 jobs'));
  assert('  and names the range in the heading', qh.includes('worked or invoiced Q1 2026 (Jan 1 – Mar 31, 2026)'), qh.slice(0, 400));
  assert('an Actual in Range column follows Actual',
    qh.indexOf('>Actual</th>') < qh.indexOf('>Actual in Range</th>')
    && qh.indexOf('>Actual in Range</th>') < qh.indexOf('>Projected Cost</th>'));
  const spq = rowIn(qh, 'Juniata Softball');
  assert('  it holds only the spend dated in the range ($2,500 of $4,500)',
    spq.includes('$2,500.00') && spq.includes('$4,500.00'), spq);
  assert('  while profit stays whole-job — contract minus the whole projection',
    spq.includes('$5,500.00'), spq);
  const qfoot = qh.slice(qh.indexOf('<tfoot>'));
  assert('  and totals across the rows shown', qfoot.includes('$3,200.00') && qfoot.includes('$5,700.00'), qfoot);
  const ths = (qh.match(/<th[ >]/g) || []).length;
  const tds = (spq.match(/<td[ >]/g) || []).length;
  // Invoiced in Range and Net in Range come with the range, beside Actual in Range.
  assert(`  every header has a cell under it (${ths} headers, ${tds} cells)`, ths === tds && ths === 18);
  assert('  and the note says the other columns are still whole-job', /Every other column is still the whole job/.test(qh));

  console.log('  — presets —');
  const oct2 = new Date(2026, 9, 2, 23, 30);   // late evening: already tomorrow in UTC
  const pr = (k, d = oct2) => { const r = q1.presetRange(k, d); return r && r.from + '..' + r.to; };
  assert('This month',   pr('month')        === '2026-10-01..2026-10-31', pr('month'));
  assert('Last month',   pr('last-month')   === '2026-09-01..2026-09-30', pr('last-month'));
  assert('This quarter', pr('quarter')      === '2026-10-01..2026-12-31', pr('quarter'));
  assert('Last quarter', pr('last-quarter') === '2026-07-01..2026-09-30', pr('last-quarter'));
  assert('Year to date ends today, in local time', pr('ytd') === '2026-01-01..2026-10-02', pr('ytd'));
  assert('Last year',    pr('last-year')    === '2025-01-01..2025-12-31', pr('last-year'));
  assert('a named year', pr('y2025')        === '2025-01-01..2025-12-31');
  assert('a named quarter', pr('q2024-2')   === '2024-04-01..2024-06-30');
  const jan15 = new Date(2026, 0, 15);
  assert('in January, last month is last December',
    pr('last-month', jan15) === '2025-12-01..2025-12-31', pr('last-month', jan15));
  assert('  and last quarter is last year\'s Q4',
    pr('last-quarter', jan15) === '2025-10-01..2025-12-31', pr('last-quarter', jan15));
  assert('a leap-year February ends on the 29th',
    pr('month', new Date(2024, 1, 10)) === '2024-02-01..2024-02-29');
  assert('an unknown key is no range', q1.presetRange('nonsense', oct2) === null);

  console.log('  — the menu —');
  const menu = q1.rangeOptions(oct2);
  assert('it offers the rolling periods',
    ['All dates', 'This month', 'Last month', 'This quarter', 'Last quarter', 'Year to date', 'Last year', 'Custom range']
      .every(l => menu.includes(`>${l}</option>`)));
  assert('  a group for each year on file, newest first',
    menu.indexOf('label="2026"') >= 0 && menu.indexOf('label="2026"') < menu.indexOf('label="2025"'));
  assert('  and none for a year nobody worked', !menu.includes('label="2024"'));
  assert('  each year with its quarters',
    menu.includes('value="q2025-4"') && menu.includes('Q3 2025 · Jul–Sep'));
  const mayMenu = q1.rangeOptions(new Date(2026, 4, 1));
  assert('  but not quarters of this year that have not begun',
    mayMenu.includes('value="q2026-2"') && !mayMenu.includes('value="q2026-3"') && mayMenu.includes('value="q2025-3"'));
  assert('  and the picked entry shows as selected', /value="q2026-1" selected/.test(menu));

  console.log('  — typed dates —');
  const typed = loadFinancials(file, DATED);
  typed.renderFinancials();
  typed.setPreset('q2026-1');
  typed.setDate('from', '2026-07-01');
  typed.setDate('to', '');
  assert('typing a date turns the menu to Custom',
    typed.range().preset === 'custom' && typed.preset.value === 'custom');
  assert('  an open end is allowed', typed.html().includes('Moon Township') && !typed.html().includes('Juniata Softball'));
  assert('  and the heading reads "from"', typed.html().includes('worked or invoiced from Jul 1, 2026'));
  const back = load({ from: '2026-09-30', to: '2026-07-01', preset: 'custom' });
  assert('From after To is read the other way round, not as no match',
    back.html().includes('Moon Township'), back.html().slice(0, 300));
  assert('  without rewriting what was typed', back.range().from === '2026-09-30');
  typed.setDate('from', '');
  assert('emptying both dates is no range at all',
    typed.range().preset === '' && typed.preset.value === '' && !typed.html().includes('Actual in Range'));

  console.log('  — clearing —');
  const clr = loadFinancials(file, DATED);
  clr.renderFinancials();
  clr.setPreset('ytd');
  clr.setPreset('');
  assert('All dates clears the range', clr.range().from === '' && clr.range().to === '' && clr.range().preset === '');
  clr.setPreset('last-year');
  clr.setPreset('custom');
  assert('Custom keeps the dates already set', clr.range().preset === 'custom' && clr.range().from !== '');
  clr.clearAll();
  assert('Clear drops the range with the other filters',
    clr.range().from === '' && clr.range().preset === '' && DATED.every(j => clr.html().includes(j['project-name'])));

  console.log('  — the range composes with the other filters —');
  const comp = load({ from: '2026-01-01', to: '2026-03-31', statuses: new Set(['In Progress']), q: 'woodland' });
  assert('a search inside a range narrows further',
    comp.html().includes('Woodland Hills') && !comp.html().includes('Juniata Softball'));

  console.log('  — excel —');
  const xq = load({ from: '2026-01-01', to: '2026-03-31', preset: 'q2026-1' });
  xq.exportFinancialsCSV();
  const xl = xq.captured.csv.replace(/^﻿/, '').split('\r\n');
  const xh = xl[0].split(',');
  assert('a ranged export adds Actual in Range after Actual',
    xh.indexOf('Actual in Range') === xh.indexOf('Actual') + 1, xl[0]);
  const xs = xl.find(l => l.startsWith('Juniata Softball')).split(',');
  assert('  with the spend dated in the range', xs[xh.indexOf('Actual in Range')] === '2500.00', xs.join(','));
  assert('  the worked dates go out as real dates',
    xs[xh.indexOf('First Worked')] === '2026-03-04' && xs[xh.indexOf('Last Worked')] === '2026-06-18'
    && xs[xh.indexOf('Days Worked')] === '3', xs.join(','));
  const xt = xl[xl.length - 1].split(',');
  assert('  the totals row carries the range total', xt[0] === 'Totals' && xt[xh.indexOf('Actual in Range')] === '3200.00', xt.join(','));
  assert('  every line has as many cells as the header',
    xl.every(l => l.split(',').length === xh.length), xl.map(l => l.split(',').length).join(' '));
  assert('  and the filename says which range, and that it keeps the jobs worked or invoiced in it',
    /^financials-.*-worked-or-invoiced-2026-01-01-to-2026-03-31-\d{4}-\d{2}-\d{2}\.csv$/.test(xq.captured.download), xq.captured.download);
  const xp = load();
  xp.exportFinancialsCSV();
  const xpl = xp.captured.csv.replace(/^﻿/, '').split('\r\n');
  const ptc = xpl.find(l => l.startsWith('Penn Trafford')).split(',');
  assert('unranged, a job never dated exports blank worked cells, not a zero day count',
    ptc.slice(-3).join('|') === '||', ptc.join(','));
  assert('  and there is no Actual in Range column', !xpl[0].includes('Actual in Range'));

  console.log('  — print —');
  const pq = load({ from: '2026-01-01', to: '2026-03-31', preset: 'q2026-1' });
  pq.printFinancials();
  const pd = pq.captured.print;
  assert('a ranged printout names the range', pd.includes('Worked or invoiced Q1 2026 (Jan 1 – Mar 31, 2026)'), (pd.match(/<p class="meta">[^]*?<\/p>/) || [''])[0]);
  assert('  carries the Actual in Range column', pd.includes('>Actual in Range</th>'));
  assert('  and the worked line under each name', pd.includes('Mar 4 – Jun 18, 2026 · 3 days worked'));
  const pdThs = (pd.match(/<th[ >]/g) || []).length;
  const pdRow = pd.slice(pd.indexOf('<tbody>'), pd.indexOf('</tr>', pd.indexOf('<tbody>')));
  assert(`  every header has a cell under it (${pdThs} headers)`, (pdRow.match(/<td[ >]/g) || []).length === pdThs);
}

// ── Invoiced, Net Profit, Man Hours and Bonus Amount ────────────────────────
// The job-close figures the office kept on its spreadsheet. Two rows are
// copied straight off the Turf 2025 tab, so the arithmetic is pinned to
// numbers somebody already checked by hand:
//
//   $5,620.86 invoiced, $3,931.54 cost  → $1,689.32 net (30.05%),
//     bonus $254.47 over 52.5 hours = $4.85/hr
//   $543,043.98 invoiced, $524,878.85 cost → $18,165.13 net (3.35%),
//     bonus -$47,937.05 over 1,279.25 hours = -$37.47/hr
//
// at the sheet's 6% overhead, 15% target and 50% share. The loss row is the
// point: the sheet nets it against the total, so the total here must too.
console.log('\n══════════ invoiced, net profit, man hours and bonus ══════════');

// Travel in every form payroll books it, each carrying hours and no cost, so
// a travel row that leaked into Man Hours would show without moving Actual.
const TRAVEL_ROWS = [
  { cost_code: 'CC',     sub_code: 'Travel',        cost: 0, labor_hours: 3 },
  { cost_code: 'CC',     sub_code: '19mm - Travel', cost: 0, labor_hours: 2 },
  { cost_code: 'TRAVEL', sub_code: 'Drive',         cost: 0, labor_hours: 1.5 },
  { cost_code: 'CC',     sub_code: 'S1', field_type: 'Travel', cost: 0, labor_hours: 4 },
];
const billed = (o) => ({
  id: o.id, 'project-name': o.name, 'job-number': o.job, status: 'Complete',
  'contract-amount': o.contract, sqft: o.sqft, invoiced: o.invoiced,
  bidItems: [{ cost_code: 'CC', sub_code: 'S1', quantity: 1, unit_cost: o.actual, _actual: o.actual, _rqty: 1, _done: true }],
  dailyRows: [{ cost_code: 'CC', sub_code: 'S1', cost: o.actual, labor_hours: o.hours }].concat(o.extra || []),
});
const BILLED = [
  billed({ id: 'r3', name: 'Sheet Row Three', job: '25003', contract: 5620.86, invoiced: '5620.86', actual: 3931.54,
           sqft: '1788', hours: 52.5, extra: TRAVEL_ROWS }),
  billed({ id: 'rl', name: 'Sheet Row Loss',  job: '25002', contract: 513163.34, invoiced: '543043.98', actual: 524878.85,
           sqft: '11583', hours: 1279.25 }),
  billed({ id: 'ni', name: 'Not Invoiced',    job: '25001', contract: 9000, invoiced: '', actual: 2000, hours: 10 }),
];

for (const file of FILES) {
  console.log(`\n[${file}]`);
  const area = DIVISION[file].area;
  const m = loadFinancials(file, BILLED);
  m.renderFinancials();
  const html = m.html();
  const rowIn = name => { const i = html.indexOf(name); return html.slice(html.lastIndexOf('<tr', i), html.indexOf('</tr>', i)); };
  const foot = html.slice(html.indexOf('<tfoot>'), html.indexOf('</tfoot>'));

  console.log('  — the columns —');
  for (const h of [area, 'Invoiced', 'Net Profit', 'Man Hours', 'Bonus Amount']) {
    assert(`the table has a ${h} column`, html.includes(`>${h}</th>`));
  }
  assert('  the area sits after Status and the billed figures after GP Earned to Date',
    html.indexOf('>Status</th>') < html.indexOf(`>${area}</th>`)
    && html.indexOf(`>${area}</th>`) < html.indexOf('>Contract Value</th>')
    && html.indexOf('>GP Earned to Date</th>') < html.indexOf('>Invoiced</th>')
    && html.indexOf('>Invoiced</th>') < html.indexOf('>Net Profit</th>')
    && html.indexOf('>Net Profit</th>') < html.indexOf('>Man Hours</th>')
    && html.indexOf('>Man Hours</th>') < html.indexOf('>Bonus Amount</th>'));
  const ths = (html.match(/<th[ >]/g) || []).length;
  assert(`  every header has a cell under it, in the body and the totals (${ths})`,
    ths === 15 && (rowIn('Sheet Row Three').match(/<td[ >]/g) || []).length === ths
    && (foot.match(/<td[ >]/g) || []).length === ths);
  assert('  there is no column for the overhead itself', !/>Overhead<\/th>|>FTSI Overhead<\/th>/.test(html));

  console.log('  — the spreadsheet row —');
  const r3 = rowIn('Sheet Row Three');
  assert(`shows its ${area}`, r3.includes('>1,788<'), r3);
  assert('shows what was invoiced', r3.includes('$5,620.86'));
  assert('Net Profit is invoiced less actual, with its margin on invoiced',
    /\$1,689\.32 <span[^>]*>\(30\.1%\)/.test(r3), r3);
  assert('Bonus Amount matches the sheet to the cent', r3.includes('$254.47'), r3);
  assert('  with the bonus per man hour beside it', r3.includes('($4.85/hr)'), r3);
  assert('Man Hours leave out every kind of travel row', r3.includes('>52.5<'), r3);
  assert('  while the travel rows still cost what they cost', r3.includes('$3,931.54'));

  console.log('  — the loss row —');
  const rl = rowIn('Sheet Row Loss');
  assert('a job under the line posts a negative bonus, as the sheet does',
    rl.includes('-$47,937.05') && rl.includes('(-$37.47/hr)'), rl);
  assert('  in red', /color:var\(--red\)">-\$47,937\.05/.test(rl), rl);
  assert('  on a positive net profit', /\$18,165\.13 <span[^>]*>\(3\.3%\)/.test(rl), rl);
  assert('hours keep their quarters', rl.includes('>1,279.25<'));

  console.log('  — nothing invoiced —');
  const ni = rowIn('Not Invoiced');
  assert('net profit and bonus are blank, not the cost posted as a loss',
    !ni.includes('-$2,000.00') && (ni.match(/>—</g) || []).length >= 3, ni);
  assert('  its man hours still show', ni.includes('>10<'));
  assert('  and the note says why it is left out of the totals', /1 job has nothing invoiced yet/.test(html));

  console.log('  — totals —');
  assert('area totals', foot.includes('>13,371<'), foot);
  assert('invoiced totals', foot.includes('$548,664.84'));
  assert('net profit totals the invoiced jobs, margin on what they billed',
    /\$19,854\.45 <span[^>]*>\(3\.6%\)/.test(foot), foot);
  assert('the bonus total nets the loss off the gain', foot.includes('-$47,682.58'), foot);
  assert('  per hour over the invoiced jobs\' hours only', foot.includes('(-$35.80/hr)'), foot);
  assert('man hours total every job', foot.includes('>1,341.75<'), foot);

  console.log('  — what counts as travel —');
  assert('a sub code of Travel', m.isTravel({ sub_code: ' travel ' }));
  assert('  a paving code ending in Travel', m.isTravel({ sub_code: '19mm - Travel' }));
  assert('  a travel cost code', m.isTravel({ cost_code: 'Travel', sub_code: 'Pickup' }));
  assert('  payroll\'s Travel flag', m.isTravel({ field_type: 'Travel', sub_code: 'Laser Grading' }));
  assert('  but not a word that merely starts with it', !m.isTravel({ sub_code: 'Form Traveler' }));
  assert('  nor an ordinary labor row', !m.isTravel({ cost_code: 'CC', sub_code: 'S1', field_type: 'Labor' }));

  console.log('  — the bonus percentages —');
  assert('the strip offers all three, at the sheet\'s figures',
    /id="fin-bonus-overhead"[^>]*value="6"/.test(html) && /id="fin-bonus-target"[^>]*value="15"/.test(html)
    && /id="fin-bonus-share"[^>]*value="50"/.test(html), html.slice(0, 2500));
  assert('  above the table', html.indexOf('fin-bonus-overhead') < html.indexOf('<table'));
  // Until the saved figures are read, a save would send this browser's guess.
  assert('  locked until the saved figures have been read',
    ['overhead', 'target', 'share'].every(k => new RegExp(`id="fin-bonus-${k}"[^>]*disabled`).test(html))
    && html.includes('loading the saved figures'));
  assert('the Bonus header spells out the formula in use',
    html.includes('title="50% of the net profit left after 6% overhead and the 15% profit target come off the invoiced amount">Bonus Amount'));
  assert('its settings key belongs to this division', m.settingsKey === DIVISION[file].key, m.settingsKey);
  assert('the table scrolls inside a wrapper that shows its scrollbar and pins the job name',
    html.includes('class="proj-table-wrap fin-table-wrap"'));

  console.log('  — to the cent —');
  // A job billed at exactly its cost: the float sum of the costs runs a hair
  // over the invoice, which used to print as a red -$0.00.
  const even = loadFinancials(file, [{
    id: 'be', 'project-name': 'Billed At Cost', 'job-number': '1', status: 'Complete', 'contract-amount': 6000, invoiced: '5125.70',
    bidItems: [{ cost_code: 'CC', sub_code: 'S1', quantity: 1, unit_cost: 5125.70, _actual: 5125.70, _rqty: 1, _done: true }],
    dailyRows: [1840.25, 2310.10, 975.35].map(c => ({ cost_code: 'CC', sub_code: 'S1', cost: c })),
  }]);
  even.renderFinancials();
  even.exportFinancialsCSV();
  const evenRow = (h => h.slice(h.lastIndexOf('<tr', h.indexOf('Billed At Cost')), h.indexOf('</tr>', h.indexOf('Billed At Cost'))))(even.html());
  assert('a job billed at exactly its cost nets $0.00, not -$0.00',
    /color:var\(--green\)">\$0\.00 <span[^>]*>\(0\.0%\)/.test(evenRow) && !evenRow.includes('-$0.00'), evenRow);
  const evenCsv = even.captured.csv.replace(/^\uFEFF/, '').split('\r\n');
  assert('  and exports 0.00', evenCsv[1].split(',')[evenCsv[0].split(',').indexOf('Net Profit')] === '0.00', evenCsv[1]);
  // 50% × (102,685.22 − 21% × 172,085) = 33,273.685 — a half cent, which the
  // on-screen formatter and toFixed used to round apart.
  const half = loadFinancials(file, [billed({ id: 'hc', name: 'Half Cent', job: '2', contract: 172085, invoiced: '172085', actual: 69399.78, hours: 100 })]);
  half.renderFinancials();
  half.exportFinancialsCSV();
  half.printFinancials();
  const halfCsv = half.captured.csv.replace(/^\uFEFF/, '').split('\r\n');
  const bonusCol = halfCsv[0].split(',').indexOf('Bonus Amount');
  assert('a half-cent bonus reads the same on screen, in Excel and on paper',
    half.html().includes('$33,273.69') && halfCsv[1].split(',')[bonusCol] === '33273.69'
    && halfCsv[2].split(',')[bonusCol] === '33273.69' && half.captured.print.includes('$33,273.69'),
    halfCsv[1] + ' / ' + halfCsv[2]);

  console.log('  — excel —');
  const x = loadFinancials(file, BILLED);
  x.renderFinancials();
  x.exportFinancialsCSV();
  const xl = x.captured.csv.replace(/^﻿/, '').split('\r\n');
  const xh = xl[0].split(',');
  const cell = (line, h) => line.split(',')[xh.indexOf(h)];
  const x3 = xl.find(l => l.startsWith('Sheet Row Three'));
  assert('the export carries the new columns in the table\'s order',
    xl[0] === finHeaders(file).concat(WORKED_HEADERS).join(','), xl[0]);
  assert('  as raw numbers',
    cell(x3, area) === '1788' && cell(x3, 'Invoiced') === '5620.86' && cell(x3, 'Net Profit') === '1689.32'
    && cell(x3, 'Man Hours') === '52.5' && cell(x3, 'Bonus Amount') === '254.47', x3);
  assert('  a negative bonus goes out negative',
    cell(xl.find(l => l.startsWith('Sheet Row Loss')), 'Bonus Amount') === '-47937.05');
  const xni = xl.find(l => l.startsWith('Not Invoiced'));
  assert('  nothing invoiced exports blanks, not zeros',
    cell(xni, 'Invoiced') === '' && cell(xni, 'Net Profit') === '' && cell(xni, 'Bonus Amount') === ''
    && cell(xni, 'Man Hours') === '10', xni);
  const xt = xl[xl.length - 1];
  assert('  and the totals row totals them',
    cell(xt, area) === '13371' && cell(xt, 'Invoiced') === '548664.84' && cell(xt, 'Net Profit') === '19854.45'
    && cell(xt, 'Man Hours') === '1341.75' && cell(xt, 'Bonus Amount') === '-47682.58', xt);
  assert('  every line has as many cells as the header', xl.every(l => l.split(',').length === xh.length));

  console.log('  — print —');
  x.printFinancials();
  const pd = x.captured.print;
  assert('the printout carries the new columns', finHeaders(file).every(h => pd.includes(`>${h}</th>`)));
  assert('  with the bonus and its rate per hour', pd.includes('$254.47 ($4.85/hr)') && pd.includes('-$47,937.05 (-$37.47/hr)'));
  assert('  the percentages it was worked out at', pd.includes('Bonus: 6% overhead, 15% profit target, 50% share'));
  assert('  on a landscape page, since fourteen columns do not fit across a portrait one',
    /@page\s*\{\s*size:\s*landscape/.test(pd));
  const pdThs = (pd.match(/<th[ >]/g) || []).length;
  const pdRow = pd.slice(pd.indexOf('<tbody>'), pd.indexOf('</tr>', pd.indexOf('<tbody>')));
  const pdFoot = pd.slice(pd.indexOf('<tfoot>'), pd.indexOf('</tfoot>'));
  assert(`  every header has a cell under it (${pdThs})`,
    (pdRow.match(/<td[ >]/g) || []).length === pdThs && (pdFoot.match(/<td[ >]/g) || []).length === pdThs);
}

// ── Invoices by date ────────────────────────────────────────────────────────
// A job billed over two years — worked November to February, invoiced in
// December and again in March — has to show each year what was billed in it,
// not the whole bill in the year it finished. Over a date range, Invoiced in
// Range is what was billed on the invoices dated inside it and Net in Range
// that less Actual in Range; a job billed in the range but not worked in it
// (the retention, the January final) is in the range's figures too. A job
// keyed in before invoices were dated keeps its one figure as its total, and
// that figure, with no date, is in no range.
console.log('\n══════════ invoices by date ══════════');

const billedJob = o => ({ ...dated(o), ...(o.invoices ? { invoices: o.invoices } : {}), invoiced: o.invoiced });
const INVOICED = [
  billedJob({ id: 'wh', name: 'Woodland Hills', job: '25008', contract: 5000, bid: 4000,
    days: [['2025-11-12', 500], ['2026-02-03', 700]], invoiced: '5000',
    invoices: [{ id: 'i1', date: '2025-12-15', amount: '3000', number: '1001' },
               { id: 'i2', date: '2026-03-31', amount: '2000', number: '1002' }] }),
  // Worked in 2025 only; its retention billed in January 2026.
  billedJob({ id: 'rt', name: 'Retention Only', job: '25010', contract: 1000, bid: 800,
    days: [['2025-06-10', 600]], invoiced: '1000',
    invoices: [{ id: 'r1', date: '2025-07-01', amount: '900' }, { id: 'r2', date: '2026-01-20', amount: '100', note: 'retention' }] }),
  // Keyed in before invoices were dated: the one figure, no lines.
  billedJob({ id: 'lg', name: 'Legacy Figure', job: '25011', contract: 2000, bid: 1500,
    days: [['2026-05-05', 1200]], invoiced: '1800' }),
  // Its lines all deleted, with an old figure still on the record: the lines
  // are what was billed, and there are none.
  billedJob({ id: 'cl', name: 'Lines Cleared', job: '25012', contract: 900, bid: 700,
    days: [['2026-06-01', 300]], invoiced: '450', invoices: [] }),
  // Billed in 2023 and worked in no year the menu would otherwise offer.
  billedJob({ id: 'ol', name: 'Old Invoice', job: '23001', contract: 400, bid: 300,
    days: [['', 50]], invoiced: '400', invoices: [{ id: 'o1', date: '2023-04-12', amount: '400' }] }),
];

// The cells under a table's headers, as text, by header: the row's figures
// read by column, not by where a dollar amount happens to appear.
const tableCols = (html, name) => {
  const head = (html.match(/<thead>[^]*?<\/thead>/) || [''])[0];
  const hs = head.split(/<th\b[^>]*>/).slice(1).map(c => c.replace(/<\/th>[^]*$/, '').replace(/<[^>]+>/g, '').trim());
  let row;
  if (name === 'Totals') row = (html.match(/<tfoot>[^]*?<\/tfoot>/) || [''])[0];
  else {
    const i = html.indexOf(name);
    row = i < 0 ? '' : html.slice(html.lastIndexOf('<tr', i), html.indexOf('</tr>', i));
  }
  const cs = row.split(/<td\b[^>]*>/).slice(1).map(c => c.replace(/<\/td>[^]*$/, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
  const out = {};
  hs.forEach((h, k) => { out[h] = cs[k]; });
  out._n = [hs.length, cs.length];
  return out;
};

for (const file of FILES) {
  console.log(`\n[${file}]`);
  const load = preset => { const m = loadFinancials(file, INVOICED); m.renderFinancials(); if (preset) m.setPreset(preset); return m; };

  console.log('  — whole jobs —');
  const all = load().html();
  assert('Invoiced is the invoices added up', tableCols(all, 'Woodland Hills').Invoiced === '$5,000.00', JSON.stringify(tableCols(all, 'Woodland Hills')));
  assert('  and Net Profit is taken off that total', tableCols(all, 'Woodland Hills')['Net Profit'].startsWith('$3,800.00'));
  assert('  a job keyed in before invoices were dated keeps its one figure', tableCols(all, 'Legacy Figure').Invoiced === '$1,800.00');
  assert('  a job whose lines were all deleted has billed nothing, whatever the old figure says',
    tableCols(all, 'Lines Cleared').Invoiced === '—' && tableCols(all, 'Lines Cleared')['Net Profit'] === '—', JSON.stringify(tableCols(all, 'Lines Cleared')));
  assert('  no range, no ranged columns', !/in Range<\/th>/.test(all));

  console.log('  — 2025 —');
  const y25 = load('y2025').html();
  const wh25 = tableCols(y25, 'Woodland Hills');
  assert('Woodland Hills in 2025: the December invoice against the November spend',
    wh25['Actual in Range'] === '$500.00' && wh25['Invoiced in Range'] === '$3,000.00' && wh25['Net in Range'].startsWith('$2,500.00'), JSON.stringify(wh25));
  assert('  the margin is on what was billed in the range', wh25['Net in Range'].includes('(83.3%)'), wh25['Net in Range']);
  assert('  the whole-job columns stay whole', wh25.Invoiced === '$5,000.00' && wh25.Actual === '$1,200.00');
  assert('  the job worked only in 2026 is not in 2025', !y25.includes('Legacy Figure'));
  assert('  and every header has a cell under it', wh25._n[0] === wh25._n[1] && wh25._n[0] === 18, JSON.stringify(wh25._n));
  assert('the columns sit beside what they narrow: Invoiced, Invoiced in Range, Net Profit, Net in Range',
    y25.indexOf('>Actual</th>') < y25.indexOf('>Actual in Range</th>')
    && y25.indexOf('>Invoiced</th>') < y25.indexOf('>Invoiced in Range</th>')
    && y25.indexOf('>Invoiced in Range</th>') < y25.indexOf('>Net Profit</th>')
    && y25.indexOf('>Net Profit</th>') < y25.indexOf('>Net in Range</th>')
    && y25.indexOf('>Net in Range</th>') < y25.indexOf('>Man Hours</th>'));

  console.log('  — 2026 —');
  const m26 = load('y2026');
  const y26 = m26.html();
  const wh26 = tableCols(y26, 'Woodland Hills'), rt26 = tableCols(y26, 'Retention Only'), lg26 = tableCols(y26, 'Legacy Figure');
  assert('Woodland Hills in 2026: the March invoice against the February spend',
    wh26['Actual in Range'] === '$700.00' && wh26['Invoiced in Range'] === '$2,000.00' && wh26['Net in Range'].startsWith('$1,300.00'), JSON.stringify(wh26));
  assert('a job billed in 2026 but not worked in it is in 2026 — its retention',
    rt26['Actual in Range'] === '—' && rt26['Invoiced in Range'] === '$100.00' && rt26['Net in Range'].startsWith('$100.00'), JSON.stringify(rt26));
  assert('a figure with no date is in no year: billed nothing in 2026, its spend there a shortfall',
    lg26['Invoiced in Range'] === '—' && lg26['Net in Range'].startsWith('-$1,200.00'), JSON.stringify(lg26));
  const tot26 = tableCols(y26, 'Totals');
  assert('the totals are the range\'s: billed $2,100 against $2,200 spent',
    tot26['Invoiced in Range'] === '$2,100.00' && tot26['Actual in Range'] === '$2,200.00' && tot26['Net in Range'].startsWith('-$100.00'), JSON.stringify(tot26));
  assert('  and the note names the figure with no date',
    /1 job carries \$1,800\.00 invoiced with no date, which is in no range/.test(y26), (y26.match(/The date range keeps[^]*?<\/p>/) || [''])[0]);
  assert('  and says the range keeps a job invoiced in it', /keeps the jobs with a daily entry or an invoice dated inside it/.test(y26));
  assert('a cell with undated money beside it says how much', /title="\$1,800\.00 more invoiced with no date, which is in no range"/.test(y26));

  console.log('  — the menu —');
  const menu = load().rangeOptions(new Date(2026, 10, 30));
  assert('the range menu offers a year only invoiced in', menu.includes('label="2023"'), menu.slice(0, 200));
  const y23 = load('y2023').html();
  assert('  and that year holds the job billed in it', tableCols(y23, 'Old Invoice')['Invoiced in Range'] === '$400.00', JSON.stringify(tableCols(y23, 'Old Invoice')));

  console.log('  — a line with no amount —');
  // Dated before its figure is in, or kept at $0 as a void: it bills nothing,
  // as on Home and under the card's list. It put a job worked and billed in
  // 2025 into Q1 2026, and that job's whole-job Contract, Actual, Net Profit
  // and Bonus into Q1's totals; and it offered a year nothing was billed in.
  const BLANKS = [...INVOICED,
    billedJob({ id: 'bl', name: 'Blank Line Job', job: '25020', contract: 250000, bid: 200000,
      days: [['2025-06-10', 240000]], invoiced: '240000',
      invoices: [{ id: 'b1', date: '2025-07-01', amount: '240000' }, { id: 'b2', date: '2026-02-10', amount: '' }] }),
    billedJob({ id: 'vd', name: 'Voided Invoice Job', job: '25021', contract: 90000, bid: 80000,
      days: [['2025-05-10', 60000]], invoiced: '90000',
      invoices: [{ id: 'v1', date: '2025-06-01', amount: '90000' }, { id: 'v2', date: '2026-03-02', amount: '0', number: '1003', note: 'void' }] }),
    billedJob({ id: 'zo', name: 'Void Only', job: '22001', contract: 100, bid: 50,
      days: [['', 10]], invoiced: '', invoices: [{ id: 'z1', date: '2022-02-10', amount: '0', note: 'void' }] }),
  ];
  const loadB = preset => { const m = loadFinancials(file, BLANKS); m.renderFinancials(); if (preset) m.setPreset(preset); return m; };
  for (const [preset, what] of [['q2026-1', 'Q1 2026'], ['y2026', '2026']]) {
    const h = loadB(preset).html();
    assert(`${what}: a job whose only line in it has no amount — blank, or a $0 void — is not in it`,
      !h.includes('Blank Line Job') && !h.includes('Voided Invoice Job') && h.includes('Woodland Hills'), h.slice(0, 300));
    const t = tableCols(h, 'Totals'), t0 = tableCols(load(preset).html(), 'Totals');
    delete t._n; delete t0._n;
    assert('  nor are its whole-job figures in the range\'s totals', JSON.stringify(t) === JSON.stringify(t0), JSON.stringify([t, t0]));
  }
  const bmenu = loadB().rangeOptions(new Date(2026, 10, 30));
  assert('a year only a line with no amount is dated in is not offered', !bmenu.includes('label="2022"') && bmenu.includes('label="2023"'),
    bmenu.slice(0, 300));

  console.log('  — a credit —');
  // A credit memo dated after the job's final bill, keyed as a negative
  // amount: it counts in its range as any invoice does. It read "$-500.00",
  // and its Net in Range carried a margin of 100% — the totals' 900% — on a
  // base that is itself a loss.
  const CREDITS = [
    billedJob({ id: 'cr', name: 'Credit Memo Job', job: '25030', contract: 20000, bid: 16000,
      days: [['2025-06-10', 15000]], invoiced: '19500',
      invoices: [{ id: 'c1', date: '2025-06-01', amount: '20000' }, { id: 'c2', date: '2026-02-10', amount: '-500', note: 'credit' }] }),
    billedJob({ id: 'wq', name: 'Worked Q1 Job', job: '25031', contract: 9000, bid: 7000,
      days: [['2026-02-03', 4000]], invoiced: '1000', invoices: [{ id: 'q1', date: '2025-11-01', amount: '1000' }] }),
  ];
  const mc = loadFinancials(file, CREDITS);
  mc.renderFinancials();
  mc.setPreset('q2026-1');
  const hc = mc.html(), cr = tableCols(hc, 'Credit Memo Job'), ct = tableCols(hc, 'Totals');
  assert('Q1 2026, a credit the only line dated in it: Invoiced in Range -$500.00, the sign first; Net in Range -$500.00, no margin on that negative base',
    cr['Invoiced in Range'] === '-$500.00' && cr['Net in Range'] === '-$500.00', JSON.stringify(cr));
  assert('  the totals alike: -$500.00 billed in the range, -$4,500.00 net, no margin',
    ct['Invoiced in Range'] === '-$500.00' && ct['Net in Range'] === '-$4,500.00', JSON.stringify(ct));
  assert('  a positive base keeps its margin: the whole job\'s Net Profit, $4,500.00 on $19,500.00 invoiced (23.1%)',
    cr['Net Profit'] === '$4,500.00 (23.1%)' && cr['Invoiced'] === '$19,500.00', JSON.stringify(cr));
  mc.printFinancials();
  const pc = mc.captured.print;
  assert('  the printout alike: no "$-", no margin on the credit or the totals',
    pc.includes('-$500.00') && !pc.includes('$-') && !pc.includes('-$500.00 (100.0%)') && !pc.includes('-$4,500.00 (900.0%)'),
    (pc.match(/.{40}\$-.{40}|.{40}\(100\.0%\).{10}|.{40}\(900\.0%\).{10}/g) || []).join(' | '));

  console.log('  — a cost that nets to nothing —');
  // Entries that cancel (a return keyed as a negative) leave a float such as
  // -5.7e-14. It read "-$0.00" ("$-0.00" before), where an exact 0 reads —,
  // and "-0.00" in the export, where an exact 0 is blank.
  const NETTED = [dated({ id: 'nz', name: 'Netted Job', job: '25040', contract: 5000, bid: 4000,
    days: [['2026-02-03', 100.1], ['2026-02-04', 200.2], ['2026-02-05', -300.3]] })];
  const mz = loadFinancials(file, NETTED);
  mz.renderFinancials();
  const hz = mz.html(), zr = tableCols(hz, 'Netted Job'), zt = tableCols(hz, 'Totals');
  assert('a job whose entries net to a float\'s leftover: its Actual reads —, as an exact 0 does, in its row and the totals',
    zr['Actual'] === '—' && zt['Actual'] === '—' && !hz.includes('-$0.00') && !hz.includes('$-0.00'), JSON.stringify([zr['Actual'], zt['Actual']]));
  mz.printFinancials();
  assert('  the printout alike', !mz.captured.print.includes('-$0.00') && !mz.captured.print.includes('$-0.00'),
    (mz.captured.print.match(/.{30}-\$?0\.00.{10}|.{30}\$-0\.00.{10}/g) || []).join(' | '));
  mz.exportFinancialsCSV();
  const zl = mz.captured.csv.replace(/^﻿/, '').split('\r\n'), zh = zl[0].split(',');
  const zrow = (zl.find(x => x.startsWith('Netted Job,') || x.startsWith('"Netted Job')) || '').split(',');
  assert('  and the export leaves it blank, not -0.00', zrow[zh.indexOf('Actual')] === '' && !zl.join('\n').includes('-0.00'),
    zrow.join(','));

  console.log('  — each figure as on the job\'s own page —');
  // The cent decides only "nothing" and the sign. Rounded to the cent first, a
  // negative half-cent lost one: -$25.125 read -$25.12, where the job's own
  // page and the export before said -$25.13.
  const HALF = [
    job({ id: 'hc', name: 'Half Cent Job', job: '1050', status: 'Complete', contract: 1000, bid: 900, actual: 1025.125 }),
    // Billed at cost: its entries add up to 705.8000000000001.
    job({ id: 'ac', name: 'At Cost Job', job: '1051', status: 'Complete', contract: 705.8, bid: 700, actual: 137.1 + 568.7 }),
  ];
  const mh = loadFinancials(file, HALF);
  mh.renderFinancials();
  const hh = mh.html(), hcr = tableCols(hh, 'Half Cent Job'), acr = tableCols(hh, 'At Cost Job');
  const acRow = hh.slice(hh.lastIndexOf('<tr', hh.indexOf('At Cost Job')), hh.indexOf('</tr>', hh.indexOf('At Cost Job')));
  assert('a negative half-cent reads as on the job\'s own page: Projected Profit -$25.13',
    /^-\$25\.13 /.test(hcr['Projected Profit']), JSON.stringify(hcr['Projected Profit']));
  assert('  a job billed at cost: Projected Profit and GP Earned $0.00 (0.0%), in green — not -0.0%, not red',
    acr['Projected Profit'] === '$0.00 (0.0%)' && acr['GP Earned to Date'] === '$0.00 (0.0%)' && !acRow.includes('var(--red)'),
    JSON.stringify([acr['Projected Profit'], acr['GP Earned to Date']]));
  mh.printFinancials();
  const hp = mh.captured.print;
  assert('  the printout alike: -$25.13, and $0.00 (0.0%) in the at-cost row, none of it red',
    hp.includes('-$25.13') && !hp.includes('-0.0%') && !/class="n neg">\$0\.00/.test(hp), (hp.match(/.{30}(-0\.0%|neg">\$0\.00).{10}/g) || []).join(' | '));
  mh.exportFinancialsCSV();
  const hl = mh.captured.csv.replace(/^﻿/, '').split('\r\n'), hhd = hl[0].split(',');
  const hrow = name => (hl.find(x => x.startsWith(name + ',') || x.startsWith('"' + name)) || '').split(',');
  assert('  and the export: -25.13, and 0.00 for the at-cost job\'s profits',
    hrow('Half Cent Job')[hhd.indexOf('Projected Profit')] === '-25.13' && hrow('At Cost Job')[hhd.indexOf('Projected Profit')] === '0.00'
      && hrow('At Cost Job')[hhd.indexOf('GP Earned to Date')] === '0.00',
    JSON.stringify([hrow('Half Cent Job')[hhd.indexOf('Projected Profit')], hrow('At Cost Job')[hhd.indexOf('Projected Profit')]]));
  // Nets that cancel in the totals: billed 100.10 over, 200.20 over and 300.30 under.
  const NETS = ['1100.10', '1200.20', '699.70'].map((b, i) => billedJob({ id: 'n' + i, name: 'Net Job ' + i, job: '106' + i,
    contract: 2000, bid: 1500, days: [['2026-02-0' + (i + 1), 1000]], invoiced: b,
    invoices: [{ id: 'nl' + i, date: '2026-03-0' + (i + 1), amount: b }] }));
  const mn = loadFinancials(file, NETS);
  mn.renderFinancials();
  const nt = tableCols(mn.html(), 'Totals');
  mn.printFinancials();
  assert('  nets that cancel in the totals: Net Profit $0.00 (0.0%), in the table and the printout',
    nt['Net Profit'] === '$0.00 (0.0%)' && !mn.captured.print.includes('-0.0%'), JSON.stringify(nt['Net Profit']));

  console.log('  — export —');
  m26.exportFinancialsCSV();
  const xl = m26.captured.csv.replace(/^﻿/, '').split('\r\n');
  const xh = xl[0].split(',');
  const xr = name => { const l = xl.find(x => x.startsWith(name + ',') || x.startsWith('"' + name)); return l ? l.split(',') : []; };
  assert('the export carries the ranged columns where the table does',
    xh.indexOf('Invoiced in Range') === xh.indexOf('Invoiced') + 1 && xh.indexOf('Net in Range') === xh.indexOf('Net Profit') + 1
    && xh.indexOf('Actual in Range') === xh.indexOf('Actual') + 1, xl[0]);
  const xw = xr('Woodland Hills'), xrt = xr('Retention Only'), xlg = xr('Legacy Figure');
  assert('  with what was billed and netted in the range',
    xw[xh.indexOf('Invoiced in Range')] === '2000.00' && xw[xh.indexOf('Net in Range')] === '1300.00', xw.join(','));
  assert('  a job not worked in the range exports a blank Actual in Range',
    xrt[xh.indexOf('Actual in Range')] === '' && xrt[xh.indexOf('Invoiced in Range')] === '100.00', xrt.join(','));
  assert('  nothing billed in the range is blank, its net still the shortfall',
    xlg[xh.indexOf('Invoiced in Range')] === '' && xlg[xh.indexOf('Net in Range')] === '-1200.00', xlg.join(','));
  const xt = xl[xl.length - 1].split(',');
  assert('  and the totals row carries them', xt[0] === 'Totals' && xt[xh.indexOf('Invoiced in Range')] === '2100.00'
    && xt[xh.indexOf('Net in Range')] === '-100.00' && xt.length === xh.length, xt.join(','));
  assert('  every row is as wide as the header', xl.slice(1).every(l => l.split(',').length === xh.length), xl.join('\n'));

  console.log('  — print —');
  m26.printFinancials();
  const pd = m26.captured.print;
  const pdThs = (pd.match(/<th[ >]/g) || []).length;
  const pdRow = pd.slice(pd.indexOf('<tbody>'), pd.indexOf('</tr>', pd.indexOf('<tbody>')));
  const pdFoot = pd.slice(pd.indexOf('<tfoot>'), pd.indexOf('</tfoot>'));
  assert('the printout carries both ranged invoice columns', pd.includes('>Invoiced in Range</th>') && pd.includes('>Net in Range</th>'));
  assert(`  every header has a cell under it (${pdThs} headers)`,
    (pdRow.match(/<td[ >]/g) || []).length === pdThs && (pdFoot.match(/<td[ >]/g) || []).length === pdThs);
  assert('  and its note names the figure with no date', /1 job carries \$1,800\.00 invoiced with no date, which is in no range/.test(pd));
}

// Where the figures are keyed in: the job's invoices on the project card,
// next to the contract they are billed against. Invoiced to Date is their
// total, kept by the list, and typed into no longer.
console.log('\n[the project card takes the invoices]');
for (const file of FILES) {
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const sec = src.slice(src.indexOf('Contract &amp; Financials</div>'), src.indexOf('Scope &amp; Notes</div>'));
  assert(`${file}: Contract & Financials shows Invoiced to Date as the invoices' total`,
    sec.includes('<label>Invoiced to Date</label>')
    && sec.includes(`id="inv-total-\${p.id}" value="\${_invTotalText(p)}" disabled`), sec.slice(0, 300));
  assert(`  ${file}: and nothing types into the old figure`, !sec.includes(`updateProjectField('\${p.id}','invoiced'`));
  assert(`  ${file}: with the Invoices list under the grid`,
    sec.includes(`<div class="inv-block" id="inv-block-\${p.id}">\${_invBlockHTML(p)}</div>`));
  assert(`  ${file}: and a new project starts with it blank`,
    (src.match(/'sqft': '', 'invoiced': '',/g) || []).length === 2);
}

// A removed helper still called from somewhere is a runtime ReferenceError the
// page parses straight past — the export and print both threw that way once.
console.log('\n[nothing calls a helper that no longer exists]');
for (const file of FILES) {
  const src   = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const block = src.slice(src.indexOf('/* ── Financials ───'), src.indexOf('function renderSubCodePerf'));
  const declared = new Set([...block.matchAll(/function (\w+)\s*\(/g)].map(m => m[1]));
  const called   = new Set([...block.matchAll(/\b(_financials\w+|fin[A-Z]\w+)\s*\(/g)].map(m => m[1]));
  const missing  = [...called].filter(n => !declared.has(n));
  assert(`${file}: every Financials helper it calls is defined`,
    missing.length === 0, missing.join(', '));
  const stale = ['finSelected', '_financialsActive', 'finShowSelectedOnly', 'finToggleRow']
    .filter(n => block.includes(n));
  assert(`  and the removed row-selection code is gone`, stale.length === 0, stale.join(', '));
}

// The buttons have to exist on the page, not just the functions behind them.
console.log('\n[the controls are wired up]');
for (const file of FILES) {
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  assert(`${file} has a search box, status filter and clear`,
    /oninput="finSetFilter\('q', this\.value\)"/.test(src)
    && /data-fin-f="statuses"/.test(src)
    && /onclick="finClearFilters\(\)"/.test(src));
  assert(`  ${file} has the date range menu and both date boxes`,
    /id="fin-preset"[^>]*\s+onchange="finSetPreset\(this\.value\)"/.test(src)
    && /onchange="finSetDate\('from', this\.value\)"/.test(src)
    && /onchange="finSetDate\('to', this\.value\)"/.test(src));
  assert(`  ${file} has Excel and Print buttons`,
    /onclick="exportFinancialsCSV\(\)"/.test(src) && /onclick="printFinancials\(\)"/.test(src));
  assert(`  ${file} has both checklists on one dropdown`,
    /data-fin-f="names"/.test(src) && /data-fin-f="statuses"/.test(src)
    && /id="fin-filter-dd"/.test(src)
    && /onclick="applyFinFilter\(\)"/.test(src) && /onclick="clearFinFilter\(\)"/.test(src));
  // A removed property still read from somewhere is a silent undefined, not an
  // error — finFilters.status survived a rename into the printout once.
  assert(`  ${file} reads no filter key that no longer exists`,
    !/finFilters\.status\b/.test(src) && !/openFinNameFilter|applyFinNameFilter|clearFinNameFilter/.test(src));
  assert(`  ${file} opens it on click and closes it on an outside click`,
    /e\.target\.closest\('\.finfb'\)/.test(src) && /!e\.target\.classList\.contains\('finfb'\)/.test(src));
}

// ── Home tab projects table ─────────────────────────────────────────────────
// Same figures, same names, and one more column than before. A header added
// without its matching cell (or vice versa) slides every column one to the
// left from that point on, which is silent and looks like wrong data.
console.log('\n══════════ home tab projects table ══════════');
for (const file of FILES) {
  const src   = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const thead = src.slice(src.indexOf('<table class="proj-table">'), src.indexOf('<tbody>${projectTableRows}'));
  const row   = src.slice(src.indexOf(`return \`<tr onclick="goToProject('\${p.id}')">`), src.indexOf('</tr>`;\n  }).join'));

  console.log(`\n[${file}]`);
  assert('the header uses the agreed vocabulary',
    ['Contract Value', 'Bid Budget', 'Projected Cost', 'Projected Profit', 'GP Earned to Date']
      .every(h => thead.includes(`>${h}</th>`)), thead);
  assert('  the old names are gone',
    !/>Contract<\/th>|>Bid<\/th>|>Projected<\/th>|>Profit<\/th>|>Actual Profit<\/th>|>Gross Profit<\/th>/.test(thead));
  assert('  GP Earned to Date sits after Projected Profit',
    thead.indexOf('Projected Profit') < thead.indexOf('GP Earned to Date'));
  const ths = (thead.match(/<th[ >]/g) || []).length;
  const tds = (row.match(/<td[ >]/g) || []).length;
  assert(`every header has a cell under it (${ths} headers, ${tds} cells)`, ths === tds);
  assert('the cell renders the GP Earned to Date figure',
    /\$\{gpEarnedTxt\}/.test(row) && /\$\{gpEarnedStyle\}/.test(row));
  // Every surface has to go through the one helper, or the Home column, the
  // Financials tab and the job summary drift apart on the same job.
  assert('the Home column computes it through gpEarnedToDate, on the column\'s own projection',
    /const gpE\s*=\s*gpEarnedToDate\(contractVal, actual, projCost\);/.test(src));
  assert('  so do the Financials tab and the job summary',
    /const gpE\s*=\s*gpEarnedToDate\(contract, actual, projected\);/.test(src)
    && /const gpE\s*=\s*gpEarnedToDate\(contractVal, grandActual, projectedCostForProject\(p\)\);/.test(src)
    && /<div class="sum-label">GP Earned to Date<\/div>/.test(src));
  assert('  and nothing still sets the whole contract against cost-to-date',
    !/contractVal - actual\b|contract - actual\b|contractVal - grandActual|projContract - projActual/.test(src));
  assert('  Projected Profit still subtracts projected, not actual',
    /const profit\s*=\s*contractVal \? contractVal - projCost : null;/.test(src));
}

// ── GP Earned to Date: the arithmetic ──────────────────────────────────────
// Cost-to-cost earned value, the way a WIP schedule states it: cost to date
// over projected cost is the share complete, that share of the contract is
// earned, and earned less cost to date is the gross profit so far.
console.log('\n══════════ gp earned to date ══════════');
for (const file of FILES) {
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const gp  = new Function(`${extractFunction(src, 'gpEarnedToDate')}; return gpEarnedToDate;`)();
  console.log(`\n[${file}]`);
  const q = gp(1000000, 100000, 400000);
  assert('a quarter complete earns a quarter of the contract',
    near(q.pct, 0.25) && near(q.earned, 250000) && near(q.gp, 150000), JSON.stringify(q));
  const done = gp(210000, 195000, 195000);
  assert('a finished job settles at contract minus final cost', near(done.gp, 15000) && near(done.earned, 210000));
  const loss = gp(100000, 60000, 120000);
  assert('a job heading for a loss shows its loss to date, not a profit',
    near(loss.gp, -10000) && near(loss.earned, 50000), JSON.stringify(loss));
  assert('no contract: nothing to earn', gp(0, 5000, 10000) === null);
  assert('no spend: nothing earned yet', gp(500000, 0, 400000) === null);
  const over = gp(100000, 50000, 40000);
  assert('earned revenue never passes the contract, even on a bad projection',
    near(over.earned, 100000) && near(over.gp, 50000), JSON.stringify(over));
  // Hempfield High School from the Financials screenshot: $5,231.50 into a
  // $3.4M projection. Contract minus spend showed $4,430,183.50 (99.9%).
  const hhs = gp(4435415, 5231.50, 3415415.02);
  assert('a job barely started earns a sliver, at the job\'s margin',
    Math.abs(hhs.gp - 1562.35) < 0.5 && Math.abs(hhs.gp / hhs.earned - (4435415 - 3415415.02) / 4435415) < 1e-9,
    JSON.stringify(hhs));
}

// ── Status colours, everywhere status is shown ──────────────────────────────
// Colouring status by a value the app never writes is silently wrong: the cell
// still renders, just grey. Both spellings — the badge class and the plain
// text colour — have to cover the real set and agree with each other.
console.log('\n══════════ status colours ══════════');
const REAL_STATUSES = ['Bidding', 'Awarded', 'In Progress', 'Substantially Complete', 'Complete', 'On Hold'];
for (const file of FILES) {
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  const mod = new Function(
    `${extractFunction(src, 'statusTextColor')}
     ${extractFunction(src, 'statusBadgeClass')}
     return { statusTextColor, statusBadgeClass };`)();

  console.log(`\n[${file}]`);
  assert('the status list the project form offers is the one we colour',
    REAL_STATUSES.every(s => src.includes(`'${s}'`)));
  for (const s of REAL_STATUSES) {
    assert(`${s} is coloured, not left grey`,
      mod.statusTextColor(s) !== 'var(--muted)' && mod.statusBadgeClass(s) !== 'badge-default');
  }
  assert('an unknown status still falls back safely',
    mod.statusTextColor('Wat') === 'var(--muted)' && mod.statusBadgeClass('Wat') === 'badge-default');
  assert('no colour lookup keys on a status this app never writes',
    !/=== 'Active'/.test(src), "'Active' is not in the project status list");

  // The Home cell shows At Risk / On Hold counts from the bid items ahead of
  // the project's own status — that ordering must survive the colour change.
  const homeCell = src.slice(src.indexOf('let statusCell;'), src.indexOf('let deadlineNote'));
  assert('the Home cell still puts At Risk and On Hold counts first',
    homeCell.indexOf('At Risk') < homeCell.indexOf('statusTextColor')
    && homeCell.indexOf('On Hold') < homeCell.indexOf('statusTextColor'));
  assert('  and colours the status through the shared helper',
    /statusCell = `<span style="color:\$\{statusTextColor\(status\)\}/.test(homeCell));
}

// The divisions that have no bid items or analytics tab are out of scope.
console.log('\n[divisions without jobs are untouched]');
for (const file of ['trucking.html', 'dust.html', 'quarry.html', 'intercompany.html']) {
  const src = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
  assert(`${file} has no bid items, so no Financials tab`,
    !/analytics-item-financials/.test(src) && !/bidItems/.test(src));
}

// ── The percentages, from the server, and editing them ──────────────────────
// Every computer in a division has to work the bonus out at the same
// percentages, so the server copy is read on every visit to the tab. A save
// sends all three figures, so nothing may be saved until a read has worked —
// otherwise this browser's cached copy, or the defaults, would be written over
// the division's real percentages.
const settle = () => new Promise(r => setImmediate(r));

async function settingsFromServer() {
  console.log('\n══════════ bonus percentages: reading, editing, saving ══════════');
  for (const file of FILES) {
    console.log(`\n[${file}]`);
    const key = DIVISION[file].key;
    const ALL = ['overhead', 'target', 'share'];

    console.log('  — reading —');
    const a = loadFinancials(file, BILLED, { server: { ok: true, value: { overhead: 8, target: 15, share: 50 } } });
    a.renderFinancials();
    const barBefore = a.bar();
    await settle();
    assert('the saved percentages replace the defaults', a.bonus().overhead === 8, JSON.stringify(a.bonus()));
    assert('  read from this division\'s key', a.captured.gets[0] === key, a.captured.gets.join(','));
    // 50% × (1,689.32 − 23% × 5,620.86) = 198.26
    assert('  the table is redrawn at them', a.html().includes('$198.26'));
    assert('  the boxes are filled in and unlocked where they stand',
      a.boxes.overhead.value === 8 && ALL.every(k => a.boxes[k].disabled === false)
      && !/loading|couldn/.test(a.boxes.note.textContent), JSON.stringify(a.boxes));
    // Rebuilding the bar would throw the cursor out of the search or date box
    // the user may be typing in when the read lands.
    assert('  without rebuilding the filter bar', a.bar() === barBefore);
    assert('  and this browser keeps a copy for next time', JSON.parse(a.store.get(key)).overhead === 8);
    a.renderFinancials();
    await settle();
    assert('a redraw from a filter change does not read again', a.captured.gets.length === 1);
    a.renderFinancials({ fresh: true });
    await settle();
    assert('  opening the tab again does, so a page left open sees another computer\'s change',
      a.captured.gets.length === 2);

    const b = loadFinancials(file, BILLED, { cache: { overhead: 9, target: 20, share: 40 }, server: { ok: true, value: null } });
    assert('the browser copy is shown until the server answers', b.bonus().overhead === 9);
    b.renderFinancials();
    await settle();
    assert('  but nothing saved on the server means the defaults, not that copy — it may be another company\'s',
      JSON.stringify(b.bonus()) === JSON.stringify({ overhead: 6, target: 15, share: 50 }), JSON.stringify(b.bonus()));

    const junk = loadFinancials(file, BILLED, { server: { ok: true, value: { overhead: 'abc', target: 250, share: null } } });
    junk.renderFinancials();
    await settle();
    assert('a malformed saved value falls back field by field, held to 0–100',
      JSON.stringify(junk.bonus()) === JSON.stringify({ overhead: 6, target: 100, share: 50 }), JSON.stringify(junk.bonus()));

    console.log('  — a failed read —');
    const c = loadFinancials(file, BILLED, { cache: { overhead: 6, target: 15, share: 50 }, server: { ok: false, value: null } });
    c.renderFinancials();
    await settle();
    assert('the first read failing leaves the boxes locked',
      ALL.every(k => c.boxes[k].disabled === true) && /couldn’t load the saved figures/.test(c.boxes.note.textContent),
      JSON.stringify(c.boxes));
    c.setBonus('share', '40', { value: '40' });
    c.flushTimers();
    assert('  so nothing guessed is ever saved over the server copy',
      c.captured.puts.length === 0 && c.bonus().share === 50, JSON.stringify(c.captured.puts));
    c.renderFinancials();
    await settle();
    assert('  and the next redraw tries again', c.captured.gets.length === 2);

    let failNext = false;
    const c2 = loadFinancials(file, BILLED, { server: () => failNext ? { ok: false, value: null } : { ok: true, value: { overhead: 7, target: 15, share: 50 } } });
    c2.renderFinancials();
    await settle();
    failNext = true;
    c2.renderFinancials({ fresh: true });
    await settle();
    assert('a later read failing keeps the figures already read, and the boxes usable',
      c2.bonus().overhead === 7 && ALL.every(k => c2.boxes[k].disabled === false) && !/couldn/.test(c2.boxes.note.textContent));

    console.log('  — editing —');
    const e = loadFinancials(file, BILLED);
    e.renderFinancials();
    await settle();
    e.setBonus('overhead', '7');
    // 50% × (1,689.32 − 22% × 5,620.86) = 226.37
    assert('changing the overhead recomputes the bonus at once', e.html().includes('$226.37'));
    assert('  and the header follows it', e.html().includes('after 7% overhead'));
    assert('  it is remembered in this browser straight away', JSON.parse(e.store.get(key)).overhead === 7);
    assert('  but not sent while the box is still being typed in', e.captured.puts.length === 0 && e.pendingTimers() === 1);
    e.setBonus('target', '1');
    e.setBonus('target', '16');
    assert('  further keystrokes wait on the same save', e.pendingTimers() === 1);
    e.flushTimers();
    assert('  then one save carries all of them, under the division\'s key',
      e.captured.puts.length === 1 && e.captured.puts[0].key === key
      && JSON.stringify(e.captured.puts[0].value) === JSON.stringify({ overhead: 7, target: 16, share: 50 }),
      JSON.stringify(e.captured.puts));
    if (/\/\* ══ JOB SAVES: begin/.test(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'))) {
      assert('  on the version of the figures it read (baseVersion)', e.captured.puts[0].baseVersion === 'v-read1', JSON.stringify(e.captured.puts[0]));
    }
    // Its answer back (on Turf the next save goes on the version it hands back).
    await settle();
    e.setBonus('target', '20');
    e.setBonus('target', '20', { value: '20' });
    assert('leaving the box saves at once rather than after the pause',
      e.captured.puts.length === 2 && e.captured.puts[1].value.target === 20 && e.pendingTimers() === 0);
    if (/\/\* ══ JOB SAVES: begin/.test(fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8'))) {
      assert('  on the version the first save handed back', e.captured.puts[1].baseVersion === 'v-saved1', JSON.stringify(e.captured.puts[1]));
    }

    const box = { value: '' };
    e.setBonus('share', '', box);
    assert('a box left blank changes nothing and is put back', e.bonus().share === 50 && box.value === 50);
    const big = { value: '150' };
    e.setBonus('share', '150', big);
    assert('a share over 100% is held at 100%', e.bonus().share === 100 && big.value === 100);
    e.setBonus('overhead', '-4');
    assert('  and a negative overhead at zero', e.bonus().overhead === 0);

    const ro = loadFinancials(file, BILLED, { canEdit: false });
    ro.renderFinancials();
    await settle();
    assert('someone who cannot edit projects sees the figures but cannot change them',
      ALL.every(k => ro.boxes[k].disabled === true) && /set by a project editor/.test(ro.boxes.note.textContent));

    console.log('  — closing the page —');
    for (const [label, fireIt] of [['closed', u => u.fire('beforeunload')], ['hidden', u => u.fire('visibilitychange', 'hidden')]]) {
      const u = loadFinancials(file, BILLED);
      u.renderFinancials();
      await settle();
      u.setBonus('target', '20');
      fireIt(u);
      assert(`an edit still waiting goes out when the page is ${label}, as a request that outlives it`,
        u.captured.puts.length === 1 && u.captured.puts[0].value.target === 20 && u.captured.puts[0].keepalive
        && u.pendingTimers() === 0, JSON.stringify(u.captured.puts));
    }
    const idle = loadFinancials(file, BILLED);
    idle.renderFinancials();
    await settle();
    idle.fire('beforeunload');
    assert('  and nothing is sent when nothing is waiting', idle.captured.puts.length === 0);

    console.log('  — a read and a save at the same time —');
    // The first read answers at once; the second is held open until letGo.
    let letGo;
    const held = new Promise(r => { letGo = r; });
    let reads = 0;
    const d = loadFinancials(file, BILLED, { server: () => (++reads === 1 ? { ok: true, value: null } : held) });
    d.renderFinancials();
    await settle();
    d.renderFinancials({ fresh: true });
    d.setBonus('overhead', '7');
    letGo({ ok: true, value: { overhead: 9, target: 15, share: 50 } });
    await settle();
    assert('an edit typed while a re-read was out is not overwritten by it', d.bonus().overhead === 7, JSON.stringify(d.bonus()));

    const g = loadFinancials(file, BILLED);
    g.renderFinancials();
    await settle();
    g.setBonus('overhead', '7');
    g.renderFinancials({ fresh: true });
    await settle();
    assert('a re-read is skipped while a save is still waiting', g.captured.gets.length === 1 && g.bonus().overhead === 7);

    let landed;
    const h = loadFinancials(file, BILLED, { put: () => new Promise(r => { landed = r; }) });
    h.renderFinancials();
    await settle();
    h.setBonus('overhead', '7', { value: '7' });
    h.renderFinancials({ fresh: true });
    await settle();
    assert('a re-read waits for a save still on its way', h.captured.gets.length === 1);
    landed();
    await settle();
    assert('  and goes ahead once it has landed', h.captured.gets.length === 2);
  }
}

// ── OT Hours, from payroll ──────────────────────────────────────────────────
// The column reads /api/job-overtime (scripts/test-job-overtime.js pins the
// arithmetic). Here: it shows "…" until the figures are in rather than a
// zero nobody measured, says so when the read fails, reads again each time
// the tab is opened — so it grows week over week — and the export and the
// printout carry the same figures.
async function overtimeColumn() {
  console.log('\n══════════ OT hours ══════════');
  for (const file of FILES) {
    console.log(`\n[${file}]`);
    const div = DIVISION[file].division;
    const rowIn = (html, name) => { const i = html.indexOf(name); return html.slice(html.lastIndexOf('<tr', i), html.indexOf('</tr>', i)); };
    const footOf = html => html.slice(html.indexOf('<tfoot>'), html.indexOf('</tfoot>'));
    let answer = { jobs: {
      r3: { otHours: 12.5, weeks: 3, lastWeek: '2026-09-28', lastWeekOt: 4 },
      rl: { otHours: 420, weeks: 30, lastWeek: '2025-08-04', lastWeekOt: 18.5 },
    } };
    const o = loadFinancials(file, BILLED, { ot: () => answer });
    o.renderFinancials();
    assert('the column is there, between Man Hours and Bonus Amount',
      o.html().indexOf('>Man Hours</th>') < o.html().indexOf('>OT Hours</th>')
      && o.html().indexOf('>OT Hours</th>') < o.html().indexOf('>Bonus Amount</th>'));
    assert('  it shows … until payroll\'s figures are in, not a zero',
      /<td class="pt-num"><span style="color:var\(--muted\)">…<\/span><\/td>/.test(rowIn(o.html(), 'Sheet Row Three')));
    await settle();
    assert('it reads this division\'s overtime, signed in',
      o.captured.fetches.length === 1 && o.captured.fetches[0].url === `/api/job-overtime?division=${div}`
      && o.captured.fetches[0].auth === 'Bearer tok.en.x', JSON.stringify(o.captured.fetches));
    const r3 = rowIn(o.html(), 'Sheet Row Three');
    assert('a job shows its running total of overtime', />12\.5<\/td>/.test(r3), r3);
    assert('  with the weeks behind it on hover',
      r3.includes('title="3 weeks with overtime · latest the week of Sep 28, 2026 (4 h)"'), r3);
    assert('a job payroll has no overtime for shows a dash', /<td class="pt-num"><span style="color:var\(--muted\)">—<\/span><\/td>\s*<td class="pt-num" style="color:var\(--muted\)">—<\/td>/.test(rowIn(o.html(), 'Not Invoiced')),
      rowIn(o.html(), 'Not Invoiced'));
    assert('the total adds the jobs up', footOf(o.html()).includes('>432.5<'), footOf(o.html()));
    assert('the note says where the figures come from', /OT Hours come from payroll/.test(o.html()));

    o.exportFinancialsCSV();
    const xl = o.captured.csv.replace(/^﻿/, '').split('\r\n');
    const col = xl[0].split(',').indexOf('OT Hours');
    const cellOf = name => xl.find(l => l.startsWith(name)).split(',')[col];
    assert('Excel carries it, blank where there is none',
      col === xl[0].split(',').indexOf('Man Hours') + 1 && cellOf('Sheet Row Three') === '12.5' && cellOf('Sheet Row Loss') === '420'
      && cellOf('Not Invoiced') === '' && cellOf('Totals') === '432.5', xl.join(' | '));
    o.printFinancials();
    const pd = o.captured.print;
    assert('the printout carries it', pd.includes('<th class="n">OT Hours</th>') && pd.includes('>12.5</td>') && pd.includes('>432.5</td>'));

    console.log('  — week over week —');
    o.renderFinancials();
    await settle();
    assert('a redraw from a filter change does not read again', o.captured.fetches.length === 1);
    answer = { jobs: { ...answer.jobs, r3: { otHours: 16.5, weeks: 4, lastWeek: '2026-10-05', lastWeekOt: 4 } } };
    o.renderFinancials({ fresh: true });
    await settle();
    assert('opening the tab again reads it again, so the week just approved is added',
      o.captured.fetches.length === 2 && />16\.5<\/td>/.test(rowIn(o.html(), 'Sheet Row Three')));

    console.log('  — Excel and Print wait for it —');
    const w = loadFinancials(file, BILLED, { ot: () => answer });
    w.renderFinancials();
    assert('while the first read is out, Excel and Print are held',
      /id="fin-excel"[^>]*disabled/.test(w.bar()) && /id="fin-print"[^>]*disabled/.test(w.bar()));
    await settle();
    assert('  and released where they stand once it lands', w.boxes.excel.disabled === false && w.boxes.print.disabled === false);
    w.renderFinancials({ fresh: true });
    assert('  a re-read does not hold them again — the figures already read go out',
      !/id="fin-excel"[^>]*disabled/.test(w.bar()));
    await settle();

    const hang = loadFinancials(file, BILLED, { ot: () => new Promise(() => {}) });
    hang.renderFinancials();
    await settle();
    assert('a read that hangs keeps them held for now', hang.boxes.excel.disabled === true && hang.pendingTimers() === 1);
    hang.flushTimers();                 // the 20-second give-up
    await settle();
    assert('  but gives up, says so, and lets them go',
      hang.boxes.excel.disabled === false && /They could not be loaded just now/.test(hang.html()));

    console.log('  — refused —');
    const no = loadFinancials(file, BILLED, { ot: { status: 403 } });
    no.renderFinancials();
    await settle();
    assert('a role payroll\'s figures are refused to is told so, not to try again',
      /does not include payroll’s overtime figures/.test(no.html()) && !/try again/.test(no.html())
      && /<td class="pt-num"><span style="color:var\(--muted\)">—<\/span><\/td>/.test(rowIn(no.html(), 'Sheet Row Three')));
    no.renderFinancials();
    no.renderFinancials({ fresh: true });
    await settle();
    assert('  and is not asked again on every redraw', no.captured.fetches.length === 1);
    assert('  while Excel and Print still work', no.boxes.excel.disabled === false);

    console.log('  — when payroll cannot be read —');
    let fail = true;
    const f = loadFinancials(file, BILLED, { ot: () => (fail ? { status: 500 } : answer) });
    f.renderFinancials();
    await settle();
    assert('a failed read shows a dash, not a zero, and says so',
      /<td class="pt-num"><span style="color:var\(--muted\)">—<\/span><\/td>/.test(rowIn(f.html(), 'Sheet Row Three'))
      && /They could not be loaded just now/.test(f.html()));
    f.exportFinancialsCSV();
    const fx = f.captured.csv.replace(/^﻿/, '').split('\r\n');
    assert('  and exports blank', fx.slice(1).every(l => l.split(',')[fx[0].split(',').indexOf('OT Hours')] === ''));
    fail = false;
    f.renderFinancials();
    await settle();
    assert('  the next redraw tries again', f.captured.fetches.length === 2 && />16\.5<\/td>/.test(rowIn(f.html(), 'Sheet Row Three')));
    fail = true;
    f.renderFinancials({ fresh: true });
    await settle();
    assert('a later failure keeps the figures already read',
      />16\.5<\/td>/.test(rowIn(f.html(), 'Sheet Row Three')) && !/could not be loaded/.test(f.html()));
  }
}

// The data API only stores keys it knows. Turf's key had to be added to its
// list; paving's and kiewit's ride the division prefixes, which also decide
// who may read them. Exercised through the real handler and the real division
// rules — only the database and the token check are stood in for.
async function settingsKeyOnServer() {
  console.log('\n══════════ the data API takes each division\'s key ══════════');
  const Module = require('module');
  const authLib = require(path.resolve(__dirname, '../api/lib/auth.js'));
  const writes = [];
  let payload = null;
  const origLoad = Module._load;
  Module._load = function (req, parent) {
    if (req === '@neondatabase/serverless') {
      return { neon: () => (strings, ...vals) => {
        const q = strings.join('?');
        if (/^\s*INSERT INTO app_data/.test(q)) {
          writes.push({ key: vals[0], value: JSON.parse(vals[1]) });
          // A bonus key is made on a version (G1b): the store hands it out.
          if (/RETURNING/.test(q)) return Promise.resolve([{ version: '2026-12-20T12:00:00.000000Z' }]);
        }
        return Promise.resolve([]);
      } };
    }
    if (req === '../lib/auth' && parent && /[\\/]data[\\/]/.test(parent.filename)) {
      return { ...authLib, requireAuth: async () => payload };
    }
    return origLoad.apply(this, arguments);
  };
  const handlerPath = path.resolve(__dirname, '../api/data/[key].js');
  delete require.cache[handlerPath];
  const handler = require(handlerPath);
  Module._load = origLoad;

  const call = (method, key, body) => new Promise(resolve => {
    const res = {
      setHeader() {}, status(c) { this._c = c; return this; },
      json(o) { resolve({ code: this._c || 200, body: o }); }, end() { resolve({ code: this._c || 200 }); },
    };
    // The pages send their build: a bonus key's save from no build is an old
    // page's, refused before it is weighed (api/lib/page-rev.js).
    handler({ method, query: { key }, headers: { 'x-fct-page-rev': String(require(path.resolve(__dirname, '../api/lib/page-rev.js')).MIN_PAGE_REV) }, body }, res);
  });

  for (const file of FILES) {
    const { key, division } = DIVISION[file];
    console.log(`\n[${file} → ${key}]`);
    payload = { companyCode: 'ACME', divisionRoles: { [division]: 'level3' } };
    const got = await call('GET', key);
    assert('a user of the division can read it', got.code === 200, JSON.stringify(got));
    const put = await call('PUT', key, { value: { overhead: 7, target: 15, share: 50 } });
    assert('  and save it', put.code === 200 && writes.some(w => w.key === `ACME:${key}` && w.value.overhead === 7),
      JSON.stringify(put));
    assert('  the division the key belongs to is this one', (authLib.divisionForKey(key) || 'turf') === division);
    const other = ['turf', 'paving', 'kiewit'].find(d => d !== division);
    payload = { companyCode: 'ACME', divisionRoles: { [division]: 'no_access', [other]: 'admin' } };
    const denied = await call('GET', key);
    assert(`  someone with only ${other} access cannot`, denied.code === 403, JSON.stringify(denied));
  }
}

(async () => {
  await settingsFromServer();
  await overtimeColumn();
  await settingsKeyOnServer();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
