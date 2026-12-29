#!/usr/bin/env node
'use strict';
/**
 * The phone days review list on every job page (tracker.html, paving.html,
 * kiewit-pinetree.html, kiewit-mansio.html), booted whole in a real DOM
 * against a scripted server.
 *
 * Days stored before the phone Daily Entry fix hold a code block's quantity
 * on every crew member's row. For level 3 and admin of the division:
 *   - a slim notice on Daily Tracking and on Cost Tracking, "N phone days
 *     may be counted more than once — Review", read when either is opened
 *     (once a minute at most), not before;
 *   - Review lists the days by job, the open Daily Tracking job first, each
 *     row by name, hours and quantity, with "Fix this day";
 *   - Fix this day shows a confirm card saying exactly what will change;
 *     nothing is sent until Confirm;
 *   - after Confirm the day's rows the server answered are merged at once:
 *     Running Qty and the open views drawn again, the day gone from the list,
 *     the notice's count down, its Undo offered; Undo puts it back the same
 *     way;
 *   - refused (409): said in the card, nothing merged, the list read again
 *     on request; no answer: Try again sends the same request (its rid);
 *     a row with this tab's edit still saving: not sent, said so;
 *   - every name drawn as text.
 * And from the review of it:
 *   - Cost Tracking drawn again at once on every page (Kiewit's too), the
 *     sub code opened to its jobs still open; a feed read that changes rows
 *     draws it again too, in any window (FEED FIGURES);
 *   - a list read more than 5 seconds before: the day read again before
 *     Confirm is offered, the card saying it as it is now;
 *   - a day the feed shows no longer copied leaves the list and the count;
 *   - Undo asks first, with its own confirm card;
 *   - the buttons are the app's green on every page; days read "Nov 20,
 *     2026"; the job line as typed (not in capitals);
 *   - the merge made at once with the tab hidden; a fix answered without
 *     its rows reads the feed; a level 3 of the division whose Turf role is
 *     level 2 is asked, the reverse is not; an auto report asks nothing.
 * Level 1, level 2 and sales: nothing asked for, nothing drawn.
 * The code is one block, identical on the four pages, outside the protected
 * blocks, and openDailyView (identical on the four) asks it once.
 *
 * Run: node scripts/test-qty-review-page.js   (invented names only;
 *      QTY_PAGES=turf,kiewit runs the per-page checks on some pages)
 */

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = (...p) => path.resolve(__dirname, '..', ...p);
let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else      { failed++; console.error(`  ✗ ${label}${detail !== undefined ? '\n      ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); }
}
const settle = (ms = 300) => new Promise(res => setTimeout(res, ms));
const clone = v => JSON.parse(JSON.stringify(v));
const J = v => JSON.stringify(v);
const md5 = s => crypto.createHash('md5').update(s).digest('hex').slice(0, 8);

const PAGES = [
  { file: 'tracker.html',         division: 'turf',   pre: 'fct_' },
  { file: 'paving.html',          division: 'paving', pre: 'fct_paving_' },
  { file: 'kiewit-pinetree.html', division: 'kiewit', pre: 'fct_kiewit_' },
  { file: 'kiewit-mansio.html',   division: 'mansio', pre: 'fct_mansio_' },
];
const WANT = (process.env.QTY_PAGES || '').split(',').map(s => s.trim()).filter(Boolean);
const RUN = WANT.length ? PAGES.filter(p => WANT.includes(p.division)) : PAGES;
const ONE = 'Test Foreman One', TWO = 'Test Laborer Two', THREE = 'Test Laborer Three', ODD = 'Test <i>Laborer</i> Four';
const LISTS = {
  employees: [ONE, TWO, THREE, ODD].map(name => ({ name, non_prevailing_rate: 30, prevailing_rate: 45, job_class: 'Laborer' })),
  equipment: [], suppliers: [], job_classes: ['Laborer'], field_types: [],
  cost_codes: [{ value: 'Site' }], sub_codes: [{ cost_code: 'Site', value: 'Grade' }],
};
const BID = [{ id: 'b1', cost_code: 'Site', sub_code: 'Grade', unit: 'SY', quantity: '1000', unit_cost: '5' }];
const JOBS = [
  { id: 'qrja', 'project-name': 'Sample Field Job A', 'job-number': 'QR-A', status: 'In Progress', bidItems: clone(BID) },
  { id: 'qrjb', 'project-name': 'Sample Field Job B', 'job-number': 'QR-B', status: 'In Progress', bidItems: clone(BID) },
];
const V0 = '2026-11-20T15:00:00.000001Z', V1 = '2026-12-28T15:00:00.000002Z';
const row = (id, pid, employee, qty, hours, version) => ({ id, _projectId: pid, timesheet_entry_id: null, date: '2026-11-20', field_type: '',
  employee, cost_code: 'Site', sub_code: 'Grade', job_class: 'Laborer', rate: '30', labor_hours: String(hours), equipment: '', equip_unit_cost: '0',
  equip_hours: '0', material: '', supplier: '', po_num: '', units_purchased: '0', unit_cost: '0', material_cost: '0', quantity: String(qty),
  equip_total_override: null, total_cost_override: null, num_laborers: null, is_haul: false, version: version || V0 });
const A_IDS = ['mw2loo00r2bq0z', 'mw2loo01r2cq0z', 'mw2loo02r2dq0z'], B_IDS = ['mw3abc00r3aq0z', 'mw3abc01r3bq0z'];
function freshRows() {
  return [row(A_IDS[0], 'qrja', ONE, 100, 8), row(A_IDS[1], 'qrja', TWO, 100, 8), row(A_IDS[2], 'qrja', THREE, 100, 7.5),
          row(B_IDS[0], 'qrjb', ONE, 40, 8), row(B_IDS[1], 'qrjb', ODD, 40, 8)];
}
function groupOf(rows, pid, stored) {
  const g = rows.filter(r => r._projectId === pid);
  const qty = Number(g[0].quantity);
  const job = JOBS.find(j => j.id === pid);
  return { key: g[0].id, projectId: pid, job: { name: job['project-name'], number: job['job-number'] }, date: '2026-11-20', costCode: 'Site', subCode: 'Grade',
    unit: 'SY', quantity: qty, keep: g[0].id, rows: g.map(r => ({ id: r.id, version: r.version, employee: r.employee, hours: Number(r.labor_hours), quantity: Number(r.quantity) })),
    runningQty: { stored, afterThis: stored - (g.length - 1) * qty, once: stored - (g.length - 1) * qty } };
}

function boot(page, level, opts) {
  opts = opts || {};
  const roles = { [page.division]: level };
  // role: the Turf role (the account's own), which on another division's page
  // is not the level there.
  const user = { userId: 9, username: 'qa_qrev', name: 'qa_qrev', companyCode: 'QAQREV', role: opts.role || level, isPlatformAdmin: false, divisionRoles: roles, allowedDivisions: [page.division] };
  const store = { [page.pre + 'projects_index']: { ids: JOBS.map(j => j.id), _ts: 1000 }, [page.pre + 'lists']: clone(LISTS) };
  JOBS.forEach(j => { store[page.pre + 'project_' + j.id] = clone(j); });
  const S = { rows: freshRows(), fixed: null, fixAnswer: null, undoAnswer: null, offline: false, holdFix: null, listFn: null, feedRows: null };
  const listAnswer = () => {
    if (S.listFn) return S.listFn();
    if (S.fixed) {
      return { total: 1, groups: [groupOf(S.rows, 'qrjb', 80)], more: 0,
        undo: [{ rid: S.fixed, until: '2026-12-29T15:00:00.000000Z', projectId: 'qrja', job: { name: 'Sample Field Job A', number: 'QR-A' }, date: '2026-11-20',
          costCode: 'Site', subCode: 'Grade', unit: 'SY', quantity: 100, keptOn: ONE, zeroed: [TWO, THREE] }] };
    }
    return { total: 2, groups: [groupOf(S.rows, 'qrja', 300), groupOf(S.rows, 'qrjb', 80)], more: 0, undo: [] };
  };
  const calls = [], errors = [];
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
    if (p === '/api/daily-rows') {
      const a = u.searchParams.get('action');
      if (m === 'GET' && u.searchParams.has('qtyReview')) return { status: 200, body: listAnswer() };
      if (m === 'GET' && u.searchParams.has('changedSince')) {
        const feed = S.feedRows || [];
        S.feedRows = null;
        return { status: 200, body: { rows: clone(feed), gone: [], asOf: new Date().toISOString() } };
      }
      if (m === 'GET') {
        const pid = u.searchParams.get('projectId');
        return { status: 200, body: { rows: clone(S.rows.filter(r => !pid || r._projectId === pid)), hasMore: false, asOf: new Date().toISOString() } };
      }
      if (m === 'POST' && a === 'qty-fix') {
        if (S.offline) return 'offline';
        if (S.fixAnswer) return S.fixAnswer;
        S.rows = S.rows.map(r => (A_IDS.slice(1).includes(r.id) ? Object.assign({}, r, { quantity: '0.0000', version: V1 }) : r));
        S.fixed = call.body.rid;
        return { status: 200, body: { ok: true, status: 'ok', ids: A_IDS, keptOn: A_IDS[0], zeroed: A_IDS.slice(1), runningQty: { before: 300, after: 100 },
          rows: clone(S.rows.filter(r => A_IDS.includes(r.id))) } };
      }
      if (m === 'POST' && a === 'qty-undo') {
        if (S.undoAnswer) return S.undoAnswer;
        S.rows = S.rows.map(r => (A_IDS.slice(1).includes(r.id) ? Object.assign({}, r, { quantity: '100.0000', version: '2026-12-28T15:00:01.000003Z' }) : r));
        S.fixed = null;
        return { status: 200, body: { ok: true, status: 'ok', of: call.body.of, ids: A_IDS, restored: A_IDS.slice(1), runningQty: { before: 100, after: 300 },
          rows: clone(S.rows.filter(r => A_IDS.includes(r.id))) } };
      }
      return { status: 200, body: { ok: true } };
    }
    if (p === '/api/purchase-orders' && m === 'GET') return { status: 200, body: { purchaseOrders: [], updatedAt: null } };
    return null;
  };
  const EMPTY = { ok: true, value: null, rows: [], entries: [], jobs: [], employees: [] };
  const dom = new JSDOM(fs.readFileSync(root(page.file), 'utf8'), {
    runScripts: 'dangerously', url: 'https://datawatch.app/' + page.file + (opts.query || ''), virtualConsole: vc, pretendToBeVisual: true,
    beforeParse(w) {
      w.localStorage.setItem('fct_token', 'tok');
      w.localStorage.setItem('fct_user', JSON.stringify(user));
      w.localStorage.setItem('fct_division', page.division);
      w.fetch = async (url, init) => {
        const call = { url: String(url), method: (init && init.method) || 'GET', body: null };
        try { call.body = init && init.body ? JSON.parse(init.body) : null; } catch { call.body = init.body; }
        calls.push(call);
        const res = route(call, new URL(call.url, 'https://datawatch.app')) || { status: 200, body: EMPTY };
        if (res === 'offline') throw new TypeError('Failed to fetch');
        const out = { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => clone(res.body), text: async () => JSON.stringify(res.body) };
        out.clone = () => out;
        return out;
      };
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
      w.scrollTo = () => {};
      w.alert = () => {}; w.confirm = () => true; w.prompt = () => null;
      w.HTMLCanvasElement.prototype.getContext = () => null;
    },
  });
  const w = dom.window;
  const reviews = () => calls.filter(c => /qtyReview=1/.test(c.url));
  const fixes = () => calls.filter(c => c.method === 'POST' && /action=qty-fix/.test(c.url));
  const undos = () => calls.filter(c => c.method === 'POST' && /action=qty-undo/.test(c.url));
  const feeds = () => calls.filter(c => /changedSince=/.test(c.url));
  return { w, doc: w.document, calls, errors, S, reviews, fixes, undos, feeds, close: () => w.close() };
}

const text = el => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
/** A notice as read: its words, then its button. */
const said = el => (el ? `${text(el.querySelector('span'))} ${text(el.querySelector('button'))}` : '');
const shown = el => Boolean(el) && el.style.display !== 'none';
const running = (b, pid) => b.w.eval(`runningQtyForBidItem(getProj('${pid}').bidItems[0], '${pid}')`);
const button = (root, label) => [...root.querySelectorAll('button')].find(x => text(x) === label) || null;
/** The app's green (#16a34a, white letters), not the page's own btn-green. */
const green = el => Boolean(el) && el.style.backgroundColor === 'rgb(22, 163, 74)' && el.style.color === 'rgb(255, 255, 255)' && !/btn-green/.test(el.className);
/** Cost Tracking's Grade sub code row, and its Avg Qty. */
const gradeHdr = b => [...b.doc.querySelectorAll('#cost-tbody tr.cost-group-hdr')].find(tr => tr.cells[0] && /\bGrade\b/.test(tr.cells[0].textContent)) || null;
const avgQty = b => { const tr = gradeHdr(b); return tr && tr.cells[4] ? text(tr.cells[4]) : null; };
const hide = (b, on) => {
  if (on) Object.defineProperty(b.doc, 'visibilityState', { value: 'hidden', configurable: true });
  else { delete b.doc.visibilityState; b.doc.dispatchEvent(new b.w.Event('visibilitychange')); }
};
const WORDS_A = `Keep 100 SY on ${ONE}'s row and set ${TWO}'s and ${THREE}'s rows to 0. Running Qty for Site / Grade on Sample Field Job A goes from 300 to 100.`;
const WORDS_B = `Keep 40 SY on ${ONE}'s row and set ${ODD}'s row to 0. Running Qty for Site / Grade on Sample Field Job B goes from 80 to 40.`;

/** Booted: the jobs read, and their rows' whole history in hand (until then
 *  a merge of the feed's, and so of a fix's answer, waits for it, as the
 *  feed's own do). */
async function loaded(b) {
  const ready = () => b.w.eval('typeof _projectsLoaded !== "undefined" && _projectsLoaded === true')
    && b.w.eval(`!!getProj('qrja') && (getProj('qrja').dailyRows || []).length === 3 && _drHistoryIn(getProj('qrja')) && _drHistoryIn(getProj('qrjb'))`);
  for (let i = 0; i < 80 && !ready(); i++) await settle(150);
}

(async () => {
  console.log('The phone days review list on the job pages.');

  console.log('\n[one block, the same on every page]');
  const blocks = PAGES.map(p => {
    const src = fs.readFileSync(root(p.file), 'utf8');
    const a = src.indexOf('/* ══ QTY REVIEW: begin'), e = src.indexOf('/* ══ QTY REVIEW: end');
    return { src, block: a >= 0 && e > a ? src.slice(a, src.indexOf('\n', e)) : '', a, e };
  });
  assert('the QTY REVIEW block is on all four pages, identical', blocks.every(x => x.block) && new Set(blocks.map(x => md5(x.block))).size === 1, blocks.map(x => md5(x.block)));
  assert('  right after the DAILY ROWS FEED block, outside every protected block', blocks.every(x => {
    const feedEnd = x.src.indexOf('DAILY ROWS FEED: end');
    const between = x.src.slice(x.src.indexOf('\n', feedEnd) + 1, x.a);
    const inside = ['TICKET OPS', 'INVENTORY OPS', 'DAILY ROWS FEED'].some(n => {
      const s = x.src.indexOf(n + ': begin'), t = x.src.indexOf(n + ': end');
      return s >= 0 && x.a > s && x.a < t;
    });
    return between === '' && !inside;
  }));
  const odv = blocks.map(x => { const s = x.src.indexOf('function openDailyView('); return x.src.slice(s, x.src.indexOf('\n}\n', s)); });
  assert('  openDailyView, identical on the four pages, asks it once', new Set(odv.map(md5)).size === 1 && odv.every(f => (f.match(/_qrSeen\(\)/g) || []).length === 1), odv.map(md5));
  assert('  names drawn as text: no innerHTML in the block', blocks.every(x => !/innerHTML|insertAdjacentHTML|outerHTML/.test(x.block)));
  assert('  no purple anywhere in it', blocks.every(x => !/purple|#7c3aed|#8b5cf6|#a855f7|#9333ea|violet/i.test(x.block)));
  const ff = blocks.map(x => {
    const a = x.src.indexOf('/* ══ FEED FIGURES: begin'), e = x.src.indexOf('/* ══ FEED FIGURES: end');
    return { block: a >= 0 && e > a ? x.src.slice(a, x.src.indexOf('\n', e)) : '', a, qrEnd: x.src.indexOf('\n', x.e) + 1 };
  });
  assert('the FEED FIGURES block on all four pages, identical, right after QTY REVIEW', ff.every(x => x.block && x.a === x.qrEnd) && new Set(ff.map(x => md5(x.block))).size === 1, ff.map(x => md5(x.block)));
  assert('  its own: no innerHTML, no purple', ff.every(x => !/innerHTML|purple|violet/i.test(x.block)));

  for (const page of RUN) {
    for (const level of ['level3', 'admin']) {
      console.log(`\n[${page.file}: ${level}]`);
      const b = boot(page, level);
      await loaded(b);
      assert('the page booted with the jobs\' rows', (b.w.eval("getProj('qrja').dailyRows.length")) === 3 && b.errors.length === 0, b.errors.slice(0, 3));
      assert('nothing asked for at load (only when Daily or Cost Tracking opens)', b.reviews().length === 0, b.reviews().map(c => c.url));
      assert('Running Qty for Site / Grade on job A: 300 as stored', running(b, 'qrja') === 300, running(b, 'qrja'));

      // Cost Tracking.
      b.doc.querySelector('.tab-btn[data-tab="cost"]').click();
      await settle(250);
      const costN = b.doc.getElementById('qr-notice-cost');
      assert('Cost Tracking opened: the list read once; the notice at its top', b.reviews().length === 1 && shown(costN)
        && costN.previousElementSibling && costN.previousElementSibling.id === 'pv-cost-banner', [b.reviews().length, costN && costN.outerHTML]);
      assert('  "2 phone days may be counted more than once — Review"', said(costN) === '2 phone days may be counted more than once — Review', said(costN));
      assert('  slate, in the page\'s notice style', costN && /rgb\(51, 65, 85\)|#334155/.test(costN.style.background) && costN.style.fontSize === '0.78rem', costN && costN.style.cssText);
      b.doc.querySelector('.tab-btn[data-tab="cost"]').click();
      await settle(100);
      assert('  opened again within the minute: not read again', b.reviews().length === 1);
      assert('  Review in the app\'s green (#16a34a, white letters), not the page\'s btn-green', green(button(costN, 'Review')), button(costN, 'Review') && button(costN, 'Review').style.cssText);
      if (gradeHdr(b) && gradeHdr(b).dataset.collapsed === '1') gradeHdr(b).click();
      assert('Cost Tracking: the Grade sub code\'s Avg Qty 190.00 (300 on job A, 80 on job B), opened to its jobs', avgQty(b) === '190.00' && gradeHdr(b).dataset.collapsed === '0',
        [avgQty(b), gradeHdr(b) && gradeHdr(b).dataset.collapsed]);

      // Daily Tracking of job B: its notice, and job B first in the list.
      b.w.eval("openDailyView('qrjb')");
      await settle(150);
      const dayN = b.doc.getElementById('qr-notice-daily');
      assert('Daily Tracking opened: the notice under its header (the list as read)', shown(dayN) && dayN.previousElementSibling.id === 'pv-banner'
        && said(dayN) === '2 phone days may be counted more than once — Review' && b.reviews().length === 1, [said(dayN), b.reviews().length]);
      button(dayN, 'Review').click();
      await settle(250);
      const list = b.doc.getElementById('qr-list');
      const heads = list ? [...list.querySelectorAll('[data-qr-key]')].map(x => x.dataset.qrKey) : [];
      assert('Review: the list, by job, the open job (B) first', list && J(heads) === J([B_IDS[0], A_IDS[0]]), heads);
      const boxA = list.querySelector(`[data-qr-key="${A_IDS[0]}"]`);
      assert('  each row by name, hours and quantity; the kept row marked', text(boxA).includes(`${ONE} — 8 h — 100 SY (kept)`) && text(boxA).includes(`${THREE} — 7.5 h — 100 SY`)
        && text(boxA).includes('Running Qty for Site / Grade: 300 now, 100 after this day'), text(boxA));
      assert('  the list says a page left open elsewhere can put a fixed quantity back', text(list).includes('If a page left open elsewhere edits one of those rows before it updates, the quantity can come back and the day is listed again.'), text(list).slice(0, 400));
      const jobLine = [...list.querySelectorAll('div')].find(d => text(d) === 'Sample Field Job A · QR-A');
      assert('  the day as the pages write one ("Nov 20, 2026"); the job line as typed, not in capitals', text(boxA).startsWith('Nov 20, 2026 · Site / Grade · 100 SY on 3 rows')
        && jobLine && !/uppercase/.test(jobLine.style.cssText), [text(boxA).slice(0, 60), jobLine && jobLine.style.cssText]);
      const boxB = list.querySelector(`[data-qr-key="${B_IDS[0]}"]`);
      assert('  a name with markup in it drawn as text', text(boxB).includes(ODD) && !boxB.querySelector('i'), boxB.innerHTML.slice(0, 300));
      assert('  "Fix this day" on each day, in the app\'s green', button(boxA, 'Fix this day') && button(boxB, 'Fix this day') && green(button(boxA, 'Fix this day')));

      // The confirm card.
      button(boxB, 'Fix this day').click();
      await settle(50);
      let card = b.doc.getElementById('qr-confirm');
      assert('Fix this day: the confirm card says what will change (one other row: "X\'s row")', card && text(b.doc.getElementById('qr-confirm-words')) === WORDS_B && !card.querySelector('i'), text(card));
      button(card, 'Cancel').click();
      await settle(50);
      assert('  Cancel: gone, nothing sent', !b.doc.getElementById('qr-confirm') && b.fixes().length === 0);
      button(boxA, 'Fix this day').click();
      await settle(50);
      card = b.doc.getElementById('qr-confirm');
      assert('  job A\'s day: the words exactly', text(b.doc.getElementById('qr-confirm-words')) === WORDS_A, text(b.doc.getElementById('qr-confirm-words')));
      assert('  in the page\'s confirm style: Cancel, and Confirm in the app\'s green', card && button(card, 'Cancel') && green(button(card, 'Confirm'))
        && /rgba\(0, 0, 0, 0.55\)/.test(card.style.background), card && card.style.cssText);
      assert('  the job and the day over the words: "Sample Field Job A · Nov 20, 2026"', text(card).includes('Sample Field Job A · Nov 20, 2026'), text(card));
      assert('  nothing sent before Confirm', b.fixes().length === 0);

      // A row of the day with this tab's edit still saving: not sent.
      b.w.eval(`_drSavePending[${J(A_IDS[1])}] = 1`);
      button(card, 'Confirm').click();
      await settle(100);
      assert('a row with this tab\'s edit still saving: not sent, said so', b.fixes().length === 0 && text(b.doc.getElementById('qr-confirm-said')) === 'Wait for your changes to save, then try again.');
      b.w.eval(`delete _drSavePending[${J(A_IDS[1])}]`);

      // No answer: Try again, the same rid.
      b.S.offline = true;
      button(card, 'Confirm').click();
      await settle(200);
      assert('no answer: said, Try again offered, nothing merged', b.fixes().length === 1 && button(card, 'Try again') && /Not sent/.test(text(b.doc.getElementById('qr-confirm-said'))) && running(b, 'qrja') === 300);
      b.S.offline = false;
      const readsBefore = b.reviews().length;
      // The tab hidden as it is answered: merged at once all the same.
      hide(b, true);
      button(card, 'Try again').click();
      await settle(400);
      assert('  answered with the tab hidden: merged at once (Running Qty 100)', running(b, 'qrja') === 100, running(b, 'qrja'));
      hide(b, false);
      await settle(100);
      const sent = b.fixes().map(c => c.body);
      assert('  Try again: the same request (its rid), the rows and versions the list showed, kept on the list\'s row',
        sent.length === 2 && sent[0].rid === sent[1].rid && J(sent[1].rows) === J(A_IDS.map(id => ({ id, version: V0 }))) && sent[1].keep === A_IDS[0], sent);
      assert('Confirmed: the card gone; Running Qty 100 at once (no reload)', !b.doc.getElementById('qr-confirm') && running(b, 'qrja') === 100, running(b, 'qrja'));
      assert('  the page\'s rows 100 / 0 / 0, no version kept on them', J(b.w.eval(`getProj('qrja').dailyRows.map(r => [r.id, Number(r.quantity), 'version' in r])`)) === J([[A_IDS[0], 100, false], [A_IDS[1], 0, false], [A_IDS[2], 0, false]]));
      assert('  Cost Tracking drawn again at once (Avg Qty 90.00), the Grade sub code still open to its jobs', avgQty(b) === '90.00' && gradeHdr(b).dataset.collapsed === '0',
        [avgQty(b), gradeHdr(b) && gradeHdr(b).dataset.collapsed]);
      const list2 = b.doc.getElementById('qr-list');
      assert('  the list: the day gone, "Fixed" said, its Undo offered', list2 && !list2.querySelector(`[data-qr-key="${A_IDS[0]}"]`) && /Fixed: Sample Field Job A · Nov 20, 2026\. Running Qty for Site \/ Grade is now 100\./.test(text(list2))
        && button(list2, 'Undo') && text(list2).includes(`kept on ${ONE}'s row, ${TWO}'s and ${THREE}'s rows set to 0`), text(list2));
      assert('  the notices: "1 phone day may be counted more than once"', said(b.doc.getElementById('qr-notice-daily')) === '1 phone day may be counted more than once — Review'
        && said(b.doc.getElementById('qr-notice-cost')) === '1 phone day may be counted more than once — Review', said(b.doc.getElementById('qr-notice-daily')));
      assert('  the list read again after, once (the other days\' Running Qty)', b.reviews().length === readsBefore + 1, [readsBefore, b.reviews().length]);

      // Undo: asked first.
      button(b.doc.getElementById('qr-list'), 'Undo').click();
      await settle(50);
      const ucard = b.doc.getElementById('qr-confirm');
      assert('Undo: a confirm card first, saying what goes back; nothing sent yet', ucard && text(b.doc.getElementById('qr-confirm-words'))
        === `Put 100 SY back on ${TWO}'s and ${THREE}'s rows. Running Qty for Site / Grade on Sample Field Job A goes up by 200.`
        && /Undo this fix\?/.test(text(ucard)) && b.undos().length === 0 && green(button(ucard, 'Confirm')), text(ucard));
      button(ucard, 'Cancel').click();
      await settle(50);
      assert('  Cancel: gone, nothing sent, nothing changed', !b.doc.getElementById('qr-confirm') && b.undos().length === 0 && running(b, 'qrja') === 100);
      button(b.doc.getElementById('qr-list'), 'Undo').click();
      await settle(50);
      button(b.doc.getElementById('qr-confirm'), 'Confirm').click();
      await settle(400);
      const un = b.undos().map(c => c.body);
      assert('Undo: sent naming the fix', un.length === 1 && un[0].of === sent[1].rid && typeof un[0].rid === 'string' && un[0].rid !== un[0].of, un);
      assert('  Running Qty 300 again at once; the day listed again', running(b, 'qrja') === 300 && b.doc.getElementById('qr-list').querySelector(`[data-qr-key="${A_IDS[0]}"]`)
        && /Undone: Sample Field Job A · Nov 20, 2026/.test(text(b.doc.getElementById('qr-list'))) && !b.doc.getElementById('qr-confirm'), running(b, 'qrja'));

      // Refused.
      b.S.fixAnswer = { status: 409, body: { error: 'Conflict', status: 'stale', detail: 'This day changed since the list was drawn, so nothing was changed. Open the list again to see it as it is now.' } };
      button(b.doc.getElementById('qr-list').querySelector(`[data-qr-key="${A_IDS[0]}"]`), 'Fix this day').click();
      await settle(50);
      button(b.doc.getElementById('qr-confirm'), 'Confirm').click();
      await settle(200);
      card = b.doc.getElementById('qr-confirm');
      assert('refused (409): the server\'s words in the card, nothing merged', card && /changed since the list was drawn/.test(text(b.doc.getElementById('qr-confirm-said'))) && running(b, 'qrja') === 300, text(card));
      const before = b.reviews().length;
      button(card, 'Open the list again').click();
      await settle(250);
      assert('  "Open the list again": the card gone, the list read again', !b.doc.getElementById('qr-confirm') && b.reviews().length === before + 1 && b.doc.getElementById('qr-list'));
      b.S.fixAnswer = null;

      // A list read more than 5 seconds before: the day read again first.
      const boxNow = () => b.doc.getElementById('qr-list').querySelector(`[data-qr-key="${A_IDS[0]}"]`);
      b.S.listFn = () => ({ total: 2, groups: [groupOf(b.S.rows, 'qrja', 250), groupOf(b.S.rows, 'qrjb', 80)], more: 0, undo: [] });
      b.w.eval('_qrReadAt = Date.now() - 6000');
      const reads = b.reviews().length, fixesSent = b.fixes().length;
      button(boxNow(), 'Fix this day').click();
      const early = { words: text(b.doc.getElementById('qr-confirm-words')), off: b.doc.getElementById('qr-confirm-ok').disabled };
      await settle(250);
      assert('a list read 6 seconds before: the card reads the day again first ("Reading the day as it is now…", Confirm not offered yet)',
        early.words === 'Reading the day as it is now…' && early.off === true && b.reviews().length === reads + 1, [early, b.reviews().length - reads]);
      assert('  then says it as it is now (another day of the code fixed since: 250 to 50), Confirm offered',
        text(b.doc.getElementById('qr-confirm-words')) === WORDS_A.replace('from 300 to 100', 'from 250 to 50') && b.doc.getElementById('qr-confirm-ok').disabled === false,
        text(b.doc.getElementById('qr-confirm-words')));
      button(b.doc.getElementById('qr-confirm'), 'Cancel').click();
      await settle(50);
      b.S.listFn = () => ({ total: 1, groups: [groupOf(b.S.rows, 'qrjb', 80)], more: 0, undo: [] });
      b.w.eval('_qrReadAt = Date.now() - 6000');
      button(boxNow(), 'Fix this day').click();
      await settle(250);
      card = b.doc.getElementById('qr-confirm');
      assert('  the day gone from the list as read again: said, nothing sent, "Open the list again" offered', card && text(b.doc.getElementById('qr-confirm-said')) === 'This day is no longer on the list, so nothing was changed.'
        && button(card, 'Open the list again') && !button(card, 'Confirm') && b.fixes().length === fixesSent, text(card));
      button(card, 'Cancel').click();
      b.S.listFn = null;
      b.w.eval('_qrReadAt = 0'); b.w.eval('_qrRead()');
      await settle(250);

      // Another window fixes job B's day (or a hand edit sets its second row
      // to 0): this page's feed read brings it. Cost Tracking drawn again; the
      // day leaves the list and the count.
      assert('another window\'s change, before this page\'s feed read: 2 days listed, Avg Qty 190.00', said(b.doc.getElementById('qr-notice-cost')) === '2 phone days may be counted more than once — Review'
        && avgQty(b) === '190.00', [said(b.doc.getElementById('qr-notice-cost')), avgQty(b)]);
      b.S.rows = b.S.rows.map(r => (r.id === B_IDS[1] ? Object.assign({}, r, { quantity: '0.0000', version: V1 }) : r));
      b.S.feedRows = b.S.rows.filter(r => r.id === B_IDS[1]);
      b.w.eval('_pollDailyRows()');
      await settle(300);
      assert('  the feed read: Cost Tracking drawn again (Avg Qty 170.00: job B now 40), the sub code still open', avgQty(b) === '170.00' && gradeHdr(b).dataset.collapsed === '0',
        [avgQty(b), gradeHdr(b) && gradeHdr(b).dataset.collapsed]);
      assert('  job B\'s day off the list and the notices: "1 phone day…"', said(b.doc.getElementById('qr-notice-cost')) === '1 phone day may be counted more than once — Review'
        && said(b.doc.getElementById('qr-notice-daily')) === '1 phone day may be counted more than once — Review'
        && !b.doc.getElementById('qr-list').querySelector(`[data-qr-key="${B_IDS[0]}"]`) && b.doc.getElementById('qr-list').querySelector(`[data-qr-key="${A_IDS[0]}"]`),
        said(b.doc.getElementById('qr-notice-cost')));
      // Escape closes the list.
      b.doc.dispatchEvent(new b.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await settle(50);
      assert('Escape closes the list', !b.doc.getElementById('qr-list'));
      assert('no page errors', b.errors.length === 0, b.errors.slice(0, 3));
      b.close();
    }

    for (const level of ['level1', 'level2', 'sales']) {
      const b = boot(page, level);
      await loaded(b);
      const cost = b.doc.querySelector('.tab-btn[data-tab="cost"]');
      if (cost) cost.click();
      try { b.w.eval("openDailyView('qrja')"); } catch (_) { /* not offered */ }
      b.w.eval('_qrSeen(); _qrOpenList()');
      await settle(300);
      assert(`${page.file}: ${level}: nothing asked for, no notice, no list`, b.reviews().length === 0 && !b.doc.getElementById('qr-notice-cost')
        && !b.doc.getElementById('qr-notice-daily') && !b.doc.getElementById('qr-list'), [b.reviews().length]);
      b.close();
    }
  }

  // A server that refuses the login (its level changed since sign-in): not asked again.
  {
    const b = boot(PAGES[0], 'level3');
    await loaded(b);
    const real = b.w.fetch;
    b.w.fetch = async (url, init) => (/qtyReview=1/.test(String(url)) ? (b.calls.push({ url: String(url), method: 'GET' }),
      { ok: false, status: 403, json: async () => ({ error: 'The phone days list is for level 3 and admin in this division.' }), clone() { return this; } }) : real(url, init));
    b.doc.querySelector('.tab-btn[data-tab="cost"]').click();
    await settle(200);
    b.w.eval('_qrReadAt = 0; _qrSeen()');
    await settle(200);
    assert('the server answers 403 (the level changed since sign-in): no notice, not asked again', b.reviews().length === 1 && !shown(b.doc.getElementById('qr-notice-cost')), b.reviews().length);
    b.close();
  }

  // The level of the division, not the account's Turf role.
  console.log('\n[the division\'s level, not the Turf role]');
  for (const page of RUN.filter(p => p.division !== 'turf')) {
    for (const [level, role, asked] of [['level3', 'level2', true], ['level2', 'level3', false]]) {
      const b = boot(page, level, { role });
      await loaded(b);
      b.doc.querySelector('.tab-btn[data-tab="cost"]').click();
      await settle(250);
      if (!asked) { b.w.eval('_qrSeen(); _qrOpenList()'); await settle(200); }
      const n = b.doc.getElementById('qr-notice-cost');
      assert(`${page.file}: ${level} here, Turf role ${role}: ${asked ? 'the list read, the notice shown' : 'nothing asked for, nothing drawn'}`,
        asked ? (b.reviews().length === 1 && shown(n)) : (b.reviews().length === 0 && !n && !b.doc.getElementById('qr-list')), [b.reviews().length, Boolean(n)]);
      b.close();
    }
  }

  // An auto report: nothing asked for, nothing drawn.
  {
    const b = boot(PAGES[0], 'level3', { query: '?autoreport=1' });
    await settle(1500);
    const cost = b.doc.querySelector('.tab-btn[data-tab="cost"]');
    if (cost) cost.click();
    b.w.eval('_qrSeen(); _qrOpenList()');
    await settle(300);
    assert('an auto report (?autoreport=1): nothing asked for, no notice, no list', b.w.eval('_AUTO_REPORT') === true && b.reviews().length === 0
      && !b.doc.getElementById('qr-notice-cost') && !b.doc.getElementById('qr-list'), [b.w.eval('_AUTO_REPORT'), b.reviews().length]);
    b.close();
  }

  // Stored, but answered without the rows (the server's read after it failed):
  // the page reads the rows feed at once.
  {
    const b = boot(PAGES[0], 'level3');
    await loaded(b);
    b.doc.querySelector('.tab-btn[data-tab="cost"]').click();
    await settle(250);
    button(b.doc.getElementById('qr-notice-cost'), 'Review').click();
    await settle(250);
    b.S.fixAnswer = { status: 200, body: { ok: true, status: 'ok', ids: A_IDS, keptOn: A_IDS[0], zeroed: A_IDS.slice(1), rows: [], rowsUnread: true } };
    b.S.rows = b.S.rows.map(r => (A_IDS.slice(1).includes(r.id) ? Object.assign({}, r, { quantity: '0.0000', version: V1 }) : r));
    b.S.feedRows = b.S.rows.filter(r => A_IDS.includes(r.id));
    const feedsBefore = b.feeds().length;
    button(b.doc.getElementById('qr-list').querySelector(`[data-qr-key="${A_IDS[0]}"]`), 'Fix this day').click();
    await settle(50);
    button(b.doc.getElementById('qr-confirm'), 'Confirm').click();
    await settle(400);
    assert('a fix answered without its rows: the feed read at once, Running Qty 100, "Fixed" said', b.feeds().length > feedsBefore && running(b, 'qrja') === 100
      && /Fixed: Sample Field Job A · Nov 20, 2026/.test(text(b.doc.getElementById('qr-list'))), [b.feeds().length - feedsBefore, running(b, 'qrja')]);
    assert('  no page errors', b.errors.length === 0, b.errors.slice(0, 3));
    b.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
