#!/usr/bin/env node
'use strict';
/**
 * Pinetree and Mansio, by name, wherever a label is short.
 *
 * Run: node scripts/test-pinetree-labels.js
 *
 * Kiewit Pinetree ('kiewit') and Kiewit Mansio ('mansio') are both Kiewit, so
 * a short label of "Kiewit" names neither of them. Where the app has room for
 * one word they are "Pinetree" and "Mansio". The key stays 'kiewit': every
 * stored record and request still names it, and only what people read changes.
 *
 * Each label is read from the code that prints it: the server modules
 * required, and the pages' own maps and functions lifted out of their source.
 * A sweep of every page and module then makes sure no map gives kiewit the
 * label "Kiewit" again, and the sweep is first shown to catch each of the
 * labels this replaced. The Pinetree and Mansio pages, with the Financials
 * export and the Mathis panel there, are checked in a browser by
 * scripts/test-kiewit-mansio-browser.js.
 */

const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');
const { execFileSync } = require('child_process');
const { requireFn, sliceSource } = require('./lib/fn-source');

const ROOT = path.resolve(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined && detail !== '' ? '  — ' + detail : ''}`); }
}
const show = v => JSON.stringify(v);

// The array or object literal a `const NAME = ...;` declares, evaluated.
function constValue(src, name, where) {
  const m = src.match(new RegExp(`const ${name} = ([\\[{][\\s\\S]*?[\\]}]);`));
  if (!m) throw new Error(`${where}: const ${name} not found`);
  return vm.runInNewContext('(' + m[1] + ')');
}
// Run lifted source in a fresh context and hand the context back.
function run(code, ctx = {}) {
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx;
}
// [value, null], or [null, why] when lifting or running it threw: a page
// that has lost what a check reads fails the check, and the rest still run.
function attempt(fn) {
  try { return [fn(), null]; } catch (e) { return [null, e.message]; }
}

// ── The server: what it sends the pages, the e-mails and Mathis ─────────────
console.log('\n[the server]');
{
  const metrics = require(path.join(ROOT, 'api/lib/equipment-metrics.js'));
  assert('Equipment Utilization calls it Pinetree, beside Mansio',
    metrics.LABELS.kiewit === 'Pinetree' && metrics.LABELS.mansio === 'Mansio', show(metrics.LABELS));

  const jobFin = require(path.join(ROOT, 'api/lib/job-financials.js'));
  assert('Intercompany Financials and Mathis call its jobs Pinetree\'s, beside Mansio\'s',
    jobFin.jobDivision('kiewit').name === 'Pinetree' && jobFin.jobDivision('mansio').name === 'Mansio',
    show(jobFin.JOB_DIVISIONS.map(d => [d.key, d.name])));

  const backup = require(path.join(ROOT, 'api/lib/data-backup.js'));
  const pine = backup.labelFor('fct_kiewit_lists.equipment');
  const mans = backup.labelFor('fct_mansio_lists.equipment');
  assert('the backup alert names its lists Pinetree\'s, beside Mansio\'s',
    pine.startsWith('Pinetree: lists') && mans.startsWith('Mansio: lists'), show([pine, mans]));

  const rename = require(path.join(ROOT, 'api/lib/equipment-rename.js'));
  assert('Equipment Rename calls it Pinetree, beside Mansio',
    rename.DIVISIONS.kiewit.label === 'Pinetree' && rename.DIVISIONS.mansio.label === 'Mansio',
    show([rename.DIVISIONS.kiewit.label, rename.DIVISIONS.mansio.label]));

  const cameBack = require(path.join(ROOT, 'api/company/deleted-came-back.js'))._test;
  const k = cameBack.DIVISIONS.find(d => d.division === 'kiewit');
  assert('the deleted-entries report calls it Pinetree', k && k.label === 'Pinetree', show(k));
}

// ── The pages ───────────────────────────────────────────────────────────────
console.log('\n[the pages]');
{
  for (const [file, name, what] of [
    ['coding.html', 'DIV_LABEL', 'Code Time'],
    ['driver.html', 'DIV_LABEL', 'the driver page'],
  ]) {
    const labels = constValue(read(file), name, file);
    assert(`${what} labels a day Pinetree or Mansio`, labels.kiewit === 'Pinetree' && labels.mansio === 'Mansio', show(labels));
  }

  const sched = constValue(read('trucking.html'), 'SCHED_DIVISIONS', 'trucking.html');
  const byKey = Object.fromEntries(sched.map(d => [d.key, d.label]));
  assert('the trucking Scheduler offers Pinetree and Mansio', byKey.kiewit === 'Pinetree' && byKey.mansio === 'Mansio', show(byKey));

  const divs = read('divisions.html');
  const { divLabel } = run(`const DIV_LABELS = ${show(constValue(divs, 'DIV_LABELS', 'divisions.html'))};\n`
    + requireFn(divs, 'divLabel', 'divisions.html'));
  assert('Divisions names a grant Pinetree or Mansio in the "saved" line',
    divLabel('kiewit') === 'Pinetree' && divLabel('mansio') === 'Mansio' && divLabel('paving') === 'Paving',
    show(['kiewit', 'mansio', 'paving'].map(divLabel)));
  assert('  and heads the user table\'s two Kiewit columns Pinetree and Mansio, the full names on hover',
    /<th scope="col" title="Kiewit Pinetree">Pinetree<\/th>\s*<th scope="col" title="Kiewit Mansio">Mansio<\/th>/.test(divs));

  const board = read('scheduler.html');
  const { divTitle } = run(`const DIV_LABELS = ${show(constValue(board, 'DIV_LABELS', 'scheduler.html'))};\n`
    + requireFn(board, 'divTitle', 'scheduler.html'));
  assert('the Scheduler calls its jobs Pinetree\'s and Mansio\'s',
    divTitle('kiewit') === 'Pinetree' && divTitle('mansio') === 'Mansio', show([divTitle('kiewit'), divTitle('mansio')]));
  assert('  and still calls the others what it did',
    divTitle('turf') === 'Turf' && divTitle('ees') === 'EES' && divTitle('dust') === 'Dust Control',
    show(['turf', 'ees', 'dust'].map(divTitle)));
  // Its job picker groups the jobs by division under that name, upper-cased
  // (PINETREE, MANSIO), as the dispatch sheet heads them; the key itself,
  // upper-cased, read KIEWIT.
  assert('  and groups its job picker under PINETREE and MANSIO, not the key upper-cased',
    board.includes(`'<optgroup label="'+esc(divTitle(div).toUpperCase())+'">'`) && !/\bdiv\.toUpperCase\(\)/.test(board));

  // The Scheduler's AI advice names each job's division as the board does.
  const insights = read('api/ai/scheduler-insights.js');
  const [ai, aiWhy] = attempt(() => run(sliceSource(insights, 'const DIVISION_NAMES', '\n\n',
    'the scheduler advice\'s division names', 'const divisionName') + '\nthis.divisionName = divisionName;'));
  assert('the Scheduler\'s AI advice is asked about PINETREE and MANSIO jobs',
    !!ai && ai.divisionName('kiewit') === 'Pinetree' && ai.divisionName('mansio') === 'Mansio' && ai.divisionName('turf') === 'turf'
      && insights.includes('${divisionName(j.division).toUpperCase()} · ${j.name}') && !/\bj\.division\.toUpperCase\(\)/.test(insights),
    ai ? show(['kiewit', 'mansio', 'turf'].map(ai.divisionName)) : aiWhy);

  // Mathis names the division in its nudge, at the head of its panel and in
  // its greeting; the last two are seen in a browser by the Kiewit browser
  // test, the nudge here.
  const mathis = read('mathis.js');
  const [m, mWhy] = attempt(() => run(
    sliceSource(mathis, 'var DIVISION_NAMES', '\n\n', 'Mathis\'s division names', 'function divisionName')
      + '\n' + requireFn(mathis, 'nudgeText', 'mathis.js'),
    { HAS_FIGURES: ['turf', 'paving', 'kiewit', 'mansio', 'fuel_admin'], isPersonalPage: () => false }));
  const nudge = d => { m.division = () => d; return m.nudgeText(); };
  assert('Mathis calls them Pinetree and Mansio',
    !!m && m.divisionName('kiewit') === 'Pinetree' && m.divisionName('mansio') === 'Mansio' && m.divisionName('fuel_admin') === 'fuel admin',
    m ? show(['kiewit', 'mansio', 'fuel_admin'].map(m.divisionName)) : mWhy);
  assert('  in the nudge on arriving: "ask me anything about Pinetree"',
    !!m && / about Pinetree\.$/.test(nudge('kiewit')) && / about Mansio\.$/.test(nudge('mansio')) && / about paving\.$/.test(nudge('paving')),
    m ? show([nudge('kiewit'), nudge('mansio')]) : mWhy);
  assert('  and makes no name from the key anywhere else', !/\bd\.replace\(\/_\/g/.test(mathis),
    'a d.replace(/_/g, ...) is back in mathis.js');

  // The Financials export's title and file name, on both Kiewit pages.
  for (const [file, want] of [['kiewit-pinetree.html', 'Pinetree'], ['kiewit-mansio.html', 'Mansio']]) {
    const src = read(file);
    // With the page's division declared, as it is on the page: a label made
    // from the key would read it.
    const decl = (/^const DIVISION\s*= .*;$/m.exec(src) || [''])[0];
    const [label, why] = attempt(() => run(decl + '\n' + requireFn(src, '_finDivisionLabel', file))._finDivisionLabel());
    assert(`${file}'s Financials export is "Financials — ${want}"`, label === want, why || label);
  }

  // An equipment register's Pinetree column, by either name.
  const er = read('equipment-rename.html');
  const sheet = run(sliceSource(er, 'const COLUMNS = [', '\n// Rows of cells', 'the register\'s columns', 'const headKey')
    + '\n' + requireFn(er, 'rowsFromTable', 'equipment-rename.html') + '\n' + requireFn(er, 'serialDate', 'equipment-rename.html'));
  // Each heading's column, with a machine under it: which division it renames.
  const columnsOf = heads => attempt(() => {
    const got = sheet.rowsFromTable([[1, ['Make', 'Full VIN / Serial #', ...heads]], [2, ['Cat', 'VIN1', ...heads.map((h, i) => 'Unit ' + i)]]]);
    return Object.fromEntries(Object.entries(got.rows[0].current).map(([d, v]) => [heads[Number(v.slice(5))], d]));
  });
  for (const [heads, want] of [
    [['Current Name in App - Kiewit'],                                        ['kiewit']],
    [['Current Name in App - Pinetree'],                                      ['kiewit']],
    [['Current Name in App - Kiewit Pinetree'],                               ['kiewit']],
    [['Current Name in App - Kiewit Mansio', 'Current Name in App - Kiewit'], ['mansio', 'kiewit']],
    [['Current Name in App - Pinetree', 'Current Name in App - Mansio'],      ['kiewit', 'mansio']],
  ]) {
    const [got, why] = columnsOf(heads);
    assert(`a register headed ${heads.map(h => '"' + h.replace('Current Name in App - ', '') + '"').join(' and ')} renames ${want.join(' and ')}'s machines`,
      !!got && show(heads.map(h => got[h])) === show(want), why || show(got));
  }
}

// ── The sweep: no short label of "Kiewit" for kiewit, anywhere ──────────────
console.log('\n[no page or module labels kiewit "Kiewit"]');
{
  // Each shape a short label has taken in this code: a map entry, a list
  // entry, a key-and-label pair, an object of settings, and markup.
  const SHAPES = [
    /['"]?\bkiewit['"]?\s*:\s*(['"`])Kiewit\1/,
    /\bkiewit\s*:\s*\{\s*(?:label|name|title)\s*:\s*(['"`])Kiewit\1/,
    /\b(?:key|division|value|id|div)\s*:\s*(['"])kiewit\1[^}\n]*?\b(?:label|name|title)\s*:\s*(['"`])Kiewit\2/,
    /\[\s*(['"])(?:fct_)?kiewit_?\1\s*,\s*(['"`])Kiewit\2\s*\]/,
    />\s*Kiewit\s*<\/(?:th|td|option|button|span|label|div|b|strong)>/,
  ];
  const flagged = text => SHAPES.some(re => re.test(text));

  // The labels this replaced, each as it was written: the sweep must see them.
  const WAS = [
    "{ division: 'kiewit', label: 'Kiewit', oldList: 'fct_kiewit_projects', record: 'fct_kiewit_project_' },",
    "['paving_', 'Paving'], ['kiewit_', 'Kiewit'], ['mansio_', 'Mansio'], ['quarry_', 'Quarry'],",
    "const LABELS = { turf: 'Turf', paving: 'Paving', kiewit: 'Kiewit', mansio: 'Mansio' };",
    "  kiewit: {\n    label: 'Kiewit', listKey: 'fct_kiewit_lists', listPaths: ['equipment'],",
    "{ key: 'kiewit', name: 'Kiewit', read: report.readKiewitProjects },",
    "const DIV_LABEL = { turf:'Turf', paving:'Paving', kiewit:'Kiewit', mansio:'Mansio' };",
    '<th scope="col" title="Kiewit Pinetree">Kiewit</th>',
    "const DIV_LABELS = { safety: 'Safety', kiewit: 'Kiewit', mansio: 'Mansio' };",
    "      { key: 'kiewit',   label: 'Kiewit'        },",
    '<option value="kiewit">Kiewit</option>',
  ];
  const missed = WAS.filter(t => !flagged(t));
  assert(`the sweep catches each of the ${WAS.length} labels this replaced`, missed.length === 0, missed.join(' | '));
  // And lets alone what is not a short label for the division.
  const FINE = [
    "kiewit: 'Kiewit Pinetree'",
    "{ key: 'kiewit', label: 'Kiewit Pinetree' }",
    "<th scope=\"col\" title=\"Kiewit Pinetree\">Pinetree</th>",
    "{ name: 'Kiewit', ub_rate: 1.55 }",
    "<div class=\"exec-entry-sub\">Turf, Paving and Kiewit jobs, rolled up by stage</div>",
  ];
  const wrongly = FINE.filter(flagged);
  assert('  and passes full names, customer names and prose', wrongly.length === 0, wrongly.join(' | '));

  // What people read comes from the pages and the server; scripts/ holds the
  // build and the tests, which quote old labels on purpose.
  const files = execFileSync('git', ['ls-files', '*.html', '*.js', '*.json'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter(f => f && !/^(scripts|node_modules)\//.test(f));
  const hits = [];
  for (const f of files) {
    const lines = read(f).split('\n');
    lines.forEach((line, i) => {
      // Two lines at a time, for a settings object whose label is on the next.
      if (flagged(line) || (SHAPES[1].test(line + '\n' + (lines[i + 1] || '')) && !flagged(lines[i + 1] || ''))) {
        hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 100)}`);
      }
    });
  }
  assert(`no page or module labels the kiewit division "Kiewit" (${files.length} files read)`,
    files.length > 100 && hits.length === 0, hits.slice(0, 5).join(' | '));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
