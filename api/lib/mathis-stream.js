'use strict';
/* Mathis — reading one model turn off the wire, and writing one turn back out.
 *
 * Two halves that have nothing to do with each other except that both are about
 * framing, and both are the kind of code that is much easier to test when it is
 * not tangled into a request handler.
 *
 *   collectTurn() consumes the raw event stream and rebuilds the assistant
 *   message. It deliberately does NOT use the SDK's own stream accumulator.
 *   The pinned SDK is 0.39, which predates thinking blocks entirely, and an
 *   accumulator that meets a block type it has never heard of is exactly the
 *   sort of thing that fails in production and nowhere else. Handling the
 *   events here means an unknown block type is echoed back untouched instead
 *   of throwing, which is also the correct behaviour for whatever gets added
 *   next.
 *
 *   The sinks let the handler run one pipeline and decide at the end whether
 *   it was an event stream or a JSON body. Without them the tool loop would
 *   exist twice, and the second copy would be the one with the bug.
 *
 *   Two kinds of digest go out. `figures` is a read the model made to answer
 *   with (show 'answer'): the widget draws it under the reply. `lookup` is a
 *   read it made only to find something (show 'check'; a job search that
 *   matched nothing): the same payload, sent as its own event (SSE) or in its
 *   own list (JSON `lookups`), never as `figures` or in `digests`. A widget
 *   written before lookups existed handles step, text, figures, error and
 *   done and reads payload.digests, so it ignores a lookup without a word —
 *   which is the point: what it draws is only the answer.
 *
 *   A third kind, `ondemand`: a read the answer was built from that the user
 *   did not ask to see (show 'answer', ./mathis-tools.js presentFor). Its
 *   own event (SSE) or its own list (JSON `onDemand`, only when there is
 *   one), never `figures`, `digests` or `digest`: the widget keeps it closed
 *   under the answer ("Show the data"). It is sent only to a widget that
 *   claims 'ondemand' in its renders; a page opened before the deploy does
 *   not, and is sent the same read as `figures`, drawn as it always was with
 *   its notes, so it needs no reload.
 */

/**
 * Rebuild one assistant turn from the raw event stream.
 *
 * `onText` is called with each text delta as it arrives — that is the whole
 * reason for streaming, so it happens during the loop rather than after it.
 *
 * Returns { text, blocks, toolUses, stopReason, usage }. `blocks` is the
 * assistant message content to append to the conversation verbatim: thinking
 * blocks are carried through with their signatures, because a turn that
 * drops them and then sends a tool result is a turn the API can reject.
 *
 * `usage` is what the call was billed for and how long it took to start, for
 * the one log line per question (api/ai/mathis.js): counts and times only,
 * never a word of the question or the answer. `opts.now` is the clock
 * (the loop's own, so a test can hold it); firstEventAt and firstTextAt are
 * read from it.
 */
async function collectTurn(stream, onText, opts) {
  const now = opts && typeof opts.now === 'function' ? opts.now : Date.now;
  const started = new Map();   // index -> the content_block from content_block_start
  const textBy  = new Map();   // index -> accumulated text
  const jsonBy  = new Map();   // index -> accumulated partial_json
  const thinkBy = new Map();   // index -> accumulated thinking
  const sigBy   = new Map();   // index -> signature
  let stopReason = null;
  let text = '';
  const usage = newUsage();

  for await (const ev of stream) {
    if (!ev || !ev.type) continue;
    if (usage.firstEventAt == null) usage.firstEventAt = now();
    readUsageEvent(usage, ev);

    if (ev.type === 'content_block_start') {
      started.set(ev.index, ev.content_block || {});
      continue;
    }

    if (ev.type === 'content_block_delta') {
      const d = ev.delta || {};
      if (d.type === 'text_delta' && d.text) {
        if (usage.firstTextAt == null) usage.firstTextAt = now();
        text += d.text;
        textBy.set(ev.index, (textBy.get(ev.index) || '') + d.text);
        if (onText) onText(d.text);
      } else if (d.type === 'input_json_delta') {
        jsonBy.set(ev.index, (jsonBy.get(ev.index) || '') + (d.partial_json || ''));
      } else if (d.type === 'thinking_delta') {
        thinkBy.set(ev.index, (thinkBy.get(ev.index) || '') + (d.thinking || ''));
      } else if (d.type === 'signature_delta') {
        sigBy.set(ev.index, (sigBy.get(ev.index) || '') + (d.signature || ''));
      }
      // Anything else is a delta for a block type this code does not model.
      // Ignored rather than guessed at; the start block is still echoed below.
      continue;
    }

    if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason) {
      stopReason = ev.delta.stop_reason;
      continue;
    }

    if (ev.type === 'message_start' && ev.message && ev.message.stop_reason) {
      stopReason = ev.message.stop_reason;
    }
  }

  const blocks = [];
  const toolUses = [];
  for (const index of [...started.keys()].sort((a, b) => a - b)) {
    const b = started.get(index) || {};
    if (b.type === 'text') {
      blocks.push({ type: 'text', text: textBy.get(index) || b.text || '' });
    } else if (b.type === 'tool_use') {
      const raw = jsonBy.get(index);
      let input = b.input && typeof b.input === 'object' ? b.input : {};
      if (raw) {
        // A truncated turn can leave the JSON half-written. An unparseable
        // input is an empty one, and the handler refuses it — better than
        // guessing at what the model meant to ask for.
        try { input = JSON.parse(raw); } catch { input = {}; }
      }
      const block = { type: 'tool_use', id: b.id, name: b.name, input };
      blocks.push(block);
      toolUses.push(block);
    } else if (b.type === 'thinking') {
      blocks.push({
        type: 'thinking',
        thinking: thinkBy.get(index) || b.thinking || '',
        ...(sigBy.get(index) || b.signature ? { signature: sigBy.get(index) || b.signature } : {}),
      });
    } else if (b.type) {
      // redacted_thinking, and whatever comes next. Echoed unchanged.
      blocks.push(b);
    }
  }

  return { text, blocks, toolUses, stopReason, usage: finishUsage(usage) };
}

/* ── Usage, for the log line ──────────────────────────────────────────────
 * message_start carries the input side (and, on a server-side fallback, the
 * model that ran); every message_delta carries counts that are CUMULATIVE,
 * so a later number replaces an earlier one (as api/lib/model-call.js
 * usageTracker reads them). usage.speed says which speed served the call
 * (fast mode), from either event. A content block of type 'fallback' is the
 * server's record of a switch to another model. Anything missing or garbled
 * is null: a log line never guesses. */
function newUsage() {
  return { model: null, input: null, output: null, cacheRead: null, cacheWrite: null, speed: null,
    fallbacks: [], iterations: null, firstEventAt: null, firstTextAt: null };
}
const count = v => (Number.isFinite(Number(v)) && v !== null && v !== '' && typeof v !== 'boolean' ? Number(v) : null);
function keepCounts(u, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const pairs = [['input', 'input_tokens'], ['output', 'output_tokens'],
    ['cacheRead', 'cache_read_input_tokens'], ['cacheWrite', 'cache_creation_input_tokens']];
  for (const [k, f] of pairs) { const n = count(raw[f]); if (n != null) u[k] = n; }
  if (typeof raw.speed === 'string' && raw.speed) u.speed = raw.speed.slice(0, 20);
  if (Array.isArray(raw.iterations)) u.iterations = raw.iterations.length;
}
function readUsageEvent(u, ev) {
  try {
    if (ev.type === 'message_start' && ev.message && typeof ev.message === 'object') {
      if (typeof ev.message.model === 'string') u.model = ev.message.model.slice(0, 60);
      keepCounts(u, ev.message.usage);
    } else if (ev.type === 'message_delta') {
      keepCounts(u, ev.usage);
    } else if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'fallback') {
      const b = ev.content_block;
      const m = x => (x && typeof x.model === 'string' ? x.model.slice(0, 60) : null);
      u.fallbacks.push({ from: m(b.from), to: m(b.to) });
    }
  } catch (_) { /* a usage figure is never worth a lost answer */ }
}
function finishUsage(u) {
  return { ...u, fallbacks: u.fallbacks.slice(0, 4) };
}

/**
 * Server-sent events. Opened only once the request is committed to calling the
 * model: once these headers are out there is no status code left to send, so
 * every guard has to have run and answered normally before this is created.
 */
function sseSink(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    // Proxies that buffer would hold every event until the response ended,
    // which is the same as not streaming while costing the complexity of it.
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  let open = true;
  const send = (event, data) => {
    if (!open) return;
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
    catch { open = false; }
  };
  return {
    sse: true,
    step:    label  => send('step', { label }),
    text:    chunk  => send('text', { text: chunk }),
    figures: digest => send('figures', digest),
    lookup:  digest => send('lookup', digest),
    onDemand: digest => send('ondemand', digest),
    // A change card (api/lib/mathis-actions): built and filtered on the
    // server, drawn by a widget that claimed 'action'. Never sent to one that
    // did not: such a widget is never offered the tools that make one.
    proposal: card  => send('proposal', card),
    // A made document's draft (api/lib/doc-make.js): sent only to a console
    // that claimed 'make', the only one ever offered the tool.
    made:    info   => send('made', info),
    // Part 1a: the chat the question went into, before any words (older
    // widgets ignore an event they do not know), so a page whose connection
    // breaks part-way can find the stored answer instead of asking again.
    turn:    info   => send('turn', info),
    error:   msg    => { send('error', { error: msg }); open = false; try { res.end(); } catch {} },
    done:    payload => { send('done', payload); open = false; try { res.end(); } catch {} },
  };
}

/** The same pipeline, buffered into one JSON body. */
function jsonSink(res) {
  const steps = [], digests = [], lookups = [], onDemand = [], proposals = [], made = [];
  let text = '';
  return {
    sse: false,
    step:    label  => { steps.push(label); },
    text:    chunk  => { text += chunk; },
    figures: digest => { digests.push(digest); },
    lookup:  digest => { lookups.push(digest); },
    onDemand: digest => { onDemand.push(digest); },
    proposal: card  => { proposals.push(card); },
    made:    info   => { made.push(info); },
    // One body: the chat's id comes with the answer (done), as always.
    turn:    () => {},
    error:   (msg, status) => res.status(status || 502).json({ error: msg }),
    done:    payload => res.status(200).json({
      ok: true,
      answer: text,
      steps,
      digests,
      // The first digest under its old name, so a client written against the
      // single-digest response keeps working. An answer's, never a lookup's.
      digest: digests[0] || null,
      // Reads made only to find something: not drawn by any widget that
      // knows the difference, and invisible to one that does not.
      lookups,
      // Reads the answer was built from that the user did not ask to see:
      // only on a turn that made one, and never in digests or digest, so an
      // older widget's retry draws nothing for them.
      ...(onDemand.length ? { onDemand } : {}),
      // Change cards made this turn (the SSE path's `proposal` events), for
      // the widget's JSON retry. Empty on every turn that made none.
      proposals,
      // Drafts made this turn (the SSE path's `made` events): only on a turn
      // that made one, so every other answer's body is as it was.
      ...(made.length ? { made } : {}),
      ...payload,
    }),
  };
}

module.exports = { collectTurn, sseSink, jsonSink, newUsage };
