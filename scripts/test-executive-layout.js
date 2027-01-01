'use strict';
/**
 * Layout test for executive.html, and for the server code it shares with the
 * division pages.
 *
 * The Executive Report is the Turf and Paving Home tabs' Completed, In
 * Progress, Awarded, Cost Booked and Invoiced vs Cost, for every division that
 * runs jobs, a row a division (executive-tiers.js runs the Home tab's own
 * code: scripts/test-executive-tiers.js holds it to the pages word for word,
 * and the cards to their figures). This pins down what the page is around
 * those cards — nothing of the sections it had before, the PDF and email
 * scoping, ink on paper — and the server helpers the report, Mathis and the
 * Intercompany financials share with the division pages: bid budgets with
 * change orders, gross profit earned to date, the payroll arithmetic, the
 * prevailing-wage lookup and the pay period.
 *
 * Run:  node scripts/test-executive-layout.js
 */

const fs   = require('fs');
const path = require('path');

const read = f => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');
const exec    = read('executive.html');
const tiers   = read('executive-tiers.js');
const report  = read('api/executive/report.js');
const tracker = read('tracker.html');
const paving  = read('paving.html');
const kiewit  = read('kiewit-pinetree.html');
const quarry  = read('quarry.html');
const dust    = read('dust.html');
const payroll = read('payroll.html');
const truck   = read('trucking.html');

let failed = 0;
const assert = (msg, cond, detail) => {
  if (cond) { console.log('  ✓ ' + msg); return; }
  failed++;
  console.error('  ✗ ' + msg);
  if (detail) console.error('      ' + String(detail).slice(0, 300));
};

// Pull the <th> labels out of a page's project table, in document order.
function headerLabels(html, marker, span = 1600) {
  const at = html.indexOf(marker);
  if (at < 0) return [];
  // To the END OF THE HEADER, not a character count. A fixed window silently
  // stopped covering the last columns the moment two headings picked up long
  // tooltips, and the assertion then failed with a list that was merely cut
  // short — the same trap the payroll slice below already had to climb out of.
  // The span stays as a fallback for a header row with no </thead> after it.
  const end = html.indexOf('</thead>', at);
  const slice = html.slice(at, end < 0 ? at + span : end);
  return [...slice.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map(m => m[1].trim());
}

// ── The report is the job divisions' tiers, and nothing else ──
console.log('\n[the report is the tiers, a row a division]');
assert('the page draws the tiers from the divisions the API sends',
  exec.includes('<script src="executive-tiers.js"></script>') && /function renderTiers\(data\) \{/.test(exec)
  && exec.includes('data.divisions') && exec.includes('id="tierSections"') && exec.includes('execTierCards('));
assert('and the API sends them, every division read on its own',
  /report\.divisions = await buildExecutiveTiers\(sql, company\);/.test(report)
  && /divisions: TIER_DIVISIONS\.map\(/.test(report));
assert('the five tiers are the Home tab\'s, in its order',
  /key: 'completed',\s+stage: 'done'/.test(tiers) && /key: 'in_progress',\s+stage: 'ip'/.test(tiers)
  && /key: 'awarded',\s+stage: 'aw'/.test(tiers) && /key: 'cost_booked'/.test(tiers) && /key: 'invoiced_vs_cost'/.test(tiers));
for (const [name, html] of [['tracker', tracker], ['paving', paving]]) {
  assert(`${name}.html still breaks its jobs out by stage, the cards the tiers copy`,
    html.includes('Jobs by Stage &amp; Year') && /function renderHomeTab\(/.test(html));
}
// None of the sections the report had before: not on the page, not built by
// the API, not read from the payload.
const GONE_PAGE = ['renderPortfolios', 'renderPortfolioSection', 'renderDivisionSection', 'renderQuarrySection',
  'renderDustSection', 'renderTruckingSection', 'renderIcSection', 'renderPayrollSection', 'renderSafetySection',
  'renderRubberInventory', 'id="portfolioSections"', 'data.portfolios', 'data.quarry', 'data.dust', 'data.trucking',
  'data.intercompany', 'data.payroll', 'data.safety', 'data.inventory'];
const leftOnPage = GONE_PAGE.filter(s => exec.includes(s) || tiers.includes(s));
assert('the old division, Quarry, Dust, Trucking, Intercompany, Payroll and Safety sections are gone from the page',
  leftOnPage.length === 0, leftOnPage.join(', '));
const GONE_API = ['buildDivisionPortfolio', 'buildQuarryPortfolio', 'buildDustPortfolio', 'buildTruckingPortfolio',
  'buildIcPortfolio', 'buildPayrollSummary', 'buildSafetySignoff', 'portfolioRow', 'portfolioMetrics',
  "require('../lib/quarry-metrics')", "require('../lib/dust-metrics')", "require('../lib/trucking-metrics')",
  "require('../lib/ic-metrics')", "require('../lib/payroll-metrics')", "require('../lib/safety')"];
const leftInApi = GONE_API.filter(s => report.includes(s));
assert('and the API builds none of them', leftInApi.length === 0, leftInApi.join(', '));
assert('nothing is a snapshot tile',
  !exec.includes('id="divGrid"') && !exec.includes('renderDivisionTile')
  && !/snapshot\.divisions/.test(report));
assert('and the Company Snapshot is gone too',
  !exec.includes('Company Snapshot') && !exec.includes('id="heroKpis"')
  && !exec.includes('renderHero') && !/\bsnapshot\b/.test(report)
  && !/buildHero|mockHero/.test(report));
assert('no division page\'s DIVISION is set for Mathis to read as the Executive\'s',
  !/\bconst DIVISION\b/.test(exec) && !/\bconst DIVISION\b/.test(tiers));

// ── Bid budgets include change orders, as the division pages do ──
console.log('\n[bid budgets agree with the division pages]');
assert('the API adds change-order quantity into each bid line',
  /change_orders[\s\S]{0,200}qty_delta/.test(report));
for (const [name, html] of [['tracker', tracker], ['paving', paving], ['kiewit-pinetree', kiewit]]) {
  assert(`  ${name}.html computes its bid budget the same way`,
    /quantity\)\|\|0\)\s*\+\s*\(b\.change_orders\|\|\[\]\)\.reduce/.test(html.replace(/\s/g, m => m === '\n' ? '\n' : m)) ||
    html.includes('change_orders||[]).reduce((s,co)=>s+(parseFloat(co.qty_delta)||0),0)'));
}

// ── Gross profit earned to date: one server helper, the pages' formula ──
console.log('\n[gross profit earned to date]');
assert('the server builds it through the one helper, and lends it out',
  /module\.exports\.gpEarnedToDate\s*=\s*gpEarnedToDate;/.test(report)
  && /report\.gpEarnedToDate\(/.test(read('api/lib/job-financials.js')));
// The server helper and the page helper are two copies of one formula — the
// pages run in the browser and cannot require it — so pin that they agree.
{
  const { gpEarnedToDate: srv } = require(path.resolve(__dirname, '..', 'api/executive/report'));
  const pageSrc = tracker.slice(tracker.indexOf('function gpEarnedToDate('));
  const pageFn = new Function(`${pageSrc.slice(0, pageSrc.indexOf('\n}\n') + 2)}; return gpEarnedToDate;`)();
  const cases = [[1000000, 100000, 400000], [210000, 195000, 195000], [100000, 60000, 120000],
                 [0, 5000, 10000], [500000, 0, 400000], [100000, 50000, 40000], [4435415, 5231.5, 3415415.02]];
  const same = cases.every(c => {
    const a = srv(...c), b = pageFn(...c);
    return (a === null && b === null) || (a && b && Math.abs(a.gp - b.gp) < 1e-6 && Math.abs(a.earned - b.earned) < 1e-6);
  });
  assert('  and it gives the same answer as the division pages\' copy on every case', same);
}

// The Quarry page's Performance by Location table, column for column: its
// Home tab and its Analytics tab run one builder (checked below).
const QUARRY_COLUMNS = [
  'Location', 'Sales', 'Cost', 'Margin', 'Tons Sold', 'Cost / Ton Sold',
  'Cost / Ton (Prod.)', 'Tons Crushed', 'Loss %', 'Final Screen Tons', 'Hours',
];
const pageQuarryCols = headerLabels(quarry, 'id="analyticsLocationTable"');
assert('quarry.html\'s Performance by Location table has them',
  QUARRY_COLUMNS.every((c, i) => pageQuarryCols[i] === c),
  'got: ' + JSON.stringify(pageQuarryCols));

// ── The payroll arithmetic: the Payroll page's, wherever the server reads it ──
// api/lib/payroll-metrics.js is the Payroll page's Reports arithmetic on the
// server (Mathis, the overtime and vacation APIs read through it). The
// Executive Report rendered the fortnight from it too, in a Payroll section
// it no longer has.
console.log('\n[payroll-metrics is the Payroll page\'s arithmetic]');

const pm = read('api/lib/payroll-metrics.js');

// EVERY consumer must feed payrollMetrics the column it now classifies by.
// Both of them SELECT an explicit column list from timesheet_entries, so
// forgetting haul_type does not error — every row simply arrives with it
// undefined and that consumer silently reports the OLD prevailing split while
// the others report the new one. Three sources disagreeing about one fortnight
// is worse than one being unavailable, and nothing about it looks like a bug
// from the outside. Mathis shipped exactly this way for one commit.
//
// Written as "find the consumers, then check each" rather than naming the two
// files, so a third consumer added later is covered on the day it appears.
console.log('\n[every consumer of payrollMetrics is fed haul_type]');
{
  const apiDir = path.resolve(__dirname, '../api');
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(d, e.name))
      : (e.name.endsWith('.js') ? [path.join(d, e.name)] : []));
  const consumers = walk(apiDir).filter(f =>
    /require\((['"]).*payroll-metrics\1\)/.test(fs.readFileSync(f, 'utf8')));

  assert(`  found the consumers (${consumers.length})`, consumers.length >= 2,
    consumers.map(f => path.relative(apiDir, f)).join(', '));

  for (const f of consumers) {
    // Comments come out FIRST, and this is not fussiness. The comment above the
    // mathis query explains this very rule and contains both the word SELECT
    // and the token haul_type — so scanning the raw source matched the PROSE
    // and reported a pass while the column was actually deleted. The note
    // written to prevent the bug was hiding it.
    const s    = fs.readFileSync(f, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')          // block comments
      .replace(/(^|[^:])\/\/.*$/gm, '$1')          // line comments, sparing https://
      .replace(/^\s*--.*$/gm, '');                 // SQL comments inside sql`` templates
    const rel  = path.relative(apiDir, f);
    // Tempered: the column list may not itself contain FROM, so this cannot
    // start at an unrelated `SELECT value FROM app_data` earlier in the file and
    // run all the way down to this table — which is exactly what a plain lazy
    // [\s\S]*? did, swallowing a `*` on the way and passing whatever it was
    // handed. Checked by deleting the column and watching this fail.
    const RE = /SELECT((?:(?!\bFROM\b)[\s\S])*?)\bFROM\s+timesheet_entries/gi;
    const cols = [...s.matchAll(RE)].map(m => m[1]);
    assert(`  ${rel} selects from timesheet_entries`, cols.length > 0);
    // A bare `SELECT *` carries every column by construction — but only where
    // it is the ONLY query in the file. With a sibling explicit list, a `*`
    // elsewhere would satisfy a plain `.some` while the query that actually
    // feeds payrollMetrics had the column deleted from under it, which is the
    // masking this block exists to prevent. So: all-star files pass, and any
    // file with an explicit list must name the column in one of them.
    const allStar  = cols.every(c => /\*/.test(c));
    // The haul columns matter to what splits HOURS — payrollMetrics and
    // weeklyOvertime. A file that only borrows the day-off rule (leaveHoursOf,
    // as api/vacation.js does for the vacation banks) reads no haul, and is
    // held to the time_off_hours check below, which is the one that bites it.
    const splitsHours = /\bpayrollMetrics\s*\(|\bweeklyOvertime\s*\(/.test(s);
    const explicit = !splitsHours || cols.some(c => !/\*/.test(c) && /\bhaul_type\b/.test(c));
    assert(splitsHours ? `  ${rel} passes haul_type through to payrollMetrics`
                       : `  ${rel} splits no hours, so needs no haul columns`,
      allStar || explicit,
      `column lists: ${cols.map(c => c.replace(/\s+/g, ' ').trim().slice(0, 90)).join(' || ')}`);
    // And haul_hours with it, for the same reason and with the same failure
    // mode: without it every row arrives looking un-split, so a driver who
    // hauled to the job and then worked it is reported wholly at standard
    // while the Payroll page pays part of his day at prevailing.
    const explicitHours = !splitsHours || cols.some(c => !/\*/.test(c) && /\bhaul_hours\b/.test(c));
    if (splitsHours) assert(`  ${rel} passes haul_hours through as well`,
      allStar || explicitHours,
      `column lists: ${cols.map(c => c.replace(/\s+/g, ' ').trim().slice(0, 90)).join(' || ')}`);
    // And time_off_hours, which fails the same way and costs more. Every reader
    // takes a missing value as "nobody said how long the day off was" and pays
    // it as a FULL day — that is the rule that keeps entries approved before
    // the column existed reporting what they always did. So a consumer that
    // forgets the column does not report zero and does not error: it reports a
    // crew of half days at DOUBLE the hours they are owed, and the figure looks
    // perfectly ordinary. Silence is the failure mode, which is why it is
    // checked here rather than left to a runtime assertion.
    const explicitOff = cols.some(c => !/\*/.test(c) && /\btime_off_hours\b/.test(c));
    assert(`  ${rel} passes time_off_hours through as well`,
      allStar || explicitOff,
      `column lists: ${cols.map(c => c.replace(/\s+/g, ' ').trim().slice(0, 90)).join(' || ')}`);
  }
}
assert('hours are work plus travel',
  /const h\s*=\s*work \+ travel;/.test(pm) && /const h = work \+ travel;/.test(payroll));
// Anchored on the CONDITION, not just on the two increments. Matching the
// increments alone passes even if the guard above them is deleted outright —
// checked by rewriting the condition to `if (true)`, which the loose form
// happily accepted while every hour on every job became prevailing.
// The gap is bounded (not [\s\S]*) so the match cannot wander off to a pair of
// increments somewhere else in the file — which is the whole failure mode.
// Since SFX-25 the rule is one named function in each file,
// prevailingWorkHours: a day split across jobs by the figure the server worked
// out from its cost rows (split_pw_hours, never more than the day's work), any
// other day by its own job less the off-site haul. Its result is WORK hours
// only, and the caller puts everything else of the day (h - pw) in standard,
// so travel can never be prevailing.
const PW_RULE_RE =
  /function prevailingWorkHours\(e, work\) \{\s*const s = e && e\.split_pw_hours != null \? Number\(e\.split_pw_hours\) : NaN;\s*if \(Number\.isFinite\(s\)\) return Math\.min\(Math\.max\(s, 0\), work\);\s*return e && e\.prevailing_wage === true \? work - offSiteHaulWork\(e, work\) : 0;\s*\}/;
const PW_SUM_RE = /const pw = prevailingWorkHours\(e, work\);\s*acc\.pwHours\s*\+=\s*pw;\s*acc\.stdHours\s*\+=\s*h - pw;/;
assert('travel never counts as prevailing — the prevailing job\'s travel falls to standard',
  PW_RULE_RE.test(pm) && PW_RULE_RE.test(payroll) && PW_SUM_RE.test(pm) && PW_SUM_RE.test(payroll));
// An off-site haul is standard for the same reason travel is: the prevailing
// premium is for work on the covered site, and a driver running to and from it
// never worked there. Asserted in BOTH implementations for the same reason the
// travel rule is — Mathis's payroll digest reads the fortnight from
// payroll-metrics.js while payroll.html renders it in the browser, and a rule
// that lands in only one of them gives two different answers for the same pay
// period.
//
// And only the hours he ACTUALLY hauled. A man who drives to the job, gets out
// and works it did both inside one block, and haul_type cannot say how much was
// which — payroll's split can, and lands it on the entry as haul_hours. Both
// files read that through the same named rule, so neither can move an hour the
// other keeps.
assert('the hauled hours are the ones that leave prevailing, in both implementations',
  /\? work - offSiteHaulWork\(e, work\) : 0;/.test(pm)
  && /\? work - offSiteHaulWork\(e, work\) : 0;/.test(payroll)
  && /function offSiteHaulWork\(/.test(pm)
  && /function offSiteHaulWork\(/.test(payroll));
// A day that was never split still reads as wholly hauled — exactly what
// haul_type meant on its own — so nothing approved before the column existed
// reports a different number the day it ships.
assert('an unsplit day still moves the whole day, in both implementations',
  /if \(e\.haul_hours == null\) return work;/.test(pm)
  && /if \(e\.haul_hours == null\) return work;/.test(payroll));
// A haul ON the site is ordinary covered work. Only 'off_site' may move hours
// out of prevailing — a check for a bare truthy haul_type, or one that also
// named 'on_site', would quietly underpay every driver who spent the day
// working inside the fence.
// Scoped to the ONE rule each file classifies by, not to the whole file:
// payroll.html also names both values in the approve modal's explanatory note,
// which is prose about the rule rather than the rule itself. The doc comments
// above each function say "on site" in prose too, which is why this reads the
// function BODY and not the lines around it.
const { fnSource: fnBody } = require(require('path').resolve(__dirname, 'lib/fn-source.js'));
const pmPredicate = fnBody(pm, 'offSiteHaulWork');
// payroll.html splits the same rule in two: offSiteHaulWork asks isOffSiteHaul,
// which is also what the Hours Report pill and the entry table read. Both
// halves have to be clean, so both come across.
const payrollPredicate = [fnBody(payroll, 'offSiteHaulWork'),
                          fnBody(payroll, 'isOffSiteHaul')].join('\n');
assert('each implementation classifies by a single findable predicate',
  !!pmPredicate && /offSiteHaulWork/.test(payrollPredicate) && /isOffSiteHaul/.test(payrollPredicate));
assert('an on-site haul stays prevailing — only off_site is excluded',
  !!pmPredicate && /'off_site'/.test(pmPredicate) && !/'on_site'/.test(pmPredicate)
  && /'off_site'/.test(payrollPredicate) && !/'on_site'/.test(payrollPredicate),
  `pm: ${pmPredicate} | payroll: ${payrollPredicate}`);
// The OTHER haul split, and the reason it is a second function rather than an
// argument to the first: labour-versus-driving is not rate-versus-rate. An
// on-site haul is driving that keeps its premium, so it counts here and not in
// offSiteHaulWork — a single function serving both questions would have to get
// one of them wrong. Mirrored for the same reason everything else here is: the
// Payroll page and Mathis's payroll digest read the same fortnight.
const pmTruck      = fnBody(pm, 'haulWorkHours');
const payrollTruck = fnBody(payroll, 'haulWorkHours');
assert('both implementations carry the labour/driving split too',
  !!pmTruck && !!payrollTruck);
assert('  and it counts BOTH hauls — unlike the prevailing rule above',
  !!pmTruck && /'on_site'/.test(pmTruck) && /'off_site'/.test(pmTruck)
  && /'on_site'/.test(payrollTruck) && /'off_site'/.test(payrollTruck));
assert('  reading the same haul_hours column, clamped the same way',
  !!pmTruck && /if \(e\.haul_hours == null\) return work;/.test(pmTruck)
  && /Math\.min\(Math\.max\(h, 0\), work\)/.test(pmTruck)
  && /if \(e\.haul_hours == null\) return work;/.test(payrollTruck)
  && /Math\.min\(Math\.max\(h, 0\), work\)/.test(payrollTruck));
assert('  and landing on the same field name in both',
  /acc\.truckHours \+= haulWorkHours\(e, work\);/.test(pm)
  && /acc\.truckHours \+= haulWorkHours\(e, work\);/.test(payroll));
assert('only an explicit true is prevailing, so a division without the concept is standard',
  /=== true/.test(pm) && !/prevailing_wage\s*\?/.test(pm));
assert('only submitted and approved entries carry hours',
  /COUNTED_STATUSES = new Set\(\['submitted', 'approved'\]\)/.test(pm));
assert('the two travel legs stay separate from their authoritative sum',
  /travelToSite \+= num\(e\.travel_to_site_hours\)/.test(pm)
  && /travelToShop \+= num\(e\.travel_to_shop_hours\)/.test(pm));

// The flag lives on the project blob, so the report has to look it up the same
// way the timesheet API does — same divisions, same key prefixes. Since SFX-25
// both take the one lookup in api/lib/split-prevailing.js.
const tsApi = read('api/timesheet-entries.js');
const splitPw = read('api/lib/split-prevailing.js');
assert('the report and the timesheet API share one prevailing-wage lookup',
  /const \{ attachPrevailingWage \} = require\('\.\.\/lib\/split-prevailing'\);/.test(report)
  && /const \{ attachPrevailingWage \} = require\('\.\/lib\/split-prevailing'\);/.test(tsApi)
  && !/async function attachPrevailingWage/.test(report) && !/async function attachPrevailingWage/.test(tsApi));
for (const [div, prefix] of [['turf', 'fct_project_'], ['paving', 'fct_paving_project_'], ['kiewit', 'fct_kiewit_project_'], ['mansio', 'fct_mansio_project_']]) {
  assert(`prevailing wage for ${div} reads ${prefix}<id>, as the timesheet API does`,
    new RegExp(`${div}:\\s*'${prefix}'`).test(splitPw)
    && new RegExp(`${div}:\\s*'${prefix}'`).test(tsApi));
}
assert('a missing project blob reads as not-prevailing, never as prevailing',
  /e\.prevailing_wage = key == null \? null : \(pwByKey\.get\(key\) === true\);/.test(splitPw));

assert('the pay period is the biweekly cycle anchored on the page\'s own date',
  /new Date\(Date\.UTC\(2026, 4, 10\)\)/.test(report)
  && /new Date\(2026, 4, 10\)/.test(payroll));

// ── Every division page opens on the same components ──
console.log('\n[the division pages share one dashboard layout]');

for (const [name, html] of [['tracker', tracker], ['paving', paving], ['kiewit-pinetree', kiewit],
                            ['trucking', truck], ['quarry', quarry], ['dust', dust]]) {
  assert(`${name}.html opens on the shared metric strip`,
    html.includes('home-metric-strip') && html.includes('home-metric-value'));
  assert(`  and uses the shared table for its own rows`,
    html.includes('.proj-table') || html.includes('class="proj-table"'));
}
assert('the bespoke strips those pages used to carry are gone',
  !dust.includes('dash-kpi-item') && !dust.includes('dash-inv-card')
  && !quarry.includes('id="homeLocationCards"'));

// Quarry's pit cards became the table the Analytics tab already had, and both
// mount points now run through one builder.
assert('quarry renders Performance by Location from one shared builder',
  /function renderLocationTable\(selector, byLoc\)/.test(quarry)
  && /renderLocationTable\('#homeLocationTable tbody'/.test(quarry)
  && /renderLocationTable\('#analyticsLocationTable tbody'/.test(quarry));
const homeQuarryCols = headerLabels(quarry, 'id="homeLocationTable"');
assert('and its Home table has the same eleven columns as Analytics',
  QUARRY_COLUMNS.every((c, i) => homeQuarryCols[i] === c),
  'got: ' + JSON.stringify(homeQuarryCols));

// Quarry's Needs Attention holds a sentence, not a number — the strip's value
// style is nowrap + ellipsis, so it needs the text modifier or it truncates.
assert('quarry\'s text-valued metric is allowed to wrap',
  /\.home-metric-value\.is-text/.test(quarry)
  && /class="home-metric-value is-text" id="homeKpiLow"/.test(quarry));

// Dust's customer table has to classify invoices the same way the Invoice
// Overview beneath it does, or the two disagree on the same page.
const DUST_PAGE_COLUMNS = ['Customer', 'Visits', 'Gallons', 'Hours', 'Revenue',
                           'Avg / Visit', 'Overdue', 'Unpaid', 'Paid'];
const dustPageCols = headerLabels(dust, 'const custTableHtml', 1400);
assert('dust\'s customer table carries the visit and the money owed on it',
  DUST_PAGE_COLUMNS.every((c, i) => dustPageCols[i] === c),
  'got: ' + JSON.stringify(dustPageCols));
assert('and classifies invoices with effectiveInvStatus, as the Invoice Overview does',
  /const st = effectiveInvStatus\(r\);[\s\S]{0,200}c\.overdue/.test(dust));

// ── Print + email scope ──
console.log('\n[print and email scope]');
assert('each tier prints on its own via printSection()',
  exec.includes('function printSection(sectionId)') && tiers.includes("onclick=\"printSection('tier-${o.key}')\""));
assert('the scoped print hides the other tiers',
  /body\.printing-scoped #tierSections > \.section:not\(\.print-scope\)/.test(exec));
assert('the picked print hides the tiers left unchecked',
  /body\.printing-picked #tierSections > \.section\.print-omit/.test(exec));
assert('and both drop their classes when printing ends, so the next printout is whole',
  /afterprint[\s\S]{0,400}remove\('printing-scoped'\)|remove\('printing-scoped'\)[\s\S]{0,400}afterprint/.test(exec)
  && /remove\('printing-picked'\)[\s\S]{0,300}afterprint/.test(exec));
assert('the picker, the email and the schedules read the same sections',
  /function reportSections\(\) \{\s*return Array\.from\(document\.querySelectorAll\('#tierSections > \.section'\)\);/.test(exec));
assert('and strips the per-tier PDF buttons out of the email',
  /section-action-btn'\)\.forEach\(btn => btn\.remove\(\)\)/.test(exec));
assert('the email is the print palette, ink on white, around the page\'s own styles',
  /class="exec-light"/.test(exec) && /\.exec-light \{[^}]*--bg: #fff;[^}]*--text: #111;/.test(exec));
assert('the page prints with window.print(), as every report page does',
  exec.includes('window.print();') && !/window\.open\(['"`]/.test(exec));

// ── Print legibility: nothing may print in a screen-only shade ──
console.log('\n[the PDF is ink on paper]');
const printBlock = exec.slice(exec.indexOf('@media print'), exec.indexOf('@media (max-width: 900px)'));
assert('the print block sets the page in ink on white',
  /@page \{ size: letter landscape;/.test(printBlock)
  && /:root \{[^}]*--bg: #fff;[^}]*--text: #111;[^}]*--muted: #555;/.test(printBlock));
assert('and the email\'s light palette is the print palette, colour for colour',
  (() => {
    const vars = s => (s.match(/--[a-z-]+: #[0-9a-f]+;/g) || []).join(' ');
    const root = (printBlock.match(/:root \{([^}]*)\}/) || [, ''])[1];
    const light = (exec.match(/\.exec-light \{([^}]*)\}/) || [, ''])[1];
    return vars(root) !== '' && vars(root) === vars(light);
  })());
// The Home tab's own code sets a few pale colours as literals (green, blue
// and violet text on a dark page), which vanish on white. Every one the cards
// write — rendered, with a job in every stage — has its print colour, matched
// at the start of the style attribute: a card's own border-top-color is left
// as it is, so a literal anywhere else in a style would go unprinted.
{
  const vm = require('vm');
  const ctx = vm.createContext({});
  vm.runInContext(tiers + '\nthis.cards = d => execTierCards(execTierModel(d, { year: "", part: "" }, "2026-12-09")).join("");', ctx);
  const job = (id, status) => ({ id, 'project-name': 'Job ' + id, status, 'start-date': '2026-02-01', 'end-date': '2026-06-30',
    contract: 100000, projected: 120000, bidItems: [{ quantity: '1', unit_cost: '90000' }],
    rows: [['2026-03-02', 130000, 1, 0]], invoices: [{ date: '2026-04-01', amount: '20000' }] });
  const html = ctx.cards([{ key: 'turf', name: 'Turf', color: '#22c55e',
    jobs: ['Complete', 'Substantially Complete', 'In Progress', 'Awarded'].map((st, i) => job(String(26000 + i), st)) }]);
  const styles = [...html.matchAll(/style="([^"]*)"/g)].map(m => m[1]);
  const lead = [...new Set(styles.map(st => (/^(color|--stage):(#[0-9a-f]{3,8})/i.exec(st) || [])[0]).filter(Boolean)
    .map(x => x.toLowerCase()))];
  const unInked = lead.filter(l => !printBlock.includes(`[style^="${l}"]`));
  assert('every literal colour the cards write has a print colour', lead.length >= 5 && unInked.length === 0,
    `written: ${lead.join(', ')}; without a print colour: ${unInked.join(', ')}`);
  const buried = styles.filter(st => /(^|;)\s*color:\s*#/i.test(st) && !/^color:#/i.test(st));
  assert('  and each is at the start of its style, where the print rule finds it', buried.length === 0, buried.slice(0, 3).join(' | '));
  assert('  matched at the start, not anywhere in the style', !/\[style\*="(color|--stage):/.test(printBlock));
}
assert('the page controls do not print', /header, \.action-bar, footer, \.tier-bar, \.section-action-btn,\s*\.picker-backdrop \{ display: none !important; \}/.test(printBlock));
assert('a tier keeps to one sheet where it fits', /\.tier-card \{ break-inside: avoid;/.test(printBlock));
assert('a table prints whole, not scrolled', /\.stage-table-wrap \{ overflow: visible; \}/.test(printBlock));

if (failed) {
  console.error(`\n❌ ${failed} assertion${failed === 1 ? '' : 's'} failed`);
  process.exit(1);
}
console.log('\n✅ all assertions passed');
