#!/usr/bin/env node
'use strict';
/**
 * Mathis' tab table follows the four job pages.
 *
 * Run: node scripts/test-job-page-tabs-sync.js
 *      node scripts/test-job-page-tabs-sync.js --mathis-only   (part 1 alone)
 *
 * api/lib/mathis-context.js JOB_PAGE_TABS says, for each job division and
 * each level below 3, which tabs that division's page opens, and every
 * Mathis figure is given to a level only where one of its tabs is open. A
 * table looser than a page hands out in the chat what the page hides; a
 * tighter one withholds what the page shows.
 *
 * 1. Mathis' side (server files only, always run). The table is the one the
 *    job-pages change sets out: level 1 gains the Schedule on all four pages
 *    (Kiewit's and Mansio's Construction Schedule stays level 2 and up), and
 *    Paving, Kiewit and Mansio level 1 and 2 open Analytics for Equipment
 *    Utilization and Custom Reporting only. Then what follows from it
 *    (deadlines open at level 1; contract value, purchase orders, trucking
 *    rates and machine hours still given where the pages still show them),
 *    the help texts Mathis reads out about levels, and that no Mathis code
 *    sends the pages' `costFree` flag.
 *
 * 2. The pages (skipped with --mathis-only). tracker.html, paving.html,
 *    kiewit-pinetree.html and kiewit-mansio.html, each booted in jsdom as
 *    level 1, level 2, sales, level 3 and admin: perm.visibleTabs, plus the
 *    three things the pages open beside it (Daily Entry, which the phone
 *    stylesheet forces on for all but Turf's and Paving's sales level, the
 *    Analytics items left showing, and the Bid Items view, whose button a
 *    job card draws for perm.canEdit on Turf and perm.canDeleteProject on
 *    the others), against JOB_PAGE_TABS.
 *
 *    Part 2 checks the pages as the job-pages change leaves them: level 1's
 *    Schedule tab comes with the pages' commit C3, and the Analytics items
 *    hidden below level 3 with C1. On a tree that has this table but not
 *    both of those page changes, part 2 fails, and that is what it is for:
 *    the table may not run ahead of the pages, nor fall behind them.
 */

const fs   = require('fs');
const path = require('path');

const root = (...p) => path.resolve(__dirname, '..', ...p);
const MATHIS_ONLY = process.argv.includes('--mathis-only');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail ? '\n      ' + String(detail).slice(0, 600) : ''}`); }
}
const J = x => JSON.stringify(x);
const sorted = a => [...a].sort();
const sameSet = (a, b) => J(sorted(new Set(a))) === J(sorted(new Set(b)));

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
delete process.env.ANTHROPIC_API_KEY;

// Nothing here queries a database; the driver is replaced so that loading
// the dataset modules never reaches for one.
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => () => Promise.reject(new Error('no database in this test')) },
};

const ctx  = require(root('api/lib/mathis-context.js'));
const help = require(root('api/lib/mathis-help.js'));
const data = require(root('api/lib/mathis-data'));
const auth = require(root('api/lib/auth.js'));

const DIVS = ['turf', 'paving', 'kiewit', 'mansio'];
const PAGE = { turf: 'tracker.html', paving: 'paving.html', kiewit: 'kiewit-pinetree.html', mansio: 'kiewit-mansio.html' };
// Every Analytics menu item any of the four pages has (analytics-item-<key>).
const ANALYTICS = ['equip', 'labor', 'scale', 'subcode', 'financials', 'calc', 'schedest', 'customrpt'];
const who = (divisionRoles, extra = {}) => ({
  userId: 7, username: 'u', companyCode: 'FCT', role: 'level1', divisionRoles,
  allowedDivisions: Object.keys(divisionRoles), isPlatformAdmin: false, ...extra,
});

// The table the job-pages change sets out (plan §8 C4, D7, D9, D10, Rh).
const EXPECTED = (() => {
  const pk = ['equip', 'customrpt'];
  const kiewit = {
    level1: ['info', 'schedule', 'po', 'trucking', 'docs', 'mob-entry', ...pk],
    level2: ['home', 'schedule', 'construction', 'info', 'po', 'trucking', 'docs', 'mob-entry', ...pk],
  };
  kiewit.sales = kiewit.level1;
  return {
    turf: {
      level1: ['info', 'schedule', 'po', 'procurement', 'trucking', 'docs', 'mob-entry'],
      // 'bid': the Bid Items view, cost-free at level 2 (its button, below).
      level2: ['info', 'schedule', 'po', 'procurement', 'trucking', 'docs', 'mob-entry', 'bid'],
      sales:  ['crm', 'schedule', 'construction', 'po', 'docs', 'trucking'],
    },
    paving: {
      level1: ['info', 'schedule', 'po', 'trucking', 'docs', 'mob-entry', ...pk],
      level2: ['home', 'schedule', 'info', 'po', 'trucking', 'docs', 'mob-entry', ...pk],
      sales:  ['crm', 'schedule', 'po', 'docs', 'trucking'],
    },
    kiewit,
    mansio: kiewit,
  };
})();

(async () => {
  // ══ 1. Mathis' side ════════════════════════════════════════════════════
  console.log('\n[1. Mathis: the tab table, what follows from it, and the help]');
  const T = ctx.JOB_PAGE_TABS;
  assert('the table covers exactly the four job divisions', J(Object.keys(T).sort()) === J([...DIVS].sort()), J(Object.keys(T)));
  for (const d of DIVS) {
    for (const lvl of ['level1', 'level2', 'sales']) {
      assert(`${d} ${lvl}: the table is the job pages' set`, J((T[d] || {})[lvl]) === J(EXPECTED[d][lvl]),
        `table ${J((T[d] || {})[lvl])}\n      want  ${J(EXPECTED[d][lvl])}`);
    }
  }
  for (const d of DIVS) {
    assert(`${d}: level 1 opens the Schedule (the schedule is open to level 1)`,
      (T[d].level1 || []).includes('schedule'), J(T[d].level1));
  }
  assert('  and Kiewit\'s and Mansio\'s Construction Schedule stays level 2 and up',
    ['kiewit', 'mansio'].every(d => !T[d].level1.includes('construction') && T[d].level2.includes('construction')));
  for (const d of ['paving', 'kiewit', 'mansio']) {
    for (const lvl of ['level1', 'level2']) {
      const shown = T[d][lvl].filter(t => ANALYTICS.includes(t));
      assert(`${d} ${lvl}: Analytics opens Equipment Utilization and Custom Reporting only`,
        J(shown) === J(['equip', 'customrpt']), J(shown));
    }
  }
  assert('Turf level 1 and 2 open no Analytics item and no Home',
    ['level1', 'level2'].every(l => !T.turf[l].some(t => ANALYTICS.includes(t) || t === 'home')));
  assert('(control) no level below 3 opens Cost Tracking, Financials, Infill Inventory or Suppliers anywhere',
    DIVS.every(d => Object.values(T[d]).every(set => !set.some(t => ['cost', 'financials', 'inventory', 'supplier'].includes(t)))));

  // Through the functions every dataset and digest asks.
  assert('jobTabsFor: Turf and Kiewit level 1 have the Schedule',
    ctx.jobTabsFor(who({ turf: 'level1' }), 'turf').has('schedule') && ctx.jobTabsFor(who({ kiewit: 'level1' }), 'kiewit').has('schedule'));
  assert('  a Kiewit sales grant reads as level 1, Schedule included',
    sameSet(ctx.jobTabsFor(who({ kiewit: 'sales' }), 'kiewit'), EXPECTED.kiewit.level1));
  assert('tabVisible: Paving level 1 and Kiewit level 2 are shut out of Labor Analytics, Scale of Economy and Sub Code Performance',
    ['labor', 'scale', 'subcode'].every(t => !ctx.tabVisible(who({ paving: 'level1' }), 'paving', t) && !ctx.tabVisible(who({ kiewit: 'level2' }), 'kiewit', t)
      && !ctx.tabVisible(who({ mansio: 'level2' }), 'mansio', t)));
  assert('  and keep Equipment Utilization', ctx.tabVisible(who({ paving: 'level1' }), 'paving', 'equip') && ctx.tabVisible(who({ mansio: 'level2' }), 'mansio', 'equip'));
  assert('(control) level 3 and admin open every tab',
    ctx.jobTabsFor(who({ paving: 'level3' }), 'paving') === null && ctx.jobTabsFor(who({ turf: 'admin' }), 'turf') === null
      && ctx.tabVisible(who({ kiewit: 'level3' }), 'kiewit', 'scale'));

  // Nothing Mathis gave from a tab the table no longer opens: no dataset or
  // field is tied to Labor Analytics, Scale of Economy or Sub Code
  // Performance, so taking them out of level 1's and 2's table loses nothing.
  {
    const tied = [];
    for (const [key, ds] of data.registry) {
      const tabsOfDs = ds.tabs;
      const lists = [['(dataset)', tabsOfDs], ...Object.entries(ds.fields || {}).map(([f, v]) => [f, v.tabs])];
      for (const [f, tabs] of lists) {
        const list = Array.isArray(tabs) ? tabs : (typeof tabs === 'string' ? [tabs] : []);
        if (list.some(t => ['labor', 'scale', 'subcode'].includes(t))) tied.push(`${key}.${f}`);
      }
    }
    assert('(control) no Mathis dataset or field is tied to Labor Analytics, Scale of Economy or Sub Code Performance', tied.length === 0, tied.join(', '));
  }
  // What the new pages still show below level 3, Mathis still gives.
  {
    const jobs = data.registry.get('jobs');
    const pos = data.registry.get('purchase_orders') || data.registry.get('po_lines');
    const trucks = data.registry.get('job_trucks');
    const tabsOf = (ds, f) => (ds.fields[f] && ds.fields[f].tabs != null ? ds.fields[f].tabs : ds.tabs);
    for (const d of DIVS) {
      for (const lvl of ['level1', 'level2']) {
        const a = who({ [d]: lvl });
        assert(`${d} ${lvl}: contract value is still given (Project Dashboard)`,
          !!jobs && ctx.tabVisible(a, d, tabsOf(jobs, 'contract')), jobs && J(tabsOf(jobs, 'contract')));
        assert(`${d} ${lvl}: purchase orders, unit costs included, and trucking rate and total are still given`,
          !!pos && ctx.tabVisible(a, d, pos.tabs) && !!trucks && ctx.tabVisible(a, d, tabsOf(trucks, 'rate')) && ctx.tabVisible(a, d, tabsOf(trucks, 'total')),
          J({ pos: pos && pos.tabs, rate: trucks && tabsOf(trucks, 'rate') }));
      }
    }
    const eq = data.registry.get('equipment_hours');
    const tiers = ['paving', 'kiewit', 'mansio'].flatMap(d => ['level1', 'level2'].map(l => eq.tierIn(who({ [d]: l }), d)));
    assert('Paving, Kiewit and Mansio level 1 and 2 still get machine hours, without costs',
      tiers.every(t => t === 'basic'), J(tiers));
    assert('(control) Turf level 1 and 2 do not (Turf shows Equipment Utilization at level 3)',
      ['level1', 'level2'].every(l => eq.tierIn(who({ turf: l }), 'turf') === null));
  }
  // The Schedule tab shows deadlines, so level 1 reads them now.
  {
    const dl = data.registry.get('deadlines');
    for (const d of DIVS) {
      assert(`deadlines: ${d} level 1 is let in (its Schedule tab shows them)`, !!dl.tierIn(who({ [d]: 'level1' }), d));
    }
    assert('  and a Kiewit sales grant, which the page reads as level 1', !!dl.tierIn(who({ kiewit: 'sales' }), 'kiewit'));
    assert('  so no level is told it lacks the Home or Schedule tab',
      DIVS.every(d => dl.needWords(d, who({ [d]: 'level1' })) === null), J(DIVS.map(d => dl.needWords(d, who({ [d]: 'level1' })))));
    const was = T.turf.level1;
    let words;
    try { T.turf.level1 = was.filter(t => t !== 'schedule'); words = dl.needWords('turf', who({ turf: 'level1' })); }
    finally { T.turf.level1 = was; }
    assert('  and were a level to lose it again, the words come from the table, naming that level',
      /any level but level 1/.test(words || '') && /not shown at level 1/.test(words || ''), words);
  }

  // The help Mathis reads out about levels. Since step 6.1 each level hears
  // its own: what it opens and can do, by name, and one sentence naming the
  // level for what it cannot, with no button or menu path.
  {
    const L = (d, lvl) => who({ [d]: lvl }, { role: lvl });
    const text = (d, lvl, t) => (help.helpFor(L(d, lvl), d, t) || { text: '' }).text;
    const lists3 = text('turf', 'level3', 'lists_and_rates');
    assert('lists_and_rates: level 3 hears of "Manage Lists", from the Admin ▾ menu and from Daily Tracking',
      /"Manage Lists": from the Admin ▾ menu in the tab bar, or its button in a job's Daily Tracking/.test(lists3), lists3);
    for (const lvl of ['level1', 'level2']) {
      const lists = text('turf', lvl, 'lists_and_rates');
      assert(`  and ${lvl} hears that editing the lists takes level 3 or admin, with neither way in named`,
        !/Manage Lists|Admin ▾/.test(lists) && /takes level 3 or admin in Turf Management/.test(lists), lists);
    }
    assert('  never again "the Admin menu is hidden, so level 1 or 2 cannot reach this modal" while Daily Tracking still had a way in',
      DIVS.every(d => ['level1', 'level2', 'level3'].every(l => !/Admin menu is hidden below level ?3, so a level ?1 or level ?2 user cannot reach this modal/.test(text(d, l, 'lists_and_rates')))));

    for (const d of DIVS) {
      const name = ctx.JOB_PAGE_NAME[d];
      const dt = text(d, 'level1', 'daily_tracking');
      assert(`daily_tracking (${d}): level 1 opens Daily Tracking; its rates and costs take level 3`,
        /use its "Daily Tracking →" button/.test(dt) && /Your level can open a job's Daily Tracking and read its rows/.test(dt)
          && new RegExp(`Pay rates, unit costs and what each row cost take level 3 or admin in ${name}`).test(dt)
          && !/Daily Tracking view itself needs level ?3/.test(dt), dt);
      for (const lvl of ['level1', 'level2']) {
        const al = text(d, lvl, 'access_levels');
        const opens = (al.match(/Your level opens ([^.]*)\./) || ['', ''])[1];
        const named = Object.keys(ctx.TAB_LABEL).filter(t => opens.includes(`the ${ctx.TAB_LABEL[t]} tab`));
        const want = T[d][lvl].filter(t => help.CONTROLS['tab.' + t] && t !== 'supplier');
        assert(`access_levels (${d} ${lvl}): the tabs it says this level opens are exactly the table's`, sameSet(named, want),
          `said ${J(sorted(named))}, table ${J(sorted(want))}`);
        assert(`  and the Schedule among them exactly as the table opens it`, /the Schedule tab/.test(opens) === T[d][lvl].includes('schedule') && T[d].level1.includes('schedule'), opens);
        assert('  and contract value, invoices and retention are said to stay visible below level 3, job costs not',
          /Contract value, invoices and retention stay visible to your level/.test(al) && /Below level 3 no job page shows what a job costs/.test(al), al.slice(0, 600));
        assert('  and level 2 is not said to "add the Schedule"', !/level ?2 adds the Schedule/.test(al));
      }
    }
    const turfDT = text('turf', 'level2', 'daily_tracking');
    assert('Turf level 2: opens Bid Items without prices; quantities, dates, Plan / Day and change orders editable; pricing level 3',
      /"Bid Items →" on the same card opens the job's bid/.test(turfDT)
        && /In Bid Items your level sees no prices, budgets or cost totals, and can still change quantities, start and target dates, "Plan \/ Day" and change orders/.test(turfDT)
        && /pricing a line, and removing a line that has a price, take level 3 or admin in Turf Management/.test(turfDT), turfDT);
    assert('  and Turf level 1 is told a bid takes level 2', /Opening a job's bid takes level 2 or above in Turf Management/.test(text('turf', 'level1', 'daily_tracking')));
    for (const d of ['paving', 'kiewit', 'mansio']) {
      for (const lvl of ['level1', 'level2']) {
        const al = text(d, lvl, 'access_levels');
        const names = EXPECTED[d][lvl].filter(t => ANALYTICS.includes(t)).map(t => ctx.TAB_LABEL[t]);
        assert(`${d} ${lvl}: the help names the Analytics items level 1 and 2 open, and no other`,
          names.length === 2 && names.every(n => al.includes(n)) && !/Labor Analytics|Scale of Economy|Sub Code Performance|Financials/.test(al)
            && /machine hours but no costs/.test(al), al);
        const dt = text(d, lvl, 'daily_tracking');
        assert(`  daily_tracking: Bid Items and Daily Production Rate take level 3 or admin, neither button named`,
          /Opening a job's bid takes level 3 or admin/.test(dt) && /Opening a job's daily production rate takes level 3 or admin/.test(dt)
            && !/Bid Items →|Daily Production Rate →/.test(dt), dt);
      }
      assert(`  ${d}: the Home tab without job costs at level 2`, /The Home tab shows no job costs at your level/.test(text(d, 'level2', 'access_levels')));
      assert(`  ${d}: level 3 hears of both buttons`, /"Bid Items →"/.test(text(d, 'level3', 'daily_tracking')) && /"Daily Production Rate →"/.test(text(d, 'level3', 'daily_tracking')));
    }
    assert('Kiewit and Mansio: the Construction Schedule is level 2, not level 1',
      ['kiewit', 'mansio'].every(d => new RegExp(`The construction schedule takes level 2 or above in ${ctx.JOB_PAGE_NAME[d]}`).test(text(d, 'level1', 'access_levels'))
        && /the Construction Schedule tab/.test(text(d, 'level2', 'access_levels'))));
  }

  // Mathis writes run the pages' own handlers and never claim to be a
  // cost-free page: with the flag the server keeps stored prices as they
  // are, so a priced change sent with it would be quietly undone.
  {
    const strip = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
    const files = [];
    const walk = dir => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.js$/.test(e.name)) files.push(p);
      }
    };
    walk(root('api/lib/mathis-actions'));
    walk(root('api/lib/mathis-data'));
    for (const f of fs.readdirSync(root('api/lib'))) if (/^mathis.*\.js$/.test(f)) files.push(root('api/lib', f));
    for (const f of fs.readdirSync(root('api/ai'))) if (/^mathis.*\.js$/.test(f)) files.push(root('api/ai', f));
    const sending = files.filter(f => /costFree/.test(strip(fs.readFileSync(f, 'utf8'))));
    assert(`(control) no Mathis module sends costFree (${files.length} files read)`, files.length > 10 && sending.length === 0,
      sending.map(f => path.relative(root(), f)).join(', '));
    const inv = fs.readFileSync(root('api/lib/mathis-actions/invoke.js'), 'utf8');
    assert('  and the action layer says so, where it runs the pages\' handlers',
      /never a second write path/.test(inv) && /never sends `costFree`/.test(inv));
    // Level 1 opens the Schedule tab on all four job pages (to look at): no
    // Mathis file, its comments included, says level 1 has none.
    const flat = f => fs.readFileSync(f, 'utf8').replace(/\n\s*(?:\/\/|\*)\s?/g, ' ');
    const staleRe = /Schedule tab \(level 2 up|level ?1 (?:has|gets|sees) (?:none\b|no Schedule)/i;
    const stale = files.filter(f => staleRe.test(flat(f)));
    assert('no Mathis file says level 1 has no Schedule tab, in its words or its comments', stale.length === 0,
      stale.map(f => path.relative(root(), f) + ': ' + flat(f).match(staleRe)[0]).join(', '));
    assert('  (control) the old words are caught across a comment\'s lines',
      staleRe.test('  // The Schedule tab (level 2 up; Turf\'s, Paving\'s and Kiewit\'s level 1 has\n  // none) shows'.replace(/\n\s*(?:\/\/|\*)\s?/g, ' ')));
  }

  // ══ 2. The pages ═══════════════════════════════════════════════════════
  if (MATHIS_ONLY) {
    console.log('\n[2. the pages] skipped (--mathis-only)');
  } else {
    console.log('\n[2. the pages, booted as each level, against the table]');
    const { JSDOM, VirtualConsole } = require('jsdom');
    // A page left running after its window closes (a heartbeat, a poll) can
    // throw into the void. Those are the page's own timers, not this test.
    let strays = 0;
    process.on('unhandledRejection', e => { if (/datawatch\.app/.test(String(e && e.stack))) strays++; else { console.error(e); process.exit(1); } });
    process.on('uncaughtException', e => { if (/datawatch\.app/.test(String(e && e.stack))) strays++; else { console.error(e); process.exit(1); } });

    const boot = (file, user, division) => {
      const html = fs.readFileSync(root(file), 'utf8');
      const errors = [];
      const vc = new VirtualConsole();
      vc.on('jsdomError', e => { if (!/Not implemented/i.test(e.message || '')) errors.push(e.message); });
      const dom = new JSDOM(html, {
        runScripts: 'dangerously',
        url: 'https://datawatch.app/' + file,
        virtualConsole: vc,
        beforeParse(w) {
          w.localStorage.setItem('fct_token', 'harness');
          w.localStorage.setItem('fct_user', JSON.stringify(user));
          w.localStorage.setItem('fct_division', division);
          w.fetch = () => Promise.resolve({
            ok: true, status: 200,
            json: async () => ({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] }),
            text: async () => '',
          });
          w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
          w.scrollTo = () => {};
          w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
          w.HTMLCanvasElement.prototype.getContext = () => null;
        },
      });
      return { dom, errors };
    };
    const shownStyle = el => Boolean(el) && el.style.display !== 'none';
    // What a page opens to the level it was booted as, in the table's terms.
    const pageTabs = w => {
      const doc = w.document;
      const vt = w.eval('perm.visibleTabs ? [...perm.visibleTabs] : null');
      if (vt === null) return null;
      const out = new Set(vt);
      const mob = doc.querySelector('.tab-btn[data-tab="mob-entry"]');
      if (mob && mob.style.getPropertyPriority('display') !== 'important') out.add('mob-entry');
      const wrap = doc.querySelector('.analytics-dropdown-wrap');
      if (shownStyle(wrap)) {
        for (const t of ANALYTICS) if (shownStyle(doc.getElementById('analytics-item-' + t))) out.add(t);
      }
      // The Bid Items view: its button on a job card, behind the gate pinned below.
      if (w.eval(BID_GATE[w.location.pathname.slice(1)])) out.add('bid');
      return [...out];
    };
    // Every tab the page has, in Mathis' tab names: its tab buttons, the
    // dropdown items, and the Bid Items view.
    const pageHasTabs = w => {
      const doc = w.document;
      const out = new Set([...doc.querySelectorAll('.tab-btn[data-tab]')].map(b => b.dataset.tab));
      for (const el of doc.querySelectorAll('[id^="analytics-item-"], [id^="schedules-item-"], [id^="admin-item-"]')) {
        out.add(el.id.replace(/^(analytics|schedules|admin)-item-/, ''));
      }
      out.add('bid');
      return [...out].filter(t => Object.prototype.hasOwnProperty.call(ctx.TAB_LABEL, t));
    };
    // A job card draws "Bid Items →" behind this flag, and nothing else opens
    // the view (openBidView's other caller lands a copied bid back in it).
    const BID_GATE = { 'tracker.html': 'perm.canEdit', 'paving.html': 'perm.canDeleteProject',
      'kiewit-pinetree.html': 'perm.canDeleteProject', 'kiewit-mansio.html': 'perm.canDeleteProject' };
    for (const d of DIVS) {
      const src = fs.readFileSync(root(PAGE[d]), 'utf8');
      const buttons = src.split('\n').filter(l => /openBidView\(/.test(l) && /Bid Items &#8594;/.test(l));
      assert(`${PAGE[d]}: its one Bid Items button is drawn behind ${BID_GATE[PAGE[d]]}`,
        buttons.length === 1 && buttons[0].trim().startsWith('${' + BID_GATE[PAGE[d]] + ' ?'), buttons.map(l => l.trim().slice(0, 80)).join(' | '));
    }

    for (const d of DIVS) {
      const levels = ['level1', 'level2', 'sales', 'level3', 'admin'];
      for (const lvl of levels) {
        const user = { userId: 5, username: 'val', companyCode: 'FCT', role: lvl, isPlatformAdmin: false,
          divisionRoles: { [d]: lvl }, allowedDivisions: [d] };
        const r = boot(PAGE[d], user, d);
        let got, flags, hasTabs;
        try {
          got = pageTabs(r.dom.window);
          // The page's level flags, and every tab the page has (6.1: the help's
          // needs are held to them).
          flags = Object.fromEntries(Object.entries(help.PERM_FOR_NEED).map(([need, expr]) => [need, Boolean(r.dom.window.eval(expr))]));
          hasTabs = pageHasTabs(r.dom.window);
        }
        catch (e) { got = undefined; r.errors.push(e.message); }
        r.dom.window.close();
        const want = ctx.jobTabsFor(user, d);
        const tag = `${PAGE[d]} as ${lvl}`;
        if (got === undefined) { assert(`${tag}: the page booted and drew its perm`, false, r.errors.slice(0, 3).join(' | ')); continue; }
        if (lvl === 'level3' || lvl === 'admin') {
          assert(`(control) ${tag}: every tab, on the page and in the table`, got === null && want === null, J({ got, want: want && [...want] }));
        }
        // Help (6.1): each level need is the page's own flag, and each tab
        // need is what the page opens, at this level, on every page.
        {
          const off = Object.keys(flags || {}).filter(need => help.needMet(user, d, need) !== flags[need]);
          assert(`${tag}: the help's level needs are the page's flags (${Object.values(help.PERM_FOR_NEED).join(', ')})`, off.length === 0,
            off.map(n => `${n}: page ${flags[n]}, needMet ${help.needMet(user, d, n)}`).join('; '));
          const opens = got === null ? help.PAGE_TABS[d] : got;
          const tabsOff = help.PAGE_TABS[d].filter(t => help.needMet(user, d, `tab:${t}`) !== opens.includes(t));
          assert(`  ${tag}: the help's tab needs are what the page opens`, tabsOff.length === 0, tabsOff.join(', '));
          if (lvl === 'admin') {
            assert(`  ${PAGE[d]}: the help's list of its tabs is the page's own`, sameSet(hasTabs, help.PAGE_TABS[d]),
              `page only ${J(hasTabs.filter(t => !help.PAGE_TABS[d].includes(t)))}, help only ${J(help.PAGE_TABS[d].filter(t => !hasTabs.includes(t)))}`);
          }
        }
        if (lvl === 'level3' || lvl === 'admin') continue;
        const w = want ? [...want] : null;
        assert(`${tag}: the page opens exactly what the table gives`, !!w && sameSet(got, w),
          `page only:  ${J(got.filter(t => !w.includes(t)))}\n      table only: ${J((w || []).filter(t => !got.includes(t)))}`);
        if (lvl === 'level1' || (lvl === 'sales' && (d === 'kiewit' || d === 'mansio'))) {
          assert(`  ${tag}: the Schedule is on the page`, got.includes('schedule'), J(got));
        }
        assert(`  ${tag}: the Bid Items view is ${lvl === 'level2' && d === 'turf' ? 'open (cost-free)' : 'shut'}`,
          got.includes('bid') === (lvl === 'level2' && d === 'turf'), J(got));
        if (d !== 'turf' && (lvl === 'level1' || lvl === 'level2')) {
          const items = got.filter(t => ANALYTICS.includes(t));
          assert(`  ${tag}: Analytics shows Equipment Utilization and Custom Reporting only`, J(sorted(items)) === J(['customrpt', 'equip']), J(items));
        }
      }
    }
    if (strays) console.log(`  (${strays} error(s) from page timers after their windows closed, ignored)`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(err => { console.error(err); process.exit(1); });
