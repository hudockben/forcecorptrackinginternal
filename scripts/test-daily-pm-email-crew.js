#!/usr/bin/env node
'use strict';
/**
 * The Turf Daily PM Report emailed by a sales login leaves the Crew and
 * Equipment lines out, label and all (the owner's "Use recommendations" of
 * 2026-12-23), and so does Paving's (the same answer of 2026-12-25). The
 * report on screen and its print window still say "Not shown at your level"
 * there. The server takes the lines out of what an older sales tab sends,
 * for the Email button and for a scheduled send.
 *
 * Run: node scripts/test-daily-pm-email-crew.js
 *
 * The Turf page (tracker.html) is booted in jsdom, signed in as sales, level
 * 1 or level 3, holding one job worked by an invented crew ("Ann Example",
 * "Bo Example") with an invented machine ("Loader 1"). Checked:
 *
 *   sales    the email (the Email button's builder, and the scheduled copy
 *            the page registers for Auto Reports) has no Crew line, no
 *            Equipment line, no "Not shown at your level" and no name; every
 *            bid item's card still has its Progress and Curr. Pace lines. The
 *            print window still says "Not shown at your level" for both.
 *   level 1 / level 3  the email byte for byte as the builder at the base
 *            makes it, in the same page, crew and machine named.
 *   server   (api/email/send-report.js) the email of a sales tab opened
 *            before this change ("Not shown at your level" in both lines),
 *            sent by a sales login, reaches the mail exactly as this
 *            checkout's builder makes it; sent by a login that has since
 *            moved up, the same. A tab opened before the crew was held back
 *            from sales (its email names the crew), sent by a sales login:
 *            no Crew or Equipment line, no name. Level 3's email, names and
 *            all, goes byte for byte as sent; the same email sent as any
 *            other report type but Paving's Daily PM goes as sent. As
 *            paving_daily_pm (Paving follows Turf's rule): its "Not shown at
 *            your level" lines are taken out whoever sends it, and its named
 *            lines only when the sender is sales in Paving now.
 *   Paving   (paving.html, booted the same way as Paving sales, level 1,
 *            level 2, level 3 or admin) the same checks of its email, Email
 *            button, scheduled copy and print window, level 1, level 2,
 *            level 3 and admin's emails byte for byte as the 956b1778
 *            builder makes them; send-report and the runner take the
 *            lines out of what an older Paving sales tab sends (the page at
 *            956b1778, "Not shown at your level"; at 4f2e05f3^1, names)
 *            when it goes as paving_daily_pm, exactly as this checkout's
 *            Paving builder makes it; Paving level 3's goes as sent.
 *   runner   (api/lib/report-schedule-runner.js runSchedule) a turf_daily_pm
 *            schedule run as a Turf sales login whose page hands back an
 *            older build that still names the crew: the email delivered has
 *            neither line; run as level 3, byte for byte as built.
 *   AI note  (after review) a sales tab may still hold an AI note it was
 *            handed before notes were kept per login, written from a level 3
 *            page's crew, machines and hours. A Turf or Paving Daily PM
 *            emailed by a login that is sales in that division (the Email
 *            button or a schedule) reaches the mail without the "AI
 *            Scheduling Insights" box: exactly the email the page builds with
 *            no note. Sent by level 3, or as any other report, byte for byte.
 *
 * The pages at the base (f72c8c77; Paving's at 956b1778) and before the
 * crew was held back from sales (4f2e05f3^1) are read from git: a clone
 * without them prints SKIP and exits non-zero (a skip is not a pass; git
 * fetch --deepen=300).
 */
const fs   = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const BASE = 'f72c8c77';
const PRE = '4f2e05f3^1';
const HIDDEN = 'Not shown at your level';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = x => JSON.stringify(x);

const pageAt = (ref, file = 'tracker.html') => {
  try {
    return execFileSync('git', ['show', ref + ':' + file],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
};
const OLD_PAGE = pageAt(BASE), PRE_PAGE = pageAt(PRE);
if (!OLD_PAGE || !PRE_PAGE) {
  console.log(`SKIP: the Turf page at ${OLD_PAGE ? PRE : BASE} is not in this clone's history (git fetch --deepen=300, then run again)`);
  process.exit(1);
}
const NEW_PAGE = fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8');
// Paving's page: at the base of its change (956b1778), and before the crew
// was held back from sales.
const PAVE_BASE = '956b1778';
const OLD_PAVE = pageAt(PAVE_BASE, 'paving.html'), PRE_PAVE = pageAt(PRE, 'paving.html');
if (!OLD_PAVE || !PRE_PAVE) {
  console.log(`SKIP: the Paving page at ${OLD_PAVE ? PRE : PAVE_BASE} is not in this clone's history (git fetch --deepen=300, then run again)`);
  process.exit(1);
}
const NEW_PAVE = fs.readFileSync(path.join(ROOT, 'paving.html'), 'utf8');

function fnSource(page, name) {
  const at = page.indexOf('\nfunction ' + name + '(');
  if (at < 0) return null;
  const end = page.indexOf('\n}\n', at);
  return end < 0 ? null : page.slice(at + 1, end + 2);
}

// ── One job, worked by an invented crew ──────────────────────────────────
const day = n => { const d = new Date(Date.UTC(2026, 10, 2 + n)); return d.toISOString().slice(0, 10); };
const ROWS = [];
for (let i = 0; i < 4; i++) {
  ROWS.push({ id: `r${i}a`, date: day(i), cost_code: 'Sod', sub_code: 'Install', employee: 'Ann Example', equipment: 'Loader 1',
    labor_hours: 8, equip_hours: 4, quantity: 10 + i, field_type: 'Labor' });
  ROWS.push({ id: `r${i}b`, date: day(i), cost_code: 'Base', sub_code: 'Grade', employee: 'Bo Example', equipment: '',
    labor_hours: 6, equip_hours: 0, quantity: 5, field_type: 'Labor' });
}
const JOB = { id: 'p1', 'project-name': 'Example Park Fields', 'job-number': '26901', client: 'Example Parks Dept', status: 'In Progress',
  'start-date': '2026-11-02', 'end-date': '2027-03-18',
  bidItems: [{ cost_code: 'Sod', sub_code: 'Install', description: 'Sod install', quantity: 200 },
             { cost_code: 'Base', sub_code: 'Grade', description: 'Fine grade', quantity: 100 }],
  dailyRows: ROWS };

// ── The page in jsdom, signed in at a level ──────────────────────────────
function boot(html, level, division = 'turf') {
  const registry = {};
  const user = { userId: 1, username: 'pm-' + level, companyCode: 'TESTPM', companyName: 'Example Turf Co',
    role: 'level1', isPlatformAdmin: false, divisionRoles: { [division]: level } };
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', url: 'https://datawatch.test/' + (division === 'paving' ? 'paving.html' : 'tracker.html'), virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('fct_token', 'harness');
      w.localStorage.setItem('fct_user', JSON.stringify(user));
      w.localStorage.setItem('fct_division', division);
      w.fetch = () => Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: async () => '',
        json: async () => ({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [], ids: [], deadlines: [] }) });
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
      const ctx = new Proxy({}, {
        get: (t, k) => (k in t ? t[k] : (k === 'measureText' ? s => ({ width: String(s).length * 6 }) : () => ctx)),
        set: (t, k, v) => { t[k] = v; return true; },
      });
      w.HTMLCanvasElement.prototype.getContext = () => ctx;
      w.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,iVBORw0KGgo=';
      // Auto Reports' hook as auto-report.js gives it: capture presses the
      // page's Email button with the modal swapped for a recorder.
      w.dwAutoReport = {
        ready() {}, jobs() {}, prefetch: () => new Map(),
        register(type, fn) { registry[type] = fn; },
        capture: fn => {
          let item = null;
          const was = w.openReportEmailModal;
          w.openReportEmailModal = o => { item = { html: o.getHTML(), subject: o.defaultSubject, reportType: o.reportType }; };
          try { fn(); } finally { w.openReportEmailModal = was; }
          return item;
        },
      };
    },
  });
  dom.registry = registry;
  return dom;
}

// The report as each path builds it. The email is what the Email button
// hands the modal (print script taken off, as emailDailyPMReport does).
const built = (d, fn = 'printDailyPMReport') => d.window.eval(`(() => {
  _pmrProjId = 'p1'; _schedAICache = {};
  const b = ${fn}({ returnHtml: true });
  return b && b.html;
})()`);
const buttonEmail = d => d.window.eval(`(() => {
  _pmrProjId = 'p1'; _schedAICache = {};
  let got = null; const was = window.openReportEmailModal;
  window.openReportEmailModal = o => { got = { html: o.getHTML(), type: o.reportType }; };
  try { emailDailyPMReport(); } finally { window.openReportEmailModal = was; }
  return got;
})()`);
const printWindow = d => d.window.eval(`(() => {
  _pmrProjId = 'p1'; _schedAICache = {};
  let out = null; const was = window.dwReportTab;
  window.dwReportTab = () => ({ fill: h => { out = h; } });
  try { printDailyPMReport(); } finally { window.dwReportTab = was; }
  return out;
})()`);
// Each bid item card's labelled lines: [[label, value], …] per card.
function cardLines(html) {
  const d = new JSDOM(html).window.document;
  return [...d.querySelectorAll('div[style*="gap:8px"]')]
    .filter(r => r.children.length >= 2 && /text-transform:uppercase;min-width:58px/.test(r.children[0].getAttribute('style') || ''))
    .map(r => [r.children[0].textContent.trim(), r.children[r.children.length - 1].textContent.trim()]);
}
const labels = h => cardLines(h).map(x => x[0]);
const NAMES = /Ann Example|Bo Example|Loader 1/;

(async () => {
  const pages = {
    newSales: boot(NEW_PAGE, 'sales'), newL1: boot(NEW_PAGE, 'level1'), newL3: boot(NEW_PAGE, 'level3'),
    oldSales: boot(OLD_PAGE, 'sales'), oldL3: boot(OLD_PAGE, 'level3'), preSales: boot(PRE_PAGE, 'sales'),
  };
  await new Promise(r => setTimeout(r, 500));
  for (const d of Object.values(pages)) d.window.eval(`projectsList.push(${J(JOB)});`);
  const baseBuilder = fnSource(OLD_PAGE, 'printDailyPMReport');
  if (!baseBuilder) { console.error('  ✗ the base page has no printDailyPMReport'); process.exit(1); }
  for (const k of ['newSales', 'newL1', 'newL3']) {
    pages[k].window.eval(baseBuilder.replace('function printDailyPMReport(', 'function printDailyPMReport_base('));
  }

  console.log('\nTurf sales: the emailed Daily PM Report leaves Crew and Equipment out');
  const sales = pages.newSales.window;
  assert('the page is signed in as sales', sales.eval('perm.isSales') === true);
  const sEmail = built(pages.newSales);
  assert('sales email: built, with both bid items\' cards', typeof sEmail === 'string' && /Sod install/.test(sEmail) && /Fine grade/.test(sEmail));
  assert('* sales email: no Crew line and no Equipment line', typeof sEmail === 'string'
    && !labels(sEmail).includes('Crew') && !labels(sEmail).includes('Equipment') && !/>Crew</.test(sEmail) && !/>Equipment</.test(sEmail),
    sEmail && J(cardLines(sEmail)));
  assert(`* sales email: no "${HIDDEN}" anywhere`, typeof sEmail === 'string' && !sEmail.includes(HIDDEN));
  assert('sales email: no crew or machine named', typeof sEmail === 'string' && !NAMES.test(sEmail));
  assert('sales email: each card keeps its Progress and Curr. Pace lines', typeof sEmail === 'string'
    && J(labels(sEmail)) === J(['Progress', 'Curr. Pace', 'Progress', 'Curr. Pace']), sEmail && J(labels(sEmail)));
  const sBase = built(pages.newSales, 'printDailyPMReport_base');
  assert(`(control) the ${BASE} builder in the same page emailed "${HIDDEN}" for Crew and Equipment on each card`,
    typeof sBase === 'string' && J(cardLines(sBase).filter(x => x[0] === 'Crew' || x[0] === 'Equipment'))
      === J([['Crew', HIDDEN], ['Equipment', HIDDEN], ['Crew', HIDDEN], ['Equipment', HIDDEN]]), sBase && J(cardLines(sBase)));
  const btn = buttonEmail(pages.newSales);
  assert('* sales, the Email button: the modal is handed the same report with no Crew or Equipment line',
    btn && btn.type === 'turf_daily_pm' && !/>Crew</.test(btn.html) && !/>Equipment</.test(btn.html) && !btn.html.includes(HIDDEN)
      && btn.html.replace(/\s+/g, ' ').includes('Curr. Pace'), btn && J(cardLines(btn.html)));
  const reg = pages.newSales.registry.turf_daily_pm;
  assert('the page registers the Daily PM Report for Auto Reports', typeof reg === 'function');
  if (typeof reg === 'function') {
    let item = null, err = null;
    try { item = await reg({ type: 'turf_daily_pm', projectId: 'p1', projectName: 'Example Park Fields' }); } catch (e) { err = e; }
    const h = item && item.html;
    assert('* scheduled copy, sales: built, with no Crew or Equipment line and no name', typeof h === 'string' && /Sod install/.test(h)
      && !/>Crew</.test(h) && !/>Equipment</.test(h) && !h.includes(HIDDEN) && !NAMES.test(h), err ? err.message : h && J(cardLines(h)));
  }
  const pw = printWindow(pages.newSales);
  assert(`* sales, the print window: Crew and Equipment still "${HIDDEN}", nobody named`, typeof pw === 'string'
    && J(cardLines(pw).filter(x => x[0] === 'Crew' || x[0] === 'Equipment'))
      === J([['Crew', HIDDEN], ['Equipment', HIDDEN], ['Crew', HIDDEN], ['Equipment', HIDDEN]]) && !NAMES.test(pw), pw && J(cardLines(pw)));
  const overlay = sales.eval(`(() => { const d = document.createElement('div'); d.innerHTML = _buildDailyPMReport(getProj('p1'), null); return d.textContent; })()`);
  assert(`sales, the report on screen: still "${HIDDEN}", nobody named`, overlay.includes(HIDDEN) && !NAMES.test(overlay), overlay.slice(0, 300));

  console.log('\nTurf level 1 and level 3: the email as before, byte for byte');
  const lEmails = {};
  for (const k of ['newL1', 'newL3']) {
    const now = built(pages[k]), was = built(pages[k], 'printDailyPMReport_base');
    lEmails[k] = now;
    // The footer's "Generated" time can tick between the two builds.
    const sameish = (a, b) => typeof a === 'string' && a.replace(/Generated [^<]*/, '') === String(b).replace(/Generated [^<]*/, '');
    assert(`* ${k === 'newL1' ? 'level 1' : 'level 3'}: the email as the ${BASE} builder makes it`, sameish(now, was) && now.length > 1000,
      now && was && 'differs at ' + [...now].findIndex((c, i) => c !== was[i]));
    assert(`${k === 'newL1' ? 'level 1' : 'level 3'}: the crew and the machine named under Crew and Equipment`,
      J(cardLines(now).filter(x => x[0] === 'Crew' || x[0] === 'Equipment'))
        === J([['Crew', 'Ann Example'], ['Equipment', 'Loader 1'], ['Crew', 'Bo Example'], ['Equipment', '—']]), J(cardLines(now)));
  }

  // ── api/email/send-report.js: what reaches the mail ───────────────────
  console.log('\nsend-report: what reaches the mail');
  delete process.env.DATABASE_URL;
  const DELIVERED = [];
  const SENDERS = {
    sales:  { userId: 1, username: 'pm-sales', companyCode: 'TESTPM', companyName: 'Example Turf Co', divisionRoles: { turf: 'sales', paving: 'level3' } },
    level3: { userId: 2, username: 'pm-l3', companyCode: 'TESTPM', companyName: 'Example Turf Co', divisionRoles: { turf: 'level3', paving: 'sales' } },
  };
  let sender = SENDERS.sales;
  const authPath = require.resolve(path.join(ROOT, 'api/lib/auth.js'));
  const realAuth = require(authPath);
  require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: Object.assign({}, realAuth, {
    requireAuth: () => sender,
    hasDivisionAccess: () => true, levelFor: (p, d) => (p.divisionRoles || {})[d] || 'level1',
    isSalesIn: (p, d) => (p.divisionRoles || {})[d] === 'sales',
    payrollAccess: () => ({ canApprove: false }),
    currentAccess: async (sql, who) => ({ divisionRoles: RUN_AS_ROLES, allowedDivisions: Object.keys(RUN_AS_ROLES), role: 'level1', isPlatformAdmin: false }),
  }) };
  const delivPath = require.resolve(path.join(ROOT, 'api/lib/report-delivery.js'));
  require.cache[delivPath] = { id: delivPath, filename: delivPath, loaded: true, exports: {
    deliverReport: async o => { DELIVERED.push(o); return { ok: true, id: 'stub-' + DELIVERED.length, subject: o.subject, pdfAttached: false }; },
  } };
  const handler = require(path.join(ROOT, 'api/email/send-report.js'));
  async function send(reportType, html, who = 'sales') {
    sender = SENDERS[who];
    const res = { statusCode: 200, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
    DELIVERED.length = 0;
    await handler({ method: 'POST', headers: {}, body: { report_type: reportType, project_name: 'Example Park Fields', recipients: ['owner@example.test'],
      subject: 'Daily PM Report — Example Park Fields', html } }, res);
    return { status: res.statusCode, body: res.body, html: DELIVERED.length === 1 ? DELIVERED[0].html : null };
  }
  const oldSalesEmail = built(pages.oldSales);
  assert(`(control) the Turf page at ${BASE}, signed in as sales, emails "${HIDDEN}" under Crew and Equipment`,
    typeof oldSalesEmail === 'string' && oldSalesEmail.split(HIDDEN).length - 1 === 4, oldSalesEmail && J(cardLines(oldSalesEmail)));
  // The same page builds this checkout's email when its builder is swapped
  // in: what the server must turn the old email into, byte for byte.
  // This checkout's builder hands _schedCalcRow the drawn job's planner days
  // (_schedPlannerDays), which the old page has not: it is brought in too.
  // The old page's _schedCalcRow ignores them, so the figures stay its own.
  pages.oldSales.window.eval(fnSource(NEW_PAGE, '_schedPlannerDays'));
  pages.oldSales.window.eval(fnSource(NEW_PAGE, 'printDailyPMReport').replace('function printDailyPMReport(', 'function printDailyPMReport_now('));
  const sameBut = (a, b) => typeof a === 'string' && typeof b === 'string' && a.replace(/Generated [^<]*/, '') === b.replace(/Generated [^<]*/, '');
  let r = await send('turf_daily_pm', oldSalesEmail);
  assert('old sales tab: the send is taken', r.status === 200 && r.body && r.body.ok === true && typeof r.html === 'string', J(r.body));
  const expected = built(pages.oldSales, 'printDailyPMReport_now');
  assert('* old sales tab, sent by a sales login: no Crew or Equipment line, no "' + HIDDEN + '"', typeof r.html === 'string'
    && !/>Crew</.test(r.html) && !/>Equipment</.test(r.html) && !r.html.includes(HIDDEN), r.html && J(cardLines(r.html)));
  assert('* …exactly as this checkout\'s builder makes it (only the two lines gone)', sameBut(r.html, expected),
    r.html && expected && 'differs at ' + [...r.html].findIndex((c, i) => c !== expected[i]));
  r = await send('turf_daily_pm', oldSalesEmail, 'level3');
  assert('* old sales tab, its login moved up to level 3 since: the same, both lines gone', sameBut(r.html, expected), r.html && J(cardLines(r.html)));
  r = await send('turf_daily_pm', sEmail);
  assert('this checkout\'s sales email: reaches the mail byte for byte as sent', r.html === sEmail);

  const preWin = pages.preSales.window;
  const preEmail = built(pages.preSales);
  assert(`(control) the Turf page at ${PRE}, signed in as sales, emails the crew and the machine by name`,
    preWin.eval('perm.isSales') === true && typeof preEmail === 'string' && /Ann Example/.test(preEmail) && /Loader 1/.test(preEmail),
    preEmail && J(cardLines(preEmail)));
  r = await send('turf_daily_pm', preEmail);
  assert('* a tab from before the crew was held back from sales, sent by a sales login: no Crew or Equipment line, nobody named',
    typeof r.html === 'string' && !/>Crew</.test(r.html) && !/>Equipment</.test(r.html) && !NAMES.test(r.html) && /Sod install/.test(r.html),
    r.html && J(cardLines(r.html)));
  assert('…every other line of each card kept', typeof r.html === 'string' && J(labels(r.html)) === J(labels(preEmail).filter(l => l !== 'Crew' && l !== 'Equipment')),
    r.html && J(labels(r.html)));
  r = await send('turf_daily_pm', preEmail, 'level3');
  assert('* the same email sent by a level 3 login: byte for byte as sent', r.html === preEmail);
  for (const [k, h] of Object.entries(lEmails)) {
    r = await send('turf_daily_pm', h, 'level3');
    assert(`* ${k === 'newL1' ? 'level 1' : 'level 3'}'s email, sent by a level 3 login: byte for byte as sent, crew named`, r.html === h && /Ann Example/.test(r.html));
  }

  // ── The AI note an older sales tab may still hold ─────────────────────
  console.log('\nsend-report: the AI note an older sales tab holds');
  const NOTE = { summary: 'Sod is behind; Ann Example\'s crew averaged 9.5 labor hrs/day.', outlook: 'behind',
    recommendations: [{ priority: 'high', costCode: 'Sod', issue: 'Behind by 30 units a day.', action: 'Move Ann Example and Bo Example onto Sod with Loader 1.' }] };
  const AI_WORDS = /AI Scheduling Insights|Action:|Issue:|labor hrs|Ann Example|Bo Example|Loader 1/;
  // The page's own copy of a note fetched two hours ago (the tab keeps it).
  const builtWithNote = (d, fn = 'printDailyPMReport') => d.window.eval(`(() => {
    _pmrProjId = 'p1'; _schedAICache = { p1: { result: ${J(NOTE)}, ts: Date.now() - 2 * 3600 * 1000 } };
    try { const b = ${fn}({ returnHtml: true }); return b && b.html; } finally { _schedAICache = {}; }
  })()`);
  const oldNoted = builtWithNote(pages.oldSales);
  assert(`(control) the Turf page at ${BASE}, signed in as sales and holding a level 3 note, emails it: the AI box, the Action line, the names`,
    typeof oldNoted === 'string' && oldNoted.includes('AI Scheduling Insights') && /<strong>Action:<\/strong> Move Ann Example/.test(oldNoted));
  r = await send('turf_daily_pm', oldNoted);
  assert('* that email sent by a Turf sales login: no AI box, no Action or Issue line, nobody named, no labour hours',
    r.status === 200 && typeof r.html === 'string' && !AI_WORDS.test(r.html) && /Sod install/.test(r.html), r.html && (r.html.match(/.{0,120}(AI Scheduling|Action:|Ann Example|labor hrs).{0,160}/s) || [''])[0]);
  assert('  …exactly as this checkout\'s builder makes it with no note (only the box and the two lines gone)', sameBut(r.html, expected),
    r.html && expected && 'differs at ' + [...r.html].findIndex((c, i) => c !== expected[i]));
  const preNoted = builtWithNote(pages.preSales);
  r = await send('turf_daily_pm', preNoted);
  assert(`* a tab from before the crew was held back from sales, with the note, sent by a sales login: no AI box, no Crew or Equipment line, nobody named`,
    typeof r.html === 'string' && !AI_WORDS.test(r.html) && !/>Crew</.test(r.html) && !/>Equipment</.test(r.html) && /Sod install/.test(r.html),
    r.html && (r.html.match(/.{0,120}(AI Scheduling|Action:|Ann Example).{0,160}/s) || [''])[0]);
  const l3Noted = builtWithNote(pages.newL3);
  r = await send('turf_daily_pm', l3Noted, 'level3');
  assert('* a level 3 login\'s email with its note: byte for byte as sent, the note and the crew named', r.html === l3Noted && /AI Scheduling Insights/.test(r.html) && /Ann Example/.test(r.html));
  // Paving's Daily PM Report draws the same box and the same Crew and
  // Equipment lines (paving.html), report type paving_daily_pm: the level3
  // sender here is sales in Paving, the sales sender level 3 there. Since
  // the owner's answer of 2026-12-25 a Paving sales sender's email loses the
  // lines too: the level 3 email less exactly its four Crew and Equipment
  // blocks (the page's markup, written out here) and the box.
  const l3Plain = built(pages.newL3);
  const pmBlock = (label, value) => '\n            <div style="display:flex;gap:8px">\n              <span style="font-size:9px;color:#777;text-transform:uppercase;min-width:58px">'
    + label + '</span>\n              <span style="font-size:10px">' + value + '</span>\n            </div>';
  const l3Blocks = [['Crew', 'Ann Example'], ['Equipment', 'Loader 1'], ['Crew', 'Bo Example'], ['Equipment', '\u2014']].map(([l, v]) => pmBlock(l, v));
  assert('(control) the level 3 email holds each of its four Crew and Equipment blocks once', typeof l3Plain === 'string'
    && l3Blocks.every(b => l3Plain.split(b).length === 2), l3Plain && l3Blocks.map(b => l3Plain.split(b).length - 1));
  const l3NoCrew = l3Blocks.reduce((h, b) => h.split(b).join(''), String(l3Plain));
  r = await send('paving_daily_pm', l3Noted, 'level3');
  assert('* the same box in a Paving Daily PM sent by a login that is sales in Paving: no AI box, no Crew or Equipment line, nobody named, nothing else touched',
    typeof r.html === 'string' && !/AI Scheduling Insights|Action:|Issue:|labor hrs/.test(r.html) && !/>Crew</.test(r.html) && !/>Equipment</.test(r.html)
      && !NAMES.test(r.html) && sameBut(r.html, l3NoCrew),
    r.html && (r.html.match(/.{0,120}(AI Scheduling|Action:|Crew|Ann Example).{0,160}/s) || [''])[0]);
  r = await send('paving_daily_pm', l3Noted, 'sales');
  assert('* …sent by a login that is level 3 in Paving: byte for byte as sent', r.html === l3Noted);
  for (const other of ['turf_construction_schedule', 'turf_job_summary', 'kiewit_daily_pm']) {
    if (!require(path.join(ROOT, 'api/lib/report-catalog.js')).REPORT_TYPES[other]) continue;
    r = await send(other, l3Noted);
    assert(`* the email with the note sent as ${other} by a sales login: byte for byte as sent`, r.status === 200 && r.html === l3Noted, J(r.body));
  }

  console.log('\nsend-report: nothing else is touched');
  for (const other of ['paving_daily_pm', 'turf_construction_schedule', 'turf_job_summary', 'kiewit_daily_pm']) {
    if (!require(path.join(ROOT, 'api/lib/report-catalog.js')).REPORT_TYPES[other]) continue;
    for (const [what, h] of [['the old sales email', oldSalesEmail], ['the email naming the crew', preEmail]]) {
      // As paving_daily_pm, "Not shown at your level" is taken out whoever
      // sends it (Paving follows Turf's rule): checked just below.
      if (other === 'paving_daily_pm' && h === oldSalesEmail) continue;
      r = await send(other, h);
      assert(`* ${what} sent as ${other} by a sales login: byte for byte as sent`, r.status === 200 && r.html === h, J(r.body));
    }
  }
  r = await send('paving_daily_pm', oldSalesEmail);
  assert(`* the old sales email sent as paving_daily_pm by a login that is level 3 in Paving: its "${HIDDEN}" lines taken out (no page builds them for a level sent the crew), nothing else`,
    typeof r.html === 'string' && !r.html.includes(HIDDEN) && sameBut(r.html, expected), r.html && J(cardLines(r.html)));

  // ── Paving: the same rule (the owner's "Use recommendations", 2026-12-25) ──
  console.log('\nPaving sales: the emailed Daily PM Report leaves Crew and Equipment out');
  for (const d of Object.values(pages)) d.window.close();
  const pv = {
    newSales: boot(NEW_PAVE, 'sales', 'paving'), newL1: boot(NEW_PAVE, 'level1', 'paving'), newL3: boot(NEW_PAVE, 'level3', 'paving'),
    newL2: boot(NEW_PAVE, 'level2', 'paving'), newAdmin: boot(NEW_PAVE, 'admin', 'paving'),
    oldSales: boot(OLD_PAVE, 'sales', 'paving'), preSales: boot(PRE_PAVE, 'sales', 'paving'),
  };
  // Every level that sees the crew on the Paving page (the commit promises
  // their emails are unchanged): level 1, level 2, level 3 and admin.
  const PV_LEVELS = { newL1: 'level 1', newL2: 'level 2', newL3: 'level 3', newAdmin: 'admin' };
  await new Promise(r => setTimeout(r, 500));
  for (const d of Object.values(pv)) d.window.eval(`projectsList.push(${J(JOB)});`);
  const paveBaseBuilder = fnSource(OLD_PAVE, 'printDailyPMReport');
  if (!paveBaseBuilder) { console.error('  ✗ the Paving page at ' + PAVE_BASE + ' has no printDailyPMReport'); process.exit(1); }
  for (const k of ['newSales', ...Object.keys(PV_LEVELS)]) {
    pv[k].window.eval(paveBaseBuilder.replace('function printDailyPMReport(', 'function printDailyPMReport_base('));
  }
  assert('the Paving page is signed in as sales', pv.newSales.window.eval('perm.isSales') === true && pv.newSales.window.eval('DIVISION') === 'paving');
  assert('(setup) the other Paving pages are signed in as level 1, level 2, level 3 and admin, none of them sales',
    J(Object.keys(PV_LEVELS).map(k => [pv[k].window.eval('perm.role'), pv[k].window.eval('perm.isSales'), pv[k].window.eval('perm.isAdmin')]))
      === J([['level1', false, false], ['level2', false, false], ['level3', false, false], ['admin', false, true]]),
    J(Object.keys(PV_LEVELS).map(k => [pv[k].window.eval('perm.role'), pv[k].window.eval('perm.isSales'), pv[k].window.eval('perm.isAdmin')])));
  const pEmail = built(pv.newSales);
  assert('Paving sales email: built, with both bid items\' cards', typeof pEmail === 'string' && /Sod install/.test(pEmail) && /Fine grade/.test(pEmail));
  assert('* Paving sales email: no Crew line and no Equipment line', typeof pEmail === 'string'
    && !labels(pEmail).includes('Crew') && !labels(pEmail).includes('Equipment') && !/>Crew</.test(pEmail) && !/>Equipment</.test(pEmail),
    pEmail && J(cardLines(pEmail)));
  assert(`* Paving sales email: no "${HIDDEN}" anywhere`, typeof pEmail === 'string' && !pEmail.includes(HIDDEN));
  assert('Paving sales email: no crew or machine named', typeof pEmail === 'string' && !NAMES.test(pEmail));
  assert('Paving sales email: each card keeps its Progress and Curr. Pace lines', typeof pEmail === 'string'
    && J(labels(pEmail)) === J(['Progress', 'Curr. Pace', 'Progress', 'Curr. Pace']), pEmail && J(labels(pEmail)));
  const pBase = built(pv.newSales, 'printDailyPMReport_base');
  assert(`(control) the ${PAVE_BASE} Paving builder in the same page emailed "${HIDDEN}" for Crew and Equipment on each card`,
    typeof pBase === 'string' && J(cardLines(pBase).filter(x => x[0] === 'Crew' || x[0] === 'Equipment'))
      === J([['Crew', HIDDEN], ['Equipment', HIDDEN], ['Crew', HIDDEN], ['Equipment', HIDDEN]]), pBase && J(cardLines(pBase)));
  const pBtn = buttonEmail(pv.newSales);
  assert('* Paving sales, the Email button: the modal is handed the same report, as paving_daily_pm, with no Crew or Equipment line',
    pBtn && pBtn.type === 'paving_daily_pm' && !/>Crew</.test(pBtn.html) && !/>Equipment</.test(pBtn.html) && !pBtn.html.includes(HIDDEN)
      && pBtn.html.replace(/\s+/g, ' ').includes('Curr. Pace'), pBtn && J(cardLines(pBtn.html)));
  const pReg = pv.newSales.registry.paving_daily_pm;
  assert('the Paving page registers its Daily PM Report for Auto Reports', typeof pReg === 'function');
  if (typeof pReg === 'function') {
    let item = null, err = null;
    try { item = await pReg({ type: 'paving_daily_pm', projectId: 'p1', projectName: 'Example Park Fields' }); } catch (e) { err = e; }
    const h = item && item.html;
    assert('* Paving scheduled copy, sales: built, with no Crew or Equipment line and no name', typeof h === 'string' && /Sod install/.test(h)
      && !/>Crew</.test(h) && !/>Equipment</.test(h) && !h.includes(HIDDEN) && !NAMES.test(h), err ? err.message : h && J(cardLines(h)));
  }
  const ppw = printWindow(pv.newSales);
  assert(`Paving sales, the print window: Crew and Equipment still "${HIDDEN}", nobody named`, typeof ppw === 'string'
    && J(cardLines(ppw).filter(x => x[0] === 'Crew' || x[0] === 'Equipment'))
      === J([['Crew', HIDDEN], ['Equipment', HIDDEN], ['Crew', HIDDEN], ['Equipment', HIDDEN]]) && !NAMES.test(ppw), ppw && J(cardLines(ppw)));
  const pOverlay = pv.newSales.window.eval(`(() => { const d = document.createElement('div'); d.innerHTML = _buildDailyPMReport(getProj('p1'), null); return d.textContent; })()`);
  assert(`Paving sales, the report on screen: still "${HIDDEN}", nobody named`, pOverlay.includes(HIDDEN) && !NAMES.test(pOverlay), pOverlay.slice(0, 300));
  const pvEmails = {};
  for (const k of Object.keys(PV_LEVELS)) {
    const now = built(pv[k]), was = built(pv[k], 'printDailyPMReport_base');
    pvEmails[k] = now;
    assert(`${k === 'newL2' || k === 'newAdmin' ? '* ' : ''}Paving ${PV_LEVELS[k]}: the email as the ${PAVE_BASE} builder makes it, crew and machine named`,
      sameBut(now, was) && now.length > 1000 && J(cardLines(now).filter(x => x[0] === 'Crew' || x[0] === 'Equipment'))
        === J([['Crew', 'Ann Example'], ['Equipment', 'Loader 1'], ['Crew', 'Bo Example'], ['Equipment', '\u2014']]),
      now && was && 'differs at ' + [...now].findIndex((c, i) => c !== was[i]));
  }
  for (const k of ['newL2', 'newAdmin']) {
    const b = buttonEmail(pv[k]);
    assert(`* Paving ${PV_LEVELS[k]}, the Email button: the modal is handed the report as paving_daily_pm, crew and machine named under Crew and Equipment`,
      b && b.type === 'paving_daily_pm' && J(cardLines(b.html).filter(x => x[0] === 'Crew' || x[0] === 'Equipment'))
        === J([['Crew', 'Ann Example'], ['Equipment', 'Loader 1'], ['Crew', 'Bo Example'], ['Equipment', '\u2014']]), b && J(cardLines(b.html)));
  }

  console.log('\nsend-report: an older Paving sales tab\'s email');
  // The Paving sender: sales in Paving (and level 3 in Turf), and one moved up.
  SENDERS.pavingSales = { userId: 3, username: 'pv-sales', companyCode: 'TESTPM', companyName: 'Example Turf Co', divisionRoles: { paving: 'sales', turf: 'level3' } };
  SENDERS.pavingL3 = { userId: 4, username: 'pv-l3', companyCode: 'TESTPM', companyName: 'Example Turf Co', divisionRoles: { paving: 'level3', turf: 'sales' } };
  const oldPave = built(pv.oldSales);
  assert(`(control) the Paving page at ${PAVE_BASE}, signed in as sales, emails "${HIDDEN}" under Crew and Equipment`,
    typeof oldPave === 'string' && oldPave.split(HIDDEN).length - 1 === 4, oldPave && J(cardLines(oldPave)));
  // As for Turf: the builder's _schedPlannerDays comes with it.
  pv.oldSales.window.eval(fnSource(NEW_PAVE, '_schedPlannerDays'));
  pv.oldSales.window.eval(fnSource(NEW_PAVE, 'printDailyPMReport').replace('function printDailyPMReport(', 'function printDailyPMReport_now('));
  const pExpected = built(pv.oldSales, 'printDailyPMReport_now');
  assert('(control) this checkout\'s Paving builder in that page leaves both lines out', typeof pExpected === 'string'
    && !/>Crew</.test(pExpected) && !/>Equipment</.test(pExpected) && /Sod install/.test(pExpected));
  r = await send('paving_daily_pm', oldPave, 'pavingSales');
  assert('* old Paving sales tab, sent by a Paving sales login: no Crew or Equipment line, exactly as this checkout\'s Paving builder makes it',
    r.status === 200 && typeof r.html === 'string' && !r.html.includes(HIDDEN) && !/>Crew</.test(r.html) && sameBut(r.html, pExpected),
    r.html && pExpected && 'differs at ' + [...r.html].findIndex((c, i) => c !== pExpected[i]));
  r = await send('paving_daily_pm', oldPave, 'pavingL3');
  assert('* old Paving sales tab, its login moved up to level 3 in Paving since: the same, both lines gone',
    typeof r.html === 'string' && !r.html.includes(HIDDEN) && sameBut(r.html, pExpected), r.html && J(cardLines(r.html)));
  r = await send('paving_daily_pm', pEmail, 'pavingSales');
  assert('this checkout\'s Paving sales email: reaches the mail byte for byte as sent', r.html === pEmail);
  const prePave = built(pv.preSales);
  assert(`(control) the Paving page at ${PRE}, signed in as sales, emails the crew and the machine by name`,
    pv.preSales.window.eval('perm.isSales') === true && typeof prePave === 'string' && /Ann Example/.test(prePave) && /Loader 1/.test(prePave),
    prePave && J(cardLines(prePave)));
  r = await send('paving_daily_pm', prePave, 'pavingSales');
  assert('* a Paving tab from before the crew was held back from sales, sent by a Paving sales login: no Crew or Equipment line, nobody named',
    typeof r.html === 'string' && !/>Crew</.test(r.html) && !/>Equipment</.test(r.html) && !NAMES.test(r.html) && /Sod install/.test(r.html),
    r.html && J(cardLines(r.html)));
  assert('…every other line of each card kept', typeof r.html === 'string' && J(labels(r.html)) === J(labels(prePave).filter(l => l !== 'Crew' && l !== 'Equipment')),
    r.html && J(labels(r.html)));
  r = await send('paving_daily_pm', prePave, 'pavingL3');
  assert('* the same email sent by a login that is level 3 in Paving: byte for byte as sent', r.html === prePave);
  for (const [k, h] of Object.entries(pvEmails)) {
    r = await send('paving_daily_pm', h, 'pavingL3');
    assert(`* Paving ${PV_LEVELS[k]}'s email, sent by a login that is level 3 in Paving: byte for byte as sent, crew named`, r.html === h && /Ann Example/.test(r.html));
  }
  r = await send('turf_daily_pm', prePave, 'pavingSales');
  assert('the Paving names email sent as turf_daily_pm by a login that is level 3 in Turf (sales in Paving): byte for byte as sent', r.html === prePave);
  for (const d of Object.values(pv)) d.window.close();

  // ── The scheduled send: api/lib/report-schedule-runner.js ──────────────
  console.log('\nScheduled: the runner takes the lines out of what the page built');
  let RUN_AS_ROLES = { turf: 'sales' };
  // The page the runner opens, as an older build that still names the crew:
  // a stand-in browser whose page answers the runner's two questions.
  let PAGE_HTML = preEmail;
  const fakePage = () => ({
    createCDPSession: async () => ({ send: async () => ({}) }),
    setViewport: async () => {}, emulateTimezone: async () => {}, setRequestInterception: async () => {},
    on() {}, evaluateOnNewDocument: async () => {}, setDefaultTimeout() {},
    goto: async () => ({ status: () => 200 }), url: () => 'http://app.test/tracker.html?autoreport=1',
    waitForFunction: async () => true, close: async () => {},
    evaluate: async (fn, s) => {
      const was = global.window;
      global.window = { dwAutoReport: {
        plan: () => null,
        build: () => ({ items: [{ projectId: 'p1', projectName: 'Example Park Fields', subject: 'Daily PM Report — Example Park Fields',
          html: PAGE_HTML, attachments: [], summary: [] }], skipped: [], errors: [] }),
      } };
      try { return await fn(s); } finally { global.window = was; }
    },
  });
  const fakeBrowser = { newPage: async () => fakePage(), process: () => null, close: async () => {} };
  const fakeSql = strings => {
    const q = strings.join('?');
    if (/FROM users u\s+JOIN companies c ON c\.code = u\.company_code\s+WHERE u\.id/.test(q)) {
      return Promise.resolve([{ id: 9, username: 'pm-robot', company_code: 'TESTPM', company_name: 'Example Turf Co' }]);
    }
    if (/FROM report_recipient_groups/.test(q)) return Promise.resolve([{ id: 1, name: 'Example PMs', emails: ['pm@example.test'] }]);
    return Promise.reject(new Error('not in this test: ' + q.slice(0, 60)));
  };
  const { runSchedule } = require(path.join(ROOT, 'api/lib/report-schedule-runner.js'));
  const sched = { id: 7, company_code: 'TESTPM', report_type: 'turf_daily_pm', division: 'turf', project_id: 'p1', project_name: 'Example Park Fields',
    options: {}, frequency: 'weekdays', send_time: '06:30', timezone: 'America/New_York', group_ids: [1],
    subject: null, note: '', attach_pdf: false, enabled: true, run_as_user_id: 9, run_as_username: 'pm-robot' };
  async function runAs(roles, html, over = {}) {
    RUN_AS_ROLES = roles; PAGE_HTML = html; DELIVERED.length = 0;
    const res = await runSchedule(fakeSql, Object.assign({}, sched, over), { baseUrl: 'http://app.test', browser: fakeBrowser, now: new Date() });
    return { res, html: DELIVERED.length === 1 ? DELIVERED[0].html : null };
  }
  let s = await runAs({ turf: 'sales' }, preEmail);
  assert('run as Turf sales: the email goes', s.res.status === 'sent' && typeof s.html === 'string', J(s.res));
  assert('* run as Turf sales, the page\'s build naming the crew: delivered with no Crew or Equipment line, nobody named',
    typeof s.html === 'string' && !/>Crew</.test(s.html) && !/>Equipment</.test(s.html) && !NAMES.test(s.html) && /Sod install/.test(s.html),
    s.html && J(cardLines(s.html)));
  s = await runAs({ turf: 'sales' }, oldSalesEmail);
  assert(`* run as Turf sales, a build saying "${HIDDEN}": delivered as this checkout's builder makes it`, sameBut(s.html, expected), s.html && J(cardLines(s.html)));
  s = await runAs({ turf: 'level3' }, preEmail);
  assert('* run as Turf level 3: delivered byte for byte as built, crew named', s.res.status === 'sent' && s.html === preEmail, J(s.res));
  s = await runAs({ turf: 'sales' }, sEmail);
  assert('run as Turf sales, this checkout\'s build: delivered byte for byte as built', s.html === sEmail, J(s.res));
  s = await runAs({ turf: 'sales' }, oldNoted);
  assert('* run as Turf sales, a build holding a level 3 note: delivered with no AI box, exactly as this checkout\'s builder makes it with no note',
    typeof s.html === 'string' && !AI_WORDS.test(s.html) && sameBut(s.html, expected), s.html && (s.html.match(/.{0,120}(AI Scheduling|Action:).{0,160}/s) || [''])[0]);
  s = await runAs({ turf: 'level3' }, l3Noted);
  assert('* run as Turf level 3 with its note: delivered byte for byte as built', s.res.status === 'sent' && s.html === l3Noted, J(s.res));
  // A Paving Daily PM schedule.
  const PAVE_SCHED = { report_type: 'paving_daily_pm', division: 'paving' };
  s = await runAs({ paving: 'sales' }, prePave, PAVE_SCHED);
  assert('* a paving_daily_pm schedule run as Paving sales, the page\'s build naming the crew: delivered with no Crew or Equipment line, nobody named',
    s.res.status === 'sent' && typeof s.html === 'string' && !/>Crew</.test(s.html) && !/>Equipment</.test(s.html) && !NAMES.test(s.html) && /Sod install/.test(s.html),
    J(s.res) + ' ' + (s.html && J(cardLines(s.html))));
  s = await runAs({ paving: 'sales' }, oldPave, PAVE_SCHED);
  assert(`* run as Paving sales, a build saying "${HIDDEN}": delivered as this checkout's Paving builder makes it`,
    typeof s.html === 'string' && !s.html.includes(HIDDEN) && sameBut(s.html, pExpected), s.html && J(cardLines(s.html)));
  s = await runAs({ paving: 'level3' }, prePave, PAVE_SCHED);
  assert('* run as Paving level 3: delivered byte for byte as built, crew named', s.res.status === 'sent' && s.html === prePave, J(s.res));
  s = await runAs({ paving: 'sales' }, pEmail, PAVE_SCHED);
  assert('run as Paving sales, this checkout\'s build: delivered byte for byte as built', s.html === pEmail, J(s.res));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('  ✗ threw:', err && err.stack || err); process.exit(1); });
