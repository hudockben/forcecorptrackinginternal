#!/usr/bin/env node
'use strict';
/**
 * Where a job's full-screen views open from, against the server's stale-job
 * rule (step 6, PR 6.1, plan 4.3).
 *
 * Run: node scripts/test-mathis-help-openers.js
 *
 * A widget from before 6.1 sends the job picked on the Documents tab from
 * every tab. The server (api/ai/mathis.js, mathis-help jobMayBeOpen) drops
 * that job on a job-page tab from which none of the three full-screen job
 * views (Daily Tracking, Bid Items, Daily Production Rate) can be open,
 * other than Documents. That rule is only right while the views open from
 * where mathis-help JOB_VIEW_TABS says. This test reads every caller of
 * openDailyView, openBidView and openProductionRateView on the four job
 * pages and holds them to a known table: a new caller fails until it is put
 * in the table with the tab it is on, and a caller on a tab the rule drops
 * the job on fails outright.
 *
 * (The plan's own list also dropped the job on Trucking. A Trucking time
 * report row opens Daily Tracking where the page shows Cost Tracking, level
 * 3 and admin, so there the job is kept and below that dropped.)
 */

const fs = require('fs');
const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '\n      ' + String(detail).slice(0, 900) : ''}`); }
}

const help = require(root('api/lib/mathis-help.js'));
const ctx = require(root('api/lib/mathis-context.js'));

const PAGES = { turf: 'tracker.html', paving: 'paving.html', kiewit: 'kiewit-pinetree.html', mansio: 'kiewit-mansio.html' };
const OPENERS = ['openDailyView', 'openBidView', 'openProductionRateView'];
// Every caller, by the opener and where it is called from, with the tab the
// user is on when it runs and the tab the page draws it for, if any.
const KNOWN = [
  { opener: 'openBidView', where: 'projectCardHTML', tab: 'info', why: 'a job card\'s "Bid Items →"' },
  { opener: 'openDailyView', where: 'projectCardHTML', tab: 'info', why: 'a job card\'s "Daily Tracking →"' },
  { opener: 'openProductionRateView', where: 'projectCardHTML', tab: 'info', why: 'a job card\'s "Daily Production Rate →"' },
  { opener: 'openBidView', where: 'commitBidCopy', tab: 'info', why: 'a bid copied from inside Bid Items lands back in Bid Items' },
  { opener: 'openDailyView', where: 'trucking-root', tab: 'trucking', gate: 'cost', why: 'a Trucking time report row, drawn where Cost Tracking is open' },
  { opener: 'openProductionRateView', where: '_soeDotClick', tab: 'scale', why: 'a dot on the Scale of Economy chart' },
];

/** Every call of an opener in a page, with where it is called from. */
function callersOf(src) {
  const lines = src.split('\n');
  const out = [];
  lines.forEach((l, i) => {
    const m = /\b(openDailyView|openBidView|openProductionRateView)\(/.exec(l);
    if (!m || /^\s*(\/\/|\*|\/\*)/.test(l) || /function (openDailyView|openBidView|openProductionRateView)\(/.test(l)) return;
    // The nearest named function above it, or the element a listener is on.
    let where = '';
    for (let k = i; k >= 0 && k > i - 400; k--) {
      const f = /^\s*(?:window\.)?(\w+)\s*=\s*function\b|^\s*(?:async\s+)?function (\w+)\(/.exec(lines[k]);
      const on = /^document\.getElementById\('([\w-]+)'\)\.addEventListener\(/.exec(lines[k]);
      if (f) { where = f[1] || f[2]; break; }
      if (on) { where = on[1]; break; }
    }
    out.push({ opener: m[1], where, line: i + 1 });
  });
  return out;
}

console.log('\n[the callers of the three views, page by page]');
for (const [d, file] of Object.entries(PAGES)) {
  const src = fs.readFileSync(root(file), 'utf8');
  const callers = callersOf(src);
  const unknown = callers.filter(c => !KNOWN.some(k => k.opener === c.opener && k.where === c.where));
  assert(`${file}: every caller of the three views is a known one (${callers.length})`, unknown.length === 0,
    unknown.map(c => `${c.opener} from ${c.where || '?'} at line ${c.line}`).join('; ')
      + ' — add it to KNOWN with the tab it runs on; if that tab is not in mathis-help JOB_VIEW_TABS, the server drops the job there');
  const missing = KNOWN.filter(k => !callers.some(c => c.opener === k.opener && c.where === k.where));
  assert(`  and every known caller is still there`, missing.length === 0, missing.map(k => `${k.opener} from ${k.where}`).join('; '));
  // Where the callers run.
  const fnOf = n => {
    const lines = src.split('\n');
    let cur = '';
    return lines.map(l => { const f = /^(?:async\s+)?function (\w+)\(/.exec(l); if (f) cur = f[1]; return cur; })[n - 1];
  };
  const cardCalls = [...src.matchAll(/(?<!function )projectCardHTML\(p\)/g)].map(m => fnOf(src.slice(0, m.index).split('\n').length));
  assert('  the job cards are drawn by the Project Dashboard\'s list alone', cardCalls.length >= 1 && cardCalls.every(f => /^render(?:Project|Info|Proj)\w*/i.test(f)),
    JSON.stringify(cardCalls));
  const dots = [...src.matchAll(/onclick="_soeDotClick\(this\)"/g)].map(m => fnOf(src.slice(0, m.index).split('\n').length));
  assert('  the chart dots are drawn by the Scale of Economy tab alone', dots.length >= 1 && dots.every(f => f === 'renderScaleOfEconomy')
    && /if \(tab === 'scale'\)\s+renderScaleOfEconomy\(\);/.test(src), JSON.stringify(dots));
  assert('  a bid copy is started only from inside Bid Items (its Copy button)',
    /(?:onBtn\('bid-fs-copy', \(\) => showBidCopy\(projId\)\)|document\.getElementById\('bid-fs-copy'\)\.onclick = \(\) => showBidCopy\(projId\));/.test(src)
      && (src.match(/showBidCopy\(/g) || []).length === 2 && (src.match(/commitBidCopy\(/g) || []).length === 2);
  assert('  the Trucking row opens Daily Tracking only where Cost Tracking is open',
    /const canOpen = !perm\.visibleTabs \|\| perm\.visibleTabs\.has\('cost'\);[\s\S]{0,400}const projHTML = canOpen\s*\?\s*`<button type="button" data-tr-open-proj=/.test(src)
      && /<div class="tab-panel" id="tab-trucking">[\s\S]{0,300}id="trucking-root"/.test(src));
}

console.log('\n[the server\'s rule follows the table]');
{
  const keep = new Set(KNOWN.map(k => k.tab).concat(['docs']));
  assert('JOB_VIEW_TABS keeps exactly the tabs a view opens from, and Documents',
    JSON.stringify(Object.keys(help.JOB_VIEW_TABS).sort()) === JSON.stringify([...keep].sort()), JSON.stringify(Object.keys(help.JOB_VIEW_TABS)));
  assert('  with Trucking kept only where Cost Tracking is open', help.JOB_VIEW_TABS.trucking === 'cost'
    && KNOWN.filter(k => k.gate).every(k => help.JOB_VIEW_TABS[k.tab] === k.gate));
  const L = (d, lvl) => ({ userId: 9, username: 'opener-reader', companyCode: 'ZZOPEN', role: lvl, divisionRoles: { [d]: lvl }, allowedDivisions: [d], isPlatformAdmin: false });
  const problems = [];
  for (const d of Object.keys(PAGES)) {
    for (const lvl of ['level1', 'level2', 'sales', 'level3', 'admin']) {
      const who = L(d, lvl);
      for (const tab of Object.keys(ctx.TAB_LABEL).concat(['calc', 'schedest'])) {
        const want = keep.has(tab) && (tab !== 'trucking' || ['level3', 'admin'].includes(lvl));
        if (help.jobMayBeOpen(who, d, tab) !== want) problems.push(`${d} ${lvl} ${tab}: ${!want}`);
      }
      if (!help.jobMayBeOpen(who, d, 'no-such-tab') || !help.jobMayBeOpen(who, d, '')) problems.push(`${d} ${lvl}: an unknown or empty tab was judged`);
    }
  }
  assert('jobMayBeOpen: the job stays on Documents, the Project Dashboard and Scale of Economy, on Trucking at level 3 and admin, and on a tab it does not know; it goes everywhere else',
    problems.length === 0, problems.slice(0, 10).join('; '));
  assert('  and nothing is dropped off the job pages', help.jobMayBeOpen(L('quarry', 'level3'), 'quarry', 'po') && help.jobMayBeOpen(null, null, 'po'));
  for (const t of ['po', 'procurement', 'supplier', 'inventory', 'crm', 'mob-entry']) {
    assert(`  the plan's list: dropped on ${t}`, !help.jobMayBeOpen(L('turf', 'admin'), 'turf', t));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
