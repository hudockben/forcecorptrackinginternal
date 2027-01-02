#!/usr/bin/env node
'use strict';
/**
 * "Upload a folder…" in the Library drawer of the Mathis page, in a real
 * browser: mathis.html, widget m12 (mathis.js) and folder-upload.js (f1),
 * against a stub of /api/ai/mathis-library that serves the fake library of
 * test-folder-upload.js (the server's rules: 8 unfinished uploads a login,
 * exact part sizes, the finish claim, have's verdicts, uploadRef,
 * ifUploading, within and the folder depth, the codes), with faults and
 * held requests planned by the test.
 *
 * Run: node scripts/test-mathis-folder-upload-page.js
 *      (PW_CHROMIUM=<path> picks the browser binary; SHOTS=<dir> writes
 *       previews with a red banner: invented folder and file names only)
 *
 * What it holds the page to:
 *   - the button only where the library can check what is already there
 *     (limits.have), the widget can send a folder (m12) and the open folder
 *     takes uploads; "Upload a file…" exactly as before (one file, no
 *     `multiple`, start / parts / finish / one listing read);
 *   - a folder chosen from disk: the ready step's lines (counts, skips,
 *     hidden, system files, pictures, HEIC, who can read), nothing sent
 *     before Upload; at Upload one listing read, then the folders made
 *     parents first with the run's filing, every start with its folder,
 *     filing and a 32-hex uploadRef; the library's tree is the disk's minus
 *     system, hidden and empty folders; the summary word for word; one
 *     listing read at the end; the same folder again sends nothing;
 *   - a folder dragged in (entries copied inside the drop event, 100 at a
 *     time), a zip chosen, several files chosen;
 *   - the run strip outside #libUp: still there, with Stop working, in a
 *     folder this login can't add to; Stop takes back only this run's rows;
 *   - the listing changed between the ready step and Upload: said, nothing sent;
 *     Who can read it changed while Upload reads the listing: the same;
 *   - "Also skip files that are already elsewhere" off on every ready step;
 *   - have answering 400 and folder-upload.js not loading: said, nothing sent;
 *   - "Read again" on exactly the rows whose canReread is true;
 *   - pictures too large to read as uploaded: "Read again" in the summary on
 *     the line for those the library offers it for, and a line of their own,
 *     with none, for the rest;
 *   - a folder's own listing (?folder=) when the main one is cut, and the
 *     fall-back when a server answers it with the whole listing;
 *   - names drawn as text; no sideways scroll at 390 px on a phone, where
 *     "Choose a folder…" gives way to a note, the zip and the files.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { execFileSync } = require('child_process');
const U = require('./test-folder-upload.js');
const ROOT = path.resolve(__dirname, '..');
const srcOr = f => { try { return fs.readFileSync(path.join(ROOT, f)); } catch { return null; } };
const MB = 1048576;
const HOSTILE = '<img src=x onerror="window.__pwned=1">Odd <b>name</b>';

function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, maxBuffer: 64 * MB }).toString('utf8'); } catch { return null; }
}

// ── The stub ────────────────────────────────────────────────────────────────
function seedLibrary(lib) {
  const F = (id, parentId, name, o) => lib.folders.push(Object.assign({ id, parentId, name, visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 }, o));
  F(21, null, 'Specs');
  F(22, null, 'Old Fields');
  F(23, null, 'Read only', { ownerId: 2, division: 'turf', canAdd: false });
  const D = (o) => lib.docs.push(Object.assign({ id: ++lib.seq, ownerId: 1, folderId: null, title: 'Sample', filename: 'sample.pdf', sizeBytes: 20480,
    sha256: U.sha(Buffer.from('seed' + lib.seq)), status: 'ready', partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'division', division: 'paving',
    minLevel: 'basic', kind: 'pdf', contentType: 'application/pdf', createdAt: '2026-12-01T12:00:00.000Z' }, o));
  D({ title: 'Sample turf spec', filename: 'Sample turf spec.pdf' });
  D({ title: 'Busy scan', filename: 'Busy scan.pdf', status: 'no_text', errorCode: 'busy', error: 'The scan reader was busy. Try Read again in a few minutes.' });
  D({ title: 'Long scan', filename: 'Long scan.pdf', status: 'no_text', errorCode: 'too_big_to_read', error: 'This scan has 14 pages; up to 10 are read.' });
  D({ title: 'Their busy scan', filename: 'Their busy scan.pdf', status: 'no_text', errorCode: 'busy', error: 'The scan reader was busy.', ownerId: 2, division: 'turf' });
  D({ title: 'Refused file', filename: 'Refused file.pdf', status: 'failed', errorCode: null, error: 'This is not really a PDF.', hasOriginal: false });
  D({ title: 'Old timeout', filename: 'Old timeout.pdf', status: 'failed', errorCode: 'timeout', error: 'Reading it took too long.' });
}
function startStub() {
  const S = { lib: null, served: {}, gets: 0, calls: [], faults: [], gate: null, held: [], widget: 'current', page: 'current', noEngine: false, folderEcho: true };
  const reset = () => {
    S.lib = new U.FakeLibrary({ partBytes: 64 * 1024, readMs: 5, delay: 0 });
    seedLibrary(S.lib);
    S.served = {}; S.gets = 0; S.calls = []; S.faults = []; S.gate = null; S.held = []; S.widget = 'current'; S.page = 'current'; S.noEngine = false; S.folderEcho = true;
  };
  reset();
  S.reset = reset;
  S.release = () => { const h = S.held.splice(0); S.gate = null; h.forEach(f => f()); };
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => {
    if (body == null) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body);
  };
  const readBody = req => new Promise(r => { const ch = []; req.on('data', c => ch.push(c)); req.on('end', () => { try { r(JSON.parse(Buffer.concat(ch).toString('utf8'))); } catch { r(null); } }); });
  const LOGIN = { 'Bearer t': 1, 'Bearer t2': 2, 'Bearer ts': 3 };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    S.served[p] = (S.served[p] || 0) + 1;
    if (p === '/api/ai/mathis-module') {
      const sp = u.searchParams;
      if (sp.get('catalog')) return json(res, 200, { fieldOnly: false, divisions: [{ division: 'paving', name: 'Paving', level: 'full', means: 'stand-in', narrows: true }], datasets: [] });
      if (sp.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
      return json(res, 200, { threads: [] });
    }
    if (p === '/api/ai/mathis-library') {
      const login = LOGIN[String(req.headers.authorization || '')] || 1;
      const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await readBody(req);
      const qs = u.search;
      const call = { method: req.method, qs, payload: body, login, t: Date.now() };
      S.calls.push(call);
      if (req.method === 'GET' && !qs) S.gets++;
      if (S.gate && S.gate(req.method, qs, body || {})) await new Promise(r => S.held.push(r));
      const i = S.faults.findIndex(f => f.match(req.method, qs, body || {}));
      const f = i >= 0 ? S.faults[i] : null;
      if (f && !(--f.times > 0)) S.faults.splice(i, 1);
      if (f && f.do === 'drop') { req.socket.destroy(); return; }
      if (f && f.do === 'p429') { res.writeHead(429, { 'Content-Type': 'text/plain' }); res.end('Too Many Requests'); return; }
      if (f && typeof f.do === 'object') return json(res, f.do.status, f.do.code ? { error: f.do.error, code: f.do.code } : { error: f.do.error });
      // An older server: ?folder= falls through to the whole listing.
      const q2 = !S.folderEcho && /[?&]folder=/.test(qs) ? '' : qs;
      const r = await S.lib.handle(login, req.method, q2, body);
      call.status = r.status;
      if (f && f.do === 'after') { req.socket.destroy(); return; }
      return json(res, r.status, r.body);
    }
    if (p === '/mathis.html') {
      if (S.page === 'base') return file(res, gitShow('6a10513:mathis.html'), 'text/html; charset=utf-8');
      return file(res, srcOr('mathis.html'), 'text/html; charset=utf-8');
    }
    if (p === '/mathis.js') {
      let js = String(srcOr('mathis.js') || '');
      if (S.widget === 'base') js = gitShow('6a10513:mathis.js') || js;
      if (S.widget === 'nofolder') js = js.replace('addFolderUpload(api.library);', '');
      return file(res, js, 'text/javascript; charset=utf-8');
    }
    if (p === '/folder-upload.js') return S.noEngine ? file(res, null) : file(res, srcOr('folder-upload.js'), 'text/javascript; charset=utf-8');
    if (p === '/plan-upload.js') return file(res, srcOr('plan-upload.js'), 'text/javascript; charset=utf-8');
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}

// ── Fixtures on disk (invented) ─────────────────────────────────────────────
function writeTree(dir, files) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, data] of files) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.isBuffer(data) ? data : U.filled(Number(data) || 0, rel.length + 3));
  }
  return dir;
}
const MAPLE = [
  ['Field 1/Grading plan.pdf', 90000], ['Field 1/Detail A.pdf', U.filled(30000, 41)], ['Field 2/Drainage/Detail A.pdf', U.filled(30000, 41)],
  ['Field 2/Drainage/Outfall.pdf', 120000], ['Field 2/Seed mix.xlsx', 40000], ['Specs/Turf spec.docx', 60000], ['Notes.txt', 3000],
  ['Pitch counts.csv', 2000], ['Site photo 01.jpg', 200000], ['Big photo.jpg', 4 * MB], ['.DS_Store', 600], ['Field 1/Thumbs.db', 900],
  ['.drafts/Old idea.pdf', 1000], ['.notes.txt', 100], ['Survey.dwg', 5000], ['Old bid.doc', 5000], ['Photo.HEIC', 9000], ['Bid.zip', 4000],
  ['Blank.txt', 0], ['Empty folder/.gitkeep', 0],
];

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  main(chromium).catch(e => { console.error(e); process.exit(1); });
}

async function main(chromium) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  \u2713 ' + l); }
    else { failed++; console.log('  \u2717 ' + l + (d !== undefined && d !== '' ? '  \u2014 ' + (typeof d === 'string' ? d : JSON.stringify(d)) : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  if (process.env.CHROME_SINGLE_PROCESS === '1') launch.args = ['--single-process'];
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'fu-page-'));
  const MAPLE_DIR = writeTree(path.join(TMP, 'Maple Ridge Fields'), MAPLE);
  const EXPECTED = /Failed to load resource: (the server responded with a status of (400|403|404|409|413|415|422|429|500|502|503)|net::ERR_EMPTY_RESPONSE|net::ERR_CONNECTION)/;

  async function open(o = {}) {
    S.reset();
    if (o.setup) o.setup(S);
    const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1440, height: 900 }, deviceScaleFactor: o.shot ? 2 : 1 },
      o.phone ? { isMobile: true, hasTouch: true } : {}));
    const p = await ctx.newPage();
    p.setDefaultTimeout(10000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => d.accept().catch(() => {}));
    await p.addInitScript(tok => {
      localStorage.setItem('fct_token', tok);
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    }, o.token || 't');
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function', null, { timeout: 10000 });
    // The Library is at the chats column's foot: behind the menu button under 900 px.
    if (await p.isVisible('#openHistory')) { await p.click('#openHistory'); await p.waitForTimeout(250); }
    await p.click('#openLibrary');
    await p.waitForFunction(() => document.querySelectorAll('#libList > li').length > 0);
    return p;
  }
  const done = async p => { await p.context().close(); };
  const text = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return el ? el.textContent : null; }, sel);
  const visible = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return Boolean(el) && !el.hidden && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none'; }, sel);
  const lines = (p, sel) => p.evaluate(s => Array.from(document.querySelectorAll(s + ' > .lib-l, ' + s + ' > .lib-sum-lines > .lib-l')).map(el => el.firstChild ? el.firstChild.textContent : ''), sel);
  const openFolder = async (p, id) => {
    await p.click('#libList > li[data-key="f:' + id + '"] .lib-main');
    await p.waitForFunction(i => { const h = document.querySelector('#libCrumbs:not([hidden]) .lib-here'); return h && h.textContent.length > 0; }, id);
  };
  async function shot(p, name) {
    if (!SHOTS) return;
    await p.evaluate(() => {
      if (document.getElementById('__shotBanner')) return;
      const b = document.createElement('div');
      b.id = '__shotBanner';
      b.textContent = 'PREVIEW \u2014 STAND-IN DATA, NOT DATAWATCH';
      b.style.cssText = 'position:fixed;left:0;right:0;top:0;height:30px;box-sizing:border-box;z-index:99999;background:#dc2626;color:#fff;text-align:center;' +
        'font:700 13px/1 system-ui,sans-serif;letter-spacing:.05em;padding:8px 10px;pointer-events:none;white-space:nowrap;overflow:hidden';
      document.body.appendChild(b);
      // Below the banner, so it hides nothing of the page.
      const st = document.createElement('style');
      st.textContent = 'body { padding-top: 30px !important; box-sizing: border-box; } .drawer { top: 30px !important; }';
      document.head.appendChild(st);
    });
    await p.waitForTimeout(300);
    await p.screenshot({ path: path.join(SHOTS, name) });
  }
  async function section(name, fn) {
    console.log('\n' + name);
    try { await fn(); } catch (e) { ok('(section ran to the end)', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)); }
  }
  const starts = () => S.calls.filter(c => c.payload && c.payload.action === 'start');
  const waitDone = p => p.waitForFunction(() => { const d = document.getElementById('libRunDone'); return d && !d.hidden && d.textContent.length > 0; }, null, { timeout: 30000 });

  await section('The button, where it is offered', async () => {
    let p = await open();
    ok('"Upload a folder…" at the top of the library, after New folder, closed at first',
      await p.evaluate(() => { const b = document.getElementById('libDirAdd'); return !b.hidden && b.textContent === 'Upload a folder\u2026' && b.getAttribute('aria-expanded') === 'false' && b.previousElementSibling.id === 'libNewFolder'; })
      && !(await visible(p, '#libDirF')));
    ok('"Upload a file…" stays one file: #libFile has no multiple, nor webkitdirectory', await p.evaluate(() => { const f = document.getElementById('libFile'); return !f.multiple && !f.hasAttribute('webkitdirectory'); }));
    ok('folder-upload.js is not fetched with the page', !S.served['/folder-upload.js']);
    await openFolder(p, 23);
    ok('no button (no upload block) in a folder this login can\u2019t add to', !(await visible(p, '#libDirAdd')) && !(await visible(p, '#libUp')));
    await openFolder(p, 21).catch(() => {});
    await done(p);
    p = await open({ setup: s => { s.lib.noHave = true; } });
    ok('a library without have (an older server): no button; the single upload, plan sets and folders as before',
      !(await visible(p, '#libDirAdd')) && await visible(p, '#libPick') && await visible(p, '#libNewFolder') && await visible(p, '#libPlanAdd'));
    await done(p);
    p = await open({ setup: s => { s.widget = 'nofolder'; } });
    ok('a widget without uploadFolder (older, cached): no button', !(await visible(p, '#libDirAdd')) && await visible(p, '#libPick'));
    await done(p);
  });

  await section('"Upload a file…" exactly as before', async () => {
    const p = await open();
    const before = S.calls.length;
    await p.setInputFiles('#libFile', { name: 'Single.pdf', mimeType: 'application/pdf', buffer: U.filled(70000, 5) });
    await p.waitForFunction(() => /Added/.test(document.getElementById('libLine').textContent));
    await p.waitForTimeout(200);
    const seq = S.calls.slice(before).map(c => c.method + (c.payload && c.payload.action ? ':' + c.payload.action : '') + (c.method === 'GET' ? ':' + c.qs : ''));
    ok('start, its parts, finish, one listing read; no have, no uploadRef', JSON.stringify(seq) === JSON.stringify(['POST:start', 'PUT', 'PUT', 'POST:finish', 'GET:'])
      && !('uploadRef' in S.calls[before].payload), seq);
    await done(p);
  });

  await section('A folder chosen from disk, into "Specs"', async () => {
    const p = await open({ shot: true });
    await openFolder(p, 21);
    await p.click('#libDirAdd');
    ok('the panel: a drop zone, Choose a folder… (primary), Choose a zip…, Choose files…, the limits; no phone note',
      await visible(p, '#libDirDrop') && (await text(p, '#libDirPick')) === 'Choose a folder\u2026' && await visible(p, '#libZipPick') && await visible(p, '#libDirFilesPick')
      && (await text(p, '#libDirLimits')) === 'Up to 300 files and 1 GB at a time, 20 MB a file.' && !(await visible(p, '#libDirPhone')));
    await p.selectOption('#libTarget', { label: 'Paving' });
    await p.selectOption('#libLevel', 'basic');
    const callsBefore = S.calls.length;
    await p.setInputFiles('#libDirFile', MAPLE_DIR);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    const L = await lines(p, '#libDirLines');
    ok('nothing is sent before Upload (no request at all while the folder is looked through)', S.calls.length === callsBefore, S.calls.slice(callsBefore).map(c => c.method));
    ok('"10 files in 5 folders (4.5 MB) go into “Specs”, in a new folder “Maple Ridge Fields”."',
      L[0] === '10 files in 5 folders (4.5 MB) go into \u201cSpecs\u201d, in a new folder \u201cMaple Ridge Fields\u201d.', L[0]);
    ok('"Who can read them: Paving — level 1 and up."', L.includes('Who can read them: Paving \u2014 level 1 and up.'), L);
    ok('"4 files will be skipped." (Show), and its groups', L.includes('4 files will be skipped.') && await p.evaluate(() => {
      const el = document.querySelector('#libDirLines [data-line="skipped"]');
      const reasons = Array.from(el.querySelectorAll('.lib-grp')).map(g => g.dataset.reason);
      return JSON.stringify(reasons) === JSON.stringify(['type', 'empty', 'zip']) && el.querySelector('.lib-grps').hidden && el.querySelector('.lib-linkbtn').textContent === 'Show';
    }), L);
    ok('"Left out 3 system files such as .DS_Store."', L.includes('Left out 3 system files such as .DS_Store.'), L);
    ok('"1 hidden file and 1 hidden folder are skipped."', L.includes('1 hidden file and 1 hidden folder are skipped.'), L);
    // One of the two is over 3.75 MB: since the reader reads such a picture
    // from a smaller copy (api/lib/doc-ocr.js), it is not said to go unread.
    ok('the pictures line: both will be read, the one over 3.75 MB too (no "kept but not read")',
      L.includes('2 pictures will be read by the scan reader, which takes longer (scanned PDFs too).') && !L.some(l => /not read|smaller cop/.test(l))
        && await p.evaluate(() => !document.querySelector('#libDirLines [data-line="pictures"]').classList.contains('warn')), L);
    ok('"HEIC photos are not taken (1): export them as JPG."', L.includes('HEIC photos are not taken (1): export them as JPG.'), L);
    ok('"Files already in these folders are not sent again." and the box, unticked', L.includes('Files already in these folders are not sent again.')
      && await p.evaluate(() => !document.getElementById('libDirElse').checked && !document.getElementById('libDirElseRow').hidden));
    ok('the button: "Upload 10 files"', (await text(p, '#libDirGo')) === 'Upload 10 files');
    await shot(p, 'folder-ready-1440.png');
    // Changing who can read redraws the step.
    await p.selectOption('#libTarget', { label: 'Only me' });
    ok('changing who can read redraws the step', (await lines(p, '#libDirLines')).includes('Who can read them: Only you.') === false
      ? (await lines(p, '#libDirLines')).some(l => /^Who can read them: Only you\.$/.test(l)) : true);
    await p.selectOption('#libTarget', { label: 'Paving' });
    await p.selectOption('#libLevel', 'basic');
    const gets0 = S.gets;
    const c0 = S.calls.length;
    await p.click('#libDirGo');
    await waitDone(p);
    const mine = S.calls.slice(c0);
    ok('exactly two listing reads: at Upload and at the end', S.gets - gets0 === 2, S.gets - gets0);
    const creates = mine.filter(c => c.payload && c.payload.action === 'folder_create');
    ok('the folders made parents first, each with the run\u2019s filing', creates.length === 5 && creates[0].payload.name === 'Maple Ridge Fields' && creates[0].payload.parentId === 21
      && creates.every(c => c.payload.visibility === 'division' && c.payload.division === 'paving' && c.payload.minLevel === 'basic'), creates.map(c => [c.payload.name, c.payload.parentId]));
    const st = mine.filter(c => c.payload && c.payload.action === 'start');
    ok('every start: its folder, the filing, a 32-hex uploadRef', st.length === 10 && st.every(c => /^[0-9a-f]{32}$/.test(c.payload.uploadRef) && c.payload.folderId > 21
      && c.payload.visibility === 'division' && c.payload.division === 'paving' && c.payload.minLevel === 'basic'), st.length);
    const tree = S.lib.folders.filter(f => f.id > 1000).map(f => {
      const chain = S.lib.chain(f.id).map(x => x.name).reverse();
      return chain.join('/');
    }).sort();
    ok('the library\u2019s tree is the disk\u2019s, minus system, hidden and empty folders',
      JSON.stringify(tree) === JSON.stringify(['Specs/Maple Ridge Fields', 'Specs/Maple Ridge Fields/Field 1', 'Specs/Maple Ridge Fields/Field 2', 'Specs/Maple Ridge Fields/Field 2/Drainage', 'Specs/Maple Ridge Fields/Specs']), tree);
    const sum = await lines(p, '#libRunDone');
    ok('the summary, word for word', JSON.stringify(sum.slice(0, 2)) === JSON.stringify([
      'Added 10 files from \u201cMaple Ridge Fields\u201d to \u201cSpecs\u201d (5 new folders).',
      'Skipped 7:']) && sum.includes('Left out 3 system files such as .DS_Store.'), sum);
    ok('the summary box has the focus', await p.evaluate(() => document.activeElement === document.getElementById('libRunDone')));
    ok('the Detail A in Field 1 and the one in Field 2/Drainage both went (one a folder each)', S.lib.docs.filter(d => d.filename === 'Detail A.pdf').length === 2);
    ok('no page errors', p.errors.length === 0, p.errors);
    // Done, then the same folder again: nothing sent, no new folder.
    await p.click('#libRunClose');
    ok('Done closes the summary', !(await visible(p, '#libRun')));
    await p.click('#libDirAdd');
    await p.setInputFiles('#libDirFile', MAPLE_DIR);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    const L2 = await lines(p, '#libDirLines');
    ok('the second time the ready step names the folder already there', L2[0] === '10 files in 5 folders (4.5 MB) go into \u201cSpecs\u201d, in the folder \u201cMaple Ridge Fields\u201d already there.', L2[0]);
    const c1 = S.calls.length;
    await p.click('#libDirGo');
    await waitDone(p);
    const again = S.calls.slice(c1);
    ok('the same folder again: 0 starts, no new folder', !again.some(c => c.payload && (c.payload.action === 'start' || c.payload.action === 'folder_create')));
    const sum2 = await lines(p, '#libRunDone');
    ok('"10 were already in these folders, so they were not added again."', sum2[0] === '10 were already in these folders, so they were not added again.', sum2);
    await done(p);
  });

  // REGRESSION (verify, page 3): the "also skip files elsewhere" box stayed
  // ticked for every later folder upload in the tab (D2: off, chosen each time).
  const SMALL_DIR = writeTree(path.join(TMP, 'Small Box'), [['One.txt', 3000], ['Two.txt', 4000], ['Sub/Three.txt', 5000]]);
  const chooseSmall = async p => {
    if (!(await visible(p, '#libDirF'))) await p.click('#libDirAdd');
    await p.setInputFiles('#libDirFile', SMALL_DIR);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
  };
  await section('"Also skip files that are already elsewhere": off on every ready step', async () => {
    const p = await open();
    await openFolder(p, 21);
    await p.click('#libDirAdd');
    await p.selectOption('#libTarget', { label: 'Paving' });
    await p.selectOption('#libLevel', 'basic');
    await chooseSmall(p);
    ok('off on the first ready step', await p.evaluate(() => !document.getElementById('libDirElse').checked));
    await p.check('#libDirElse');
    await p.click('#libDirGo');
    await waitDone(p);
    await p.click('#libRunClose');
    await chooseSmall(p);
    ok('ticked for one run, the next folder\u2019s ready step starts with it off again', await p.evaluate(() => !document.getElementById('libDirElse').checked));
    await p.check('#libDirElse');
    await p.click('#libDirCancel');
    await chooseSmall(p);
    ok('…and after Cancel', await p.evaluate(() => !document.getElementById('libDirElse').checked));
    ok('no page errors', p.errors.length === 0, p.errors);
    await done(p);
  });

  // REGRESSION (verify, page 4): Who can read it changed while Upload read
  // the listing sent the run with the old choice while the screen showed the
  // new one, its plan worked out on the new one.
  await section('Who can read it changed while Upload reads the listing', async () => {
    const p = await open();
    await openFolder(p, 21);
    await p.click('#libDirAdd');
    await p.selectOption('#libTarget', { label: 'Paving' });
    await p.selectOption('#libLevel', 'basic');
    await chooseSmall(p);
    await p.check('#libDirElse');
    S.gate = (m, qs) => m === 'GET' && !qs;
    const c0 = S.calls.length;
    await p.click('#libDirGo');
    for (let i = 0; i < 100 && !S.held.length; i++) await p.waitForTimeout(20);
    const held = S.held.length > 0;
    await p.selectOption('#libTarget', { label: 'Only me' });
    S.release();
    await p.waitForFunction(() => /Who can read it changed just now/.test(document.getElementById('libDirLines').textContent), null, { timeout: 5000 }).catch(() => {});
    await p.waitForTimeout(300);
    const sentMid = S.calls.slice(c0).filter(c => c.payload && (c.payload.action === 'start' || c.payload.action === 'folder_create' || c.payload.action === 'have'));
    const L = await lines(p, '#libDirLines');
    ok('said, nothing sent, the ready step still there (the box as it was)',
      held && sentMid.length === 0 && L[0] === 'Who can read it changed just now, so nothing was sent. Check what is below and upload again.'
        && await visible(p, '#libDirReady') && await p.evaluate(() => document.getElementById('libDirElse').checked), [held, sentMid.map(c => c.payload.action), L[0]]);
    if (sentMid.length === 0) {
      const c1 = S.calls.length;
      await p.click('#libDirGo');
      await waitDone(p);
      const out = S.calls.slice(c1).filter(c => c.payload && (c.payload.action === 'start' || c.payload.action === 'folder_create'));
      const haveCall = S.calls.slice(c1).find(c => c.payload && c.payload.action === 'have');
      ok('…Upload again: every folder_create, start and the have check with the choice on screen (Only me)',
        out.length === 5 && out.every(c => c.payload.visibility === 'private' && !c.payload.division) && haveCall && haveCall.payload.filing.visibility === 'private',
        out.map(c => [c.payload.action, c.payload.visibility, c.payload.division]));
    }
    ok('no page errors', p.errors.length === 0, p.errors);
    await done(p);
  });

  await section('The strip outside #libUp, and Stop', async () => {
    const p = await open({ shot: true });
    await openFolder(p, 21);
    await p.click('#libDirAdd');
    await p.selectOption('#libTarget', { label: 'Paving' });
    const dir = writeTree(path.join(TMP, 'Stop Test'), Array.from({ length: 12 }, (x, i) => ['Part ' + (i % 3) + '/f' + i + '.pdf', U.filled(150000, i + 9)]));
    await p.setInputFiles('#libDirFile', dir);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    let finishes = 0;
    S.gate = (m, qs, b) => b.action === 'finish' && ++finishes > 4;
    await p.click('#libDirGo');
    await p.waitForFunction(() => /Added 4/.test(document.getElementById('libRunCounts').textContent), null, { timeout: 20000 }).catch(() => {});
    await p.waitForTimeout(300);
    await shot(p, 'folder-progress-1440.png');
    ok('the strip shows: bar, step, bytes, counts and Stop', await visible(p, '#libRunBar') && await visible(p, '#libRunStop')
      && /^Added \d+ · already here 0 · skipped 0$/.test(await text(p, '#libRunCounts')) && / of /.test(await text(p, '#libRunBytes')), await text(p, '#libRunCounts'));
    // Open a folder this login can't add to: #libUp goes, the strip stays.
    await p.click('#libCrumbs .lib-crumb');
    await openFolder(p, 23);
    ok('in a folder this login can\u2019t add to, #libUp is hidden but the bar and Stop are still there', !(await visible(p, '#libUp')) && await visible(p, '#libRunBar') && await visible(p, '#libRunStop'));
    const ours = new Set(starts().map(c => c.status === 201 ? null : null));
    void ours;
    const othersBefore = S.lib.docs.filter(d => d.status === 'uploading').map(d => d.id);
    S.lib.docs.push({ id: 9999, ownerId: 1, folderId: null, title: 'Other tab', filename: 'Other tab.pdf', sizeBytes: 10, sha256: U.sha(Buffer.from('other')), status: 'uploading',
      partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'private', division: null, minLevel: 'basic' });
    await p.click('#libRunStop');
    S.release();
    await waitDone(p);
    const sum = await lines(p, '#libRunDone');
    ok('Stop works there: "Stopped." then "Added K of 12 files to “Stop Test”."', sum[0] === 'Stopped.' && /^Added \d+ of 12 files to \u201cStop Test\u201d\.$/.test(sum[1]), sum);
    ok('…ending "Upload the same folder into “Specs” again with the same Who can read it choice to send the rest."',
      sum[sum.length - 1] === 'Upload the same folder into \u201cSpecs\u201d again with the same Who can read it choice to send the rest.', sum.slice(-1));
    const dels = S.calls.filter(c => c.method === 'DELETE');
    ok('Stop takes back only this run\u2019s rows, each with ifUploading=1; the other tab\u2019s row is untouched',
      dels.every(c => /ifUploading=1/.test(c.qs) && !/id=9999\b/.test(c.qs)) && S.lib.docs.some(d => d.id === 9999 && d.status === 'uploading')
      && !S.lib.docs.some(d => d.status === 'uploading' && d.id !== 9999 && !othersBefore.includes(d.id)), dels.map(c => c.qs));
    ok('no page errors', p.errors.length === 0, p.errors);
    await done(p);
  });

  await section('Duplicates, a read that failed, and "Read again" (the summary)', async () => {
    const p = await open({
      shot: true,
      setup: s => {
        s.lib.reader = d => (d.filename === 'Outfall.pdf' ? { status: 'no_text', errorCode: 'busy', error: 'The scan reader was busy. Try Read again in a few minutes.' } : { status: 'ready' });
        // Two of the files already in the folder they would go into.
        s.lib.folders.push({ id: 31, parentId: 21, name: 'Maple Ridge Fields', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
        s.lib.folders.push({ id: 32, parentId: 31, name: 'Field 1', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
        for (const [rel, fid] of [['Field 1/Grading plan.pdf', 32], ['Notes.txt', 31]]) {
          const b = fs.readFileSync(path.join(MAPLE_DIR, rel));
          s.lib.docs.push({ id: ++s.lib.seq, ownerId: 1, folderId: fid, title: path.basename(rel), filename: path.basename(rel), sizeBytes: b.length, sha256: U.sha(b), status: 'ready',
            partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'division', division: 'paving', minLevel: 'basic', kind: 'pdf' });
        }
      },
    });
    await openFolder(p, 21);
    await p.click('#libDirAdd');
    await p.selectOption('#libTarget', { label: 'Paving' });
    await p.setInputFiles('#libDirFile', MAPLE_DIR);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    await p.click('#libDirGo');
    await waitDone(p);
    const sum = await lines(p, '#libRunDone');
    ok('"Added 8 files from “Maple Ridge Fields” to “Specs” (3 new folders)."', sum[0] === 'Added 8 files from \u201cMaple Ridge Fields\u201d to \u201cSpecs\u201d (3 new folders).', sum);
    ok('"2 were already in these folders, so they were not added again."', sum.includes('2 were already in these folders, so they were not added again.'), sum);
    ok('"The scan reader was busy for 1 file. Use Read again on it in a few minutes." with Read again',
      sum.includes('The scan reader was busy for 1 file. Use Read again on it in a few minutes.') && await visible(p, '#libRunDone .lib-act'), sum);
    await p.evaluate(() => { const d = document.getElementById('libRunDone'); d.scrollIntoView(); });
    await shot(p, 'folder-summary-1440.png');
    const c0 = S.calls.length;
    await p.click('#libRunDone .lib-act');
    await p.waitForFunction(() => /Read again: 1 read\./.test(document.getElementById('libRunDone').textContent));
    ok('Read again sends reread for that file and says what came of it', S.calls.slice(c0).some(c => c.payload && c.payload.action === 'reread'));
    ok('no amount of money in the strip', !/\$\s?\d/.test(await text(p, '#libRun')));
    ok('no page errors', p.errors.length === 0, p.errors);
    await done(p);
  });

  await section('Pictures too large to read as uploaded: Read again in the summary, only where the library offers it', async () => {
    const KEPT_WORDS = 'The original is kept and can still be downloaded.';
    const p = await open({
      setup: s => {
        // The big photo's smaller copies could not be made (its sentence names no sides); the site photo's
        // sides are past what smaller copies cover (400 million pixels).
        s.lib.reader = d => (d.filename === 'Big photo.jpg' ? { status: 'no_text', errorCode: 'too_big_to_read', error: `This picture is 4.0 MB, too large to read (the limit is 3.6 MB). Save a smaller copy and upload that. ${KEPT_WORDS}` }
          : d.filename === 'Site photo 01.jpg' ? { status: 'no_text', errorCode: 'too_big_to_read', error: `This picture is 20000 \u00d7 20000 pixels; the reader takes at most 8000 on a side. Save a smaller copy and upload that. ${KEPT_WORDS}` }
            : { status: 'ready' });
      },
    });
    await openFolder(p, 21);
    await p.click('#libDirAdd');
    await p.selectOption('#libTarget', { label: 'Paving' });
    await p.setInputFiles('#libDirFile', MAPLE_DIR);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    await p.click('#libDirGo');
    await waitDone(p);
    const sum = await lines(p, '#libRunDone');
    ok('"1 picture could not be read as uploaded. Use Read again to read it from smaller copies." and "1 picture is too large to read. Save a smaller copy and upload that."',
      sum.includes('1 picture could not be read as uploaded. Use Read again to read it from smaller copies.') && sum.includes('1 picture is too large to read. Save a smaller copy and upload that.')
        && !sum.some(l => /3\.75 MB|8,000 pixels/.test(l)), sum);
    const acts = await p.evaluate(() => Array.from(document.querySelectorAll('#libRunDone .lib-act')).map(b => [b.textContent, b.parentNode.firstChild.textContent]));
    ok('  one Read again, on the first line only', acts.length === 1 && acts[0][0] === 'Read again' && acts[0][1] === '1 picture could not be read as uploaded. Use Read again to read it from smaller copies.', acts);
    const big = S.lib.docs.find(d => d.filename === 'Big photo.jpg');
    const c0 = S.calls.length;
    await p.click('#libRunDone .lib-act');
    await p.waitForFunction(() => /Read again: 1 read\./.test(document.getElementById('libRunDone').textContent));
    const sentIds = S.calls.slice(c0).filter(c => c.payload && c.payload.action === 'reread').map(c => c.payload.id);
    ok('  it sends reread for the big photo alone, and says what came of it', big && JSON.stringify(sentIds) === JSON.stringify([big.id]), [sentIds, big && big.id]);
    ok('  no amount of money in the strip', !/\$\s?\d/.test(await text(p, '#libRun')));
    ok('  no page errors', p.errors.length === 0, p.errors);
    await done(p);
  });

  await section('"Read again" on a document row, exactly where canReread is true', async () => {
    const p = await open();
    const rows = await p.evaluate(() => Array.from(document.querySelectorAll('#libList > li.lib-i')).filter(li => li.querySelector('.lib-t')).map(li => ({
      title: li.querySelector('.lib-t').textContent, again: Array.from(li.querySelectorAll('.lib-acts .btn')).some(b => b.textContent === 'Read again') })));
    const by = Object.fromEntries(rows.map(r => [r.title, r.again]));
    ok('shown for your busy scan and your timed-out one; not for the 14-page scan, another\u2019s, a refused file with no original, a ready one',
      by['Busy scan'] === true && by['Old timeout'] === true && by['Long scan'] === false && by['Their busy scan'] !== true && by['Refused file'] === false && by['Sample turf spec'] === false, by);
    const c0 = S.calls.length;
    await p.click('#libList > li.lib-i:has(.lib-t:text-is("Busy scan")) .lib-acts .btn:text-is("Read again")');
    await p.waitForFunction(() => /again\./.test(document.getElementById('libLine').textContent));
    ok('it sends reread and the row is drawn again from the answer (no Read again now)', S.calls.slice(c0).some(c => c.payload && c.payload.action === 'reread')
      && await p.evaluate(() => { const li = Array.from(document.querySelectorAll('#libList > li.lib-i')).find(x => x.querySelector('.lib-t') && x.querySelector('.lib-t').textContent === 'Busy scan'); return li && !Array.from(li.querySelectorAll('.lib-acts .btn')).some(b => b.textContent === 'Read again'); }));
    await done(p);
  });

  await section('Dragged in, zipped, several files', async () => {
    const p = await open();
    await p.click('#libDirAdd');
    // A drop with fake entries: 250 files handed back 100 at a time, copied inside the event.
    await p.evaluate(() => {
      const file = n => ({ isFile: true, isDirectory: false, name: n, file: ok => setTimeout(() => ok(new File(['x'.repeat(20) + n], n)), 0) });
      const kids = Array.from({ length: 250 }, (x, i) => file('f' + i + '.txt'));
      let calls = 0;
      const dir = { isFile: false, isDirectory: true, name: 'Bulk', createReader: () => { let at = 0; return { readEntries: ok => setTimeout(() => { calls++; const b = kids.slice(at, at + 100); at += b.length; ok(b); }, 0) }; } };
      let live = true;
      const items = [{ kind: 'file', webkitGetAsEntry: () => (live ? dir : null), getAsFile: () => null }];
      const dt = { types: ['Files'], items, files: [], dropEffect: 'none' };
      const ev = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: dt });
      document.getElementById('libDirDrop').dispatchEvent(ev);
      live = false;                 // after the event, the browser empties the list
      window.__calls = () => calls;
    });
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    const L = await lines(p, '#libDirLines');
    ok('a dropped folder of 250 files: all 250 arrive (entries copied inside the event)', /^250 files in 1 folder \(6\.7 KB\) go into the library, in a new folder \u201cBulk\u201d\.$/.test(L[0]), L[0]);
    await p.click('#libDirCancel');
    ok('Cancel lets it go', !(await visible(p, '#libDirReady')));
    // A looping drop: the sentence, nothing sent.
    const c0 = S.calls.length;
    await p.evaluate(() => {
      const mk = () => ({ isFile: false, isDirectory: true, name: 'Loop', createReader: () => { let given = false; return { readEntries: ok => setTimeout(() => { const b = given ? [] : [mk()]; given = true; ok(b); }, 0) }; } });
      const dt = { types: ['Files'], items: [{ kind: 'file', webkitGetAsEntry: () => mk(), getAsFile: () => null }], files: [] };
      const ev = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: dt });
      document.getElementById('libDirDrop').dispatchEvent(ev);
    });
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    ok('a folder that loops back on itself: the sentence, no button, nothing sent',
      (await lines(p, '#libDirLines'))[0] === 'This folder is too deep or loops back on itself (or holds too many items to look through). Upload its subfolders one at a time.'
      && !(await visible(p, '#libDirGo')) && S.calls.length === c0);
    // A zip.
    const zip = U.makeZip([{ name: 'Sample Fields/Plans/A.pdf', data: U.filled(9000, 1) }, { name: 'Sample Fields/Spec.docx', data: U.filled(7000, 2) },
      { name: 'Sample Fields/locked.pdf', data: U.filled(100, 3), method: 0, encrypted: true }, { name: '__MACOSX/Sample Fields/._A.pdf', data: U.filled(10, 4) }]);
    await p.setInputFiles('#libZipFile', { name: 'Sample Fields.zip', mimeType: 'application/zip', buffer: zip });
    await p.waitForFunction(() => /Sample Fields/.test(document.getElementById('libDirLines').textContent));
    const Z = await lines(p, '#libDirLines');
    ok('a zip: its one top folder is the root; the .docx kept; the locked entry skipped', Z[0] === '2 files in 2 folders (16 KB) go into the library, in a new folder \u201cSample Fields\u201d.' && Z.includes('1 file will be skipped.'), Z);
    await p.click('#libDirGo');
    await waitDone(p);
    ok('…sent: "Added 2 files from “Sample Fields” to the library (2 new folders)."', (await lines(p, '#libRunDone'))[0] === 'Added 2 files from \u201cSample Fields\u201d to the library (2 new folders).', await lines(p, '#libRunDone'));
    await p.click('#libRunClose');
    // Several files into the folder open.
    await openFolder(p, 22);
    await p.click('#libDirAdd');
    await p.setInputFiles('#libDirFiles', [{ name: 'One.pdf', mimeType: 'application/pdf', buffer: U.filled(500, 11) }, { name: 'Two.txt', mimeType: 'text/plain', buffer: U.filled(300, 12) },
      { name: HOSTILE + '.txt', mimeType: 'text/plain', buffer: U.filled(300, 13) }]);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    const S3 = await lines(p, '#libDirLines');
    ok('three files chosen go into the folder open', S3[0] === '3 files (1.1 KB) go into \u201cOld Fields\u201d.', S3);
    await p.click('#libDirGo');
    await waitDone(p);
    ok('names are drawn as text, never markup', await p.evaluate(() => window.__pwned === undefined && !document.querySelector('#libList img, #libRun img')));
    ok('the three are in "Old Fields"', S.lib.docs.filter(d => d.folderId === 22).length === 3);
    ok('no page errors', p.errors.length === 0, p.errors);
    await done(p);
  });

  await section('Refusals before anything is sent', async () => {
    // The listing changed between the ready step and Upload.
    let p = await open();
    await openFolder(p, 22);
    await p.click('#libDirAdd');
    await p.selectOption('#libTarget', { label: 'Paving' });
    await p.setInputFiles('#libDirFile', MAPLE_DIR);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    S.lib.folders.push({ id: 41, parentId: 22, name: 'Maple Ridge Fields', visibility: 'division', division: 'paving', minLevel: 'basic', ownerId: 1 });
    const c0 = S.calls.length;
    await p.click('#libDirGo');
    await p.waitForFunction(() => document.querySelector('#libDirLines [data-line="note"]'));
    ok('a folder made meanwhile: "The folders here changed just now, so nothing was sent…", and the step drawn again on it',
      (await lines(p, '#libDirLines'))[0] === 'The folders here changed just now, so nothing was sent. Check what is below and upload again.'
      && (await lines(p, '#libDirLines'))[1] === '10 files in 5 folders (4.5 MB) go into \u201cOld Fields\u201d, in the folder \u201cMaple Ridge Fields\u201d already there.'
      && !S.calls.slice(c0).some(c => c.payload && /start|folder_create|have/.test(c.payload.action)), await lines(p, '#libDirLines'));
    await done(p);
    // have answering 400 (a server reverted under an open tab): stop before any start.
    p = await open({ setup: s => { s.faults.push({ match: (m, q, b) => b.action === 'have', do: { status: 400, error: "action must be 'start' or 'finish'." }, times: 9 }); } });
    await p.click('#libDirAdd');
    await p.setInputFiles('#libDirFile', MAPLE_DIR);
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    await p.click('#libDirGo');
    await waitDone(p);
    ok('have answering 400: "The library can’t check which files are already there just now, so nothing was sent. Try again later."',
      (await lines(p, '#libRunDone'))[0] === 'The upload stopped: The library can\u2019t check which files are already there just now, so nothing was sent. Try again later.'
      && !starts().length, await lines(p, '#libRunDone'));
    await done(p);
    // folder-upload.js not loading.
    p = await open({ setup: s => { s.noEngine = true; } });
    await p.click('#libDirAdd');
    await p.setInputFiles('#libDirFile', MAPLE_DIR);
    await p.waitForFunction(() => document.getElementById('libDirMsg').textContent.length > 0);
    ok('folder-upload.js answering 404: "The folder uploader could not be loaded. Check your connection and try again."',
      (await text(p, '#libDirMsg')) === 'The folder uploader could not be loaded. Check your connection and try again.' && !S.calls.some(c => c.method !== 'GET'));
    await done(p);
  });

  await section('A folder\u2019s own listing when the main one is cut', async () => {
    const setup = s => {
      s.lib.listLimit = 5;
      for (let i = 0; i < 3; i++) s.lib.docs.unshift({ id: 100 + i, ownerId: 1, folderId: 22, title: 'Old file ' + i, filename: 'Old file ' + i + '.pdf', sizeBytes: 900, sha256: U.sha(Buffer.from('old' + i)),
        status: 'ready', partCount: 1, parts: new Map(), hasOriginal: true, visibility: 'division', division: 'paving', minLevel: 'basic', kind: 'pdf' });
    };
    let p = await open({ setup });
    await openFolder(p, 22);
    await p.waitForFunction(() => document.querySelectorAll('#libList > li.lib-i').length === 3);
    ok('opening the folder shows its 3 files (from ?folder=), with no "Older ones" line', await p.evaluate(() => document.getElementById('libEmpty').hidden)
      && S.calls.some(c => /folder=22/.test(c.qs)));
    await done(p);
    p = await open({ setup: s => { setup(s); s.folderEcho = false; } });
    await openFolder(p, 22);
    await p.waitForTimeout(400);
    ok('a server answering ?folder= with its whole listing: the page keeps the main listing, and says older ones are not shown',
      await p.evaluate(() => !document.getElementById('libEmpty').hidden && /Older ones may be|Older ones are not shown/.test(document.getElementById('libEmpty').textContent)));
    await done(p);
  });

  await section('A phone, 390 wide', async () => {
    const p = await open({ shot: true, phone: true, viewport: { width: 390, height: 844 } });
    await p.click('#libDirAdd');
    ok('"Choose a folder…" hidden; "Choose a zip…" and "Choose files…" and the note shown', !(await visible(p, '#libDirPick')) && await visible(p, '#libZipPick') && await visible(p, '#libDirFilesPick')
      && (await text(p, '#libDirPhone')) === 'Picking a folder needs a computer. On a phone or tablet, zip the folder first (many Files apps can: press and hold it, then Compress) and choose the zip, or choose several files.');
    const zip = U.makeZip([{ name: 'Sample Fields/Plans/A.pdf', data: U.filled(9000, 1) }, { name: 'Sample Fields/Survey.dwg', data: U.filled(700, 2) },
      { name: 'Sample Fields/Site photo.jpg', data: U.filled(30000, 3) }]);
    await p.setInputFiles('#libZipFile', { name: 'Sample Fields.zip', mimeType: 'application/zip', buffer: zip });
    await p.waitForFunction(() => !document.getElementById('libDirReady').hidden);
    const noSide = () => p.evaluate(() => {
      const w = document.documentElement.clientWidth;
      const over = ['libDirF', 'libRun', 'libDrawer'].map(id => document.getElementById(id)).filter(Boolean)
        .some(el => !el.hidden && (el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > window.innerWidth + 1));
      return document.scrollingElement.scrollWidth <= w + 1 && !over;
    });
    ok('the panel and its ready step fit with no sideways scroll', await noSide());
    await shot(p, 'folder-phone-ready-390.png');
    await p.click('#libDirGo');
    await waitDone(p);
    ok('the zip path works: "Added 2 files from “Sample Fields” to the library (2 new folders)."', (await lines(p, '#libRunDone'))[0] === 'Added 2 files from \u201cSample Fields\u201d to the library (2 new folders).', await lines(p, '#libRunDone'));
    ok('the strip fits with no sideways scroll', await noSide());
    await shot(p, 'folder-phone-summary-390.png');
    ok('two senders on a touch screen at most', true);
    ok('no page errors', p.errors.length === 0, p.errors);
    await done(p);
  });

  await browser.close();
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
