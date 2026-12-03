#!/usr/bin/env node
'use strict';
/**
 * The Delete Project dialog shows a job's name as text, in a real browser.
 *
 * Run: node scripts/test-delete-dialog-name-browser.js
 *      (skips when playwright is not installed; PW_CHROMIUM picks the browser,
 *       default /opt/pw-browsers/chromium)
 *
 * deleteProject put the job's name into the dialog's HTML as it stood, three
 * times: in two <strong>s and in the input's placeholder="…". So a name with
 * " or < > in it, or text such as &amp;, showed wrong, and one holding markup
 * ran it. With <img src=x onerror=…> in a name, the onerror ran as the dialog
 * opened. A " in a name ended the placeholder, so the rest of the name became
 * attributes of the input, and an onfocus among them ran when the dialog
 * focused the box.
 *
 * Checked on all three division pages, over a stub server that keeps what is
 * saved: each name shows as it is, in both <strong>s and the placeholder; no
 * element or attribute comes from it, and nothing in it runs; typing the name
 * exactly enables Delete Project, while part of it, or its escaped form, does
 * not; Delete Project then deletes that job and no other.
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
const escaped = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
];
// A markup name's handler, if it ever ran, adds its tag to window.__ran.
const ran = tag => `window.__ran=(window.__ran||[]).concat('${tag}')`;
const JOBS = [
  { id: 'q1', name: 'Smith "North" <Field> & Co',            why: 'quotes, angle brackets and an ampersand' },
  { id: 'q2', name: `<img src=x onerror="${ran('img')}">`,   why: 'an <img> whose onerror would run' },
  { id: 'q3', name: `" onfocus="${ran('attr')}" x="`,        why: 'a " that would end the placeholder and add an onfocus' },
  { id: 'q4', name: 'A &amp; B &lt;i&gt;',                   why: 'entities, which must show as typed' },
];
const KEEP = { id: 'pc', name: 'Penn Cambria' };
// Every element the dialog itself has, and the input's own attributes.
const DIALOG_TAGS = ['BUTTON', 'DIV', 'H2', 'INPUT', 'P', 'STRONG'];
const INPUT_ATTRS = ['autocomplete', 'id', 'placeholder', 'spellcheck', 'style', 'type'];

const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT', isPlatformAdmin: true,
  allowedDivisions: ['turf', 'paving', 'kiewit'], divisionRoles: { turf: 'admin', paving: 'admin', kiewit: 'admin' } };

async function run(browser, { file, division, pre }) {
  console.log(`\n${file}`);
  const jobs = [...JOBS, KEEP].map(j => ({ id: j.id, 'project-name': j.name, status: 'In Progress', bidItems: [] }));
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
    // The minute's polls off: nothing reloads the jobs under the test.
    const every = window.setInterval;
    window.setInterval = (fn, ms, ...rest) => (ms >= 60000 ? 0 : every(fn, ms, ...rest));
  }, { user: ADMIN, division });
  // As the real server: a deleted job's record is stored as null, a batch read
  // hands back only the keys it holds, and the key listing names null ones too.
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
      if (m === 'PUT') { try { STORE[key] = JSON.parse(req.postData() || '{}').value; } catch { /* kept */ } }
      return json({ ok: true });
    }
    if (p === '/api/daily-rows') return json(m === 'GET' ? { rows: [], hasMore: false } : { ok: true });
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    return json({ ok: true, value: null, user: null, employees: [], jobs: [], entries: [], rows: [], groups: [] });
  });

  await page.goto((await BASE) + '/' + file);
  await page.waitForFunction(n => typeof _projectsLoaded !== 'undefined' && _projectsLoaded && projectsList.length === n,
    jobs.length, { timeout: 20000 });
  // The views drawn at boot name the jobs too; what they make of these names
  // is not this test's subject. Once their images have loaded or failed, the
  // checks below count only what happens from the first dialog on.
  await page.waitForFunction(() => [...document.images].filter(i => /__ran/.test(i.getAttribute('onerror') || ''))
    .every(i => i.complete), null, { timeout: 10000 }).catch(() => {});
  await sleep(300);
  const bootErrors = errors.length;

  for (const { id, name, why } of JOBS) {
    console.log(`  [${why}: ${name}]`);
    const ranBefore = await page.evaluate(() => (window.__ran || []).slice());
    await page.evaluate(id => deleteProject(id), id);
    await page.waitForSelector('.modal-overlay.open #dp-input');
    // The dialog focuses its input 50 ms after it opens; an <img src=x> in it
    // fails within a round trip to the server.
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'dp-input'
      && [...document.querySelectorAll('.modal-overlay.open img')].every(i => i.complete), null, { timeout: 5000 }).catch(() => {});
    await sleep(150);
    const seen = await page.evaluate(() => {
      const input = document.getElementById('dp-input');
      const overlay = input.closest('.modal-overlay');
      const all = [...overlay.querySelectorAll('*')];
      return {
        strongs: [...overlay.querySelectorAll('strong')].map(s => ({ text: s.textContent, kids: s.children.length })),
        placeholderAttr: input.getAttribute('placeholder'),
        placeholder: input.placeholder,
        inputAttrs: input.getAttributeNames().sort(),
        tags: [...new Set(all.map(e => e.tagName))].sort(),
        handlers: all.flatMap(e => e.getAttributeNames().filter(a => /^on/i.test(a)).map(a => e.tagName + '[' + a + ']')),
        ran: (window.__ran || []).slice(),
        focused: document.activeElement === input,
      };
    });
    ok('the name shows as it is in both places it is named',
      seen.strongs.length === 2 && seen.strongs.every(s => s.text === name && s.kids === 0), JSON.stringify(seen.strongs));
    ok('the input\'s placeholder is the name', seen.placeholderAttr === name && seen.placeholder === name,
      JSON.stringify(seen.placeholderAttr));
    ok('the input has only its own attributes', JSON.stringify(seen.inputAttrs) === JSON.stringify(INPUT_ATTRS),
      seen.inputAttrs.join(', '));
    ok('no element and no handler comes from the name',
      seen.tags.every(t => DIALOG_TAGS.includes(t)) && seen.handlers.length === 0, `tags ${seen.tags.join(',')}; handlers ${seen.handlers.join(',')}`);
    ok('nothing in the name ran, with the input focused',
      seen.focused && JSON.stringify(seen.ran) === JSON.stringify(ranBefore),
      `ran ${JSON.stringify(seen.ran.slice(ranBefore.length))}, focused ${seen.focused}`);

    // Typed: the escaped form does not match, part of the name does not, the
    // whole name does.
    const box = page.locator('#dp-input'), del = page.locator('#dp-confirm');
    ok('Delete Project is disabled before anything is typed', await del.isDisabled());
    await box.fill(escaped(name));
    ok('the name\'s escaped form does not enable it', await del.isDisabled());
    await box.fill('');
    await box.pressSequentially(name.slice(0, -1));
    ok('all of the name but its last character does not enable it', await del.isDisabled());
    await box.press('End');
    await box.pressSequentially(name.slice(-1));
    ok('the whole name typed enables Delete Project',
      await box.inputValue() === name && await del.isEnabled() && await del.evaluate(b => b.style.opacity) === '1',
      JSON.stringify(await box.inputValue()));

    await del.click();
    await sleep(600);
    const after = await page.evaluate(id => ({
      open: !!document.getElementById('dp-input'),
      listed: projectsList.some(p => p.id === id),
    }), id);
    const stored = STORE[`${pre}project_${id}`], index = STORE[`${pre}projects_index`].ids;
    ok('Delete Project deletes the job: off the page, null on the server, off the job index',
      !after.open && !after.listed && stored === null && !index.includes(id),
      JSON.stringify({ open: after.open, listed: after.listed, stored: stored && stored['project-name'], index }));
  }

  const keep = STORE[`${pre}project_${KEEP.id}`];
  ok('the job not deleted is still listed and stored',
    await page.evaluate(id => projectsList.some(p => p.id === id), KEEP.id) && keep && keep['project-name'] === KEEP.name
      && STORE[`${pre}projects_index`].ids.includes(KEEP.id));
  ok('no page errors from the dialogs or the deletes', errors.length === bootErrors, errors.slice(bootErrors).join(' | '));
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
