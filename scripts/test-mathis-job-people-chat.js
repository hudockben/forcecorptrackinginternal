#!/usr/bin/env node
'use strict';
/**
 * "Who worked on <a job> last week, and how many hours?" and "Who is the
 * superintendent on <a job>?" — the whole Mathis conversation.
 *
 * Run: node scripts/test-mathis-job-people-chat.js
 *
 * The owner's answers of 2026-12-21: level 1 and 2 get who worked each daily
 * entry, as what and for how many hours — never a rate or labor dollars; a
 * job's people and terms and the crew assigned to it are level 1 up only,
 * and the sales level is told its level does not include them, never "none"
 * or "no crew". Held here, through the real endpoint with a scripted model:
 *
 *   1. A Turf level 1 login, then a Paving level 2 login, ask who worked on
 *      a job last week and how many hours: the model reads the daily entries
 *      grouped by person and job class and is handed names, job classes and
 *      hours — no rate, no cost and no dollar sign reaches the model or the
 *      browser.
 *   2. A Turf sales login asks for the job's superintendent: the read is
 *      refused as its level's, with the words to say so; the name never
 *      reaches the model or the browser.
 *   3. The same login asks who is on the job's crew: the figures come back
 *      without the crew by job, marked as its level's, never as none; no
 *      crew name reaches the model or the browser.
 *   4. The figures the endpoint sends the browser, drawn by the real widget
 *      (mathis.js): level 1's Employees note says pay rates and labor cost
 *      are not available and that who worked comes from the daily entries;
 *      the sales level's says who is assigned to each job is not available,
 *      and draws no crew by job.
 *
 * No database, no network, no model: the driver and the SDK are replaced in
 * the require cache. Every name and figure is invented.
 */

const path = require('path');
const root = p => path.resolve(__dirname, '..', p);

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-ant-test';
process.env.DATABASE_URL      = process.env.DATABASE_URL      || 'postgres://test/test';
process.env.JWT_SECRET        = process.env.JWT_SECRET        || 'test-secret-for-mathis-job-people';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = x => JSON.stringify(x);

const jwt = require('jsonwebtoken');
const COMPANY = 'FC';
const USER_ID = 7;

// ── Fixtures: invented jobs, people and figures ───────────────────────────
const SUPER = 'Blake Rivers';
const PM = 'Avery Stone';
const CREW = ['Dana Field', 'Eli Brook'];
const TURF = {
  t1: { id: 't1', 'project-name': 'Birch Park Courts', 'job-number': 'T-200', status: 'In Progress', client: 'Example County',
        'city-state': 'Springfield, ST', 'start-date': '2026-09-01', 'contract-value': '100000',
        gc: 'Northwind Builders', pm: PM, super: SUPER, estimator: 'Casey Lane', 'contract-type': 'Lump Sum', prevailing_wage: true,
        assigned_employees: CREW.slice(), assigned_equipment: [], bidItems: [] },
};
const PAVING = {
  p1: { id: 'p1', 'project-name': 'Elm Street Lot', 'job-number': 'P-200', status: 'In Progress', 'contract-value': '200000',
        pm: 'Drew Hollow', super: 'Emery Banks', assigned_employees: ['Mona Reed', 'Nico Dale'], assigned_equipment: [], bidItems: [] },
};
const BLOBS = {
  fct_projects_index: { ids: Object.keys(TURF) },
  fct_paving_projects_index: { ids: Object.keys(PAVING) },
  fct_lists: { employees: [{ name: 'Sage Turner', job_class: 'Operator', prevailing_rate: 61.75, non_prevailing_rate: 43.25 }] },
  fct_paving_lists: { employees: [{ name: 'Tate Young', job_class: 'Operator', prevailing_rate: 61.75, non_prevailing_rate: 43.25 }] },
};
// Odd rates, so a leak of a rate or a cost is plain.
const RATE = { Operator: 47.25, Laborer: 39.5 };
function entry(division, project_id, date, employee, jobClass, hours) {
  const rate = RATE[jobClass];
  return { date, division, project_id, cost_code: '100', sub_code: 'A', field_type: 'labor', quantity: 0, labor_hours: hours,
    crew_size: 0, equipment: null, equip_hours: 0, material: null, supplier: null, po_num: null, units_purchased: 0,
    employee, job_class: jobClass, rate, labor_cost: hours * rate, equip_cost: 0, material_cost: 0, total_cost: hours * rate };
}
// Last week is Monday 2026-12-14 to Sunday 2026-12-20.
const DAILY = [
  entry('turf', 't1', '2026-12-15', 'Dana Field', 'Operator', 8),
  entry('turf', 't1', '2026-12-16', 'Dana Field', 'Operator', 8),
  entry('turf', 't1', '2026-12-15', 'Eli Brook', 'Laborer', 10),
  entry('turf', 't1', '2026-12-07', 'Dana Field', 'Operator', 6),
  entry('paving', 'p1', '2026-12-17', 'Mona Reed', 'Operator', 9),
  entry('paving', 'p1', '2026-12-18', 'Nico Dale', 'Laborer', 7),
];
// Every rate and cost in the fixtures, as text: none may reach a level 1 or 2.
const MONEY_TEXT = ['47.25', '39.5', '378', '756', '395', '425.25', '276.5', '61.75', '43.25'];

// ── The stubbed database ──────────────────────────────────────────────────
let dbOpts = {};
function makeSql() {
  return (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    const o = dbOpts;
    if (/FROM users u JOIN companies c/.test(text)) {
      return Promise.resolve([{
        division_roles: o.divisionRoles, divisions: null, role: 'level1',
        is_platform_admin: false, company_code: COMPANY, allowed_divisions: null,
      }]);
    }
    if (/INSERT INTO mathis_usage/.test(text)) return Promise.resolve([{ turns: 1 }]);
    if (/INSERT INTO mathis_threads/.test(text)) return Promise.resolve([{ id: 501 }]);
    if (/SELECT id FROM mathis_threads/.test(text)) return Promise.resolve([]);
    if (/FROM mathis_messages/.test(text)) return Promise.resolve([]);
    if (/INSERT INTO mathis_messages|UPDATE mathis_threads|INSERT INTO mathis_gaps/.test(text)) return Promise.resolve([]);
    if (/FROM daily_tracking/.test(text) && /employee, job_class/.test(text)) {
      // values: company, divisions, ids, from, from, to, to, cap.
      const [co, divs, ids, from, , to] = values;
      return Promise.resolve(DAILY.filter(r => co === COMPANY && divs.includes(r.division)
        && ids.map(String).includes(String(r.project_id)) && (!from || r.date >= from) && (!to || r.date <= to)).map(r => ({ ...r })));
    }
    if (/SELECT value FROM app_data/.test(text)) {
      const key = String(values[0] || '');
      if (!key.startsWith(`${COMPANY}:`)) return Promise.resolve([]);
      const bare = key.slice(COMPANY.length + 1);
      return Promise.resolve(bare in BLOBS ? [{ value: BLOBS[bare] }] : []);
    }
    if (/SELECT key, value FROM app_data/.test(text)) {
      const keys = values[0] || [];
      return Promise.resolve(keys.map(k => {
        const s = String(k);
        const pv = s.split('fct_paving_project_')[1];
        if (pv !== undefined) return PAVING[pv] ? { key: k, value: JSON.parse(JSON.stringify(PAVING[pv])) } : null;
        const tf = s.split('fct_project_')[1];
        return TURF[tf] ? { key: k, value: JSON.parse(JSON.stringify(TURF[tf])) } : null;
      }).filter(Boolean));
    }
    return Promise.resolve([]);
  };
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = {
  id: neonPath, filename: neonPath, loaded: true,
  exports: { neon: () => (...args) => makeSql()(...args) },
};

// ── The stubbed model ─────────────────────────────────────────────────────
const modelCalls = [];
let modelScript = null;
function* modelEvents(turn) {
  yield { type: 'message_start', message: {} };
  let index = 0;
  if (turn.text) {
    yield { type: 'content_block_start', index, content_block: { type: 'text' } };
    yield { type: 'content_block_delta', index, delta: { type: 'text_delta', text: turn.text } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  for (const t of turn.tools || []) {
    yield { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `tu_${index}`, name: t.name } };
    yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(t.input || {}) } };
    yield { type: 'content_block_stop', index };
    index++;
  }
  yield { type: 'message_delta', delta: { stop_reason: turn.stop || 'end_turn' } };
  yield { type: 'message_stop' };
}
function FakeAnthropic() {
  this.messages = {
    create: body => {
      const i = modelCalls.length;
      modelCalls.push(JSON.parse(JSON.stringify(body)));
      const turn = (modelScript && modelScript[i]) || { text: 'Here it is.', stop: 'end_turn' };
      const gen = modelEvents(turn);
      return Promise.resolve({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve(gen.next()) }) });
    },
  };
}
const sdkPath = require.resolve('@anthropic-ai/sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: FakeAnthropic };

const askApi = require(root('api/ai/mathis.js'));

// ── Calling the endpoint ──────────────────────────────────────────────────
function tokenFor(roles) {
  return jwt.sign({ userId: USER_ID, username: 'tester', companyCode: COMPANY, role: 'level1',
    divisionRoles: roles, isPlatformAdmin: false }, process.env.JWT_SECRET);
}
function mkRes() {
  const res = { statusCode: null, body: null, headers: {}, raw: '' };
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.writeHead = (c, h) => { res.statusCode = c; Object.assign(res.headers, h || {}); return res; };
  res.write = chunk => { res.raw += String(chunk); return true; };
  res.end = () => res;
  return res;
}
async function ask(body, { roles, script = null } = {}) {
  dbOpts = { divisionRoles: roles };
  modelCalls.length = 0;
  modelScript = script;
  const res = mkRes();
  const realError = console.error;
  console.error = () => {};
  try { await askApi({ method: 'POST', headers: { authorization: `Bearer ${tokenFor(roles)}` }, body, query: {} }, res); }
  finally { modelScript = null; console.error = realError; }
  return res;
}
const toolDef = name => ((modelCalls[0] && modelCalls[0].tools) || []).find(t => t.name === name) || null;
function resultsSent() {
  const msgs = (modelCalls[1] && modelCalls[1].messages) || [];
  const last = msgs[msgs.length - 1];
  return last && Array.isArray(last.content) ? last.content.filter(b => b && b.type === 'tool_result') : [];
}
const resultText = r => (typeof r.content === 'string' ? r.content : J(r.content));
// What reached the model as conversation (its messages, not the fixed prompt
// and tool texts), and what reached the browser.
const conversation = () => J(modelCalls.map(c => c.messages));
const moneyIn = s => MONEY_TEXT.filter(m => s.includes(m));

const WHO_WORKED = job => [
  { tools: [{ name: 'query_data', input: {
    dataset: 'daily_entries', group_by: ['employee', 'job_class'], metrics: [{ fn: 'sum', field: 'labor_hours' }],
    filters: [{ field: 'job', op: 'eq', value: job }], date_from: '2026-12-14', date_to: '2026-12-20', show: 'answer' } }], stop: 'tool_use' },
  { text: 'Last week on that job: the people, their job class and their hours are in the table.', stop: 'end_turn' },
];

(async () => {

// ── 1. Level 1 and level 2: who worked last week, and how many hours ──────
for (const [title, roles, division, job, want] of [
  ['Turf level 1', { turf: 'level1' }, 'turf', 'Birch Park Courts', { 'Dana Field': ['Operator', 16], 'Eli Brook': ['Laborer', 10] }],
  ['Paving level 2', { paving: 'level2' }, 'paving', 'Elm Street Lot', { 'Mona Reed': ['Operator', 9], 'Nico Dale': ['Laborer', 7] }],
]) {
  console.log(`\n══════════ 1. ${title}: who worked last week, and how many hours ══════════`);
  const res = await ask({ message: `who worked on ${job.toLowerCase()} last week and how many hours`, division, renders: ['query'] },
    { roles, script: WHO_WORKED(job) });
  const def = toolDef('query_data');
  assert('the model is offered the daily entries', !!def && def.input_schema.properties.dataset.enum.includes('daily_entries'),
    def && J(def.input_schema.properties.dataset.enum));
  const sent = resultsSent();
  const text = sent.length ? resultText(sent[0]) : '';
  let got = null;
  try { got = JSON.parse(text); } catch (e) { got = null; }
  const rows = (got && got.rows) || [];
  const by = Object.fromEntries(rows.map(r => [r.employee, [r.job_class, r.sum_labor_hours]]));
  assert('the read succeeds: each person who worked last week, their job class and their hours',
    sent.length === 1 && !sent[0].is_error && rows.length === Object.keys(want).length && Object.keys(want).every(n => J(by[n]) === J(want[n])),
    text.slice(0, 500));
  assert('  and no rate, no cost and no dollar sign is handed to the model',
    !moneyIn(text).length && !/"(rate|labor_cost|equip_cost|material_cost|total_cost|sum_labor_cost|sum_total_cost)"/.test(text) && !text.includes('$'),
    J(moneyIn(text)) + ' ' + text.slice(0, 300));
  const b = res.body || {};
  // T1: a read the user did not ask to see is kept under the answer on
  // request (onDemand), not drawn; what the browser is sent is the same rows.
  const d = (b.digests || []).concat(b.onDemand || [])[0] || {};
  const shown = J(b) + res.raw;
  assert('the browser is sent the people, their job class and their hours (drawn, or kept to open on request)',
    res.statusCode === 200 && d.kind === 'query' && (d.rows || []).length === Object.keys(want).length
      && Object.keys(want).every(n => (d.rows || []).some(r => r.employee === n))
      && J((d.columns || []).map(c => c.label)).includes('Employee') && J((d.columns || []).map(c => c.label)).includes('Job class'),
    J({ status: res.statusCode, kind: d.kind, cols: d.columns, rows: d.rows }).slice(0, 400));
  assert('  with no rate or cost column, and no rate, cost or dollar sign anywhere the browser is sent',
    !(d.columns || []).some(c => /rate|cost/i.test(c.label + ' ' + c.key)) && !moneyIn(shown).length && !shown.includes('$'),
    J(moneyIn(shown)) + ' ' + J(d.columns));
  assert('  and none reached the model in the conversation either', !moneyIn(conversation()).length, J(moneyIn(conversation())));
}

// ── 2. Turf sales: who is the superintendent? ─────────────────────────────
console.log('\n══════════ 2. Turf sales: who is the superintendent ══════════');
{
  const res = await ask({ message: 'who is the superintendent on birch park courts', division: 'turf', renders: ['query'] },
    { roles: { turf: 'sales' }, script: [
      { tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'superintendent'],
        filters: [{ field: 'job', op: 'eq', value: 'Birch Park Courts' }], show: 'answer' } }], stop: 'tool_use' },
      { text: 'Your access level does not include a job\'s superintendent. An administrator can change it.', stop: 'end_turn' },
    ] });
  const sent = resultsSent();
  const text = sent.length ? resultText(sent[0]) : '';
  assert('the read is refused as the level\'s, with the words to say so',
    sent.length === 1 && /Not at this user's access level/.test(text) && /Superintendent needs level 1 or above/.test(text)
      && /Tell them their level does not include it/.test(text) && !/"rows":\[\{/.test(text), text.slice(0, 400));
  assert('  never that the job has no superintendent', !/no superintendent|"superintendent":null|none on file/i.test(text), text.slice(0, 300));
  const everything = J(modelCalls) + J(res.body) + res.raw;
  assert('the superintendent\'s name, and the job\'s other people, never reach the model or the browser',
    ![SUPER, PM, 'Northwind Builders', 'Casey Lane'].some(n => everything.includes(n)),
    (everything.match(new RegExp(`.{40}(${SUPER}|${PM}|Northwind|Casey Lane).{40}`)) || [''])[0]);
  const q2 = await ask({ message: 'where is birch park courts and when does it start', division: 'turf', renders: ['query'] },
    { roles: { turf: 'sales' }, script: [
      { tools: [{ name: 'query_data', input: { dataset: 'jobs', columns: ['job', 'client', 'location', 'start_date', 'status'],
        filters: [{ field: 'job', op: 'eq', value: 'Birch Park Courts' }], show: 'answer' } }], stop: 'tool_use' },
      { text: 'Birch Park Courts is in Springfield, ST.', stop: 'end_turn' },
    ] });
  const t2 = resultsSent().length ? resultText(resultsSent()[0]) : '';
  assert('the sales level still reads the job\'s client, place, dates and status',
    /Example County/.test(t2) && /Springfield, ST/.test(t2) && /2026-09-01/.test(t2) && /In Progress/.test(t2) && q2.statusCode === 200, t2.slice(0, 300));
}

// ── 3. Turf sales: who is on the crew? ────────────────────────────────────
console.log('\n══════════ 3. Turf sales: who is on the crew ══════════');
{
  const res = await ask({ message: 'who is on the crew for birch park courts', division: 'turf', renders: ['query'] },
    { roles: { turf: 'sales' }, script: [
      { tools: [{ name: 'get_division_figures', input: { division: 'turf', job: 'Birch Park Courts' } }], stop: 'tool_use' },
      { text: 'Your access level does not include who is assigned to a job. An administrator can change it.', stop: 'end_turn' },
    ] });
  const sent = resultsSent();
  const text = sent.length ? resultText(sent[0]) : '';
  let got = null;
  try { got = JSON.parse(text); } catch (e) { got = null; }
  const em = got && (got.employees || (got.digest && got.digest.employees));
  const dg = got && (got.digest || got);
  assert('the figures come back without the crew by job, marked as the level\'s — never an empty list',
    sent.length === 1 && !!em && em.assignedVisible === false && !('byJob' in em), text.slice(0, 400));
  assert('  and the model is told to say the level does not include it, never no crew',
    !!dg && (dg.limits || []).some(l => /Never say the job has no crew, nobody assigned/.test(l))
      && (dg.covers || []).some(c => /who is assigned to each job/.test(c) && /access level \(sales\) does not include/.test(c)),
    J(dg && dg.covers));
  // REGRESSION (review L-VA-4, 2026-12-21): the tool's own description no
  // longer promises every caller the job assignments.
  const figDef = toolDef('get_division_figures');
  assert('  and the figures tool is described as giving who is assigned to each job from level 1 up, never at the sales level',
    !!figDef && /from level 1 up \(never at the sales level\), who is assigned to each job/.test(figDef.description)
      && !/employee roster and job assignments/.test(figDef.description), figDef && figDef.description.slice(0, 600));
  const everything = J(modelCalls) + J(res.body) + res.raw;
  assert('no crew name, and none of the job\'s people, reach the model or the browser',
    ![...CREW, SUPER, PM].some(n => everything.includes(n)),
    (everything.match(/.{40}(Dana Field|Eli Brook|Blake Rivers|Avery Stone).{40}/) || [''])[0]);
}

// ── 4. The figures panel says what each level is given ────────────────────
// REGRESSION (review L-VA-2, L-VA-3, T-F3, 2026-12-21). The widget's
// Employees note said "Pay rates and worked hours are not available at your
// access level ... Names and job assignments only" to every level without
// pay: wrong for level 1 and 2, who are now given who worked and their hours,
// and wrong for the sales level, which is no longer given the assignments.
// The digests the endpoint sends the browser, drawn by the real widget.
console.log('\n══════════ 4. the figures panel says what each level is given ══════════');
{
  let JSDOM = null;
  try { ({ JSDOM } = require('jsdom')); } catch (e) { JSDOM = null; }
  if (!JSDOM) {
    console.log('  ~ the figures panel (skipped: jsdom not installed)');
  } else {
    const fs = require('fs');
    const widget = fs.readFileSync(root('mathis.js'), 'utf8');
    const draw = async digests => {
      const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
        url: 'https://example.test/tracker.html', runScripts: 'dangerously', pretendToBeVisual: true,
      });
      const win = dom.window;
      win.localStorage.setItem('fct_token', 'test-token');
      win.fetch = url => Promise.resolve(/^\/api\/ai\/mathis-library/.test(String(url))
        ? { ok: false, status: 403, headers: { get: () => 'application/json' }, json: () => Promise.resolve({ error: 'No library.' }) }
        : { ok: true, status: 200, headers: { get: () => 'application/json' },
            json: () => Promise.resolve({ ok: true, threadId: 1, answer: 'Here it is.', digests, turnsRemaining: 20 }) });
      await new Promise(r => { if (win.document.readyState === 'complete') r(); else win.addEventListener('load', r); });
      win.eval(widget);
      win.document.getElementById('mathis-launch').click();
      win.document.getElementById('mathis-input').value = 'how is turf doing';
      win.document.getElementById('mathis-send').click();
      for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r));
      const sec = [...win.document.querySelectorAll('#mathis-log .mathis-sec')]
        .find(s => /Employees/.test((s.querySelector('summary') || {}).textContent || ''));
      const text = sec ? sec.textContent.replace(/\s+/g, ' ') : '';
      dom.window.close();
      return text;
    };
    const FIGURES = [
      { tools: [{ name: 'get_division_figures', input: { division: 'turf' } }], stop: 'tool_use' },
      { text: 'Here is Turf.', stop: 'end_turn' },
    ];
    const l1 = await ask({ message: 'how is turf doing', division: 'turf', renders: ['query'] }, { roles: { turf: 'level1' }, script: FIGURES });
    // What the answer was built from, drawn or kept on request (T1): the
    // widget draws the section the same way either way.
    const seenOf = b => ((b && b.digests) || []).concat((b && b.onDemand) || []);
    const t1 = await draw(seenOf(l1.body));
    assert('Turf level 1: the Employees section shows the crew by job',
      CREW.every(n => t1.includes(n)), t1.slice(0, 400));
    assert('  and says pay rates and labor cost are not available — never that worked hours are, which the daily entries give',
      /Pay rates and labor cost are not available at your access level/.test(t1)
        && /Who worked each day and their hours are in the daily entries/.test(t1)
        && !/worked hours are not available/.test(t1), t1.slice(-400));
    const sl = await ask({ message: 'how is turf doing', division: 'turf', renders: ['query'] }, { roles: { turf: 'sales' }, script: FIGURES });
    const ts = await draw(seenOf(sl.body));
    assert('Turf sales: the Employees section shows the roster by name, and no crew by job',
      /Sage Turner/.test(ts) && !CREW.some(n => ts.includes(n)) && !/Assigned/.test(ts), ts.slice(0, 400));
    assert('  and says who is assigned to each job is not available at its level — never that it gets job assignments',
      /who is assigned to each job are not available at your access level/.test(ts)
        && !/job assignments/i.test(ts) && !/Who worked each day and their hours are in the daily entries/.test(ts), ts.slice(-400));
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
