#!/usr/bin/env node
'use strict';
/**
 * The library drawer's Trash view (docs8 F3, widget m27), in Chromium, end to
 * end: the page (mathis.html) and the widget (mathis.js) against the real
 * library handler (api/ai/mathis-library.js) over the real Neon driver, its
 * HTTP hop bridged to a local Postgres test database. Nothing leaves this
 * machine; no AI is called (ANTHROPIC_API_KEY is removed).
 *
 * What it holds the drawer to:
 *   - a Trash button in the drawer's head opens the view; while it shows,
 *     the rest of the drawer steps aside; ‹ Library and Escape go back to
 *     the folders (the drawer stays open); closing the drawer closes it;
 *   - the view lists exactly what the server's trash list gives this login
 *     (the files it may put back), nothing more: a company and division
 *     admin sees the shared files, a level 3 who deleted a division file
 *     sees only their own private file, a level 1 sees the empty sentence;
 *   - each entry: its title, file name and size, when and by whom it was
 *     deleted, "Deleted for good on <date>", who can read it when put back;
 *   - Put back: the file is back (into its folder, or at the top), the entry
 *     leaves, the folders are read again; a refusal (put back meanwhile in
 *     another browser) shows the server's own sentence in red and the list
 *     is read again;
 *   - the view reads again on fct-records { kind: 'lib' } and when the page
 *     is shown again; the drawer's own Delete and Put back tell the other
 *     tabs of this browser the same way; when two reads cross, only the
 *     newest answer is drawn;
 *   - a Put back whose answer is lost (a gateway's 504, a dropped
 *     connection) after the server put the file back never says it was not
 *     put back: the folders are read again, and the line says it is no
 *     longer in the trash; one the server never got still says it was not;
 *   - an older server's answer to ?trash=1 (the library listing) and a read
 *     that does not arrive are never drawn as an empty trash; a login the
 *     library refuses (403) gets no Trash button;
 *   - a hostile title in the trash stays text;
 *   - the drawer's Delete says who can put the file back (only its owner for
 *     a file filed in another division's folder);
 *   - a widget without library.trash (m26 and before): no Trash button;
 *   - the app's green for Put back, never purple; a phone, 360 px wide: no
 *     sideways scroll, 40 px to tap.
 *
 * Run: PG_TEST_URL=postgres://fct_test_user:test@localhost/<db with test in its name> \
 *      PW_CHROMIUM=/opt/pw-browsers/chromium node scripts/test-mathis-library-trash-view-browser.js
 *      The database must have auth-schema.sql and neon-schema.sql applied.
 *      This file makes and removes its own company (LTV). All names are
 *      invented. SHOTS=<folder> saves pictures.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);

delete process.env.ANTHROPIC_API_KEY;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-library-trash-view';
process.env.DATABASE_URL = 'postgres://ltv:test@ep-ltv-test.us-east-2.aws.neon.tech/neondb';

const OUT = { log: console.log, error: console.error, info: console.info, warn: console.warn };
let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; OUT.log('  \u2713 ' + label); }
  else { failed++; OUT.log('  \u2717 ' + label + (detail !== undefined ? '  \u2014 ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function captured(fn) {
  const keep = () => {};
  console.info = keep; console.error = keep; console.warn = keep;
  try { return await fn(); } finally { console.info = OUT.info; console.error = OUT.error; console.warn = OUT.warn; }
}

let handler, realNeon, Pool, jwt;
try {
  handler = require(root('api/ai/mathis-library.js'));
  realNeon = require('@neondatabase/serverless');
  ({ Pool } = require('pg'));
  jwt = require('jsonwebtoken');
} catch (err) {
  OUT.log('  \u2717 the library and its drivers load  \u2014 ' + (err && err.message));
  OUT.log('\n0 passed, 1 failed');
  process.exit(1);
}

// A widget without library.trash, as m26 and every one before it: the same
// file with the trash call taken out.
const WIDGET = fs.readFileSync(root('mathis.js'), 'utf8');
const OLD_WIDGET = WIDGET.replace(/\btrash: function \(\) \{/, 'trashNotYet: function () {');

// ── The server the page talks to ────────────────────────────────────────────
const SERVE = { oldWidget: false, oldServer: false };
const CALLS = [];
const trashReads = since => CALLS.slice(since || 0).filter(c => c.method === 'GET' && Object.prototype.hasOwnProperty.call(c.query, 'trash'));
const listReads = since => CALLS.slice(since || 0).filter(c => c.method === 'GET' && !Object.keys(c.query).length);

function mkRes() {
  const res = { statusCode: 200, body: undefined, raw: null, headers: {} };
  res.setHeader = (k, v) => { res.headers[String(k).toLowerCase()] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = b => { if (b != null) res.raw = Buffer.isBuffer(b) ? b : Buffer.from(String(b)); return res; };
  return res;
}
async function callHandler(method, query, body, auth) {
  const res = mkRes();
  await captured(() => handler({ method, headers: { authorization: auth || '' }, query, body }, res));
  const payload = res.raw != null ? res.raw : Buffer.from(JSON.stringify(res.body === undefined ? null : res.body));
  return { status: res.statusCode, body: res.body, payload };
}
const readRaw = req => new Promise(r => { const ch = []; req.on('data', c => ch.push(c)); req.on('end', () => r(Buffer.concat(ch))); req.on('error', () => r(Buffer.alloc(0))); });

function startServer() {
  const file = (res, body, type) => {
    if (body == null) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body);
  };
  const src = f => { try { return fs.readFileSync(root(f)); } catch { return null; } };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-library') {
      const raw = await readRaw(req);
      const query = Object.fromEntries(u.searchParams.entries());
      let body;
      if (raw.length) { try { body = JSON.parse(raw.toString('utf8')); } catch { body = raw.toString('utf8'); } }
      const call = { method: req.method, query, body: body && typeof body === 'object' ? body : {}, at: Date.now() };
      CALLS.push(call);
      // A server from before the trash: ?trash=1 is not known, the library listing answers.
      if (SERVE.oldServer && req.method === 'GET' && Object.prototype.hasOwnProperty.call(query, 'trash')) delete query.trash;
      const out = await callHandler(req.method, query, body, String(req.headers.authorization || ''));
      call.status = out.status;
      call.answer = out.body;
      if (res.destroyed || req.socket.destroyed) return;
      res.writeHead(out.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(out.payload);
      return;
    }
    if (p === '/api/ai/mathis-module') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      const sp = u.searchParams;
      if (sp.get('catalog')) return res.end(JSON.stringify({ fieldOnly: false, divisions: [{ division: 'turf', name: 'Turf', level: 'level3', means: 'stand-in', narrows: true }], datasets: [] }));
      if (sp.get('pulse')) return res.end(JSON.stringify({ asOf: new Date().toISOString(), divisions: [] }));
      return res.end(JSON.stringify({ threads: [] }));
    }
    if (p === '/mathis.html') return file(res, src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, SERVE.oldWidget ? OLD_WIDGET : WIDGET, 'text/javascript; charset=utf-8');
    if (p === '/folder-upload.js') return file(res, src('folder-upload.js'), 'text/javascript; charset=utf-8');
    if (p === '/plan-upload.js') return file(res, src('plan-upload.js'), 'text/javascript; charset=utf-8');
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, base: 'http://127.0.0.1:' + server.address().port })));
}

(async () => {
  // ── Without a browser: the widget and the page ───────────────────────────
  OUT.log('\n[the widget and the page, read as files]');
  const page = fs.readFileSync(root('mathis.html'), 'utf8');
  ok('the widget reads the trash (library.trash: GET ?trash=1), and refuses an answer without the list',
    /trash: function \(\) \{\s*return libFetch\('GET', '\?trash=1'\)\.then\(function \(j\) \{\s*if \(!j \|\| !Array\.isArray\(j\.trash\)\)/.test(WIDGET));
  // m27 (this lane) or a later one (m28: the too-large picture line points to Read again).
  ok('the page loads widget m27 or later', (m => Boolean(m) && Number(m[1]) >= 27)(/<script src="mathis\.js\?v=m(\d+)" defer><\/script>/.exec(page)));
  ok('(setup) the old widget served here has no library.trash', !/\btrash: function \(\) \{/.test(OLD_WIDGET) && OLD_WIDGET !== WIDGET);
  ok('the drawer has a Trash button and a Trash view', /id="libTrashOpen"/.test(page) && /id="libTrash"/.test(page) && /id="libTrashList"/.test(page));
  ok('the trash view draws every value as text (no innerHTML in it)', (() => {
    const at = page.indexOf('// \u2500\u2500 The trash (m27) \u2500\u2500');
    const end = page.indexOf('function uploadFromDrawer(', at);
    return at > 0 && end > at && !/innerHTML|insertAdjacentHTML/.test(page.slice(at, end));
  })());
  ok('no purple in the trash styles', (() => {
    const at = page.indexOf('/* \u2500\u2500 The library\'s trash (m27)');
    const end = page.indexOf('/* \u2500\u2500 The division change log', at);
    const css = at > 0 ? page.slice(at, end) : '';
    return css.length > 0 && !/#(7c3aed|8b5cf6|a855f7|9333ea|6d28d9|a78bfa|c084fc)|purple|violet/i.test(css);
  })());

  const URL_ = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@127.0.0.1:5432/fct_lib_trash_view_test';
  const dbName = (URL_.split('/').pop() || '').split('?')[0];
  if (!/test/i.test(dbName)) throw new Error(`refusing to run against "${dbName}": it does not look like a test database`);
  let chromium;
  try { ({ chromium } = require('playwright')); } catch { OUT.log('playwright not installed \u2014 skipping'); return finish(); }
  const pool = new Pool({ connectionString: URL_, max: 8 });
  const q = (text, values) => pool.query(text, values).then(r => r.rows);
  const RAW = { rowMode: 'array', types: { getTypeParser: () => v => v } };
  const CO = 'LTV';

  realNeon.neonConfig.fetchFunction = async (url, init) => {
    const batch = JSON.parse(init.body);
    const shape = r => ({ command: r.command, rowCount: r.rowCount, rowAsArray: true, fields: (r.fields || []).map(f => ({ name: f.name, dataTypeID: f.dataTypeID })), rows: r.rows || [] });
    if (Array.isArray(batch.queries)) {
      const tx = await pool.connect();
      let out, st = 200;
      try {
        await tx.query('BEGIN');
        const results = [];
        for (const x of batch.queries) results.push(shape(await tx.query({ text: x.query, values: x.params, ...RAW })));
        await tx.query('COMMIT');
        out = JSON.stringify({ results });
      } catch (e) { await tx.query('ROLLBACK').catch(() => {}); st = 400; out = JSON.stringify({ message: e.message, code: e.code }); }
      finally { tx.release(); }
      return new Response(out, { status: st, headers: { 'Content-Type': 'application/json' } });
    }
    let body, status = 200;
    try { body = JSON.stringify(shape(await pool.query({ text: batch.query, values: batch.params, ...RAW }))); }
    catch (e) { status = 400; body = JSON.stringify({ message: e.message, code: e.code }); }
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  };

  const have = await q(`SELECT to_regclass('mathis_library_docs') AS d, to_regclass('mathis_library_folders') AS f`);
  if (!have[0].d || !have[0].f) throw new Error('the database has no library tables: apply auth-schema.sql and neon-schema.sql first');

  async function clearCompany() {
    await q('DELETE FROM mathis_library_docs WHERE company_code = $1', [CO]);
    await q('DELETE FROM mathis_library_folders WHERE company_code = $1', [CO]);
    await q('DELETE FROM users WHERE company_code = $1', [CO]);
    await q('DELETE FROM companies WHERE code = $1', [CO]);
  }
  await clearCompany();
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Trash View Co', '{turf,paving,timesheet}')", [CO]);
  const mkUser = async (username, dr, role) => {
    const r = await q(`INSERT INTO users (username, company_code, password_hash, role, division_roles, is_platform_admin)
      VALUES ($1, $2, 'x', $3, $4, false) RETURNING id`, [username, CO, role, JSON.stringify(dr)]);
    const id = Number(r[0].id);
    return { id, username, token: jwt.sign({ userId: id, username, companyCode: CO }, process.env.JWT_SECRET) };
  };
  const ADMIN = await mkUser('demo.admin', { turf: 'admin' }, 'admin');
  const LEAD = await mkUser('demo.lead', { turf: 'level3' }, 'level3');
  const CREW = await mkUser('demo.crew', { turf: 'level1' }, 'level1');
  const DUAL = await mkUser('demo.dual', { turf: 'level3', paving: 'level3' }, 'level3');
  const FIELD = await mkUser('demo.field', { timesheet: 'level1' }, 'level1');   // a field login: no library
  const as = u => 'Bearer ' + u.token;

  // ── The library (invented) ──────────────────────────────────────────────
  const putFolder = async o => Number((await q(`INSERT INTO mathis_library_folders (company_code, parent_id, owner_id, owner_name, name, visibility, division, min_level)
      VALUES ($1, $2, $3, 'sample owner', $4, $5, $6, $7) RETURNING id`,
    [CO, o.parent == null ? null : o.parent, o.owner || ADMIN.id, o.name, o.visibility || 'company', o.division || null, o.min_level || 'basic']))[0].id);
  const putDoc = async o => {
    const id = Number((await q(`INSERT INTO mathis_library_docs (company_code, owner_id, owner_name, visibility, division, min_level, title, filename,
        content_type, kind, size_bytes, sha256, part_count, status, folder_id)
      VALUES ($1, $2, 'sample owner', $3, $4, $5, $6, $7, 'application/pdf', 'pdf', $8, $9, 1, 'ready', $10) RETURNING id`,
      [CO, o.owner.id, o.visibility || 'company', o.division || null, o.min_level || 'basic', o.title, o.filename || 'sample.pdf',
       o.size || 2048, crypto.randomBytes(8).toString('hex'), o.folder == null ? null : o.folder]))[0].id);
    await q('INSERT INTO mathis_library_parts (doc_id, company_code, part_no, bytes) VALUES ($1, $2, 0, $3)', [id, CO, Buffer.from('grid')]);
    await q('INSERT INTO mathis_library_chunks (doc_id, company_code, chunk_no, page, body) VALUES ($1, $2, 0, 1, $3)', [id, CO, 'Stand-in text.']);
    return id;
  };
  const trash = async (u, id) => {
    const r = await callHandler('DELETE', { id: String(id) }, undefined, as(u));
    if (r.status !== 200 || !r.body || r.body.trashed !== true) throw new Error('(setup) could not trash ' + id + ': ' + r.status + ' ' + JSON.stringify(r.body));
  };
  const serverTrash = async u => (await callHandler('GET', { trash: '1' }, undefined, as(u))).body;
  const deletedAt = async id => (await q('SELECT deleted_at FROM mathis_library_docs WHERE id = $1', [id]))[0].deleted_at;

  const fYard = await putFolder({ name: 'Yard records', visibility: 'division', division: 'turf' });
  await putDoc({ owner: ADMIN, title: 'Sample site map', filename: 'site-map.pdf' });   // so every login has a library
  const dPriv = await putDoc({ owner: LEAD, visibility: 'private', title: 'Sample private notes', filename: 'notes.pdf', size: 1536 });
  const dDiv = await putDoc({ owner: LEAD, visibility: 'division', division: 'turf', folder: fYard, title: 'Sample mower log', filename: 'mower-log.pdf', size: 30720 });
  const dCo = await putDoc({ owner: ADMIN, title: 'Sample safety sheet', filename: 'safety.pdf' });
  const HOSTILE = 'Sample <img src=x onerror="window.__pwned=1"> sheet';
  const dXss = await putDoc({ owner: ADMIN, visibility: 'division', division: 'turf', title: HOSTILE, filename: 'odd.pdf' });
  const dLate = await putDoc({ owner: ADMIN, title: 'Sample fence quote', filename: 'fence.pdf' });
  const dLater = await putDoc({ owner: ADMIN, title: 'Sample gate quote', filename: 'gate.pdf' });
  const dLive = await putDoc({ owner: ADMIN, title: 'Sample seed list', filename: 'seed.pdf' });
  // For the later parts (trashed there, so the first parts' lists stay as they are).
  const dCross = await putDoc({ owner: ADMIN, title: 'Sample crossing sheet', filename: 'cross.pdf' });
  const dLost = await putDoc({ owner: ADMIN, title: 'Sample lost answer A', filename: 'lost-a.pdf' });
  const dLost2 = await putDoc({ owner: ADMIN, title: 'Sample lost answer B', filename: 'lost-b.pdf' });
  const dNever = await putDoc({ owner: ADMIN, title: 'Sample never sent', filename: 'never.pdf' });
  const dTab = await putDoc({ owner: ADMIN, title: 'Sample two tab sheet', filename: 'two-tab.pdf' });
  const fPav = await putFolder({ name: 'Paving yard', visibility: 'division', division: 'paving' });
  const dMixed = await putDoc({ owner: DUAL, visibility: 'division', division: 'turf', folder: fPav, title: 'Sample turf note in paving', filename: 'mixed.pdf' });
  const dTurfOwn = await putDoc({ owner: DUAL, visibility: 'division', division: 'turf', folder: fYard, title: 'Sample turf note', filename: 'turf-note.pdf' });
  await trash(LEAD, dPriv);
  await trash(LEAD, dDiv);
  await trash(ADMIN, dCo);
  await trash(ADMIN, dXss);

  const { server, base } = await startServer();
  const launch = { headless: true };
  const exe = process.env.PW_CHROMIUM || process.env.CHROME_EXECUTABLE_PATH;
  if (exe && fs.existsSync(exe)) launch.executablePath = exe;
  if (process.env.CHROME_SINGLE_PROCESS === '1') launch.args = ['--single-process'];
  const browser = await chromium.launch(launch);
  const EXPECTED = /Failed to load resource: (the server responded with a status of (400|403|404|409|500|503|504)|net::ERR_)/;
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

  async function open(user, ctxOpts) {
    return openIn(await browser.newContext(ctxOpts || { viewport: { width: 1440, height: 900 } }), user);
  }
  async function openIn(ctx, user) {
    const p = await ctx.newPage();
    p.setDefaultTimeout(15000);
    p.errors = [];
    p.dialogs = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => { p.dialogs.push(d.message()); d.accept().catch(() => {}); });
    await p.addInitScript(u => {
      localStorage.setItem('fct_token', u.token);
      localStorage.setItem('fct_user', JSON.stringify({ username: u.username }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    }, { token: user.token, username: user.username });
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function');
    await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
    await p.waitForFunction(() => document.querySelectorAll('#libList > li').length > 0);
    return p;
  }
  const rows = p => p.evaluate(() => Array.from(document.querySelectorAll('#libTrashList > li')).map(li => ({
    key: li.dataset.key,
    lines: Array.from(li.children).filter(x => !x.classList.contains('lib-acts')).map(x => x.textContent),
    acts: Array.from(li.querySelectorAll('.lib-acts > button')).map(b => b.textContent),
  })));
  const state = p => p.evaluate(() => ({
    on: !document.getElementById('libTrash').hidden,
    trashing: document.getElementById('libDrawer').classList.contains('trashing'),
    folders: getComputedStyle(document.getElementById('libList')).display !== 'none',
    stateText: document.getElementById('libTrashState').hidden ? '' : document.getElementById('libTrashStateText').textContent,
    line: document.getElementById('libTrashLine').textContent,
    lineErr: document.getElementById('libTrashLine').classList.contains('err'),
    note: document.getElementById('libTrashNote').textContent,
    button: !document.getElementById('libTrashOpen').hidden,
    expanded: document.getElementById('libTrashOpen').getAttribute('aria-expanded'),
    drawer: document.body.classList.contains('library'),
  }));
  const settled = p => p.waitForFunction(() => {
    const st = document.getElementById('libTrashState');
    return !document.getElementById('libTrash').hidden && (document.querySelectorAll('#libTrashList > li').length > 0
      || (!st.hidden && !/Reading the trash/.test(st.textContent)));
  }).then(() => sleep(150));
  async function openTrash(p) {
    await p.click('#libTrashOpen');
    await settled(p);
  }
  const day = iso => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  async function part(name, fn) {
    OUT.log('\n' + name);
    try { await fn(); } catch (err) { ok(name + ': ran to the end', false, err && err.stack ? err.stack.split('\n').slice(0, 5).join(' | ') : String(err)); }
  }

  try {
    await part('[an administrator of Turf and the company: the shared files they manage]', async () => {
      const p = await open(ADMIN);
      ok('the drawer\'s head offers Trash, closed', (await state(p)).button && (await state(p)).expanded === 'false');
      const n0 = CALLS.length;
      await openTrash(p);
      const st = await state(p);
      ok('Trash opens the view; the folders step aside', st.on && st.trashing && !st.folders && st.expanded === 'true', st);
      ok('the focus goes to the way back', await p.evaluate(() => document.activeElement && document.activeElement.id === 'libTrashBack'));
      ok('it read the trash once', trashReads(n0).length === 1, trashReads(n0).length);
      ok('the note says how long files are kept and whose are listed',
        st.note === 'Deleted files are kept here for 30 days, then deleted for good. Only the ones you can put back are listed: your own private files, and shared files you manage as an administrator.', st.note);
      const want = await serverTrash(ADMIN);
      const got = await rows(p);
      ok('it lists exactly the server\'s trash list for this login, newest first', JSON.stringify(got.map(r => r.key)) === JSON.stringify(want.trash.map(r => 't:' + r.id))
        && got.length === 3, { got: got.map(r => r.key), want: want.trash.map(r => r.id) });
      ok('  the division file a level 3 deleted, the company file and the division file it deleted; never a private file of someone else',
        ['t:' + dDiv, 't:' + dCo, 't:' + dXss].every(k => got.some(r => r.key === k)) && !got.some(r => r.key === 't:' + dPriv));
      const div = got.find(r => r.key === 't:' + dDiv) || { lines: [] };
      const at = await deletedAt(dDiv);
      const wantDiv = want.trash.find(r => r.id === dDiv);
      ok('an entry: its title, file name and size, when and by whom it was deleted, when it is deleted for good, who can read it when put back',
        div.lines[0] === 'Sample mower log' && /^mower-log\.pdf · \S/.test(div.lines[1] || '')
        && div.lines[2] === 'Deleted ' + day(at) + ' by demo.lead'
        && div.lines[3] === 'Deleted for good on ' + day(new Date(new Date(at).getTime() + 30 * 86400000))
        && div.lines[4] === 'Who can read it when put back: ' + wantDiv.access
        && /^Turf/.test(wantDiv.access), div.lines);
      ok('  with a Put back button', JSON.stringify(div.acts) === '["Put back"]', div.acts);
      const xss = got.find(r => r.key === 't:' + dXss) || { lines: [] };
      ok('a hostile title stays text', xss.lines[0] === HOSTILE && await p.evaluate(() => window.__pwned === undefined
        && !document.querySelector('#libTrash img')), xss.lines[0]);
      const look = await p.evaluate(() => {
        const b = document.querySelector('#libTrashList .lib-put');
        const s = getComputedStyle(b);
        return { color: s.color, open: getComputedStyle(document.getElementById('libTrashOpen')).color };
      });
      ok('Put back in the app\'s green (#15803d)', look.color === 'rgb(21, 128, 61)', look);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'trash-view-admin.png') });

      // Put back: into its folder.
      const n1 = CALLS.length;
      await p.click(`#libTrashList > li[data-key="t:${dDiv}"] .lib-put`);
      await p.waitForFunction(id => !document.querySelector(`#libTrashList > li[data-key="t:${id}"]`)
        && /^Put back/.test(document.getElementById('libTrashLine').textContent), dDiv);
      const back = (await q('SELECT deleted_at, folder_id, visibility, division FROM mathis_library_docs WHERE id = $1', [dDiv]))[0];
      ok('Put back puts it back where it was (its folder, its filing)', back.deleted_at == null && Number(back.folder_id) === fYard
        && back.visibility === 'division' && back.division === 'turf', back);
      const st2 = await state(p);
      ok('  the line says so, the entry leaves', st2.line === 'Put back \u201cSample mower log\u201d into its folder.' && !st2.lineErr, st2.line);
      await sleep(400);
      ok('  the folders and the trash are read again', listReads(n1).length >= 1 && trashReads(n1).length >= 1,
        { lists: listReads(n1).length, trash: trashReads(n1).length });
      ok('  the focus stays in the list (the next entry\'s Put back)', await p.evaluate(() => {
        const a = document.activeElement;
        return Boolean(a && a.classList.contains('lib-put') && document.getElementById('libTrashList').contains(a));
      }));

      // A refusal: put back meanwhile in another browser.
      const other = await callHandler('POST', {}, { action: 'restore', id: dCo }, as(ADMIN));
      ok('(setup) put back meanwhile in another browser', other.status === 200, other);
      await p.click(`#libTrashList > li[data-key="t:${dCo}"] .lib-put`);
      await p.waitForFunction(() => document.getElementById('libTrashLine').classList.contains('err'));
      await sleep(400);
      const st3 = await state(p);
      ok('a refusal shows the server\'s own sentence, in red', st3.line === '\u201cSample safety sheet\u201d was not put back. No such file in the trash.' && st3.lineErr, st3.line);
      ok('  and the list is read again (the entry is gone)', !(await rows(p)).some(r => r.key === 't:' + dCo), (await rows(p)).map(r => r.key));
      const red = await p.evaluate(() => getComputedStyle(document.getElementById('libTrashLine')).color);
      ok('  red is the app\'s red', red === 'rgb(220, 38, 38)', red);

      // fct-records { kind: 'lib' } reads it again.
      await trash(ADMIN, dLate);
      const n2 = CALLS.length;
      await p.evaluate(() => { const c = new BroadcastChannel('fct-records'); c.postMessage({ kind: 'lib', division: 'library', ids: [] }); c.close(); });
      await p.waitForFunction(id => !!document.querySelector(`#libTrashList > li[data-key="t:${id}"]`), dLate);
      ok('a Mathis card that changed the library (fct-records, kind lib) reads the trash again', trashReads(n2).length >= 1);
      const n3 = CALLS.length;
      await p.evaluate(() => { const c = new BroadcastChannel('fct-records'); c.postMessage({ kind: 'po', division: 'turf', ids: [1] }); c.close(); });
      await sleep(600);
      ok('  a message about other records does not', trashReads(n3).length === 0, trashReads(n3).length);

      // The page shown again reads it again.
      await trash(ADMIN, dLater);
      const n4 = CALLS.length;
      await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await p.waitForFunction(id => !!document.querySelector(`#libTrashList > li[data-key="t:${id}"]`), dLater);
      ok('the page shown again reads the trash again', trashReads(n4).length >= 1);

      // Escape goes back to the folders, the drawer stays open.
      await p.focus(`#libTrashList .lib-put`);
      await p.keyboard.press('Escape');
      const st4 = await state(p);
      ok('Escape in the view goes back to the folders; the drawer stays open', !st4.on && !st4.trashing && st4.folders && st4.drawer && st4.expanded === 'false', st4);
      ok('  the focus on the Trash button', await p.evaluate(() => document.activeElement && document.activeElement.id === 'libTrashOpen'));
      const n5 = CALLS.length;
      await p.evaluate(() => { const c = new BroadcastChannel('fct-records'); c.postMessage({ kind: 'lib', division: 'library', ids: [] }); c.close(); });
      await sleep(600);
      ok('  closed, the view reads nothing', trashReads(n5).length === 0);

      // ‹ Library goes back too; closing the drawer closes the view.
      await openTrash(p);
      await p.click('#libTrashBack');
      ok('‹ Library goes back to the folders', !(await state(p)).on && (await state(p)).folders);
      await openTrash(p);
      await p.click('#closeLibrary');
      await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
      await p.waitForFunction(() => document.querySelectorAll('#libList > li').length > 0);
      const st5 = await state(p);
      ok('closing the drawer closes the view: it opens again on the folders', !st5.on && !st5.trashing && st5.folders, st5);

      // The drawer's Delete: who can put it back.
      p.dialogs.length = 0;
      await p.click(`#libList > li[data-key="d:${dLive}"] > .lib-acts > button:text-is("Delete")`);
      await p.waitForFunction(() => /Moved to the trash/.test(document.getElementById('libLine').textContent));
      ok('the drawer\'s Delete says who can put the file back',
        p.dialogs[0] === 'Move "Sample seed list" to the trash? Mathis will no longer be able to read it. It is kept for 30 days, then deleted for good.'
          + ' An administrator who manages it (you, for a private file) can put it back.', p.dialogs[0]);
      await openTrash(p);
      ok('  and the file is then in the Trash view', (await rows(p)).some(r => r.key === 't:' + dLive));
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    await part('[a level 3: only their own private file, never the division file they deleted]', async () => {
      const p = await open(LEAD);
      await openTrash(p);
      const got = await rows(p);
      const want = await serverTrash(LEAD);
      ok('the view lists exactly the server\'s list: their own private file', got.length === 1 && got[0].key === 't:' + dPriv
        && want.trash.length === 1 && want.trash[0].id === dPriv, got.map(r => r.key));
      ok('  who can read it when put back: only them', (got[0] || { lines: [] }).lines.includes('Who can read it when put back: Only you'), got[0]);
      const before = CALLS.length;
      await p.click(`#libTrashList > li[data-key="t:${dPriv}"] .lib-put`);
      await p.waitForFunction(() => /^Put back/.test(document.getElementById('libTrashLine').textContent));
      await settled(p);
      const st = await state(p);
      ok('Put back: at the top of the library, the entry gone, the trash now empty',
        st.line === 'Put back \u201cSample private notes\u201d at the top of the library.' && (await rows(p)).length === 0
          && st.stateText === 'Nothing in the trash that you can put back.', st);
      const row = (await q('SELECT deleted_at, visibility, owner_id FROM mathis_library_docs WHERE id = $1', [dPriv]))[0];
      ok('  the file is back, private to them', row.deleted_at == null && row.visibility === 'private' && Number(row.owner_id) === LEAD.id, row);
      ok('  one restore asked', CALLS.slice(before).filter(c => c.method === 'POST' && c.body.action === 'restore').length === 1);
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    await part('[a level 1: nothing to put back]', async () => {
      const p = await open(CREW);
      ok('the Trash button is there', (await state(p)).button);
      await openTrash(p);
      const st = await state(p);
      ok('the view says there is nothing they can put back, and lists nothing', st.stateText === 'Nothing in the trash that you can put back.'
        && (await rows(p)).length === 0 && (await serverTrash(CREW)).trash.length === 0, st);
      const restore = await callHandler('POST', {}, { action: 'restore', id: dLate }, as(CREW));
      ok('  and the server refuses them a file in the trash, as if it were not there', restore.status === 404
        && restore.body && restore.body.error === 'No such file in the trash.', restore.body);
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    await part('[an older server, and a read that does not arrive: never an empty trash]', async () => {
      SERVE.oldServer = true;
      const p = await open(ADMIN);
      await openTrash(p);
      const st = await state(p);
      const retry = () => p.evaluate(() => !document.getElementById('libTrashRetry').hidden);
      ok('an older server\'s answer (the library listing) is not drawn as an empty trash: the widget\'s own sentence, said once, with Try again',
        st.stateText === 'The trash isn\u2019t available just now.' && await retry() && (await rows(p)).length === 0, { stateText: st.stateText, rows: (await rows(p)).length });
      SERVE.oldServer = false;
      const isTrash = u => u.pathname === '/api/ai/mathis-library' && u.searchParams.has('trash');
      await p.route(isTrash, r => r.abort('connectionreset'));
      await p.click('#libTrashRetry');
      await p.waitForFunction(() => /^Could not read the trash just now\./.test(document.getElementById('libTrashStateText').textContent));
      const st2 = await state(p);
      ok('a read that does not arrive says the trash could not be read, with Try again, never "Nothing in the trash"',
        st2.stateText === 'Could not read the trash just now. Could not reach the library. Check your connection and try again.' && await retry()
          && (await rows(p)).length === 0, st2.stateText);
      await p.unroute(isTrash);
      await p.click('#libTrashRetry');
      await p.waitForFunction(() => document.querySelectorAll('#libTrashList > li').length > 0);
      const want = await serverTrash(ADMIN);
      ok('  Try again then reads it: the server\'s list', JSON.stringify((await rows(p)).map(r => r.key)) === JSON.stringify(want.trash.map(r => 't:' + r.id)));
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    await part('[a login the library refuses (403): no Trash button]', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const p = await ctx.newPage();
      p.setDefaultTimeout(15000);
      p.errors = [];
      p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
      p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
      await p.addInitScript(u => {
        localStorage.setItem('fct_token', u.token);
        localStorage.setItem('fct_user', JSON.stringify({ username: u.username }));
        localStorage.setItem('fct_mathis_scope_hint', 'done');
      }, { token: FIELD.token, username: FIELD.username });
      await p.goto(base + '/mathis.html');
      await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.trash === 'function');
      const n0 = CALLS.length;
      await p.evaluate(() => document.getElementById('openLibrary').click());
      await p.waitForFunction(() => document.body.classList.contains('library'));
      for (let i = 0; i < 40 && !listReads(n0).some(c => c.status != null); i++) await sleep(100);
      await sleep(400);
      ok('(setup) the library refuses this login (403)', listReads(n0).some(c => c.status === 403), listReads(n0).map(c => c.status));
      ok('no Trash button for it', await p.evaluate(() => document.getElementById('libTrashOpen').hidden));
      ok('  and the trash was never asked', trashReads(n0).length === 0, trashReads(n0).length);
      ok('no script errors', p.errors.length === 0, p.errors);
      await ctx.close();
    });

    await part('[two reads of the trash cross: only the newest answer is drawn]', async () => {
      await trash(ADMIN, dCross);
      const p = await open(ADMIN);
      await openTrash(p);
      ok('(setup) the file is listed', (await rows(p)).some(r => r.key === 't:' + dCross));
      const isTrash = u => u.pathname === '/api/ai/mathis-library' && u.searchParams.has('trash');
      let first = null, release = null;
      const held = new Promise(r => { release = r; });
      await p.route(isTrash, async route => {
        if (first) return route.continue();
        first = 'asked';
        const resp = await route.fetch();          // the server's answer as it is now: the file listed
        first = 'fetched';
        await held;
        await route.fulfill({ response: resp });
      });
      await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      for (let i = 0; i < 80 && first !== 'fetched'; i++) await sleep(100);
      ok('(setup) the first read has its answer, held back', first === 'fetched', first);
      const put = await callHandler('POST', {}, { action: 'restore', id: dCross }, as(ADMIN));
      ok('(setup) the file is put back meanwhile (another browser)', put.status === 200, put.status);
      await p.evaluate(() => { const c = new BroadcastChannel('fct-records'); c.postMessage({ kind: 'lib', division: 'library', ids: [] }); c.close(); });
      await p.waitForFunction(id => !document.querySelector(`#libTrashList > li[data-key="t:${id}"]`), dCross);
      release();
      await sleep(900);
      ok('the older answer, arriving last, is not drawn: the file put back stays off the list', !(await rows(p)).some(r => r.key === 't:' + dCross),
        (await rows(p)).map(r => r.key));
      await p.unroute(isTrash);
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    await part('[a Put back whose answer is lost]', async () => {
      await trash(ADMIN, dLost);
      await trash(ADMIN, dLost2);
      await trash(ADMIN, dNever);
      const p = await open(ADMIN);
      await openTrash(p);
      const isRestore = r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/ai/mathis-library';
      const isLib = u => u.pathname === '/api/ai/mathis-library';
      const lost = async (id, title, after) => {
        await p.route(isLib, async route => {
          if (!isRestore(route.request())) return route.continue();
          if (after === 'never') return route.abort('connectionreset');
          await route.fetch();                        // the server puts it back; its answer goes nowhere
          if (after === '504') return route.fulfill({ status: 504, contentType: 'text/html', body: '<html>Gateway Timeout</html>' });
          return route.abort('connectionreset');
        });
        const n = CALLS.length;
        await p.click(`#libTrashList > li[data-key="t:${id}"] .lib-put`);
        await p.waitForFunction(t => /no longer in the trash|was not put back/.test(document.getElementById('libTrashLine').textContent), title);
        await sleep(500);
        await p.unroute(isLib);
        return n;
      };
      for (const [id, title, how] of [[dLost, 'Sample lost answer A', '504'], [dLost2, 'Sample lost answer B', 'reset']]) {
        const n = await lost(id, title, how);
        const back = (await q('SELECT deleted_at FROM mathis_library_docs WHERE id = $1', [id]))[0];
        ok(`(setup, ${how}) the server put it back`, back.deleted_at == null);
        const st = await state(p);
        ok(`(${how}) the line never says it was not put back: it is no longer in the trash, look in the library (not in red)`,
          st.line === '\u201c' + title + '\u201d is no longer in the trash: it may have been put back before the answer was lost. Look for it in the library.' && !st.lineErr, st.line);
        ok(`(${how})  the entry leaves the list`, !(await rows(p)).some(r => r.key === 't:' + id));
        ok(`(${how})  the folders are read again too`, listReads(n).length >= 1, listReads(n).length);
      }
      await p.click('#libTrashBack');
      await p.waitForFunction(ids => ids.every(id => !!document.querySelector(`#libList > li[data-key="d:${id}"]`)), [dLost, dLost2]);
      ok('back in the folders, both files are listed', true);
      await openTrash(p);
      await lost(dNever, 'Sample never sent', 'never');
      const st = await state(p);
      const still = (await q('SELECT deleted_at FROM mathis_library_docs WHERE id = $1', [dNever]))[0];
      ok('a Put back the server never got still says it was not put back, in red, and the entry stays',
        still.deleted_at != null && st.line === '\u201cSample never sent\u201d was not put back. Could not reach the library. Check your connection and try again.'
          && st.lineErr && (await rows(p)).some(r => r.key === 't:' + dNever), st.line);
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    await part('[two tabs of one login: the drawer\'s Delete and Put back reach the other tab\'s Trash view]', async () => {
      const a = await open(ADMIN);
      const b = await openIn(a.context(), ADMIN);
      await openTrash(b);
      ok('(setup) tab B\'s Trash view does not list the file', !(await rows(b)).some(r => r.key === 't:' + dTab));
      const n = CALLS.length;
      await a.click(`#libList > li[data-key="d:${dTab}"] > .lib-acts > button:text-is("Delete")`);
      await a.waitForFunction(() => /Moved to the trash/.test(document.getElementById('libLine').textContent));
      const listed = await b.waitForFunction(id => !!document.querySelector(`#libTrashList > li[data-key="t:${id}"]`), dTab, { timeout: 6000 }).then(() => true, () => false);
      ok('tab A\'s Delete: tab B\'s open Trash view lists the file, with no reload and no switch of tabs', listed);
      ok('  one read of the trash, tab B\'s', trashReads(n).length === 1, trashReads(n).length);
      await openTrash(a);
      await a.click(`#libTrashList > li[data-key="t:${dTab}"] .lib-put`);
      await a.waitForFunction(() => /^Put back/.test(document.getElementById('libTrashLine').textContent));
      const gone = await b.waitForFunction(id => !document.querySelector(`#libTrashList > li[data-key="t:${id}"]`), dTab, { timeout: 6000 }).then(() => true, () => false);
      ok('tab A\'s Put back: tab B\'s Trash view drops the file', gone);
      ok('no script errors', a.errors.length === 0 && b.errors.length === 0, a.errors.concat(b.errors));
      await a.context().close();
    });

    await part('[a Turf file in a Paving folder: the Delete says only its owner can put it back]', async () => {
      const p = await open(DUAL);
      await p.click(`#libList > li[data-key="f:${fPav}"] .lib-fopen`);
      await p.waitForSelector(`#libList > li[data-key="d:${dMixed}"]`);
      p.dialogs.length = 0;
      await p.click(`#libList > li[data-key="d:${dMixed}"] > .lib-acts > button:text-is("Delete")`);
      await p.waitForFunction(() => /Moved to the trash/.test(document.getElementById('libLine').textContent));
      ok('its Delete says only its owner (you) can put it back',
        p.dialogs[0] === 'Move "Sample turf note in paving" to the trash? Mathis will no longer be able to read it. It is kept for 30 days, then deleted for good.'
          + ' It is filed in another division\u2019s folder, so only its owner (you) can put it back.', p.dialogs[0]);
      const tAdmin = (await serverTrash(ADMIN)).trash.some(r => r.id === dMixed), tOwn = (await serverTrash(DUAL)).trash.some(r => r.id === dMixed);
      ok('  as the server has it: in its owner\'s trash, not in the Turf admin\'s', tOwn && !tAdmin, { tOwn, tAdmin });
      // A Turf file in a Turf folder keeps the administrator's sentence.
      await p.click('#libCrumbs .lib-crumb');
      await p.waitForSelector(`#libList > li[data-key="f:${fYard}"]`);
      await p.click(`#libList > li[data-key="f:${fYard}"] .lib-fopen`);
      await p.waitForSelector(`#libList > li[data-key="d:${dTurfOwn}"]`);
      p.dialogs.length = 0;
      await p.click(`#libList > li[data-key="d:${dTurfOwn}"] > .lib-acts > button:text-is("Delete")`);
      await p.waitForFunction(() => /Moved to the trash/.test(document.getElementById('libLine').textContent));
      ok('  a Turf file in a Turf folder: an administrator who manages it', /An administrator who manages it \(you, for a private file\) can put it back\.$/.test(p.dialogs[0] || ''), p.dialogs[0]);
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });

    await part('[a widget without library.trash (m26 and before)]', async () => {
      SERVE.oldWidget = true;
      const p = await open(ADMIN);
      await sleep(300);
      const st = await state(p);
      ok('no Trash button, no view', !st.button && !st.on, st);
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
      SERVE.oldWidget = false;
    });

    await part('[a phone, 360 px wide]', async () => {
      const p = await open(ADMIN, { viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
      await openTrash(p);
      const m = await p.evaluate(() => {
        const d = document.getElementById('libDrawer');
        const put = document.querySelector('#libTrashList .lib-put');
        return { wide: d.scrollWidth - d.clientWidth, doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          put: put ? put.getBoundingClientRect().height : 0, back: document.getElementById('libTrashBack').getBoundingClientRect().height,
          open: document.getElementById('libTrashOpen').getBoundingClientRect().height };
      });
      ok('no sideways scroll', m.wide <= 0 && m.doc <= 0, m);
      ok('Put back, ‹ Library and Trash are 40 px to tap', m.put >= 40 && m.back >= 40 && m.open >= 40, m);
      if (SHOTS) await p.screenshot({ path: path.join(SHOTS, 'trash-view-phone.png') });
      ok('no script errors', p.errors.length === 0, p.errors);
      await p.context().close();
    });
  } finally {
    await browser.close();
    server.close();
    await clearCompany().catch(() => {});
    await pool.end();
  }
  finish();
})().catch(e => { OUT.error(e); process.exit(1); });

function finish() {
  OUT.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
