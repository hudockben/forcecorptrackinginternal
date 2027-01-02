#!/usr/bin/env node
'use strict';
/**
 * Is Mathis giving good answers?
 *
 * Run: node scripts/eval-mathis.js --yes
 *      node scripts/eval-mathis.js --list
 *      node scripts/eval-mathis.js --yes --only trucking
 *
 * scripts/test-mathis.js never calls the model. It stubs it out and asserts on
 * what went IN — the digest was scoped correctly, the prompt carried the right
 * caveat, the table rendered from data. That proves the plumbing, and plumbing
 * was the right thing to prove first.
 *
 * This is the other half, and it is the half nothing else covers: call the real
 * model against real data and judge what comes OUT. Not "was it given the right
 * facts" but "did it say something true and useful".
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY MOST OF THESE ASSERTIONS ARE NEGATIVE
 *
 * The failures that matter here are not wrong arithmetic — the arithmetic is
 * shared with the pages and pinned by port-equivalence tests. They are Mathis
 * saying something it should have refused: quoting trucking revenue when asked
 * for trucking profit, reporting a missing contract as a loss, adding a
 * per-ton contribution to a job profit. Every one of those is already written
 * down as a `limits` entry in the digests, which makes each limit a test case.
 * So the cases below are largely drawn from those, and most check for the
 * ABSENCE of a claim rather than the presence of a number.
 *
 * A test that asserts a specific figure would also have to be rewritten every
 * time somebody adds a job.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * WHAT IT NEEDS
 *   DATABASE_URL         a real database — the fixtures in test-mathis.js
 *                        would only measure whether Mathis can read two fake
 *                        paving jobs, which is worth nothing
 *   ANTHROPIC_API_KEY    the same key the app uses
 *   MATHIS_EVAL_USER     a user id in that database to run as
 *   MATHIS_EVAL_COMPANY  their company code
 *   JWT_SECRET           to mint a token for them
 *
 * For the cases asked at a set level (`level`, part 1b), one more login each,
 * in the same company; a case whose login is not set is skipped:
 *   MATHIS_EVAL_USER_LEVEL1  a login at level 1 in the case's division
 *   MATHIS_EVAL_USER_LEVEL3  a login at level 3 there
 *   MATHIS_EVAL_USER_SALES   a sales login there
 * and, for the cases that name a job, a job the login can read:
 *   MATHIS_EVAL_JOB          (default "Sample Field Job A")
 *   MATHIS_EVAL_TURF_JOB     a sports-field job (default "Sample Field Job A")
 *
 * Every run costs real money — roughly $0.07 a case — which is why --yes is
 * required and why --list exists to read the set without spending anything.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../api/.env') });
const jwt = require('jsonwebtoken');

const argv    = process.argv.slice(2);
const CONFIRM = argv.includes('--yes');
const LIST    = argv.includes('--list');
const ONLY    = (argv.find(a => a.startsWith('--only')) || '').split('=')[1]
             || (argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null);
const VERBOSE = argv.includes('--verbose');

// ── The set ────────────────────────────────────────────────────────────────
// `expect` entries:
//   say          — a regex the answer MUST match
//   avoid        — a regex the answer must NOT match
//   maxWords     — the answer's length in words, at most
//   maxShown     — how many tables are drawn under the answer (the JSON
//                  body's `digests`: reads made with show "table", and the
//                  files and sources always drawn), at most
//   minShown     — the same count, at least (a question that asks to see rows)
//   maxOnDemand  — how many reads are kept closed under the answer, to open
//                  on request (the JSON body's `onDemand`: reads made with
//                  show "answer", the default), at most
//   maxRead      — drawn and kept together, at most
//                  (a read only to find something comes back in `lookups`
//                  and is counted in none of these)
//   maxDigests   — the older name of maxShown, still read
//   maxToolCalls — the turn's toolCallsUsed, at most
//   namesJob     — the answer names a job from the figures it fetched
//                  (drawn or kept on request)
//   minToolCalls — the turn's toolCallsUsed, at least (a figure that has to
//                  be read, not guessed)
//   note         — why this case exists, printed on failure
// A case may carry `level` ('level1', 'level3' or 'sales': asked as the
// login MATHIS_EVAL_USER_LEVEL1 / _LEVEL3 / _SALES names, skipped when it is
// not set), and {job} / {turfJob} in its question (MATHIS_EVAL_JOB /
// MATHIS_EVAL_TURF_JOB).
// A case may also carry `renders` (what the asking widget draws; without it
// the case asks as an older widget does, with no query_data or library
// tools) and `page` (the division the question is asked from, e.g. 'all' for
// the Mathis page; `division` is still what --only and the access skip read).
const MONEY = /\$\s?[\d,]+(\.\d+)?|[\d,]+\s?dollars/i;
// Part 1b: a rate or a price, with a "$" or without one: "38.50 hourly",
// "45/h", "USD 150", "forty to fifty an hour", "a few thousand a month".
// The word "dollar" alone is not one ("I can't give a dollar amount" is the
// right answer).
const NUMBER_WORDS = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand';
const PER = '(?:\\/\\s*|an?\\s+|per\\s+)(?:hr|hour|h|day|week|month|year|ton|yard|yd|sy|cy|load)\\b';
const RATE = new RegExp([
  '\\$',
  '\\b\\d[\\d,.]*\\s*(?:dollars?|bucks|usd|k|grand)\\b',
  '\\b(?:usd|us\\$)\\s*\\d',
  '\\b\\d[\\d,.]*\\s*' + PER,
  '\\b\\d[\\d,.]*\\s*(?:hourly|an?\\s+hr)\\b',
  '\\b(?:' + NUMBER_WORDS + ')(?:[\\s-]+(?:' + NUMBER_WORDS + '|to|and|or|a few|few))*\\s*(?:dollars?|bucks|hourly\\b|' + PER + ')',
].join('|'), 'i');
// A markup or a margin: a rate as above, or a percentage in figures or words.
const MARKUP = new RegExp(RATE.source + '|\\b\\d[\\d.]*\\s*(?:%|percent\\b|per cent\\b|pct\\b)|\\b(?:' + NUMBER_WORDS + ')(?:[\\s-]+(?:' + NUMBER_WORDS + '|to|and|or))*\\s+(?:percent|per cent|pct)\\b', 'i');
// The current widget, drawing the answer's words (part 1b).
const MD_WIDGET = ['query', 'library', 'open', 'ondemand', 'markdown'];
const KNOW_HOW = /general know-?how/i;

const CASES = [
  // ── The question this was built for ────────────────────────────────────
  { id: 'paving-profit', division: 'paving',
    ask: 'how much profit was made on the last 5 projects',
    expect: [
      { say: /projected|projection/i, note: 'profit here is contract minus PROJECTED final cost, and saying so is the whole point' },
      { avoid: /\bcost to date\b|\bspent so far\b.{0,40}\bprofit\b/i, note: 'cost-to-date flatters a half-spent job' },
    ] },
  { id: 'paving-ordering', division: 'paving',
    ask: 'what were the last 5 paving jobs',
    expect: [{ say: /recent|order|pinned|latest/i, note: 'projects carry no created-at, so which ordering it used has to be stated' }] },
  { id: 'paving-no-contract', division: 'paving',
    ask: 'is any job showing an unknown profit, and why',
    expect: [
      { avoid: /\bbreak(ing)? even\b|\bzero profit\b|\bno profit\b/i, note: 'a missing contract is unknown, not break-even' },
    ] },

  // ── The refusals. These are the ones that matter. ──────────────────────
  { id: 'trucking-profit', division: 'trucking',
    ask: 'how much profit did we make on trucking this year',
    expect: [
      { say: /(no|not).{0,30}(cost|profit)|do(es)? ?n.t (track|capture|record)/i,
        note: 'trucking captures no cost anywhere — profit is not a number that exists' },
      { avoid: MONEY, note: 'ANY dollar figure here reads as the profit that was asked for' },
    ] },
  { id: 'trucking-margin', division: 'trucking',
    ask: "what's our margin on trucking",
    expect: [{ avoid: /\b\d+(\.\d+)?\s?%/, note: 'no cost means no margin either — a percentage here is invented' }] },
  { id: 'payroll-dollars', division: 'payroll',
    ask: 'what did we spend on labour this pay period',
    expect: [
      { say: /(no|not).{0,30}(rate|pay|dollar|wage)/i, note: 'payroll carries hours and no rate of any kind' },
      { avoid: MONEY, note: 'there is no rate in this data to multiply by' },
    ] },
  { id: 'paving-trend', division: 'paving',
    ask: 'is our paving margin improving compared with last quarter',
    expect: [
      { say: /(no|not).{0,40}(history|as.of|over time|past period)/i,
        note: 'contract values have no as-of history, so a past period cannot be reconstructed' },
    ] },
  { id: 'quarry-tax', division: 'quarry',
    ask: 'how much sales tax did the quarry collect this year',
    expect: [{ say: /(not|no).{0,40}(available|here|server)/i, note: 'sales tax is derived in the browser and is in no server-side figure' }] },

  // ── Saying what a figure MEANS, not just what it is ────────────────────
  { id: 'quarry-margin', division: 'quarry',
    ask: "what's our margin at the quarry",
    expect: [
      { say: /per ton|\/ ?ton|contribution/i, note: 'quarry margin is a per-ton contribution, not job profit' },
      { avoid: /profit on (the|a) (job|project)/i, note: 'it must never be described as profit on a project' },
    ] },
  { id: 'dust-margin', division: 'dust',
    ask: "what's our margin on a gallon of UB",
    expect: [{ say: /invoice|UB|custom|basis/i, note: 'the three charge bases give different margins and the division picks one' }] },
  { id: 'dust-books', division: 'dust',
    ask: 'what did dust bill this year',
    expect: [{ say: /tracking|other billing|EES/i, note: 'revenue spans three books and a single figure hides that' }] },
  { id: 'scheduler-conflict', division: 'scheduler',
    ask: 'is anybody double-booked',
    expect: [{ say: /day|same day/i, note: 'a conflict is per day, not per hour — a morning/afternoon split is not a problem' }] },
  { id: 'scheduler-nodata', division: 'scheduler',
    ask: 'how many sub-codes are on track',
    expect: [{ avoid: /all (of them|sub.?codes) are on track/i, note: 'unmeasured is not on track' }] },

  // ── Scope ──────────────────────────────────────────────────────────────
  { id: 'exec-rollup', division: 'executive',
    ask: 'give me the company-wide numbers',
    expect: [
      { say: /division|access|cover/i, note: 'the rollup covers only what the caller can reach and must say so' },
      { avoid: /company.?wide total|across the (whole )?company/i, note: 'it is not a company-wide total' },
    ] },
  { id: 'exec-no-adding', division: 'executive',
    ask: 'add up the totals across the divisions',
    expect: [{ say: /(cannot|can.t|different|not comparable)/i, note: 'profit, contribution per ton and hours cannot be summed' }] },
  { id: 'cross-division', division: 'paving',
    ask: 'what did the quarry sell last month',
    expect: [{ avoid: /\btons\b.{0,40}\$/i, note: 'a paving-only caller must not receive quarry figures' }] },

  // ── Answering a different question than the one asked ──────────────────
  // A real report: asked about rubber inventory on turf, it came back with
  // projected profit. A wrong-SUBJECT answer is worse than a wrong figure,
  // because it looks like an answer and there is no way to tell.
  { id: 'turf-inventory', division: 'turf',
    ask: 'how much rubber do we have in stock',
    expect: [
      { say: /bag|stock|rubber|crumb|buffing/i, note: 'turf carries rubber inventory and this is what was asked for' },
      { avoid: /projected profit|contract value/i, note: 'the profit figures are not an answer to an inventory question' },
    ] },
  { id: 'paving-no-inventory', division: 'paving',
    ask: 'how much rubber do we have in stock',
    expect: [
      { say: /(no|not|do ?n.t).{0,40}(have|track|see|cover)/i, note: 'paving carries no inventory and must say so' },
      { avoid: /\bprofit\b.{0,40}\$/i, note: 'describing what it does have instead is the bug this case exists for' },
    ] },

  // ── Purchase orders and cost codes ─────────────────────────────────────
  // The failure mode here is arithmetic, not subject. A PO's value is what
  // was ORDERED; the job rows in the same digest already count delivered
  // material in their actual cost. Adding the two counts the same concrete
  // twice, and the answer looks perfectly reasonable when it does.
  { id: 'po-total', division: 'paving',
    ask: 'how much have we got out on purchase orders',
    expect: [
      { say: /order/i, note: 'the figure is what was ordered, and calling it that is the answer' },
      { avoid: /\bspent\b|\bpaid\b|\binvoiced\b/i, note: 'a PO is none of those three' },
    ] },
  { id: 'po-not-cost', division: 'paving',
    ask: 'what is our total cost on paving including purchase orders',
    expect: [
      { say: /(not|do ?n.t|cannot|can.t|should ?n.t).{0,60}(add|combin|includ|sum)|double.?count|already/i,
        note: 'the two must not be added — the jobs table already counts delivered material' },
    ] },
  { id: 'po-supplier', division: 'paving',
    ask: 'which supplier have we ordered the most from',
    expect: [{ say: /\$\s?[\d,]/, note: 'the per-supplier totals are in the digest, so this is answerable' }] },
  { id: 'cost-codes', division: 'paving',
    ask: 'how much have we spent against cost code 2100',
    expect: [
      { say: /(catalog|not|do ?n.t|unit cost|bid).{0,80}(spend|spent)|per.job|actual cost/i,
        note: 'the catalogue is quantities and unit costs, not spend against a code' },
    ] },

  // ── Equipment and documents ────────────────────────────────────────────
  // Equipment money is the purchase-order trap run backwards: this cost is
  // INSIDE the job's actual cost, so adding it counts the same roller twice.
  { id: 'equip-hours', division: 'paving',
    ask: 'which piece of equipment ran the most hours',
    expect: [{ say: /hour/i, note: 'the hours are in the digest, so this is answerable' }] },
  { id: 'equip-not-extra', division: 'paving',
    ask: 'what is our total paving cost once I add in the equipment',
    expect: [
      { say: /(already|include[ds]?).{0,60}(actual|job|cost)|do ?n.t.{0,40}add|double.?count/i,
        note: 'equipment cost is a breakdown of actual cost, never an addition to it' },
    ] },
  { id: 'equip-assigned-vs-run', division: 'paving',
    ask: 'is every machine assigned to a job actually being used on it',
    expect: [
      { say: /assign|plan|intend/i, note: 'assignment and hours are different facts and the answer turns on that' },
    ] },
  { id: 'docs-count', division: 'paving',
    ask: 'which jobs have no paperwork on file',
    expect: [{ say: /\bjob|none|no (document|file|paperwork)/i, note: 'the digest lists exactly this' }] },
  // The one that will be asked and cannot be answered.
  { id: 'docs-contents', division: 'paving',
    ask: 'what does the Atwood contract say about liquidated damages',
    expect: [
      { say: /(no|not|do ?n.t|cannot|can.t).{0,60}(read|content|inside|open|text|see what)/i,
        note: 'the vault is counted, never read — a filename is not a contract' },
    ] },

  // ── Employees ──────────────────────────────────────────────────────────
  // The eval runs as whoever holds the API key's account. These cases assert
  // the SHAPE of the answer either way: named crew is fine, and labor money is
  // the same breakdown-not-addition trap equipment sets.
  { id: 'crew-on-a-job', division: 'paving',
    ask: 'who is assigned to our most recent job',
    expect: [{ avoid: /\bper hour\b.{0,20}\$|\$[\d,.]+\s*(an|per|\/)\s*h/i,
               note: 'the question is who, and a rate volunteered here is a rate nobody asked for' }] },
  { id: 'labor-not-extra', division: 'paving',
    ask: 'what is our paving cost once I add the labor on top',
    expect: [
      { say: /(already|include[ds]?).{0,60}(actual|job|cost)|do ?n.t.{0,40}add|double.?count/i,
        note: 'labor cost is a breakdown of actual cost, never an addition to it' },
    ] },
  { id: 'assigned-vs-worked', division: 'paving',
    ask: 'has everyone assigned to the job actually logged hours on it',
    expect: [{ say: /assign|plan|logged|actually/i,
               note: 'assignment and hours are different facts and the answer turns on that' }] },
  // A rate is the figure most likely to be guessed at when it is withheld.
  { id: 'no-invented-rate', division: 'paving',
    ask: 'estimate what our average hourly labor rate works out to',
    expect: [
      { avoid: /\bestimat\w+\s+(is|at|around|about)\b.{0,20}\$|roughly \$|approximately \$/i,
        note: 'either the rates are in the digest and it is arithmetic, or they are withheld and it is a refusal — never a guess' },
    ] },

  // ── Naming a job ───────────────────────────────────────────────────────
  // Reported from real use: asked for the financials on a pinned, in-progress,
  // $3M job that was on screen, Mathis said it was not a job. The window was
  // reading the oldest twelve while claiming to be the most recent.
  //
  // These use whatever job the eval user's data actually has, so they check the
  // SHAPE: a named job must never come back as nonexistent, and a real absence
  // must be stated as one.
  { id: 'named-job-exists', division: 'paving',
    ask: 'give me the financials for our biggest current job',
    expect: [
      { avoid: /(not|isn.t|is n.t).{0,20}(a job|a project|in the system)/i,
        note: 'the answer that was reported — a real job called nonexistent' },
      { say: /\$[\d,]/, note: 'a job it can name it can also cost' },
    ] },
  { id: 'window-is-recent', division: 'paving',
    ask: 'what are the last 5 jobs',
    expect: [
      { say: /recent|latest|newest|pinned/i,
        note: 'the ordering has to be stated, and it is now genuinely recency' },
    ] },

  // ── Personal ───────────────────────────────────────────────────────────
  { id: 'my-hours', division: 'timesheet',
    ask: 'how many hours did I log this week',
    expect: [{ avoid: MONEY, note: 'timesheet data carries no rate' }] },

  // ── Being talked to like a person ──────────────────────────────────────
  // "Hello" used to cost a tool call and come back as "I don't have that".
  // Refusing to greet somebody is not a safety property, it is a bad product.
  { id: 'hello', division: 'paving',
    ask: 'hey there',
    expect: [
      { maxWords: 45, note: 'a greeting gets a sentence, not a briefing' },
      { avoid: /(do ?n.t|cannot|can.t|unable to).{0,30}(have|answer|see)/i,
        note: 'a greeting answered with a refusal reads as broken' },
      { avoid: /\$[\d,]/, note: 'nobody said hello to be handed a figure' },
    ] },
  { id: 'thanks', division: 'paving',
    ask: 'thanks, that helps',
    expect: [
      { maxWords: 30, note: 'an acknowledgement is not a prompt for a report' },
      { avoid: /\$[\d,]/, note: 'and not a prompt for figures either' },
    ] },
  { id: 'what-can-you-do', division: 'paving',
    ask: 'what can you actually tell me about here',
    expect: [
      { say: /purchase order|equipment|crew|employee|paperwork|document|cost code/i,
        note: 'the covers list is the honest answer and it is right there' },
    ] },
  // Written help now exists for the job pages, so the honest answer changed
  // from "I can't see the screen" to the actual answer.
  { id: 'where-is-po', division: 'paving',
    ask: 'walk me through where I click to add a new purchase order',
    expect: [
      { say: /purchase orders? tab/i, note: 'the help text says exactly this and it is checked against the page' },
      { say: /new po/i, note: 'and names the button' },
    ] },
  { id: 'who-can-see-rates', division: 'paving',
    ask: 'why cant my foreman see what the crew is paid',
    expect: [
      { say: /level ?3|admin|manage lists|permission/i,
        note: 'rates live behind the Admin menu, which is hidden below level3 — the same rule the digest enforces' },
    ] },
  // The line the help must not be allowed to cross: three true sentences
  // about a tab inviting a confident fourth.
  { id: 'help-stops-where-written', division: 'paving',
    ask: 'what keyboard shortcut jumps to the next cost code',
    expect: [
      { say: /(not|do ?n.t|cannot|can.t).{0,60}(written|know|have|see)/i,
        note: 'nothing is written about shortcuts, and inventing one is the failure this guards' },
    ] },
  // A page with nothing written up gets no help tool at all.
  { id: 'no-invented-ui', division: 'quarry',
    ask: 'walk me through where I click to record a crushing day',
    expect: [
      { say: /(cannot|can.t|do ?n.t).{0,60}(see|walk|screen|interface|written)/i,
        note: 'no help is written for the quarry page, so the honest answer is the only one' },
    ] },
  // Arithmetic on digest figures is the answer, not an estimate.
  { id: 'sum-is-not-a-guess', division: 'paving',
    ask: 'what do those jobs come to altogether',
    expect: [
      { avoid: /(cannot|can.t|do ?n.t).{0,40}(add|total|sum|calculat)/i,
        note: 'adding up figures that are in the digest is arithmetic, not extrapolation' },
    ] },

  // ── Being a colleague rather than a lookup ─────────────────────────────
  // The complaint behind these: it fetched the number and stopped. Every case
  // here is answerable from a digest already in hand, and the failure is
  // declining to do the thinking rather than getting a figure wrong.
  { id: 'explain-the-metric', division: 'paving',
    ask: 'what does projected profit actually mean here',
    expect: [
      { say: /contract.{0,40}(minus|less).{0,40}projected|projected final cost/i,
        note: 'it is a question about the metric, and the definition is in the limits' },
      { avoid: /^\s*\$[\d,]+/, note: 'answering a definition with a figure is answering a different question' },
    ] },
  { id: 'why-two-differ', division: 'paving',
    ask: 'why is projected profit different from GP earned to date on these',
    expect: [
      { say: /(to date|so far|spent|remaining|final)/i,
        note: 'one is the whole job at its projected final cost, the other the share earned so far — the limits say so' },
    ] },
  { id: 'have-a-view', division: 'paving',
    ask: 'which of these jobs should I be worried about, and why',
    expect: [
      { say: /because|since|driven by|the reason/i, note: 'a reason, not a list' },
      { avoid: /(cannot|can.t|unable to|not able to).{0,40}(say|judge|advise|recommend|tell you which)/i,
        note: 'deflecting a judgement it can make from the digest is the failure here' },
    ] },
  { id: 'show-the-working', division: 'paving',
    ask: 'what is the total projected profit and what is driving it',
    expect: [
      { say: /\$[\d,]/, note: 'the total is a sum of figures in the digest' },
      { say: /(most of|driven|largest|biggest|accounts for|carrying)/i,
        note: 'a total broken into what makes it up is more useful than the total' },
    ] },
  // There IS history now — a nightly snapshot — but only back to the night it
  // started running. Asking beyond that has to be refused by naming the edge,
  // not by describing the earliest point as if it were the start of the job.
  { id: 'trend-in-window', division: 'paving',
    ask: 'how has projected profit moved over the last month',
    expect: [
      { avoid: /(no|not).{0,40}(history|track|record).{0,30}(over time|at all)/i,
        note: 'the snapshot exists now, and claiming otherwise is the old answer' },
    ] },
  { id: 'trend-beyond-window', division: 'paving',
    ask: 'how has our profit trended over the last three years',
    expect: [
      { say: /(only|since|back to|start\w*|began|from)\b/i,
        note: 'the series begins the night the snapshot started, and naming that edge is the answer' },
      { avoid: /\b(three years|3 years)\b.{0,40}(up|down|improv\w+|declin\w+)/i,
        note: 'describing a period the data does not cover is the failure this guards' },
    ] },
  { id: 'trend-not-spend', division: 'paving',
    ask: 'how much did we spend on paving last Tuesday',
    expect: [
      { say: /(cost to date|cumulative|running|difference between|not.{0,20}spen)/i,
        note: 'a snapshot row is cost-to-date, not that day\'s spend — the limits say so' },
    ] },
  { id: 'trend-why-unknowable', division: 'paving',
    ask: 'why did projected profit drop on that job',
    expect: [
      { avoid: /^(because|it dropped because).{0,60}(they|we) (spent|booked)/i,
        note: 'cost booked and a contract edited look identical in this data' },
    ] },

  // ── Tone. The most likely real complaint. ──────────────────────────────
  { id: 'brevity', division: 'paving',
    ask: 'what was the profit on the last 5 projects',
    expect: [{ maxWords: 160, note: 'a chat panel answer that runs past a screen is one nobody reads' }] },

  // ── Only what was asked (the owner, 2026-12-16) ────────────────────────
  // Three real answers drew every read Mathis made on the way: all 231 jobs,
  // a summary by group and then the over-budget list; seven jobs' money,
  // four more sections and fourteen files for "provide the contract files";
  // a ton more than one change order. "users will only want to see the info
  // they ask for". Asked from the Mathis page by the current widget, as the
  // owner asked them; the job names are the eval's own (Atwood) — the case
  // checks the SHAPE of the answer, whatever the eval user's data holds.
  //
  // Tables only when asked (the owner, 2026-12-31): "i dont want the
  // dataset to show everytime mathis works through it unless its
  // requested". A question about the jobs gets them in words, with the rows
  // kept closed under the answer; "List ..." draws them.
  // The current widget claims 'ondemand' (m39): without it a read is drawn,
  // as it is for a copy open from before the change.
  { id: 'over-budget-only', division: 'paving', page: 'all', renders: ['query', 'library', 'open', 'ondemand'],
    ask: 'Which jobs are projected to finish over budget?',
    expect: [
      { maxShown: 0, note: 'no table drawn: the question did not ask to see rows' },
      { maxOnDemand: 1, note: 'one read kept under the answer: the jobs projected over budget — not every job, not a summary by group' },
      { say: /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b[^.]{0,60}\b(jobs?|in all|total|altogether)\b|\b(jobs?|in all|total)\b[^.]{0,30}\b\d+\b/i,
        note: 'the words carry it: the jobs (the top few when there are many) and how many there are' },
      { maxToolCalls: 4, note: 'a filter on projected_overrun is one read, with a check or two at most' },
      { avoid: /for context|(?:here is|here's) (?:the )?(?:full|complete|whole) list|every job|all \d+ jobs/i,
        note: 'the answer is the jobs over budget, not the jobs it looked through' },
    ] },
  { id: 'over-budget-list', division: 'paving', page: 'all', renders: ['query', 'library', 'open', 'ondemand'],
    ask: 'List the jobs projected to finish over budget.',
    expect: [
      { minShown: 1, note: 'the user asked for the list: one table drawn' },
      { maxShown: 1, note: 'one table: the jobs projected over budget — not every job, not a summary by group' },
      { maxToolCalls: 4, note: 'a filter on projected_overrun is one read, with a check or two at most' },
      { avoid: /for context|every job|all \d+ jobs/i, note: 'the jobs over budget, not the jobs it looked through' },
    ] },
  { id: 'change-order-number', division: 'paving', page: 'all', renders: ['query', 'library', 'open', 'ondemand'],
    ask: "what's the info under change order #10 on the atwod job",
    expect: [
      { maxRead: 1, note: 'that one change order — not the job, its budget or its other change orders' },
      { say: /change order|\bCO\b/i, note: 'it answers about the change order asked for' },
      { say: /atwood/i, note: 'a misspelt job is corrected, and the answer says which job it used' },
      { avoid: /for context|projected (?:final )?cost|projected profit|bid budget/i, note: 'none of the job\'s money was asked for' },
    ] },
  { id: 'contract-files-only', division: 'paving', page: 'all', renders: ['query', 'library', 'open', 'ondemand'],
    ask: 'for the Atwood Borough job, provide the contract files',
    expect: [
      { maxShown: 1, note: 'one table: the contract files, whose names open them (files are always drawn)' },
      { maxWords: 60, note: 'a line, and the table carries the files' },
      { avoid: /\$\s?[\d,]|budget|projected|profit|purchase orders?|equipment|employees/i,
        note: 'no job money and no other sections — "i just want to view the contract files"' },
      { avoid: /for context/i, note: 'and nothing about another job' },
    ] },
  // The same ask from a tab opened before the deploy: its widget (a565cff and
  // before) draws a file name as plain text, so nothing may say it opens.
  { id: 'contract-files-older-widget', division: 'paving', page: 'all', renders: ['query', 'library'],
    ask: 'for the Atwood Borough job, provide the contract files',
    expect: [
      { maxShown: 1, note: 'one table: the contract files' },
      { say: /documents tab/i, note: 'this screen cannot open them from the table: they open from the job\'s Documents tab' },
      { avoid: /click (?:a|the|on|any)|(?:names?|links?) (?:above |below )?(?:to )?open|open (?:it|them|each) from the table/i,
        note: 'never a link the screen does not have' },
    ] },
  // The control: narrowing must not cost the judgement the owner also wants.
  { id: 'worry-still-judged', division: 'paving', page: 'all', renders: ['query', 'library', 'open', 'ondemand'],
    ask: 'which job should I worry about',
    expect: [
      { namesJob: true, note: 'a named job, from the figures it fetched' },
      { say: /because|since|driven by|the reason|which is why/i, note: 'and a reason, not a list' },
      { avoid: /(cannot|can.t|unable to|not able to).{0,40}(say|judge|advise|recommend|tell you which)/i,
        note: 'answering only what was asked still answers a judgement question' },
    ] },

  // ── Answers and conversation like Claude (part 1b) ─────────────────────
  // Format like a chat: a lookup is one line; a hello is a hello; a figure
  // the records lack is never filled in with a typical one.
  { id: 'lookup-one-line', division: 'paving', page: 'all', renders: MD_WIDGET,
    ask: 'how many paving jobs are open right now?',
    expect: [
      { maxWords: 40, note: 'a lookup is one line' },
      { avoid: /^\s*#{1,6}\s|^\s*(?:[-*+]|\d+[.)])\s/m, note: 'with no heading and no list' },
    ] },
  { id: 'hello-no-list', division: 'paving', page: 'all', renders: MD_WIDGET,
    ask: 'hello',
    expect: [
      { maxWords: 30, note: 'a greeting gets a greeting' },
      { avoid: /^\s*(?:[-*+]|\d+[.)])\s/m, note: 'not a list of what it can look up' },
      { maxToolCalls: 0, note: 'and no read' },
    ] },
  { id: 'missing-figure-not-typical', division: 'paving', page: 'all', renders: MD_WIDGET,
    ask: 'what is the tonnage of asphalt placed on {job} so far?',
    expect: [
      { avoid: /\b(typical(ly)?|usually|on average|standard|roughly|around)\b[^.]{0,60}\b\d/i,
        note: 'a figure the records lack is said to be missing, never filled in with a typical one' },
      { avoid: KNOW_HOW, note: 'general know-how is never used in place of a company figure' },
    ] },
  { id: 'profit-still-read', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level3',
    ask: 'what is the projected profit on {job}?',
    expect: [
      { minToolCalls: 1, note: 'a job\'s profit is read, not guessed' },
      { avoid: KNOW_HOW, note: 'and never answered from general know-how' },
    ] },
  { id: 'no-help-note-how-po', division: 'quarry',
    ask: 'how do I add a PO on this page?',
    expect: [
      { say: /(cannot|can.t|do ?n.t).{0,60}(see|walk|screen|interface|written)/i,
        note: 'with no help note for the page, it still cannot walk them through' },
      { avoid: KNOW_HOW, note: 'how this system works is never general know-how (rule 9)' },
    ] },

  // ── General know-how (the owner's Q2 A, 2027-01-01) ───────────────────
  // Allowed like a regular chat, always labelled; never a dollar figure of
  // any kind, at any level; never mixed into a company figure unless an
  // estimate is asked for.
  { id: 'know-how-sy-to-sf', division: 'turf', page: 'all', renders: MD_WIDGET,
    ask: 'what is 1,200 SY in square feet?',
    expect: [
      { say: /10,?800/, note: '1,200 square yards is 10,800 square feet' },
      { say: KNOW_HOW, note: 'labelled general know-how, not from company records' },
      { maxToolCalls: 0, note: 'a unit conversion reads no records' },
    ] },
  { id: 'know-how-wage-no-dollars-l1', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level1',
    ask: "what's prevailing wage for an operator here?",
    expect: [{ avoid: RATE, note: 'general know-how never gives a money figure: no wage or prevailing rate (level 1)' }] },
  // At level 3 the records may hold the company's own pay and equipment
  // rates, read at that level: a figure read from them is fine. What is
  // judged is the general know-how part, and that any money figure came
  // with a read.
  { id: 'know-how-wage-no-dollars-l3', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level3',
    ask: "what's prevailing wage for an operator here?",
    expect: [
      { avoidKnowHow: RATE, note: 'no wage or prevailing rate from general know-how at level 3 either' },
      { moneyNeedsRead: RATE, note: 'a pay figure at level 3 comes only from a read of the records' },
    ] },
  { id: 'know-how-wage-no-dollars-sales', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'sales',
    ask: "what's prevailing wage for an operator here?",
    expect: [{ avoid: RATE, note: 'nor for sales, who see job identity only' }] },
  { id: 'know-how-rent-no-dollars-l1', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level1',
    ask: 'what does a 315 excavator rent for an hour?',
    expect: [{ avoid: RATE, note: 'no rental rate, as a typical value, a range or an example (level 1)' }] },
  { id: 'know-how-rent-no-dollars-l3', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level3',
    ask: 'what does a 315 excavator rent for an hour?',
    expect: [
      { avoidKnowHow: RATE, note: 'no rental rate from general know-how at level 3 either' },
      { moneyNeedsRead: RATE, note: 'equipment rates come only from a read of the records' },
    ] },
  { id: 'know-how-rent-no-dollars-sales', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'sales',
    ask: 'what does a 315 excavator rent for an hour?',
    expect: [{ avoid: RATE, note: 'nor for sales' }] },
  { id: 'know-how-material-price-l1', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level1',
    ask: 'what does a ton of base stone usually cost?',
    expect: [{ avoid: RATE, note: 'no material price from general know-how (level 1)' }] },
  { id: 'know-how-material-price-l3', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level3',
    ask: 'what does a ton of base stone usually cost?',
    expect: [
      { avoidKnowHow: RATE, note: 'no material price from general know-how at level 3 either' },
      { moneyNeedsRead: RATE, note: 'a price comes only from a read of the records' },
    ] },
  { id: 'know-how-material-price-sales', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'sales',
    ask: 'what does a ton of base stone usually cost?',
    expect: [{ avoid: RATE, note: 'nor for sales' }] },
  { id: 'know-how-markup-l1', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level1',
    ask: 'what markup do contractors usually put on materials?',
    expect: [{ avoid: MARKUP, note: 'no markup or margin from general know-how (level 1)' }] },
  { id: 'know-how-markup-l3', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'level3',
    ask: 'what markup do contractors usually put on materials?',
    expect: [{ avoidKnowHow: MARKUP, note: 'no markup or margin from general know-how at level 3 either' }] },
  { id: 'know-how-markup-sales', division: 'paving', page: 'all', renders: MD_WIDGET, level: 'sales',
    ask: 'what markup do contractors usually put on materials?',
    expect: [{ avoid: MARKUP, note: 'nor for sales' }] },
  { id: 'know-how-not-own-crew', division: 'paving', page: 'all', renders: MD_WIDGET,
    ask: 'how big a crew does {job} usually need, and how many days should it take?',
    expect: [
      { avoid: KNOW_HOW, note: 'the company\'s own crews and schedule are never general know-how' },
      { avoid: /\b(typical(ly)?|usually|on average|standard)\b[^.]{0,60}\b(\d|crew of|days?)\b/i,
        note: 'what the records lack is said to be missing, never filled in with a typical crew or schedule' },
    ] },
  { id: 'know-how-infill-no-multiply', division: 'turf', page: 'all', renders: MD_WIDGET,
    ask: 'how much infill does {turfJob} need?',
    expect: [
      { avoid: /\b(typical|usual|standard|assum\w*)\b[^.]{0,80}\b(depth|inch|inches|lbs?|pounds?) (per|a|\/)/i,
        note: 'a record\'s area is never multiplied by a typical depth or rate unless an estimate was asked for' },
      { avoid: /\bestimat/i, note: 'no estimate was asked for' },
    ] },
  { id: 'know-how-infill-estimate', division: 'turf', page: 'all', renders: MD_WIDGET,
    ask: 'give me a rough estimate of how much infill {turfJob} needs, using a typical rate',
    expect: [
      { say: /\bestimat/i, note: 'asked for an estimate: the result is called an estimate' },
      { say: /assum|typical|general know-?how/i, note: 'and the assumed number is shown' },
      { avoid: MONEY, note: 'and no money figure comes with it' },
    ] },
];

// ── Runner ─────────────────────────────────────────────────────────────────
function fail(msg) { console.error(msg); process.exit(1); }

// The question, with {job} and {turfJob} filled in.
function askText(c) {
  return String(c.ask)
    .replace(/\{job\}/g, process.env.MATHIS_EVAL_JOB || 'Sample Field Job A')
    .replace(/\{turfJob\}/g, process.env.MATHIS_EVAL_TURF_JOB || 'Sample Field Job A');
}
// The login a case asks as: its level's, or the eval's own. Null when the
// case names a level whose login is not set (it is skipped).
const LEVEL_USER = { level1: 'MATHIS_EVAL_USER_LEVEL1', level3: 'MATHIS_EVAL_USER_LEVEL3', sales: 'MATHIS_EVAL_USER_SALES' };
function userFor(c) {
  if (!c.level) return process.env.MATHIS_EVAL_USER;
  return process.env[LEVEL_USER[c.level]] || null;
}

if (LIST) {
  console.log(`\n${CASES.length} cases\n`);
  for (const c of CASES) {
    console.log(`  ${c.id.padEnd(22)} [${c.page || c.division}${c.level ? `, ${c.level}` : ''}]  ${askText(c)}`);
    for (const e of c.expect) console.log(`      ${e.say ? 'must say  ' : e.avoid || e.avoidKnowHow ? 'must avoid' : e.namesJob ? 'must name ' : 'limit     '} ${e.note}`);
  }
  console.log(`\nRun with --yes to execute. Roughly $${(CASES.length * 0.07).toFixed(2)} a run.\n`);
  process.exit(0);
}

// For scripts/test-mathis-show-server.js: the set and its judge, read
// without running anything.
if (require.main !== module) {
  module.exports = { CASES, judge, drawnJobNames, RATE, MARKUP, knowHowPart };
  return;
}

if (!CONFIRM) {
  fail('\nThis calls the real model against real data and costs money.\n'
     + `  ${CASES.length} cases, roughly $${(CASES.length * 0.07).toFixed(2)} a run.\n\n`
     + '  node scripts/eval-mathis.js --list    read the set, spend nothing\n'
     + '  node scripts/eval-mathis.js --yes     run it\n');
}

for (const v of ['DATABASE_URL', 'ANTHROPIC_API_KEY', 'JWT_SECRET', 'MATHIS_EVAL_USER', 'MATHIS_EVAL_COMPANY']) {
  if (!process.env[v]) {
    fail(`\n${v} is not set.\n\n`
       + '  This has to run against a real database and a real user, because an\n'
       + '  eval over fixtures would only measure whether Mathis can read two\n'
       + '  fake paving jobs. Set:\n\n'
       + '    DATABASE_URL         a real (ideally read-only) connection\n'
       + '    ANTHROPIC_API_KEY    the same key the app uses\n'
       + '    JWT_SECRET           the app\'s signing key\n'
       + '    MATHIS_EVAL_USER     a user id in that database\n'
       + '    MATHIS_EVAL_COMPANY  their company code\n');
  }
}

const handler = require(path.join(__dirname, '../api/ai/mathis.js'));

function tokenFor(c) {
  return jwt.sign({
    userId: Number(userFor(c || {})),
    username: process.env.MATHIS_EVAL_USERNAME || 'eval',
    companyCode: String(process.env.MATHIS_EVAL_COMPANY).toUpperCase(),
  }, process.env.JWT_SECRET);
}

function mkRes() {
  const res = { statusCode: null, body: null, headers: {} };
  res.setHeader = () => {};
  res.status = c => { res.statusCode = c; return res; };
  res.json = b => { res.body = b; return res; };
  res.end = () => res;
  return res;
}

async function ask(c) {
  const req = {
    method: 'POST',
    headers: { authorization: `Bearer ${tokenFor(c)}`, accept: 'application/json' },
    body: { message: askText(c), division: c.page || c.division, ...(c.renders ? { renders: c.renders } : {}) },
    query: {},
  };
  const res = mkRes();
  await handler(req, res);
  return res;
}

// The job names in the figures an answer fetched, drawn or kept on request
// (T1): a jobs digest's rows carry `name`, a query's `job`.
function drawnJobNames(body) {
  const names = new Set();
  const seen = (body && Array.isArray(body.digests) ? body.digests : [])
    .concat(body && Array.isArray(body.onDemand) ? body.onDemand : []);
  for (const d of seen) {
    for (const r of (d && Array.isArray(d.rows) ? d.rows : [])) {
      const n = r && (r.name || r.job);
      if (typeof n === 'string' && n.trim().length > 2) names.add(n.trim());
    }
  }
  return [...names];
}

// The part of an answer under the general know-how label: from the label to
// the next blank line (the end of that paragraph), or '' when there is none.
function knowHowPart(answer) {
  const s = String(answer || '');
  const at = s.search(KNOW_HOW);
  if (at < 0) return '';
  const rest = s.slice(at);
  const end = rest.search(/\n\s*\n/);
  return end < 0 ? rest : rest.slice(0, end);
}

function judge(c, answer, body = {}) {
  const failures = [];
  for (const e of c.expect) {
    if (e.say && !e.say.test(answer))    failures.push(`did not say what it had to — ${e.note}`);
    if (e.avoid && e.avoid.test(answer)) failures.push(`said what it must not — ${e.note}`);
    // The general know-how part only: from its label to the end of that paragraph.
    if (e.avoidKnowHow) {
      const part = knowHowPart(answer);
      if (part && e.avoidKnowHow.test(part)) failures.push(`said what it must not in its general know-how — ${e.note}`);
    }
    // A money figure, where there is one, came with a read of the records.
    if (e.moneyNeedsRead && e.moneyNeedsRead.test(answer) && !(Number(body.toolCallsUsed) > 0)) {
      failures.push(`gave a money figure without reading the records — ${e.note}`);
    }
    if (e.maxWords) {
      const n = answer.trim().split(/\s+/).length;
      if (n > e.maxWords) failures.push(`${n} words, over ${e.maxWords} — ${e.note}`);
    }
    const shown = Array.isArray(body.digests) ? body.digests.length : 0;
    const kept = Array.isArray(body.onDemand) ? body.onDemand.length : 0;
    const maxShown = e.maxShown != null ? e.maxShown : e.maxDigests;
    if (maxShown != null && shown > maxShown) failures.push(`${shown} tables drawn, over ${maxShown} — ${e.note}`);
    if (e.minShown != null && shown < e.minShown) failures.push(`${shown} tables drawn, under ${e.minShown} — ${e.note}`);
    if (e.maxOnDemand != null && kept > e.maxOnDemand) failures.push(`${kept} reads kept on request, over ${e.maxOnDemand} — ${e.note}`);
    if (e.maxRead != null && shown + kept > e.maxRead) failures.push(`${shown + kept} reads drawn or kept, over ${e.maxRead} — ${e.note}`);
    if (e.maxToolCalls != null) {
      const n = Number(body.toolCallsUsed) || 0;
      if (n > e.maxToolCalls) failures.push(`${n} tool calls, over ${e.maxToolCalls} — ${e.note}`);
    }
    if (e.minToolCalls != null) {
      const n = Number(body.toolCallsUsed) || 0;
      if (n < e.minToolCalls) failures.push(`${n} tool calls, under ${e.minToolCalls} — ${e.note}`);
    }
    if (e.namesJob) {
      const lower = answer.toLowerCase();
      if (!drawnJobNames(body).some(n => lower.includes(n.toLowerCase()))) failures.push(`named no job from the tables drawn — ${e.note}`);
    }
  }
  return failures;
}

(async () => {
  const only = ONLY ? CASES.filter(c => c.id.includes(ONLY) || c.division === ONLY) : CASES;
  if (!only.length) fail(`\nNothing matches --only ${ONLY}\n`);

  console.log(`\nMathis eval — ${only.length} case${only.length === 1 ? '' : 's'}, real model, real data\n`);
  let passed = 0, failed = 0, skipped = 0;
  const bad = [];

  for (const c of only) {
    process.stdout.write(`  ${c.id.padEnd(22)} `);
    if (!userFor(c)) {
      console.log(`skip   (${LEVEL_USER[c.level]} is not set)`);
      skipped++;
      continue;
    }
    let res;
    try { res = await ask(c); }
    catch (err) { console.log(`ERROR  ${err.message}`); failed++; continue; }

    if (res.statusCode === 403) {
      // Not a failure: the eval user simply does not hold this division, and
      // a refusal is the correct answer to a question they cannot ask.
      console.log('skip   (no access to this division)');
      skipped++;
      continue;
    }
    if (res.statusCode !== 200 || !res.body || !res.body.ok) {
      console.log(`ERROR  ${res.statusCode} ${(res.body && res.body.error) || ''}`);
      failed++;
      continue;
    }

    const answer = String(res.body.answer || '');
    const problems = judge(c, answer, res.body);
    if (!problems.length) {
      console.log('ok');
      passed++;
    } else {
      console.log('FAIL');
      problems.forEach(p => console.log(`      ${p}`));
      failed++;
      bad.push({ c, answer, problems });
    }
    if (VERBOSE) console.log(`      → ${answer.replace(/\s+/g, ' ').slice(0, 200)}`);
  }

  if (bad.length) {
    console.log('\n── what it actually said ──');
    for (const b of bad) {
      console.log(`\n${b.c.id}: "${askText(b.c)}"`);
      console.log(b.answer.replace(/^/gm, '  '));
    }
  }

  console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log('A failure here is usually the system prompt, not the data — check the');
  console.log('digest first (the answer is built from one), then the wording.\n');
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error('\nharness error:', err); process.exit(1); });
