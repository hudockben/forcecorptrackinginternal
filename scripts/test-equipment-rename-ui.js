#!/usr/bin/env node
'use strict';
/**
 * The Equipment page's Rename tab (equipment-rename.html#rename), in a real browser, over
 * the real handler (api/equipment-rename.js), the real sign-in check and a
 * real Postgres.
 *
 * Run: PG_TEST_URL=postgres://... node scripts/test-equipment-rename-ui.js
 *      (skips cleanly with no Playwright, no Chromium or no test Postgres)
 *
 * Checked:
 *   - Divisions shows "Equipment" to a company admin, not to anyone else;
 *     the page itself turns a non-admin away;
 *   - a Register tab downloaded as .xlsx is read in the browser: the heading
 *     row found under a title row, "(auto)" columns skipped, the New Name
 *     formula with no saved value built from Make, Model, Type and VIN on the
 *     server, the Register tab picked over the sheet before it;
 *   - the check shows each machine's old name → new name, its daily rows and
 *     hours, Paving's rows as "not this time" when only Turf is picked, the
 *     Dust row as not renamed yet, the lists each machine goes on, and what
 *     each division's list becomes (machines on it, rates the sheet sets,
 *     a machine on no list);
 *   - changing the divisions after a check asks for a new check;
 *   - Apply renames and sets the list from the sheet (the register's rates,
 *     marked as the register's), the daily rows renamed, and History shows
 *     it with an Undo button;
 *   - a .csv with two rows giving one new name is stopped with the problem
 *     shown, and a name with markup in it is shown as text, never run;
 *   - a rename applied by somebody else after the check is refused, and the
 *     page asks for a new check;
 *   - Undo renames back, newest first;
 *   - names on a list that no row claims are offered to take off, each with
 *     what it carries: ticked ones come off, an unticked one stays, and the
 *     past entries under a name taken off keep it;
 *   - tying past hours: each name not in the register, job by job; a pick
 *     saves at once and survives a reload; the call sheet prints and
 *     downloads; Find; Apply refused over a newer batch, then ties the job
 *     (its rows move, other jobs keep the name); History's Undo puts it back
 *     and the pick returns;
 *   - the page fits a phone's width.
 *
 * Only this test's rows (company TESTEQUI) are written, and they are taken off.
 */

const fs     = require('fs');
const http   = require('http');
const path   = require('path');
const zlib   = require('zlib');
const Module = require('module');

let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('Playwright is not installed — skipping the Rename Equipment browser checks'); process.exit(0); }
let Pool;
try { ({ Pool } = require('pg')); }
catch { console.log('pg is not installed — skipping the Rename Equipment browser checks'); process.exit(0); }

const ROOT = path.resolve(__dirname, '..');
const URL = process.env.PG_TEST_URL || 'postgres://fct_test_user:test@localhost/fct_eqren_test';
const dbName = (URL.split('/').pop() || '').split('?')[0];
if (!/test/i.test(dbName)) { console.error(`Refusing to run: "${dbName}" does not look like a test database.`); process.exit(1); }

process.env.JWT_SECRET   = 'equipment-rename-ui-secret';
process.env.DATABASE_URL = URL;
const CO = 'TESTEQUI';

const pool = new Pool({ connectionString: URL, max: 4 });
// The driver's queries are lazy until awaited, and sql.transaction runs a
// list of them as one transaction on one connection; the shim keeps both.
const lazy = (text, params) => {
  let p = null;
  const go = () => (p = p || pool.query(text, params).then(r => r.rows));
  return { _text: text, _params: params, then: (a, b) => go().then(a, b), catch: b => go().catch(b) };
};
const neonShim = () => {
  const sql = (strings, ...vals) => {
    if (typeof strings === 'string') return lazy(strings, vals[0] || []);
    const text = strings.reduce((q, s, i) => q + s + (i < vals.length ? '$' + (i + 1) : ''), '');
    return lazy(text, vals);
  };
  sql.transaction = async queries => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const out = [];
      for (const q of queries) out.push((await c.query(q._text, q._params)).rows);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally { c.release(); }
  };
  return sql;
};
const origLoad = Module._load;
Module._load = function (request) {
  if (request === '@neondatabase/serverless') return { neon: neonShim };
  return origLoad.apply(this, arguments);
};

const jwt = require('jsonwebtoken');
const renameHandler = require(path.join(ROOT, 'api/equipment-rename.js'));
const ROUTES = {
  '/api/auth/verify':      require(path.join(ROOT, 'api/auth/verify.js')),
  '/api/equipment-rename': renameHandler,
};

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 500) : '')); }
};
const q = (text, params) => pool.query(text, params || []).then(r => r.rows);

// Vercel's (req, res) on top of node's.
function vercelCall(handler, method, headers, body, url) {
  return new Promise(resolve => {
    const u = new globalThis.URL(url || '/', 'http://x');
    const vreq = { method, headers, query: Object.fromEntries(u.searchParams), body };
    const vres = {
      statusCode: 200, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ code: this.statusCode, headers: this.headers, body: o }); return this; },
      end() { resolve({ code: this.statusCode, headers: this.headers, body: null }); return this; },
    };
    Promise.resolve(handler(vreq, vres)).catch(err => resolve({ code: 500, headers: {}, body: { error: String(err.message) } }));
  });
}

const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new globalThis.URL(req.url, 'http://x').pathname);
  if (ROUTES[p]) {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', async () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { /* left empty */ }
      const r = await vercelCall(ROUTES[p], req.method, req.headers, body, req.url);
      res.writeHead(r.code, Object.assign({ 'Content-Type': 'application/json' }, r.headers));
      res.end(r.body == null ? '' : JSON.stringify(r.body));
    });
    return;
  }
  if (p.startsWith('/api/')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{}'); }
  const f = path.join(ROOT, p === '/' ? 'index.html' : p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('no'); }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : f.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(f));
});

// ── A Register tab as an .xlsx, built here so the test needs nothing else ──
// The shape is what a spreadsheet app writes: shared strings, a title row
// above the headings, formulas — New Name's with no saved value, as a
// download of a sheet nobody opened in Excel has — and a date as a serial.
function zip(files) {
  const locals = [], centrals = [];
  let off = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, 'utf8');
    const data = zlib.deflateRawSync(raw);
    const nm = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(0, 10); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nm.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(0, 12); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nm.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38); ch.writeUInt32LE(off, 42);
    locals.push(lh, nm, data);
    centrals.push(ch, nm);
    off += lh.length + nm.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const n = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}
const xmlEsc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = i => { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };

function registerXlsx() {
  const heads = ['New Name (auto)', 'Check (auto)', 'Make', 'Model', 'Type', 'Full VIN / Serial #', 'Home Division',
    'Moves Between Divisions?', 'Year', 'Status', 'Ownership', 'Internal Rate ($/hr)', 'Annual Payment / Lease ($)',
    'Annual Depreciation ($)', 'Annual Insurance ($)', 'Annual Registration / Permits ($)', 'Other Annual Ownership ($)',
    'Annual Ownership Cost ($) (auto)', 'Break-even Hours / Year (auto)', 'Break-even % of Available Hours (auto)',
    'In-Service Date', 'Purchase Price ($)', 'Current Name in App - Turf', 'Current Name in App - Paving',
    'Current Name in App - Kiewit', 'Current Name in App - Quarry', 'Current Name in App - Dust', 'Fuel Admin Truck #', 'Notes'];
  // [make, model, type, vin, home, turf, paving, dust, rate]
  const machines = [
    ['Cat', '315', 'Excavator', '1CAT315EXC0001234', 'Turf', 'Excavator 1', 'Excavator 1', '', 95],
    ['Bobcat', 'S650', 'Skid Steer', 'ABOBCATS650009999', 'Turf', 'Skid Steer', '', '', 55],
    ['Hamm', 'HD12', 'Roller', 'HAMMHD12ROLLR4444', 'Paving', '', 'Roller 3', '', 40],
    ['Intl', '7400', 'Water Truck', 'INTL7400WATER5555', 'Dust', '', '', 'Water Truck 1', 60],
  ];
  const strings = [];
  const si = s => { let i = strings.indexOf(s); if (i < 0) { i = strings.length; strings.push(s); } return i; };
  const cell = (r, c, v) => {
    const ref = colName(c) + r;
    if (v == null || v === '') return '';
    if (typeof v === 'number') return `<c r="${ref}"><v>${v}</v></c>`;
    if (typeof v === 'object' && v.f) return `<c r="${ref}"${v.t ? ` t="${v.t}"` : ''}><f>${xmlEsc(v.f)}</f>${v.v != null ? `<v>${xmlEsc(v.v)}</v>` : ''}</c>`;
    return `<c r="${ref}" t="s"><v>${si(v)}</v></c>`;
  };
  const rows = [];
  rows.push(`<row r="1">${cell(1, 0, 'Equipment register 2027')}</row>`);
  rows.push(`<row r="2">${heads.map((h, c) => cell(2, c, h)).join('')}</row>`);
  machines.forEach((m, i) => {
    const r = i + 3;
    const vals = new Array(heads.length).fill('');
    // New Name with no saved value: the first row as Excel leaves an
    // uncalculated formula (no value), the second as a program writing the
    // file does (an empty value, which must not be read as the number 0).
    vals[0] = { f: `C${r}&" "&D${r}&" "&E${r}&" - "&RIGHT(F${r},4)`, v: i === 1 ? '' : null };
    vals[1] = { f: `IF(LEN(F${r})=17,"OK","Check VIN")`, t: 'str', v: 'OK' };
    vals[2] = m[0]; vals[3] = m[1]; vals[4] = m[2]; vals[5] = m[3]; vals[6] = m[4];
    vals[7] = 'No'; vals[8] = 2020; vals[9] = 'Active'; vals[10] = 'Owned'; vals[11] = m[8];
    vals[13] = 12000;
    vals[17] = { f: `SUM(M${r}:Q${r})`, v: 12000 };
    vals[20] = 45000 + i;                                                                     // 2023-03-15 and on
    vals[22] = m[5]; vals[23] = m[6]; vals[26] = m[7];
    rows.push(`<row r="${r}">${vals.map((v, c) => cell(r, c, v)).join('')}</row>`);
  });
  const sheet = rows => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`;
  const register = sheet(rows.join(''));
  const howTo = sheet(`<row r="1">${cell(1, 0, 'Fill one row per machine. Make, VIN, and the current names.')}</row>`);
  return zip({
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="How to use" sheetId="1" r:id="rId1"/><sheet name="Register" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': howTo,
    'xl/worksheets/sheet2.xml': register,
    'xl/sharedStrings.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">${strings.map(s => `<si><t xml:space="preserve">${xmlEsc(s)}</t></si>`).join('')}</sst>`,
  });
}

const CSV_BAD = [
  'New Name,Make,Model,Type,VIN,Current Name in App - Turf,Current Name in App - Paving',
  'Cat 316 Excavator - 4321,Cat,316,Excavator,1CAT316EXC0004321,,Excavator 1',
  '"Odd <img src=x onerror=""window.__xss=1""> - 9999",Bobcat,S650,Skid Steer,ABOBCATS650009999,,Roller 3',
  'Cat 316 Excavator - 4321,Cat,316,Excavator,1CAT316EXC0099999,,Roller 3',
].join('\r\n') + '\r\n';

async function cleanUp() {
  await q('DELETE FROM app_data WHERE key LIKE $1', [CO + ':%']);
  for (const t of ['equipment_rename_backup', 'equipment_aliases', 'equipment_job_aliases', 'equipment_tie_picks', 'equipment_units', 'equipment_list',
                   'daily_tracking', 'fuel_vehicles']) {
    await q(`DELETE FROM ${t} WHERE company_code = $1`, [CO]);
  }
  await q('DELETE FROM equipment_rename_batches WHERE company_code = $1', [CO]);
  await q('DELETE FROM users WHERE company_code = $1', [CO]);
  await q('DELETE FROM companies WHERE code = $1', [CO]);
}

async function seed() {
  await q("INSERT INTO companies (code, name, allowed_divisions) VALUES ($1, 'Rename UI test', '{turf,paving}')", [CO]);
  const put = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW() - interval '1 day')`,
    [CO + ':' + key, JSON.stringify(value)]);
  await put('fct_lists', { employees: ['Bob'], equipment: [{ name: 'Excavator 1', unit_cost: '95' }, 'Skid Steer', 'Turf Machine'] });
  await put('fct_paving_lists', { equipment: [{ name: 'Excavator 1', unit_cost: 120 }, 'Roller 3', { name: 'Old Paver', unit_cost: 50 }, { name: 'Paving Pickup', unit_cost: 20 }] });
  const row = (division, equipment, hours) => q(
    `INSERT INTO daily_tracking (company_code, division, date, equipment, equip_hours, updated_at) VALUES ($1, $2, '2026-11-02', $3, $4, NOW() - interval '1 day')`,
    [CO, division, equipment, hours]);
  await row('turf', 'Excavator 1', 6);
  await row('turf', 'excavator  1', 2);
  await row('turf', 'Skid Steer', 3);
  await row('paving', 'Excavator 1', 5);
  await row('paving', 'Roller 3', 4);
  await row('paving', 'Paving Pickup', 7);
}

async function addUser(username, role, roles) {
  const [{ id }] = await q(
    'INSERT INTO users (username, company_code, password_hash, role, division_roles) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [username, CO, 'x', role, JSON.stringify(roles)]);
  const claims = { userId: id, username, companyCode: CO, companyName: 'Rename UI test', role,
    divisionRoles: roles, allowedDivisions: Object.keys(roles), isPlatformAdmin: false };
  return { token: jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: '1h' }), blob: JSON.stringify(claims), id };
}

async function signedInPage(browser, who, viewport) {
  const ctx = await browser.newContext({ viewport: viewport || { width: 1300, height: 950 } });
  await ctx.addInitScript(([t, u]) => {
    try { localStorage.setItem('fct_token', t); localStorage.setItem('fct_user', u); } catch { /* opaque origin */ }
  }, [who.token, who.blob]);
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', e => page.errors.push(e.message));
  return page;
}

const text = (page, sel) => page.locator(sel).innerText();
const until = (page, fn, arg, ms) => page.waitForFunction(fn, arg, { timeout: ms || 15000 });

(async () => {
  try { await pool.query('SELECT 1 FROM equipment_rename_batches LIMIT 1'); }
  catch (err) {
    console.log(`no test Postgres with the rename tables at ${URL.replace(/:[^:@/]*@/, ':***@')} (${err.message.split('\n')[0]}) — skipping`);
    await pool.end();
    process.exit(0);
  }
  let browser;
  try { browser = await chromium.launch(); }
  catch (err) {
    console.log('Playwright could not start Chromium (' + String(err.message).split('\n')[0] + ') — skipping');
    await pool.end();
    process.exit(0);
  }

  await cleanUp();
  await seed();
  const admin = await addUser('equi_admin', 'admin', { turf: 'admin', paving: 'admin' });
  const plain = await addUser('equi_user', 'level2', { turf: 'level2', paving: 'level2' });

  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'eqren-ui-'));
  const xlsxPath = path.join(dir, 'Equipment register 2027.xlsx');
  const csvPath = path.join(dir, 'register.csv');
  fs.writeFileSync(xlsxPath, registerXlsx());
  fs.writeFileSync(csvPath, CSV_BAD);

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const shots = process.env.SHOT_DIR || '';

  try {
    console.log('\nDivisions: the way in');
    {
      const page = await signedInPage(browser, admin);
      await page.goto(base + '/divisions.html');
      await page.waitForSelector('#eqRenameBtn', { state: 'visible', timeout: 15000 }).catch(() => {});
      ok('a company admin sees Equipment', await page.locator('#eqRenameBtn').isVisible());
      ok('... and it goes to the equipment page', (await page.locator('#eqRenameBtn').getAttribute('href')) === 'equipment-rename.html');
      ok('... next to Manage System', await page.locator('#addUserBtn').isVisible());
      await page.context().close();

      const page2 = await signedInPage(browser, plain);
      await page2.goto(base + '/divisions.html');
      await page2.waitForSelector('#userLabel', { timeout: 15000 });
      await page2.waitForTimeout(800);
      ok('somebody who is not an admin does not see it', !(await page2.locator('#eqRenameBtn').isVisible()));
      await page2.goto(base + '/equipment-rename.html#rename');
      await page2.waitForSelector('#denied:not(.hidden)', { timeout: 10000 }).catch(() => {});
      ok('... and the page turns them away', /for company admins/.test(await text(page2, '#denied')) && !(await page2.locator('#app').isVisible()));
      await page2.context().close();
    }

    const page = await signedInPage(browser, admin);
    const dialogs = [];
    page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
    await page.goto(base + '/equipment-rename.html#rename');

    console.log('\nThe page, before a file');
    await until(page, () => document.querySelectorAll('#divs input').length > 0);
    const divs = await page.$$eval('#divs input', els => els.map(e => e.value + (e.checked ? '+' : '-')));
    ok('the divisions open to the admin are offered, all picked', divs.join() === 'turf+,paving+', divs);
    ok('Dust and the Trucking division are said to wait for a pass of their own', /Dust.*Trucking division's units/.test(await text(page, '#later')));
    ok('History says nothing is applied yet', /Nothing applied yet/.test(await text(page, '#histBody')), await text(page, '#histBody'));
    ok('Check waits for a file', await page.locator('#checkBtn').isDisabled() && /Load the register first/.test(await text(page, '#checkNote')));

    console.log('\nLoading the register (.xlsx)');
    await page.setInputFiles('#file', xlsxPath);
    await until(page, () => /Read|No |not|cannot/.test(document.getElementById('fileMsg').textContent) && !/Reading/.test(document.getElementById('fileMsg').textContent));
    const fileMsg = await text(page, '#fileMsg');
    ok('the Register tab is read: 4 machines, each with a current name', /Read 4 machines from Equipment register 2027\.xlsx \(sheet "Register"\)\. 4 have a current name/.test(fileMsg), fileMsg);
    ok('Check is ready', !(await page.locator('#checkBtn').isDisabled()));
    const sent = await page.evaluate(() => sheetRows);
    ok('the title row is passed over and the headings found', sent.length === 4 && sent[0].sheetRow === 3, sent.map(r => r.sheetRow));
    ok('New Name with no saved value is left for the server to build', sent[0].newName === undefined, sent[0]);
    ok('... and an empty saved value too, not read as 0', sent[1].newName === undefined, sent[1]);
    ok('"(auto)" columns are not read', sent.every(r => !('annualOther' in r) && r.vin && !String(r.vin).includes('OK')), sent[0]);
    ok('a row\'s fields: make, model, type, VIN, rate, depreciation', sent[0].make === 'Cat' && sent[0].model === '315' && sent[0].type === 'Excavator'
      && sent[0].vin === '1CAT315EXC0001234' && sent[0].internalRate === 95 && sent[0].annualDepreciation === 12000, sent[0]);
    ok('the current names by division', sent[0].current.turf === 'Excavator 1' && sent[0].current.paving === 'Excavator 1'
      && sent[2].current.paving === 'Roller 3' && sent[3].current.dust === 'Water Truck 1', sent.map(r => r.current));
    ok('In-Service Date, a date serial, is read as a date', sent[0].inServiceDate === '2023-03-15', sent[0].inServiceDate);

    console.log('\nChecking Turf only');
    await page.uncheck('#divs input[value="paving"]');
    await page.click('#checkBtn');
    await until(page, () => !document.getElementById('result').classList.contains('hidden') || /err/.test(document.getElementById('checkMsg').className));
    ok('the check shows no problems', (await page.locator('#problems li').count()) === 0, await text(page, '#problems').catch(() => ''));
    const totals = await text(page, '#totals');
    ok('Turf: 2 renames, 3 daily rows, 11 equip. hrs', /TURF\s*2 renames\s*3 daily rows · 11 equip\. hrs/i.test(totals), totals);
    ok('nothing of Paving\'s is counted', !/PAVING/i.test(totals), totals);
    ok('the register keeps all 4 machines', /4 machines/.test(totals), totals);
    const rowsTxt = await page.$$eval('#rowsBody tr', trs => trs.map(tr => Array.from(tr.cells).map(td => td.innerText.replace(/\s+/g, ' ').trim())));
    const r3 = rowsTxt.find(r => r[0] === '3');
    ok('row 3: new name built from Make, Model, Type and the last 4 of the VIN', r3 && r3[1] === 'Cat 315 Excavator - 1234', r3);
    ok('... Turf: Excavator 1 → the new name, with its 2 rows and 8 hours', r3 && /Turf: Excavator 1 → Cat 315 Excavator - 1234/.test(r3[3])
      && r3[5] === '2' && r3[6] === '8', r3);
    ok('... Paving\'s Excavator 1, another machine, is not renamed this time', r3 && /Paving: Excavator 1\s*not this time/.test(r3[3]), r3);
    const r6 = rowsTxt.find(r => r[0] === '6');
    ok('the Dust row waits for its own pass', r6 && /Dust: Water Truck 1\s*not renamed yet/.test(r6[3]), r6);
    ok('... it goes on Turf, and on Paving (which names it) when Paving is picked', r3 && /^Turf\s*Paving\s*not this time$/.test(r3[4]), r3);
    const r5g = rowsTxt.find(r => r[0] === '5');
    ok('the roller goes on Paving, not picked this time', r5g && /^Paving\s*not this time$/.test(r5g[4]), r5g);
    const r6g = rowsTxt.find(r => r[0] === '6');
    ok('the Dust row goes on no list', r6g && r6g[4] === 'no list', r6g);
    const lists = await text(page, '#lists');
    ok('Turf\'s list: 2 machines from the sheet, both already on it, none to add', /TURF LIST/i.test(lists)
      && /2 machines\s*from the sheet · 2 already on the list · 0 to add/.test(lists), lists);
    ok('... nothing of Paving\'s list', !/PAVING LIST/i.test(lists), lists);
    ok('... the Inventory tab\'s Turf Machine is not offered to take off', !/Turf Machine/.test(lists) && (await page.locator('#lists input[data-off]').count()) === 0, lists);
    await page.click('#lists summary');
    ok('... the rate the sheet gives the skid steer, which had none', /Bobcat S650 Skid Steer - 9999: — → \$55\.00/.test(await text(page, '#lists')), await text(page, '#lists'));
    const placed = await text(page, '#placed');
    ok('the water truck (Dust) is said to go on no list', /On no list/i.test(placed) && /Intl 7400 Water Truck - 5555 \(Dust\)/.test(placed), placed.replace(/\n/g, ' / '));
    ok('the roller waits for Paving, not picked this time', /Hamm HD12 Roller - 4444 \(Paving\)/.test(placed), placed);
    ok('a warning about the Dust row', /Dust/.test(await text(page, '#warnings')), await text(page, '#warnings'));
    ok('Apply is ready, and says what it does', !(await page.locator('#applyBtn').isDisabled())
      && /Renames 2 machines and sets the equipment list of Turf from the sheet, in one step/.test(await text(page, '#applyNote')), await text(page, '#applyNote'));
    const numeric = await vercelCall(renameHandler, 'POST', { authorization: 'Bearer ' + admin.token },
      { action: 'preview', divisions: ['turf'], rows: [{ sheetRow: 4, make: 'Bobcat', model: 'S650', type: 'Skid Steer', vin: 'ABOBCATS650009999', newName: 0, current: { turf: 'Skid Steer' } }] });
    ok('the server builds the name when New Name comes as a number', numeric.code === 200 && numeric.body.rows[0].newName === 'Bobcat S650 Skid Steer - 9999', numeric.body);
    ok('nothing changed yet', (await q('SELECT value FROM app_data WHERE key = $1', [CO + ':fct_lists']))[0].value.equipment[0].name === 'Excavator 1');

    console.log('\nChanging the divisions after the check');
    await page.check('#divs input[value="paving"]');
    ok('Apply is taken away', await page.locator('#applyBtn').isDisabled());
    ok('... and the page asks for a new check', /Check again before applying/.test(await text(page, '#checkMsg')));
    await page.uncheck('#divs input[value="paving"]');
    await page.click('#checkBtn');
    await until(page, () => !document.getElementById('applyBtn').disabled);

    if (shots) await page.screenshot({ path: path.join(shots, 'eqren-preview.png'), fullPage: true });

    console.log('\nApply');
    await page.click('#applyBtn');
    await until(page, () => /Done|failed|Nothing|again/.test(document.getElementById('applyMsg').textContent), null, 30000);
    const applyMsg = await text(page, '#applyMsg');
    ok('it asked first, saying what it does', dialogs.length === 1 && /Apply the sheet to Turf\?/.test(dialogs[0]) && /2 machines renamed/.test(dialogs[0])
      && /0 machines added to the lists, 0 old names taken off/.test(dialogs[0]), dialogs);
    ok('done: 2 machines renamed', /^Done\. 2 machines renamed; \d+ records changed/.test(applyMsg), applyMsg);
    ok('Apply is not offered twice', await page.locator('#applyBtn').isDisabled());
    const L = (await q('SELECT value FROM app_data WHERE key = $1', [CO + ':fct_lists']))[0].value;
    ok('Turf\'s list is the sheet\'s: renamed, at the sheet\'s rates, marked as the register\'s; Turf Machine kept',
      L.equipment[0].name === 'Cat 315 Excavator - 1234' && L.equipment[0].unit_cost === 95 && L.equipment[0].register === true
      && L.equipment[1].name === 'Bobcat S650 Skid Steer - 9999' && L.equipment[1].unit_cost === 55 && L.equipment[1].register === true
      && L.equipment[2] === 'Turf Machine' && L.equipment.length === 3, L.equipment);
    const dt = await q("SELECT division, equipment FROM daily_tracking WHERE company_code = $1 ORDER BY division, equip_hours DESC", [CO]);
    ok('Turf\'s daily rows are renamed (spacing folded), Paving\'s are not',
      dt.map(r => r.division + ':' + r.equipment).join('|') === 'paving:Paving Pickup|paving:Excavator 1|paving:Roller 3|turf:Cat 315 Excavator - 1234|turf:Bobcat S650 Skid Steer - 9999|turf:Cat 315 Excavator - 1234', dt);
    const units = await q('SELECT name, vin FROM equipment_units WHERE company_code = $1 ORDER BY name', [CO]);
    ok('the register keeps each machine with its VIN', units.length === 4 && units.some(u => u.name === 'Cat 315 Excavator - 1234' && u.vin === '1CAT315EXC0001234'), units);
    await until(page, () => /Apply #/.test(document.getElementById('histBody').textContent));
    const hist1 = await page.$$eval('#histBody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ')));
    ok('History shows the apply, by whom, Turf, 2 machines, the list +0 −0', hist1.length === 1 && /equi_admin/.test(hist1[0]) && /Apply #\d+/.test(hist1[0])
      && /Turf/.test(hist1[0]) && /\b2\b/.test(hist1[0]) && /Turf \+0 −0/.test(hist1[0]), hist1);
    ok('... with an Undo button', (await page.locator('#histBody [data-undo]').count()) === 1);

    console.log('\nA sheet with problems (.csv)');
    await page.setInputFiles('#file', csvPath);
    await until(page, () => /Read|No |not/.test(document.getElementById('fileMsg').textContent) && !/Reading/.test(document.getElementById('fileMsg').textContent));
    ok('the .csv is read: 3 machines', /Read 3 machines from register\.csv/.test(await text(page, '#fileMsg')), await text(page, '#fileMsg'));
    ok('loading a new file clears the old check', await page.locator('#result').isHidden());
    await page.check('#divs input[value="paving"]');
    await page.uncheck('#divs input[value="turf"]');
    await page.click('#checkBtn');
    await until(page, () => !document.getElementById('result').classList.contains('hidden') || /err/.test(document.getElementById('checkMsg').className));
    const probs = await text(page, '#problems');
    ok('two rows giving one new name is a problem', /Cat 316 Excavator - 4321/.test(probs) && /problem/i.test(probs), probs);
    ok('two rows claiming Paving\'s Roller 3 is a problem', /Roller 3/.test(probs), probs);
    ok('Apply is not offered, and says why', await page.locator('#applyBtn').isDisabled() && /Fix the problems above/.test(await text(page, '#applyNote')));
    const odd = await page.$$eval('#rowsBody tr', trs => trs.map(tr => tr.cells[1] && tr.cells[1].innerText).filter(Boolean));
    ok('a name with markup in it is shown as text', odd.some(t => t.includes('<img src=x onerror="window.__xss=1">')), odd);
    ok('... and never run', await page.evaluate(() => window.__xss === undefined && !document.querySelector('#rowsBody img, #problems img')));

    console.log('\nA rename applied by somebody else after the check');
    await page.setInputFiles('#file', xlsxPath);
    await until(page, () => /Read 4/.test(document.getElementById('fileMsg').textContent));
    await page.check('#divs input[value="paving"]');
    await page.uncheck('#divs input[value="turf"]');
    await page.click('#checkBtn');
    await until(page, () => !document.getElementById('applyBtn').disabled);
    ok('Paving checks clean: 2 renames', /PAVING\s*2 renames/i.test(await text(page, '#totals')), await text(page, '#totals'));
    // Another admin renames Paving's Roller 3 meanwhile.
    const elsewhere = await vercelCall(renameHandler, 'POST', { authorization: 'Bearer ' + admin.token }, {
      action: 'apply', divisions: ['paving'], expectLastBatchId: (await q('SELECT MAX(id)::text AS id FROM equipment_rename_batches WHERE company_code = $1', [CO]))[0].id,
      rows: [{ sheetRow: 2, make: 'Hamm', model: 'HD12', type: 'Roller', vin: 'HAMMHD12ROLLR4444', current: { paving: 'Roller 3' } }],
      keep: { paving: ['Excavator 1', 'Old Paver', 'Paving Pickup'] },
    });
    ok('(the other rename landed)', elsewhere.code === 200 && elsewhere.body.applied === true, elsewhere.body);
    await page.click('#applyBtn');
    await until(page, () => /Done|again|Nothing|fail/.test(document.getElementById('applyMsg').textContent), null, 30000);
    ok('this one is refused: check again', /Another rename was applied since this one was checked/.test(await text(page, '#applyMsg')), await text(page, '#applyMsg'));
    ok('... Apply is taken away until it is checked again', await page.locator('#applyBtn').isDisabled());
    ok('... and nothing of it was applied', (await q('SELECT value FROM app_data WHERE key = $1', [CO + ':fct_paving_lists']))[0].value.equipment[0].name === 'Excavator 1');

    console.log('\nUndo, newest first');
    await page.reload();
    await until(page, () => (document.querySelectorAll('#histBody tr').length === 2));
    const hist2 = await page.$$eval('#histBody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ')));
    ok('History lists both renames, newest first', /Paving/.test(hist2[0]) && /Turf/.test(hist2[1]), hist2);
    const undoIds = await page.$$eval('#histBody [data-undo]', b => b.map(x => x.getAttribute('data-undo')));
    const newest = (await q('SELECT MAX(id)::text AS id FROM equipment_rename_batches WHERE company_code = $1', [CO]))[0].id;
    ok('only the newest has an Undo button', undoIds.length === 1 && undoIds[0] === newest, undoIds);
    dialogs.length = 0;
    await page.click('#histBody [data-undo]');
    await until(page, () => /undone|cannot|failed|first/.test(document.getElementById('histMsg').textContent), null, 30000);
    ok('it asked first', dialogs.length === 1 && new RegExp(`Undo apply #${newest}\\?`).test(dialogs[0]), dialogs);
    ok('the newest is undone', new RegExp(`Apply #${newest} undone`).test(await text(page, '#histMsg')), await text(page, '#histMsg'));
    ok('Paving\'s Roller 3 is back', (await q('SELECT value FROM app_data WHERE key = $1', [CO + ':fct_paving_lists']))[0].value.equipment[1] === 'Roller 3');
    await until(page, () => (document.querySelectorAll('#histBody tr').length === 3));
    const hist3 = await page.$$eval('#histBody tr', trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ')));
    ok('History shows the undo, and the rename marked undone', new RegExp(`Undo of #${newest}`).test(hist3[0]) && /undone/.test(hist3[1]), hist3);
    const nextUndo = await page.$$eval('#histBody [data-undo]', b => b.map(x => x.getAttribute('data-undo')));
    ok('the Turf rename is now the one Undo is offered on', nextUndo.length === 1 && nextUndo[0] !== newest && /Turf/.test(hist3[2]), nextUndo);
    dialogs.length = 0;
    await page.click('#histBody [data-undo]');
    await until(page, () => /undone|cannot|failed|first/.test(document.getElementById('histMsg').textContent) && !/Undoing/.test(document.getElementById('histMsg').textContent), null, 30000);
    await until(page, () => (document.querySelectorAll('#histBody tr').length === 4));
    const L2 = (await q('SELECT value FROM app_data WHERE key = $1', [CO + ':fct_lists']))[0].value;
    ok('Turf\'s list is back to its old names', L2.equipment[0].name === 'Excavator 1' && L2.equipment[1] === 'Skid Steer', L2.equipment);
    ok('... at its old rates', L2.equipment[0].unit_cost === '95' && !L2.equipment[0].register, L2.equipment);
    ok('no Undo is left to offer', (await page.locator('#histBody [data-undo]').count()) === 0);

    console.log('\nNames no row claims: taken off, or kept');
    await page.setInputFiles('#file', xlsxPath);
    await until(page, () => /Read 4/.test(document.getElementById('fileMsg').textContent));
    await page.check('#divs input[value="paving"]');
    await page.uncheck('#divs input[value="turf"]');
    await page.click('#checkBtn');
    await until(page, () => !document.getElementById('applyBtn').disabled);
    const offers = await page.$$eval('#lists input[data-off]', els => els.map(e => `${e.getAttribute('data-off')}${e.checked ? '+' : '-'}`));
    ok('Paving offers its two names no row claims, both ticked to come off', offers.sort().join() === 'Old Paver+,Paving Pickup+', offers);
    const offerTxt = await text(page, '#lists .offer');
    ok('... each with what it carries (Paving Pickup: 1 daily row, 7 hrs; Old Paver: no entries)',
      /Paving Pickup\s*1 daily row · 7 hrs/.test(offerTxt) && /Old Paver\s*no entries/.test(offerTxt), offerTxt);
    ok('... the count of names to take off in the heading', /PAVING LIST · 2 TO TAKE OFF/i.test(await text(page, '#lists .lbl')), await text(page, '#lists .lbl'));
    await page.uncheck('#lists input[data-off="Old Paver"]');
    ok('unticking one counts it off', /PAVING LIST · 1 TO TAKE OFF/i.test(await text(page, '#lists .lbl')), await text(page, '#lists .lbl'));
    dialogs.length = 0;
    await page.click('#applyBtn');
    await until(page, () => /Done|failed|Nothing|again/.test(document.getElementById('applyMsg').textContent), null, 30000);
    ok('it asked, counting 1 name to take off', dialogs.length === 1 && /1 old name taken off/.test(dialogs[0]), dialogs);
    ok('done', /^Done\./.test(await text(page, '#applyMsg')), await text(page, '#applyMsg'));
    const PL = (await q('SELECT value FROM app_data WHERE key = $1', [CO + ':fct_paving_lists']))[0].value;
    const plNames = PL.equipment.map(e => (typeof e === 'string' ? e : e.name));
    ok('Paving\'s list: the sheet\'s machines, Old Paver kept, Paving Pickup off', plNames.includes('Cat 315 Excavator - 1234') && plNames.includes('Hamm HD12 Roller - 4444')
      && plNames.includes('Old Paver') && !plNames.includes('Paving Pickup') && !plNames.includes('Excavator 1') && !plNames.includes('Roller 3'), plNames);
    ok('... Hamm at the sheet\'s rate, Old Paver at its own', PL.equipment.find(e => e.name === 'Hamm HD12 Roller - 4444').unit_cost === 40
      && PL.equipment.find(e => e.name === 'Old Paver').unit_cost === 50 && !PL.equipment.find(e => e.name === 'Old Paver').register, PL.equipment);
    const pick = await q("SELECT equipment FROM daily_tracking WHERE company_code = $1 AND equip_hours = 7", [CO]);
    ok('the past daily row of the name taken off keeps it', pick.length === 1 && pick[0].equipment === 'Paving Pickup', pick);
    await until(page, () => /Paving \+0 −1/.test(document.getElementById('histBody').textContent));
    ok('History counts it: Paving +0 −1', true);
    await page.click('#checkBtn');
    await until(page, () => !document.getElementById('result').classList.contains('hidden') && !/Checking/.test(document.getElementById('checkMsg').textContent));
    await page.waitForTimeout(300);
    const again = await page.$$eval('#lists input[data-off]', els => els.map(e => `${e.getAttribute('data-off')}${e.checked ? '+' : '-'}`));
    ok('checked again: Old Paver stays kept, the sheet now matches', again.join() === 'Old Paver-' && /The lists already match the sheet/.test(await text(page, '#applyNote')), { again, note: await text(page, '#applyNote') });
    ok('no script errors on the page', page.errors.length === 0, page.errors);
    await page.context().close();

    console.log('\nTie past hours to machines');
    {
      const putJob = (key, value) => q(`INSERT INTO app_data (key, value, updated_at) VALUES ($1, $2::jsonb, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [CO + ':' + key, JSON.stringify(value)]);
      await putJob('fct_project_j1', { id: 'j1', 'project-name': 'Smith Park', 'job-number': '2601' });
      await putJob('fct_project_j2', { id: 'j2', name: 'Oak Street' });
      await q(`INSERT INTO equipment_units (company_code, unit_key, name, type, home_division) VALUES ($1, 'FORDUNIT', 'Ford F-250 Pickup - 1111', 'Pickup', 'Turf')`, [CO]);
      const dr = (job, equipment, date, hours, who) => q(`INSERT INTO daily_tracking (company_code, division, project_id, date, employee, equipment, equip_hours, equip_unit_cost, updated_at)
        VALUES ($1, 'turf', $2, $3, $4, $5, $6, 25, NOW() - interval '1 day')`, [CO, job, date, who, equipment, hours]);
      await dr('j1', 'Pickup', '2026-10-01', 3, 'Bob');
      await dr('j1', 'Pickup', '2026-10-02', 2, 'Al');
      await dr('j2', 'Pickup', '2026-10-05', 3, 'Bob');
      await dr('j1', 'Lowboy <img src=x onerror="window.__xss2=1">', '2026-10-02', 1, 'Sam');
      await dr('j2', '=HYPERLINK("http://x.test","Rental")', '2026-10-06', 1, '@Sam');
      const tp = await signedInPage(browser, admin);
      const tdialogs = [];
      tp.on('dialog', d => { tdialogs.push(d.message()); d.accept(); });
      await tp.goto(base + '/equipment-rename.html#rename');
      await until(tp, () => /Pickup/.test(document.getElementById('ties').textContent));
      const sums = await tp.$$eval('#ties details.tie summary', els => els.map(e => e.innerText.replace(/\s+/g, ' ')));
      ok('each name not in the register is listed, with its hours and jobs to tie', sums.some(s => /^Pickup 8 equip\. hrs · 2 jobs to tie/.test(s))
        && sums.some(s => /^Paving Pickup 7 equip\. hrs · 1 job to tie/.test(s)) && !sums.some(s => /Ford F-250|Cat 315/.test(s)), sums);
      ok('a name with markup in it is shown as text, never run', sums.some(s => /Lowboy <img src=x/.test(s)) && !(await tp.evaluate(() => window.__xss2)), sums);
      ok('Apply waits for a pick; the call sheet is ready', await tp.locator('#tieApply').isDisabled() && !(await tp.locator('#tiePrint').isDisabled())
        && /Pick a machine/.test(await text(tp, '#tieNote')), await text(tp, '#tieNote'));
      const pickupBox = tp.locator('#ties details.tie', { hasText: /^\s*Pickup 8/ });
      await pickupBox.locator('summary').click();
      await until(tp, () => document.querySelectorAll('#ties details.tie[open] select[data-pick]').length === 2);
      const jobRows = await pickupBox.locator('tbody tr').evaluateAll(trs => trs.map(tr => tr.innerText.replace(/\s+/g, ' ')));
      ok('opened: job by job, with dates, days, hours and who logged it', /^Smith Park · 2601 10\/1\/2026 – 10\/2\/2026 2 5\b.*(Al, Bob|Bob, Al)/.test(jobRows[0])
        && /^Oak Street 10\/5\/2026 1 3 .*Bob/.test(jobRows[1]), jobRows);
      const groups = await pickupBox.locator('select[data-pick]').first().evaluate(s => Array.from(s.querySelectorAll('optgroup')).map(g => `${g.label}: ${Array.from(g.children).map(o => o.value).join('|')}`));
      ok('the machines like Pickup come first, then every other', /^Like Pickup: Ford F-250 Pickup - 1111$/.test(groups[0]) && /^Every other machine: .*Cat 315 Excavator - 1234/.test(groups[1]), groups);
      await pickupBox.locator('select[data-pick]').first().selectOption('Ford F-250 Pickup - 1111');
      await until(tp, () => /Saved/.test(document.getElementById('tieMsg').textContent));
      ok('a pick saves at once', /Saved: Pickup on Smith Park · 2601 was Ford F-250 Pickup - 1111/.test(await text(tp, '#tieMsg'))
        && (await q(`SELECT to_name FROM equipment_tie_picks WHERE company_code = $1 AND job_id = 'j1'`, [CO]))[0].to_name === 'Ford F-250 Pickup - 1111', await text(tp, '#tieMsg'));
      ok('... counted, and Apply offered', /1 picked/.test(await pickupBox.locator('summary').innerText()) && !(await tp.locator('#tieApply').isDisabled())
        && /1 job picked/.test(await text(tp, '#tieNote')), await text(tp, '#tieNote'));
      if (shots) await tp.locator('#tieCard').screenshot({ path: path.join(shots, 'eqren-ties.png') });
      await tp.reload();
      await until(tp, () => /1 picked/.test(document.getElementById('ties').textContent));
      ok('... and still there after a reload', true);

      console.log('\nThe call sheet');
      await tp.evaluate(() => {
        window.print = () => {
          window.__printed = { text: document.getElementById('callSheet').innerText, on: document.body.classList.contains('print-calls') };
          setTimeout(() => window.dispatchEvent(new Event('afterprint')), 50);
        };
      });
      await tp.click('#tiePrint');
      const printed = await tp.evaluate(() => window.__printed);
      ok('Print lays out the jobs still to tie, by division and name, with the picks made', printed && printed.on && /Call sheet/.test(printed.text)
        && /Turf[\s\S]*Pickup[\s\S]*Smith Park · 2601[\s\S]*Ford F-250 Pickup - 1111[\s\S]*Oak Street/.test(printed.text) && /Paving[\s\S]*No job set/.test(printed.text), printed);
      await tp.waitForTimeout(300);
      ok('... and the page comes back after printing', !(await tp.evaluate(() => document.body.classList.contains('print-calls'))));
      const [dl] = await Promise.all([tp.waitForEvent('download'), tp.click('#tieCsv')]);
      const csv = fs.readFileSync(await dl.path(), 'utf8');
      ok('Download: a CSV of the same', /^Division,Name,Job,First date,Last date,Days,Equip\. hrs,Hauls,Loads,Logged by,Machine picked\r\n/.test(csv)
        && /Turf,Pickup,Smith Park · 2601,2026-10-01,2026-10-02,2,5,,,(Al; Bob|Bob; Al),Ford F-250 Pickup - 1111\r\n/.test(csv)
        && /Turf,"Lowboy <img src=x onerror=""window.__xss2=1"">"/.test(csv)
        && /Turf,"'=HYPERLINK\(""http:\/\/x\.test"",""Rental""\)",Oak Street,.*,'@Sam,/.test(csv), csv);
      await tp.fill('#tieFind', 'oak');
      await tp.waitForTimeout(150);
      const found = await tp.$$eval('#ties details.tie', els => els.map(e => `${e.querySelector('summary b').textContent}${e.open ? '(open)' : ''}`));
      ok('Find: a job name finds the names logged on it, opened', found.join('|') === 'Pickup(open)|=HYPERLINK("http://x.test","Rental")(open)', found);
      await tp.fill('#tieFind', '');

      console.log('\nApply the picks');
      await q(`INSERT INTO equipment_rename_batches (company_code, kind, maps) VALUES ($1, 'undo', '{}'::jsonb)`, [CO]);
      tdialogs.length = 0;
      await tp.click('#tieApply');
      await until(tp, () => /Done|again|Nothing|not/.test(document.getElementById('tieApplyMsg').textContent), null, 30000);
      ok('applied by somebody else since the read: refused, the page reads again', /Something was applied since/.test(await text(tp, '#tieApplyMsg'))
        && tdialogs.length === 1 && /Tie 1 job to the machines picked\?/.test(tdialogs[0]), { msg: await text(tp, '#tieApplyMsg'), tdialogs });
      await tp.waitForTimeout(500);
      tdialogs.length = 0;
      await tp.click('#tieApply');
      await until(tp, () => /^Done/.test(document.getElementById('tieApplyMsg').textContent), null, 30000);
      ok('the second try ties it', /Done\. 1 job tied; 2 entries moved to their machines\./.test(await text(tp, '#tieApplyMsg')), await text(tp, '#tieApplyMsg'));
      const tiedRows = await q(`SELECT project_id, equipment FROM daily_tracking WHERE company_code = $1 AND project_id IN ('j1','j2') AND equipment ILIKE '%pick%' ORDER BY project_id, date`, [CO]);
      ok('Smith Park\'s Pickup rows are the Ford; Oak Street\'s keep Pickup', tiedRows.map(r => `${r.project_id}:${r.equipment}`).join('|')
        === 'j1:Ford F-250 Pickup - 1111|j1:Ford F-250 Pickup - 1111|j2:Pickup', tiedRows);
      await until(tp, () => /Tie #/.test(document.getElementById('histBody').textContent));
      const h0 = await tp.$eval('#histBody tr', tr => tr.innerText.replace(/\s+/g, ' '));
      ok('History shows the tie, with its Undo', /Tie #\d+ Turf Turf 1 job tied/.test(h0) && (await tp.locator('#histBody [data-undo][data-kind="tie"]').count()) === 1, h0);
      ok('a name opened before stays open after the page reads again', await tp.locator('#ties details.tie', { hasText: /^\s*Pickup 3/ }).evaluate(d => d.open));
      const pickupAfter = tp.locator('#ties details.tie', { hasText: /^\s*Pickup 3/ });
      const after = await pickupAfter.locator('tbody').innerText();
      ok('the job shows as tied; Oak Street still to tie', /Smith Park · 2601[\s\S]*tied\s+Ford F-250 Pickup - 1111 \(Tie #\d+\)/.test(after) && /Oak Street/.test(after)
        && /3 equip\. hrs · 1 job to tie · 1 tied/.test(await pickupAfter.locator('summary').innerText()), after);

      console.log('\nUndo the tie');
      tdialogs.length = 0;
      await tp.click('#histBody [data-undo]');
      await until(tp, () => /undone|cannot|first|fail/.test(document.getElementById('histMsg').textContent), null, 30000);
      ok('it asked, saying the jobs go back', tdialogs.length === 1 && /^Undo tie #\d+\?/.test(tdialogs[0]) && /picks come back/.test(tdialogs[0]), tdialogs);
      ok('undone', /Tie #\d+ undone\./.test(await text(tp, '#histMsg')), await text(tp, '#histMsg'));
      const backRows = await q(`SELECT equipment FROM daily_tracking WHERE company_code = $1 AND project_id = 'j1' AND equipment ILIKE '%pick%'`, [CO]);
      ok('Smith Park\'s rows back to Pickup', backRows.length === 2 && backRows.every(r => r.equipment === 'Pickup'), backRows);
      await until(tp, () => /1 picked/.test(document.getElementById('ties').textContent));
      ok('the pick is back to change', true);
      ok('no script errors on the page', tp.errors.length === 0, tp.errors);
      await tp.context().close();
    }

    console.log('\nA phone');
    {
      const phone = await signedInPage(browser, admin, { width: 390, height: 844 });
      await phone.goto(base + '/equipment-rename.html#rename');
      await until(phone, () => /Undo of/.test(document.getElementById('histBody').textContent));
      await phone.setInputFiles('#file', xlsxPath);
      await until(phone, () => /Read 4/.test(document.getElementById('fileMsg').textContent));
      await phone.click('#checkBtn');
      await until(phone, () => !document.getElementById('result').classList.contains('hidden'));
      const wide = await phone.evaluate(() => document.documentElement.scrollWidth);
      ok('the page fits the screen; the wide tables scroll inside their boxes', wide <= 390, wide);
      if (shots) await phone.screenshot({ path: path.join(shots, 'eqren-phone.png'), fullPage: true });
      ok('no script errors on the phone', phone.errors.length === 0, phone.errors);
      await phone.context().close();
    }
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    await cleanUp();
    await pool.end();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(async err => {
  console.error(err);
  process.exit(1);
});
