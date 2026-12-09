'use strict';

/**
 * Executive report — the section picker behind "Generate Report (PDF)" and
 * "Email Report".
 *
 * Neither button acts straight away: each opens a checklist of the five
 * tiers the report draws (Completed, In Progress, Awarded, Cost Booked,
 * Invoiced vs Cost), every one checked, so a tier that isn't wanted can be
 * dropped first. This test loads executive.html in jsdom against a stubbed
 * /api/executive/report, works the picker, and asserts what decides what
 * actually lands in the PDF or the email:
 *
 *   · the default is the whole report — every box checked, every tier in
 *   · the tiers left unchecked are the ones marked .print-omit, and the
 *     scope classes are gone again once the print dialog closes
 *   · a tier's own PDF button still prints that tier alone
 *   · the email is handed the tiers checked, and says it is part of the report
 *
 * The hiding itself is CSS, which jsdom does not apply, so the @media print
 * rules that consume those classes are checked as text.
 *
 * jsdom loads no external script here, so executive-tiers.js — which draws
 * the cards — is put into the page in place of its <script src>.
 *
 * Run: node scripts/test-executive-pdf-sections.js   (needs jsdom: npm i --no-save jsdom)
 */

const fs   = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT      = path.join(__dirname, '..');
const RAW_HTML  = fs.readFileSync(path.join(ROOT, 'executive.html'), 'utf8');
const TIERS_JS  = fs.readFileSync(path.join(ROOT, 'executive-tiers.js'), 'utf8');
const TIERS_TAG = '<script src="executive-tiers.js"></script>';
if (!RAW_HTML.includes(TIERS_TAG)) throw new Error('executive.html no longer loads executive-tiers.js as expected');
if (/<\/script/i.test(TIERS_JS)) throw new Error('executive-tiers.js cannot be inlined: it contains a closing script tag');
// A function, so a `$` in the script is never read as a replacement pattern.
const HTML = RAW_HTML.replace(TIERS_TAG, () => `<script>\n${TIERS_JS}\n</script>`);

// ── Fixture ────────────────────────────────────────────────────────────────
// What /api/executive/report sends: every division that runs jobs, a job in
// each stage, with a day's cost and an invoice. Stand-in figures.
const REPORT = {
  ok: true,
  generatedAt: '2026-08-24T12:00:00Z',
  divisions: [['turf', 'Turf Management', '#22c55e'], ['paving', 'Paving', '#60a5fa'], ['kiewit', 'Kiewit Pinetree', '#FDB913']]
    .map(([key, name, color], di) => ({
      key, name, color,
      left: { hidden: 0, early: 0, cutoff: '25019' },
      jobs: ['Complete', 'In Progress', 'Awarded'].map((status, si) => ({
        id: String(26000 + si), 'project-name': `Job ${si}`, status,
        'start-date': '2026-02-01', 'end-date': status === 'Complete' ? '2026-06-30' : '',
        contract: 100000 * (si + 1), projected: 80000 * (si + 1),
        bidItems: [{ quantity: '1', unit_cost: String(80000 * (si + 1)) }],
        rows: [['2026-03-02', 1000 * (di + 1), 2, 0], ['2026-03-03', 500, 1, 1]],
        invoices: [{ date: '2026-04-01', amount: String(20000 * (si + 1)) }],
      })),
    })),
};

const SECTION_NAMES = ['Completed', 'In Progress', 'Awarded', 'Cost Booked', 'Invoiced vs Cost'];
const SECTION_IDS   = ['tier-completed', 'tier-in_progress', 'tier-awarded', 'tier-cost_booked', 'tier-invoiced_vs_cost'];

// ── Harness ────────────────────────────────────────────────────────────────
let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}: ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`);
}
function checkIncludes(label, haystack, needle) {
  const ok = String(haystack).includes(needle);
  if (!ok) failures++;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${ok ? '' : `: missing ${JSON.stringify(needle)}`}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// `report: null` holds the fetch open, so the page stays on its loading state.
// `kept` is what an earlier visit left in fct_exec_period.
function loadPage(report, kept) {
  return new JSDOM(HTML, {
    runScripts: 'dangerously',
    url: 'https://example.test/executive.html',
    pretendToBeVisual: true,
    resources: undefined,          // nothing external: the email module is stubbed below
    beforeParse(win) {
      win.localStorage.setItem('fct_token', 'test-token');
      win.localStorage.setItem('fct_user', JSON.stringify({
        userId: 1, username: 'tester', isPlatformAdmin: true, divisionRoles: { executive: 'admin' },
      }));
      if (kept !== undefined) win.localStorage.setItem('fct_exec_period', kept);
      win.fetch = async url => {
        if (!String(url).includes('/api/executive/report')) throw new Error('unexpected fetch ' + url);
        if (!report) return new Promise(() => {});   // never resolves
        return { ok: true, status: 200, json: async () => report, text: async () => '' };
      };
      win.__alerts = [];
      win.alert = msg => win.__alerts.push(String(msg));
      // jsdom implements no matchMedia; the print-scope cleanup listens on it
      // for the browsers that don't fire afterprint.
      win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      // window.print() would block; record the call and what the DOM looked
      // like at the moment it fired — that is what the browser would render.
      win.__prints = [];
      win.print = () => win.__prints.push({
        bodyClass:  win.document.body.className,
        omitted:    [...win.document.querySelectorAll('.print-omit')].map(e => e.dataset.sectionName),
        scoped:     [...win.document.querySelectorAll('.print-scope')].map(e => e.dataset.sectionName),
        // Marked, and on the page: a mark on a card no longer drawn hides nothing.
        live:       [...win.document.querySelectorAll('#tierSections > .section.print-omit, #tierSections > .section.print-scope')].length,
        pickerOpen: Boolean(win.document.getElementById('pdfPicker')),
      });
      // report-email.js is the email modal; what the picker hands it is the point.
      win.__emails = [];
      win.openReportEmailModal = opts => win.__emails.push(opts);
      const errs = [];
      win.__errors = errs;
      win.addEventListener('error', e => errs.push(e.message || String(e.error)));
    },
  });
}

const openPicker = doc => {
  doc.querySelector('.action-btns .btn.primary').click();
  return doc.getElementById('pdfPicker');
};
const boxesOf = doc => [...doc.querySelectorAll('#pdfPicker .picker-list input')];
// jsdom does not fire change from a programmatic .checked assignment.
const toggle = box => { box.checked = !box.checked; box.dispatchEvent(new box.ownerDocument.defaultView.Event('change')); };

async function main() {
  const dom = loadPage(REPORT);
  const win = dom.window;
  const doc = win.document;
  // Every year, whatever a previous visit kept.
  win.localStorage.removeItem('fct_exec_period');

  for (let i = 0; i < 80 && !doc.querySelector('#tierSections .section'); i++) await sleep(25);

  console.log('\n[the report renders]');
  check('no uncaught script errors on load', (win.__errors || []).filter(Boolean), []);
  const sections = [...doc.querySelectorAll('#tierSections > .section')];
  check('every tier is named on its section', sections.map(s => s.dataset.sectionName), SECTION_NAMES);
  check('… and has its id', sections.map(s => s.id), SECTION_IDS);
  check('each tier has a row a division',
    sections.map(s => [...s.querySelectorAll('tr.tier-row')].map(r => r.dataset.division).join()),
    SECTION_NAMES.map(() => 'turf,paving,kiewit'));

  // ── The picker itself ──
  console.log('\n[the button opens a section picker, everything included]');
  check('the button opens the picker rather than printing',
    RAW_HTML.includes('class="btn primary" onclick="openReportPicker()"'), true);
  const picker = openPicker(doc);
  check('the picker opens', Boolean(picker), true);
  check('it is the PDF\'s', doc.getElementById('pickerTitle').textContent, 'Generate Report');
  check('nothing has printed yet', win.__prints.length, 0);

  const rows = [...doc.querySelectorAll('#pdfPicker .picker-row')];
  check('one row per tier', rows.map(r => r.querySelector('.picker-name').textContent.trim()), SECTION_NAMES);
  check('every box is checked by default', boxesOf(doc).every(b => b.checked), true);
  check('the count says so', doc.getElementById('pickerCount').textContent, '5 of 5 sections included');
  check('a row carries the tier\'s period and what it counts by',
    rows.map(r => r.querySelector('.picker-meta').textContent.trim()),
    ['All years · by year finished', 'All years · by year started', 'All years · by scheduled start',
     'All years · by year of entry', 'All years · by year of invoice']);
  check('… and the tier\'s colour, the card\'s own',
    rows.map(r => r.querySelector('.picker-dot').getAttribute('style')),
    ['#60a5fa', 'var(--green)', '#86efac', '#a78bfa', '#38bdf8'].map(c => `background: ${c};`));

  // The top stripe is the tier's colour, as on the Home tab: .tier-card draws
  // it from --stage, and nothing on a card sets it to anything else — In
  // Progress, in a theme colour, was grey.
  const stripeRule = (RAW_HTML.match(/\.tier-card\s*\{[^}]*\}/) || [''])[0];
  checkIncludes('a card\'s top stripe is drawn from its --stage', stripeRule, 'border-top: 2px solid var(--stage, var(--border));');
  check('… and no card sets it to another colour',
    sections.map(s => {
      const st = s.getAttribute('style') || '';
      const stage = (st.match(/--stage\s*:\s*([^;]+)/) || [])[1];
      const top   = (st.match(/border-top-color\s*:\s*([^;]+)/) || [])[1];
      return top === undefined || top.trim() === (stage || '').trim();
    }), [true, true, true, true, true]);
  check('a second click does not stack a second picker',
    (openPicker(doc), doc.querySelectorAll('#pdfPicker').length), 1);

  // ── Unchecking drops exactly those sections ──
  console.log('\n[unchecking a tier drops it from the printout]');
  const boxes = boxesOf(doc);
  toggle(boxes[1]);   // In Progress
  toggle(boxes[3]);   // Cost Booked
  check('the count follows', doc.getElementById('pickerCount').textContent, '3 of 5 sections included');
  check('the unchecked row reads as off', rows[1].classList.contains('off'), true);
  check('a checked row does not', rows[0].classList.contains('off'), false);

  doc.getElementById('pickerGo').click();
  check('printed once', win.__prints.length, 1);
  const run = win.__prints[0];
  check('the picker is gone before the print dialog opens', run.pickerOpen, false);
  checkIncludes('the body is scoped for print', run.bodyClass, 'printing-picked');
  check('exactly the unchecked tiers are omitted', run.omitted, ['In Progress', 'Cost Booked']);
  check('… and they are the cards on the page', run.live, 2);

  console.log('\n[the scope does not survive the print dialog]');
  win.dispatchEvent(new win.Event('afterprint'));
  check('body class cleared', doc.body.className.trim(), '');
  check('.print-omit cleared', doc.querySelectorAll('.print-omit').length, 0);

  // ── The default path is untouched ──
  console.log('\n[the whole report still prints as the whole report]');
  openPicker(doc);
  doc.getElementById('pickerGo').click();
  const full = win.__prints[1];
  check('printed again', win.__prints.length, 2);
  check('no scoping when every tier is included',
    [full.bodyClass.trim(), full.omitted.length, full.scoped.length], ['', 0, 0]);

  // ── Select all / clear all ──
  console.log('\n[select all / clear all]');
  openPicker(doc);
  doc.getElementById('pickerNone').click();
  check('clear all unchecks everything', boxesOf(doc).some(b => b.checked), false);
  check('and disables Generate', doc.getElementById('pickerGo').disabled, true);
  check('the count reads zero', doc.getElementById('pickerCount').textContent, '0 of 5 sections included');
  doc.getElementById('pickerGo').click();
  check('an empty report cannot be generated', win.__prints.length, 2);
  doc.getElementById('pickerAll').click();
  check('select all re-checks everything', boxesOf(doc).every(b => b.checked), true);
  check('and re-enables Generate', doc.getElementById('pickerGo').disabled, false);

  // ── Backing out ──
  console.log('\n[backing out]');
  doc.getElementById('pickerCancel').click();
  check('cancel closes the picker', doc.getElementById('pdfPicker'), null);
  check('and prints nothing', win.__prints.length, 2);
  openPicker(doc);
  doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape' }));
  check('escape closes the picker', doc.getElementById('pdfPicker'), null);
  openPicker(doc);
  doc.getElementById('pickerClose').click();
  check('the × closes the picker', doc.getElementById('pdfPicker'), null);
  openPicker(doc);
  doc.getElementById('pdfPicker').dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
  check('a click on the dim backdrop closes it', doc.getElementById('pdfPicker'), null);

  console.log('\n[the choice starts over each time]');
  openPicker(doc);
  const reopened = boxesOf(doc);
  toggle(reopened[0]);
  doc.getElementById('pickerCancel').click();
  openPicker(doc);
  check('a reopened picker is back to the whole report',
    boxesOf(doc).every(b => b.checked), true);
  doc.getElementById('pickerCancel').click();

  // ── A period changed behind the picker ──
  // The keyboard still reaches the period bar under the backdrop; choosing a
  // year draws every card again. What was ticked is still what prints.
  console.log('\n[a period changed while the picker is open]');
  openPicker(doc);
  toggle(boxesOf(doc)[2]);   // Awarded
  const before = doc.getElementById('tier-completed');
  win.setHomePeriod('2026');
  check('the cards were drawn again', doc.getElementById('tier-completed') !== before, true);
  check('… for the year chosen', doc.querySelector('#tier-completed .tier-period').textContent, '2026');
  doc.getElementById('pickerGo').click();
  const moved = win.__prints[2];
  check('only the unchecked tier is omitted', moved.omitted, ['Awarded']);
  check('… on the cards now on the page', moved.live, 1);
  win.dispatchEvent(new win.Event('afterprint'));
  check('and the marks go after the dialog', doc.querySelectorAll('.print-omit').length, 0);
  win.setHomePeriod('');

  // ── The per-tier button still prints one section ──
  console.log('\n[a tier\'s own PDF button prints that tier alone]');
  doc.querySelector('#tier-in_progress .section-action-btn').click();
  const one = win.__prints[3];
  checkIncludes('the body is scoped to one section', one.bodyClass, 'printing-scoped');
  check('… that tier\'s', one.scoped, ['In Progress']);
  check('… on the page', one.live, 1);
  win.dispatchEvent(new win.Event('afterprint'));
  check('the scope goes after the dialog',
    [doc.body.className.trim(), doc.querySelectorAll('.print-scope').length], ['', 0]);

  // ── The email gets the tiers checked ──
  console.log('\n[Email Report: the same checklist, handed to the email]');
  doc.querySelector('.action-btns .btn:not(.primary)').click();
  check('the email button opens the picker', Boolean(doc.getElementById('pdfPicker')), true);
  check('… as the email\'s', doc.getElementById('pickerTitle').textContent, 'Email Report');
  toggle(boxesOf(doc)[2]);   // Awarded
  doc.getElementById('pickerGo').click();
  check('the email modal opened once', win.__emails.length, 1);
  check('nothing printed', win.__prints.length, 4);
  const mail = win.__emails[0] || {};
  const today = new Date().toLocaleDateString();
  check('the subject says it is part of the report', mail.defaultSubject, `Executive Report (4 of 5 sections) — ${today}`);
  const body = typeof mail.getHTML === 'function' ? mail.getHTML() : '';
  check('the body holds the tiers checked, in order',
    SECTION_IDS.filter(id => body.includes(`id="${id}"`)), SECTION_IDS.filter(id => id !== 'tier-awarded'));
  checkIncludes('… names them', body, 'Sections included: Completed · In Progress · Cost Booked · Invoiced vs Cost');
  checkIncludes('… and the period', body, 'Period: All years');
  check('… without the page\'s PDF buttons', [body.includes('class="btn section-action-btn"'), body.includes('printSection(')], [false, false]);
  checkIncludes('… in ink on white', body, 'class="exec-light"');

  // Read on white, with or without its <style>: every colour the body sets
  // on a figure, a cell or a card, resolved as a mail client would (a theme
  // variable through the .exec-light palette, --stage through its card),
  // is at least 4.5:1 on white. Sent without its PDF, the body IS the report.
  const light = Object.fromEntries([...((RAW_HTML.match(/\.exec-light\s*\{([^}]*)\}/) || [])[1] || '')
    .matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
  const mailDoc = new JSDOM(body).window.document;
  const styleOf = (node, prop) => ((node.getAttribute('style') || '')
    .match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`)) || [])[1];
  const resolve = (node, c) => {
    for (let i = 0; i < 4 && c && /^var\(/.test(c.trim()); i++) {
      const name = c.trim().slice(4, -1).split(',')[0].trim();
      if (name === '--stage') { const card = node.closest('.tier-card'); c = card && styleOf(card, '--stage'); node = card || node; }
      else c = light[name];
    }
    return c && c.trim();
  };
  const contrast = hex => {
    const h = hex.replace('#', '');
    const v = (h.length === 3 ? h.split('').map(x => x + x).join('') : h.slice(0, 6)).match(/../g)
      .map(x => parseInt(x, 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 1.05 / (0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2] + 0.05);
  };
  const faintIn = html => [...new JSDOM(html).window.document.querySelectorAll('.tier-card [style], .tier-card')]
    .map(node => ({ node, c: styleOf(node, 'color') }))
    .filter(x => x.c)
    .map(x => ({ ...x, hex: resolve(x.node, x.c) }))
    .filter(x => !/^#[0-9a-f]{3,8}$/i.test(x.hex || '') || contrast(x.hex) < 4.5)
    .map(x => `${x.node.closest('.tier-card').dataset.sectionName} · ${x.node.textContent.trim()} = ${x.c}${x.hex && x.hex !== x.c ? ` → ${x.hex}` : ''}`);
  check('… with every colour on it at least 4.5:1 on white', faintIn(body), []);
  check('… the headline figure a card colours by its tier, as a literal for clients that read no variables',
    ['tier-cost_booked', 'tier-invoiced_vs_cost'].map(id => mailDoc.querySelector(`#${id} .home-metric-value`).getAttribute('style')),
    ['color:#6d28d9', 'color:#0369a1']);
  const printInk = [...RAW_HTML.slice(RAW_HTML.indexOf('@media print'), RAW_HTML.indexOf('@media (max-width: 900px)'))
    .matchAll(/\[style\^="(?:color|--stage):(#[0-9a-f]+)"\]\s*\{\s*(?:color|--stage):\s*(#[0-9a-f]+)/gi)]
    .map(m => [m[1].toLowerCase(), m[2].toLowerCase()]);
  const emailInk = win.eval('EMAIL_INK');
  check('… in the printout\'s own ink',
    [...new Set(printInk.map(p => p.join('→')))].filter(p => emailInk[p.split('→')[0]] !== p.split('→')[1]), []);

  const summary = typeof mail.getSummary === 'function' ? mail.getSummary() : [];
  check('the summary is the checked tiers\' headline figures',
    [...new Set(summary.map(s => s.label.split(' · ')[0]))], ['Completed', 'In Progress', 'Cost Booked', 'Invoiced vs Cost']);
  // Their figures, worked out from the fixture: every division's, as the
  // strips print them. Contract 100k / 200k a job by stage, three divisions;
  // projected cost 80k / 160k; cost booked 3 × (1,500 + 2,500 + 3,500); 120k
  // invoiced a division.
  check('… every division\'s, as the strips print them',
    summary.map(s => `${s.label} = ${s.value}`),
    ['Completed · Contract Value = $300,000', 'Completed · Gross Profit = $60,000',
     'In Progress · Contract Value = $600,000', 'In Progress · Projected Profit = $120,000',
     'Cost Booked = $22,500', 'Invoiced vs Cost · Invoiced = $360,000', 'Invoiced vs Cost · Invoiced Less Cost = $337,500']);

  doc.querySelector('.action-btns .btn:not(.primary)').click();
  doc.getElementById('pickerGo').click();
  const whole = win.__emails[1] || {};
  check('the whole report, emailed, says no "of"', whole.defaultSubject, `Executive Report — ${today}`);
  check('… and lists no sections', String(whole.getHTML && whole.getHTML()).includes('Sections included'), false);
  check('… and every tier in it reads on white, Awarded\'s too', faintIn(String(whole.getHTML && whole.getHTML())), []);

  // ── The period is kept for the next visit ──
  console.log('\n[the period chosen is the one the page opens on next time]');
  win.setHomePeriod('2026', 'Q1');
  const kept = win.localStorage.getItem('fct_exec_period');
  check('choosing a period keeps it', JSON.parse(kept || 'null'), { year: '2026', part: 'Q1' });
  const opened = async k => {
    const next = loadPage(REPORT, k);
    for (let i = 0; i < 80 && !next.window.document.querySelector('#tierSections .section'); i++) await sleep(25);
    const label = next.window.document.querySelector('#tier-completed .tier-period');
    const out = label ? label.textContent : null;
    next.window.close();
    return out;
  };
  check('… and the page opens on it next time', await opened(kept), 'Q1 2026');
  win.setHomePeriod('2025', '', { keep: false });
  check('a period a scheduled send sets is not kept', JSON.parse(win.localStorage.getItem('fct_exec_period')), { year: '2026', part: 'Q1' });
  check('what is kept, if it is not a year, opens on every year', await opened('{"year":"20x6","part":"Q1"}'), 'All years');
  check('… as does nothing kept at all', await opened(undefined), 'All years');
  win.setHomePeriod('');

  // ── What the tiers leave out, said under the period ──
  console.log('\n[the note says what each division leaves out, and why]');
  win.renderTiers({ divisions: REPORT.divisions.map((d, i) => ({ ...d,
    left: [{ hidden: 1, early: 2, unnumbered: 3, cutoff: 25019 }, { hidden: 0, early: 0, unnumbered: 1, cutoff: 25019 },
           { hidden: 0, early: 0, unnumbered: 0, cutoff: 25019 }][i] })) });
  check('each reason by name, a division with none not named',
    doc.getElementById('tierNotes').textContent.trim(),
    'Not counted here, as on every Executive Report: Turf Management 1 set to Hide from rollup, 2 numbered below 25019 and 3 with no job number'
      + ' · Paving 1 with no job number. The divisions\' own Home tabs count every job.');
  win.renderTiers(REPORT);
  check('… and with nothing left out, no note', doc.getElementById('tierNotes').textContent.trim(), '');

  // ── The CSS that does the hiding ──
  console.log('\n[the print rules consume those classes]');
  const printCss = RAW_HTML.slice(RAW_HTML.indexOf('@media print'), RAW_HTML.indexOf('@media (max-width: 900px)'));
  checkIncludes('unchecked tiers are hidden in print', printCss,
    'body.printing-picked #tierSections > .section.print-omit { display: none !important; }');
  checkIncludes('a tier\'s own button hides the rest', printCss,
    'body.printing-scoped #tierSections > .section:not(.print-scope) { display: none !important; }');
  const backdropRule = (printCss.match(/[^{}]*\.picker-backdrop[^{}]*\{[^}]*\}/) || [''])[0];
  check('the picker itself never prints', /display:\s*none/.test(backdropRule), true);
  check('no tier forces a new sheet, so the first one printed starts the first',
    /break-before:\s*(page|always)|page-break-before:\s*always/.test(printCss), false);

  // ── A report that has not loaded has nothing to pick from ──
  console.log('\n[a report that has not loaded yet]');
  const pending = loadPage(null);
  await sleep(120);
  pending.window.document.querySelector('.action-btns .btn.primary').click();
  pending.window.document.querySelector('.action-btns .btn:not(.primary)').click();
  check('both buttons say so instead of printing or emailing a blank page',
    pending.window.__alerts, ['The report is still loading.', 'The report is still loading.']);
  check('and nothing printed or opened', [pending.window.__prints.length, pending.window.__emails.length], [0, 0]);
  pending.window.close();

  dom.window.close();
  console.log(failures ? `\n❌ ${failures} assertion(s) failed` : '\n✅ all assertions passed');
  process.exit(failures ? 1 : 0);
}

main().catch(err => { console.error(err); process.exit(1); });
