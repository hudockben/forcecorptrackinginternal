#!/usr/bin/env node
'use strict';
/**
 * The daily rows change feed (build 9) is the same on every job page.
 *
 * Turf (tracker.html), Paving (paving.html) and Kiewit (kiewit-pinetree.html)
 * each carry the feed's block word for word, and Kiewit Mansio
 * (kiewit-mansio.html) is built from Kiewit's (scripts/build-kiewit-mansio.js).
 * A rule fixed on one page and not the others — which row the merge keeps,
 * which read moves the cursor — is the drift this suite catches: the browser
 * suite (test-daily-feed-browser.js) runs the merge on the pages, this one says
 * all four run the same merge.
 *
 *   [1] _drApplyFeed: the same source on all four pages
 *   [2] the whole feed block (DAILY ROWS FEED: begin … end): the same on all four
 *   [3] Kiewit Mansio is up to date with Kiewit (build-kiewit-mansio.js --check)
 *   [4] FCT_PAGE_REV '11' on all four (build 9 brought the feed; G5's
 *       ticket ops raised it to 10, G7's inventory ops to 11)
 *   [5] the minute poll reads the feed (_pollDailyRows in _pollAll)
 *   [6] 'daily' is a records kind, after 'job' and 'conschedule', and its
 *       message reads the feed
 *   [7] the first load's read of the rows asks for its time (asOf=1)
 *   [8] a job's Reload merges through _drApplyFeed: no page replaces a job's
 *       rows wholesale, and Turf's _mergeReloadedRows is gone
 *
 * No database, no browser. Run: node scripts/test-daily-feed-identity.js
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { fnSource } = require('./lib/fn-source');

const ROOT = path.join(__dirname, '..');
const PAGES = [
  { name: 'T', file: 'tracker.html' },
  { name: 'P', file: 'paving.html' },
  { name: 'K1', file: 'kiewit-pinetree.html' },
  { name: 'K2', file: 'kiewit-mansio.html' },
];
const src = Object.fromEntries(PAGES.map(p => [p.name, fs.readFileSync(path.join(ROOT, p.file), 'utf8')]));

let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (detail === undefined ? '' : '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)))); }
}
const short = s => (s == null ? 'missing' : require('crypto').createHash('md5').update(s).digest('hex').slice(0, 8));
// The body of a function, '' when the page has none.
const bodyOf = (page, name) => fnSource(src[page], name) || '';
// The region between two markers, or null.
function region(page, from, to) {
  const s = src[page];
  const a = s.indexOf(from);
  if (a < 0) return null;
  const b = s.indexOf(to, a + from.length);
  if (b < 0) return null;
  return s.slice(a, b + to.length);
}

console.log('\n[1] _drApplyFeed: the same source on all four pages');
{
  const by = Object.fromEntries(PAGES.map(p => [p.name, fnSource(src[p.name], '_drApplyFeed')]));
  PAGES.forEach(p => ok(`${p.name} (${p.file}) has _drApplyFeed`, Boolean(by[p.name])));
  ok('the same on T, P and K1', Boolean(by.T) && by.T === by.P && by.T === by.K1, PAGES.slice(0, 3).map(p => `${p.name} ${short(by[p.name])}`).join(', '));
  ok('and on K2 (built from K1)', Boolean(by.K1) && by.K2 === by.K1, `K1 ${short(by.K1)}, K2 ${short(by.K2)}`);
}

console.log('\n[2] the whole feed block: the same on all four pages');
{
  const by = Object.fromEntries(PAGES.map(p => [p.name, region(p.name, '/* ══ DAILY ROWS FEED: begin', '/* ══ DAILY ROWS FEED: end')]));
  PAGES.forEach(p => ok(`${p.name} carries the block`, Boolean(by[p.name])));
  ok('word for word on all four', Boolean(by.T) && PAGES.every(p => by[p.name] === by.T), PAGES.map(p => `${p.name} ${short(by[p.name])}`).join(', '));
  // The block holds what the pages call.
  ['_drApplyFeed', '_pollDailyRows', '_drFeedReadAll', '_drRemoveRow', '_drSendRemove', '_drLanded'].forEach(fn =>
    ok(`  it defines ${fn}`, Boolean(by.T) && new RegExp(`function ${fn}\\(`).test(by.T)));
}

console.log('\n[3] Kiewit Mansio is up to date with Kiewit');
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-kiewit-mansio.js'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  ok('node scripts/build-kiewit-mansio.js --check passes', r.status === 0, (r.stdout + r.stderr).trim().split('\n').slice(-3).join(' | '));
}

console.log('\n[4] FCT_PAGE_REV \'11\' on all four');
PAGES.forEach(p => {
  const m = src[p.name].match(/const FCT_PAGE_REV = '(\d+)'/);
  ok(`${p.name}: FCT_PAGE_REV is '11'`, m && m[1] === '11', m ? m[1] : 'missing');
});

console.log('\n[5] the minute poll reads the feed');
PAGES.forEach(p => {
  const poll = bodyOf(p.name, '_pollAll');
  ok(`${p.name}: _pollAll calls _pollDailyRows()`, /_pollDailyRows\(\)/.test(poll), poll ? 'not in _pollAll' : '_pollAll not found');
});

console.log('\n[6] \'daily\' is a records kind, and its message reads the feed');
PAGES.forEach(p => {
  const s = src[p.name];
  const at = s.indexOf('const _RECORDS_KINDS =');
  const line = at < 0 ? '' : s.slice(at, s.indexOf(';', at));
  const kinds = (line.match(/'[a-z-]+'/g) || []).map(x => x.slice(1, -1));
  const d = kinds.indexOf('daily');
  // After PR 4's kinds: 'job' on every page, 'conschedule' where the page has
  // a construction schedule (Paving has none).
  const cs = /'conschedule'/.test(s.replace(line, ''));
  ok(`${p.name}: 'daily' in _RECORDS_KINDS, after 'job'${cs ? " and 'conschedule'" : ''}`, d >= 0 && kinds.indexOf('job') >= 0 && kinds.indexOf('job') < d
    && (!cs || (kinds.indexOf('conschedule') >= 0 && kinds.indexOf('conschedule') < d)), kinds.join(' '));
  const read = bodyOf(p.name, '_fctRecordsRead');
  ok(`${p.name}:   its message reads the feed (_fctRecordsRead → _pollDailyRows)`, /kind === 'daily'\)\s*\{[\s\S]{0,400}?_pollDailyRows\(\)/.test(read));
});

console.log('\n[7] the first load\'s read of the rows asks for its time');
PAGES.forEach(p => {
  const load = bodyOf(p.name, '_loadAndMigrateDailyRows');
  ok(`${p.name}: the 90-day read asks asOf, and keeps it as the feed's cursor`, /drGetAll\(\{[^}]*asOf:\s*true/.test(load) && /_drFeedCursor\s*=\s*dbRows\.asOf/.test(load));
  const get = bodyOf(p.name, 'drGetAll');
  ok(`${p.name}:   drGetAll sends asOf=1 when asked`, /asOf/.test(get) && /'1'|=1/.test(get));
});

console.log('\n[8] a job\'s Reload merges through _drApplyFeed');
PAGES.forEach(p => {
  const re = bodyOf(p.name, 'reloadDailyRows');
  ok(`${p.name}: reloadDailyRows merges through _drApplyFeed`, /_drApplyFeed\(/.test(re), re ? 'no _drApplyFeed call' : 'reloadDailyRows not found');
  ok(`${p.name}:   and never replaces the job's rows wholesale`, Boolean(re) && !/\bp\.dailyRows\s*=\s*(rows|fresh|body\.rows|data\.rows|_mergeReloadedRows)/.test(re));
});
ok('T: _mergeReloadedRows is gone (it became _drApplyFeed)', !/function _mergeReloadedRows\(/.test(src.T));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
