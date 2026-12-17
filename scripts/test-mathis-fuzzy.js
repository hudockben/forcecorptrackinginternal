#!/usr/bin/env node
'use strict';
/**
 * Tests for api/lib/mathis-data/fuzzy.js: the tolerant job-name matching
 * Mathis uses to offer a correction ("no job matches haymker; the closest is
 * Haymaker") when an exact lookup finds nothing.
 *
 * Run: node scripts/test-mathis-fuzzy.js
 */

const fz = require('../api/lib/mathis-data/fuzzy');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}
const show = v => JSON.stringify(v);

const JOBS = [
  'Haymaker Park Fields', 'Hempfield Baseball', 'Hempfield Lot A', 'Route 9 Widening',
  'Route 30 Overlay', 'Mansfield Elementary', 'Haymarket Plaza', 'North Hills HS Turf',
  'Lot B', 'Park', null, '', '   ',
];

console.log('\ndistance');
assert('identical words are 0 apart', fz.distance('haymaker', 'haymaker') === 0);
assert('one missing letter is 1', fz.distance('haymker', 'haymaker') === 1);
assert('two swapped neighbours count as 1', fz.distance('hyamaker', 'haymaker') === 1);
assert('one wrong letter is 1', fz.distance('haymeker', 'haymaker') === 1);
assert('the early stop returns cap + 1 when the words are far apart', fz.distance('baseball', 'overlay', 1) === 2);

console.log('\nthe question that started it');
{
  const got = fz.closestNames('haymker', JOBS);
  assert('"haymker" offers Haymaker Park Fields first', got[0] === 'Haymaker Park Fields', show(got));
  assert('"haymker" does not offer Haymarket Plaza (two slips on a 7-letter word)',
    !got.includes('Haymarket Plaza'), show(got));
}
{
  const got = fz.closestNames('haymker project', JOBS);
  assert('"haymker project" (the user\'s words) still offers Haymaker', got[0] === 'Haymaker Park Fields', show(got));
  const got1 = fz.closestNames('the haymaker job', JOBS);
  assert('"the haymaker job" offers Haymaker at 0', got1[0] === 'Haymaker Park Fields', show(got1));
  const got3 = fz.closestNames('haymaker stadium', JOBS);
  assert('a trailing real word the name does not have ("stadium") is not close', got3.length === 0, show(got3));
  const got2 = fz.closestNames('haymaker', JOBS);
  assert('the whole name typed in full is close at 0', got2[0] === 'Haymaker Park Fields', show(got2));
}

console.log('\nspacing, punctuation and case do not matter');
assert('"hay maker" finds Haymaker', fz.closestNames('hay maker', JOBS)[0] === 'Haymaker Park Fields',
  show(fz.closestNames('hay maker', JOBS)));
assert('"HEMPFEILD baseball" finds Hempfield Baseball', fz.closestNames('HEMPFEILD baseball', JOBS)[0] === 'Hempfield Baseball',
  show(fz.closestNames('HEMPFEILD baseball', JOBS)));
assert('"route-9" finds Route 9 Widening', fz.closestNames('route-9', JOBS)[0] === 'Route 9 Widening',
  show(fz.closestNames('route-9', JOBS)));

console.log('\nnothing is guessed from too little');
assert('under four letters and digits gives nothing', fz.closestNames('lot', JOBS).length === 0,
  show(fz.closestNames('lot', JOBS)));
assert('"rt 9" is not guessed as Route 9', !fz.closestNames('rt 9', JOBS).includes('Route 9 Widening'),
  show(fz.closestNames('rt 9', JOBS)));
assert('an unrelated word gives nothing', fz.closestNames('stadium', JOBS).length === 0,
  show(fz.closestNames('stadium', JOBS)));
assert('filler words alone ("the project") name no job', fz.closestNames('the project', JOBS).length === 0,
  show(fz.closestNames('the project', JOBS)));
assert('empty or null text gives nothing', fz.closestNames('', JOBS).length === 0 && fz.closestNames(null, JOBS).length === 0);

console.log('\nranking and limits');
{
  const got = fz.closestNames('hempfield', JOBS, 3);
  assert('"hempfield" offers both Hempfield jobs', got.includes('Hempfield Baseball') && got.includes('Hempfield Lot A'), show(got));
  assert('the shorter of two equally close names comes first', got[0] === 'Hempfield Lot A', show(got));
}
assert('limit is honoured', fz.closestNames('hempfield', JOBS, 1).length === 1);
assert('a name that appears twice is offered once',
  fz.closestNames('haymker', ['Haymaker', 'haymaker', 'HAYMAKER']).length === 1);
assert('blank and null names are skipped without throwing', Array.isArray(fz.closestNames('park', [null, '', '  ', 'Park'])));
assert('a name is returned exactly as given', fz.closestNames('haymker', ['HayMaker  Park'])[0] === 'HayMaker  Park');

console.log('\nshort typed words must be real words of the name');
assert('"lot a hempfeld" finds Hempfield Lot A', fz.closestNames('lot a hempfeld', JOBS)[0] === 'Hempfield Lot A',
  show(fz.closestNames('lot a hempfeld', JOBS)));
assert('"lot c hempfield" does not find Hempfield Lot A', !fz.closestNames('lot c hempfield', JOBS).includes('Hempfield Lot A'),
  show(fz.closestNames('lot c hempfield', JOBS)));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
