#!/usr/bin/env node
'use strict';
/**
 * Mathis shows only what was asked: the widget half (mathis.js, widget m5),
 * in a real browser, on the Mathis page (mathis.html, the module built into
 * the page) and on a division page (the floating panel a job page carries).
 *
 * Run: node scripts/test-mathis-narrow-widget.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * The owner's words (2026-12-16), on three answers that drew far more than
 * was asked: "just show them what they ask for instead of producing a ton
 * more info than they asked"; "in that prompt i did not ask to see the entire
 * job list with the numbers only the ones over or projecting over budget";
 * "i just want to view the contract files ... I just want a link to view
 * those contracts or view in the prompt is great as well."
 *
 * What it holds the widget to, on both pages:
 *   - a digest the server marks as read only to check (SSE event 'lookup',
 *     JSON 'lookups') draws nothing and is no figure on the map, but is kept
 *     with the answer: the inspector and the feedback list it;
 *   - an answer's figures sit UNDER its words, while it streams and after,
 *     whichever arrives first;
 *   - a file name in a documents result opens the file: GET
 *     /api/document-download?division=&id=&inline=1 with the login's token.
 *     Since widget m16 a name the reader shows (a PDF, a picture, text) opens
 *     in the reader (mathis-preview.js, fetched then), and the new tab (its
 *     opener cleared) is behind the reader's "Open in a new tab"; any other
 *     name (a Word file) opens a tab at the click, as before. A refusal says
 *     why; a tab opened for one is closed; a blocked tab gets a link; the
 *     name is text, never markup; the keyboard opens it too; sorting keeps
 *     each name on its own file;
 *   - a job document read for the answer (a library digest with `open`)
 *     offers Open, and no Download;
 *   - "A dash is not recorded" only where a dash is drawn; "Divisions: ..."
 *     only when more than one is covered or one was left out;
 *   - the explanatory notes (the jobs table's level note, purchase orders,
 *     equipment, employees, documents, a query's) are folded under "About
 *     these figures"; the chart is folded, under the table, on the Mathis page
 *     too; the answer table itself never is.
 *   - a plan set against its bid (widget m23): four columns as the library
 *     drawer has them, a plan item's name only where the bid line's words
 *     do not hold it, every figure on one line, and the Difference column
 *     in view without scrolling, at 1280 and on a 375 px phone.
 *
 * Harness: a stub server serving the repository's own page, widget and map,
 * answering the Mathis endpoints with invented figures (nothing here is
 * DataWatch data) and the document endpoint with a signed address it serves
 * itself. The test runs against whatever files sit beside it: copied into a
 * worktree of an older commit, it runs against that commit's widget.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));

// ── Stand-in digests ────────────────────────────────────────────────────────
const HOSTILE_FILE = '<img src=x onerror="window.__pwned=1">CNX contract.pdf';
const ANSWER_MARK = 'ANSWER-WORDS: Haymaker Field is the one projected over budget.';

const q = (o) => Object.assign({
  kind: 'query', dataset: 'jobs', label: 'Records', query: { filters: [], limit: 50 },
  divisions: ['Paving'], excludedDivisions: [], unreadable: [], loadCapped: false,
  matchedRows: 1, shown: 1, truncated: false, limits: [],
}, o);

// The answer: the one job asked about.
const OVER = q({
  label: 'Jobs projected over budget',
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'projected_overrun', label: 'Projected over budget by', type: 'money' }],
  rows: [{ job: 'Haymaker Field', projected_overrun: 42000 }],
});
// Read only to find it: every job. Never drawn.
const EVERY = q({
  label: 'Every job, checked', matchedRows: 3, shown: 3,
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'projected_overrun', label: 'Projected over budget by', type: 'money' }],
  rows: [{ job: 'Lookup-Only Job One', projected_overrun: -5000 }, { job: 'Lookup-Only Job Two', projected_overrun: -100 },
         { job: 'Haymaker Field', projected_overrun: 42000 }],
});
// A second answer table, arriving after the words have started.
const CO10 = q({
  dataset: 'change_orders', label: 'Change order 10',
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'co_no', label: 'CO', type: 'text' },
            { key: 'amount', label: 'Amount', type: 'money' }],
  rows: [{ job: 'Haymaker Field', co_no: '10', amount: 12500 }],
});
const CO10_DASH = Object.assign({}, CO10, { label: 'Change order 10 (no amount)', rows: [{ job: 'Haymaker Field', co_no: '10', amount: null }] });
// The contract files, each name a link to its file.
const FILES = q({
  dataset: 'documents', label: 'Contract files', matchedRows: 2, shown: 2,
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'filename', label: 'File', type: 'text' },
            { key: 'uploaded_at', label: 'Uploaded', type: 'date' }],
  rows: [{ job: 'CNX Tree Mills 3rd round', filename: HOSTILE_FILE, uploaded_at: '2026-11-02' },
         { job: 'CNX Tree Mills 3rd round', filename: 'Addendum B.pdf', uploaded_at: '2026-11-20' }],
  links: [{ kind: 'vault', division: 'paving', id: 'doc_1' }, { kind: 'vault', division: 'paving', id: 'doc_2' }],
  linkColumn: 'filename',
});
// A file the reader does not show (m16): its name still opens a tab at once.
const FILES_DOCX = q({
  dataset: 'documents', label: 'Change order files', matchedRows: 1, shown: 1,
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'filename', label: 'File', type: 'text' }],
  rows: [{ job: 'Birchwood Lane resurfacing', filename: 'Change order 4.docx' }],
  links: [{ kind: 'vault', division: 'paving', id: 'doc_4' }],
  linkColumn: 'filename',
});
// A job document read for the answer (read_job_document).
const VAULT_READ = {
  kind: 'library', mode: 'read', notice: 'stand-in',
  document: { id: 'doc_9', title: 'CNX <b>Tree</b> Mills contract.pdf', kind: 'pdf', pages: 3, pageLabel: 'page', ocr: false, status: 'ready', downloadable: false },
  fromChunk: 1, nextChunk: null, text: '[page 1] Stand-in contract text.',
  results: [{ documentId: 'doc_9', title: 'CNX <b>Tree</b> Mills contract.pdf', page: 1, pageLabel: 'page', chunkNo: 1, kind: 'pdf',
              ocr: false, downloadable: false, snippet: 'Stand-in contract text.' }],
  covers: ['the text of one job document'], downloadable: false,
  open: { kind: 'vault', division: 'paving', id: 'doc_9' },
};
// More rows than shown: the count note is explanation, folded.
const TRUNC = q({
  label: 'Contracts', matchedRows: 9, shown: 2, truncated: true,
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'contract', label: 'Contract', type: 'money' }],
  rows: [{ job: 'Alpha', contract: 100000 }, { job: 'Bravo', contract: 200000 }],
});
// A grouped answer across two divisions, with a chart.
const GROUPED = q({
  dataset: 'daily_entries', label: 'Hours by job', query: { group_by: ['job'] }, divisions: ['Paving', 'Turf Management'],
  columns: [{ key: 'job', label: 'Job', type: 'text' }, { key: 'h', label: 'Hours', type: 'number' }],
  rows: [{ job: 'Alpha', h: 4 }, { job: 'Bravo', h: 8 }], matchedRows: 5, groupCount: 2, shown: 2, totals: { h: 12 },
});
const LEFT_OUT = Object.assign({}, CO10, { label: 'Change orders, one division left out',
  excludedDivisions: [{ division: 'Pinetree', reason: 'needs level 1' }] });
// An owner (admin of every division): the engine's `divisions` is every
// division the query READ, all nine, though both files are one paving job's.
const NINE = ['Turf Management', 'Paving', 'Kiewit Pinetree', 'Kiewit Mansio', 'Quarry', 'Dust Control', 'Trucking', 'Intercompany', 'Purchase Orders'];
const FILES_OWNER = Object.assign({}, FILES, { label: 'Contract files (owner)', divisions: NINE });

// A plan set against its bid (widget m23, plan_compare): invented quantities,
// one bid line whose words hold the plan item's name, one whose do not, a
// six-digit figure with decimals, and one long unbroken word.
const cmpRow = (costCode, subCode, description, bidQuantity, unit, sheet, item, asWritten, difference, percent) => ({
  costCode, subCode, description, bidQuantity, unit, specs: [], difference, percent, check: difference == null,
  statements: [{ seq: sheet === 'C-102' ? 2 : 1, sheet, key: 'k-' + costCode, kind: 'quantity', item, asWritten }],
});
const LONG_WORD = 'GEOTEXTILEFABRICUNDERLAYMENTTYPEIIWOVEN';
const PLAN_CMP = {
  kind: 'plans', mode: 'compare', notice: 'Outside material.', set: { id: 41, title: 'Sample North Field Plans' },
  compare: {
    linkState: 'linked', link: { division: 'turf', divisionName: 'Turf Management', id: 't-100', name: 'Sample North Field', number: 'T-100' },
    bid: true, match: { state: 'ready', stale: false }, notInBid: [], orphans: [], scope: [], unmatchedLines: 0,
    rows: [
      cmpRow('100', '01', 'TOPSOIL AND SEED', 1200, 'SY', 'C-101', 'TOPSOIL', '1,350 SY', 150, 12.5),
      cmpRow('200', null, 'EROSION CONTROL', 123456.78, 'LF', 'C-101', 'SILT FENCE', '350 LF', -123106.78, -99.7),
      cmpRow('300', '02', 'SYNTHETIC TURF', 80000, 'SF', 'C-102', 'SYNTHETIC TURF', '8,900 SY', null, null),
      cmpRow('400', null, LONG_WORD, 13145.67, 'SY', 'C-102', LONG_WORD, '12,500 SY', -645.67, -4.9),
    ],
  },
};
const CO10_OWNER = Object.assign({}, CO10, { label: 'Change order 10 (owner)', divisions: NINE.slice(0, 4) });
// Grouped by division: each row names its division already.
const BY_DIVISION = q({
  dataset: 'daily_entries', label: 'Hours by division', query: { group_by: ['division'] }, divisions: ['Paving', 'Turf Management'],
  columns: [{ key: 'division', label: 'Division', type: 'text' }, { key: 'h', label: 'Hours', type: 'number' }],
  rows: [{ division: 'Paving', h: 4 }, { division: 'Turf Management', h: 8 }], matchedRows: 5, groupCount: 2, shown: 2, totals: { h: 12 },
});
// Where the digest says which divisions its matched rows come from.
const ROWS_ONE = Object.assign({}, GROUPED, { label: 'Hours by job, rows from one', rowDivisions: ['Paving'] });
const ROWS_TWO = Object.assign({}, GROUPED, { label: 'Hours by job, rows from two', rowDivisions: ['Paving', 'Turf Management'] });
// A division's figures with every subject (level 1/2: no job money).
const JOBS = {
  kind: 'jobs', division: 'paving', view: 'basic', totalProjects: 2, truncated: false, unavailableParts: [],
  rows: [{ name: 'Haymaker Field', jobNumber: 'P-10', contract: 500000 }, { name: 'CNX Tree Mills', jobNumber: 'P-11', contract: 250000 }],
  purchaseOrders: { count: 1, totalValue: 1390, byStatus: { Open: 1 },
    rows: { rows: [{ poNumber: 'PO-1', supplier: 'Fisher', job: 'Haymaker Field', status: 'Open', value: 1390 }], total: 1, truncated: false },
    bySupplier: { rows: [{ supplier: 'Fisher', value: 1390 }], total: 1, truncated: false } },
  equipment: { count: 1, catalogue: { rows: [{ name: 'Paver 7' }], total: 1, truncated: false }, costVisible: false, hoursVisible: false,
    byJob: { rows: [], total: 0, truncated: false } },
  employees: { count: 1, payVisible: false, roster: { rows: [{ name: 'R. Diaz' }], total: 1, truncated: false },
    byJob: { rows: [], total: 0, truncated: false } },
  documents: { count: 1, totalMB: 1.5, byJob: { rows: [{ job: 'CNX Tree Mills', count: 1 }], total: 1, truncated: false },
    recent: { rows: [{ filename: 'CNX contract.pdf', job: 'CNX Tree Mills', uploadedBy: 'jsmith', uploadedAt: '2026-12-01' }], total: 1, truncated: false } },
};
const NOTES = [
  'Cost and profit are not included at your access level',
  'Value ordered is quantity',
  'Unit costs and equipment cost are not included',
  'Pay rates and labor cost are not available',
  'File names and counts only',
];

// ── The stub server ─────────────────────────────────────────────────────────
function startStub() {
  const S = { script: null, posts: [], downloads: [], feedback: [], download: null, assets: [] };
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const readBody = req => new Promise(r => { let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { try { r(JSON.parse(raw)); } catch { r(null); } }); });
  let base = '';
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-module') {
      const sp = u.searchParams;
      if (sp.get('catalog')) return json(res, 200, {
        fieldOnly: false,
        divisions: [{ division: 'paving', name: 'Paving', level: 'basic', means: 'the division’s figures', narrows: true }],
        datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'basic' }, { key: 'documents', label: 'Documents', bestTier: 'basic' }],
      });
      if (sp.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') return json(res, 403, { error: 'No library for this login.' });
    if (p === '/api/ai/mathis-feedback' && req.method === 'POST') { S.feedback.push(await readBody(req)); return json(res, 200, { ok: true }); }
    if (p === '/api/document-download') {
      S.downloads.push({ path: req.url, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization || '' });
      if (S.download) return json(res, S.download.status, S.download.body);
      const id = u.searchParams.get('id');
      return json(res, 200, { url: base + '/signed/' + encodeURIComponent(id) + '.txt?sig=stand-in', filename: id, contentType: 'text/plain', inline: true, expiresIn: 300 });
    }
    if (p.startsWith('/signed/')) return file(res, 'Stand-in signed file ' + p, 'text/plain; charset=utf-8');
    if (p === '/api/ai/mathis' && req.method === 'POST') {
      const body = await readBody(req);
      S.posts.push(body);
      const sc = S.script || {};
      if (sc.json) return json(res, 200, sc.json);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      const send = (e, d) => { try { res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`); } catch { /* closed */ } };
      for (const [e, d, at] of sc.sse || []) {
        setTimeout(() => { send(e, d); if (e === 'done') res.end(); }, at);
      }
      return;
    }
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    // A division page as the job pages load the widget: plain mathis.js, no
    // module slot, its own division.
    if (p === '/division.html') return file(res, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Paving</title>' +
      '<script>const DIVISION = \'paving\';</script><script src="mathis.js" defer></script></head><body><h1>Paving</h1></body></html>',
      'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, src('mathis.js'), 'text/javascript; charset=utf-8');
    // The reader (m16), fetched by the widget only when a file is previewed;
    // not there in a commit before it.
    if (p === '/mathis-preview.js' && fs.existsSync(path.join(ROOT, 'mathis-preview.js'))) {
      S.assets.push(p);
      return file(res, src('mathis-preview.js'), 'text/javascript; charset=utf-8');
    }
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => {
    base = 'http://127.0.0.1:' + server.address().port;
    r({ server, S, base });
  }));
}
module.exports = { startStub };

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  main(chromium).catch(e => { console.error(e); process.exit(1); });
}

async function main(chromium) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const EXPECTED = /Failed to load resource: the server responded with a status of (403|404|500)/;

  const SSE = (...events) => ({ sse: events });
  const done = at => ['done', { threadId: 42, turnsRemaining: null }, at];

  async function open(where, script, viewport) {
    S.script = script; S.posts = []; S.downloads = []; S.feedback = []; S.download = null; S.assets = [];
    const ctx = await browser.newContext({ viewport: viewport || { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    const p = await ctx.newPage();
    p.setDefaultTimeout(8000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    await p.addInitScript(() => {
      localStorage.setItem('fct_token', 't');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'preview' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
      window.__figs = [];
      // An element is folded away when a closed <details> holds it below its summary.
      window.__folded = el => {
        for (let n = el; n; n = n.parentElement) {
          if (n.tagName === 'DETAILS' && !n.open && !(n.firstElementChild && n.firstElementChild.contains(el))) return true;
        }
        return false;
      };
    });
    await p.goto(base + (where === 'module' ? '/mathis.html' : '/division.html'));
    await p.waitForFunction(() => window.Mathis && typeof window.Mathis.ask === 'function', null, { timeout: 8000 });
    // The module page's row by the prompt, once the catalogue has answered.
    if (where === 'module') await p.waitForSelector('#mathis-module .mathis-scope', { timeout: 6000 }).catch(() => {});
    await p.waitForTimeout(300);
    // The map's hook (or none, on a division page), watched: it is told of
    // drawn figures only.
    await p.evaluate(() => {
      const M = window.Mathis, before = M.onFigures;
      M.onFigures = d => { window.__figs.push(d && d.label); if (typeof before === 'function') before(d); };
    });
    return p;
  }
  const close = p => p.context().close();
  async function ask(p, text, o = {}) {
    await p.evaluate(t => window.Mathis.ask(t), text);
    if (o.wait === false) return;
    await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 10000 });
    await p.waitForTimeout(120);
  }
  const panelText = p => p.evaluate(() => document.getElementById('mathis-log').textContent);
  const notesWith = (p, phrase) => p.evaluate(ph =>
    [...document.querySelectorAll('#mathis-log .mathis-note')].filter(n => n.textContent.includes(ph))
      .map(n => ({ folded: window.__folded(n), about: Boolean(n.closest('details.mathis-about')) })), phrase);

  const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
  async function section(name, fn) {
    if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
  }

  for (const where of ['module', 'division']) {
    const W = where === 'module' ? '[Mathis page] ' : '[division page] ';

    // ── 1. A lookup over the stream ─────────────────────────────────────────
    await section(W + 'a lookup event draws nothing, and is kept with the answer', async () => {
      const p = await open(where, SSE(['step', { label: 'Reading jobs' }, 0], ['lookup', EVERY, 40], ['figures', OVER, 80],
        ['text', { text: ANSWER_MARK }, 140], done(200)));
      await ask(p, 'Which jobs are projected to finish over budget?');
      const t = await panelText(p);
      ok('the answer\'s table is drawn, and only it: one table, no row of the lookup',
        (await p.$$eval('#mathis-log .mathis-tbl', els => els.length)) === 1 && t.includes('Haymaker Field')
          && !/Lookup-Only Job|Every job, checked/.test(t), t.slice(0, 300));
      ok('  the map hook is told of the drawn figures only',
        JSON.stringify(await p.evaluate(() => window.__figs)) === JSON.stringify([OVER.label]), JSON.stringify(await p.evaluate(() => window.__figs)));
      // m41: under More (⋯) on the answer's quiet row.
      await p.click('#mathis-log .mathis-quiet button.mathis-more >> nth=-1');
      await p.click('#mathis-log .mathis-more-menu:not([hidden]) button:text-is("Show the figures I used")');
      const raw = await p.textContent('#mathis-log .mathis-raw');
      ok('  "Show the figures I used" lists what was only checked, beside what is shown',
        /Lookup-Only Job One/.test(raw) && /"checked"/.test(raw) && /Jobs projected over budget/.test(raw), raw.slice(0, 200));
      // m41: thumbs down asks what went wrong; Send sends it.
      await p.click('#mathis-log .mathis-quiet button[aria-label="Wrong or unhelpful"]');
      await p.click('#mathis-log .mathis-why button.mathis-why-b.send');
      await p.waitForTimeout(250);
      const fb = S.feedback[S.feedback.length - 1] || {};
      ok('  and the feedback carries it, apart from the digests drawn',
        Array.isArray(fb.lookups) && fb.lookups[0] && fb.lookups[0].label === EVERY.label
          && Array.isArray(fb.digests) && fb.digests.length === 1 && fb.digests[0].label === OVER.label, JSON.stringify(fb).slice(0, 200));
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });

    // ── 2. Lookups in a JSON answer ─────────────────────────────────────────
    await section(W + 'JSON lookups draw nothing, and are kept with the answer', async () => {
      const p = await open(where, { json: { ok: true, answer: ANSWER_MARK, threadId: 7, digests: [OVER], lookups: [EVERY], turnsRemaining: null } });
      await ask(p, 'Which jobs are projected to finish over budget?');
      const t = await panelText(p);
      ok('one table, the answer\'s; nothing of the lookup on screen',
        (await p.$$eval('#mathis-log .mathis-tbl', els => els.length)) === 1 && !/Lookup-Only Job/.test(t), t.slice(0, 300));
      ok('  the map hook is told of the drawn figures only',
        JSON.stringify(await p.evaluate(() => window.__figs)) === JSON.stringify([OVER.label]));
      await p.click('#mathis-log .mathis-quiet button.mathis-more >> nth=-1');
      await p.click('#mathis-log .mathis-more-menu:not([hidden]) button:text-is("Show the figures I used")');
      ok('  the inspector lists the lookup', /Lookup-Only Job Two/.test(await p.textContent('#mathis-log .mathis-raw')));
      await close(p);

      // An answer resting only on what it checked: nothing drawn, still listed.
      const p2 = await open(where, { json: { ok: true, answer: 'None of your jobs is projected over budget.', threadId: 8, digests: [], lookups: [EVERY], turnsRemaining: null } });
      await ask(p2, 'Which jobs are projected to finish over budget?');
      ok('an answer from lookups alone draws no table',
        (await p2.$$eval('#mathis-log .mathis-tbl', els => els.length)) === 0 && !/Lookup-Only/.test(await panelText(p2)));
      ok('  and still offers what it read', (await p2.$$('#mathis-log .mathis-more-menu button:text-is("Show the figures I used")')).length === 1);
      ok('  no page errors', p.errors.length === 0 && p2.errors.length === 0, p.errors.concat(p2.errors).join(' | '));
      await close(p2);
    });

    // ── 3. Figures under the words ──────────────────────────────────────────
    await section(W + 'the figures sit under the answer, while it streams and after', async () => {
      const p = await open(where, SSE(['figures', OVER, 30], ['text', { text: ANSWER_MARK.slice(0, 30) }, 250],
        ['text', { text: ANSWER_MARK.slice(30) }, 1400], ['figures', CO10, 1500], ['text', { text: ' And change order 10.' }, 1600], done(1700)));
      await ask(p, 'over budget, and change order 10', { wait: false });
      await p.waitForFunction(() => /ANSWER-WORDS/.test(document.getElementById('mathis-log').textContent), null, { timeout: 5000 });
      await p.waitForTimeout(150);
      const order = () => p.evaluate(mark => {
        const words = [...document.querySelectorAll('#mathis-log .mathis-msg.it')].find(e => e.textContent.startsWith(mark.slice(0, 12)));
        const tables = [...document.querySelectorAll('#mathis-log .mathis-tbl')];
        return { words: Boolean(words), tables: tables.length,
          under: tables.length > 0 && tables.every(t => Boolean(words && (words.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING))) };
      }, ANSWER_MARK);
      const mid = await order();
      ok('while the words are still arriving, the table that came first is under them',
        await p.evaluate(() => window.Mathis.busy()) && mid.words && mid.tables === 1 && mid.under, JSON.stringify(mid));
      await p.waitForFunction(() => !window.Mathis.busy(), null, { timeout: 8000 });
      const end = await order();
      ok('  and once it is all in, every table is under the words (one answer, not split by a table)',
        end.tables === 2 && end.under && await p.evaluate(m => [...document.querySelectorAll('#mathis-log .mathis-msg.it')]
          .filter(e => e.textContent.includes('ANSWER-WORDS')).length === 1 && document.getElementById('mathis-log').textContent.includes(m + ' And change order 10.'), ANSWER_MARK),
        JSON.stringify(end));
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);

      const j = await open(where, { json: { ok: true, answer: ANSWER_MARK, threadId: 9, digests: [OVER], turnsRemaining: null } });
      await ask(j, 'over budget?');
      const jo = await j.evaluate(mark => {
        const words = [...document.querySelectorAll('#mathis-log .mathis-msg.it')].find(e => e.textContent === mark);
        const t = document.querySelector('#mathis-log .mathis-tbl');
        return Boolean(words && t && (words.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING));
      }, ANSWER_MARK);
      ok('the JSON path lands the same way: words, then figures', jo);
      await close(j);
    });

    // ── 4. A file name opens the file ───────────────────────────────────────
    // m16 (2026-12-18): a name the reader shows (a PDF here) opens the reader,
    // which reads the file through the same request the new tab did; that
    // request and the new tab are behind the reader's "Open in a new tab". A
    // name it does not show (a Word file) opens a tab at the click, as before.
    await section(W + 'a file name opens the file, through the download endpoint', async () => {
      const p = await open(where, { json: { ok: true, answer: 'Here are the contract files.', threadId: 10, digests: [FILES], turnsRemaining: null } });
      await ask(p, 'in the paving division, for the CNX trees mills 3rd round. provide the contract files');
      const names = await p.$$eval('#mathis-log button.mathis-link', els => els.map(e => e.textContent));
      ok('each file name is a link-styled button, its name as text (no markup made of it)',
        names.length === 2 && names[0] === HOSTILE_FILE && names[1] === 'Addendum B.pdf'
          && !(await p.$('#mathis-log img')) && !(await p.evaluate(() => window.__pwned)), JSON.stringify(names));
      ok('  nothing is fetched for the reader until a name is pressed', S.assets.length === 0, JSON.stringify(S.assets));
      const ctx = p.context();
      const pre = () => p.evaluate(() => { const x = document.querySelector('.mpv-root .mpv-pre'); return x ? x.textContent : null; });
      const shut = async () => {
        await p.keyboard.press('Escape');
        await p.waitForSelector('.mpv-root', { state: 'detached', timeout: 5000 });
      };
      await p.click('#mathis-log button.mathis-link >> nth=0');
      await p.waitForSelector('.mpv-root .mpv-pre', { timeout: 8000 });
      let dl = S.downloads[S.downloads.length - 1] || {};
      ok('a click opens the reader, which asks /api/document-download for that file, inline, with the login\'s token',
        dl.query && dl.query.division === 'paving' && dl.query.id === 'doc_1' && dl.query.inline === '1' && dl.auth === 'Bearer t'
          && /^\/api\/document-download\?division=paving&id=doc_1&inline=1$/.test(dl.path), JSON.stringify(dl));
      ok('  and shows the file there, its name as text',
        (await pre()) === 'Stand-in signed file /signed/doc_1.txt'
          && (await p.textContent('.mpv-root .mpv-title')) === HOSTILE_FILE && !(await p.$('.mpv-root img')) && !(await p.evaluate(() => window.__pwned)),
        await pre());
      const n0 = S.downloads.length;
      let [tab] = await Promise.all([ctx.waitForEvent('page', { timeout: 5000 }), p.click('.mpv-root .mpv-top button[aria-label="Open in a new tab"]')]);
      await tab.waitForURL(/\/signed\/doc_1\.txt/, { timeout: 5000 });
      dl = S.downloads[S.downloads.length - 1] || {};
      ok('"Open in a new tab" asks the endpoint for that file, inline, with the token',
        S.downloads.length === n0 + 1 && /^\/api\/document-download\?division=paving&id=doc_1&inline=1$/.test(dl.path) && dl.auth === 'Bearer t', JSON.stringify(dl));
      ok('  and opens its signed address in a new tab that cannot reach back into the page',
        /\/signed\/doc_1\.txt\?sig=stand-in$/.test(tab.url()) && (await tab.evaluate(() => window.opener)) === null, tab.url());
      await tab.close();
      await shut();
      ok('Escape closes the reader and gives the focus back to the name pressed',
        await p.evaluate(() => document.activeElement && document.activeElement.classList.contains('mathis-link') && document.activeElement.dataset.i === '0'));

      // The keyboard: Enter on the second name.
      await p.focus('#mathis-log button.mathis-link >> nth=1');
      await p.keyboard.press('Enter');
      await p.waitForSelector('.mpv-root .mpv-pre', { timeout: 8000 });
      ok('Enter on a file name opens that file', (S.downloads[S.downloads.length - 1] || {}).query.id === 'doc_2' && /doc_2/.test(await pre()));
      await shut();

      // Sorted, each name still opens its own file.
      await p.click('#mathis-log th:text-is("File")');
      await p.click('#mathis-log th:text-is("File")');
      const first = await p.textContent('#mathis-log button.mathis-link >> nth=0');
      await p.click('#mathis-log button.mathis-link >> nth=0');
      await p.waitForSelector('.mpv-root .mpv-pre', { timeout: 8000 });
      const firstId = (S.downloads[S.downloads.length - 1] || {}).query.id;
      ok('after a sort, a name still opens its own file',
        (first === 'Addendum B.pdf' && firstId === 'doc_2') || (first === HOSTILE_FILE && firstId === 'doc_1'), first + ' → ' + firstId);
      await shut();

      // Refused: the reader says why; a tab opened from it is closed again.
      S.download = { status: 403, body: { error: 'You do not have access to this division' } };
      await p.click('#mathis-log button.mathis-link >> nth=0');
      await p.waitForSelector('.mpv-root .mpv-msg.err', { timeout: 8000 });
      const refused = await p.textContent('.mpv-root .mpv-msg.err');
      ok('a refusal says why, in the reader', /You do not have access to this division/.test(refused), refused);
      [tab] = await Promise.all([ctx.waitForEvent('page', { timeout: 5000 }), p.click('.mpv-root .mpv-msg button:text-is("Open in a new tab")')]);
      await tab.waitForEvent('close', { timeout: 5000 }).catch(() => {});
      await p.waitForTimeout(150);
      const err = await p.evaluate(() => { const m = document.querySelector('.mpv-root .mpv-line.err'); return m && !m.hidden ? m.textContent : ''; });
      ok('  its "Open in a new tab" closes the tab it opened and says why there',
        tab.isClosed() && /Could not open/.test(err) && /You do not have access to this division/.test(err), err);
      ok('  the focus stays on the button pressed', await p.evaluate(() => Boolean(document.activeElement && document.activeElement.closest('.mpv-msg'))));
      await shut();

      // A blocked tab: a link to click instead, never the app navigated away.
      S.download = null;
      await p.evaluate(() => { window.open = () => null; });
      await p.click('#mathis-log button.mathis-link >> nth=1');
      await p.waitForSelector('.mpv-root .mpv-pre', { timeout: 8000 });
      await p.click('.mpv-root .mpv-top button[aria-label="Open in a new tab"]');
      // m20: the tab opens with noopener, whose window.open gives null either
      // way, so a blocked one is the tab that never asks (fileTab, 2.5s).
      await p.waitForSelector('.mpv-root .mpv-line a', { timeout: 8000 }).catch(() => {});
      const a = await p.evaluate(() => { const x = document.querySelector('.mpv-root .mpv-line a'); return x ? { href: x.href, rel: x.rel, target: x.target } : null; });
      ok('a tab the browser blocked leaves a link to the file in the reader, and the page where it was',
        a && /\/signed\/doc_/.test(a.href) && /noopener/.test(a.rel) && a.target === '_blank' && /\/(mathis|division)\.html$/.test(p.url()), JSON.stringify(a));
      // Download in the reader: the file it read, saved under its name (the
      // endpoint's filename; the stand-in's is its id).
      const n1 = S.downloads.length;
      const readId = (S.downloads[n1 - 1] || {}).query.id;
      const [saved] = await Promise.all([p.waitForEvent('download', { timeout: 5000 }), p.click('.mpv-root .mpv-top button.mpv-dl')]);
      ok('  Download in the reader saves the file it read, under its name, with no second request',
        /^doc_[12]$/.test(readId) && saved.suggestedFilename() === readId && S.downloads.length === n1, saved.suggestedFilename() + ' vs ' + readId);
      await shut();
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);

      // A Word file is not shown here: its name opens a tab at once.
      const w = await open(where, { json: { ok: true, answer: 'Here is change order 4.', threadId: 25, digests: [FILES_DOCX], turnsRemaining: null } });
      await ask(w, 'open change order 4 for birchwood lane');
      const [wt] = await Promise.all([w.context().waitForEvent('page', { timeout: 5000 }), w.click('#mathis-log button.mathis-link >> nth=0')]);
      await wt.waitForURL(/\/signed\/doc_4\.txt/, { timeout: 5000 });
      const wd = S.downloads[S.downloads.length - 1] || {};
      ok('a Word file\'s name opens a new tab at the click, as before: the endpoint, inline, with the token; no reader',
        /^\/api\/document-download\?division=paving&id=doc_4&inline=1$/.test(wd.path || '') && wd.auth === 'Bearer t'
          && (await wt.evaluate(() => window.opener)) === null && !(await w.$('.mpv-root')) && S.assets.length === 0, JSON.stringify(wd));
      await wt.close();
      ok('  no page errors', w.errors.length === 0, w.errors.join(' | '));
      await close(w);
    });

    // ── 5. A job document read for the answer ───────────────────────────────
    await section(W + 'a job document read for the answer offers Open, not Download', async () => {
      const p = await open(where, { json: { ok: true, answer: 'The contract says this.', threadId: 11, digests: [VAULT_READ], turnsRemaining: null } });
      await ask(p, 'what does the CNX contract say');
      const btns = await p.$$eval('#mathis-log .mathis-src button', els => els.map(e => e.textContent));
      ok('an Open button, and no Download', btns.includes('Open') && !btns.includes('Download'), JSON.stringify(btns));
      ok('  its title is text, not markup',
        (await p.textContent('#mathis-log .mathis-src-t')) === VAULT_READ.results[0].title && !(await p.$('#mathis-log .mathis-src-t b')));
      const [tab] = await Promise.all([p.context().waitForEvent('page', { timeout: 5000 }), p.click('#mathis-log .mathis-src button:text-is("Open")')]);
      await tab.waitForURL(/\/signed\/doc_9\.txt/, { timeout: 5000 });
      const dl = S.downloads[S.downloads.length - 1] || {};
      ok('  Open asks the download endpoint for that file, inline, with the token',
        dl.query && dl.query.division === 'paving' && dl.query.id === 'doc_9' && dl.query.inline === '1' && dl.auth === 'Bearer t', JSON.stringify(dl));
      await tab.close();
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });

    // ── 6. Only the notes that say something here ───────────────────────────
    await section(W + 'the dash note only with a dash; the divisions line only when it matters', async () => {
      const p = await open(where, { json: { ok: true, answer: 'Change order 10 is $12,500.', threadId: 12, digests: [CO10], turnsRemaining: null } });
      await ask(p, 'whats the info under change order #10 in haymaker project');
      let t = await panelText(p);
      ok('a table with no dash says nothing about dashes', !/A dash is not recorded/.test(t) && /\$12,500/.test(t), t.slice(0, 300));
      ok('  one division, none left out: no "Divisions:" line', !/Divisions:/.test(t));
      await close(p);

      const p2 = await open(where, { json: { ok: true, answer: 'No amount is on file.', threadId: 13, digests: [CO10_DASH], turnsRemaining: null } });
      await ask(p2, 'change order 10 amount');
      const dash = await notesWith(p2, 'A dash is not recorded');
      ok('a table with a dash says what it means, in view', dash.length === 1 && !dash[0].folded, JSON.stringify(dash));
      await close(p2);

      const p3 = await open(where, { json: { ok: true, answer: 'Hours.', threadId: 14, digests: [GROUPED], turnsRemaining: null } });
      await ask(p3, 'hours by job');
      const dv = await notesWith(p3, 'Divisions: Paving, Turf Management.');
      ok('two divisions in one table: the "Divisions:" line, in view', dv.length === 1 && !dv[0].folded, JSON.stringify(dv));
      await close(p3);

      const p4 = await open(where, { json: { ok: true, answer: 'Change orders.', threadId: 15, digests: [LEFT_OUT], turnsRemaining: null } });
      await ask(p4, 'change orders');
      t = await panelText(p4);
      ok('one division with another left out: the line, and why the other is not there',
        /Divisions: Paving\./.test(t) && /Not included: Pinetree — needs level 1\./.test(t), t.slice(-300));
      await close(p4);

      // The verifier's case: an owner's one-job file list read all nine
      // divisions; nothing in it mixes them.
      const p5 = await open(where, { json: { ok: true, answer: 'Two contract files.', threadId: 19, digests: [FILES_OWNER], turnsRemaining: null } });
      await ask(p5, 'in the paving division, for the CNX trees mills 3rd round. provide the contract files');
      t = await panelText(p5);
      ok('an owner\'s file list, read across nine divisions, gets no "Divisions:" line',
        (await p5.$$('#mathis-log button.mathis-link')).length === 2 && !/Divisions:/.test(t), t.slice(-300));
      await close(p5);
      const p6 = await open(where, { json: { ok: true, answer: 'Change order 10 is $12,500.', threadId: 20, digests: [CO10_OWNER], turnsRemaining: null } });
      await ask(p6, 'whats the info under change order #10 in haymker project');
      t = await panelText(p6);
      ok('  nor does one change order read across four', /\$12,500/.test(t) && !/Divisions:/.test(t), t.slice(-300));
      await close(p6);

      const p7 = await open(where, { json: { ok: true, answer: 'Hours.', threadId: 21, digests: [BY_DIVISION], turnsRemaining: null } });
      await ask(p7, 'hours by division');
      t = await panelText(p7);
      ok('a total grouped by division already names each: no line', /Turf Management/.test(t) && !/Divisions:/.test(t), t.slice(-300));
      await close(p7);

      const p8 = await open(where, { json: { ok: true, answer: 'Hours.', threadId: 22, digests: [ROWS_ONE], turnsRemaining: null } });
      await ask(p8, 'hours by job');
      t = await panelText(p8);
      ok('a digest whose rows come from one division (rowDivisions) gets no line, however many were read', !/Divisions:/.test(t), t.slice(-300));
      await close(p8);
      const p9 = await open(where, { json: { ok: true, answer: 'Hours.', threadId: 23, digests: [ROWS_TWO], turnsRemaining: null } });
      await ask(p9, 'hours by job');
      ok('  and one whose rows come from two does', (await notesWith(p9, 'Divisions: Paving, Turf Management.')).length === 1);
      await close(p9);
    });

    // ── 6b. The widget claims what it can open ──────────────────────────────
    await section(W + 'every question says this widget opens a file from its name', async () => {
      const p = await open(where, { json: { ok: true, answer: 'Two contract files.', threadId: 24, digests: [FILES], turnsRemaining: null } });
      await ask(p, 'provide the contract files');
      const r = (S.posts[S.posts.length - 1] || {}).renders;
      ok('the request\'s renders are query, library, open and (m16) preview',
        Array.isArray(r) && r.includes('query') && r.includes('library') && r.includes('open') && r.includes('preview'), JSON.stringify(r));
      await close(p);
    });

    // ── 7. Explanations folded ──────────────────────────────────────────────
    await section(W + 'explanatory notes are folded under "About these figures"', async () => {
      const p = await open(where, { json: { ok: true, answer: 'Here is Paving.', threadId: 16, digests: [JOBS], turnsRemaining: null } });
      await ask(p, 'how is paving doing');
      for (const phrase of NOTES) {
        const n = await notesWith(p, phrase);
        ok(`"${phrase}…" is folded under About`, n.length === 1 && n[0].folded && n[0].about, JSON.stringify(n));
      }
      ok('  the jobs table itself is in view, every row of it',
        await p.evaluate(() => {
          const t = document.querySelector('#mathis-log .mathis-tbl');
          return Boolean(t) && !window.__folded(t) && t.querySelectorAll('tbody tr').length === 2;
        }));
      const sums = await p.$$eval('#mathis-log details.mathis-about > summary', els => els.map(e => e.textContent));
      ok('  each fold is called "About these figures", and opens from the keyboard',
        sums.length >= 5 && sums.every(s => s === 'About these figures'), JSON.stringify(sums));
      await p.focus('#mathis-log details.mathis-about > summary >> nth=0');
      await p.keyboard.press('Enter');
      ok('  (Enter opens the first)', await p.evaluate(() => document.querySelector('#mathis-log details.mathis-about').open));
      await close(p);

      const p2 = await open(where, { json: { ok: true, answer: 'Contracts.', threadId: 17, digests: [TRUNC], turnsRemaining: null } });
      await ask(p2, 'contracts');
      const n = await notesWith(p2, 'Showing 2 of 9 matching records.');
      ok('a query\'s notes are folded too, while its caption still says how many are shown',
        n.length === 1 && n[0].folded && /2 of 9 records/.test(await p2.textContent('#mathis-log .mathis-q-cap')), JSON.stringify(n));
      ok('  and the query table is in view',
        await p2.evaluate(() => !window.__folded(document.querySelector('#mathis-log .mathis-tbl'))));
      await close(p2);
    });

    // ── 8. The chart folded, under the table ────────────────────────────────
    await section(W + 'the chart is folded, under the table', async () => {
      const p = await open(where, { json: { ok: true, answer: 'Hours.', threadId: 18, digests: [GROUPED], turnsRemaining: null } });
      await ask(p, 'hours by job');
      const c = await p.evaluate(() => {
        const isFolded = window.__folded;
        const bars = document.querySelector('#mathis-log .mathis-bars');
        const t = document.querySelector('#mathis-log .mathis-tbl');
        return { bars: Boolean(bars), folded: Boolean(bars) && isFolded(bars), tableShown: Boolean(t) && !isFolded(t),
          under: Boolean(bars && t) && Boolean(t.compareDocumentPosition(bars) & Node.DOCUMENT_POSITION_FOLLOWING) };
      });
      ok('the bar chart is drawn folded away', c.bars && c.folded, JSON.stringify(c));
      ok('  under the table, which is in view', c.tableShown && c.under, JSON.stringify(c));
      await p.click('#mathis-log details.mathis-sec > summary');
      ok('  one click opens it', await p.evaluate(() => document.querySelector('#mathis-log .mathis-bars').offsetParent !== null));
      await close(p);
    });
  }

  // ── A plan set against its bid, in the chat (widget m23) ─────────────────
  // The same four columns as the library drawer: the bid line with its code
  // above it, the bid's quantity, what the plans say with the sheet (the
  // item's own name only where the bid line's words do not hold it), and the
  // difference with its percent below it. A figure never breaks inside
  // itself, and the Difference column is in the box without scrolling: on
  // the console and in a job page's floating panel, at 1280 and on a 375 px
  // phone.
  for (const [where, width] of [['division', 1280], ['module', 1280], ['division', 375], ['module', 375]]) {
    const W = (where === 'module' ? '[Mathis page' : '[division page') + ', ' + width + ' px] ';
    await section(W + 'the plan-and-bid table: four columns, figures whole, no name said twice, Difference in view', async () => {
      const p = await open(where, SSE(['figures', PLAN_CMP, 30], ['text', { text: 'Here is the plan against the bid.' }, 80], done(140)),
        { width, height: width < 600 ? 812 : 900 });
      await ask(p, 'compare the North Field plans with the bid');
      await p.evaluate(() => { const t = document.querySelector('#mathis-log .mathis-plans-cmp'); if (t) t.scrollIntoView({ block: 'center' }); });
      const m = await p.evaluate(long => {
        const box = document.querySelector('#mathis-log .mathis-plans-cmp');
        if (!box) return null;
        const b = box.getBoundingClientRect();
        const ths = Array.from(box.querySelectorAll('th'));
        const rows = Array.from(box.querySelectorAll('tbody tr')).map(tr => Array.from(tr.children).map(c => c.innerText.trim()));
        const tops = el => new Set(Array.from(el.getClientRects()).map(r => Math.round(r.top))).size;
        return {
          headers: ths.map(t => t.textContent), rows, boxW: box.clientWidth, boxSW: box.scrollWidth,
          lastRight: Math.round(ths[ths.length - 1].getBoundingClientRect().right), boxRight: Math.round(b.right),
          figs: box.querySelectorAll('.mathis-plans-fig').length,
          broken: Array.from(box.querySelectorAll('.mathis-plans-fig')).filter(f => tops(f) > 1).map(f => f.textContent),
          spill: Array.from(box.querySelectorAll('th, td')).filter(c => c.scrollWidth > c.clientWidth + 1).map(c => c.innerText.trim().slice(0, 24)),
          long: rows.some(r => r[0].replace(/\s+/g, '').includes(long)),
        };
      }, LONG_WORD);
      ok('the table: Bid line, Bid qty, On the plans, Difference', m && JSON.stringify(m.headers) === JSON.stringify(['Bid line', 'Bid qty', 'On the plans', 'Difference']),
        JSON.stringify(m && m.headers));
      const row = d => (m ? m.rows : []).find(r => r[0].endsWith(d)) || [];
      ok('  topsoil: its code above the bid line; "On the plans" is the figure and its sheet, the name not said again',
        row('TOPSOIL AND SEED')[0] === '100 / 01\nTOPSOIL AND SEED' && row('TOPSOIL AND SEED')[2] === '1,350 SY C-101'
          && row('TOPSOIL AND SEED')[3] === '+150\n(+12.5%)', JSON.stringify(row('TOPSOIL AND SEED')));
      ok('  a plan item whose name the bid line does not hold: its name shown above its figure',
        row('EROSION CONTROL')[2] === 'SILT FENCE\n350 LF C-101', JSON.stringify(row('EROSION CONTROL')));
      ok('  every figure on one line (123,456.78 and -123,106.78 among them), the long word kept in its own cell',
        m && m.figs >= 12 && m.broken.length === 0 && m.spill.length === 0 && m.long, JSON.stringify(m && { broken: m.broken, spill: m.spill, figs: m.figs }));
      ok('  the Difference column inside the box, nothing to scroll sideways',
        m && m.boxSW <= m.boxW && m.lastRight <= m.boxRight + 1, JSON.stringify(m && { boxW: m.boxW, boxSW: m.boxSW, lastRight: m.lastRight, boxRight: m.boxRight }));
      ok('  no page errors', p.errors.length === 0, p.errors.join(' | '));
      await close(p);
    });
  }

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
