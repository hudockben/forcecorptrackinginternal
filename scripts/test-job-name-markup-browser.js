#!/usr/bin/env node
'use strict';
/**
 * A job's name is drawn as text wherever a page draws it as it opens, in a
 * real browser.
 *
 * Run: node scripts/test-job-name-markup-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * The division pages escape text for HTML with esc(), and esc() escaped only
 * the double quote. So a job's name was markup wherever a page drew it as
 * text: a job named <img src=x onerror=…> ran its onerror as soon as anyone
 * opened the page, from the Home tab's ticker, jobs table and Upcoming
 * Deadlines job picker and from the mobile job cards; a name such as
 * Smith <Field> lost the <Field>; and one such as "A &amp; B" showed as
 * "A & B", and the deadline picker handed back "A & B" as the job's name.
 *
 * Checked on all three division pages, over a stub server: in the ticker, the
 * jobs table, the deadline picker, the mobile cards and the Project Dashboard's
 * job cards, each name (and each client and PM) shows as it is, no element or
 * attribute comes from one, nothing in one runs, and the picker's value is
 * the name itself. The page raises no error from the time it opens.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT   = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
];
// A name's handler, if it ever ran, adds its tag to window.__ran. The first
// name has no quote in it at all, so escaping the quote alone left it whole.
const JOBS = [
  { id: 'm1', name: '<img src=x onerror=window.__ran=(window.__ran||[]).concat(/bare/.source)>',
    client: '<img src=x onerror=window.__ran=(window.__ran||[]).concat(/client/.source)>', pm: '<b>PM</b> & Co' },
  { id: 'm2', name: `Smith's "North" <Field> & Co`, client: `O'Neil <Sod> & Seed` },
  { id: 'm3', name: 'A &amp; B &lt;i&gt; &#60;b&#62;', client: 'R&amp;D' },
  { id: 'm4', name: 'Penn Cambria', client: 'Penn Cambria SD' },
];
const meta = j => [j.client].filter(Boolean).join(' · ');   // no job numbers here

const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', isPlatformAdmin: true,
  allowedDivisions: ['turf', 'paving', 'kiewit'], divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' } };

async function run(browser, { file, division, pre }) {
  console.log(`\n${file}`);
  const jobs = JOBS.map(j => ({ id: j.id, 'project-name': j.name, client: j.client, ...(j.pm ? { pm: j.pm } : {}),
    status: 'In Progress', bidItems: [] }));
  const STORE = { [`${pre}projects_index`]: { ids: jobs.map(j => j.id), _ts: 1000 } };
  jobs.forEach(j => { STORE[`${pre}project_${j.id}`] = j; });

  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ user, division }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    localStorage.setItem('fct_division', division);
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { user: ADMIN, division });
  await page.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url()), p = u.pathname, m = req.method();
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/data/_batch') {
      const values = {};
      (u.searchParams.get('keys') || '').split(',').forEach(k => { if (k in STORE) values[k] = STORE[k]; });
      return json({ values });
    }
    if (p === '/api/data/_keys') {
      const prefix = u.searchParams.get('prefix') || '';
      return json({ prefix, ids: Object.keys(STORE).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)) });
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'GET') return json({ value: key in STORE ? STORE[key] : null, updated_at: null });
      return json({ ok: true });
    }
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    return json({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });

  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(n => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && projectsList.length === n
    && document.querySelectorAll('#home-content .pt-name').length === n, JOBS.length, { timeout: 20000 });
  // The mobile cards are drawn with the Home tab; the Project Dashboard's cards
  // when it is opened.
  await page.evaluate(() => { if (typeof renderMobileProjCards === 'function') renderMobileProjCards(); });
  await page.click('.tab-btn[data-tab=info]');
  await page.waitForFunction(n => document.querySelectorAll('#proj-root .proj-card-name').length === n, JOBS.length, { timeout: 10000 });
  // Any <img src=x> a name made has failed within a round trip to the server.
  await sleep(800);

  const seen = await page.evaluate(ids => {
    const kids = el => el ? el.children.length : -1;
    const text = el => el ? el.textContent : null;
    return Object.fromEntries(ids.map(id => {
      const onclick = `goToProject('${id}')`;
      const ticks = [...document.querySelectorAll('.tick-item')].filter(e => e.getAttribute('onclick') === onclick);
      const row = [...document.querySelectorAll('#home-content tr')].find(e => e.getAttribute('onclick') === onclick);
      const opt = [...document.querySelectorAll('#dl-proj option')].filter(o => o.value !== '');
      const p = projectsList.find(x => x.id === id);
      const optFor = opt.filter(o => o.textContent === p['project-name']);
      const mob = [...document.querySelectorAll('#mob-proj-cards .mob-proj-card')];
      const mobFor = mob.find(c => (c.querySelector('.mob-proj-card-name') || {}).textContent === p['project-name']);
      return [id, {
        ticks: ticks.map(t => { const s = t.querySelector('.tick-sym'); return { sym: text(s), kids: kids(s), title: t.getAttribute('title') }; }),
        row: row ? { name: text(row.querySelector('.pt-name')), nameKids: kids(row.querySelector('.pt-name')),
                     meta: text(row.querySelector('.pt-meta')), metaKids: kids(row.querySelector('.pt-meta')) } : null,
        options: optFor.map(o => ({ value: o.value, kids: o.children.length })),
        mobile: mobFor ? { kids: kids(mobFor.querySelector('.mob-proj-card-name')),
                           meta: text(mobFor.querySelector('.mob-proj-card-meta')) } : null,
        card: { name: text(document.getElementById('pcn-' + id)), nameKids: kids(document.getElementById('pcn-' + id)),
                meta: text(document.getElementById('pcm-' + id)), metaKids: kids(document.getElementById('pcm-' + id)) },
      }];
    }));
  }, JOBS.map(j => j.id));

  for (const j of JOBS) {
    const s = seen[j.id];
    console.log(`  [${j.name}]`);
    ok('the ticker shows the name as it is (clipped when long), as text',
      s.ticks.length > 0 && s.ticks.every(t => t.kids === 0
        && (t.sym === j.name || (t.sym.endsWith('…') && t.sym.length >= 20 && j.name.startsWith(t.sym.slice(0, -1))))),
      JSON.stringify(s.ticks.slice(0, 1)));
    ok('  and its tooltip starts with the name', s.ticks.every(t => (t.title || '').startsWith(j.name + ' — ')),
      JSON.stringify(s.ticks.length && s.ticks[0].title));
    ok('the jobs table names the job as it is, as text',
      s.row && s.row.name === j.name && s.row.nameKids === 0, JSON.stringify(s.row));
    const pmLine = j.pm ? ` · PM: ${j.pm}` : '';
    ok('  with its client' + (j.pm ? ' and PM' : '') + ' as they are',
      s.row && s.row.meta === meta(j) + pmLine && s.row.metaKids === 0, JSON.stringify(s.row && s.row.meta));
    ok('the deadline picker lists the name once, and its value is the name',
      s.options.length === 1 && s.options[0].value === j.name && s.options[0].kids === 0, JSON.stringify(s.options));
    ok('the mobile job card names it as it is, with its client',
      s.mobile && s.mobile.kids === 0 && s.mobile.meta === meta(j), JSON.stringify(s.mobile));
    ok('the Project Dashboard\'s job card names it as it is, with its client',
      s.card.name === j.name && s.card.nameKids === 0 && s.card.meta === meta(j) && s.card.metaKids === 0, JSON.stringify(s.card));
  }

  const left = await page.evaluate(() => ({
    ran: (window.__ran || []).slice(),
    // An element a name made (its <img>, <Field>, <Sod> or <b>PM</b>), or a
    // handler naming __ran.
    made: [...document.querySelectorAll('img[src="x"], field, sod, b')]
      .filter(e => e.tagName !== 'B' || e.textContent === 'PM').map(e => e.outerHTML.slice(0, 80)),
    handlers: [...document.querySelectorAll('*')].flatMap(e => e.getAttributeNames()
      .filter(a => /^on/i.test(a) && /__ran/.test(e.getAttribute(a))).map(a => e.tagName + '[' + a + ']')),
  }));
  ok('nothing in a name ran', left.ran.length === 0, JSON.stringify(left.ran));
  ok('no element and no handler on the page comes from a name', left.made.length === 0 && left.handlers.length === 0,
    JSON.stringify({ made: left.made.slice(0, 4), handlers: left.handlers.slice(0, 4) }));
  ok('no page errors from the time the page opened', errors.length === 0, errors.slice(0, 4).join(' | '));
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ executablePath: fs.existsSync(CHROME) ? CHROME : undefined });
  try {
    for (const p of PAGES) await run(browser, p);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${failed === 0 ? '✓' : '✗'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
