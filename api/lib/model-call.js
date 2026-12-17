'use strict';
/**
 * One streamed call to Claude, shared by the scan reader (doc-ocr.js) and the
 * plan reader (plan-read.js): the client, the time budget, the refusal
 * fallback with its retry, the usage the call is billed for, and the SDK's
 * errors as reasons.
 *
 *   client({ apiKey, timeout, Anthropic })
 *     → an SDK client with its own retries off, or throws an Error with
 *       reason 'not_configured' when there is no key.
 *
 *   streamCall({ params, budgetMs, signal, fallback, client, apiKey,
 *                Anthropic, maxBudgetMs, label })
 *     → { message, stopReason, usage, usageComplete, ms }
 *     The request is streamed and the whole stream is bounded by a timer (the
 *     SDK's own timeout stops counting once the response headers are in), or
 *     by `signal` (the caller's own clock): either aborts the stream and the
 *     call throws with reason 'timeout' (err.aborted when it was the signal).
 *     With `fallback` (the default) it asks for the server-side refusal
 *     fallback (fallbacks: "default", beta server-side-fallback-2026-07-01)
 *     and, when the API answers 400 to that, sends the request again without
 *     it on the same clock — a genuine 400 then fails the second time.
 *
 *     usage: one entry per model iteration, [{ model, input, output,
 *     cacheRead, cacheWrite }], read from the RAW stream events
 *     (message_start, then every message_delta; usage.iterations where the
 *     API itemises a fallback). The SDK's own snapshot keeps only the last
 *     output count and none of the iterations, so it is used only when no
 *     raw event was seen (a stand-in client). usageComplete is false when
 *     the stream was cut off before its final usage arrived: the caller must
 *     then assume the whole reservation was spent.
 *
 *     Errors thrown carry err.usage (what is known) and err.usageComplete
 *     (true only when nothing can have been billed beyond err.usage — an HTTP
 *     error answer is not billed; a cut-off stream or a lost connection may
 *     have been).
 *
 *   mapApiError(err, { Anthropic, label })
 *     → { reason, message, retryAfterMs?, spendLimit?, status? }
 *     reason ∈ not_configured | timeout | unavailable | rate_limited |
 *              refused | truncated | bad_request | failed.
 *     (refused and truncated come from stop_reason, which the caller checks;
 *     they are listed so every caller speaks the same words.) The SDK's text
 *     is logged, never returned.
 *
 * No prices here and no prompts: those are the callers'.
 */

const Anthropic = require('@anthropic-ai/sdk');

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
// The longest any one call may run: a 300 s function less its own work.
const MAX_CALL_MS = 230000;

const REASONS = ['not_configured', 'timeout', 'unavailable', 'rate_limited', 'refused', 'truncated', 'bad_request', 'failed'];

// Plain sentences, never the SDK's text. Callers with a better sentence of
// their own (doc-ocr.js) keep theirs and use only the reason.
const MESSAGES = {
  not_configured: 'The reader is not set up on this server.',
  timeout: 'The read took too long and was stopped.',
  unavailable: 'The reader is busy or could not be reached just now.',
  rate_limited: 'The reader is busy just now.',
  refused: 'The reader declined this.',
  truncated: 'The answer was too long and was cut off.',
  bad_request: 'The reader could not take this request.',
  failed: 'The read did not work.',
};

function callError(reason, message, extra) {
  const e = new Error(message || MESSAGES[reason] || MESSAGES.failed);
  e.reason = reason;
  e.userFacing = true;
  if (extra) Object.assign(e, extra);
  return e;
}

class BudgetError extends Error {
  constructor(aborted) {
    super('The read ran past its time budget.');
    this.name = 'BudgetError';
    this.budgetExceeded = true;
    if (aborted) this.aborted = true;
  }
}

// ── Client ──────────────────────────────────────────────────────────────────
/** An SDK client with its own retries off. The SDK's defaults retry a timeout
 *  up to thirty minutes deep, far past any function's limit. */
function client({ apiKey, timeout, Anthropic: A } = {}) {
  const key = apiKey !== undefined ? apiKey : (_deps.env || {}).ANTHROPIC_API_KEY;
  if (!key) throw callError('not_configured', MESSAGES.not_configured, { usage: [], usageComplete: true });
  const Klass = A || _deps.Anthropic;
  return new Klass({ apiKey: key, timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : MAX_CALL_MS, maxRetries: 0 });
}

// ── Usage from the raw events ───────────────────────────────────────────────
const num = v => (Number.isFinite(v) && v >= 0 ? v : null);

function readUsage(u) {
  if (!u || typeof u !== 'object') return null;
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    iterations: Array.isArray(u.iterations) ? u.iterations : null,
  };
}

function entry(model, u, extra) {
  return Object.assign({
    model: model || null,
    input: (u && u.input) || 0,
    output: (u && u.output) || 0,
    cacheRead: (u && u.cacheRead) || 0,
    cacheWrite: (u && u.cacheWrite) || 0,
  }, extra || {});
}

/**
 * Follows one stream's raw events and says what the call is billed for.
 * `requested` is the model the request named.
 */
function usageTracker(requested) {
  const t = { seen: false, model: null, start: null, last: null, iterations: null, switches: [], stopped: false };
  const keep = (into, u) => {
    // message_delta counts are cumulative: a later number replaces an earlier one.
    const out = Object.assign({}, into || {});
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) if (u[k] != null) out[k] = u[k];
    return out;
  };
  return {
    add(ev) {
      if (!ev || typeof ev !== 'object') return;
      t.seen = true;
      if (ev.type === 'message_start' && ev.message) {
        t.model = typeof ev.message.model === 'string' ? ev.message.model : t.model;
        const u = readUsage(ev.message.usage);
        if (u) { t.start = keep(t.start, u); if (u.iterations) t.iterations = u.iterations; }
      } else if (ev.type === 'message_delta') {
        const u = readUsage(ev.usage);
        if (u) { t.last = keep(t.last, u); if (u.iterations) t.iterations = u.iterations; }
      } else if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'fallback') {
        const b = ev.content_block;
        t.switches.push({ from: b.from && b.from.model, to: b.to && b.to.model });
      } else if (ev.type === 'message_stop') {
        t.stopped = true;
      }
    },
    get seen() { return t.seen; },
    /** Whether the final usage arrived (a message_delta, then message_stop). */
    get complete() { return t.seen && t.stopped && Boolean(t.last); },
    entries(message) {
      if (!t.seen) return usageFromMessage(message, requested);
      const chain = [requested];
      for (const s of t.switches) {
        if (s.from && chain[chain.length - 1] !== s.from) chain[chain.length - 1] = s.from;
        chain.push(s.to || null);
      }
      if (t.iterations) return iterationEntries(t.iterations, chain, t.model || requested);
      const total = keep(t.start, t.last || {});
      if (!t.switches.length) return [entry(t.model || requested, total)];
      // A fallback with no itemised iterations: each model that ran was sent
      // the prompt; the output is put on the last one (a fallback model costs
      // at least what the requested one does, so this never undercounts).
      const out = [];
      t.switches.forEach((s, i) => out.push(entry(chain[i] || requested, { ...total, output: 0 }, { estimated: true })));
      out.push(entry(chain[chain.length - 1] || t.model || requested, total, { estimated: true }));
      return out;
    },
  };
}

function iterationEntries(list, chain, served) {
  return list.filter(it => it && typeof it === 'object').map((it, i) => {
    const u = readUsage(it);
    const model = typeof it.model === 'string' && it.model ? it.model
      : chain[i] || (it.type === 'fallback_message' ? served : chain[0]);
    return entry(model, u, it.type ? { type: it.type } : null);
  });
}

/** Usage from a finished message alone (no raw events: a stand-in client). */
function usageFromMessage(message, requested) {
  const u = message && readUsage(message.usage);
  if (!u) return [];
  if (u.iterations) return iterationEntries(u.iterations, [requested], (message && message.model) || requested);
  return [entry((message && message.model) || requested, u)];
}

// ── Errors ──────────────────────────────────────────────────────────────────
function header(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const k = Object.keys(headers).find(h => h.toLowerCase() === name);
  return k ? headers[k] : null;
}

/** How long a 429 asks to be left alone, from its headers; null when it does not say. */
function retryAfterMs(err) {
  const h = err && err.headers;
  const now = _deps.now();
  const rams = header(h, 'retry-after-ms');
  const ms = rams != null && rams !== '' ? Number(rams) : NaN;
  if (Number.isFinite(ms) && ms >= 0) return Math.round(ms);
  const ra = header(h, 'retry-after');
  if (ra != null && ra !== '') {
    const s = Number(ra);
    if (Number.isFinite(s) && s >= 0) return Math.round(s * 1000);
    const at = Date.parse(ra);
    if (Number.isFinite(at)) return Math.max(0, at - now);
  }
  let latest = null;
  for (const kind of ['requests', 'tokens', 'input-tokens', 'output-tokens']) {
    const v = header(h, `anthropic-ratelimit-${kind}-reset`);
    const at = v ? Date.parse(v) : NaN;
    if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
  }
  return latest === null ? null : Math.max(0, latest - now);
}

/** The error body's type and code: from the SDK's parsed body, or from an
 *  error event in the stream (which the SDK raises with the event's JSON as
 *  its message and no status). */
function errorBody(err) {
  const body = err && err.error;
  if (body && typeof body === 'object') {
    const inner = body.error && typeof body.error === 'object' ? body.error : body;
    return { type: inner.type || null, code: (inner.details && inner.details.error_code) || null };
  }
  const text = String((err && err.message) || '').trim();
  if (text.startsWith('{')) {
    try {
      const j = JSON.parse(text);
      const inner = j && j.error && typeof j.error === 'object' ? j.error : j;
      return { type: (inner && inner.type) || null, code: (inner && inner.details && inner.details.error_code) || null };
    } catch (_) { /* not JSON */ }
  }
  return { type: null, code: null };
}

/** The SDK's error as a reason and a sentence. Logged in full, never echoed. */
function mapApiError(err, { Anthropic: A, label = 'model-call' } = {}) {
  console.error(`[${label}] error:`, err && err.message);
  if (err && err.reason && REASONS.includes(err.reason) && err.userFacing) {
    return { reason: err.reason, message: err.message };
  }
  const K = A || _deps.Anthropic || {};
  const is = name => typeof K[name] === 'function' && err instanceof K[name];
  const status = err && err.status;
  const out = (reason, extra) => Object.assign({ reason, message: MESSAGES[reason] }, status ? { status } : {}, extra || {});
  if ((err && err.budgetExceeded) || is('APIConnectionTimeoutError')) return out('timeout', err && err.aborted ? { aborted: true } : null);
  if (is('AuthenticationError') || is('PermissionDeniedError') || status === 401 || status === 403) return out('not_configured');
  const body = errorBody(err);
  if (is('RateLimitError') || status === 429 || (!status && body.type === 'rate_limit_error')) {
    const spendLimit = body.code === 'enforced_spend_limit_reached';
    const wait = retryAfterMs(err);
    return out('rate_limited', Object.assign(wait === null ? {} : { retryAfterMs: wait }, spendLimit ? { spendLimit: true } : {}));
  }
  if (is('InternalServerError') || is('APIConnectionError') || [500, 502, 503, 504, 529].includes(status)) return out('unavailable');
  if (is('BadRequestError') || status === 400 || status === 413) return out('bad_request');
  const text = String((err && err.message) || '');
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return out('timeout');
  if (/rate.?limit|\b429\b/i.test(text)) {
    const wait = retryAfterMs(err);
    return out('rate_limited', wait === null ? null : { retryAfterMs: wait });
  }
  if (/ECONNRESET|socket|network|fetch failed|overloaded|\b50\d\b/i.test(text)) return out('unavailable');
  return out('failed');
}

// ── The call ────────────────────────────────────────────────────────────────
async function streamCall({
  params, budgetMs, signal = null, fallback = true, client: given = null, apiKey, Anthropic: A,
  maxBudgetMs = MAX_CALL_MS, label = 'model-call',
} = {}) {
  if (!params || typeof params !== 'object') throw callError('bad_request', MESSAGES.bad_request, { usage: [], usageComplete: true });
  const cap = Number.isFinite(maxBudgetMs) && maxBudgetMs > 0 ? maxBudgetMs : MAX_CALL_MS;
  const budget = Number.isFinite(budgetMs) && budgetMs > 0 ? Math.min(budgetMs, cap) : cap;
  const started = _deps.now();
  const left = () => Math.max(1, budget - (_deps.now() - started));
  const c = given || client({ apiKey, timeout: budget, Anthropic: A });
  const requested = params.model || null;
  const known = [];            // usage of attempts already over (a 400 is not billed, but keep the shape)
  let complete = true;

  const once = async (body, headers) => {
    if (signal && signal.aborted) throw new BudgetError(true);
    const ms = left();
    const track = usageTracker(requested);
    let stream;
    try {
      stream = c.messages.stream(body, { ...(headers ? { headers } : {}), timeout: ms, maxRetries: 0 });
    } catch (err) {
      err.usage = []; err.usageComplete = Boolean(err && err.status);
      throw err;
    }
    if (stream && typeof stream.on === 'function') {
      try { stream.on('streamEvent', ev => track.add(ev)); } catch (_) { /* a stand-in without events */ }
    }
    // The budget is settled before the stream is aborted, and remembered: the
    // abort's own rejection must not be what the caller hears.
    let timer = null, stopped = null, onAbort = null;
    const stop = aborted => {
      if (stopped) return;
      stopped = new BudgetError(aborted);
      try { if (stream && typeof stream.abort === 'function') stream.abort(); } catch (_) { /* gone */ }
    };
    const limit = new Promise((_, reject) => {
      timer = _deps.setTimeout(() => { stop(false); reject(stopped); }, ms);
      if (signal) {
        onAbort = () => { stop(true); reject(stopped); };
        if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      const message = await Promise.race([stream.finalMessage(), limit]);
      const usage = track.entries(message);
      return { message, usage, usageComplete: track.seen ? track.complete : true };
    } catch (err) {
      const e = stopped || err;
      e.usage = track.entries(null);
      // Nothing billed only when the API answered with an error status and no stream began.
      e.usageComplete = !stopped && !track.seen && Boolean(err && err.status);
      throw e;
    } finally {
      _deps.clearTimeout(timer);
      if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch (_) { /* gone */ } }
    }
  };

  let res;
  try {
    if (fallback) {
      try {
        res = await once({ ...params, fallbacks: 'default' }, { 'anthropic-beta': FALLBACK_BETA });
      } catch (err) {
        // An API surface that does not know the fallback beta answers 400;
        // the request goes again without it. A genuine 400 fails the second time.
        if (err && err.status === 400 && !err.budgetExceeded) {
          known.push(...(err.usage || []));
          if (!err.usageComplete) complete = false;
          res = await once(params);
        } else throw err;
      }
    } else {
      res = await once(params);
    }
  } catch (err) {
    err.usage = known.concat(err.usage || []);
    err.usageComplete = complete && err.usageComplete !== false;
    err.ms = _deps.now() - started;
    throw err;
  }
  const message = res.message || {};
  return {
    message,
    stopReason: message.stop_reason || null,
    usage: known.concat(res.usage),
    usageComplete: complete && res.usageComplete,
    ms: _deps.now() - started,
  };
}

// Seams for the tests: the SDK, the clock and the environment.
const _deps = {
  Anthropic,
  env: process.env,
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: t => clearTimeout(t),
};

module.exports = {
  client,
  streamCall,
  mapApiError,
  FALLBACK_BETA,
  MAX_CALL_MS,
  REASONS,
  MESSAGES,
  _deps,
  _internal: { usageTracker, usageFromMessage, retryAfterMs, errorBody, BudgetError, callError },
};
