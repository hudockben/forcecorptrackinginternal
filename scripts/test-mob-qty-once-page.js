#!/usr/bin/env node
'use strict';
/**
 * The phone Daily Entry form puts each code block's quantity on one row, on
 * every job page (tracker.html, paving.html, kiewit-pinetree.html,
 * kiewit-mansio.html), booted whole in a real DOM against a scripted server.
 *
 * A code block's Quantity is the whole crew's. The form used to copy it onto
 * every ticked crew member's row, and every reader adds the rows up: a crew
 * of 3 putting down 100 SY stored 300. Now:
 *   - it goes on the first ticked crew member's row for that block (the Crew
 *     list's order, A to Z by name), 0 on the others; block by block;
 *   - with no crew ticked, on Code Block 1's first machine row (it was
 *     dropped); a quantity with no row to go on (a block with no hours, or a
 *     block past the first with no crew) is said, and nothing is sent;
 *   - the operator's machine still rides on his first row;
 *   - the label says "Quantity (whole crew, this code)"; the message names
 *     the row that took each block's quantity ("100 SY on Test Foreman One's
 *     row"), drawn as text; "Entries for this date" shows it once;
 *   - Repeat Last Entry gives the same rows; the cost-free form (level 2)
 *     the same, without money; level 1 has no Submit;
 *   - the save says qtyOnce, and so does the write-ahead log's resend of its
 *     rows; a row an older build kept is resent without it; any other bulk
 *     save (drPostBulk with no option) says nothing new, and only the phone
 *     form passes the option (the mass add, the CSV import and the move of a
 *     job's embedded rows never do);
 *   - a machine's own row that took the quantity shows it in "Entries for
 *     this date"; a message that names the row stays 10 s (4 s otherwise),
 *     and an earlier message's timer never takes a later one away; a save
 *     that did not get through says the rows are kept on the phone, not
 *     "added".
 *
 * Run: node scripts/test-mob-qty-once-page.js   (invented names only)
 */

const fs   = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = (...p) => path.resolve(__dirname, '..', ...p);
let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '\n      ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : ''}`); }
}
const settle = (ms = 300) => new Promise(res => setTimeout(res, ms));
const clone = v => JSON.parse(JSON.stringify(v));
const J = v => JSON.stringify(v);

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
  { file: 'kiewit-mansio.html',   division: 'mansio', pre: 'fct_mansio_' },
];
const FOREMAN = 'Test Foreman One', TWO = 'Test Laborer Two', THREE = 'Test Laborer Three', ODD = 'Test <i>Laborer</i> Four';
const LISTS = {
  employees: [
    { name: FOREMAN, non_prevailing_rate: 40, prevailing_rate: 60, job_class: 'Foreman' },
    { name: TWO, non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' },
    { name: THREE, non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' },
    { name: ODD, non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' },
  ],
  equipment: [{ name: 'Sample Loader 1', unit_cost: 55 }, { name: 'Sample Roller 2', unit_cost: 35 }],
  suppliers: [], job_classes: ['Foreman', 'Laborer'], field_types: [],
  cost_codes: [{ value: 'Site' }], sub_codes: [{ cost_code: 'Site', value: 'Grade' }, { cost_code: 'Site', value: 'Seed' }],
};
const JOB = { id: 'qaj1', 'project-name': 'Sample Field Job A', 'job-number': 'QA-1', status: 'In Progress',
  bidItems: [{ id: 'b1', cost_code: 'Site', sub_code: 'Grade', unit: 'SY', quantity: '1000', unit_cost: '5' },
             { id: 'b2', cost_code: 'Site', sub_code: 'Seed', unit: 'SF', quantity: '5000', unit_cost: '1' }] };

function boot(page, level) {
  const roles = { [page.division]: level };
  const user = { userId: 9, username: 'qa_mob', name: 'qa_mob', companyCode: 'QAMOB', role: level, isPlatformAdmin: false, divisionRoles: roles, allowedDivisions: [page.division] };
  const store = {
    [page.pre + 'project_' + JOB.id]: clone(JOB),
    [page.pre + 'projects_index']: { ids: [JOB.id], _ts: 1000 },
    [page.pre + 'lists']: clone(LISTS),
  };
  const calls = [], errors = [], alerts = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', e => { if (!/Not implemented: navigation/i.test(e.message || '')) errors.push(e.message); });
  const route = (call, u) => {
    const p = u.pathname, m = call.method;
    if (p === '/api/data/_batch') {
      const values = {}, versions = {}, ages = {};
      (u.searchParams.get('keys') || '').split(',').forEach(k => { if (k in store) { values[k] = clone(store[k]); versions[k] = 'v1'; ages[k] = null; } });
      return { status: 200, body: u.searchParams.get('versions') === '1' ? { values, versions, ages } : { values } };
    }
    if (p === '/api/data/_keys') {
      const prefix = u.searchParams.get('prefix') || '';
      return { status: 200, body: { prefix, ids: Object.keys(store).filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)) } };
    }
    if (p.startsWith('/api/data/')) {
      const key = decodeURIComponent(p.slice('/api/data/'.length));
      if (m === 'GET') return { status: 200, body: { value: key in store ? clone(store[key]) : null, version: 'v1', age: null } };
      return { status: 200, body: { ok: true, version: 'v2' } };
    }
    if (p === '/api/daily-rows') return m === 'GET' ? { status: 200, body: { rows: [], hasMore: false, asOf: new Date().toISOString() } } : { status: 200, body: { ok: true } };
    if (p === '/api/purchase-orders' && m === 'GET') return { status: 200, body: { purchaseOrders: [], updatedAt: null } };
    return null;
  };
  const EMPTY = { ok: true, value: null, rows: [], entries: [], jobs: [], employees: [] };
  const dom = new JSDOM(fs.readFileSync(root(page.file), 'utf8'), {
    runScripts: 'dangerously', url: 'https://datawatch.app/' + page.file, virtualConsole: vc,
    beforeParse(w) {
      w.localStorage.setItem('fct_token', 'tok');
      w.localStorage.setItem('fct_user', JSON.stringify(user));
      w.localStorage.setItem('fct_division', page.division);
      w.fetch = async (url, init) => {
        const call = { url: String(url), method: (init && init.method) || 'GET', body: null };
        try { call.body = init && init.body ? JSON.parse(init.body) : null; } catch { call.body = init.body; }
        calls.push(call);
        const res = route(call, new URL(call.url, 'https://datawatch.app')) || { status: 200, body: EMPTY };
        const out = { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => clone(res.body), text: async () => JSON.stringify(res.body) };
        out.clone = () => out;
        return out;
      };
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      w.scrollTo = () => {};
      w.alert = m => alerts.push(String(m)); w.confirm = () => true; w.prompt = () => null;
      w.HTMLCanvasElement.prototype.getContext = () => null;
    },
  });
  const w = dom.window;
  const posts = () => calls.filter(c => c.method === 'POST' && new URL(c.url, 'https://datawatch.app').pathname === '/api/daily-rows' && !/action=/.test(c.url));
  return { w, doc: w.document, calls, errors, alerts, posts };
}

/** A fresh form, filled as a foreman would: project, today's date, crew ticks, blocks, machines. */
function fill(b, { crew = [], blocks = [], equip = [] }) {
  const { w, doc } = b;
  w.eval('renderMobileEntryForm()');
  doc.getElementById('mob-project').value = JOB.id;
  crew.forEach(n => {
    const cb = [...doc.querySelectorAll('.mob-emp-cb')].find(c => c.value === n);
    cb.checked = true; cb.dispatchEvent(new w.Event('change', { bubbles: true }));
  });
  blocks.forEach((bl, i) => {
    if (i > 0) w.eval('mobAddCodeBlock()');
    const cc = doc.querySelector(`.mob-cc-sel[data-block="${i}"]`);
    cc.value = bl.cc; w.mobUpdateSubCodesFor(cc);
    doc.querySelector(`.mob-sc-sel[data-block="${i}"]`).value = bl.sc;
    doc.querySelector(`.mob-hrs-inp[data-block="${i}"]`).value = bl.hours == null ? '' : String(bl.hours);
    doc.querySelector(`.mob-qty-inp[data-block="${i}"]`).value = bl.qty == null ? '' : String(bl.qty);
  });
  equip.forEach((e, i) => {
    const block = i === 0 ? doc.querySelector('#mob-equip-blocks .mob-equip-block') : w.mobAddEquipBlock();
    const sel = block.querySelector('.mob-eq-sel');
    sel.value = e.name; w.mobEquipUCFill(sel);
    block.querySelector('.mob-eq-hrs').value = String(e.hours);
    block.querySelector('.mob-eq-op').value = e.operator || '';
  });
}
async function submit(b) {
  const before = b.posts().length, alerts = b.alerts.length;
  b.doc.querySelector('.mob-submit-btn').click();
  await settle(250);
  return { body: b.posts().length > before ? b.posts().slice(-1)[0].body : null, alerts: b.alerts.slice(alerts) };
}
const banner = b => b.doc.querySelector('.mob-success-banner');
/** The delays the page asks of setTimeout from now until stop(). */
function spyTimers(b) {
  const delays = [], real = b.w.setTimeout;
  b.w.setTimeout = function (fn, ms, ...rest) { delays.push(Number(ms) || 0); return real.call(this, fn, ms, ...rest); };
  return { stop() { b.w.setTimeout = real; return delays; } };
}
const todayText = b => ((b.doc.getElementById('mob-today-entries') || {}).textContent || '').replace(/\s+/g, ' ');
const q = body => (body ? body.rows.map(r => [r.employee || r.equipment, r.quantity]) : null);

(async () => {
  console.log('The phone Daily Entry form puts each code block\'s quantity on one row.');
  console.log('\n[only the phone form says qtyOnce]');
  for (const page of PAGES) {
    const src = fs.readFileSync(root(page.file), 'utf8');
    const calls = [...src.matchAll(/(function\s+)?drPostBulk\(([^)]*)\)/g)].filter(m => !m[1])
      .map(m => ({ at: m.index, args: m[2].split(',').map(a => a.trim()) }));
    const form = src.indexOf('async function submitMobileEntry(');
    const formEnd = src.indexOf('\n}\n', form);
    const withOpts = calls.filter(c => c.args.length > 2);
    assert(`${page.file}: drPostBulk is passed { qtyOnce: true } once, from submitMobileEntry`,
      withOpts.length === 1 && withOpts[0].args.slice(2).join(',') === '{ qtyOnce: true }' && withOpts[0].at > form && withOpts[0].at < formEnd, withOpts);
    assert(`${page.file}:   the mass add, the CSV import and the move of embedded rows pass no option`,
      calls.length === 4 && calls.filter(c => c.args.length === 2).length === 3, calls.map(c => c.args));
  }
  for (const page of PAGES) {
    console.log(`\n[${page.file}: level 3]`);
    const b = boot(page, 'level3');
    await settle(1500);
    assert('the page booted and read the job', b.w.eval('_projectsLoaded') === true && b.w.eval(`!!getProj('${JOB.id}')`), b.errors.slice(0, 3));
    b.w.eval('renderMobileEntryForm()');
    const labels = [...b.doc.querySelectorAll('.mob-qty-inp')].map(i => i.previousElementSibling && i.previousElementSibling.textContent.trim());
    assert('the label reads "Quantity (whole crew, this code)"', J(labels) === J(['Quantity (whole crew, this code)']), labels);
    const order = [...b.doc.querySelectorAll('.mob-emp-cb')].map(c => c.value);
    assert('the Crew list runs A to Z by name', J(order) === J(LISTS.employees.map(e => e.name).sort((x, y) => x.localeCompare(y))) && order.indexOf(FOREMAN) < order.indexOf(THREE) && order.indexOf(THREE) < order.indexOf(TWO), order);

    // A crew of 3, one block.
    fill(b, { crew: [FOREMAN, TWO, THREE], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 100 }] });
    let timers = spyTimers(b);
    let s = await submit(b);
    let delays = timers.stop();
    assert('a crew of 3: 100 on Test Foreman One\'s row (first in the list), 0 on the others',
      J(q(s.body)) === J([[FOREMAN, 100], [THREE, 0], [TWO, 0]]), q(s.body));
    assert('  the save says qtyOnce', s.body && s.body.qtyOnce === true);
    assert('  the hours stay on every row', s.body && s.body.rows.every(r => r.labor_hours === 8));
    assert('  the message names the row, as text', banner(b) && /3 rows added — 3 emp · Site 8h · 100 SY on Test Foreman One's row$/.test(banner(b).textContent) && banner(b).children.length === 0,
      banner(b) && banner(b).textContent);
    assert('  it stays 10 s, to be read', delays.includes(10000), delays);
    await settle(50);
    const today = (b.doc.getElementById('mob-today-entries') || {}).textContent || '';
    assert('  "Entries for this date" shows the quantity once', (today.match(/100 units/g) || []).length === 1, today.replace(/\s+/g, ' ').slice(0, 300));
    assert('  the page holds the rows as sent', J(b.w.eval(`getProj('${JOB.id}').dailyRows.map(r => r.quantity)`)) === J([100, 0, 0]));

    // Repeat Last Entry.
    const repeat = [...b.doc.querySelectorAll('button')].find(x => /Repeat Last Entry/.test(x.textContent));
    repeat.click();
    await settle(200);
    s = await submit(b);
    assert('Repeat Last Entry: the same rows, the quantity once', J(q(s.body)) === J([[FOREMAN, 100], [THREE, 0], [TWO, 0]]), q(s.body));

    // A crew of 1; a crew whose first ticked is not the foreman.
    fill(b, { crew: [TWO], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 25 }] });
    s = await submit(b);
    assert('a crew of 1: on that row', J(q(s.body)) === J([[TWO, 25]]) && /25 SY on Test Laborer Two's row/.test(banner(b).textContent), [q(s.body), banner(b) && banner(b).textContent]);
    fill(b, { crew: [TWO, THREE], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 60 }] });
    s = await submit(b);
    assert('Test Laborer Two and Three ticked: on Test Laborer Three\'s row, first of them in the list', J(q(s.body)) === J([[THREE, 60], [TWO, 0]]), q(s.body));
    fill(b, { crew: [FOREMAN, TWO], blocks: [{ cc: 'Site', sc: 'Seed', hours: 1, qty: '' }] });
    timers = spyTimers(b);
    s = await submit(b);
    delays = timers.stop();
    assert('no quantity: the message names no row and stays 4 s, as before', J(q(s.body)) === J([[FOREMAN, 0], [TWO, 0]])
      && /2 rows added — 2 emp · Site 1h$/.test(banner(b).textContent) && delays.includes(4000) && !delays.includes(10000), [banner(b) && banner(b).textContent, delays]);

    // Several blocks.
    fill(b, { crew: [FOREMAN, TWO, THREE], blocks: [{ cc: 'Site', sc: 'Grade', hours: 6, qty: 100 }, { cc: 'Site', sc: 'Seed', hours: 2, qty: 400 }] });
    s = await submit(b);
    assert('two blocks: each block\'s quantity on its own first row', J(q(s.body)) === J([[FOREMAN, 100], [THREE, 0], [TWO, 0], [FOREMAN, 400], [THREE, 0], [TWO, 0]]), q(s.body));
    assert('  the message names both, with their codes', /100 SY \(Site \/ Grade\) on Test Foreman One's row · 400 SF \(Site \/ Seed\) on Test Foreman One's row$/.test(banner(b).textContent), banner(b).textContent);

    // The operator's machine.
    fill(b, { crew: [FOREMAN, TWO, THREE], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 100 }], equip: [{ name: 'Sample Loader 1', hours: 8, operator: TWO }, { name: 'Sample Roller 2', hours: 3 }] });
    s = await submit(b);
    const rows = s.body ? s.body.rows : [];
    assert('the operator\'s machine stays on his row; the quantity on Test Foreman One\'s; the shared machine\'s own row 0',
      J(rows.map(r => [r.employee, r.equipment, r.quantity])) === J([[FOREMAN, '', 100], [THREE, '', 0], [TWO, 'Sample Loader 1', 0], ['', 'Sample Roller 2', 0]]),
      rows.map(r => [r.employee, r.equipment, r.quantity]));

    // Machines only.
    fill(b, { crew: [], blocks: [{ cc: 'Site', sc: 'Grade', hours: '', qty: 80 }], equip: [{ name: 'Sample Loader 1', hours: 4 }, { name: 'Sample Roller 2', hours: 4 }] });
    s = await submit(b);
    assert('no crew, two machines: 80 on the first machine\'s row (it was dropped), 0 on the other', J(q(s.body)) === J([['Sample Loader 1', 80], ['Sample Roller 2', 0]]), q(s.body));
    assert('  the message names the machine\'s row', /80 SY on the Sample Loader 1 row$/.test(banner(b).textContent), banner(b).textContent);
    await settle(50);
    assert('  "Entries for this date" shows it on the machine\'s line', /🚗 Sample Loader 1 Site \/ Grade · 4h · 80 units/.test(todayText(b))
      && !/🚗 Sample Roller 2 Site \/ Grade · 4h · \d/.test(todayText(b)), todayText(b).slice(-400));

    // A quantity with no row to go on.
    fill(b, { crew: [FOREMAN, TWO], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 100 }, { cc: 'Site', sc: 'Seed', hours: '', qty: 40 }] });
    s = await submit(b);
    assert('a block with a quantity and no hours: said, nothing sent', !s.body && J(s.alerts) === J(['Enter hours for Code Block 2, or clear its quantity.']), s.alerts);
    fill(b, { crew: [], blocks: [{ cc: 'Site', sc: 'Grade', hours: '', qty: 10 }, { cc: 'Site', sc: 'Seed', hours: '', qty: 40 }], equip: [{ name: 'Sample Loader 1', hours: 4 }] });
    s = await submit(b);
    assert('no crew and a quantity on Code Block 2: said, nothing sent', !s.body && /With no crew ticked, Code Block 2's quantity has no row to go on/.test(s.alerts.join(' ')), s.alerts);

    // A name with markup in it is drawn as text.
    fill(b, { crew: [ODD], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 5 }] });
    s = await submit(b);
    assert('a name with markup: the message shows it as typed, no element made of it',
      banner(b) && banner(b).textContent.includes("5 SY on Test <i>Laborer</i> Four's row") && banner(b).querySelectorAll('i').length === 0, banner(b) && banner(b).innerHTML);

    // The write-ahead log's resend.
    const WAL_KEY = b.w.eval('_WAL_KEY');
    const now = Date.now();
    const oldRow = { id: now.toString(36) + 'old1x2y3', date: '2026-12-21', employee: FOREMAN, cost_code: 'Site', sub_code: 'Grade', labor_hours: 8, quantity: 100 };
    const newRow = Object.assign({}, oldRow, { id: now.toString(36) + 'new1x2y3', employee: TWO, quantity: 0 });
    b.w.eval('_walCache = null');
    b.w.localStorage.setItem(WAL_KEY, JSON.stringify({
      ['post_' + oldRow.id]: { method: 'POST', projectId: JOB.id, row: oldRow, rowId: oldRow.id, _ts: now },
      ['post_' + newRow.id]: { method: 'POST', projectId: JOB.id, row: newRow, rowId: newRow.id, qtyOnce: true, _ts: now },
    }));
    const n0 = b.posts().length;
    await b.w.eval('_walReplay()');
    const sent = b.posts().slice(n0).map(c => c.body);
    assert('the write-ahead log: a row the form kept is resent with qtyOnce, one an older build kept without it',
      sent.length === 2 && J(sent.map(x => [x.row.id, x.qtyOnce === true, 'rows' in x])) === J([[oldRow.id, false, false], [newRow.id, true, false]]), sent);
    const n1 = b.posts().length;
    await b.w.eval(`drPostBulk('${JOB.id}', [defaultDailyRow(), defaultDailyRow()])`);
    const other = b.posts().slice(n1).map(c => c.body);
    assert('any other bulk save (a mass add) says nothing new', other.length === 1 && !('qtyOnce' in other[0]) && J(Object.keys(other[0])) === J(['projectId', 'rows']), other);
    // The form saved while offline keeps the marker with each row.
    b.w.eval('_walClear()');
    const realFetch = b.w.fetch;
    b.w.fetch = (url, init) => (/daily-rows/.test(String(url)) && init && init.method === 'POST' ? Promise.reject(new TypeError('Failed to fetch')) : realFetch(url, init));
    b.w.eval('_fetchRetry = (u, i) => fetch(u, i)');
    fill(b, { crew: [FOREMAN, TWO], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 30 }] });
    b.doc.querySelector('.mob-submit-btn').click();
    await settle(300);
    const kept = Object.values(JSON.parse(b.w.localStorage.getItem(WAL_KEY) || '{}'));
    assert('a save that did not land is kept with qtyOnce on each row, the quantity once', kept.length === 2 && kept.every(e => e.qtyOnce === true)
      && J(kept.map(e => e.row.quantity)) === J([30, 0]), kept);
    assert('  the message says the rows are kept on this phone, not added',
      banner(b) && /^✓ 2 rows kept on this phone, not sent yet \(they send on their own\) — 2 emp · Site 8h · 30 SY on Test Foreman One's row$/.test(banner(b).textContent),
      banner(b) && banner(b).textContent);
    b.w.fetch = realFetch;
    if (page.file === 'tracker.html') {
      // In real time: an entry with no quantity (4 s), then 2 s later one
      // that names its row (10 s). The first's timer leaves the second's
      // message alone; the second's goes after 10 s.
      fill(b, { crew: [FOREMAN], blocks: [{ cc: 'Site', sc: 'Seed', hours: 1, qty: '' }] });
      await submit(b);
      await settle(2000);
      fill(b, { crew: [FOREMAN, TWO], blocks: [{ cc: 'Site', sc: 'Grade', hours: 1, qty: 7 }] });
      await submit(b);
      const second = banner(b);
      await settle(3000);
      assert('real time: an earlier message\'s timer leaves the next message alone', second && second.isConnected && second.style.opacity !== '0', second && second.style.opacity);
      await settle(2500);
      assert('  the message that names its row is still up after 5.5 s', second && second.isConnected && /7 SY on Test Foreman One's row$/.test(second.textContent));
      await settle(5500);
      assert('  and gone after 11 s', !second.isConnected && !banner(b));
    }
    assert('no page error', b.errors.length === 0, b.errors.slice(0, 3));
    b.w.close();

    console.log(`\n[${page.file}: level 2, the cost-free form]`);
    const c = boot(page, 'level2');
    await settle(1500);
    fill(c, { crew: [FOREMAN, TWO, THREE], blocks: [{ cc: 'Site', sc: 'Grade', hours: 8, qty: 100 }], equip: [{ name: 'Sample Loader 1', hours: 8, operator: THREE }] });
    s = await submit(c);
    assert('the quantity once, on Test Foreman One\'s row', J(q(s.body)) === J([[FOREMAN, 100], [THREE, 0], [TWO, 0]]), q(s.body));
    assert('  no money on any row, each saying costFree; the save says qtyOnce',
      s.body && s.body.qtyOnce === true && s.body.rows.every(r => r.costFree === true && !('rate' in r) && !('equip_unit_cost' in r) && !('unit_cost' in r) && !('material_cost' in r)), s.body && s.body.rows[0]);
    assert('  the message names the row', /100 SY on Test Foreman One's row$/.test(banner(c).textContent), banner(c).textContent);
    assert('no page error', c.errors.length === 0, c.errors.slice(0, 3));
    c.w.close();

    console.log(`\n[${page.file}: level 1]`);
    const l1 = boot(page, 'level1');
    await settle(1500);
    l1.w.eval('renderMobileEntryForm()');
    assert('the form has no Submit', !l1.doc.querySelector('.mob-submit-btn') && !!l1.doc.querySelector('.mob-qty-inp'));
    l1.w.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
