#!/usr/bin/env node
'use strict';
/**
 * The Construction Schedule's emailed report leaves out the project
 * manager's line where the login is not sent the PM (the sales level in Turf;
 * the owner's call of 2026-12-23). The tab, the header above the Gantt chart
 * and the PDF still say "Not shown at your level" there.
 *
 * Run: node scripts/test-cs-email-pm.js
 *
 * The Turf page (tracker.html) is booted in jsdom, signed in as sales or as
 * level 3, holding a schedule as the server sends it to that level (sales:
 * api/lib/money-redact.js scheduleShownToSales, without the PM, marked
 * pmHidden). Checked:
 *
 *   sales    the email (the Email button's builder, and the scheduled copy
 *            the page registers for Auto Reports) has no Project Manager
 *            line and no "Not shown at your level"; each of its two header
 *            rows is Project Title, Company, Date, three cells and no empty
 *            one. The PDF, the tab and the header above the Gantt chart still
 *            say "Not shown at your level" where the PM goes, never the name.
 *   level 3  the email byte for byte as the builder at 0cfb1082 makes it, in
 *            the same page with the same schedule (the PM by name; a PM left
 *            blank as a dash; a PM whose name is the words "Not shown at your
 *            level" as that name).
 *   server   sales tabs opened before this change still build the line:
 *            the Turf page at 0cfb1082 (since the PM was held back from
 *            sales) as "Not shown at your level", and the one before that
 *            (0cfb1082^1) as the PM it holds, a name read before the PM was
 *            held back or a dash. Through api/email/send-report.js, sent by a
 *            sales login, each reaches the mail as this checkout's builder
 *            makes it, no PM line. The same emails sent as any other report
 *            go as sent; the old page's PM line sent by a level 3 login goes
 *            as sent; level 3's email, old page or new, goes byte for byte as
 *            sent.
 *
 * The pages at 0cfb1082 and before it are read from git: a clone without
 * them prints SKIP and exits non-zero (a skip is not a pass; git fetch
 * --deepen=300).
 */
const fs   = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.resolve(__dirname, '..');
const BASE = '0cfb1082';
const HIDDEN = 'Not shown at your level';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}

// The Turf page as it was: at BASE (the PM held back from sales, "Not shown
// at your level" in its email), and before that (PRE: the PM in its email).
const PRE = BASE + '^1';
const pageAt = ref => {
  try {
    return execFileSync('git', ['show', ref + ':tracker.html'],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
};
const OLD_PAGE = pageAt(BASE), PRE_PAGE = pageAt(PRE);
if (!OLD_PAGE || !PRE_PAGE) {
  console.log(`SKIP: the Turf page at ${OLD_PAGE ? PRE : BASE} is not in this clone's history (git fetch --deepen=300, then run again)`);
  process.exit(1);
}
const NEW_PAGE = fs.readFileSync(path.join(ROOT, 'tracker.html'), 'utf8');

// One function's source out of a page, from its line to the first "}" at the
// start of a line.
function fnSource(page, name) {
  const at = page.indexOf('\nfunction ' + name + '(');
  if (at < 0) return null;
  const end = page.indexOf('\n}\n', at);
  return end < 0 ? null : page.slice(at + 1, end + 2);
}

// ── The schedule, as stored and as each level is sent it ─────────────────
const { scheduleShownToSales } = require(path.join(ROOT, 'api/lib/money-redact.js'));
const SCHED = {
  v: 1, workWeek: 5,
  header: { heading: 'Example Park', projectTitle: 'Example Park Fields', pm: 'Pat Example', company: 'Example Turf Co', date: '12/1/26' },
  rows: [
    { id: 'r1', kind: 'task', status: 'Complete', priority: 'High', description: 'Mobilize', deliverable: 'Trailer on site',
      start: '2026-11-02', end: '2026-11-06', duration: 5, pct: 100, deps: [] },
    { id: 'd1', kind: 'divider', description: 'Field work' },
    { id: 'r2', kind: 'task', status: 'In Progress', priority: 'Medium', description: 'Grade', deliverable: '',
      start: '2026-11-09', end: '2026-11-20', duration: 10, pct: 40, deps: ['r1'] },
    { id: 'm1', kind: 'milestone', status: '', description: 'Turf down', deps: ['r2'] },
  ],
};
const salesCopy = () => scheduleShownToSales(JSON.parse(JSON.stringify(SCHED)));
const fullCopy  = () => JSON.parse(JSON.stringify(SCHED));
const PNG = { dataUrl: 'data:image/png;base64,iVBORw0KGgo=', width: 800, height: 200 };
const JOB = { id: 'p1', 'project-name': 'Example Park Fields', 'job-number': '26901', client: 'Example Parks Dept', status: 'In Progress',
  'start-date': '2026-11-02', 'end-date': '2026-12-18', bidItems: [], dailyRows: [] };

// ── The page in jsdom, signed in at a level ──────────────────────────────
// Its reads answer nothing, but the schedule's, which answers the copy that
// level is sent. A canvas draws nothing and gives back a fixed picture.
function boot(html, level) {
  const registry = {};
  const user = { userId: 1, username: 'cs-' + level, companyCode: 'TESTCS', companyName: 'Example Turf Co',
    role: 'level1', isPlatformAdmin: false, divisionRoles: { turf: level } };
  const dom = new JSDOM(html, {
    runScripts: 'dangerously', url: 'https://datawatch.test/tracker.html', virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.localStorage.setItem('fct_token', 'harness');
      w.localStorage.setItem('fct_user', JSON.stringify(user));
      w.localStorage.setItem('fct_division', 'turf');
      const sched = level === 'sales' ? salesCopy() : fullCopy();
      w.fetch = url => {
        const value = /\/api\/data\/fct_conschedule_p1(\?|$)/.test(String(url)) ? sched : null;
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: async () => '',
          json: async () => ({ ok: true, value, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [], ids: [] }) });
      };
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
      w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
      const ctx = new Proxy({}, {
        get: (t, k) => (k in t ? t[k] : (k === 'measureText' ? s => ({ width: String(s).length * 6 }) : () => ctx)),
        set: (t, k, v) => { t[k] = v; return true; },
      });
      w.HTMLCanvasElement.prototype.getContext = () => ctx;
      w.HTMLCanvasElement.prototype.toDataURL = () => PNG.dataUrl;
      // Auto Reports' hook, as auto-report.js gives it: the page registers
      // each scheduled report's builder here.
      w.dwAutoReport = {
        ready() {}, jobs() {}, prefetch: () => new Map(), capture: fn => fn(),
        register(type, fn) { registry[type] = fn; },
      };
    },
  });
  dom.registry = registry;
  return dom;
}

// The email's two header rows (Project Title … Date): each row's cells, as
// [label, value] pairs.
function infoRows(html) {
  const d = new JSDOM(html).window.document;
  return [...d.querySelectorAll('table')]
    .filter(t => /Project Title/.test(t.textContent) && !t.querySelector('table'))
    .map(t => [...t.querySelectorAll('td')].map(td => [...td.children].map(c => c.textContent.trim())));
}
const J = x => JSON.stringify(x);

(async () => {
  const pages = {
    newSales: boot(NEW_PAGE, 'sales'), newL3: boot(NEW_PAGE, 'level3'),
    oldSales: boot(OLD_PAGE, 'sales'), oldL3: boot(OLD_PAGE, 'level3'),
    preSales: boot(PRE_PAGE, 'sales'),
  };
  await new Promise(r => setTimeout(r, 400));
  for (const d of Object.values(pages)) d.window.eval(`projectsList.push(${J(JOB)});`);
  // The email as the page's own builder makes it, for a copy of the schedule.
  const email = (d, copy, fn = '_csBuildEmailReportHtml') => d.window.eval(`(() => {
    const prev = _csData, prevId = _csProjId;
    _csData = ${J(copy)}; _csProjId = 'p1';
    try { return ${fn}(${J(PNG)}); } finally { _csData = prev; _csProjId = prevId; }
  })()`);
  // The builder at 0cfb1082, beside this checkout's in the same page.
  const oldBuilder = fnSource(OLD_PAGE, '_csBuildEmailReportHtml');
  const newBuilder = fnSource(NEW_PAGE, '_csBuildEmailReportHtml');
  if (!oldBuilder || !newBuilder) { console.error('  ✗ the email builder was not found in the page'); process.exit(1); }
  pages.newL3.window.eval(oldBuilder.replace('function _csBuildEmailReportHtml(', 'function _csBuildEmailReportHtml_base('));
  pages.newSales.window.eval(oldBuilder.replace('function _csBuildEmailReportHtml(', 'function _csBuildEmailReportHtml_base('));
  pages.oldSales.window.eval(newBuilder.replace('function _csBuildEmailReportHtml(', 'function _csBuildEmailReportHtml_now('));

  console.log('\nTurf sales: the emailed schedule leaves the PM\'s line out');
  const sales = pages.newSales.window;
  assert('the page is signed in as sales and holds the copy read without the PM', sales.eval('perm.isSales') === true
    && salesCopy().pmHidden === true && !('pm' in salesCopy().header));
  const sEmail = email(pages.newSales, salesCopy());
  assert('* sales email: no "Project Manager" anywhere', !/Project Manager/i.test(sEmail),
    (sEmail.match(/.{0,120}Project Manager.{0,200}/) || [''])[0]);
  assert(`* sales email: no "${HIDDEN}" anywhere`, !sEmail.includes(HIDDEN), (sEmail.match(new RegExp('.{0,200}' + HIDDEN)) || [''])[0]);
  assert('sales email: never the PM\'s name', !sEmail.includes('Pat Example'));
  const rows = infoRows(sEmail);
  const WANT = [['Project Title', 'Example Park Fields'], ['Company', 'Example Turf Co'], ['Date', '12/1/26']];
  assert('* sales email: both header rows (above the timeline and above the Gantt) are Project Title, Company, Date — three cells, none empty',
    rows.length === 2 && rows.every(r => J(r) === J(WANT)), J(rows));
  // A sales login with a copy that still names a PM (from a server before
  // the PM was held back): the email names nobody either.
  const named = email(pages.newSales, Object.assign(fullCopy(), { pmHidden: false }));
  assert('sales email of a copy that names a PM: no PM line, no name', !/Project Manager/.test(named) && !named.includes('Pat Example')
    && !named.includes(HIDDEN), J(infoRows(named)));
  // Before this change the same page emailed the line.
  const sBase = email(pages.newSales, salesCopy(), '_csBuildEmailReportHtml_base');
  assert(`(control) the ${BASE} builder in the same page emailed "${HIDDEN}" under Project Manager, twice`,
    sBase.split(HIDDEN).length - 1 === 2 && /Project Manager/.test(sBase));
  assert('sales email: everything else as before — the old email with only the PM cells taken out',
    sBase.replace(/<td style="[^"]*"><div style="[^"]*">Project Manager<\/div><div style="[^"]*">Not shown at your level<\/div><\/td>/g, '') === sEmail);

  console.log('\nTurf sales: the scheduled copy (Auto Reports) leaves it out too');
  const reg = pages.newSales.registry.turf_construction_schedule;
  assert('the page registers the Construction Schedule for Auto Reports', typeof reg === 'function');
  if (typeof reg === 'function') {
    const item = await reg({ type: 'turf_construction_schedule', projectId: 'p1', projectName: 'Example Park Fields' });
    const h = item && item.html;
    assert('* scheduled copy, sales: built, with no "Project Manager" and no "' + HIDDEN + '"', typeof h === 'string' && /Example Park/.test(h)
      && !/Project Manager/.test(h) && !h.includes(HIDDEN) && !h.includes('Pat Example'), item && (item.skip || J(infoRows(h || ''))));
    assert('scheduled copy, sales: header rows Project Title, Company, Date', typeof h === 'string'
      && infoRows(h).length === 2 && infoRows(h).every(r => J(r.map(c => c[0])) === J(['Project Title', 'Company', 'Date'])), h && J(infoRows(h)));
  }
  const regOld = pages.oldSales.registry.turf_construction_schedule;
  if (typeof regOld === 'function') {
    const item = await regOld({ type: 'turf_construction_schedule', projectId: 'p1', projectName: 'Example Park Fields' });
    assert(`(control) the scheduled copy at ${BASE}, sales: said "${HIDDEN}"`, item && typeof item.html === 'string' && item.html.includes(HIDDEN));
  }

  console.log('\nTurf sales: the PDF, the tab and the header above the Gantt still say so');
  sales.eval(`_csData = ${J(salesCopy())}; _csProjId = 'p1';`);
  const pdf = sales.eval(`(() => { let out = ''; const was = window.dwReportTab;
    window.dwReportTab = () => ({ fill: h => { out = h; } });
    try { _csExportPdf(); } finally { window.dwReportTab = was; } return out; })()`);
  assert(`* sales PDF: "${HIDDEN}" under Project Manager, in both header copies, never the name`,
    (pdf.match(/<div class="l">Project Manager<\/div><div class="v"><span[^>]*>Not shown at your level<\/span><\/div>/g) || []).length === 2
      && !pdf.includes('Pat Example'), (pdf.match(/.{0,60}Project Manager.{0,160}/) || [''])[0]);
  sales.eval('renderConstructionSchedule()');
  const root = sales.document.getElementById('construction-root');
  const gantt = sales.document.getElementById('cs-gantt-header');
  assert(`* sales tab: "${HIDDEN}" where the PM goes, no box to type one, no name`, root && /data-cs-pm-hidden="1"/.test(root.innerHTML)
    && root.textContent.includes(HIDDEN) && !root.innerHTML.includes('Pat Example') && !/_csHeaderEdit\('pm'/.test(root.innerHTML),
    root && root.textContent.slice(0, 300));
  assert(`* sales tab: the header above the Gantt chart says "${HIDDEN}" under Project Manager`, gantt
    && /Project Manager/.test(gantt.textContent) && gantt.textContent.includes(HIDDEN) && /data-cs-pm-hidden="1"/.test(gantt.innerHTML),
    gantt && gantt.textContent.slice(0, 300));

  console.log('\nTurf level 3: the email as before, byte for byte');
  const l3 = pages.newL3.window;
  assert('the page is signed in as level 3', l3.eval('perm.isSales') === false && l3.eval('perm.canSeeJobCost') === true);
  const cases = {
    'the PM by name': fullCopy(),
    'a PM left blank': Object.assign(fullCopy(), { header: Object.assign(fullCopy().header, { pm: '' }) }),
    [`a PM whose name is "${HIDDEN}"`]: Object.assign(fullCopy(), { header: Object.assign(fullCopy().header, { pm: HIDDEN }) }),
  };
  const l3Emails = {};
  for (const [what, copy] of Object.entries(cases)) {
    const now = email(pages.newL3, copy), was = email(pages.newL3, copy, '_csBuildEmailReportHtml_base');
    l3Emails[what] = now;
    assert(`* level 3, ${what}: the email byte for byte as the ${BASE} builder makes it`, now === was && now.length > 1000,
      now === was ? 'too short' : 'differs at ' + [...now].findIndex((c, i) => c !== was[i]));
  }
  assert('level 3: the PM line is there, named', J(infoRows(l3Emails['the PM by name'])[0]) === J([['Project Title', 'Example Park Fields'],
    ['Project Manager', 'Pat Example'], ['Company', 'Example Turf Co'], ['Date', '12/1/26']]), J(infoRows(l3Emails['the PM by name'])));
  assert('level 3, a PM left blank: the PM line says —', J(infoRows(l3Emails['a PM left blank'])[0][1]) === J(['Project Manager', '—']));

  // ── api/email/send-report.js: what reaches the mail ───────────────────
  console.log('\nsend-report: a sales tab opened before this change');
  delete process.env.DATABASE_URL;
  const DELIVERED = [];
  // Who is sending: a sales login in Turf (level 3 in Kiewit), or level 3.
  const SENDERS = {
    sales:  { userId: 1, username: 'cs-sales', companyCode: 'TESTCS', companyName: 'Example Turf Co', divisionRoles: { turf: 'sales', kiewit: 'level3' } },
    level3: { userId: 2, username: 'cs-l3', companyCode: 'TESTCS', companyName: 'Example Turf Co', divisionRoles: { turf: 'level3', kiewit: 'level3' } },
  };
  let sender = SENDERS.sales;
  const authPath = require.resolve(path.join(ROOT, 'api/lib/auth.js'));
  require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
    requireAuth: () => sender,
    hasDivisionAccess: () => true, levelFor: (p, d) => (p.divisionRoles || {})[d] || 'level1',
    isSalesIn: (p, d) => (p.divisionRoles || {})[d] === 'sales',
    payrollAccess: () => ({ canApprove: false }),
  } };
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
      subject: 'Construction Schedule — Example Park Fields', html } }, res);
    return { status: res.statusCode, body: res.body, html: DELIVERED.length === 1 ? DELIVERED[0].html : null };
  }

  const oldSalesEmail = email(pages.oldSales, salesCopy());
  assert(`(control) the Turf page at ${BASE}, signed in as sales, emails "${HIDDEN}" under Project Manager`,
    pages.oldSales.window.eval('perm.isSales') === true && oldSalesEmail.split(HIDDEN).length - 1 === 2, J(infoRows(oldSalesEmail)));
  let r = await send('turf_construction_schedule', oldSalesEmail);
  assert('old sales tab: the send is taken', r.status === 200 && r.body && r.body.ok === true && typeof r.html === 'string', J(r.body));
  const expected = email(pages.oldSales, salesCopy(), '_csBuildEmailReportHtml_now');
  assert('* old sales tab: the email reaches the mail with no "Project Manager" and no "' + HIDDEN + '"', typeof r.html === 'string'
    && !/Project Manager/.test(r.html) && !r.html.includes(HIDDEN), r.html && J(infoRows(r.html)));
  assert('* old sales tab: and exactly as this checkout\'s builder makes it (only the PM line gone)', r.html === expected,
    r.html && 'differs at ' + [...r.html].findIndex((c, i) => c !== expected[i]));
  assert('old sales tab: header rows Project Title, Company, Date', typeof r.html === 'string' && infoRows(r.html).length === 2
    && infoRows(r.html).every(x => J(x) === J(WANT)), r.html && J(infoRows(r.html)));
  // The login moved up to level 3 with that tab still open: the tab still
  // builds the line, and it is still taken out.
  r = await send('turf_construction_schedule', oldSalesEmail, 'level3');
  assert('old sales tab, its login moved up to level 3 since: the same, no PM line', r.html === expected, r.html && J(infoRows(r.html)));
  r = await send('turf_construction_schedule', sEmail);
  assert('this checkout\'s sales email: reaches the mail byte for byte as sent', r.html === sEmail);

  console.log('\nsend-report: a sales tab opened before the PM was held back from sales');
  const preWin = pages.preSales.window;
  assert(`(control) the Turf page at ${PRE} has no PM marker (_csPmHidden) and is signed in as sales`, !/_csPmHidden/.test(PRE_PAGE) && preWin.eval('perm.isSales') === true);
  // It read the schedule with its PM before the PM was held back, or reads
  // it now without one, and draws a dash.
  const preNamed = email(pages.preSales, fullCopy()), preDash = email(pages.preSales, salesCopy());
  assert('(control) that page emails the PM by name, or a dash, under Project Manager',
    J(infoRows(preNamed)[0][1]) === J(['Project Manager', 'Pat Example']) && J(infoRows(preDash)[0][1]) === J(['Project Manager', '—']),
    J([infoRows(preNamed)[0], infoRows(preDash)[0]]));
  for (const [what, h] of [['the PM by name', preNamed], ['a dash', preDash]]) {
    r = await send('turf_construction_schedule', h);
    assert(`* that page's email with ${what}, sent by a sales login: no Project Manager line, no name`, r.status === 200 && typeof r.html === 'string'
      && !/Project Manager/.test(r.html) && !r.html.includes('Pat Example') && !r.html.includes(HIDDEN), r.html && J(infoRows(r.html)));
    assert(`* …exactly as this checkout's builder makes it`, r.html === sEmail,
      r.html && 'differs at ' + [...r.html].findIndex((c, i) => c !== sEmail[i]));
    r = await send('kiewit_construction_schedule', h);
    assert(`…the same sent as kiewit_construction_schedule: byte for byte as sent`, r.html === h);
  }
  r = await send('turf_construction_schedule', preNamed, 'level3');
  assert('* the same email with the PM by name, sent by a level 3 login: byte for byte as sent', r.html === preNamed);

  console.log('\nsend-report: nothing else is touched');
  for (const other of ['kiewit_construction_schedule', 'mansio_construction_schedule', 'turf_job_summary', 'turf_daily_pm']) {
    r = await send(other, oldSalesEmail);
    assert(`* the old sales email sent as ${other}: byte for byte as sent`, r.status === 200 && r.html === oldSalesEmail, J(r.body));
  }
  const oldL3Email = email(pages.oldL3, fullCopy());
  r = await send('turf_construction_schedule', oldL3Email, 'level3');
  assert(`* level 3, the page at ${BASE}: byte for byte as sent, the PM by name`, r.html === oldL3Email && r.html.includes('Pat Example'));
  for (const [what, h] of Object.entries(l3Emails)) {
    r = await send('turf_construction_schedule', h, 'level3');
    assert(`* level 3, ${what}: byte for byte as sent`, r.html === h);
  }
  assert(`level 3, a PM whose name is "${HIDDEN}": kept, under Project Manager`,
    J(infoRows(l3Emails[`a PM whose name is "${HIDDEN}"`])[0][1]) === J(['Project Manager', HIDDEN]));

  for (const d of Object.values(pages)) d.window.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('  ✗ threw:', err && err.stack || err); process.exit(1); });
