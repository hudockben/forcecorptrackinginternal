#!/usr/bin/env node
'use strict';
/**
 * Tests for the bid line sub code picker in tracker.html.
 *
 * Run: node scripts/test-bid-subcode-picker.js
 *
 * Why this field needs a picker at all: computeSizeAwarePastAvg pools
 * production history on the sub code NAME ALONE — every job carrying that
 * name, regardless of the cost code it was filed under — and it matches the
 * name exactly. So "Turf Installation" and "turf installation" are two
 * separate pots, and a bid line typed with a fresh variant quietly stops
 * sharing history with the work it is actually the same as.
 *
 * Two layers, same shape as the other frontend tests:
 *   1. Structural — the field renders as a combobox wired to the catalog,
 *      the cache is invalidated everywhere a sub code can change, and the
 *      shared combobox changes stayed backwards-compatible.
 *   2. Behavioural — the catalog, ranking and canonicalisation run inside a
 *      sandboxed vm against a synthetic book of past jobs.
 */

const fs   = require('fs');
const path = require('path');
const vm   = require('vm');

// The picker ships in all three division pages. With no argument this
// re-runs itself once per file so each one is checked independently.
const FILES = ['tracker.html', 'paving.html', 'kiewit-pinetree.html'];
const TARGET = process.argv[2];
if (!TARGET) {
  const { spawnSync } = require('child_process');
  let bad = 0;
  for (const f of FILES) {
    console.log(`\n══════════ ${f} ══════════`);
    if (spawnSync(process.execPath, [__filename, f], { stdio: 'inherit' }).status !== 0) bad++;
  }
  console.log(bad ? `\n${bad} file(s) FAILED` : `\nall ${FILES.length} division pages pass`);
  process.exit(bad ? 1 : 0);
}

let passed = 0;
let failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const src = fs.readFileSync(path.resolve(__dirname, '..', TARGET), 'utf8');

// ─────────────────────────────────────────────────────────────────────
// 1) STRUCTURAL
// ─────────────────────────────────────────────────────────────────────
console.log(`\n[structural — wiring (${TARGET})]`);

assert('sub code cell renders a combobox',
  /cbHtml\(`bid_subcodes:\$\{projId\}:\$\{b\.id\}`, b\.sub_code, 'Sub code'/.test(src));
assert('  commits through _bidSubCodeCommit',
  /onchange="_bidSubCodeCommit\(this,'\$\{projId\}','\$\{b\.id\}'\)"/.test(src));
assert('  seeds data-cb-value so an untouched focus/blur is not an edit',
  /\$\{b\.sub_code \? ` data-cb-value="\$\{_cbEsc\(b\.sub_code\)\}"` : ''\}/.test(src));
// data-cb-value has to decode back to exactly what the input's value decodes
// to, so it is escaped as cbHtml escapes that value (_cbEsc). Mixed escapes
// once brought a name like "Erosion &amp; Sediment" back different, and a bare
// focus/blur silently saved the altered version over the real one.
assert('  and escapes it the same way as the input value (not esc)',
  !/data-cb-value="\$\{esc\(b\.sub_code\)\}"/.test(src));
assert('  uses a fixed-position menu (the bid table is a scroll pane)',
  /cbHtml\(`bid_subcodes:[\s\S]{0,900}data-cb-fixed="1"/.test(src));
// data-cb-fixed is inert without the machinery behind it, and then the menu
// gets clipped by the bid view's overflow:auto pane instead of overlaying it.
assert('  and the page actually implements fixed positioning',
  /function _cbPositionFixed\(input, menu\)/.test(src)
  && /if \(cb && cb\.dataset\.cbFixed === '1'\) _cbPositionFixed\(input, menu\)/.test(src));
// cbHtml has to accept and emit wrapper attributes, or data-cb-fixed never
// reaches the .cb element and the flag above is silently dropped.
assert('  and cbHtml forwards wrapper attributes to the .cb element',
  /function cbHtml\(listKey, currentValue, placeholder, passthroughAttrs, wrapperAttrs\)/.test(src)
  && /const wrapAttrs = wrapperAttrs \? ' ' \+ wrapperAttrs : '';/.test(src)
  && /<div class="cb" data-list="\$\{_cbEsc\(listKey\)\}"\$\{passFlag\}\$\{wrapAttrs\}>/.test(src));
assert('  fixed menus follow scroll and resize',
  /addEventListener\('scroll', _cbRepositionFixedMenus, true\)/.test(src)
  && /addEventListener\('resize', _cbRepositionFixedMenus\)/.test(src));
assert('cbOptionsFor serves the bid_subcodes list',
  /listKey\.startsWith\('bid_subcodes:'\)\) return _bidSubCodeOptions\(listKey\)/.test(src));
assert('the readonly bid table stays plain text',
  /childTr\.innerHTML = readonly\s*\n\s*\? `<td[^`]*\$\{esc\(b\.sub_code\)/.test(src));

for (const fn of ['_bidScNorm', '_bidSubCodeStats', '_bidSubCodeCanonical', '_bidScStatsFor',
                  '_bidScMeta', '_bidSubCodeOptions', '_bidSubCodeFilter', '_bidSubCodeCommit',
                  '_bidScInvalidate', 'cbFilterFor']) {
  assert(`defines ${fn}`, new RegExp(`function ${fn}\\s*\\(`).test(src));
}

console.log('\n[structural — shared combobox stayed compatible]');
// Other lists (suppliers, employees, PO sub codes…) must keep the plain
// substring filter and the plain-text option rows they have always had.
const filterFn = src.match(/function cbFilterFor\([\s\S]+?\n\}\n/);
assert('cbFilterFor falls back to the original substring match',
  !!filterFn && /return q \? options\.filter\(o => _cbLabel\(o\)\.toLowerCase\(\)\.includes\(q\)\) : options/.test(filterFn[0]));
assert('  and only diverts the bid_subcodes list',
  !!filterFn && /startsWith\('bid_subcodes'\)/.test(filterFn[0]));
const renderFn = src.match(/function cbRenderMenu\([\s\S]+?\n\}\n/);
assert('option rows stay plain text when no note is present',
  !!renderFn && /: _cbEsc\(_cbLabel\(opt\)\)\)/.test(renderFn[0]));
assert('data-val never carries the note (it becomes the input value)',
  !!renderFn && /data-val="\$\{_cbEsc\(_cbLabel\(opt\)\)\}"/.test(renderFn[0]));

console.log('\n[structural — a re-render keeps the reader in place]');
// Committing a sub code rebuilds the whole table. On a 200-line estimate,
// losing the scroll position or the collapsed groups means hunting for your
// place again after every single edit.
assert('renderBidTable finds its scroll container', /function _bidScrollParent\(el\)/.test(src));
const renderFn2 = src.match(/function renderBidTable\(projId, opts = \{\}\)[\s\S]+?\n\}\n/);
assert('  captures collapsed groups before wiping the body',
  !!renderFn2 && /const collapsedGroups = new Set\(\);[\s\S]{0,200}data-collapsed="1"/.test(renderFn2[0])
  && renderFn2[0].indexOf('collapsedGroups') < renderFn2[0].indexOf("tbody.innerHTML = ''"));
assert('  captures the scroll position before wiping the body',
  !!renderFn2 && /const savedScroll = scroller \? scroller\.scrollTop : 0;/.test(renderFn2[0])
  && renderFn2[0].indexOf('savedScroll') < renderFn2[0].indexOf("tbody.innerHTML = ''"));
assert('  re-collapses those groups afterwards',
  !!renderFn2 && /collapsedGroups\.forEach\(gid =>[\s\S]{0,400}classList\.add\('bg-hidden'\)/.test(renderFn2[0]));
assert('  and restores the scroll position',
  !!renderFn2 && /if \(scroller && savedScroll\) scroller\.scrollTop = savedScroll;/.test(renderFn2[0]));

console.log('\n[structural — catalog cache invalidation]');
// The cache key is built from row counts, which do not change when a sub code
// is merely renamed — so every rename path has to bump the epoch.
assert('cache key includes the epoch', /\+ '\|' \+ projectsList\.length \+ '\|' \+ _bidScEpoch/.test(src));
const commitFn = src.match(/function _bidSubCodeCommit\([\s\S]+?\n\}\n/);
assert('renaming a bid sub code invalidates', !!commitFn && /_bidScInvalidate\(\)/.test(commitFn[0]));
assert('editing a daily row sub code invalidates',
  /p\.dailyRows\[i\]\[f\] = el\.value;\s*\n\s*if \(f === 'sub_code'\) _bidScInvalidate\(\)/.test(src));
assert('a Procore import invalidates',
  /function commitProcoreImport\([\s\S]+?_bidScInvalidate\(\)/.test(src));

// ─────────────────────────────────────────────────────────────────────
// 2) BEHAVIOURAL
// ─────────────────────────────────────────────────────────────────────
// The picker block is followed by different code in each page, so the end is
// whichever candidate marker turns up first.
function block(startLabel, endLabels) {
  const a = src.indexOf(startLabel);
  if (a < 0) throw new Error(`block: missing start ${startLabel}`);
  const ends = [].concat(endLabels).map(e => src.indexOf(e, a)).filter(i => i > 0);
  if (!ends.length) throw new Error(`block: missing end for ${startLabel}`);
  return src.slice(a, Math.min(...ends));
}

const sandbox = {
  projectsList: [],
  getProj(id) { return sandbox.projectsList.find(p => p.id === id); },
  fmt(n, d = 2) { return Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }); },
  _cbLabel: o => (typeof o === 'string' ? o : o.label),
};
vm.createContext(sandbox);
// Starts at the shared UNIT_OPTS constant, which the unit lookup needs.
vm.runInContext(block('// The Unit dropdown',
  ['// Off-bid daily costs for a project', 'function removeBidGroup(', 'function renderBidTable(']), sandbox);
vm.runInContext(block('function cbFilterFor(', ['function cbOnFocus(']), sandbox);
const { _bidScNorm, _bidSubCodeStats, _bidSubCodeCanonical, _bidSubCodeOptions, _bidSubCodeFilter, cbFilterFor } = sandbox;

// Two past jobs that ran the same work under different cost codes, one
// bid-only job, and the job being estimated now.
sandbox.projectsList.push(
  { id: 'old1', bidItems: [{ id: 'a', cost_code: 'Playing Field', sub_code: 'Turf Installation' }],
    dailyRows: [{ sub_code: 'Turf Installation', labor_hours: 40 }, { sub_code: 'Turf Installation', labor_hours: 40 }] },
  { id: 'old2', bidItems: [{ id: 'b', cost_code: 'Field Construction', sub_code: 'Turf Installation' }],
    dailyRows: [{ sub_code: 'Turf Installation', labor_hours: 30 }] },
  { id: 'old3', bidItems: [{ id: 'c', cost_code: 'Base', sub_code: 'Fine Grading' }], dailyRows: [] },
  { id: 'cur',  bidItems: [{ id: 'x', cost_code: 'Playing Field', sub_code: '' },
                           { id: 'y', cost_code: 'Playing Field', sub_code: 'Turf Logo' }], dailyRows: [] },
);

console.log('\n[behavioural — the catalog]');
const cat = _bidSubCodeStats();
assert('collects every name in use', cat.byNorm.size === 3, [...cat.byNorm.keys()].join(' | '));
assert('pools one name across different cost codes',
  cat.byNorm.get('turf installation').jobs.size === 2);
assert('sums logged hours across jobs',
  cat.byNorm.get('turf installation').hours === 110, String(cat.byNorm.get('turf installation').hours));
assert('blank sub codes are not catalogued', !cat.byNorm.has(''));

console.log('\n[behavioural — history counts exclude the job being bid]');
// computeSizeAwarePastAvg excludes the current project from its benchmark, so
// the note has to as well — otherwise a name that exists only on this job
// reads as though it had precedent.
const opts = _bidSubCodeOptions('bid_subcodes:cur:x');
const byName = Object.fromEntries(opts.map(o => [o.label, o.meta]));
console.log('    ' + opts.map(o => `${o.label} → ${o.meta}`).join('\n    '));
assert('established name shows its past jobs and hours',
  /2 past jobs/.test(byName['Turf Installation']) && /110 hrs logged/.test(byName['Turf Installation']),
  byName['Turf Installation']);
assert('bid-only name says so', /1 past job · bid only/.test(byName['Fine Grading']), byName['Fine Grading']);
assert('name only on this job claims no history',
  /already on this job/.test(byName['Turf Logo']) && /no history yet/.test(byName['Turf Logo']),
  byName['Turf Logo']);
assert('best-established name ranks first', opts[0].label === 'Turf Installation', opts[0].label);
assert('a name already on this job sinks below the ones with history',
  opts.findIndex(o => o.label === 'Turf Logo') === opts.length - 1);
// Editing the line that already holds the name must not accuse it of itself.
assert('editing a line does not flag its own name as a duplicate',
  !/already on this job/.test(Object.fromEntries(
    _bidSubCodeOptions('bid_subcodes:cur:y').map(o => [o.label, o.meta]))['Turf Logo']));

console.log('\n[behavioural — ranking and the create-new row]');
const q1 = _bidSubCodeFilter('bid_subcodes:cur:x', 'turf', opts);
assert('offers the typed text as a new sub code',
  q1[0].label === 'turf' && /new sub code/.test(q1[0].meta), JSON.stringify(q1[0]));
assert('  marked as a create, not a match', q1[0].metaCls === 'new');
assert('existing matches follow', q1.some(o => o.label === 'Turf Installation'));
assert('non-matches are filtered out', !q1.some(o => o.label === 'Fine Grading'));
assert('prefix matches outrank mid-string ones', (() => {
  const r = _bidSubCodeFilter('bid_subcodes:cur:x', 'grading', opts);
  return r.filter(o => !/new sub code/.test(o.meta || ''))[0].label === 'Fine Grading';
})());
assert('empty query lists everything', _bidSubCodeFilter('bid_subcodes:cur:x', '  ', opts).length === opts.length);

console.log('\n[behavioural — near misses]');
// A spelling that differs in case or internal spacing would start its own pot,
// so it gets the existing name offered first, flagged.
for (const variant of ['turf installation', 'TURF INSTALLATION', 'Turf  Installation']) {
  const r = _bidSubCodeFilter('bid_subcodes:cur:x', variant, opts);
  assert(`${JSON.stringify(variant)} offers the existing spelling first, flagged`,
    r[0].label === 'Turf Installation' && /existing spelling/.test(r[0].meta), JSON.stringify(r[0] && r[0].meta));
  assert('  and does not offer to create it fresh', !r.some(o => /new sub code/.test(o.meta || '')));
}
// Surrounding whitespace is trimmed on the way in, so it resolves to the same
// string with nothing to warn about — it must not nag.
for (const same of ['Turf Installation', '  Turf Installation  ']) {
  const r = _bidSubCodeFilter('bid_subcodes:cur:x', same, opts);
  assert(`${JSON.stringify(same)} matches cleanly, no warning`,
    r[0].label === 'Turf Installation' && !/existing spelling/.test(r[0].meta), JSON.stringify(r[0] && r[0].meta));
  assert('  and is not offered as a new sub code', !r.some(o => /new sub code/.test(o.meta || '')));
}

console.log('\n[behavioural — unit inherited from how the work is measured elsewhere]');
sandbox.soeUnitOverrides = {};
sandbox.projectsList.push(
  { id: 'u1', bidItems: [{ id: 'x1', cost_code: 'A', sub_code: 'Placement of #57s', unit: 'SF' },
                         { id: 'x2', cost_code: 'A', sub_code: 'Export Spoil',      unit: 'TON' },
                         { id: 'x3', cost_code: 'A', sub_code: 'Unmeasured Work',   unit: '' }], dailyRows: [] },
  { id: 'u2', bidItems: [{ id: 'y1', cost_code: 'B', sub_code: 'Placement of #57s', unit: 'SF' },
                         { id: 'y2', cost_code: 'C', sub_code: 'Placement of #57s', unit: 'TON' }], dailyRows: [] },
);
sandbox._bidScInvalidate();
const { _bidSubCodeUnit } = sandbox;
assert('picks the unit most bid lines use', _bidSubCodeUnit('Placement of #57s', 'A') === 'SF',
  _bidSubCodeUnit('Placement of #57s', 'A'));
assert('carries across cost codes, like the history does',
  _bidSubCodeUnit('Export Spoil', 'ZZZ') === 'TON', _bidSubCodeUnit('Export Spoil', 'ZZZ'));
assert('matches the name case-insensitively', _bidSubCodeUnit('export spoil', 'A') === 'TON');
assert('a sub code never measured stays blank', _bidSubCodeUnit('Unmeasured Work', 'A') === '');
assert('an unknown sub code stays blank', _bidSubCodeUnit('Never Seen', 'A') === '');
// An explicit Scale-of-Economy unit is a decision; it outranks the tally.
sandbox.soeUnitOverrides['A||Export Spoil'] = 'CY';
assert('an explicit SoE override wins for that exact code + sub code',
  _bidSubCodeUnit('Export Spoil', 'A') === 'CY');
assert('  but not for a different cost code', _bidSubCodeUnit('Export Spoil', 'B') === 'TON');
// Whatever comes back has to be selectable in the dropdown.
sandbox.soeUnitOverrides['A||Export Spoil'] = 'furlongs';
assert('a unit the dropdown would not show is discarded', _bidSubCodeUnit('Export Spoil', 'A') === '');
delete sandbox.soeUnitOverrides['A||Export Spoil'];
assert('the option note advertises the unit before you pick',
  /(^|· )TON( ·|$)/.test(Object.fromEntries(
    _bidSubCodeOptions('bid_subcodes:cur:x').map(o => [o.label, o.meta]))['Export Spoil'] || ''),
  Object.fromEntries(_bidSubCodeOptions('bid_subcodes:cur:x').map(o => [o.label, o.meta]))['Export Spoil']);

console.log('\n[structural — the unit is filled, never overwritten]');
const commitFn2 = src.match(/function _bidSubCodeCommit\([\s\S]+?\n\}\n/);
assert('commit fills the unit only when the line has none',
  !!commitFn2 && /if \(next && !bi\.unit && \(renamed \|\| chosen\)\) \{[\s\S]{0,200}_bidSubCodeUnit\(next, bi\.cost_code\)/.test(commitFn2[0]));
assert('  and routes it through updateBidItem so it persists',
  !!commitFn2 && /updateBidItem\(projId, biId, 'unit', u\)/.test(commitFn2[0]));
assert('  after the catalog is invalidated, so the new name counts',
  !!commitFn2 && commitFn2[0].indexOf('_bidScInvalidate()') < commitFn2[0].indexOf('!bi.unit'));
// A line whose sub code was just cleared must not pick up a unit — an SoE
// override can be keyed to a blank sub code ("CostCode||"), which would
// otherwise put a unit on a line that has no work on it.
assert('  never onto a line with no sub code', !!commitFn2 && /if \(next && !bi\.unit/.test(commitFn2[0]));
// Re-choosing the same name is how a line that arrived without a unit — an
// import where Procore's U/M didn't map — gets fixed without renaming it.
// Tabbing through the field and back out is not a choice and must stay inert.
assert('re-choosing the same name still fills a blank unit',
  !!commitFn2 && /const chosen = input\.dataset\.cbPicked === '1';/.test(commitFn2[0])
  && /\(renamed \|\| chosen\)/.test(commitFn2[0]));
assert('  and the marker is consumed so it cannot fire twice',
  !!commitFn2 && /delete input\.dataset\.cbPicked;/.test(commitFn2[0]));
assert('  a no-op focus/blur still returns without writing',
  !!commitFn2 && /if \(!renamed && !filled\) return;/.test(commitFn2[0]));
assert('picking an option marks it as an explicit choice',
  /input\.dataset\.cbPicked = '1';\s*\/\/ an explicit choice/.test(src));
assert('  Enter and Tab mark it too',
  (src.match(/if \(pick != null\) \{ input\.value = _cbLabel\(pick\); if \(typeof pick === 'object'\) input\.dataset\.cbValue = pick\.value; input\.dataset\.cbPicked = '1'; \}/g) || []).length === 2);
assert('  and focus clears a stale marker',
  /function cbOnFocus\(input\)[\s\S]{0,200}delete input\.dataset\.cbPicked;/.test(src));
assert('UNIT_OPTS is shared, not redefined per row',
  /^const UNIT_OPTS = \['','SF','LF','SY','CY','TN','TON','EA','LS','HR','GAL','LB','AC'\];$/m.test(src)
  && !/      const UNIT_OPTS = \[/.test(src));

console.log('\n[behavioural — canonicalisation]');
assert('snaps a case variant',        _bidSubCodeCanonical('turf installation') === 'Turf Installation');
assert('snaps a spacing variant',     _bidSubCodeCanonical('Turf  Installation') === 'Turf Installation');
assert('trims surrounding space',     _bidSubCodeCanonical('  Turf Installation ') === 'Turf Installation');
assert('leaves a genuinely new name', _bidSubCodeCanonical('Goal Post Footings') === 'Goal Post Footings');
assert('leaves blank blank',          _bidSubCodeCanonical('') === '' && _bidSubCodeCanonical(null) === '');
assert('normalisation key is case/space insensitive',
  _bidScNorm(' Turf   INSTALLATION ') === 'turf installation');

// Canonical spelling = whichever one the data mostly uses, so snapping moves
// the odd line onto the majority rather than the other way round.
sandbox.projectsList.push({ id: 'odd', bidItems: [{ id: 'z', cost_code: 'X', sub_code: 'FLAT DRAIN' }],
  dailyRows: [{ sub_code: 'Flat Drain', labor_hours: 5 }, { sub_code: 'Flat Drain', labor_hours: 5 }] });
sandbox._bidScInvalidate();
assert('canonical spelling is the majority one', _bidSubCodeCanonical('flat drain') === 'Flat Drain');
assert('a name with rival spellings says so',
  /2 spellings in use/.test(Object.fromEntries(
    _bidSubCodeOptions('bid_subcodes:cur:x').map(o => [o.label, o.meta]))['Flat Drain']));

console.log('\n[behavioural — the cache]');
const before = _bidSubCodeStats();
assert('repeat calls reuse the cached catalog', _bidSubCodeStats() === before);
// A rename changes no row count, so only the epoch can catch it.
sandbox.projectsList[3].bidItems[1].sub_code = 'Renamed Thing';
assert('a rename alone does NOT bust a count-only key', _bidSubCodeStats() === before);
sandbox._bidScInvalidate();
assert('invalidating picks the rename up',
  _bidSubCodeStats() !== before && _bidSubCodeStats().byNorm.has('renamed thing'));

console.log('\n[behavioural — other lists are unaffected]');
assert('plain lists keep substring filtering',
  JSON.stringify(cbFilterFor('suppliers', 'o', ['box', 'axe', 'cot'])) === JSON.stringify(['box', 'cot']));
assert('plain lists keep every option on an empty query',
  cbFilterFor('employees', '', ['a', 'b']).length === 2);
assert('object lists filter on the label',
  cbFilterFor('projects', 'ri', [{ value: '1', label: 'Riverside' }, { value: '2', label: 'Oakmont' }]).length === 1);

// ─────────────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
