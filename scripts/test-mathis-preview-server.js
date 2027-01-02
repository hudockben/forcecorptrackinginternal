#!/usr/bin/env node
'use strict';
/**
 * Mathis file preview, the server's half: what a widget that shows files
 * (renders 'preview', widget m16) is offered and told, and that a widget
 * that does not claim it is offered and told exactly what it was before.
 *
 * Run: node scripts/test-mathis-preview-server.js
 *
 * The owner's words (2026-12-18): "when a user asks for a file, that the
 * prompt will show a preview of it so the user can read it right from there
 * rather than having to download it and save it off. i still want the
 * download option".
 *
 * What is held here:
 *   1. 'preview' is a known render claim, and claiming it unlocks no tool.
 *   2. Only with the claim: query_data's show takes "file" (the other two
 *      show tools do not), and read_library_document takes show "answer" or
 *      "file"; a "file" read hands the model only the document's first part.
 *   3. Only with the claim: a figure from a show "file" call carries
 *      present: 'file' (JSON and the event stream). showFor still calls it an
 *      answer; a "check" read is still a lookup.
 *   4. Only with the claim: the two lines that say a file asked for is shown.
 *   5. A widget that does not claim it (m15 and older, the floating panel of
 *      a page loaded before the deploy) gets the model call byte for byte as
 *      the landed m15 server (537020c) made it: same tools, same system
 *      prompt, same context. Read from git; it fails loudly if the commit is
 *      missing. The system prompt's CHANGES section alone is taken as it
 *      reads today: the change cards that came after m15 rewrite it for every
 *      widget, older ones included, and the preview never touched it. So are
 *      the words on a job's invoices (what a job billed its owner), the
 *      rule to answer in plain words and the asker's level line (per
 *      division since step 6, PR 6.1): told to every widget's model alike,
 *      put into m15's own text where m15's words stand, each found once.
 *   6. A documents table's links carry the file's size (sizeBytes) for the
 *      widget's "small enough to show without a tap"; the model's copy has no
 *      link at all.
 *
 * No database, no network, no model: the driver and the SDK are replaced in
 * the require cache, and the library's reads are stubs.
 */

const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');
const root = p => path.resolve(__dirname, '..', p);

process.env.ANTHROPIC_API_KEY = 'sk-ant-test-stub';
process.env.DATABASE_URL      = process.env.DATABASE_URL || 'postgres://test/test';
process.env.JWT_SECRET        = process.env.JWT_SECRET   || 'test-secret-for-mathis-preview';

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const jwt = require('jsonwebtoken');
const COMPANY = 'FC';
const USER_ID = 7;
const M15 = '537020c';

// ── Fixtures (made up) ────────────────────────────────────────────────────
const PROJECTS = {
  p1: { id: 'p1', 'project-name': 'Birchwood Lane', 'job-number': '26101', status: 'In Progress', 'contract-amount': '81000',
        bidItems: [{ cost_code: '2100', sub_code: 'A', quantity: 10, unit_cost: 100 }], assigned_employees: [], assigned_equipment: [] },
};
const BLOBS = { fct_paving_projects_index: { ids: ['p1'] }, fct_paving_lists: { employees: [], equipment: [] } };
const DOCS = [
  { id: 'doc-b1', doc_id: 'doc-b1', division: 'paving', project_id: 'p1', filename: 'Birchwood contract.pdf', content_type: 'application/pdf',
    size_bytes: 482113, uploaded_by: 'tlane', uploaded_at: '2026-11-02', uploaded: '2026-11-02', folders: 'Contract', on_po: false, deleted_at: null },
  { id: 'doc-b2', doc_id: 'doc-b2', division: 'paving', project_id: 'p1', filename: 'Birchwood site photo.jpg', content_type: 'image/jpeg',
    size_bytes: null, uploaded_by: 'tlane', uploaded_at: '2026-11-03', uploaded: '2026-11-03', folders: 'Photos', on_po: false, deleted_at: null },
];

let statements = [];
let dbOpts = {};
function makeSql() {
  return (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    statements.push({ text, values });
    const o = dbOpts;
    if (/FROM users u JOIN companies c/.test(text)) {
      return Promise.resolve([{
        division_roles: o.divisionRoles || { paving: 'level3' }, divisions: null, role: 'level2',
        is_platform_admin: false, company_code: COMPANY, allowed_divisions: null,
      }]);
    }
    if (/INSERT INTO mathis_usage/.test(text)) return Promise.resolve([{ turns: 1 }]);
    if (/INSERT INTO mathis_threads/.test(text)) return Promise.resolve([{ id: 601 }]);
    if (/SELECT value FROM app_data/.test(text)) {
      const key = String(values[0] || '');
      const bare = key.startsWith(`${COMPANY}:`) ? key.slice(COMPANY.length + 1) : '';
      return Promise.resolve(bare in BLOBS ? [{ value: BLOBS[bare] }] : []);
    }
    if (/SELECT key, value FROM app_data/.test(text)) {
      return Promise.resolve((values[0] || []).map(k => {
        const s = String(k);
        const bare = s.startsWith(`${COMPANY}:`) ? s.slice(COMPANY.length + 1) : '';
        if (bare in BLOBS) return { key: k, value: BLOBS[bare] };
        const id = s.split('fct_paving_project_')[1];
        return PROJECTS[id] ? { key: k, value: PROJECTS[id] } : null;
      }).filter(Boolean));
    }
    if (/FROM project_documents/.test(text)) return Promise.resolve(DOCS.slice());
    return Promise.resolve([]);
  };
}
const neonPath = require.resolve('@neondatabase/serverless');
require.cache[neonPath] = { id: neonPath, filename: neonPath, loaded: true, exports: { neon: () => (...a) => makeSql()(...a) } };

// ── The stubbed model: never the real API ─────────────────────────────────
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

const askApi  = require(root('api/ai/mathis.js'));
const tools_  = require(root('api/lib/mathis-tools.js'));
const library = require(root('api/lib/mathis-library.js'));

// The library's reads, replaced: who may read what is the library's own
// test; here only what the tools ask of it, and what they hand on.
const libCalls = [];
library.readDocument = async (c, authz, id, opts) => {
  libCalls.push({ id, opts: Object.assign({}, opts) });
  return { notice: library.NOTICE, fromChunk: 0, nextChunk: 3, text: '[page 1]\nStand-in specification text for the preview test.',
    document: { id: Number(id), title: 'Stand-in spec.pdf', kind: 'pdf', pages: 12, ocr: false, status: 'ready', downloadable: true, contentType: 'application/pdf' } };
};
library.searchLibrary = async () => ({ available: true, notice: library.NOTICE, query: 'spec', matchedBy: 'text', results: [] });
// This test is not about who has a library (the library's own tests are):
// the login here has one.
library.uploadTargets = () => [{ visibility: 'private' }];

// A stable fence code, so two model calls can be compared byte for byte.
tools_.outsideCode = () => 'f1f2f3f4f5f6f7f8';

// ── The landed m15 server (537020c), from git ─────────────────────────────
function gitShow(rev, file) {
  try { return execFileSync('git', ['show', `${rev}:${file}`], { cwd: root('.'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { return null; }
}
/** Compiles `source` as if it were the file at `asFile`, so its relative requires resolve; `swap` replaces some of them. */
function compileAs(source, asFile, swap) {
  const m = new Module(asFile, null);
  m.filename = asFile;
  m.paths = Module._nodeModulePaths(path.dirname(asFile));
  const req = m.require;
  m.require = function (id) { return swap && Object.prototype.hasOwnProperty.call(swap, id) ? swap[id] : req.call(this, id); };
  m._compile(source, asFile);
  return m.exports;
}
// The system prompt's CHANGES section: the change cards' own words. Every
// change card kind added after m15 (Procurement rows, supplier contacts and
// the rest) rewrites it for every widget, older ones included, and the
// preview never touched it, so the m15 server is compiled with it as it
// reads today. Every other byte is m15's.
const CHANGES_RE = /\nCHANGES\n[\s\S]*?\n\nHOW TO ANSWER\n/;
let oldApi = null, oldTools = null;
{
  const toolsSrc = gitShow(M15, 'api/lib/mathis-tools.js');
  const apiSrc = gitShow(M15, 'api/ai/mathis.js');
  if (!toolsSrc || !apiSrc) {
    console.error(`\nThe landed m15 (${M15}) is not in this repository's history: fetch the branch that holds it (claude/eager-wright-heoo1x).`);
    process.exit(1);
  }
  // Today's section as the model is told it: api/ai/mathis.js builds PR 4's
  // clauses from the kinds registered, so it is read from the prompt the
  // module sends, not from its source (a backslash kept as one in m15's text).
  const nowChanges = ((askApi.SYSTEM.match(CHANGES_RE) || [])[0] || '').replace(/\\/g, '\\\\') || null;
  if (!CHANGES_RE.test(apiSrc) || !nowChanges || /`|\$\{/.test(nowChanges)) {
    console.error('\nThe CHANGES section of the system prompt was not found as plain text in m15\'s api/ai/mathis.js and today\'s prompt.');
    process.exit(1);
  }
  // What every widget's model is told about a job's invoices, and the rule to
  // answer in plain words, came after m15 for every widget alike (an older
  // widget draws a job's invoices as it draws any table). Each is put into
  // m15's own text, today's words read from today's files, where m15's words
  // stand exactly once; every other byte stays m15's.
  const fsNow = require('fs');
  const nowApi = fsNow.readFileSync(root('api/ai/mathis.js'), 'utf8');
  const nowToolsSrc = fsNow.readFileSync(root('api/lib/mathis-tools.js'), 'utf8');
  const nowPart = (src, re, file) => {
    const m = src.match(re);
    if (!m) { console.error(`\nThe words told to every widget were not found in today's ${file}: ${re}`); process.exit(1); }
    return m[0];
  };
  // A part of m15's own text, found by pattern (so a pair names m15's words
  // without copying them here).
  const m15Part = (src, re, file) => {
    const m = src.match(re);
    if (!m) { console.error(`\nm15's ${file} no longer has ${re}`); process.exit(1); }
    return m[0];
  };
  const edit = (src, pairs, file) => pairs.reduce((out, [from, to]) => {
    const n = out.split(from).length - 1;
    if (n !== 1) { console.error(`\nm15's ${file} no longer has «${from.slice(0, 80)}» exactly once (${n}).`); process.exit(1); }
    return out.replace(from, () => to);
  }, src);
  const EVERY_WIDGET_API = [
    ['\n- "Provide the contract files for <a job>."',
      nowPart(nowApi, /\n- "What are our invoiced amounts on <a job>\?"[^\n]*/, 'api/ai/mathis.js') + '\n- "Provide the contract files for <a job>."'],
    ['for anything else about a job — its change orders, purchase orders, bid lines, daily entries, files — use query_data filtered to that job.',
      'for anything else about a job — its invoices, change orders, purchase orders, bid lines, daily entries, files — use query_data filtered to that job.' +
      nowPart(nowApi, /\n\nEvery job keeps what it billed its owner[^\n]*/, 'api/ai/mathis.js')],
    ['8. If a tool returns an error, tell the user what it said.', '8. If a tool returns an error, tell the user what it means, in plain words.'],
    ['\n\nA caveat only when the answer would be wrong',
      nowPart(nowApi, /\n\nWrite in plain words, as the pages name things\.[^\n]*/, 'api/ai/mathis.js') + '\n\nA caveat only when the answer would be wrong'],
    // The asker's level (step 6, PR 6.1): the level the pages set in each
    // division, never the sign-in's one role, told to every widget alike.
    // Today's levelLine, read from today's file, goes in above m15's handler
    // and stands where m15 said `Their permission level is ${authz.role}.`.
    ['\nmodule.exports = async (req, res) => {',
      nowPart(nowApi, /\nfunction levelLine\(authz, division, scope\) \{\n[\s\S]*?\n\}\n/, 'api/ai/mathis.js') + '\nmodule.exports = async (req, res) => {'],
    ['`Their permission level is ${authz.role}.`', 'levelLine(authz, division, scope),\n    workLine(division, scope),\n'
      + "    (await firstConversation(sql, authz)) ? FIRST_CONVERSATION_LINE : '',\n    renders.includes('markdown') ? '' : PLAIN_TEXT_LINE"],
    // The model and its token cap (M1, the newer model) are every widget's alike.
    [m15Part(apiSrc, /const MODEL\s+= '[^']+';/, 'api/ai/mathis.js'), nowPart(nowApi, /const MODEL\s+= '[^']+';/, 'api/ai/mathis.js')],
    ['const MAX_TOKENS        = 8192;', nowPart(nowApi, /const MAX_TOKENS\s+= \d+;/, 'api/ai/mathis.js')],
    // Tables only when asked (T1, the owner's words of 2026-12-31): the one
    // cached prompt tells every widget alike that a read the user did not
    // ask to see is not drawn, and that the words carry the figures. Each of
    // m15's lines stands replaced by today's, read from today's file.
    ['no list of what else you could look up, no summary of the table.',
      nowPart(nowApi, /no list of what else you could look up, no summary of [^.\n]*\./, 'api/ai/mathis.js')],
    [m15Part(apiSrc, /\nEvery read with show "answer" \(the default\) is drawn under your reply as a table;[^\n]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\nReads are not drawn unless the user asked to see rows\.[^\n]*/, 'api/ai/mathis.js')],
    [m15Part(apiSrc, /\n- "Which jobs are projected to finish over budget\?"[^\n]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\n- "Which jobs are projected to finish over budget\?"[^\n]*\n- "List the jobs projected to finish over budget\."[^\n]*/, 'api/ai/mathis.js')],
    [m15Part(apiSrc, /\n- A job name typed slightly wrong[^\n]*\n/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\n- A job name typed slightly wrong[^\n]*\n\nWhen the user asks to see the rows[^\n]*\n/, 'api/ai/mathis.js')],
    [m15Part(apiSrc, /\nA follow-up about figures already on screen[^\n]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\nA follow-up about figures already given[^\n]*/, 'api/ai/mathis.js')],
    ['there is no table beside the answer to check it against', 'there is no data under the answer to check it against'],
    [m15Part(apiSrc, /\nThe user is shown a table built from each "answer" read under your reply[^\n]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\nYour words are the answer: [^\n]*/, 'api/ai/mathis.js')],
    ['A lookup gets its line and its table.', 'A lookup gets its figure in a line or two.'],
    // Answers and conversation like Claude (part 1b): the one cached prompt
    // tells every widget alike how a greeting, a "that's wrong", writing help
    // and general know-how go, rules 2 and 7 changed together, the
    // clarifying question and the format rule; today's lines, read from
    // today's file, stand where m15's do.
    [m15Part(apiSrc, /\nA greeting, a thank-you, a "never mind"[^\n]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\nA greeting, a thank-you, a "never mind"[^\n]*/, 'api/ai/mathis.js')],
    [m15Part(apiSrc, /\n\nBeing useful about the first three relaxes nothing below\.[^\n]*\n/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\n\nWhen someone says you are wrong[\s\S]*?\n\nGENERAL KNOW-HOW\n[\s\S]*?\n(?=\nTHE RULES THAT MATTER\n)/, 'api/ai/mathis.js')],
    [m15Part(apiSrc, /\n2\. Never state a figure that is not in a digest you fetched[^\n]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\n2\. Never state a figure that is not in a digest you fetched[^\n]*/, 'api/ai/mathis.js')],
    [m15Part(apiSrc, /\n7\. Do not go outside the digests you fetched[^\n]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\n7\. For anything about the company, do not go outside the digests[^\n]*/, 'api/ai/mathis.js')],
    // The fetch line and rule 1 name the company's records (general
    // know-how is for the questions that are not about them).
    [m15Part(apiSrc, /\nAnything that turns on a number — fetch it\./, 'api/ai/mathis.js'),
      nowPart(nowApi, /\nAnything about the company that turns on a number — fetch it\./, 'api/ai/mathis.js')],
    [m15Part(apiSrc, /\n1\. ANSWER ONLY WHAT THE DIGEST COVERS\.[^\n]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\n1\. ANSWER ONLY WHAT THE DIGEST COVERS\. Every digest has a "covers" list saying what is actually in it\. If a question about the company's records [^\n]*/, 'api/ai/mathis.js')],
    ['One short question, not a list,', 'One short question that names the likely choices, not a list,'],
    [m15Part(apiSrc, /\nPlain text\. Line breaks and simple "- " bullets[^\n`]*/, 'api/ai/mathis.js'),
      nowPart(nowApi, /\nFORMAT LIKE A CHAT\n[^\n`]*/, 'api/ai/mathis.js')],
    // The question's own lines of part 1b, for every widget alike: the
    // office's time beside its day, the work of the divisions held and the
    // first conversation; and, for a widget that draws no markdown (every one
    // of these), "this screen shows plain text". Today's helpers, read from
    // today's file, go in above m15's handler.
    ['\nmodule.exports = async (req, res) => {',
      nowPart(nowApi, /\n\/\* ── Per-question lines of part 1b[\s\S]*?\nconst PLAIN_TEXT_LINE = [^\n]*\n/, 'api/ai/mathis.js') + '\nmodule.exports = async (req, res) => {'],
    ["`Today is ${data_.engine.officeToday(new Date(clock.now()))} (the office's day, US Eastern time).`", 'officeDayLine(clock.now())'],
  ];
  const EVERY_WIDGET_TOOLS = [
    ["\n      + (catalog.some(d => d.key === 'documents')",
      nowPart(nowToolsSrc, /\n      \+ \(catalog\.some\(d => d\.key === 'job_invoices'\)\n[^\n]*\n[^\n]*/, 'api/lib/mathis-tools.js') +
      "\n      + (catalog.some(d => d.key === 'documents')"],
    ['financial figures (contract, cost, profit, projection) — it searches', 'financial figures (contract, invoiced to date, cost, profit, projection) — it searches'],
    ['For anything else about a job (its change orders, purchase orders,', 'For anything else about a job (its invoices, change orders, purchase orders,'],
    // Who is assigned to each job is level 1 up, and who worked is the daily
    // entries' (the owner's answers of 2026-12-21), for every widget alike.
    ['its employee roster and job assignments, and a count of the paperwork on file — file names only, never contents. Pay rates and worked hours come back only for callers whose access level includes them; the digest says which.',
      nowPart(nowToolsSrc, /its employee roster and, from level 1 up[^\n]*?; the digest says which\./, 'api/lib/mathis-tools.js')],
    ['each with its own purchase orders, machines, crew and files and nothing of the rest of the division.',
      nowPart(nowToolsSrc, /each with its own purchase orders, machines, crew and files[^\n.]*?the rest of the division\./, 'api/lib/mathis-tools.js')],
    // Written help at the login's level (step 6, PR 6.1): get_help's topics
    // and words follow the level, for every widget alike. m15's own calls
    // (topicsFor(division), helpFor(division, t)) would reach today's shared
    // mathis-help.js, whose calls now take the login first, and come back
    // empty; today's lines, read from today's file, stand where m15's do.
    // Tables only when asked (T1): the show values and words every widget
    // is given, and get_my_records takes show.
    ["const SHOW_VALUES = ['answer', 'check'];", nowPart(nowToolsSrc, /const SHOW_VALUES = \[[^\]]*\];/, 'api/lib/mathis-tools.js')],
    [m15Part(toolsSrc, /  description: '"answer" \(the default\): this result is the answer, drawn under your reply as a table\.[^\n]*/, 'api/lib/mathis-tools.js'),
      nowPart(nowToolsSrc, /  description: '"answer" \(the default\): what your answer is built from;[^\n]*/, 'api/lib/mathis-tools.js').replace(/\n$/, '').replace(/\s*\+ \(withFile[^\n]*$/, '')],
    [m15Part(toolsSrc, /      \+ 'Filter to exactly what was asked and name only the columns that answer it, with a limit that fits: [^\n]*/, 'api/lib/mathis-tools.js'),
      nowPart(nowToolsSrc, /      \+ 'Filter to exactly what was asked and name only the columns that answer it, with a limit that fits\. [^\n]*/, 'api/lib/mathis-tools.js')],
    ["        + 'Each result is drawn under your reply unless `show` is \"check\".',",
      nowPart(nowToolsSrc, /        \+ 'A result is drawn under your reply only with `show` "table"[^\n]*/, 'api/lib/mathis-tools.js')],
    ["          description: 'Which of the user\\'s own queues to read. Only the values listed are available.',\n        },\n      },\n      required: ['area'],",
      "          description: 'Which of the user\\'s own queues to read. Only the values listed are available.',\n        },\n        show: showProperty(),\n      },\n      required: ['area'],"],
    ['\n  const topics = help.topicsFor(division);',
      nowPart(nowToolsSrc, /\n  \/\/ Written help at this login's level[\s\S]*?\n  const topics = help\.topicsFor\(authz, division, \{ tab: helpTab \}\);/, 'api/lib/mathis-tools.js')],
    ['not for figures. It returns written text and a "limits" list; what comes back is all that is written, and you still cannot see the screen. Topics: \'\n'
      + '        + topics.map(t => `${t} (${help.helpFor(division, t).about})`).join(\'; \') + \'.\',',
      nowPart(nowToolsSrc, /not for figures\. It is written for this user\\'s level[^\n]*\n {8}\+ topics\.map\(t => `\$\{t\} \(\$\{help\.aboutOf\([^\n]*/, 'api/lib/mathis-tools.js')],
  ];
  oldTools = compileAs(edit(toolsSrc, EVERY_WIDGET_TOOLS, 'api/lib/mathis-tools.js'), root('api/lib/mathis-tools.m15.js'));
  oldTools.outsideCode = () => 'f1f2f3f4f5f6f7f8';
  oldApi = compileAs(edit(apiSrc.replace(CHANGES_RE, () => nowChanges), EVERY_WIDGET_API, 'api/ai/mathis.js'),
    root('api/ai/mathis.m15.js'), { '../lib/mathis-tools': oldTools });
}

// ── Calling the endpoint ──────────────────────────────────────────────────
function tokenFor(roles) {
  return jwt.sign({ userId: USER_ID, username: 'tlane', companyCode: COMPANY, role: 'level2', divisionRoles: roles, isPlatformAdmin: false },
    process.env.JWT_SECRET);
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
async function ask(body, { roles = { paving: 'level3' }, script = null, sse = false, api = askApi } = {}) {
  dbOpts = { divisionRoles: roles };
  statements = [];
  modelCalls.length = 0;
  libCalls.length = 0;
  modelScript = script;
  const headers = { authorization: `Bearer ${tokenFor(roles)}` };
  if (sse) headers.accept = 'text/event-stream';
  const res = mkRes();
  try { await api({ method: 'POST', headers, body, query: {} }, res); }
  finally { modelScript = null; }
  return res;
}
const offered = () => ((modelCalls[0] && modelCalls[0].tools) || []).map(t => t.name);
const toolDef = name => ((modelCalls[0] && modelCalls[0].tools) || []).find(t => t.name === name) || null;
const showOf = name => { const d = toolDef(name); return d && d.input_schema && d.input_schema.properties ? d.input_schema.properties.show : undefined; };
// The words of the question as the model was handed them (context and question), as plain text.
const told = () => {
  const msgs = (modelCalls[0] && modelCalls[0].messages) || [];
  const last = msgs[msgs.length - 1];
  const c = last ? last.content : '';
  return typeof c === 'string' ? c : (Array.isArray(c) ? c.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '');
};
function resultsSent() {
  const msgs = (modelCalls[1] && modelCalls[1].messages) || [];
  const last = msgs[msgs.length - 1];
  return last && Array.isArray(last.content) ? last.content.filter(b => b && b.type === 'tool_result') : [];
}
function sseFigures(raw) {
  const out = [];
  for (const f of String(raw).split('\n\n')) {
    const ev = (/^event: (.+)$/m.exec(f) || [])[1];
    const data = (/^data: (.+)$/m.exec(f) || [])[1];
    if (ev === 'figures' && data) { try { out.push(JSON.parse(data)); } catch (e) { /* not ours */ } }
  }
  return out;
}

const OLD_CONSOLE = ['query', 'library', 'open', 'action', 'files'];       // m15 on the Mathis page
const OLD_PANEL = ['query', 'library', 'open'];                            // m15 on a division page
const NEW_CONSOLE = ['query', 'library', 'open', 'preview', 'action', 'files'];
const NEW_PANEL = ['query', 'library', 'open', 'preview'];
const LINE_JOB = 'Here a file the user asks to see is shown to them, where they can read it, download it or open it in a new tab. When they ask to see or open a job file, list just that file with query_data and show "file"; answer in one line naming it, and do not describe what it says unless they asked.';
const LINE_LIB = 'When the user asks to see, open or pull up a library file itself (not what it says), find it, then call read_library_document with show "file": it is shown to them under your reply. Answer in one line naming it; do not retell or summarise it.';
const FILE_LIST = { name: 'query_data', input: { dataset: 'documents', columns: ['job', 'filename'],
  filters: [{ field: 'filename', op: 'contains', value: 'contract' }], show: 'file' } };

(async () => {

// ── 1. The claim ──────────────────────────────────────────────────────────
console.log('\nThe render claim');
{
  assert('\'preview\' is a known render claim', tools_.RENDER_CAPS.includes('preview'), tools_.RENDER_CAPS.join());
  assert('  kept by rendersFrom, lower-cased, once', tools_.rendersFrom(['Preview', 'query', 'preview']).join() === 'preview,query',
    tools_.rendersFrom(['Preview', 'query', 'preview']).join());
  assert('  the console\'s full claim (six) fits under the cap on claims',
    tools_.rendersFrom(NEW_CONSOLE).length === NEW_CONSOLE.length, tools_.rendersFrom(NEW_CONSOLE).join());
  // The widget's own lists (mathis.js RENDERS and rendersNow), read from its
  // source: every claim the console and a panel send is kept, 'browse' and
  // 'plans' included (nine from the console: a cap of eight cut the ninth).
  {
    const w = require('fs').readFileSync(require('path').join(__dirname, '..', 'mathis.js'), 'utf8');
    const base = JSON.parse((/var RENDERS = (\[[^\]]*\]);/.exec(w) || [, '[]'])[1].replace(/'/g, '"'));
    const body = (/function rendersNow\(\) \{([\s\S]*?)\n  \}/.exec(w) || [, ''])[1];
    const lists = [...body.matchAll(/RENDERS\.concat\((\[[^\]]*\])\)/g)].map(m => base.concat(JSON.parse(m[1].replace(/'/g, '"'))));
    assert('  the console\'s and the panels\' full claims, read from mathis.js, pass rendersFrom whole (browse and plans in each)',
      lists.length === 3 && lists.every(l => tools_.rendersFrom(l).join() === l.join() && l.includes('browse') && l.includes('plans')),
      JSON.stringify(lists.map(l => [l.join(), tools_.rendersFrom(l).join()])));
  }
  assert('  no tool needs it', !Object.values(tools_.RENDER_FOR_TOOL).includes('preview'));
  assert('showFor calls a show "file" read an answer (it is drawn)',
    tools_.showFor('query_data', { show: 'file' }) === 'answer' && tools_.showFor('read_library_document', { show: 'file' }) === 'answer');
  assert('  and "check" is still a check', tools_.showFor('query_data', { show: 'check' }) === 'check');
  assert('wantsFile: show "file" on query_data or read_library_document, nothing else',
    tools_.wantsFile('query_data', { show: 'file' }) && tools_.wantsFile('read_library_document', { show: ' File ' })
      && !tools_.wantsFile('get_division_figures', { show: 'file' }) && !tools_.wantsFile('read_job_document', { show: 'file' })
      && !tools_.wantsFile('query_data', { show: 'answer' }) && !tools_.wantsFile('query_data', null));
}

// ── 2. What is offered ────────────────────────────────────────────────────
console.log('\nWhat each widget is offered');
{
  await ask({ message: 'show me the birchwood contract', division: 'all', renders: NEW_CONSOLE });
  const newNames = offered();
  assert('a widget that claims preview: query_data\'s show takes answer, table, check or file',
    JSON.stringify((showOf('query_data') || {}).enum) === JSON.stringify(['answer', 'table', 'check', 'file'])
      && /"file": the user asked to see these files themselves; list just them\./.test(showOf('query_data').description),
    JSON.stringify(showOf('query_data')));
  for (const n of ['get_division_figures', 'get_job_history']) {
    assert(`  ${n} keeps answer, table and check only`, JSON.stringify((showOf(n) || {}).enum) === JSON.stringify(['answer', 'table', 'check']),
      JSON.stringify(showOf(n)));
  }
  assert('  read_library_document takes show answer or file, and says a "file" read gets only the first part',
    JSON.stringify((showOf('read_library_document') || {}).enum) === JSON.stringify(['answer', 'file'])
      && /you get only its first part/.test(showOf('read_library_document').description), JSON.stringify(showOf('read_library_document')));
  const m = told();
  assert('  it is told a job file asked for is shown, and to list just that file with show "file"', m.includes(LINE_JOB), m.slice(-1500));
  assert('  and that a library file asked for is shown under the reply', m.includes(LINE_LIB));
  assert('  the job line comes right after the line that says a name opens its file',
    m.indexOf('File names in a documents table open the files when clicked.') >= 0
      && m.indexOf(LINE_JOB) === m.indexOf('File names in a documents table open the files when clicked.') + 'File names in a documents table open the files when clicked.'.length + 1,
    String(m.indexOf(LINE_JOB)));
  assert('  the cached system prompt is the same for everyone: it says nothing of previews',
    !/preview|shown to them under your reply|show "file"/i.test(askApi.SYSTEM));

  await ask({ message: 'show me the birchwood contract', division: 'all', renders: OLD_CONSOLE });
  const oldNames = offered();
  for (const n of ['query_data', 'get_division_figures', 'get_job_history']) {
    assert(`a widget that does not claim it: ${n} takes answer, table and check (no file)`,
      JSON.stringify((showOf(n) || {}).enum) === JSON.stringify(['answer', 'table', 'check']), JSON.stringify(showOf(n)));
  }
  assert('  read_library_document takes no show', toolDef('read_library_document') && showOf('read_library_document') === undefined,
    JSON.stringify(toolDef('read_library_document')));
  const o = told();
  assert('  and neither preview line is said', !o.includes(LINE_JOB) && !o.includes(LINE_LIB) && !/show "file"|shown to them/.test(o));
  assert('claiming preview unlocks no tool', JSON.stringify(newNames) === JSON.stringify(oldNames), newNames.join() + ' / ' + oldNames.join());

  await ask({ message: 'show me the birchwood contract', division: 'all', renders: ['query', 'library', 'preview'] });
  assert('a widget that claims preview but cannot open a file from a table is not told the job line',
    !told().includes(LINE_JOB) && told().includes(LINE_LIB) && told().includes('This screen cannot open files from a table'));
  await ask({ message: 'hi', division: 'all', renders: ['preview'] });
  assert('  preview alone: no query or library tool, and neither line',
    !offered().includes('query_data') && !offered().includes('read_library_document') && !told().includes(LINE_JOB) && !told().includes(LINE_LIB),
    offered().join());
}

// ── 3. An older widget: byte for byte as the m15 server ───────────────────
console.log('\nAn older widget gets what m15 gave it');
for (const [who, renders, division] of [['the m15 console', OLD_CONSOLE, 'all'], ['the m15 floating panel', OLD_PANEL, 'paving'],
  ['a widget from before open (query, library)', ['query', 'library'], 'paving']]) {
  const body = () => ({ message: 'show me the birchwood contract', division, renders: renders.slice() });
  // Fields every widget is sent alike since m15, taken out of both sides: the
  // cache marker on the last read tool (K1) and the speed field (F1).
  const wire = call => {
    const c = JSON.parse(JSON.stringify(call || {}));
    delete c.speed;
    (c.tools || []).forEach(t => { delete t.cache_control; });
    return JSON.stringify(c);
  };
  await ask(body(), { api: oldApi });
  const before = wire(modelCalls[0]);
  await ask(body());
  const now = wire(modelCalls[0]);
  let at = 0;
  while (at < before.length && before[at] === now[at]) at++;
  assert(`${who}: the model call (tools, system prompt, context) is byte for byte m15's`,
    before.length > 1000 && before === now, `differs at ${at}: m15 «${before.slice(at - 60, at + 120)}» now «${now.slice(at - 60, at + 120)}»`);
  // The one line put in from today's file: the login signs in as level2 but
  // holds level 3 in Paving, so it is told level 3 (a list on the console,
  // the one division on a Paving panel), never the sign-in's role.
  const said = told();
  const level = division === 'all' ? 'Their permission levels, set per division: Paving: level 3.'
    : 'Their permission level in Paving is level 3; levels are set per division.';
  assert(`  ${who}: told its level in Paving (level 3), not the sign-in's role (level2)`,
    said.split(level).length === 2 && !said.includes('Their permission level is ') && !/\blevel2\b/.test(said),
    said.slice(Math.max(0, said.indexOf('Their permission level') - 20), said.indexOf('Their permission level') + 120));
  // And the help lines put in: on a job page it is offered get_help, as at
  // its level; the console (no page) is not.
  assert(`  ${who}: ${division === 'all' ? 'not offered get_help (no page)' : 'offered get_help on the Paving page'}`,
    offered().includes('get_help') === (division !== 'all'), offered().join());
}

// ── 4. present: 'file' ────────────────────────────────────────────────────
console.log('\npresent: file');
{
  const SCRIPT = () => [{ tools: [FILE_LIST], stop: 'tool_use' }, { text: 'Here is the Birchwood contract.', stop: 'end_turn' }];
  let res = await ask({ message: 'show me the birchwood contract', division: 'all', renders: NEW_CONSOLE }, { script: SCRIPT() });
  let d = ((res.body || {}).digests || [])[0] || {};
  assert('a show "file" list, for a widget that claims preview, comes back with present: file (JSON)',
    res.statusCode === 200 && d.kind === 'query' && d.present === 'file' && d.rows.length === 1, JSON.stringify(res.body).slice(0, 400));
  assert('  its link carries the file\'s size in bytes',
    JSON.stringify(d.links) === JSON.stringify([{ kind: 'vault', division: 'paving', id: 'doc-b1', sizeBytes: 482113 }]), JSON.stringify(d.links));
  const sent = resultsSent().map(r => (typeof r.content === 'string' ? r.content : JSON.stringify(r.content))).join('\n');
  assert('  the model\'s copy carries no link and no size',
    sent.length > 0 && !/"links"|sizeBytes|482113|"present"/.test(sent) && /Birchwood contract\.pdf/.test(sent), sent.slice(0, 300));

  res = await ask({ message: 'show me the birchwood contract', division: 'all', renders: NEW_CONSOLE }, { script: SCRIPT(), sse: true });
  const figs = sseFigures(res.raw);
  assert('  and over the event stream', figs.length === 1 && figs[0].present === 'file', res.raw.slice(0, 300));

  res = await ask({ message: 'show me the birchwood contract', division: 'all', renders: OLD_CONSOLE }, { script: SCRIPT() });
  d = ((res.body || {}).digests || [])[0] || {};
  assert('the same call from a widget that does not claim it: drawn as an answer, no present',
    d.kind === 'query' && !('present' in d) && d.rows.length === 1, JSON.stringify(d).slice(0, 300));

  res = await ask({ message: 'list the contracts', division: 'all', renders: NEW_CONSOLE },
    { script: [{ tools: [Object.assign({}, FILE_LIST, { input: Object.assign({}, FILE_LIST.input, { show: 'answer' }) })], stop: 'tool_use' }, { text: 'The contracts.', stop: 'end_turn' }] });
  d = ((res.body || {}).digests || [])[0] || {};
  assert('a show "answer" list from a widget that claims it: no present', d.kind === 'query' && !('present' in d), JSON.stringify(d).slice(0, 200));

  res = await ask({ message: 'which files are there', division: 'all', renders: NEW_CONSOLE },
    { script: [{ tools: [Object.assign({}, FILE_LIST, { input: Object.assign({}, FILE_LIST.input, { show: 'check' }) })], stop: 'tool_use' }, { text: 'There is one.', stop: 'end_turn' }] });
  assert('a show "check" read is still only a lookup, never drawn and never presented',
    ((res.body || {}).digests || []).length === 0 && ((res.body || {}).lookups || []).length === 1 && !('present' in res.body.lookups[0]),
    JSON.stringify(res.body).slice(0, 300));

  // A library read asked for as the file itself.
  const READ = show => [{ tools: [{ name: 'read_library_document', input: Object.assign({ id: 77 }, show ? { show } : {}) }], stop: 'tool_use' },
    { text: 'Here is the stand-in spec.', stop: 'end_turn' }];
  res = await ask({ message: 'pull up the spec', division: 'all', renders: NEW_CONSOLE }, { script: READ('file') });
  d = ((res.body || {}).digests || [])[0] || {};
  assert('read_library_document with show "file": present: file on its library digest',
    d.kind === 'library' && d.mode === 'read' && d.present === 'file' && d.document && d.document.id === 77 && !('text' in d),
    JSON.stringify(d).slice(0, 300));
  assert('  and the model is handed only the first part (READ_MIN, 2,000 characters)',
    libCalls.length === 1 && libCalls[0].opts.maxChars === 2000 && library.READ_MIN === 2000, JSON.stringify(libCalls));
  res = await ask({ message: 'what does the spec say', division: 'all', renders: NEW_CONSOLE }, { script: READ(null) });
  d = ((res.body || {}).digests || [])[0] || {};
  assert('  a plain read: no present, and the usual amount', d.kind === 'library' && !('present' in d) && libCalls[0].opts.maxChars === undefined,
    JSON.stringify(libCalls));
  res = await ask({ message: 'pull up the spec', division: 'all', renders: OLD_CONSOLE }, { script: READ('file') });
  d = ((res.body || {}).digests || [])[0] || {};
  assert('  show "file" from a widget that does not claim it: no present (its read is unchanged in what it shows)',
    d.kind === 'library' && !('present' in d), JSON.stringify(d).slice(0, 200));
  assert('  \u2026 nor in how much the model is handed: the usual amount, never cut to the first part',
    libCalls.length === 1 && libCalls[0].opts.maxChars === undefined, JSON.stringify(libCalls));

  // read_job_document is not one of them.
  assert('the job file reader takes no show "file"', !tools_.FILE_SHOW_TOOLS.includes('read_job_document'));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
