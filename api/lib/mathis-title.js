'use strict';
/**
 * A chat's automatic title (part 2): a few plain words, made once, when a
 * question starts a new chat, by one small model call that runs beside the
 * answer.
 *
 * What it is given is the person's first question and nothing else: the
 * `[Attached: …]` lines are taken out, and no answer, attachment, figure or
 * earlier turn is ever sent. The title that comes back must pass the
 * no-figures check (./mathis-words.js) and is cut to TITLE_CHARS; if it
 * fails either way, the call fails, or it takes longer than LIMITS.ms, there
 * is no title and the list shows the question itself (titleOf), as it did
 * before titles.
 *
 * A plain messages.create with no fallback option (the answer's own stream
 * has fallbacks; a title is not worth a second model), no retries, and its
 * own time limit. Made only on the live site (titlesHere): a preview saves
 * nothing new to the live database, and a local run spends no model call.
 */

const words = require('./mathis-words');

const TITLE_MODEL = 'claude-haiku-5-5';
const TITLE_CHARS = 60;
// A title the person gives it (Rename) may be longer than one Mathis makes.
const RENAME_CHARS = 80;
// Tests lower it; nothing else should.
const LIMITS = { ms: 2000, maxTokens: 24, questionChars: 2000 };

const SYSTEM = [
  'You name chats. Reply with a title of two to six plain words for the chat that starts with the question the user sends.',
  'No numbers, number words, dates, days, money, pay, prices, costs, rates or figure names.',
  'No quotes, no punctuation at the end, nothing but the title.',
].join(' ');

const ATTACHED = /^\s*\[Attached: .*\]\s*$/;

/** Made here: the live site only (a preview or a local run makes none). */
function titlesHere() {
  return process.env.VERCEL_ENV === 'production';
}

/** The first question as the title call may see it: its own words, no attachment lines. */
function questionOnly(question) {
  const lines = String(question == null ? '' : question).split('\n').filter(l => !ATTACHED.test(l));
  return lines.join('\n').trim().slice(0, LIMITS.questionChars);
}

/**
 * A model's reply made into a title, or null: one line, no quotes or
 * markdown, spaces folded, no full stop, at most TITLE_CHARS (cut at a word
 * where it can be), and passing the no-figures check.
 */
function cleanTitle(raw) {
  let t = String(raw == null ? '' : raw).split('\n').map(s => s.trim()).find(Boolean) || '';
  t = t.replace(/^(?:title\s*:\s*)/i, '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[*_`#>]+/g, '')
    .replace(/^["'\u201c\u2018]+|["'\u201d\u2019]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?:;,]+$/, '')
    .trim();
  if (!t) return null;
  if (t.length > TITLE_CHARS) {
    const cut = t.slice(0, TITLE_CHARS);
    const sp = cut.lastIndexOf(' ');
    t = (sp >= TITLE_CHARS / 2 ? cut.slice(0, sp) : cut).trim();
  }
  return t && words.passes(t) ? t : null;
}

/**
 * The title for a chat whose first question this is, or null. Never throws;
 * resolves within LIMITS.ms whatever the model does.
 */
function autoTitle(client, question) {
  const q = questionOnly(question);
  if (!q || !client || !client.messages || typeof client.messages.create !== 'function') return Promise.resolve(null);
  let timer = null;
  const abort = typeof AbortController === 'function' ? new AbortController() : null;
  const late = new Promise(resolve => {
    timer = setTimeout(() => { if (abort) abort.abort(); resolve(null); }, LIMITS.ms);
  });
  let call;
  try {
    call = Promise.resolve(client.messages.create({
      model: TITLE_MODEL,
      max_tokens: LIMITS.maxTokens,
      system: SYSTEM,
      messages: [{ role: 'user', content: q }],
    }, Object.assign({ maxRetries: 0, timeout: LIMITS.ms }, abort ? { signal: abort.signal } : {})));
  } catch (err) {
    call = Promise.reject(err);
  }
  const made = call.then(r => {
    const text = r && Array.isArray(r.content)
      ? r.content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('')
      : '';
    return cleanTitle(text);
  }).catch(err => {
    if (!(abort && abort.signal.aborted)) console.error('[mathis-title] no title:', err && err.message);
    return null;
  });
  return Promise.race([made, late]).finally(() => clearTimeout(timer));
}

/**
 * A title the person typed (Rename), checked: spaces folded, control
 * characters taken out, 1 to RENAME_CHARS characters, and passing the
 * no-figures check. → { title } or { error, refused? } (refused: the spans
 * the page underlines, indexed into `typed`, the text as folded here).
 */
function renameTitle(raw) {
  if (typeof raw !== 'string') return { error: 'Type a title.' };
  const typed = raw.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!typed) return { error: 'Type a title.' };
  if (typed.length > RENAME_CHARS) return { error: `A title is at most ${RENAME_CHARS} characters.` };
  const c = words.check(typed);
  if (!c.ok) return { error: words.refusedLine(c.kinds, 'A title'), refused: c.refused.map(s => ({ start: s.start, end: s.end, text: s.text, kind: s.kind })), typed };
  return { title: typed };
}

module.exports = { TITLE_MODEL, TITLE_CHARS, RENAME_CHARS, LIMITS, SYSTEM, titlesHere, questionOnly, cleanTitle, autoTitle, renameTitle };
