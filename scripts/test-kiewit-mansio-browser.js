#!/usr/bin/env node
'use strict';
/**
 * Kiewit Mansio's page, in a real browser, beside Kiewit Pinetree's.
 *
 * Run: node scripts/test-kiewit-mansio-browser.js
 *      (skips cleanly when playwright is not installed)
 *
 * Both pages are opened with the same jobs behind them, every request they
 * make recorded:
 *
 *   - Mansio opens for a user the division picker sent to Mansio, and sends
 *     anyone else back to the picker — as Pinetree does for its own;
 *   - it loads Mansio's jobs and draws them, under the name Kiewit Mansio;
 *   - it reads and writes only Mansio's records: every stored key it names is
 *     fct_mansio_*, every request that names a division names mansio, and
 *     none names Pinetree's;
 *   - what it asks the server for is exactly what Pinetree asks for, with the
 *     division swapped: the same page, for a second division;
 *   - a job saved, a daily row added, the lists and the purchase orders saved
 *     land in Mansio's records, each carrying the page's build;
 *   - someone with a role in one Kiewit division only is sent from the
 *     division picker straight to that division's page, and works there at
 *     the role they hold in it;
 *   - where a label has one word, each goes by its own name, Pinetree or
 *     Mansio, and never the "Kiewit" both are: the Financials export's title
 *     and file name, and Mathis's panel.
 *
 * Harness traps (see test-home-boot-draw-browser.js): served over HTTP, not
 * file://, and fct_division must match the page or it bounces to
 * divisions.html.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    res.writeHead(404); return res.end('no');
  }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};

const PAGES = {
  kiewit: { file: 'kiewit-pinetree.html', division: 'kiewit', prefix: 'fct_kiewit_', name: 'Kiewit Pinetree', short: 'Pinetree' },
  mansio: { file: 'kiewit-mansio.html',   division: 'mansio', prefix: 'fct_mansio_', name: 'Kiewit Mansio',   short: 'Mansio' },
};

const ymd = d => d.toISOString().slice(0, 10);
const JOB = {
  id: 'j1', 'project-name': 'Lodge Row 4', 'job-number': 'K-104', status: 'In Progress', 'contract-value': '480000',
  'start-date': ymd(new Date(Date.now() - 30 * 864e5)), 'end-date': '',
  bidItems: [{ id: 'b1', cost_code: '200', sub_code: 'Set Home', quantity: 24, unit_cost: 20000, unit: 'EA', change_orders: [] }],
};
const ROWS = [
  { id: 'r1', _projectId: 'j1', date: ymd(new Date(Date.now() - 3 * 864e5)), cost_code: '200', sub_code: 'Set Home',
    quantity: '2', labor_hours: '40', rate: '30', total_cost: '1200' },
];

const ADMIN = { id: 7, username: 'office', role: 'admin', companyCode: 'FCT',
  isPlatformAdmin: true, allowedDivisions: ['kiewit', 'mansio'], divisionRoles: { kiewit: 'admin', mansio: 'admin' } };

/** Opens a page as `asDivision` (what the picker left in fct_division), recording every request.
 *  With `viaPicker`, signed in as `user` it starts on divisions.html instead and
 *  leaves fct_division to the picker. */
async function open(browser, cfg, asDivision, { user = ADMIN, viaPicker = false } = {}) {
  const ctx  = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = [], reqs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ division, user, viaPicker }) => {
    localStorage.setItem('fct_token', 'x.y.z');
    localStorage.setItem('fct_user', JSON.stringify(user));
    if (!viaPicker) localStorage.setItem('fct_division', division);
  }, { division: asDivision, user, viaPicker });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u   = new URL(req.url());
    const p   = u.pathname;
    const m   = req.method();
    const key = p.startsWith('/api/data/') ? decodeURIComponent(p.slice('/api/data/'.length)) : '';
    const keys = key === '_batch' ? (u.searchParams.get('keys') || '').split(',').filter(Boolean) : [];
    reqs.push({ m, p, q: u.search, key, keys, rev: req.headers()['x-fct-page-rev'] || '', body: req.postData() || '' });
    const json = b => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (m !== 'GET') return json({ ok: true });
    if (p === '/api/daily-rows') return json({ rows: ROWS.map(r => ({ ...r })), hasMore: false });
    if (key === '_batch') {
      const values = {};
      if (keys.includes(cfg.prefix + 'project_j1')) values[cfg.prefix + 'project_j1'] = JOB;
      return json({ values });
    }
    if (key === cfg.prefix + 'projects_index') return json({ value: ['j1'] });
    if (key === cfg.prefix + 'project_j1') return json({ value: JOB });
    if (key === '_keys') return json({ prefix: u.searchParams.get('prefix') || '', ids: u.searchParams.get('prefix') === cfg.prefix + 'project_' ? ['j1'] : [] });
    if (p.startsWith('/api/data/')) return json({ value: null });
    if (p === '/api/purchase-orders') return json({ value: [], purchaseOrders: [] });
    return json({});
  });
  await page.goto((await BASE) + '/' + (viaPicker ? 'divisions.html' : cfg.file));
  return { ctx, page, errors, reqs };
}

// A request, said the same way whichever division made it: the division and
// its key prefix put back to a placeholder.
function sig(r, division) {
  const swap = s => String(s).split(`fct_${division}_`).join('fct_DIV_').split(`division=${division}`).join('division=DIV');
  const q = r.q.replace(/([?&])(_|t|ts|since|v)=[^&]*/g, '$1$2=*');
  return `${r.m} ${r.p}${swap(q)}${r.key === '_batch' ? ' [' + r.keys.map(swap).sort().join(',') + ']' : ''}`.replace(/\/api\/data\/[^\s?]+/, m => swap(m));
}

(async () => {
  const browser = await chromium.launch(CHROME && fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  const seen = {};
  try {
    for (const div of ['kiewit', 'mansio']) {
      const cfg = PAGES[div];
      console.log(`\n${cfg.file}`);

      // Sent here by the picker for another division: back to the picker.
      {
        const other = div === 'kiewit' ? 'mansio' : 'kiewit';
        const b = await open(browser, cfg, other);
        const bounced = await b.page.waitForURL(/divisions\.html/, { timeout: 8000 }).then(() => true, () => false);
        ok(`opened with the picker set to ${other}, it sends the user back to the division picker`, bounced, b.page.url());
        await b.ctx.close();
      }

      const b = await open(browser, cfg, div);
      const settled = await b.page.evaluate(() => _bootReady.then(() => true, e => 'rejected: ' + (e && e.message)))
        .catch(e => 'threw: ' + e.message);
      ok('opened by its own division, it boots', settled === true, settled);
      ok('  and stays', b.page.url().endsWith('/' + cfg.file), b.page.url());
      ok(`  called ${cfg.name}`, (await b.page.title()) === cfg.name
        && await b.page.evaluate(n => (document.querySelector('.brand') || {}).textContent === n, cfg.name), await b.page.title());
      const loaded = await b.page.evaluate(() => (typeof projectsList !== 'undefined' ? projectsList : []).map(p => p['project-name']));
      ok('  with its jobs loaded', loaded.includes('Lodge Row 4'), JSON.stringify(loaded));
      const drawn = await b.page.waitForFunction(() => /Lodge Row 4/.test((document.getElementById('home-content') || document.body).textContent),
        null, { timeout: 8000 }).then(() => true, () => false);
      ok('  and drawn on Home', drawn);

      // Writes, through the page's own functions.
      const before = b.reqs.length;
      await b.page.evaluate(() => {
        const p = projectsList.find(x => x.id === 'j1');
        p.notes = 'Pad poured';
        saveProject('j1');
        // A list is changed one entry at a time (build 6): an operation.
        _listDo(LISTS_KEY, { op: 'add', list: 'field_types', entry: 'Pad' });
        drPost('j1', { id: 'r-new', date: new Date().toISOString().slice(0, 10), cost_code: '200', sub_code: 'Set Home', quantity: '1', labor_hours: '10' });
        savePurchaseOrders();
      });
      await b.page.waitForTimeout(1500);
      const writes = b.reqs.slice(before).filter(r => r.m !== 'GET');
      const wrote = w => writes.some(w);
      ok('a job saved lands in its own record', wrote(r => r.m === 'PUT' && r.key === cfg.prefix + 'project_j1' && /Pad poured/.test(r.body)),
        writes.map(r => r.m + ' ' + r.p + r.q).join(', '));
      ok('  a change to the lists in its own lists, as an operation', wrote(r => r.m === 'POST' && r.key === cfg.prefix + 'lists' && /"op":"add"/.test(r.body)));
      ok('  a daily row in its own division', wrote(r => r.m === 'POST' && r.p === '/api/daily-rows' && r.q === `?division=${div}`));
      ok('  the purchase orders in its own division', wrote(r => r.m === 'PUT' && r.p === '/api/purchase-orders' && r.q === `?division=${div}`));
      ok('  every request to the API carries the page\'s build (X-FCT-Page-Rev)', b.reqs.every(r => /^\d+$/.test(r.rev)),
        b.reqs.filter(r => !/^\d+$/.test(r.rev)).slice(0, 3).map(r => r.p).join(', '));

      // What it named, over the whole visit.
      const other = div === 'kiewit' ? 'mansio' : 'kiewit';
      const named = b.reqs.flatMap(r => [r.key, ...r.keys, ...(r.q.match(/fct_[a-z]+_[a-z_0-9]*/g) || [])]).filter(k => /^fct_/.test(k));
      const foreignKeys = named.filter(k => k.startsWith(`fct_${other}_`) || (/^fct_(kiewit|mansio)_/.test(k) && !k.startsWith(cfg.prefix)));
      ok(`it names no ${PAGES[other].name} record`, foreignKeys.length === 0, foreignKeys.slice(0, 5).join(', '));
      const ownKeys = named.filter(k => k.startsWith(cfg.prefix));
      ok(`  and names its own (${new Set(ownKeys).size} keys)`, new Set(ownKeys).size >= 8, [...new Set(ownKeys)].join(', '));
      const divs = b.reqs.map(r => (/[?&]division=([^&]*)/.exec(r.q) || [])[1]).filter(Boolean);
      ok(`  every request that names a division names ${div}`, divs.length > 3 && divs.every(d => d === div), [...new Set(divs)].join(', '));
      const bodies = b.reqs.filter(r => r.body).map(r => r.body).join('\n');
      ok(`  and nothing it sends names ${PAGES[other].name}'s records`, !bodies.includes(`fct_${other}_`));

      // Its one-word name: the Financials export's title and file name, and
      // Mathis's panel, read as they show (innerText, after the panel's CSS).
      const exportName = await b.page.evaluate(() => _finDivisionLabel()).catch(e => 'threw: ' + e.message);
      ok(`where a label has one word it is ${cfg.short}: "Financials — ${cfg.short}"`, exportName === cfg.short, exportName);
      await b.page.click('#mathis-launch');
      const panel = await b.page.evaluate(() => ({
        head: document.getElementById('mathis-where').innerText,
        greeting: (document.querySelector('#mathis-log .mathis-msg') || {}).innerText || '',
      })).catch(e => ({ error: e.message }));
      ok(`  and in Mathis's panel: "${cfg.short}" at its head, "Ask me about ${cfg.short}" in its greeting`,
        panel.head === cfg.short && panel.greeting.startsWith(`Ask me about ${cfg.short} — `), JSON.stringify(panel));
      ok('  no page errors', !b.errors.length, b.errors.slice(0, 3).join(' | '));

      seen[div] = new Set(b.reqs.slice(0, before).map(r => sig(r, div)));
      await b.ctx.close();
    }

    // A role in one Kiewit division only: the picker sends the user straight
    // to that division's page (it skips itself for a one-division account),
    // and the page works at the role held there — Mansio's own grant, not
    // Pinetree's, read through its DIVISION.
    console.log('\n[a user with a role in one Kiewit division only]');
    for (const div of ['kiewit', 'mansio']) {
      const cfg = PAGES[div];
      const user = { id: 9, username: div + '.crew', role: 'level1', companyCode: 'FCT', isPlatformAdmin: false,
        allowedDivisions: [div], divisionRoles: { [div]: 'level2' } };
      const b = await open(browser, cfg, null, { user, viaPicker: true });
      const landed = await b.page.waitForURL(u => u.pathname.endsWith('/' + cfg.file), { timeout: 8000 }).then(() => true, () => false);
      ok(`a ${cfg.name}-only user is sent from the picker straight to ${cfg.file}`, landed, b.page.url());
      const settled = landed && await b.page.evaluate(() => _bootReady.then(() => true, e => 'rejected: ' + (e && e.message)))
        .catch(e => 'threw: ' + e.message);
      ok('  where it boots and stays', settled === true && b.page.url().endsWith('/' + cfg.file), `${settled} ${b.page.url()}`);
      const level = landed ? await b.page.evaluate(() => [perm.role, !!perm.visibleTabs && !perm.visibleTabs.has('financials')]).catch(() => null) : null;
      ok('  at the role held in that division: level 2, no Financials', JSON.stringify(level) === '["level2",true]', JSON.stringify(level));
      ok('  no page errors', !b.errors.length, b.errors.slice(0, 3).join(' | '));
      await b.ctx.close();
    }

    console.log('\n[the same page, for a second division]');
    const onlyPinetree = [...seen.kiewit].filter(s => !seen.mansio.has(s));
    const onlyMansio   = [...seen.mansio].filter(s => !seen.kiewit.has(s));
    ok(`Mansio asks the server for exactly what Pinetree asks for, the division swapped (${seen.mansio.size} kinds of request)`,
      seen.mansio.size > 10 && !onlyPinetree.length && !onlyMansio.length,
      `only Pinetree: ${onlyPinetree.slice(0, 4).join(' | ')} · only Mansio: ${onlyMansio.slice(0, 4).join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
