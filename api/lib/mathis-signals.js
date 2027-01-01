'use strict';
/* Mathis — what each answer says about itself, counted (learning plan, part 8).
 *
 * Two things the question endpoint (api/ai/mathis.js) writes after a turn
 * is stored, both only by a production server (share_.tracksHere()): a
 * preview deploy uses the live database, and nothing it writes here should
 * be counted with the live site's answers.
 *
 *   Soft gaps. mathis_gaps has always held what a tool could not do (a read
 *   refused, a read that failed). An answer that says "I don't have that"
 *   wrote nothing, and neither did a question the model declined. softGap
 *   reads the final answer against a FIXED list of phrases, no model call,
 *   and names one gap: 'refused' when the model declined, else 'no_data'
 *   when the answer says it has no such thing. 'no_help' (get_help had
 *   nothing written down) is noted where that tool answers. A phrase that
 *   misfires costs a count and nothing else: these are counts only, and
 *   their detail is the phrase's name, never the answer's words.
 *
 *   Turn stats. One row per stored answer in mathis_turn_stats: the numbers
 *   the one log line per question already has (model calls with their
 *   token counts, speed, model and timings; tool calls), summed per answer,
 *   and a short hash of the system prompt (promptRev), so answers before and
 *   after a change can be counted. Numbers and short codes only: never a
 *   word of the question or the answer.
 */

const crypto = require('crypto');

// The kinds the gap log holds, checked here (no CHECK list in the schema).
const HARD_GAP_KINDS = Object.freeze(['division_unsupported', 'tool_refused', 'tool_error']);
const SOFT_GAP_KINDS = Object.freeze(['no_data', 'refused', 'no_help']);
const GAP_KINDS = Object.freeze(HARD_GAP_KINDS.concat(SOFT_GAP_KINDS));

// "The answer said it does not have it": the fixed phrases, each with the
// name stored as the gap's detail. Straight and curly apostrophes alike.
const NO_DATA_PHRASES = Object.freeze([
  { said: "I don't have", re: /\bI (?:do not|don['\u2019]t) have\b/i },
  { said: 'is not recorded', re: /\b(?:is|are|was|were) not (?:recorded|captured|tracked)\b/i },
  { said: 'is not recorded', re: /\b(?:isn|aren|wasn|weren)['\u2019]t (?:recorded|captured|tracked)\b/i },
  { said: 'no record of', re: /\bno record of\b/i },
]);

/**
 * The one soft gap a final answer makes, or null: 'refused' when the model
 * declined (the loop's own stop reason, not a phrase), else 'no_data' on
 * the first phrase that matches. → { kind, detail } | null
 */
function softGap(answer, o) {
  if (o && o.refused) return { kind: 'refused', detail: 'declined' };
  // The words as the page draws them (part 1b): bold, italic and code marks
  // taken off, so "I **don't** have" is the same phrase.
  const text = String(answer == null ? '' : answer).slice(0, 20000).replace(/[*_`]+/g, '');
  for (const p of NO_DATA_PHRASES) if (p.re.test(text)) return { kind: 'no_data', detail: `said: ${p.said}` };
  return null;
}

/** The 'no_help' gap's detail: the topic asked for, as a short plain name. */
function helpTopic(input) {
  const t = String((input && input.topic) == null ? '' : input.topic).replace(/[^A-Za-z0-9 _-]+/g, ' ').trim().slice(0, 40);
  return t ? `topic: ${t}` : 'topic: none';
}

// The system prompt's short hash, worked out once per text.
let revOf = { text: null, rev: null };
function promptRev(system) {
  const s = String(system == null ? '' : system);
  if (revOf.text !== s) revOf = { text: s, rev: crypto.createHash('sha256').update(s).digest('hex').slice(0, 12) };
  return revOf.rev;
}

const ENDED = Object.freeze(['end_turn', 'max_tokens', 'refusal', 'late', 'stop_sequence', 'pause_turn', 'stopped']);
const SPEEDS = Object.freeze(['fast', 'standard']);
const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
const SMALL = 32767, BIG = 2147483647;
const whole = (v, cap) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== null && v !== '' && typeof v !== 'boolean' ? Math.max(0, Math.min(cap, Math.round(n))) : null;
};
const sum = (calls, k) => {
  let t = null;
  for (const c of calls) { const n = whole(c && c.usage && c.usage[k], BIG); if (n != null) t = Math.min(BIG, (t || 0) + n); }
  return t;
};

/**
 * One answer's numbers, from the loop's own records (the log line's
 * `calls`: { usage, ms, stop, firstMs, sentSpeed, effort }). `startedAt` is
 * the question's start on the same clock as usage.firstTextAt.
 *   model   the model the last call's response named (as served, not as asked)
 *   effort  each call's effort, in order ("low,medium")
 *   speed   'fast' or 'standard' when every call was served at it, else 'mixed'
 *   ended   'refusal' when the model declined; 'late' when the last call still
 *           asked for a tool (the time ran out); else the last call's stop reason
 */
function turnStats(o) {
  const calls = Array.isArray(o && o.calls) ? o.calls.filter(Boolean) : [];
  let model = null;
  for (const c of calls) if (c.usage && typeof c.usage.model === 'string' && c.usage.model) model = c.usage.model.slice(0, 60);
  const efforts = calls.map(c => (EFFORTS.includes(c.effort) ? c.effort : '?'));
  const speeds = [...new Set(calls.map(c => {
    const s = c.usage && typeof c.usage.speed === 'string' ? c.usage.speed : (c.sentSpeed === 'fast' ? 'fast' : 'standard');
    return SPEEDS.includes(s) ? s : 'other';
  }))];
  let firstText = null;
  for (const c of calls) {
    const at = c.usage ? Number(c.usage.firstTextAt) : NaN;
    if (Number.isFinite(at) && c.usage.firstTextAt != null) { firstText = at; break; }
  }
  const last = calls[calls.length - 1] || null;
  const stop = last && typeof last.stop === 'string' ? last.stop : null;
  const ended = o && o.refused ? 'refusal' : stop === 'tool_use' ? 'late' : (ENDED.includes(stop) ? stop : null);
  return {
    model,
    effort: efforts.length ? efforts.join(',').slice(0, 60) : null,
    speed: speeds.length === 1 ? speeds[0] : speeds.length ? 'mixed' : null,
    promptRev: promptRev(o && o.system),
    modelCalls: whole(calls.length, SMALL),
    toolCalls: whole(o && o.toolCalls, SMALL),
    msTotal: whole(o && o.msTotal, BIG),
    msFirstText: firstText != null && Number.isFinite(Number(o && o.startedAt)) ? whole(firstText - Number(o.startedAt), BIG) : null,
    input: sum(calls, 'input'),
    cacheRead: sum(calls, 'cacheRead'),
    cacheWrite: sum(calls, 'cacheWrite'),
    output: sum(calls, 'output'),
    ended,
  };
}

/**
 * The answer's row in mathis_turn_stats. Never throws: a row that cannot be
 * written is logged and is never worth the answer. → true when written.
 */
async function writeTurnStats(sql, { messageId, companyCode, stats }) {
  const id = Number(messageId);
  if (!Number.isSafeInteger(id) || id <= 0 || !companyCode || !stats) return false;
  try {
    await sql`
      INSERT INTO mathis_turn_stats
        (message_id, company_code, model, effort, speed, prompt_rev, model_calls, tool_calls,
         ms_total, ms_first_text, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, ended)
      VALUES
        (${id}, ${companyCode}, ${stats.model}, ${stats.effort}, ${stats.speed}, ${stats.promptRev},
         ${stats.modelCalls}, ${stats.toolCalls}, ${stats.msTotal}, ${stats.msFirstText},
         ${stats.input}, ${stats.cacheRead}, ${stats.cacheWrite}, ${stats.output}, ${stats.ended})
      ON CONFLICT (message_id) DO NOTHING
    `;
    return true;
  } catch (err) {
    console.error('[mathis] turn numbers not written:', err.message);
    return false;
  }
}

module.exports = {
  HARD_GAP_KINDS,
  SOFT_GAP_KINDS,
  GAP_KINDS,
  NO_DATA_PHRASES,
  softGap,
  helpTopic,
  promptRev,
  turnStats,
  writeTurnStats,
};
