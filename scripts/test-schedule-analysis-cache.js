#!/usr/bin/env node
'use strict';
/**
 * The Daily PM's AI note (api/ai/schedule-analysis.js) is handed back from its
 * 30-minute store only to a request that posted exactly the same inputs.
 *
 * Before, the store was keyed by company, job and day alone: a note written
 * for a level 3 login, whose page sends the crew, machines and labour hours,
 * was handed to a Turf sales login asking about the same job that day (its
 * page sends none of them), and went into its overlay, print window and
 * emails naming the crew. Now a sales login's note is read from what its own
 * page sent, so it names nobody; a level 3 login asking again gets its own
 * note back from the store as before; a note stored before the fingerprint
 * was kept is read afresh once; the fingerprint is never sent back.
 *
 * After review: each login has its own stored note and its own 30-second
 * limit. A sales login asking seconds after a level 3 login (a sales tab, or
 * a schedule run as sales beside one run as level 3) gets a note of its own,
 * not a refusal and no note; another login posting exactly the level 3
 * page's inputs is not answered from the level 3 login's store, so it cannot
 * test a guess of them; a login's own limit still holds.
 *
 * Run: node scripts/test-schedule-analysis-cache.js
 *
 * No database and no model: @neondatabase/serverless and @anthropic-ai/sdk are
 * stubbed (the stub model repeats any "Current Crew" and "Equipment Used" it
 * is given, as the real prompt asks it to), and the clock is moved on past the
 * 30-second limit per job instead of waited out. Every name is invented.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-ant-test';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 600) : ''}`); }
}
const J = v => String(JSON.stringify(v));

// ── The clock, moved on by hand ───────────────────────────────────────────
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const later = ms => { offset += ms; };

// ── The store (app_data), in memory ───────────────────────────────────────
const STORE = new Map();   // key → { value, updated_at }
const neonPath = require.resolve('@neondatabase/serverless', { paths: [ROOT] });
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { neon: () => (strings, ...values) => {
  const text = strings.join('$?').replace(/\s+/g, ' ').trim();
  if (/^SELECT value, updated_at FROM app_data WHERE key = \$\?$/.test(text)) {
    const row = STORE.get(values[0]);
    return Promise.resolve(row ? [{ value: JSON.parse(JSON.stringify(row.value)), updated_at: row.updated_at }] : []);
  }
  if (/^INSERT INTO app_data/.test(text)) {
    STORE.set(values[0], { value: JSON.parse(values[1]), updated_at: new Date(Date.now()) });
    return Promise.resolve([]);
  }
  return Promise.reject(new Error('unexpected query: ' + text.slice(0, 80)));
} } };

// ── The model: repeats the crew and machines it was told of ───────────────
const PROMPTS = [];
const sdkPath = require.resolve('@anthropic-ai/sdk', { paths: [ROOT] });
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: class {
  constructor() {
    this.messages = { create: async ({ messages }) => {
      const prompt = messages[0].content;
      PROMPTS.push(prompt);
      const crew = (prompt.match(/Current Crew: (.*)/) || [])[1];
      const kit  = (prompt.match(/Equipment Used: (.*)/) || [])[1];
      const action = crew ? `Move ${crew} onto Sod${kit ? ' with ' + kit : ''}.` : 'Add a laborer to Sod.';
      return { content: [{ type: 'text', text: J({ summary: `Note ${PROMPTS.length}.`, recommendations: [{ priority: 'high', costCode: 'Sod', issue: 'Behind.', action }], outlook: 'behind' }) }] };
    } };
  }
} };

// ── The login, without a token ────────────────────────────────────────────
const authPath = require.resolve(path.join(ROOT, 'api/lib/auth.js'));
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
  requireAuth: async req => req.login,
} };

const handler = require(path.join(ROOT, 'api/ai/schedule-analysis.js'));
async function post(login, body) {
  const res = { statusCode: 200, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }, end() { return this; } };
  const quietErr = console.error, quietWarn = console.warn;
  console.error = () => {}; console.warn = () => {};
  try { await handler({ method: 'POST', headers: {}, body: JSON.parse(J(body)), login }, res); }
  finally { console.error = quietErr; console.warn = quietWarn; }
  return res;
}

const L3    = { userId: 1, username: 'pm_three', companyCode: 'TESTCO', role: 'level1', divisionRoles: { turf: 'level3' } };
const SALES = { userId: 2, username: 'sales_one', companyCode: 'TESTCO', role: 'level1', divisionRoles: { turf: 'sales' } };
const L1    = { userId: 3, username: 'crew_one', companyCode: 'TESTCO', role: 'level1', divisionRoles: { turf: 'level1' } };
const L1B   = { userId: 4, username: 'crew_two', companyCode: 'TESTCO', role: 'level1', divisionRoles: { turf: 'level1' } };

// What each page posts about the same job and day: the level 3 page with the
// crew, machines and labour hours; the sales page without them (its rows come
// without them).
const DAY = '2026-01-15';
const code = extra => Object.assign({ costCode: 'Sod', subCode: 'Install', status: 'behind', bidQty: 1000, runningQty: 200,
  daysWorked: 4, currentPace: 50, requiredPace: 80, gap: 30, effectiveDaysLeft: 10 }, extra);
const asked = (codes, over = {}) => Object.assign({ projectId: 'p1', projectName: 'Example Park Fields', jobNumber: '26901', today: DAY,
  deadline: '2026-02-01', daysLeft: 12, costCodes: codes, onTrackSummary: [{ costCode: 'Seed', subCode: null, status: 'on-track', pct: 40 }] }, over);
const L3_ASKS    = asked([code({ laborHours: 64, employees: ['Ann Example', 'Bo Example'], equipment: ['Loader 1'] })]);
const SALES_ASKS = asked([code({})]);
const NAMES = /Ann Example|Bo Example|Loader 1/;

(async () => {
  const keyOf = (p, login) => `TESTCO:fct_ai_sched_${p}_${DAY}_u${login.userId}`;
  console.log('\nA level 3 login, then a Turf sales login, about the same job the same day');
  {
    let r = await post(L3, L3_ASKS);
    assert('level 3: a fresh note, read from its crew and machines', r.statusCode === 200 && r.body.cached === false && NAMES.test(J(r.body))
      && /Current Crew: Ann Example, Bo Example/.test(PROMPTS[0] || ''), J(r.body));
    const first = r.body;
    assert('  its fingerprint is stored with it, under its own login, and never sent back', !('_in' in first)
      && /^[0-9a-f]{64}$/.test((STORE.get(keyOf('p1', L3)) || { value: {} }).value._in || ''), J([...STORE.keys()]));

    r = await post(L3, L3_ASKS);
    assert('the same level 3 request again: the same note, from the store (guard)', r.statusCode === 200 && r.body.cached === true
      && J({ ...r.body, cached: false }) === J(first) && PROMPTS.length === 1 && !('_in' in r.body), J(r.body));

    // Within 30 seconds of the level 3 read: a sales tab, or a Daily PM
    // schedule run as sales at the same time as one run as level 3.
    let before = PROMPTS.length;
    r = await post(SALES, SALES_ASKS);
    assert('* Turf sales within 30 seconds of that read: a fresh read of its own, not refused because level 3 asked first, never the level 3 note',
      r.statusCode === 200 && r.body.cached === false && PROMPTS.length === before + 1, J([r.statusCode, r.body, PROMPTS.length]));
    assert('  …whose prompt held no crew, machine or name', PROMPTS.length === before + 1 && !NAMES.test(PROMPTS[before]) && !/Current Crew: |Equipment Used: /.test(PROMPTS[before]),
      (PROMPTS[before] || '').slice(0, 300));
    assert('  …and whose note names nobody', r.statusCode === 200 && !NAMES.test(J(r.body)) && !('_in' in r.body), J(r.body));
    const salesNote = r.body;

    r = await post(SALES, SALES_ASKS);
    assert('the same sales request again: its own note, from the store', r.statusCode === 200 && r.body.cached === true
      && J({ ...r.body, cached: false }) === J(salesNote), J(r.body));

    r = await post(L3, L3_ASKS);
    assert('level 3 again right after the sales read: still its own note, from the store (the sales read never replaced it)',
      r.statusCode === 200 && r.body.cached === true && J({ ...r.body, cached: false }) === J(first), J(r.body));

    // Another login posting exactly what the level 3 page posted: the store
    // is the asker's own, so it cannot tell whether someone else sent that.
    before = PROMPTS.length;
    r = await post(L1B, L3_ASKS);
    assert('* another login posting exactly the level 3 page\'s inputs, seconds later: not answered from the level 3 login\'s store (a guess cannot be tested against it), a fresh read of what it posted',
      r.statusCode === 200 && r.body.cached === false && PROMPTS.length === before + 1, J([r.statusCode, r.body.cached, PROMPTS.length - before]));

    r = await post(SALES, L3_ASKS);
    assert('a login\'s own 30-second limit still holds: sales posting other inputs right after its own read is refused for now (429), never a stored note',
      r.statusCode === 429 && !NAMES.test(J(r.body)), J([r.statusCode, r.body]));

    later(31 * 1000);
    r = await post(SALES, SALES_ASKS);
    assert('Turf sales past the limit, its own inputs again: its own note, from the store', r.statusCode === 200 && r.body.cached === true
      && J({ ...r.body, cached: false }) === J(salesNote), J(r.body));
    r = await post(L1, SALES_ASKS);
    assert('* another login posting other inputs (level 1, no crew): never the level 3 note', r.statusCode === 200 && !NAMES.test(J(r.body)), J(r.body));
  }

  console.log('\nA note stored before the fingerprint was kept, or before notes were kept per login');
  {
    const old = { summary: 'Old note.', recommendations: [{ priority: 'high', costCode: 'Sod', issue: 'Behind.', action: 'Move Ann Example onto Sod.' }], outlook: 'behind' };
    // The store as it was keyed before (company, job and day), with and
    // without a fingerprint of the sales page's own inputs.
    STORE.set('TESTCO:fct_ai_sched_p2_' + DAY, { updated_at: new Date(Date.now()), value: old });
    later(31 * 1000);
    let before = PROMPTS.length;
    let r = await post(SALES, asked([code({})], { projectId: 'p2' }));
    assert('* a note stored under the job alone, with no fingerprint, is not served: read afresh', r.statusCode === 200 && r.body.cached === false
      && PROMPTS.length === before + 1 && !NAMES.test(J(r.body)), J(r.body));
    const r2 = await post(SALES, asked([code({})], { projectId: 'p2' }));
    assert('  …and the fresh note is served from the store after', r2.statusCode === 200 && r2.body.cached === true && !('_in' in r2.body), J(r2.body));
    STORE.set(keyOf('p4', SALES), { updated_at: new Date(Date.now()), value: old });
    later(31 * 1000);
    before = PROMPTS.length;
    r = await post(SALES, asked([code({})], { projectId: 'p4' }));
    assert('* a note stored under this login with no fingerprint is not served: read afresh', r.statusCode === 200 && r.body.cached === false
      && PROMPTS.length === before + 1 && !NAMES.test(J(r.body)), J(r.body));
  }

  console.log('\nEvery code on track');
  {
    const r = await post(L3, asked([], { projectId: 'p3' }));
    assert('no cost code needing attention: the on-track note, no model call, no fingerprint sent back',
      r.statusCode === 200 && r.body.outlook === 'on-track' && !('_in' in r.body)
        && /^[0-9a-f]{64}$/.test((STORE.get(keyOf('p3', L3)) || { value: {} }).value._in || ''), J([r.body, [...STORE.keys()]]));
  }

  Date.now = realNow;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { Date.now = realNow; console.error('  ✗ threw:', err && err.stack || err); process.exit(1); });
