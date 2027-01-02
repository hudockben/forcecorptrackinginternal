#!/usr/bin/env node
'use strict';
/**
 * Sharing a conversation on the Mathis page (mathis.html, the widget's m24),
 * in a real browser: sharing plan PR 5.
 *
 * Run: node scripts/test-mathis-share-page.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      SHOTS=<folder> also saves preview pictures there, each marked as
 *      stand-in data on the picture and in its name.
 *      ONLY=<words> runs the sections whose names hold those words.
 *
 * What it holds the page to (PLAN-share §8.3, the lane's tests table):
 *   - the chats column: Pinned (own, then shared), the days, Shared with me; a muted
 *     "Shared" on own shared rows, "from <username>" and a green "New" on
 *     shared ones; the empty line; the map handed only own conversations,
 *     in the server's order;
 *   - Share in the bar, only for an own conversation with an answer, only
 *     where the server shares AND the widget has openShared;
 *   - the share form: who can read it from the server's targets (the
 *     company only for a company admin), people beside a division, the
 *     people search from 3 letters, the help text, the old-answers line,
 *     only the changes sent with shareId/version, turns with Share and
 *     Share the rest, a 409 opening the conversation again, a 403 in the
 *     server's words, Stop sharing red behind its own confirm;
 *   - two tabs: a turn asked in one, Share the rest in the other is
 *     refused and the conversation reopens with that turn on screen;
 *   - the divider: after sharedThrough, above the first with
 *     sharedBeforeWindow, none when everything is shared; an older widget
 *     given the option opens the conversation without it;
 *   - the shared view: read-only, the exact notes, nothing to press under
 *     it, an XSS canary that never runs, seen posted once with its endId;
 *     read again on coming back to the tab and on the 10-minute poll;
 *   - Remove from my list asks first, and Cancel sends nothing;
 *   - the badge from the list, the count and a done frame;
 *   - old copies both ways; a phone; no purple anywhere;
 *   - the bar at its fullest from 320 px up (Share, Changes, the synced dot,
 *     History's count, and the Library's green dot on its corner): nothing
 *     past the screen's edge, nothing on two lines, and neither the dot nor
 *     the count reaching into the next button;
 *   - a follow-up (sharing plan PR 6): under a shared view whose answer
 *     says followUp the prompt is on with the hint, the question goes with
 *     seedFrom and no threadId, so it starts a new conversation and never
 *     writes to the one open before; the next question goes to the new one;
 *     reopened, it links back to the shared one ("Follows a shared
 *     conversation · Open it"); without followUp the prompt stays paused.
 *
 * Harness: a stub server serving the repository's own page, widget and map,
 * answering /api/ai/mathis-module per the sharing contract (S4) with
 * invented conversations and invented "sh-" usernames (nothing here is
 * DataWatch data), and /api/ai/mathis with a stand-in answer. It runs
 * against whatever files sit beside it: copied into a worktree of an older
 * commit, it runs against that commit's page and widget.
 */
const path = require('path');
const http = require('http');
const fs   = require('fs');
const { execFileSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const src = f => fs.readFileSync(path.join(ROOT, f));

// The page and widget as they were before this, for an open tab that has
// not reloaded since: main's e62aa17b, whose mathis.html and mathis.js are
// exactly those sharing PR 4 left (a commit every clone of main has).
const BEFORE = 'e62aa17b534051d77e3f6796b50dbe0d583dccc3';
function gitShow(spec) {
  try { return execFileSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 }); }
  catch { return null; }
}
// The page and widget from before follow-ups (sharing PR 5), for a tab
// still open on them: the newest commit in this history whose widget shows
// a shared conversation but knows no follow-up. Found by what the files
// hold, not by an id, so it is the same after a rebase or a merge.
function beforeFollowUps() {
  let log = '';
  try { log = execFileSync('git', ['log', '--format=%H', '-n', '40', 'HEAD', '--', 'mathis.js'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { return null; }
  for (const c of log.split('\n').filter(Boolean)) {
    const w = gitShow(c + ':mathis.js');
    if (w && /openShared/.test(w) && !/seedFrom/.test(w)) return c;
  }
  return null;
}

// ── The server's words (api/lib/mathis-share.js SHARE_WORDS) ───────────────
const NOT_AVAILABLE = 'This conversation isn\'t available.';
const STALE = 'This changed in another tab — reopen it.';
const NO_DIVISION = 'You can\'t share with that division at that level. Choose who can read it again.';
const HELP = 'Each person sees a question and its answer only if their own access covers it, and nothing after the first one it doesn\'t. '
  + 'A question and its answer are hidden from people who don\'t hold a division the answer used or names. Later questions aren\'t shared until you share again.';
const OLD_LINE = 'Answers from before Mathis kept track of what it read aren\'t shown to anyone else.';
const CUT_NOTE = 'The rest of this conversation isn\'t shown to you.';
const WHY = 'Each person sees a shared conversation up to the first answer that used something their own access doesn\'t open, or that '
  + 'Mathis gave before it kept track of what it read. Later answers can repeat earlier ones, so nothing after that point is shown.';
const HIDE_ASK = 'Remove this from your list? It comes back only if the owner picks you by name again.';
const EMPTY = 'Nothing yet. Questions you ask here are kept so you can come back to them — only you can see them unless you share one.';
const HOSTILE = '<img src=x onerror="window.__pwned=1">Sample <b>bold</b> answer';

// ── Stand-in people and conversations (all invented) ────────────────────────
const ME = 'sh-owner';
const PEOPLE = [
  { id: 501, name: 'sh-alex' }, { id: 502, name: 'sh-blake' }, { id: 503, name: 'sh-casey' },
  { id: 504, name: 'sh-drew' }, { id: 505, name: 'sh-ellis' }, { id: 506, name: 'sh-alder' },
];
const day = d => new Date(Date.UTC(2026, 11, d, 15, 0)).toISOString();
// An own conversation: `turns` tracked turns after `old` untracked ones.
function conv(id, title, d, turns, o = {}) {
  const msgs = [];
  let mid = id * 100;
  const old = o.old || 0;
  for (let i = 1; i <= old + turns; i++) {
    const turnNo = i > old ? i - old : null;
    msgs.push({ id: ++mid, role: 'user', content: i === 1 ? title : 'Follow-up ' + i + ' on ' + id, turnNo });
    msgs.push({ id: ++mid, role: 'assistant', content: 'Stand-in answer ' + id + '.' + i + ' — invented, not read from DataWatch.', turnNo });
  }
  const t = { id, title, updatedAt: day(d), pinned: Boolean(o.pinned), turns, msgs, window: o.window || 0, share: null };
  if (o.share) {
    const through = o.share.throughTurn;
    const inRange = msgs.filter(m => m.turnNo != null && m.turnNo <= through);
    t.share = Object.assign({ division: null, minLevel: 'basic', people: [] }, o.share,
      { throughMessageId: inRange.length ? inRange[inRange.length - 1].id : 0 });
  }
  return t;
}
function freshOwn() {
  return [
    conv(208, 'Crew hours on Field 2', 16, 2, { pinned: true }),
    // Shared with Turf Management and one person, one turn since.
    conv(207, 'Open purchase orders this month', 15, 3, { share: { shareId: 71, version: 1, visibility: 'division', division: 'turf',
      minLevel: 'basic', people: [{ id: 501, name: 'sh-alex' }], throughTurn: 2 } }),
    // Shared with one person, nothing since.
    conv(206, 'Jobs starting in January', 14, 1, { share: { shareId: 72, version: 4, visibility: 'people', people: [{ id: 502, name: 'sh-blake' }],
      throughTurn: 1 } }),
    // One answer from before Mathis kept track of what it read.
    conv(205, 'Stone deliveries by week', 13, 2, { old: 1 }),
    conv(204, 'Equipment hours last month', 12, 1),
    // Shared up to a turn older than the messages GET ?id returns.
    conv(203, 'Long look at haul tickets', 11, 3, { window: 2, share: { shareId: 73, version: 2, visibility: 'people',
      people: [{ id: 503, name: 'sh-casey' }], throughTurn: 1 } }),
  ];
}
function freshTheirs() {
  return [
    { id: 301, owner: 'sh-morgan', title: 'Production by cost code', sharedAt: day(16), pinned: true, isNew: false, named: true,
      messages: [{ id: 3001, role: 'user', content: 'Production by cost code' }, { id: 3002, role: 'assistant', content: 'Stand-in rates, invented.' }],
      cut: false, endId: 3002 },
    // Shared with a division AND by name: New, and counted.
    { id: 302, owner: 'sh-riley', title: 'Schedule slips this week', sharedAt: day(15), pinned: false, isNew: true, named: true,
      messages: [{ id: 3101, role: 'user', content: 'Schedule slips this week' }, { id: 3102, role: 'assistant', content: HOSTILE },
        { id: 3103, role: 'user', content: 'And the week after?' }, { id: 3104, role: 'assistant', content: 'Stand-in second answer, invented.' }],
      cut: true, endId: 3104 },
    // Shared with a division only: New, not counted.
    { id: 303, owner: 'sh-quinn', title: 'Vendors by value ordered', sharedAt: day(14), pinned: false, isNew: true, named: false,
      messages: [{ id: 3201, role: 'user', content: 'Vendors by value ordered' }, { id: 3202, role: 'assistant', content: 'Stand-in vendors, invented.' }],
      cut: false, endId: 3202, truncated: true },
  ];
}
const TARGETS = [
  { visibility: 'division', division: 'turf', name: 'Turf Management', maxLevel: 'full' },
  { visibility: 'division', division: 'paving', name: 'Paving', maxLevel: 'basic' },
];
const COMPANY = { visibility: 'company', division: null, name: 'Everyone in the company', maxLevel: 'full' };

// ── Colours ─────────────────────────────────────────────────────────────────
const rgb = c => (String(c).match(/[\d.]+/g) || []).map(Number);
function purple(c) {
  const m = rgb(c);
  if (m.length < 3 || (m.length > 3 && m[3] === 0)) return false;
  const [r, g, b] = m.map(v => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d < 0.12) return false;
  let h;
  if (max === r) h = ((g - b) / d) % 6; else if (max === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  return h >= 250 && h <= 330;
}
const GREEN = 'rgb(21, 128, 61)';

// ── The stub server ─────────────────────────────────────────────────────────
function startStub() {
  const S = { own: freshOwn(), theirs: freshTheirs(), calls: [], asks: [], lib: [], nextThread: 220, nextShare: 90, gone: new Set() };
  const OLD_PAGE = gitShow(BEFORE + ':mathis.html');
  const OLD_WIDGET = gitShow(BEFORE + ':mathis.js');
  S.oldAvailable = Boolean(OLD_PAGE && OLD_WIDGET && !/openShared/.test(OLD_WIDGET));
  const S5 = beforeFollowUps();
  const S5_PAGE = S5 && gitShow(S5 + ':mathis.html'), S5_WIDGET = S5 && gitShow(S5 + ':mathis.js');
  S.s5Available = Boolean(S5_PAGE && S5_WIDGET);
  S.s5 = S5;
  const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const file = (res, body, type) => { res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
  const readBody = req => new Promise(r => { let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { try { r(JSON.parse(raw)); } catch { r(null); } }); });
  const inRange = (sh, m) => (m.turnNo != null ? m.turnNo <= sh.throughTurn : m.id <= sh.throughMessageId);
  const shareOf = t => ({ shareId: t.share.shareId, version: t.share.version, visibility: t.share.visibility, division: t.share.division || null,
    minLevel: t.share.minLevel, people: t.share.people.map(p => ({ id: p.id, name: p.name })) });
  const hasUnshared = t => t.turns > t.share.throughTurn || t.msgs.some(m => !inRange(t.share, m));
  const questions = t => t.msgs.filter(m => m.role === 'user').length;
  const unseen = () => S.theirs.filter(r => r.isNew && r.named).length;
  const own = id => S.own.find(t => t.id === id);
  const listed = () => {
    const out = { threads: S.own.slice().sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).map(t => {
      const o = { id: t.id, title: t.title, questions: questions(t), updatedAt: t.updatedAt, pinned: t.pinned };
      if (t.share && !S.oldServer) o.share = Object.assign(shareOf(t), { hasUnshared: hasUnshared(t) });
      return o;
    }) };
    if (!S.oldServer) {
      out.sharedWithMe = S.theirs.filter(r => !S.gone.has(r.id)).map(r => ({ id: r.id, title: r.title, owner: r.owner, sharedAt: r.sharedAt, pinned: r.pinned, isNew: r.isNew }));
      out.sharedUnseen = S.listUnseen != null ? S.listUnseen : unseen();
    }
    return out;
  };
  function threadView(t) {
    const all = t.msgs;
    const win = t.window ? all.slice(-t.window) : all;
    const out = {
      thread: { id: t.id, division: 'all', createdAt: t.updatedAt, updatedAt: t.updatedAt },
      messages: win.map(m => ({ role: m.role, content: m.content, createdAt: t.updatedAt })),
      olderNotShown: win.length < all.length,
    };
    if (S.oldServer || S.noTurns) return out;
    out.turns = t.turns;
    // A follow-up (PR 6) links back while the shared one can be opened.
    if (t.seedFrom && S.theirs.some(r => r.id === t.seedFrom && !S.gone.has(r.id))) out.seed = { id: t.seedFrom };
    if (t.share) {
      let last = -1;
      win.forEach((m, i) => { if (inRange(t.share, m)) last = i; });
      out.share = Object.assign(shareOf(t), {
        sharedThrough: last >= 0 ? last : null,
        sharedBeforeWindow: last < 0 && win.length < all.length,
        hasUnshared: hasUnshared(t),
      });
      out.pinned = t.pinned;
    }
    return out;
  }
  function sharedView(r) {
    return Object.assign({ thread: { id: r.id, title: r.title, owner: r.owner, sharedAt: r.sharedAt },
      messages: r.messages.map(m => ({ role: m.role, content: m.content, createdAt: r.sharedAt })),
      cut: r.cut, pinned: r.pinned, endId: r.endId }, r.truncated ? { truncated: true } : {}, S.followUp ? { followUp: true } : {});
  }
  const people = ids => ids.map(id => PEOPLE.find(p => p.id === id)).filter(Boolean);

  async function module_(req, res, sp) {
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    S.calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization || '' });
    if (sp.get('catalog')) return json(res, 200, {
      fieldOnly: false,
      divisions: [{ division: 'turf', name: 'Turf Management', level: 'full', means: 'stand-in', narrows: true }],
      datasets: [{ key: 'jobs', label: 'Jobs', bestTier: 'full' }],
    });
    if (sp.get('pulse')) return json(res, 200, { asOf: new Date().toISOString(), divisions: [] });
    if (sp.get('shareTargets')) {
      // companyTarget: a company target in the list without canShareCompany
      // (the page offers the company only where the server says it may).
      return json(res, 200, { targets: TARGETS.concat(S.companyAdmin || S.companyTarget ? [COMPANY] : []), canShareCompany: Boolean(S.companyAdmin), sharing: true });
    }
    if (sp.get('people')) {
      const q = String(sp.get('q') || '').trim().toLowerCase();
      if (q.length < 3) return json(res, 400, { error: 'Type at least 3 letters of a name.' });
      return json(res, 200, { people: PEOPLE.filter(p => p.name.toLowerCase().includes(q)) });
    }
    if (sp.get('shared') === 'count') {
      if (S.countFails) return json(res, 503, { error: 'Could not read that just now.' });
      return json(res, 200, { conversations: S.countIs != null ? S.countIs : unseen() });
    }
    if (sp.get('shared')) {
      const r = S.theirs.find(x => x.id === Number(sp.get('shared')));
      if (!r || S.gone.has(r.id)) return json(res, 404, { error: NOT_AVAILABLE });
      return json(res, 200, sharedView(r));
    }
    const id = Number(sp.get('id'));
    if (req.method === 'DELETE') {
      if (!own(id)) return json(res, 404, { error: 'Conversation not found.' });
      S.own = S.own.filter(t => t.id !== id);
      return json(res, 200, { ok: true, id });
    }
    if (req.method === 'POST') {
      const b = body || {};
      const a = b.action;
      if (a === 'pin' || a === 'unpin') {
        const t = own(b.id) || S.theirs.find(x => x.id === b.id);
        if (!t) return json(res, 404, { error: NOT_AVAILABLE });
        t.pinned = a === 'pin';
        return json(res, 200, { ok: true, id: t.id, pinned: t.pinned });
      }
      if (a === 'hide' || a === 'seen') {
        const r = S.theirs.find(x => x.id === b.id);
        if (!r || S.gone.has(r.id)) return json(res, 404, { error: NOT_AVAILABLE });
        if (a === 'hide') { S.theirs = S.theirs.filter(x => x !== r); return json(res, 200, { ok: true, id: r.id, hidden: true, pinned: false }); }
        r.isNew = false;
        return json(res, 200, { ok: true, id: r.id, seenThrough: b.endId });
      }
      const t = own(b.id);
      if (!t) return json(res, 404, { error: NOT_AVAILABLE });
      if (S.refuse && a !== 'unshare') return json(res, S.refuse.status, { error: S.refuse.error });
      if (a === 'share') {
        if (t.share || b.turns !== t.turns) return json(res, 409, { error: STALE });
        const last = t.msgs[t.msgs.length - 1];
        t.share = { shareId: ++S.nextShare, version: 1, visibility: b.visibility, division: b.division || null,
          minLevel: b.minLevel || 'basic', people: people(b.addPeople || []), throughTurn: t.turns, throughMessageId: last ? last.id : 0 };
        return json(res, 200, { ok: true, id: t.id, share: shareOf(t) });
      }
      if (!t.share || b.shareId !== t.share.shareId || b.version !== t.share.version) {
        if (a === 'unshare') { t.share = null; return json(res, 200, { ok: true, id: t.id, shared: false }); }
        return json(res, 409, { error: STALE });
      }
      if (a === 'update') {
        if (b.visibility) { t.share.visibility = b.visibility; t.share.division = b.visibility === 'division' ? b.division : null; }
        if (b.minLevel) t.share.minLevel = b.minLevel;
        const rm = new Set(b.removePeople || []);
        t.share.people = t.share.people.filter(p => !rm.has(p.id)).concat(people(b.addPeople || []));
        t.share.version++;
        return json(res, 200, { ok: true, id: t.id, share: shareOf(t) });
      }
      if (a === 'advance') {
        if (b.turns !== t.turns) return json(res, 409, { error: STALE });
        t.share.throughTurn = t.turns;
        t.share.throughMessageId = t.msgs[t.msgs.length - 1].id;
        t.share.version++;
        return json(res, 200, { ok: true, id: t.id, share: shareOf(t) });
      }
      if (a === 'unshare') { t.share = null; return json(res, 200, { ok: true, id: t.id, shared: false }); }
      return json(res, 400, { error: 'Unknown action.' });
    }
    if (id) {
      const t = own(id);
      if (!t) return json(res, 404, { error: 'Conversation not found.' });
      return json(res, 200, threadView(t));
    }
    if (S.listFails) return json(res, 503, { error: 'Could not read your conversations just now.' });
    return json(res, 200, listed());
  }

  // A stand-in answer: one more turn on the conversation it was asked in,
  // or a new conversation.
  async function answer(req, res) {
    const b = (await readBody(req)) || {};
    S.asks.push(b);
    // A follow-up (PR 6) is always a new conversation, as the server says.
    if (b.seedFrom != null && b.threadId) return json(res, 400, { error: 'A follow-up starts a new conversation.' });
    // …refused with the one 404 when the shared one cannot be opened now,
    // on its first turn or a later one, before anything is made.
    const openable = sid => S.theirs.some(r => r.id === Number(sid) && !S.gone.has(r.id));
    if (b.seedFrom != null && !openable(b.seedFrom)) return json(res, 404, { error: NOT_AVAILABLE });
    let t = b.threadId ? own(Number(b.threadId)) : null;
    if (t && t.seedFrom && !openable(t.seedFrom)) return json(res, 404, { error: NOT_AVAILABLE });
    if (!t) {
      t = conv(S.nextThread++, String(b.message || 'Stand-in question'), 17, 0);
      if (b.seedFrom != null) t.seedFrom = Number(b.seedFrom);
      S.own.push(t);
    }
    t.turns++;
    let mid = t.msgs.length ? t.msgs[t.msgs.length - 1].id : t.id * 100;
    const text = 'Stand-in answer to "' + String(b.message || '') + '" — invented.';
    t.msgs.push({ id: ++mid, role: 'user', content: String(b.message || ''), turnNo: t.turns });
    t.msgs.push({ id: ++mid, role: 'assistant', content: text, turnNo: t.turns });
    t.updatedAt = new Date().toISOString();
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    const send = (e, d) => res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
    send('step', { label: 'Reading stand-in records' });
    setTimeout(() => send('text', { text }), 60);
    setTimeout(() => {
      const done = { threadId: t.id, turnsRemaining: null };
      if (S.doneUnseen != null) done.sharedUnseen = S.doneUnseen;
      send('done', done);
      res.end();
    }, 140);
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (p === '/api/ai/mathis-module') return module_(req, res, u.searchParams);
    if (p === '/api/ai/mathis' && req.method === 'POST') return answer(req, res);
    if (p === '/api/ai/mathis-library') {
      S.lib.push({ method: req.method, url: req.url });
      if (S.library && req.method === 'GET' && u.searchParams.get('probe')) return json(res, 200, { library: true });
      // Shared with me (docs8 F2): files tagged on this login, none opened yet
      // (taggedUnseen), for the green dot on the Library button.
      if (S.taggedUnseen != null && req.method === 'GET' && u.searchParams.get('tagged') === 'count') return json(res, 200, { unseen: S.taggedUnseen });
      if (S.taggedUnseen != null && req.method === 'GET' && u.searchParams.get('tagged') === '1') return json(res, 200, { tagged: [], unseen: S.taggedUnseen });
      return json(res, 403, { error: 'No library for this login.' });
    }
    if (p === '/mathis.html') return file(res, S.page === 'old' ? OLD_PAGE : S.page === 's5' ? S5_PAGE : src('mathis.html'), 'text/html; charset=utf-8');
    if (p === '/mathis.js') return file(res, S.widget === 'old' ? OLD_WIDGET : S.widget === 's5' ? S5_WIDGET : src('mathis.js'), 'text/javascript; charset=utf-8');
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, S, base: 'http://127.0.0.1:' + server.address().port })));
}
module.exports = { startStub, freshOwn, freshTheirs, PEOPLE, ME };

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  main(chromium).catch(e => { console.error(e); process.exit(1); });
}

async function main(chromium) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
  };
  const { server, S, base } = await startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const EXPECTED = /Failed to load resource: the server responded with a status of (400|403|404|405|409|503)/;

  function reset(o = {}) {
    S.own = freshOwn();
    S.theirs = freshTheirs();
    if (o.setup) o.setup(S);
    S.calls = []; S.asks = [];
    S.oldServer = Boolean(o.oldServer);
    S.companyAdmin = Boolean(o.companyAdmin);
    S.page = o.page || 'now';
    S.widget = o.widget || 'now';
    S.gone = new Set();
    S.refuse = null; S.noTurns = false; S.listFails = false;
    S.countFails = false; S.countIs = null; S.listUnseen = null; S.doneUnseen = null;
    S.library = Boolean(o.library); S.companyTarget = Boolean(o.companyTarget); S.lib = [];
    S.taggedUnseen = o.taggedUnseen == null ? null : o.taggedUnseen;
    S.followUp = Boolean(o.followUp);
  }
  async function tab(o = {}) {
    const ctx = o.ctx || await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1280, height: 900 }, deviceScaleFactor: 1 },
      o.phone ? { isMobile: true, hasTouch: true } : {}));
    const p = await ctx.newPage();
    p.setDefaultTimeout(5000);
    p.errors = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.on('dialog', d => { p.dialogs = (p.dialogs || []).concat(d.message()); d.accept().catch(() => {}); });
    if (o.clock) await p.clock.install();
    // admin: a division admin, whose bar has Changes as well.
    await p.addInitScript(([user, admin]) => {
      localStorage.setItem('fct_token', 'stand-in-token');
      localStorage.setItem('fct_user', JSON.stringify(admin ? { username: user, divisionRoles: { turf: 'admin' } } : { username: user }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    }, [ME, Boolean(o.admin)]);
    await p.goto(base + '/mathis.html');
    await p.waitForFunction(() => window.Mathis && typeof window.Mathis.threadId === 'function'
      && document.querySelector('#mathis-module #mathis-panel'), null, { timeout: 8000 });
    // The list has answered.
    await p.waitForFunction(() => document.querySelectorAll('#threads > li').length > 0, null, { timeout: 5000 }).catch(() => {});
    await p.waitForTimeout(150);
    return p;
  }
  async function open(o = {}) { reset(o); return tab(o); }
  const close = p => p.context().close();
  const shown = (p, sel) => p.evaluate(s => { const e = document.querySelector(s); return Boolean(e && !e.hidden && e.getClientRects().length); }, sel);
  const ids = (p, sel) => p.$$eval(sel + ' > li[data-id]', lis => lis.map(li => Number(li.dataset.id || 0)));
  const posts = () => S.calls.filter(c => c.method === 'POST').map(c => c.body);
  const reads = re => S.calls.filter(c => c.method === 'GET' && re.test(c.url));
  const logText = p => p.evaluate(() => (document.getElementById('mathis-log') || {}).textContent || '');
  async function until(p, fn, ms = 3000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await fn()) return true; await p.waitForTimeout(25); }
    return Boolean(await fn());
  }
  // The chats: a column always shown from 900 px wide; under that a drawer
  // behind the bar's menu button (the page from before: History).
  const menuShown = p => p.evaluate(() => { const b = document.getElementById('openHistory'); return Boolean(b && b.getClientRects().length && getComputedStyle(b).display !== 'none'); });
  async function drawer(p) {
    if (!(await menuShown(p))) return;
    await p.click('#openHistory');
    await p.waitForFunction(() => document.body.classList.contains('history'), null, { timeout: 3000 });
    await p.waitForTimeout(250);
  }
  async function closeDrawer(p) {
    if (await p.evaluate(() => document.body.classList.contains('history'))) { await p.click('#closeHistory'); await p.waitForTimeout(250); }
  }
  async function openOwn(p, id) {
    if (!(await p.evaluate(() => document.body.classList.contains('history')))) await drawer(p);
    await p.click(`#threadLists li[data-id="${id}"] .t-open`);
    await p.waitForFunction(i => window.Mathis.threadId() === i && !document.body.classList.contains('history'), id, { timeout: 4000 });
    await p.waitForTimeout(100);
  }
  async function openTheirs(p, id) {
    if (!(await p.evaluate(() => document.body.classList.contains('history')))) await drawer(p);
    await p.click(`#threadLists li[data-id="${id}"] .t-open`);
    await p.waitForFunction(i => window.Mathis.sharedId && window.Mathis.sharedId() === i, id, { timeout: 4000 });
    await p.waitForTimeout(150);
  }
  async function shareForm(p) {
    await p.click('#shareThread');
    await p.waitForFunction(() => { const e = document.getElementById('sharePop'); return e && !e.hidden && e.querySelector('.sh-acts'); }, null, { timeout: 4000 });
  }
  async function ask(p, q) {
    const before = S.asks.length;
    await p.click('#mathis-input');
    await p.fill('#mathis-input', q);
    await p.keyboard.press('Enter');
    await until(p, () => S.asks.length > before, 3000);
    await p.waitForFunction(() => window.Mathis && !window.Mathis.busy(), null, { timeout: 8000 });
    await p.waitForTimeout(250);
  }
  const btn = (p, label) => p.locator('#sharePop .sh-acts button', { hasText: new RegExp('^' + label + '$') });
  const formMsg = p => p.evaluate(() => { const m = document.querySelector('#sharePop .sh-msg'); return m ? { t: m.textContent, err: m.classList.contains('err') } : null; });
  async function shot(p, name) {
    if (!SHOTS) return;
    await p.evaluate(() => {
      const b = document.createElement('div');
      b.textContent = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
      b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99;background:#facc15;color:#111;font:700 13px system-ui;text-align:center;padding:6px;letter-spacing:.04em';
      document.body.appendChild(b);
    });
    await p.screenshot({ path: path.join(SHOTS, name + '-stand-in-data.png') });
    await p.evaluate(() => document.body.lastChild.remove());
  }
  // Every colour drawn in the page's own chrome and the conversation.
  const colours = p => p.evaluate(() => {
    const out = [];
    document.querySelectorAll('.bar, .bar *, #drawer, #drawer *, #sharePop, #sharePop *, #mathis-log, #mathis-log *, #mathis-input, #mathis-send').forEach(e => {
      if (!e.getClientRects().length) return;
      const cs = getComputedStyle(e);
      ['color', 'backgroundColor', 'borderTopColor', 'outlineColor'].forEach(k => out.push([e.tagName + '.' + String(e.className || '').slice(0, 30), k, cs[k]]));
    });
    return out;
  });

  const ONLY = (process.env.ONLY || '').split(',').map(x => x.trim()).filter(Boolean);
  async function section(name, fn) {
    if (ONLY.length && !ONLY.some(o => name.includes(o))) return;
    console.log('\n══════════ ' + name + ' ══════════');
    try { await fn(); } catch (e) { ok(name + ' ran to the end', false, (e.stack || e.message).split('\n').slice(0, 5).join(' | ')); }
  }

  // ── 0. The fixtures ──────────────────────────────────────────────────────
  await section('fixtures: invented sh- usernames only', async () => {
    const names = [ME].concat(PEOPLE.map(x => x.name), freshTheirs().map(r => r.owner),
      ...freshOwn().filter(t => t.share).map(t => t.share.people.map(x => x.name)));
    ok('every username in this suite\'s people, owners and shares is an invented sh- one', names.length > 8 && names.every(n => /^sh-[a-z]+$/.test(n)),
      JSON.stringify(names.filter(n => !/^sh-[a-z]+$/.test(n))));
  });

  // ── 1. The drawer ────────────────────────────────────────────────────────
  await section('the chats column: Pinned, the days, Shared with me', async () => {
    const p = await open();
    await drawer(p);
    ok('Pinned: own pinned first, then shared pinned', JSON.stringify(await ids(p, '#threadsPinned')) === '[208,301]', JSON.stringify(await ids(p, '#threadsPinned')));
    ok('then the rest of one\'s own under their days, in the server\'s order', JSON.stringify(await ids(p, '#threads')) === '[207,206,205,204,203]'
      && (await p.$$('#threads > li.t-day')).length >= 1, JSON.stringify(await ids(p, '#threads')));
    ok('"Shared with me": the rest shared with this person, in the server\'s order',
      await shown(p, '#threadsSharedHead') && (await p.evaluate(() => document.getElementById('threadsSharedHead').firstChild.textContent)) === 'Shared with me'
        && JSON.stringify(await ids(p, '#threadsShared')) === '[302,303]', JSON.stringify(await ids(p, '#threadsShared')));
    const order = await p.evaluate(() => [document.getElementById('threadsPinnedHead'), document.querySelector('#threads > li.t-day'), document.getElementById('threadsSharedHead')].map(e => e.getBoundingClientRect().top));
    ok('…drawn in that order, top to bottom', order[0] < order[1] && order[1] < order[2], JSON.stringify(order));
    const row = id => p.evaluate(i => {
      const li = document.querySelector(`#threadLists li[data-id="${i}"]`);
      if (!li) return null;
      const tag = li.querySelector('.t-tag'), nw = li.querySelector('.t-new'), del = li.querySelector('.t-del');
      return { tag: tag ? tag.textContent : null, tagColor: tag ? getComputedStyle(tag).color : null, isNew: nw ? nw.textContent : null,
        newColor: nw ? getComputedStyle(nw).color : null, del: del ? del.getAttribute('aria-label') : null, pin: Boolean(li.querySelector('.t-pin')) };
    }, id);
    const r207 = await row(207), r204 = await row(204), r301 = await row(301), r302 = await row(302), r303 = await row(303);
    ok('a muted "Shared" on one\'s own shared conversation', r207 && r207.tag === 'Shared' && r207.tagColor === 'rgb(91, 101, 114)' && !r207.isNew, JSON.stringify(r207));
    ok('…nothing on one not shared', r204 && r204.tag === null, JSON.stringify(r204));
    ok('"from <username>" on a shared one, in Pinned too', r301 && r301.tag === 'from sh-morgan' && r302.tag === 'from sh-riley', JSON.stringify([r301, r302]));
    ok('a small green "New" on the New ones (named or not), none on one already seen',
      r302.isNew === 'New' && r303.isNew === 'New' && r301.isNew === null && r302.newColor === GREEN, JSON.stringify([r302, r303]));
    ok('a shared row\'s × is "Remove from my list"; one\'s own keeps Delete', r302.del === 'Remove from my list' && r207.del === 'Delete this conversation');
    ok('every row has its pin', r302.pin && r207.pin && r301.pin);
    // Pinning a shared one moves it into Pinned, after one's own.
    await p.hover('#threadLists li[data-id="303"] .t-open');
    await p.click('#threadLists li[data-id="303"] .t-pin');
    await until(p, async () => JSON.stringify(await ids(p, '#threadsPinned')) === '[208,301,303]');
    ok('pinning a shared one posts pin and moves it into Pinned, after one\'s own',
      JSON.stringify(await ids(p, '#threadsPinned')) === '[208,301,303]' && posts().some(b => b.action === 'pin' && b.id === 303), JSON.stringify(await ids(p, '#threadsPinned')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await shot(p, 'share-drawer-1280');
    await close(p);

    // A long title on a shared row: cut with an ellipsis on its own line,
    // with New (and, under the pointer, the pin) beside it; "from <owner>"
    // under it. The column shows no time on a row (the day headings say it).
    const LONG = 'Sample question about production by cost code across every invented job this week';
    const w = await open({ setup: s => { s.theirs[1].title = LONG; } });
    await drawer(w);
    // Under the pointer, where a mouse shows the row's pin and ×.
    await w.hover('#threadLists li[data-id="302"] .t-open');
    await w.waitForTimeout(60);
    const geo = await w.evaluate(() => {
      const li = document.querySelector('#threadLists li[data-id="302"]');
      if (!li) return null;
      const rect = e => { if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, mid: (r.top + r.bottom) / 2, left: r.left, right: r.right }; };
      const box = sel => rect(li.querySelector(sel));
      const open = li.querySelector('.t-open');
      return { open: box('.t-open'), isNew: box('.t-new'), when: box('.t-when'), pin: box('.t-pin'), tag: box('.t-tag'), li: rect(li),
        cut: open.scrollWidth > open.clientWidth, ellipsis: getComputedStyle(open).textOverflow, text: open.textContent };
    });
    const sameLine = (a, b) => a && b && a.mid > b.top && a.mid < b.bottom;
    ok('a long title on a shared row (' + LONG.length + ' characters) is cut with an ellipsis on the first line',
      geo && geo.text === LONG && geo.cut && geo.ellipsis === 'ellipsis', JSON.stringify(geo));
    ok('…and New and the pin stay on that line, after it',
      geo && sameLine(geo.isNew, geo.open) && sameLine(geo.pin, geo.open)
        && geo.isNew.left >= geo.open.right - 1 && geo.pin.left >= geo.isNew.right - 1, JSON.stringify(geo));
    ok('…with "from <owner>" on line 2, under the title, inside the row',
      geo && geo.tag && geo.tag.top >= geo.open.bottom - 1 && geo.tag.bottom <= geo.li.bottom + 1 && geo.li.bottom - geo.li.top < 80, JSON.stringify(geo));
    ok('no page errors', w.errors.length === 0, w.errors.join(' | '));
    await shot(w, 'share-drawer-long-title-1280');
    // Remove asked on that row: "from <owner>" stays right under the title,
    // and the question comes after it, inside the row.
    await w.hover('#threadLists li[data-id="302"]');
    await w.click('#threadLists li[data-id="302"] .t-del');
    const geo2 = await w.evaluate(() => {
      const li = document.querySelector('#threadLists li[data-id="302"]');
      if (!li) return null;
      const rect = e => { if (!e) return null; const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; };
      return { open: rect(li.querySelector('.t-open')), tag: rect(li.querySelector('.t-tag')), confirm: rect(li.querySelector('.t-confirm')), li: rect(li) };
    });
    ok('…and with Remove asked on it, "from <owner>" stays right under the title, with the question after it, inside the row',
      geo2 && geo2.tag && geo2.confirm && geo2.tag.top >= geo2.open.bottom - 1 && geo2.confirm.top >= geo2.tag.bottom - 1
        && geo2.confirm.bottom <= geo2.li.bottom + 1, JSON.stringify(geo2));
    ok('no page errors', w.errors.length === 0, w.errors.join(' | '));
    await close(w);

    const q = await open({ setup: s => { s.own = []; s.theirs = []; } });
    await drawer(q);
    ok('the empty line says only you can see them unless you share one', (await shown(q, '#threadsEmpty')) && (await q.textContent('#threadsEmpty')) === EMPTY,
      await q.textContent('#threadsEmpty'));
    await close(q);
    const q2 = await open({ setup: s => { s.own = []; } });
    await drawer(q2);
    ok('…and is not shown while something is shared with this person', !(await shown(q2, '#threadsEmpty')) && (await ids(q2, '#threadsShared')).length === 2);
    await close(q2);
  });

  // ── 2. Share in the bar ──────────────────────────────────────────────────
  await section('Share in the bar', async () => {
    const p = await open();
    ok('no Share on a fresh panel (nothing answered yet)', !(await shown(p, '#shareThread')));
    await openOwn(p, 204);
    ok('Share in the bar for one\'s own conversation with an answer', await shown(p, '#shareThread')
      && (await p.evaluate(() => Boolean(document.getElementById('shareThread').closest('.bar')))));
    await openTheirs(p, 301);
    ok('…and none on a conversation shared with this person (no re-sharing)', !(await shown(p, '#shareThread')));
    await p.click('#newThread');
    await ask(p, 'Hours by job this week');
    ok('a new conversation, once answered, has Share', await shown(p, '#shareThread'));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 3. A new share ───────────────────────────────────────────────────────
  await section('the share form: a new share', async () => {
    const p = await open();
    await openOwn(p, 204);
    await shareForm(p);
    const f = await p.evaluate(() => {
      const pop = document.getElementById('sharePop');
      const sels = [...pop.querySelectorAll('select')];
      return { form: Boolean(pop.querySelector('.lib-form')), sels: sels.map(s => s.className), who: [...sels[0].options].map(o => o.textContent),
        help: (pop.querySelector('.sh-help') || {}).textContent, old: Boolean(pop.querySelector('.sh-old')),
        btns: [...pop.querySelectorAll('.sh-acts button')].map(b => b.textContent), level: !sels[1].closest('label').hidden };
    });
    ok('an inline library form with the library\'s pickers', f.form && f.sels.length === 2 && f.sels.every(c => c === 'lib-sel'), JSON.stringify(f.sels));
    ok('who can read it: named people, then the divisions the server offers — no company for one who is not a company admin',
      JSON.stringify(f.who) === JSON.stringify(['Only the people I pick', 'Turf Management', 'Paving']), JSON.stringify(f.who));
    ok('the help text, word for word', f.help === HELP, f.help);
    ok('no old-answers line on a conversation Mathis kept track of throughout', !f.old);
    ok('buttons Share and Cancel (no Stop sharing on one not shared)', JSON.stringify(f.btns) === '["Share","Cancel"]', JSON.stringify(f.btns));
    ok('no level for named people only', !f.level);
    // People search: nothing asked for under 3 letters.
    await p.fill('#shareName', 'sh');
    await p.waitForTimeout(450);
    ok('the people search waits for 3 letters', reads(/people=1/).length === 0 && (await p.textContent('#shareNameHint')) === 'Type at least 3 letters of a name.');
    await p.fill('#shareName', 'sh-al');
    await until(p, () => reads(/people=1/).length === 1);
    await p.waitForSelector('#sharePop .sh-sugs button');
    const sugs = await p.$$eval('#sharePop .sh-sugs button', bs => bs.map(b => b.textContent));
    ok('…then asks once, after typing stops, and offers the names', reads(/people=1/).length === 1 && JSON.stringify(sugs) === '["sh-alex","sh-alder"]',
      JSON.stringify([reads(/people=1/).map(c => c.url), sugs]));
    await p.click('#sharePop .sh-sugs button >> text=sh-alex');
    ok('a picked name becomes a chip', JSON.stringify(await p.$$eval('#sharePop .sh-chip', cs => cs.map(c => c.dataset.id))) === '["501"]');
    await p.fill('#shareName', 'sh-al');
    await until(p, () => reads(/people=1/).length === 2);
    await p.waitForSelector('#sharePop .sh-sugs button');
    const again = await p.$$eval('#sharePop .sh-sugs button', bs => bs.map(b => b.textContent));
    ok('…and someone already picked is not offered again', JSON.stringify(again) === '["sh-alder"]', JSON.stringify(again));
    await p.fill('#shareName', '');
    // People beside a division.
    await p.selectOption('#sharePop select.lib-sel >> nth=0', { label: 'Turf Management' });
    const lv = await p.evaluate(() => { const s = document.querySelectorAll('#sharePop select')[1]; return { shown: !s.closest('label').hidden, opts: [...s.options].map(o => o.value), v: s.value }; });
    ok('a division: the level row, up to the owner\'s own there, level 1 by default', lv.shown && JSON.stringify(lv.opts) === '["sales","basic","full"]' && lv.v === 'basic', JSON.stringify(lv));
    await p.selectOption('#sharePop select.lib-sel >> nth=0', { label: 'Paving' });
    const lv2 = await p.evaluate(() => [...document.querySelectorAll('#sharePop select')[1].options].map(o => o.value));
    ok('…a division held at level 1 offers no higher', JSON.stringify(lv2) === '["sales","basic"]', JSON.stringify(lv2));
    await p.selectOption('#sharePop select.lib-sel >> nth=0', { label: 'Turf Management' });
    await p.selectOption('#sharePop select.lib-sel >> nth=1', 'full');
    ok('the chip stays beside a division', (await p.$$('#sharePop .sh-chip')).length === 1);
    await btn(p, 'Share').click();
    await until(p, () => posts().some(b => b.action === 'share'));
    const sent = posts().find(b => b.action === 'share');
    ok('Share sends the choice, the people and this tab\'s turns', JSON.stringify(sent) === JSON.stringify({ id: 204, action: 'share', visibility: 'division',
      division: 'turf', minLevel: 'full', addPeople: [501], turns: 1 }), JSON.stringify(sent));
    await until(p, async () => ((await formMsg(p)) || {}).t === 'Shared.');
    // Share turns green once the list is read again, just after.
    await until(p, () => p.evaluate(() => document.getElementById('shareThread').classList.contains('on')), 2000);
    const after = await p.evaluate(() => ({ btns: [...document.querySelectorAll('#sharePop .sh-acts button')].map(b => b.textContent),
      on: document.getElementById('shareThread').classList.contains('on') }));
    ok('…says Shared, offers Stop sharing, and Share in the bar turns green', JSON.stringify(after.btns) === '["Share","Done","Stop sharing"]' && after.on,
      JSON.stringify(after));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await shot(p, 'share-form-1280');
    await close(p);

    // A company admin is offered the company; the old-answers line.
    const q = await open({ companyAdmin: true });
    await openOwn(q, 205);
    await shareForm(q);
    const who = await q.$$eval('#sharePop select:first-of-type option', os => os.map(o => o.textContent));
    ok('a company admin is offered "Everyone in the company"', who.includes('Everyone in the company'), JSON.stringify(who));
    ok('the old-answers line where an answer is from before Mathis kept track', (await q.textContent('#sharePop .sh-old')) === OLD_LINE);
    await close(q);
    // A company target in the server's list, but not canShareCompany: not offered.
    const r = await open({ companyTarget: true });
    await openOwn(r, 204);
    await shareForm(r);
    const who2 = await r.$$eval('#sharePop select:first-of-type option', os => os.map(o => o.textContent));
    ok('…and only where the server says canShareCompany, whatever its list holds', !who2.includes('Everyone in the company')
      && JSON.stringify(who2) === JSON.stringify(['Only the people I pick', 'Turf Management', 'Paving']), JSON.stringify(who2));
    await close(r);
  });

  // ── 4. Changing a share ──────────────────────────────────────────────────
  await section('the share form: only the changes, and Stop sharing', async () => {
    const p = await open();
    await openOwn(p, 207);
    await shareForm(p);
    const f = await p.evaluate(() => {
      const pop = document.getElementById('sharePop');
      const sels = pop.querySelectorAll('select');
      return { who: sels[0].options[sels[0].selectedIndex].textContent, level: sels[1].value,
        chips: [...pop.querySelectorAll('.sh-chip')].map(c => c.textContent.replace('×', '')),
        btns: [...pop.querySelectorAll('.sh-acts button')].map(b => b.textContent) };
    });
    ok('the form opens on the share as it is: Turf Management at level 1, sh-alex as a chip',
      f.who === 'Turf Management' && f.level === 'basic' && JSON.stringify(f.chips) === '["sh-alex"]', JSON.stringify(f));
    ok('…with Share the rest (a turn since) and Stop sharing', JSON.stringify(f.btns) === '["Share","Share the rest","Cancel","Stop sharing"]', JSON.stringify(f.btns));
    await btn(p, 'Share').click();
    await p.waitForTimeout(200);
    ok('Share with nothing changed sends nothing', !posts().length && ((await formMsg(p)) || {}).t === 'Nothing has changed.');
    await p.click('#sharePop .sh-chip button');
    await p.fill('#shareName', 'sh-bla');
    await p.waitForSelector('#sharePop .sh-sugs button');
    await p.click('#sharePop .sh-sugs button');
    await btn(p, 'Share').click();
    await until(p, () => posts().some(b => b.action === 'update'));
    const sent = posts().find(b => b.action === 'update');
    ok('one person swapped for another: only the changes, with shareId and version', JSON.stringify(sent) === JSON.stringify({ id: 207, action: 'update',
      shareId: 71, version: 1, addPeople: [502], removePeople: [501] }), JSON.stringify(sent));
    await until(p, async () => ((await formMsg(p)) || {}).t === 'Saved.');
    await p.selectOption('#sharePop select.lib-sel >> nth=0', { label: 'Only the people I pick' });
    await btn(p, 'Share').click();
    await until(p, () => posts().filter(b => b.action === 'update').length === 2);
    const sent2 = posts().filter(b => b.action === 'update')[1];
    ok('…the next change carries the version the server answered', sent2 && sent2.version === 2 && sent2.visibility === 'people' && !('minLevel' in sent2)
      && !('addPeople' in sent2), JSON.stringify(sent2));
    // Stop sharing: red, its own confirm.
    await until(p, async () => ((await formMsg(p)) || {}).t === 'Saved.');
    const stop = await p.evaluate(() => { const b = [...document.querySelectorAll('#sharePop .sh-acts button')].find(x => x.textContent === 'Stop sharing'); return b && getComputedStyle(b).color; });
    ok('Stop sharing is red', stop === 'rgb(185, 28, 28)', stop);
    await btn(p, 'Stop sharing').click();
    ok('…and asks first, in its own words', await shown(p, '#sharePop .sh-stop') && /Stop sharing this conversation\?/.test(await p.textContent('#sharePop .sh-stop')));
    await p.click('#sharePop .sh-stop button >> text=Keep sharing');
    ok('Keep sharing sends nothing', !posts().some(b => b.action === 'unshare') && !(await shown(p, '#sharePop .sh-stop')));
    await btn(p, 'Stop sharing').click();
    await p.click('#sharePop .sh-stop button.sh-red');
    await until(p, () => posts().some(b => b.action === 'unshare'));
    ok('the confirm\'s Stop sharing posts unshare', JSON.stringify(posts().find(b => b.action === 'unshare')) === JSON.stringify({ action: 'unshare', id: 207 }));
    await until(p, async () => /Stopped sharing/.test(((await formMsg(p)) || {}).t || ''));
    await until(p, () => p.evaluate(() => !document.getElementById('shareThread').classList.contains('on')), 2000);
    ok('…the form says so and offers Share again; the bar\'s Share is no longer green',
      !(await p.evaluate(() => document.getElementById('shareThread').classList.contains('on'))) && !(await p.$('#sharePop .sh-stop')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
    // Shared with a division this login can no longer choose (not in its
    // targets): shown "As it is now", to keep or narrow, never widened.
    const q = await open({ setup: s => { Object.assign(s.own.find(t => t.id === 206).share, { visibility: 'division', division: 'kiewit', minLevel: 'basic' }); } });
    await openOwn(q, 206);
    await shareForm(q);
    const g = await q.evaluate(() => {
      const sels = document.querySelectorAll('#sharePop select');
      return { who: [...sels[0].options].map(o => o.textContent), picked: sels[0].options[sels[0].selectedIndex].textContent,
        levels: [...sels[1].options].map(o => o.textContent) };
    });
    ok('an audience the owner can no longer choose reads "As it is now", picked, at its own level only',
      g.picked === 'As it is now' && g.who[g.who.length - 1] === 'As it is now' && JSON.stringify(g.levels) === '["level 1 and up"]', JSON.stringify(g));
    await btn(q, 'Share').click();
    await q.waitForTimeout(200);
    ok('…and kept as it is, it sends nothing', !posts().length && ((await formMsg(q)) || {}).t === 'Nothing has changed.', JSON.stringify(posts()));
    await close(q);
    // The form left open while another question is answered: Share the
    // rest is offered for it there and then.
    const r = await open();
    await openOwn(r, 206);
    await shareForm(r);
    const before = await r.$$eval('#sharePop .sh-acts button', bs => bs.map(b => b.textContent));
    await ask(r, 'Sample question asked with the form open');
    const after = await r.$$eval('#sharePop .sh-acts button', bs => bs.map(b => b.textContent));
    ok('a form left open while another answer arrives offers Share the rest for it',
      JSON.stringify(before) === '["Share","Cancel","Stop sharing"]' && JSON.stringify(after) === '["Share","Share the rest","Cancel","Stop sharing"]',
      JSON.stringify([before, after]));
    await btn(r, 'Share the rest').click();
    await until(r, () => posts().some(b => b.action === 'advance'));
    ok('…and it shares up to that answer (2 turns)', JSON.stringify(posts().find(b => b.action === 'advance'))
      === JSON.stringify({ action: 'advance', id: 206, shareId: 72, version: 4, turns: 2 }), JSON.stringify(posts()));
    ok('no page errors', r.errors.length === 0, r.errors.join(' | '));
    await close(r);
  });

  // ── 5. Refusals ──────────────────────────────────────────────────────────
  await section('the share form: refusals', async () => {
    const p = await open();
    await openOwn(p, 207);
    await shareForm(p);
    S.refuse = { status: 403, error: NO_DIVISION };
    await p.selectOption('#sharePop select.lib-sel >> nth=1', 'full');
    await btn(p, 'Share').click();
    await until(p, async () => ((await formMsg(p)) || {}).t === NO_DIVISION);
    ok('a 403 is said in the server\'s words, in the form', JSON.stringify(await formMsg(p)) === JSON.stringify({ t: NO_DIVISION, err: true }), JSON.stringify(await formMsg(p)));
    S.refuse = null;
    // Another tab changed the share: version 1 is stale now.
    S.own.find(t => t.id === 207).share.version = 5;
    const opens = reads(/[?&]id=207/).length;
    await btn(p, 'Share').click();
    await until(p, async () => ((await formMsg(p)) || {}).t === STALE && reads(/[?&]id=207/).length > opens, 4000);
    ok('a 409 says the server\'s words and opens the conversation again', ((await formMsg(p)) || {}).t === STALE && reads(/[?&]id=207/).length > opens,
      JSON.stringify(await formMsg(p)));
    await p.selectOption('#sharePop select.lib-sel >> nth=1', 'full');
    await btn(p, 'Share').click();
    await until(p, () => posts().filter(b => b.action === 'update').length === 3);
    ok('…and the next Share carries the version read again', posts().filter(b => b.action === 'update')[2].version === 5,
      JSON.stringify(posts().filter(b => b.action === 'update')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 6. Two tabs ──────────────────────────────────────────────────────────
  await section('two tabs: Share the rest after a turn asked in the other', async () => {
    reset();
    const one = await tab();
    await openOwn(one, 207);
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const two = await tab({ ctx: ctx2 });
    await openOwn(two, 207);
    await ask(two, 'What changed since Monday?');
    ok('the other tab\'s turn is saved (4 turns now)', S.own.find(t => t.id === 207).turns === 4);
    const opens = reads(/[?&]id=207/).length;
    await one.click('#mathis-log .mathis-shared-rest');
    await until(one, () => posts().some(b => b.action === 'advance'));
    const first = posts().find(b => b.action === 'advance');
    ok('Share the rest sends this tab\'s count (3)', first && first.turns === 3 && first.shareId === 71 && first.version === 1, JSON.stringify(first));
    await until(one, async () => ((await formMsg(one)) || {}).t === STALE, 4000);
    ok('…is refused, and the conversation opens again with the other tab\'s turn on screen before anything else is pressed',
      reads(/[?&]id=207/).length > opens && /What changed since Monday\?/.test(await logText(one)) && ((await formMsg(one)) || {}).t === STALE,
      JSON.stringify([reads(/[?&]id=207/).length, opens, await formMsg(one)]));
    await btn(one, 'Share the rest').click();
    await until(one, () => posts().filter(b => b.action === 'advance').length === 2);
    ok('the next Share the rest carries 4 turns, and is taken', posts().filter(b => b.action === 'advance')[1].turns === 4
      && S.own.find(t => t.id === 207).share.throughTurn === 4);
    await until(one, async () => !(await one.$('#mathis-log .mathis-shared-mark')));
    ok('…and the divider goes', !(await one.$('#mathis-log .mathis-shared-mark')));
    // A turn asked in this tab is counted too.
    await btn(one, 'Done').click().catch(() => {});
    await ask(one, 'And this week?');
    await shareForm(one);
    await btn(one, 'Share the rest').click();
    await until(one, () => posts().filter(b => b.action === 'advance').length === 3);
    ok('a turn answered in this tab adds one (5), and Share the rest is offered for it', posts().filter(b => b.action === 'advance')[2].turns === 5
      && S.own.find(t => t.id === 207).share.throughTurn === 5, JSON.stringify(posts().filter(b => b.action === 'advance')));
    ok('no page errors', one.errors.length === 0 && two.errors.length === 0, one.errors.concat(two.errors).join(' | '));
    await close(one); await ctx2.close();
  });

  // ── 7. The divider ───────────────────────────────────────────────────────
  await section('the divider: Shared up to here · Share the rest', async () => {
    const p = await open();
    await openOwn(p, 207);
    const at = await p.evaluate(() => {
      const mark = document.querySelector('#mathis-log .mathis-shared-mark');
      if (!mark) return null;
      let before = mark.previousElementSibling;
      const after = mark.nextElementSibling;
      // m41: an answer has its quiet row under it; the divider comes after both.
      const row = Boolean(before && before.classList.contains('mathis-row'));
      if (row) before = before.previousElementSibling;
      return { text: mark.textContent, before: before && before.textContent, after: after && after.textContent, row,
        count: document.querySelectorAll('#mathis-log .mathis-shared-mark').length };
    });
    ok('drawn after the last shared answer (sharedThrough), before the turn since', at && at.count === 1 && at.text === 'Shared up to here · Share the rest'
      && at.row && /Stand-in answer 207\.2/.test(at.before) && /Follow-up 3 on 207/.test(at.after), JSON.stringify(at));
    await p.click('#mathis-log .mathis-shared-rest');
    await until(p, () => posts().some(b => b.action === 'advance'));
    ok('its button posts advance with shareId, version and turns', JSON.stringify(posts().find(b => b.action === 'advance'))
      === JSON.stringify({ action: 'advance', id: 207, shareId: 71, version: 1, turns: 3 }), JSON.stringify(posts()));
    await openOwn(p, 206);
    ok('none when everything is shared', !(await p.$('#mathis-log .mathis-shared-mark')));
    await openOwn(p, 203);
    const top = await p.evaluate(() => {
      const mark = document.querySelector('#mathis-log .mathis-shared-mark');
      const msgs = [...document.querySelectorAll('#mathis-log .mathis-msg')];
      return mark && { text: mark.textContent, first: msgs.findIndex(m => m.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_PRECEDING) };
    });
    ok('shared only up to a point older than what is shown: above the first message, saying so',
      top && top.text === 'Shared up to an earlier point · Share the rest' && top.first <= 0, JSON.stringify(top));
    const st = await p.evaluate(() => { const b = document.querySelector('#mathis-log .mathis-shared-rest'); return b && getComputedStyle(b).color; });
    ok('…its button in the page\'s green', st === GREEN, st);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await shot(p, 'share-divider-1280');
    await close(p);

    if (!S.oldAvailable) { console.log('  ~ skipped the older widget: ' + BEFORE + ' is not in this clone'); return; }
    const q = await open({ widget: 'old' });
    const r = await q.evaluate(() => {
      const M = window.Mathis;
      const msgs = [{ role: 'user', content: 'Stand-in question' }, { role: 'assistant', content: 'Stand-in answer' }, { role: 'user', content: 'Later' }, { role: 'assistant', content: 'Later answer' }];
      const drawn = M.openThread(207, msgs, { dividerAt: 1, beforeWindow: false, onShareRest: () => {} });
      return { drawn, marks: document.querySelectorAll('#mathis-log .mathis-shared-mark').length, text: document.getElementById('mathis-log').textContent };
    });
    ok('an older widget given the option opens the same conversation, with no divider and no error',
      r.drawn === true && r.marks === 0 && /Later answer/.test(r.text) && q.errors.length === 0, JSON.stringify([r, q.errors]));
    await close(q);
  });

  // ── 8. The shared view ───────────────────────────────────────────────────
  await section('a conversation shared with me, read-only', async () => {
    const p = await open();
    await openOwn(p, 204);
    await openTheirs(p, 302);
    const v = await p.evaluate(() => {
      const log = document.getElementById('mathis-log');
      const head = log.querySelector('.mathis-shared-head');
      const cut = log.querySelector('.mathis-shared-cut');
      const sum = cut && cut.querySelector('summary'), para = cut && cut.querySelector('details p');
      return {
        head: head && head.textContent,
        msgs: [...log.querySelectorAll('.mathis-msg.me, .mathis-msg.it:not(.mathis-note)')].map(m => m.textContent),
        cut: cut && cut.firstChild && cut.firstChild.textContent, why: sum && sum.textContent, para: para && para.textContent,
        notes: [...log.querySelectorAll('.mathis-note')].map(n => n.textContent),
        acts: log.querySelectorAll('.mathis-acts, .mathis-act, .mathis-card, .mathis-fb, button:not(.mathis-shared-rest)').length,
        inputOff: document.getElementById('mathis-input').disabled, sendOff: document.getElementById('mathis-send').disabled,
        placeholder: document.getElementById('mathis-input').placeholder,
        imgs: log.querySelectorAll('img, b').length, pwned: Boolean(window.__pwned),
        threadId: window.Mathis.threadId(),
      };
    });
    ok('the header: Shared by <username> · <date> · read-only', /^Shared by sh-riley · .+ · read-only$/.test(v.head || ''), v.head);
    ok('the pairs as text — the canary stays text and never runs', v.msgs.length === 4 && v.msgs[1] === HOSTILE && v.imgs === 0 && !v.pwned, JSON.stringify(v.msgs));
    ok('the exact note where a reader\'s view stops', v.cut === CUT_NOTE, v.cut);
    ok('…with "Why?" and the plan\'s paragraph', v.why === 'Why?' && v.para === WHY, JSON.stringify([v.why, v.para]));
    ok('"Data from earlier answers isn\'t kept."', v.notes.includes('Data from earlier answers isn\'t kept.'), JSON.stringify(v.notes));
    ok('nothing to press under it: no feedback, file, action or other buttons', v.acts === 0, String(v.acts));
    ok('the prompt is paused, and says why', v.inputOff && v.sendOff && /Read-only/.test(v.placeholder), v.placeholder);
    ok('the conversation open before is let go of: nothing typed can go to it', v.threadId === null);
    ok('no Share in the bar on it', !(await shown(p, '#shareThread')));
    await until(p, () => posts().some(b => b.action === 'seen'));
    await p.waitForTimeout(300);
    const seen = posts().filter(b => b.action === 'seen');
    ok('seen is posted once, right after drawing, with the view\'s endId', seen.length === 1 && JSON.stringify(seen[0]) === JSON.stringify({ action: 'seen', id: 302, endId: 3104 }),
      JSON.stringify(seen));
    await drawer(p);
    ok('…and its New goes', !(await p.$('#threadLists li[data-id="302"] .t-new')));
    await closeDrawer(p);
    await shot(p, 'share-view-1280');
    // A drop or paste is not taken, and Enter sends nothing.
    await p.evaluate(() => { const i = document.getElementById('mathis-input'); i.disabled = false; i.value = 'Should not go'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await p.waitForTimeout(250);
    ok('even with the prompt forced open, Enter sends nothing', S.asks.length === 0, String(S.asks.length));
    await p.evaluate(() => { document.getElementById('mathis-input').disabled = true; });
    ok('…and the page cannot ask into it either: Mathis.ask answers false and nothing goes',
      (await p.evaluate(() => window.Mathis.ask('Should not go either'))) === false && S.asks.length === 0);
    // Truncated, and no cut.
    await openTheirs(p, 303);
    const t = await logText(p);
    ok('a long one says only the first 200 are shown, and no cut note where there is none',
      /Only the first 200 questions and answers are shown here\./.test(t) && !t.includes(CUT_NOTE), t.slice(0, 200));
    // New gives the prompt back.
    await p.click('#newThread');
    ok('New gives the prompt back', !(await p.evaluate(() => document.getElementById('mathis-input').disabled)) && !/Read-only/.test(await p.getAttribute('#mathis-input', 'placeholder')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // Where the library is on: the paperclip, a drag and a drop are the
    // widget's own to refuse under a shared view, not only the paused prompt's.
    const L = await open({ library: true });
    await until(L, () => S.lib.some(c => /probe=1/.test(c.url)));
    await openOwn(L, 204);
    const drag = () => L.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['stand-in'], 'stand-in.txt', { type: 'text/plain' }));
      document.getElementById('mathis-panel').dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
      const clip = document.getElementById('mathis-clip'), zone = document.querySelector('#mathis-module .mathis-drop');
      const out = { taken: Boolean(zone && !zone.hidden), clip: Boolean(clip && !clip.hidden) };
      if (zone) zone.hidden = true;
      return out;
    });
    const mine = await drag();
    ok('(one\'s own conversation, the library on: the paperclip shows and a dragged file is taken)', mine.clip && mine.taken, JSON.stringify(mine));
    await openTheirs(L, 301);
    const under = await drag();
    ok('under a shared view: no paperclip, and a dragged file is not taken', !under.clip && !under.taken, JSON.stringify(under));
    const libBefore = S.lib.length;
    await L.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['stand-in'], 'stand-in.txt', { type: 'text/plain' }));
      document.getElementById('mathis-panel').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await L.waitForTimeout(400);
    ok('…and a file dropped there goes nowhere: nothing is sent to the library', S.lib.length === libBefore && !/Uploading/.test(await logText(L)),
      JSON.stringify(S.lib.slice(libBefore)));
    ok('no page errors', L.errors.length === 0, L.errors.join(' | '));
    await close(L);
  });

  // ── 8b. A follow-up (sharing plan PR 6) ───────────────────────────────────
  await section('a follow-up under a shared conversation', async () => {
    const p = await open({ followUp: true });
    await openOwn(p, 204);
    const x = JSON.stringify(S.own.find(t => t.id === 204));
    await openTheirs(p, 302);
    const v = await p.evaluate(() => ({
      inputOff: document.getElementById('mathis-input').disabled, sendOff: document.getElementById('mathis-send').disabled,
      placeholder: document.getElementById('mathis-input').placeholder, threadId: window.Mathis.threadId(),
      readonly: Boolean(document.querySelector('#mathis-module.mathis-readonly, #mathis-module .mathis-readonly')),
    }));
    ok('under a shared view that says followUp, the prompt is on', !v.inputOff && !v.sendOff && !v.readonly, JSON.stringify(v));
    ok('…with the hint: "Ask a follow-up — it starts a new conversation of your own."',
      v.placeholder === 'Ask a follow-up \u2014 it starts a new conversation of your own.', v.placeholder);
    ok('…and the conversation open before is let go of', v.threadId === null);
    await ask(p, 'Sample follow-up question');
    const sent = S.asks[S.asks.length - 1] || {};
    ok('the question goes with seedFrom (the shared one) and no threadId', sent.seedFrom === 302 && !('threadId' in sent) && sent.division === 'all', JSON.stringify(sent));
    const made = S.own.find(t => t.seedFrom === 302) || {};
    const fid = made.id;
    ok('…so it starts a new conversation, and never writes to the one open before', JSON.stringify(S.own.find(t => t.id === 204)) === x
      && fid >= 220 && made.turns === 1, JSON.stringify([fid, made.turns]));
    const after = await p.evaluate(() => ({ threadId: window.Mathis.threadId(), sharedId: window.Mathis.sharedId(),
      placeholder: document.getElementById('mathis-input').placeholder }));
    ok('after its answer the new conversation is the open one, and the shared one is let go of',
      after.threadId === fid && after.sharedId === null && !/follow-up/.test(after.placeholder), JSON.stringify(after));
    await until(p, () => shown(p, '#shareThread'));
    ok('it is the reader\'s own: Share is in the bar', await shown(p, '#shareThread'));
    await ask(p, 'Sample second follow-up');
    const next = S.asks[S.asks.length - 1] || {};
    ok('the next question goes to the new conversation, with no seedFrom', next.threadId === fid && !('seedFrom' in next), JSON.stringify(next));
    ok('…as its second turn', made.turns === 2);
    await openOwn(p, 204);
    await openOwn(p, fid);
    const line = await p.evaluate(() => { const e = document.querySelector('#mathis-log .mathis-seed-line'); return e ? { t: e.textContent, top: e === document.querySelector('#mathis-log').firstElementChild } : null; });
    ok('reopened, it says where it came from: "Follows a shared conversation · Open it", above its first message',
      line && line.t === 'Follows a shared conversation \u00b7 Open it' && line.top, JSON.stringify(line));
    await shot(p, 'share-followup-1280');
    await p.click('#mathis-log .mathis-seed-open');
    await p.waitForFunction(() => window.Mathis.sharedId && window.Mathis.sharedId() === 302, null, { timeout: 4000 });
    ok('Open it opens the shared conversation', reads(/[?&]shared=302\b/).length >= 2);
    const bad = (await colours(p)).filter(c => purple(c[2]));
    ok('no purple in it (computed colours)', bad.length === 0, JSON.stringify(bad.slice(0, 5)));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
    // Gone: no link.
    const p2 = await open({ followUp: true, setup: s => { s.own.push(Object.assign(conv(230, 'Sample follow-up kept', 16, 1), { seedFrom: 399 })); } });
    await openOwn(p2, 230);
    ok('a follow-up whose shared conversation they can no longer open has no link back', !(await p2.$('#mathis-log .mathis-seed-line')));
    await close(p2);
    // Without followUp the prompt stays paused.
    const p3 = await open();
    await openTheirs(p3, 302);
    const w = await p3.evaluate(() => ({ off: document.getElementById('mathis-input').disabled, ph: document.getElementById('mathis-input').placeholder }));
    ok('when the server does not say followUp, the prompt stays paused (read-only)', w.off && /^Read-only/.test(w.ph), JSON.stringify(w));
    await close(p3);
  });

  // ── 8c. A follow-up's shared words kept current (sharing plan PR 6) ───────
  await section('a follow-up kept current: the shared words above it', async () => {
    const hide = pg => pg.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    const show = pg => pg.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    const p = await open({ followUp: true });
    await openTheirs(p, 302);
    await ask(p, 'Sample first follow-up');
    const fid = (S.own.find(t => t.seedFrom === 302) || {}).id;
    ok('after the follow-up\'s answer the shared words stay above it', fid && /And the week after\?/.test(await logText(p)) && /Sample first follow-up/.test(await logText(p)),
      String(fid));
    const reads0 = reads(/[?&]shared=302\b/).length;
    await hide(p); await p.waitForTimeout(5200); await show(p);
    await until(p, () => reads(/[?&]shared=302\b/).length > reads0, 3000);
    await p.waitForTimeout(300);
    ok('back on the tab, the shared one is read again; still shared, the words stay',
      reads(/[?&]shared=302\b/).length > reads0 && /And the week after\?/.test(await logText(p)) && (await p.evaluate(() => window.Mathis.threadId())) === fid);
    // The owner stops sharing it, with History open beside the follow-up.
    await drawer(p);
    ok('(History open: the shared one is listed)', Boolean(await p.$('#threadLists li[data-id="302"]')));
    S.gone.add(302);
    const idReads = reads(new RegExp('[?&]id=' + fid + '\\b')).length;
    await hide(p); await p.waitForTimeout(5200); await show(p);
    await until(p, async () => !/And the week after\?/.test(await logText(p)), 3000);
    const t = await logText(p);
    ok('unshared: back on the tab, the shared words go, "This conversation isn\'t available." in their place',
      !/And the week after\?|Schedule slips|Stand-in second answer|Shared by sh-riley/.test(t) && t.startsWith(NOT_AVAILABLE), t.slice(0, 300));
    ok('…and the follow-up\'s own turns stay as they are, still the open conversation (not read again)',
      /Sample first follow-up/.test(t) && /Stand-in answer to "Sample first follow-up"/.test(t)
        && (await p.evaluate(() => window.Mathis.threadId())) === fid && reads(new RegExp('[?&]id=' + fid + '\\b')).length === idReads, t.slice(0, 300));
    ok('…and the shared one leaves the open list at once', !(await p.$('#threadLists li[data-id="302"]')),
      JSON.stringify(reads(/mathis-module/).slice(-4).map(c => c.url)));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // A narrower view (a lower level): the words it no longer shows go too.
    const p2 = await open({ followUp: true });
    await openTheirs(p2, 302);
    await ask(p2, 'Sample follow-up two');
    const r = S.theirs.find(x => x.id === 302);
    r.messages = r.messages.slice(0, 2); r.endId = 3102;
    await hide(p2); await p2.waitForTimeout(5200); await show(p2);
    await until(p2, async () => !/And the week after\?/.test(await logText(p2)), 3000);
    const t2 = await logText(p2);
    ok('a narrower view: the words it no longer shows go, the rest is drawn again above the follow-up\'s own turns',
      !/And the week after\?|Stand-in second answer/.test(t2) && t2.startsWith('Shared by sh-riley') && /Schedule slips this week/.test(t2)
        && t2.indexOf('Schedule slips this week') < t2.indexOf('Sample follow-up two') && /Stand-in answer to "Sample follow-up two"/.test(t2), t2.slice(0, 300));
    ok('no page errors', p2.errors.length === 0, p2.errors.join(' | '));
    await close(p2);

    // The 10-minute read, with the tab left in view (a fake clock).
    reset({ followUp: true });
    const q = await tab({ clock: true });
    await openTheirs(q, 301);
    await ask(q, 'Sample follow-up three');
    ok('(the shared words above the follow-up)', /Stand-in rates, invented\./.test(await logText(q)));
    S.gone.add(301);
    await q.clock.fastForward('10:00');
    await until(q, async () => !/Stand-in rates, invented\./.test(await logText(q)), 4000);
    const tq = await logText(q);
    ok('left in view, the 10-minute read takes the shared words away once it is unshared; the follow-up stays',
      !/Stand-in rates, invented\.|Production by cost code/.test(tq) && tq.startsWith(NOT_AVAILABLE) && /Stand-in answer to "Sample follow-up three"/.test(tq), tq.slice(0, 300));
    ok('no page errors', q.errors.length === 0, q.errors.join(' | '));
    await close(q);
  });

  await section('a follow-up refused once sharing stopped', async () => {
    const p = await open({ followUp: true });
    await openTheirs(p, 302);
    S.gone.add(302);
    const before = S.asks.length;
    await ask(p, 'Sample follow-up after the unshare');
    await until(p, async () => (await logText(p)) === NOT_AVAILABLE, 3000);
    const v = await p.evaluate(() => ({ off: document.getElementById('mathis-input').disabled, ph: document.getElementById('mathis-input').placeholder }));
    ok('the refused follow-up: at once, "This conversation isn\'t available." in place of its words', (await logText(p)) === NOT_AVAILABLE, await logText(p));
    ok('…the prompt is paused again, and offers no follow-up', v.off && /^Read-only/.test(v.ph), JSON.stringify(v));
    ok('…one question went, and nothing was made', S.asks.length === before + 1 && !S.own.some(t => t.seedFrom === 302), String(S.asks.length - before));
    await drawer(p);
    ok('…and it leaves the list', !(await p.$('#threadLists li[data-id="302"]')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // A later question in the follow-up, refused the same way: the shared
    // words above it go at once; the follow-up's own turns stay.
    const q = await open({ followUp: true });
    await openTheirs(q, 301);
    await ask(q, 'Sample first follow-up');
    const fid = (S.own.find(t => t.seedFrom === 301) || {}).id;
    S.gone.add(301);
    await ask(q, 'Sample second follow-up');
    await until(q, async () => !/Stand-in rates, invented\./.test(await logText(q)), 3000);
    const t = await logText(q);
    ok('a later question refused: the shared words go at once, and the follow-up\'s own turns stay',
      !/Stand-in rates, invented\.|Production by cost code/.test(t) && t.startsWith(NOT_AVAILABLE)
        && /Stand-in answer to "Sample first follow-up"/.test(t) && (await q.evaluate(() => window.Mathis.threadId())) === fid, t.slice(0, 300));
    ok('no page errors', q.errors.length === 0, q.errors.join(' | '));
    await close(q);
  });

  // ── 9. Kept current ──────────────────────────────────────────────────────
  await section('the shared view kept current', async () => {
    const p = await open();
    await openTheirs(p, 302);
    const hide = () => p.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    const show = () => p.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    // A lowered level: a shorter cut.
    const r = S.theirs.find(x => x.id === 302);
    r.messages = r.messages.slice(0, 2); r.endId = 3102;
    await hide(); await p.waitForTimeout(5200); await show();
    await until(p, async () => !/And the week after\?/.test(await logText(p)), 3000);
    ok('back on the tab: a shorter cut is drawn again', !/And the week after\?/.test(await logText(p)) && (await logText(p)).includes(CUT_NOTE));
    ok('…and the count is read again', reads(/shared=count/).length >= 1);
    // Unshared.
    S.gone.add(302);
    await hide(); await p.waitForTimeout(5200); await show();
    await until(p, async () => (await logText(p)).includes(NOT_AVAILABLE), 3000);
    ok('unshared: "This conversation isn\'t available." in place of its words', (await logText(p)) === NOT_AVAILABLE, await logText(p));
    await drawer(p);
    ok('…and it leaves the list', !(await p.$('#threadLists li[data-id="302"]')));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // The 10-minute poll, with the tab left in view (a fake clock).
    reset();
    const q = await tab({ clock: true });
    await openTheirs(q, 301);
    const counts = reads(/shared=count/).length;
    S.gone.add(301);
    await q.clock.fastForward('10:00');
    await until(q, async () => (await logText(q)).includes(NOT_AVAILABLE), 4000);
    ok('left in view, the 10-minute read clears an unshared conversation', (await logText(q)) === NOT_AVAILABLE, await logText(q));
    ok('…and reads the count', reads(/shared=count/).length > counts);
    ok('no page errors', q.errors.length === 0, q.errors.join(' | '));
    await close(q);
  });

  // ── 10. Remove from my list ──────────────────────────────────────────────
  await section('Remove from my list asks first', async () => {
    const p = await open();
    await drawer(p);
    await p.hover('#threadLists li[data-id="303"]');
    await p.click('#threadLists li[data-id="303"] .t-del');
    const ask1 = await p.evaluate(() => { const c = document.querySelector('#threadLists li[data-id="303"] .t-confirm'); return c && { t: c.querySelector('span').textContent,
      b: [...c.querySelectorAll('button')].map(b => b.textContent), red: getComputedStyle(c.querySelector('.sh-red')).color }; });
    ok('× asks, in the plan\'s words, with Remove (red) and Cancel', ask1 && ask1.t === HIDE_ASK && JSON.stringify(ask1.b) === '["Remove","Cancel"]'
      && ask1.red === 'rgb(185, 28, 28)', JSON.stringify(ask1));
    await p.click('#threadLists li[data-id="303"] .t-confirm button >> text=Cancel');
    ok('Cancel keeps the row and posts nothing', Boolean(await p.$('#threadLists li[data-id="303"] .t-open')) && !(await p.$('.t-confirm')) && !posts().length);
    await p.hover('#threadLists li[data-id="303"]');
    await p.click('#threadLists li[data-id="303"] .t-del');
    await p.click('#threadLists li[data-id="303"] .t-confirm .sh-red');
    await until(p, async () => !(await p.$('#threadLists li[data-id="303"]')));
    ok('Remove posts hide and the row goes', JSON.stringify(posts()) === JSON.stringify([{ action: 'hide', id: 303 }]) && !(await p.$('#threadLists li[data-id="303"]')),
      JSON.stringify(posts()));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 11. The badge ────────────────────────────────────────────────────────
  await section('the count of new shared chats', async () => {
    const p = await open();
    // Beside "Shared with me" in the column; the same on the menu button's
    // corner (shown under 900 px).
    const badge = () => p.evaluate(() => {
      const b = document.getElementById('sharedBadge'), h = document.getElementById('historyBadge');
      if (!b || b.hidden) return h && !h.hidden ? { t: 'menu only: ' + h.textContent } : null;
      return { t: b.textContent, bg: getComputedStyle(b).backgroundColor, same: !h.hidden && h.textContent === b.textContent, shown: b.getClientRects().length > 0 };
    });
    const b1 = await badge();
    ok('from the list: 1 — the share that named this person beside a division counts; the division-only New one does not',
      b1 && b1.t === '1' && b1.bg === GREEN && b1.same && b1.shown, JSON.stringify(b1));
    ok('…while both show New in the list', (await p.$$('#threadLists .t-new')).length === 2);
    S.countIs = 12;
    const show = () => p.evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
    await p.waitForTimeout(5200);
    await show();
    await until(p, async () => ((await badge()) || {}).t === '9+');
    ok('from ?shared=count on coming back to the tab; above 9 reads "9+"', ((await badge()) || {}).t === '9+', JSON.stringify(await badge()));
    S.countFails = true;
    await p.waitForTimeout(5200);
    await show();
    await p.waitForTimeout(400);
    ok('a failed count keeps the badge as it was', ((await badge()) || {}).t === '9+');
    // In a conversation already open, so no read of the list follows the
    // answer: a list read here would say 1 and put the badge back.
    await openOwn(p, 204);
    S.listUnseen = 1;
    S.doneUnseen = 3;
    await ask(p, 'Hours by job this week');
    ok('from an answer\'s done frame', ((await badge()) || {}).t === '3', JSON.stringify(await badge()));
    S.doneUnseen = 0;
    await ask(p, 'And last week?');
    ok('0 hides it', (await badge()) === null);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 12. Feature detection ────────────────────────────────────────────────
  await section('no sharing without both halves', async () => {
    const p = await open({ oldServer: true });
    await openOwn(p, 207);
    ok('a server whose list has no sharedWithMe: no Share, no shared section, no badge, no divider',
      !(await shown(p, '#shareThread')) && !(await shown(p, '#threadsSharedHead')) && !(await shown(p, '#historyBadge')) && !(await shown(p, '#sharedBadge'))
        && !(await p.$('#mathis-log .mathis-shared-mark')));
    await drawer(p);
    ok('…no "Shared" or "from" tags; the empty line as before', !(await p.$('#threadLists .t-tag')) && !(await p.$('#threadLists .t-new')));
    ok('…and no count is asked for', reads(/shared=/).length === 0);
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
    if (!S.oldAvailable) { console.log('  ~ skipped the older widget: ' + BEFORE + ' is not in this clone'); return; }
    const q = await open({ widget: 'old' });
    await openOwn(q, 207);
    ok('a widget without openShared: no Share, no shared section, no badge, no divider',
      !(await shown(q, '#shareThread')) && !(await shown(q, '#threadsSharedHead')) && !(await shown(q, '#historyBadge')) && !(await shown(q, '#sharedBadge'))
        && !(await q.$('#mathis-log .mathis-shared-mark')));
    ok('no page errors', q.errors.length === 0, q.errors.join(' | '));
    await close(q);
  });

  await section('the page and widget from before, against this server', async () => {
    if (!S.oldAvailable) { console.log('  ~ skipped: ' + BEFORE + ' is not in this clone'); return; }
    const p = await open({ page: 'old', widget: 'old' });
    await drawer(p);
    ok('it lists its own conversations', JSON.stringify(await ids(p, '#threads')) === '[207,206,205,204,203]'
      && JSON.stringify(await ids(p, '#threadsPinned')) === '[208]', JSON.stringify([await ids(p, '#threadsPinned'), await ids(p, '#threads')]));
    await p.click('#threadLists li[data-id="207"] .t-open');
    await p.waitForFunction(() => /Stand-in answer 207\.3/.test((document.getElementById('mathis-log') || {}).textContent || ''), null, { timeout: 4000 });
    ok('it opens one', true);
    await drawer(p);
    await p.hover('#threadLists li[data-id="204"] .t-open');
    await p.click('#threadLists li[data-id="204"] .t-pin');
    await until(p, () => posts().some(b => b.action === 'pin' && b.id === 204));
    ok('it pins one', posts().some(b => b.action === 'pin' && b.id === 204));
    await p.hover('#threadLists li[data-id="205"]');
    await p.click('#threadLists li[data-id="205"] .t-del');
    await until(p, () => S.calls.some(c => c.method === 'DELETE' && /id=205/.test(c.url)));
    ok('it deletes one', S.calls.some(c => c.method === 'DELETE' && /id=205/.test(c.url)));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  await section('the page and widget from before follow-ups, against this server', async () => {
    if (!S.s5Available) { console.log('  ~ skipped: no commit before follow-ups in this history'); return; }
    const p = await open({ followUp: true, page: 's5', widget: 's5',
      setup: s => { s.own.push(Object.assign(conv(230, 'Sample follow-up kept', 16, 1), { seedFrom: 302 })); } });
    await openTheirs(p, 302);
    const w = await p.evaluate(() => ({ off: document.getElementById('mathis-input').disabled, ph: document.getElementById('mathis-input').placeholder }));
    ok('a shared view the server says takes a follow-up stays paused there (read-only)', w.off && /^Read-only/.test(w.ph), JSON.stringify(w));
    await openOwn(p, 230);
    ok('…a follow-up of one\'s own opens, with no way back drawn', !(await p.$('#mathis-log .mathis-seed-line'))
      && /Stand-in answer 230\.1/.test(await logText(p)));
    await ask(p, 'Sample question in the follow-up');
    const sent = S.asks[S.asks.length - 1] || {};
    ok('…and its next question goes to it, with no seedFrom', sent.threadId === 230 && !('seedFrom' in sent), JSON.stringify(sent));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);
  });

  // ── 13. A phone, and the colours ─────────────────────────────────────────
  await section('a phone (390 × 844), and no purple anywhere', async () => {
    const p = await open({ viewport: { width: 390, height: 844 }, phone: true, companyAdmin: true });
    await openOwn(p, 207);
    const bar = await p.evaluate(() => {
      const b = document.querySelector('.bar'), s = document.getElementById('shareThread').getBoundingClientRect();
      return { sw: document.documentElement.scrollWidth, w: window.innerWidth, barRight: b.getBoundingClientRect().right,
        share: { l: s.left, r: s.right, w: s.width, h: s.height },
        items: [...b.children].filter(e => e.getClientRects().length).map(e => { const r = e.getBoundingClientRect(); return [e.id || e.textContent.trim(), Math.round(r.left), Math.round(r.right)]; }) };
    });
    ok('Share fits in the bar beside the rest, nothing past the edge', bar.sw <= bar.w && bar.share.r <= bar.w && bar.share.w > 0
      && bar.items.every(i => i[2] <= bar.w), JSON.stringify(bar));
    await shareForm(p);
    const pop = await p.evaluate(() => { const r = document.getElementById('sharePop').getBoundingClientRect(); return { l: r.left, r: r.right, w: window.innerWidth, sw: document.documentElement.scrollWidth }; });
    ok('the share form fits the screen', pop.l >= 0 && pop.r <= pop.w && pop.sw <= pop.w, JSON.stringify(pop));
    let bad = (await colours(p)).filter(c => purple(c[2]));
    await shot(p, 'share-form-390');
    await p.keyboard.press('Escape');
    ok('Escape closes the form', !(await shown(p, '#sharePop')));
    await drawer(p);
    const rows = await p.evaluate(() => [...document.querySelectorAll('#threadLists li')].map(li => li.getBoundingClientRect().right));
    const dw = await p.evaluate(() => document.getElementById('drawer').getBoundingClientRect().right);
    ok('the drawer\'s rows, tags and New stay inside it', rows.every(r => r <= dw + 0.5), JSON.stringify([rows, dw]));
    await shot(p, 'share-drawer-390');
    bad = bad.concat((await colours(p)).filter(c => purple(c[2])));
    await closeDrawer(p);
    await openTheirs(p, 302);
    bad = bad.concat((await colours(p)).filter(c => purple(c[2])));
    await shot(p, 'share-view-390');
    ok('no purple in the bar, the drawer, the form or the conversation (computed colours)', bad.length === 0, JSON.stringify(bad.slice(0, 5)));
    ok('no page errors', p.errors.length === 0, p.errors.join(' | '));
    await close(p);

    // The follow-up hint on a phone: words short enough to be shown whole
    // (the long ones were cut before "a new conversation"), and the long
    // ones again once the screen is wide.
    const HINT = 'Ask a follow-up \u2014 it starts a new conversation of your own.';
    for (const w of [390, 320]) {
      const f = await open({ viewport: { width: w, height: 760 }, phone: true, followUp: true });
      await openTheirs(f, 302);
      const h = await f.evaluate(() => {
        const input = document.getElementById('mathis-input'), cs = getComputedStyle(input);
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.font = getComputedStyle(input, '::placeholder').font || cs.font;
        return { text: input.placeholder, on: !input.disabled, width: Math.ceil(ctx.measureText(input.placeholder).width),
          room: Math.floor(input.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) };
      });
      ok(`${w} px: under a shared view the prompt is on, and the follow-up hint is short and shown whole`,
        h.text === 'Ask in a new conversation' && h.on && h.width <= h.room, JSON.stringify(h));
      if (w === 390) {
        await f.setViewportSize({ width: 1280, height: 900 });
        await until(f, async () => (await f.evaluate(() => document.getElementById('mathis-input').placeholder)) === HINT, 3000);
        ok('…and the long words again once the screen is wide', (await f.evaluate(() => document.getElementById('mathis-input').placeholder)) === HINT);
      }
      ok('no page errors', f.errors.length === 0, f.errors.join(' | '));
      await close(f);
    }

    // Narrow screens with the bar at its fullest (the plain page, m38): the
    // menu button with the count of chats newly shared on its corner, the
    // mark, Share, the synced dot (drawn as it is once the figures answer)
    // and New chat. Changes (a division admin) and the Library are in the
    // chats drawer now, the Library's green dot (files shared with this
    // login not opened yet) beside it there, and the menu button's name
    // says it. Nothing past the screen's edge, no sideways scroll, no button
    // broken onto a second line, and the count on the menu button never
    // reaching into the button beside it.
    const widths = [[320, true], [330, true], [344, true], [350, true], [360, true], [375, true], [481, true], [610, true],
      [320, false], [345, false], [360, false], [375, false], [414, false], [610, false]];
    for (const [w, admin, dot] of widths.map(x => x.concat(null)).concat(widths.map(x => x.concat(12)))) {
      reset({ admin, taggedUnseen: dot });
      S.listUnseen = 12;
      const b = await tab({ viewport: { width: w, height: 760 }, phone: true, admin });
      await openOwn(b, 204);
      if (dot != null) await until(b, () => b.evaluate(() => !document.getElementById('libDot').hidden), 3000);
      const m = await b.evaluate(() => {
        const sy = document.getElementById('synced');
        sy.hidden = false;
        sy.querySelector('.s-short').textContent = 'Synced 3m';
        sy.querySelector('.s-long').textContent = 'Synced 3 min ago';
        const vw = document.documentElement.clientWidth, bar = document.querySelector('.bar');
        const vis = [...bar.children].filter(e => !e.hidden && e.getClientRects().length && getComputedStyle(e).display !== 'none');
        const menu = document.getElementById('openHistory');
        return { vw, sw: document.documentElement.scrollWidth,
          over: vis.filter(e => e.getBoundingClientRect().right > vw + 0.5).map(e => e.id || e.textContent.trim()),
          tall: vis.filter(e => e.classList.contains('btn') && e.getBoundingClientRect().height > 44).map(e => e.id || e.textContent.trim()),
          changes: !document.getElementById('openLog').hidden && Boolean(document.getElementById('openLog').closest('#drawer')),
          share: !document.getElementById('shareThread').hidden,
          menu: vis.includes(menu), name: menu.getAttribute('aria-label'),
          badge: document.getElementById('historyBadge').hidden ? '' : document.getElementById('historyBadge').textContent,
          library: !document.getElementById('openLibrary').hidden && Boolean(document.getElementById('openLibrary').closest('#drawer')),
          dot: document.getElementById('libDot').hidden ? '' : document.getElementById('libDot').textContent,
          into: (() => {
            const out = [];
            for (const id of ['historyBadge', 'menuDot']) {
              const d = document.getElementById(id);
              if (d.hidden || !d.getClientRects().length) continue;
              const r = d.getBoundingClientRect();
              for (const e of vis) {
                if (e === d.parentElement) continue;
                const o = e.getBoundingClientRect();
                const x = Math.min(r.right, o.right) - Math.max(r.left, o.left), y = Math.min(r.bottom, o.bottom) - Math.max(r.top, o.top);
                if (x > 0.25 && y > 0.25) out.push(id + ' into ' + (e.id || e.textContent.trim()) + ' (' + x.toFixed(1) + ' x ' + y.toFixed(1) + ')');
              }
            }
            return out;
          })() };
      });
      ok(`${w} px${admin ? ', with Changes' : ''}${dot != null ? `, the Library dot showing ${dot}` : ''}: the bar fits, Share and the count shown, nothing on two lines`,
        m.share && m.menu && m.changes === admin && m.badge === '9+' && m.library && m.dot === (dot != null ? String(dot) : '')
          && /^Chats, 12 new shared with you/.test(m.name) && (dot == null || new RegExp(dot + ' files shared with you not opened yet').test(m.name))
          && m.sw <= m.vw && !m.over.length && !m.tall.length, JSON.stringify(m));
      ok(`${w} px${admin ? ', with Changes' : ''}${dot != null ? `, the Library dot showing ${dot}` : ''}: the count stays on the menu button, reaching into nothing beside it`,
        !m.into.length, JSON.stringify(m.into));
      if (w === 320 && admin) await shot(b, dot != null ? 'share-bar-320-admin-libdot' : 'share-bar-320-admin');
      await close(b);
    }
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
