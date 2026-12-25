'use strict';
/**
 * docs8 E: people tagged on a file in the asker's Mathis library (tag.add),
 * and tags taken off (tag.remove, also tag.add's Undo).
 *
 *   tag.add     ../../mathis-tags.js tagPeople (or, as a removal's Undo, restoreTags)
 *   tag.remove  ../../mathis-tags.js untag
 *
 * A tag is a pointer, never a grant (Q4): it puts the file on the person's
 * "Shared with me" list and nothing else. Every read of it still runs the
 * library's rule for that person. Only people who can open the file now get
 * a tag; the rest get no row.
 *
 * Who may tag: anyone who can read the file. Who may be tagged: a login of
 * the asker's company with a Mathis library, never the asker; anything else
 * is "No such person in your company." (a field-only login: "<name> has no
 * Mathis library."). People come from the user's typed words or a pressed
 * choice only, never from a file's text; a note only in their own words, at
 * most 300 characters, its amounts dropped in a conversation that read plans.
 *
 * Who is told who cannot open it (Q5): a tagger who manages the file
 * (manageableBy) sees a line per person in the library's words, and the
 * change of filing that would let them in is offered as its own card. Anyone
 * else sees only "Only people who can already open it will see it.", on the
 * card and the done card, whatever happened: no names, no counts. Untag: the
 * tagger, the file's managers, or the person tagged.
 *
 * Offered only to a console that claims 'tags' (registry.tagToolsFor, the
 * chat handler's gate); confirmed, cancelled and undone only from one
 * (execute.js NEEDS_CAP). Filed under the division 'library'. Neither card
 * is red: nothing is deleted. Undo is 24 hours.
 */

const C = require('./common');

const { txt } = C;
const ADD = 'tag.add';
const REMOVE = 'tag.remove';
const DIVISION = 'library';
const lib = () => require('../../mathis-library');
const tags = () => require('../../mathis-tags');
const files = () => require('../files');
const B = () => require('./library');
const docMake = () => require('../../doc-make');

// The limits are the store's named constants (../../mathis-tags.js).
const LIMITS = require('../../mathis-tags');
const S = (max, description) => ({ type: 'string', maxLength: max, description });
const PEOPLE = description => ({
  type: 'array', maxItems: LIMITS.TAGS_PER_CARD, description,
  items: S(60, 'One person: their username as the user typed it, or a name as the user typed it, or a choice exactly as the user sent it back.'),
});
const FILE_ONE_REF = require('./library').FILE_ONE_REF;

const TOOLS = [
  {
    name: 'propose_tag_people', kind: ADD, family: 'tags', verb: 'tag', danger: false, ledger: 'only:owner', home: DIVISION, own: 'tags',
    description: 'Prepare tagging people on ONE file in the user\'s Mathis library, for the user to confirm: the file goes on their "Shared with me" list in the Library. '
      + 'A tag never lets anyone open a file: only people who can already open it will see it. '
      + 'Give the people only as the user typed them (usernames) or pressed them, never names read inside a file. A note only in the user\'s own words. '
      + 'Job Documents, purchase-order files, conversations and files you made but did not save are not tagged. Nothing changes until they press Confirm on the card.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      file: FILE_ONE_REF,
      people: PEOPLE('Who to tag, as the user typed them.'),
      note: S(LIMITS.NOTE_MAX, 'A short note for them, only in the user\'s own words. Leave it out unless the user wrote one.'),
    }, required: ['file'] }),
  },
  {
    name: 'propose_untag', kind: REMOVE, family: 'tags', verb: 'untag', danger: false, ledger: 'only:owner', home: DIVISION, own: 'tags',
    description: 'Prepare taking tags off ONE file in the user\'s Mathis library, for the user to confirm: people they tagged, anyone on a file they manage, '
      + 'or themselves (me, for a file shared with them). Give the people only as the user typed them or pressed them. Nothing changes until they press Confirm on the card.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      file: FILE_ONE_REF,
      people: PEOPLE('Whose tags to take off, as the user typed them.'),
      me: { type: 'boolean', description: 'true when the user wants to take themselves off the file (it was shared with them).' },
    }, required: ['file'] }),
  },
];

// ── Words ───────────────────────────────────────────────────────────────────

const ASK_WHO = 'Who do you want to tag on it? Type their username.';
const ASK_WHO_OFF = 'Whose tag do you want to take off? Type their username.';
const NOTE_NOT_TYPED = 'The note must be the user\'s own words. Leave it out, or ask them what it should say.';
const NOTE_LONG = `A note can be at most ${LIMITS.NOTE_MAX} characters.`;
const NOT_TAGGED_ME = 'You are not tagged on this file.';
const DRAFT_FIRST = 'A file Mathis made is tagged once it is in your library: save it first (Save… on its card), then tag people on it.';
// "the file you made", "the PDF Mathis made": a made file not saved yet.
const MADE_WORDS_RE = /\b(?:you|mathis)\s+(?:just\s+)?(?:made|created|generated|wrote|drew\s+up)\b/i;
const NOT_HERE = 'Only files in your Mathis library are tagged: job Documents and purchase-order files are already open to everyone in their division. Save it to your library first.';
const WIDER = 'To let them open it, ask me to change who can read it (for example "file it for …"), then tag them again.';
const ELSEWHERE_RE = /\b(?:job\s+)?documents?\s+tab\b|\bp\.?\s?o\.?\s*[-#]?\s*\d+\b|\bpurchase\s+orders?\b|\bconversations?\b|\bchats?\b|\bthreads?\b/i;

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const listWords = names => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
const reqOf = item => (item && item.request && typeof item.request === 'object' ? item.request : {});
const toId = v => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const idsOf = list => [...new Set((list || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
const docIdOf = item => toId(reqOf(item).docId) || toId(item && item.before && item.before.docId) || toId(item && item.after && item.after.docId);
const titleOf = item => txt((item && item.after && item.after.title) || (item && item.before && item.before.title)) || 'the file';
const filePrint = docId => C.printOf({ docId: Number(docId) });
// The change card's attempt, noted in the statement that makes the change (../../mathis-tags.js attempted).
const refOf = (row, item) => (row && row.id != null ? `tags:${row.id}:${item && item.seq != null ? item.seq : 0}` : null);
// How many people a card named, as its Undo carries it on: what the hour counts for a tagger not told who can open the file.
const namedOf = item => {
  const req = reqOf(item);
  if (req.mode === 'add') return idsOf((req.people || []).map(p => p && p.id)).length;
  if (req.mode === 'people') return idsOf(req.userIds).length;
  if (req.mode === 'me') return 0;
  return Number.isSafeInteger(Number(req.asked)) && Number(req.asked) >= 0 ? Number(req.asked) : idsOf(req.tagIds).length;
};

// ── Which people ────────────────────────────────────────────────────────────

/**
 * The people typed (or pressed) as logins of this company with a library:
 * an exact username, else (at least PREFIX_MIN letters) the one login it
 * starts, else, for an asker at level 1 or above in that crew list's
 * division, a crew name an admin linked to a login. Several fit: asked with
 * buttons. → { people: [row] } | { needs } | { refused } | { error }
 */
async function whichPeople(b, names, { s, ask }) {
  const P = C.preview();
  const T = tags();
  const typed = [];
  for (const n0 of names || []) {
    const n = txt(n0).trim().replace(/^@/, '');
    if (!n) continue;
    // From the user's words or a pressed choice: never a name read in a file.
    if (!b.inTyped(n)) return { needs: P.needs('people', ask, []) };
    if (!typed.some(t => t.toLowerCase() === n.toLowerCase())) typed.push(n);
  }
  if (!typed.length) return { needs: P.needs('people', ask, []) };
  if (typed.length > T.TAGS_PER_CARD) return { refused: T.TOO_MANY_ON_CARD };
  const found = await T.lookUp(b.sql, b.authz, typed);
  if (found.refused) return { refused: found.refused };
  let links = null;
  const out = [];
  for (const name of typed) {
    const want = name.toLowerCase();
    const rows = found.byName.get(name) || [];
    const exact = rows.filter(r => txt(r.username).toLowerCase() === want);
    let pick = exact.length === 1 ? exact : rows;
    if (!pick.length) {
      // A crew name an admin linked to a login: only where the asker's level shows that crew list.
      if (links == null) links = await T.rosterLinks(b.sql, s);
      const logins = [...links.entries()].filter(([, person]) => {
        const p = txt(person).toLowerCase();
        return p === want || (want.length >= T.PREFIX_MIN && p.startsWith(want));
      }).map(([login]) => login);
      pick = logins.length ? await T.rowsByUsername(b.sql, b.authz, logins) : [];
      if (pick.length > 1) {
        const named = new Map(pick.map(r => [r.id, links.get(txt(r.username).toLowerCase())]));
        const choices = pick.slice(0, T.MATCHES_MAX).map(r => ({ label: `${r.username} (${named.get(r.id)})`, value: txt(r.username) }));
        return { needs: P.needs('people', `More than one person fits "${name.slice(0, 60)}". Which one?`, choices) };
      }
    }
    if (!pick.length) return { refused: typed.length > 1 ? `${name.slice(0, 60)}: ${T.NO_SUCH_PERSON}` : T.NO_SUCH_PERSON };
    if (pick.length > T.MATCHES_MAX) return { needs: P.needs('people', `More than ${T.MATCHES_MAX} people fit "${name.slice(0, 60)}". Type more of their username.`, []) };
    if (pick.length > 1) {
      return { needs: P.needs('people', `More than one person fits "${name.slice(0, 60)}". Which one?`,
        pick.map(r => ({ label: txt(r.username), value: txt(r.username) }))) };
    }
    const r = pick[0];
    if (!out.some(x => Number(x.id) === Number(r.id))) out.push(r);
  }
  for (const r of out) {
    if (!lib().libraryScope(T.readerOf(r, b.authz.companyCode))) return { refused: T.noLibraryOf(txt(r.username)) };
  }
  return { people: out, links };
}

/**
 * Each person as the card names them: the username, and beside it the crew
 * name an admin linked to that login where the asker's level shows that crew
 * list (rosterLinks: level 1 and up in its division; sales sees none).
 */
async function peopleWords(b, s, people, links) {
  const named = links || await tags().rosterLinks(b.sql, s);
  return people.map(p => {
    const u = txt(p.username);
    const n = named.get(u.toLowerCase());
    return n ? `${u} (${txt(n).slice(0, 80)})` : u;
  });
}

/**
 * docs8 F2: the card's people row: the names in words (what the model and
 * an older console read), and each name on its own as `chips`, which the
 * console draws as one chip a person. The same names, nothing more.
 */
function peopleRow(P, label, words) {
  const list = (words || []).map(w => txt(w)).filter(Boolean);
  return P.row('people', label, listWords(list), list.length ? { chips: list } : undefined);
}

/** The file the words name, as this login reads it now. → { s, row, docId } | a build answer. */
async function whichFile(b, inp, kind) {
  const F = files();
  const one = await F.placeSource(b, inp.file, kind, DIVISION);
  if (!one.src && !one.needs && await madeNotSaved(b, inp.file, one.refused === F.NO_SUCH_FILE)) return { out: { refused: DRAFT_FIRST, kind, division: DIVISION } };
  if (!one.src) return { out: one };
  const docId = Number(one.src.meta.id);
  const { s, row } = await tags().readFile(b.sql, b.authz, docId);
  if (!row) return { out: { refused: F.NO_SUCH_FILE, kind, division: DIVISION } };
  if (row.status === 'uploading') return { out: { refused: 'Still being uploaded or read. Ask again once it is ready.', kind, division: DIVISION } };
  return { s, row, docId };
}

/**
 * A file Mathis made in this conversation and not saved yet is not in the
 * library, so it cannot be tagged (E5): said so when the words point at one
 * ("the file you made") or name a live draft of this login here by its title.
 */
async function madeNotSaved(b, ref, noSuchFile) {
  const name = txt(ref && (ref.title || ref.earlier)).trim().toLowerCase();
  const words = MADE_WORDS_RE.test(b.typed.join(' \n ')) || MADE_WORDS_RE.test(name);
  if (!words && !(noSuchFile && name)) return false;
  let drafts = [];
  try { drafts = await docMake().liveDraftsOf(b.sql, b.authz, b.ctx.threadId); } catch { return false; }
  if (!drafts.length) return false;
  return words || drafts.some(d => [d.title, d.filename].some(t => txt(t).trim().toLowerCase() === name));
}

/** The note: the user's own words, at most NOTE_MAX, its amounts dropped in a conversation that read plans. */
async function noteOf(b, raw, docId) {
  const T = tags();
  const v = txt(raw).trim();
  if (!v) return { note: '' };
  if (!b.inTyped(v)) return { error: NOTE_NOT_TYPED };
  const clean = T.cleanNote(v);
  if (clean == null) return { refused: NOTE_LONG };
  const attached = (b.ctx.attachments || []).map(a => a && a.id);
  const seen = Array.isArray(b.ctx.seenLibraryIds) ? b.ctx.seenLibraryIds : [];
  // A plan read on this turn (the chat handler says so), or earlier in this conversation.
  const plans = b.ctx.planTurn === true || await T.planConversation(b.sql, b.authz, b.ctx.threadId, [docId].concat(attached, seen));
  return { note: plans ? T.scrubNote(clean).slice(0, T.NOTE_MAX) : clean };
}

// ── Building the cards ──────────────────────────────────────────────────────

async function buildAdd(b, input) {
  const P = C.preview();
  const L = lib();
  const T = tags();
  const F = files();
  const LB = B()._made;
  const inp = input || {};
  const kind = ADD;
  const division = DIVISION;
  if (!L.libraryScope(b.authz)) return { refused: LB.NO_LIB, kind, division };
  const f = await whichFile(b, inp, kind);
  if (f.out) return f.out;
  const { s, row, docId } = f;
  const who = await whichPeople(b, inp.people, { s, ask: ASK_WHO });
  if (who.error) return { error: who.error };
  if (who.refused) return { refused: who.refused, kind, division };
  if (who.needs) return F.withKind(who.needs, kind, division, b, [docId]);
  const n = await noteOf(b, inp.note, docId);
  if (n.error) return { error: n.error };
  if (n.refused) return { refused: n.refused, kind, division };

  const manager = L.manageableBy(s, row);
  const opens = await T.opensFor(b.sql, row, who.people, b.authz.companyCode);
  const can = who.people.filter(p => opens.get(Number(p.id)).ok);
  const cant = who.people.filter(p => !opens.get(Number(p.id)).ok);
  const title = txt(row.title) || txt(row.filename) || 'the file';
  const cantLines = cant.map(p => T.cantOpenLine(txt(p.username), opens.get(Number(p.id)).why, row, s));
  const widerOffered = manager && cant.some(p => opens.get(Number(p.id)).why !== 'made');
  // A manager whose people can none of them open it: told so, and no card.
  if (manager && !can.length) return { refused: cantLines.concat(widerOffered ? [WIDER] : []).join(' '), kind, division };
  // ...and whose people are all tagged already (anyone else is not told: a tag they could not make leaves no row).
  let shown = manager ? can : who.people;
  if (manager) {
    const live = await liveUsers(b.sql, s.companyCode, docId, shown.map(p => Number(p.id)));
    const fresh = shown.filter(p => !live.has(Number(p.id)));
    if (!fresh.length) {
      const already = `${listWords(shown.map(p => txt(p.username)))} ${shown.length === 1 ? 'is' : 'are'} already tagged on this file.`;
      return { refused: cantLines.concat([already]).join(' '), kind, division };
    }
    shown = fresh;
  }
  const names = shown.map(p => txt(p.username));
  const card = P.baseCard(b, { kind, division, title: `Tag ${names.length === 1 ? names[0] : plural(names.length, 'person', 'people')} on ${title}`,
    record: title, summary: `${title} \u00b7 ${listWords(names)}` });
  card.blocks.push({ heading: 'Library', rows: [
    P.row('file', 'File', title),
    // docs8 F2: each person also on its own (chips), for the console that draws them so.
    peopleRow(P, names.length === 1 ? 'Person' : 'People', await peopleWords(b, s, shown, who.links)),
    n.note ? P.row('note', 'Note', n.note) : null,
  ].filter(Boolean) });
  if (manager) P.section(card, 'cant_open', 'Not tagged', cantLines);
  P.section(card, 'afterwards', 'Afterwards', [
    manager ? 'They see it under Shared with me in the Library, as a file they can already open' : T.ONLY_OPENERS,
    'A tag never lets anyone open a file',
    'Undo (for 24 hours) takes the tags off',
  ]);
  card.notes = [];
  if (widerOffered) card.notes.push(WIDER);
  if (ELSEWHERE_RE.test(b.typed.join(' \n '))) card.notes.push(NOT_HERE);
  const request = { mode: 'add', docId, note: n.note || '', manager,
    people: shown.map(p => ({ id: Number(p.id), username: txt(p.username), print: txt(p.access_print) })) };
  return {
    kind, verb: 'tag', division, record: title, card,
    items: [{ kind, division, recordId: `${docId}:${b.ctx.actionId}`, basePrint: filePrint(docId),
      before: { title, docId }, after: { title, docId }, request }],
  };
}

async function buildRemove(b, input) {
  const P = C.preview();
  const L = lib();
  const T = tags();
  const F = files();
  const LB = B()._made;
  const inp = input || {};
  const kind = REMOVE;
  const division = DIVISION;
  if (!L.libraryScope(b.authz)) return { refused: LB.NO_LIB, kind, division };
  const f = await whichFile(b, inp, kind);
  if (f.out) return f.out;
  const { s, row, docId } = f;
  const title = txt(row.title) || txt(row.filename) || 'the file';
  const manager = L.manageableBy(s, row);
  if (inp.me === true && !(Array.isArray(inp.people) && inp.people.length)) {
    const mine = await b.sql`SELECT id FROM mathis_library_tags
      WHERE company_code = ${s.companyCode} AND doc_id = ${docId} AND user_id = ${s.userId} AND removed_at IS NULL`;
    if (!(Array.isArray(mine) ? mine : (mine && mine.rows) || []).length) return { refused: NOT_TAGGED_ME, kind, division };
    const card = P.baseCard(b, { kind, division, title: `Take yourself off ${title}`, record: title, summary: `${title} \u00b7 Shared with me` });
    card.blocks.push({ heading: 'Library', rows: [P.row('file', 'File', title), P.row('people', 'Person', 'You')] });
    P.section(card, 'afterwards', 'Afterwards', ['It leaves your Shared with me list. You can still open it as before', 'Undo (for 24 hours) puts it back']);
    return {
      kind, verb: 'untag', division, record: title, card,
      items: [{ kind, division, recordId: `${docId}:${b.ctx.actionId}`, basePrint: filePrint(docId), before: { title, docId }, after: { title, docId },
        request: { mode: 'me', docId, userIds: [s.userId], manager: false } }],
    };
  }
  const who = await whichPeople(b, inp.people, { s, ask: ASK_WHO_OFF });
  if (who.error) return { error: who.error };
  if (who.refused) return { refused: who.refused, kind, division };
  if (who.needs) return F.withKind(who.needs, kind, division, b, [docId]);
  const ids = who.people.map(p => Number(p.id));
  if (manager) {
    // A manager is told whose tag is not there; anyone else is not (a tag they could not make leaves no row).
    const live = await liveUsers(b.sql, s.companyCode, docId, ids);
    const off = who.people.filter(p => !live.has(Number(p.id)));
    if (off.length) return { refused: `${listWords(off.map(p => txt(p.username)))} ${off.length === 1 ? 'is' : 'are'} not tagged on this file.`, kind, division };
  }
  const names = who.people.map(p => txt(p.username));
  const card = P.baseCard(b, { kind, division, title: `Take ${names.length === 1 ? names[0] : plural(names.length, 'person', 'people')} off ${title}`,
    record: title, summary: `${title} \u00b7 ${listWords(names)}` });
  card.blocks.push({ heading: 'Library', rows: [P.row('file', 'File', title),
    peopleRow(P, names.length === 1 ? 'Person' : 'People', await peopleWords(b, s, who.people, who.links))] });
  P.section(card, 'afterwards', 'Afterwards', [
    manager ? 'It leaves their Shared with me list. Whoever could open it still can' : 'Only tags you made are taken off. Whoever could open it still can',
    'Undo (for 24 hours) puts the tags back, for anyone who can still open the file',
  ]);
  return {
    kind, verb: 'untag', division, record: title, card,
    items: [{ kind, division, recordId: `${docId}:${b.ctx.actionId}`, basePrint: filePrint(docId), before: { title, docId }, after: { title, docId },
      request: { mode: 'people', docId, userIds: ids, usernames: names, manager } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

/** The tagger's read of the file now, and whether they manage it; refused when they no longer read it. */
async function taggerNow(ctx, item) {
  const docId = docIdOf(item);
  const { s, row } = docId ? await tags().readFile(ctx.sql, ctx.authz, docId) : { s: null, row: null };
  if (!row) return { error: tags().NOT_OPEN, status: 403 };
  return { s, row, docId, manager: lib().manageableBy(s, row) };
}

/** The people's rows now (their access and its print), and whether each can open the file now. */
async function peopleNow(ctx, row, ids) {
  const T = tags();
  const rows = await T.peopleRows(ctx.sql, ctx.authz, ids);
  const opens = await T.opensFor(ctx.sql, row, rows, ctx.authz.companyCode);
  return { rows, opens };
}

const addWords = (title, manager, taggedNames, heldLines) => {
  if (!manager) return { message: `Tagged on "${title}". ${tags().ONLY_OPENERS}`, lines: [] };
  const head = taggedNames.length ? `Tagged ${listWords(taggedNames)} on "${title}".` : `No one was tagged on "${title}".`;
  return { message: head, lines: heldLines };
};

const ADD_RUN = {
  async preflight(ctx, row, item) {
    const t = await taggerNow(ctx, item);
    if (t.error) return t;
    const req = reqOf(item);
    const ids = req.mode === 'restore' ? [] : idsOf((req.people || []).map(p => p && p.id));
    const back = req.mode === 'restore' ? await restoreUsers(ctx.sql, ctx.authz, t.docId, req.tagIds) : [];
    const p = await peopleNow(ctx, t.row, req.mode === 'restore' ? back : ids);
    // A removal of one's own tag, undone: the tagger reads the file (taggerNow), so it goes back.
    const self = back.includes(Number(ctx.authz.userId));
    return { ok: true, current: Object.assign(t, p, { self }) };
  },
  async run(ctx, row, item, cur) {
    const T = tags();
    const req = reqOf(item);
    const title = txt(cur.row.title) || titleOf(item);
    const ok = cur.rows.filter(p => cur.opens.get(Number(p.id)) && cur.opens.get(Number(p.id)).ok);
    const heldIds = new Set(cur.rows.filter(p => !ok.includes(p)).map(p => Number(p.id)));
    let made;
    if (req.mode === 'restore') {
      // A put-back counts toward the hour as a tag does; for a login not told who can open the file, everyone the removal named.
      const out = await T.restoreTags(ctx.sql, ctx.authz, cur.docId, req.tagIds, ok.map(p => Number(p.id)).concat(cur.self ? [Number(ctx.authz.userId)] : []),
        { asked: cur.manager ? 0 : namedOf(item), ref: refOf(row, item) });
      if (out.refused) return { outcome: 'refused', answer: { status: 409 }, message: `${out.refused} No tag was put back.` };
      made = out.restored;
    } else {
      // Each person only while their access is still what the card read (its print); a tagger who
      // is not told who can open it is held to the limits for everyone the card named.
      const cardPrint = new Map((req.people || []).filter(p => p && toId(p.id)).map(p => [Number(p.id), txt(p.print)]));
      const out = await T.tagPeople(ctx.sql, ctx.authz, cur.docId, ok.map(p => ({ id: Number(p.id), print: cardPrint.get(Number(p.id)) || '' })), req.note,
        { asked: cur.manager ? 0 : namedOf(item), ref: refOf(row, item) });
      if (out.refused) return { outcome: 'refused', answer: { status: 409 }, message: `${out.refused} No one was tagged.` };
      for (const id of out.stale) heldIds.add(Number(id));
      made = out.made;
    }
    const byId = new Map(cur.rows.map(p => [Number(p.id), p]));
    const madeIds = new Set(made.map(m => m.userId));
    const taggedNames = cur.rows.filter(p => madeIds.has(Number(p.id))).map(p => txt(p.username));
    // Held: one who cannot open it now, or (able to) one whose access changed since the card read it.
    const heldLines = [...heldIds].filter(id => !madeIds.has(id) && byId.has(id))
      .map(id => ((cur.opens.get(id) || {}).ok ? `${txt(byId.get(id).username)}'s access changed since this card was made: tag them again.`
        : T.cantOpenLine(txt(byId.get(id).username), (cur.opens.get(id) || {}).why || 'filing', cur.row, cur.s)));
    // Tagged already (by anyone): said to a manager only.
    const already = ok.filter(p => !madeIds.has(Number(p.id)) && !heldIds.has(Number(p.id))).map(p => txt(p.username));
    if (req.mode !== 'restore' && already.length) heldLines.push(`${listWords(already)} ${already.length === 1 ? 'was' : 'were'} already tagged.`);
    const w = req.mode === 'restore' && cur.self && !ok.length
      ? { message: made.length ? `You are back on "${title}".` : `Your tag on "${title}" could not be put back.`, lines: [] }
      : req.mode === 'restore' && !cur.manager
      ? { message: `The tags are back on "${title}". ${T.ONLY_OPENERS}`, lines: [] }
      : req.mode === 'restore' ? { message: taggedNames.length ? `${listWords(taggedNames)} ${taggedNames.length === 1 ? 'is' : 'are'} tagged on "${title}" again.` : `No tag was put back on "${title}".`, lines: heldLines }
        : addWords(title, cur.manager, taggedNames, heldLines);
    const after = { title, docId: cur.docId, tagIds: made.map(m => m.tagId), userIds: made.map(m => m.userId) };
    return { outcome: 'landed', answer: { status: 200, body: { ok: true } }, after, afterPrint: C.printOf({ tagIds: after.tagIds.slice().sort((a, c) => a - c) }),
      message: w.message, lines: w.lines };
  },
  async landed(sql, row, item) {
    const T = tags();
    const req = reqOf(item);
    const since = (row.card && row.card.createdAt) || null;
    const made = req.mode === 'restore'
      ? await T.liveTags(sql, row, docIdOf(item), req.tagIds)
      : await T.landedTags(sql, row, docIdOf(item), (req.people || []).map(p => p && p.id), since);
    // The attempt reached the store (its ref was noted with it): done, whatever it stored, so a card cut
    // off after its change reads the same whoever could open the file. A card from before the ref: its tags.
    if (!made.length && !(await T.attempted(sql, row, refOf(row, item)))) return { landed: false };
    const after = { title: titleOf(item), docId: docIdOf(item), tagIds: made.map(m => m.tagId), userIds: made.map(m => m.userId) };
    return { landed: true, after, afterPrint: C.printOf({ tagIds: after.tagIds.slice().sort((a, c) => a - c) }),
      message: `Tagged on "${after.title}". ${T.ONLY_OPENERS}` };
  },
};

/** Which of `ids` hold a live tag on the file. */
async function liveUsers(sql, co, docId, ids) {
  const r = await sql`SELECT DISTINCT user_id FROM mathis_library_tags
    WHERE company_code = ${co} AND doc_id = ${Number(docId)} AND user_id = ANY(${idsOf(ids)}::int[]) AND removed_at IS NULL`;
  return new Set((Array.isArray(r) ? r : (r && r.rows) || []).map(x => Number(x.user_id)));
}

/** The people a removal's Undo would put back: the tombstones' own people. */
async function restoreUsers(sql, authz, docId, tagIds) {
  const ids = idsOf(tagIds);
  if (!ids.length) return [];
  const r = await sql`SELECT DISTINCT user_id FROM mathis_library_tags
    WHERE company_code = ${String(authz.companyCode).toUpperCase()} AND doc_id = ${Number(docId)} AND id = ANY(${ids}::bigint[])`;
  return (Array.isArray(r) ? r : (r && r.rows) || []).map(x => Number(x.user_id));
}

const REMOVE_RUN = {
  async preflight(ctx, row, item) {
    const t = await taggerNow(ctx, item);
    if (t.error) return t;
    return { ok: true, current: t };
  },
  async run(ctx, row, item, cur) {
    const T = tags();
    const req = reqOf(item);
    const title = txt(cur.row.title) || titleOf(item);
    // Others' tags come off only on a card made by a login managing the file that still does: a card
    // that said "Only tags you made are taken off" keeps to that, even if its maker was promoted since.
    const asManager = cur.manager && req.manager === true && req.mode !== 'me';
    const ref = refOf(row, item);
    const out = req.mode === 'undo'
      ? await T.untag(ctx.sql, ctx.authz, cur.docId, { tagIds: req.tagIds, manages: asManager, ref })
      : await T.untag(ctx.sql, ctx.authz, cur.docId, { userIds: req.userIds, manages: asManager, ref });
    if (out.refused) return { outcome: 'refused', answer: { status: 409 }, message: `${out.refused} No tag was taken off.` };
    const removed = out.removed;
    let message;
    if (req.mode === 'me') message = removed.length ? `You are off "${title}". You can still open it as before.` : `You were not tagged on "${title}". Nothing was changed.`;
    else if (!asManager) message = `Done. Tags you made on "${title}" for the people named are taken off.`;
    else {
      const rows = await T.peopleRows(ctx.sql, ctx.authz, removed.map(x => x.userId));
      const names = rows.map(r => txt(r.username));
      message = names.length ? `Took ${listWords(names)} off "${title}".` : `No tag was taken off "${title}".`;
    }
    const after = { title, docId: cur.docId, tagIds: removed.map(x => x.tagId), userIds: removed.map(x => x.userId) };
    return { outcome: 'landed', answer: { status: 200, body: { ok: true } }, after, afterPrint: C.printOf({ tagIds: after.tagIds.slice().sort((a, c) => a - c) }), message };
  },
  async landed(sql, row, item) {
    const req = reqOf(item);
    const docId = docIdOf(item);
    if (!docId) return { landed: false };
    const since = (row.card && row.card.createdAt) || new Date(0).toISOString();
    const r = req.mode === 'undo'
      ? await sql`SELECT id, user_id FROM mathis_library_tags
          WHERE company_code = ${String(row.company_code).toUpperCase()} AND doc_id = ${docId} AND id = ANY(${idsOf(req.tagIds)}::bigint[])
            AND removed_by = ${Number(row.user_id)} AND removed_at >= ${since}::timestamptz`
      : await sql`SELECT id, user_id FROM mathis_library_tags
          WHERE company_code = ${String(row.company_code).toUpperCase()} AND doc_id = ${docId} AND user_id = ANY(${idsOf(req.userIds)}::int[])
            AND removed_by = ${Number(row.user_id)} AND removed_at >= ${since}::timestamptz`;
    const list = (Array.isArray(r) ? r : (r && r.rows) || []);
    // As a tag's: the attempt noted with its ref is done, whatever there was to take off.
    if (!list.length && !(await tags().attempted(sql, row, refOf(row, item)))) return { landed: false };
    const after = { title: titleOf(item), docId, tagIds: list.map(x => Number(x.id)), userIds: list.map(x => Number(x.user_id)) };
    return { landed: true, after, afterPrint: C.printOf({ tagIds: after.tagIds.slice().sort((a, c) => a - c) }),
      message: `Done. Tags on "${after.title}" are taken off.` };
  },
};

// ── Undo ────────────────────────────────────────────────────────────────────

/** Undo while the tagger still reads the file (24 hours, execute.js). */
async function undoCheck(ctx, row, item) {
  const docId = docIdOf(item);
  const { s, row: d } = docId ? await tags().readFile(ctx.sql, ctx.authz, docId) : { s: null, row: null };
  if (!d) return { reason: `${tags().NOT_OPEN.replace(/\.$/, '')}, so Undo is no longer offered.` };
  return { ok: true, current: { s, row: d } };
}

/** Undo's card: tag.add's takes the tags it made off; tag.remove's puts the tags it took off back. */
async function buildUndo(b, row, item, check) {
  const P = C.preview();
  const L = lib();
  const T = tags();
  const cur = check && check.current;
  const docId = docIdOf(item);
  if (!cur || !cur.row || !docId) return { refused: T.NOT_OPEN, kind: row.kind === ADD ? REMOVE : ADD, division: DIVISION };
  const title = txt(cur.row.title) || titleOf(item);
  const manager = L.manageableBy(cur.s, cur.row);
  const after = item.after && typeof item.after === 'object' ? item.after : {};
  const tagIds = idsOf(after.tagIds);
  const rows = manager ? await T.peopleRows(b.sql, b.authz, idsOf(after.userIds)) : [];
  const who = manager ? (rows.length ? listWords(rows.map(r => txt(r.username))) : 'No one') : (reqOf(item).mode === 'me' ? 'You' : 'The people this card named');
  // docs8 F2: the people by name, as chips, only where the card names them (a manager's).
  const whoRow = manager && rows.length ? peopleRow(P, 'People', rows.map(r => txt(r.username))) : P.row('people', 'People', who);
  if (row.kind === ADD) {
    const kind = REMOVE;
    const card = P.baseCard(b, { kind, division: DIVISION, title: `Take the tags off ${title}`, record: title, summary: `${title} \u00b7 ${who}` });
    card.blocks.push({ heading: 'Library', rows: [P.row('file', 'File', title), whoRow] });
    P.section(card, 'afterwards', 'Afterwards', ['It leaves their Shared with me list. Whoever could open it still can',
      'Undo (for 24 hours) puts the tags back, for anyone who can still open the file']);
    return {
      kind, verb: 'untag', division: DIVISION, record: title, card,
      items: [{ kind, division: DIVISION, recordId: `${docId}:${b.ctx.actionId}`, basePrint: filePrint(docId), before: { title, docId }, after: { title, docId },
        request: { mode: 'undo', docId, tagIds, manager, asked: namedOf(item) } }],
    };
  }
  const kind = ADD;
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Put the tags back on ${title}`, record: title, summary: `${title} \u00b7 ${who}` });
  card.blocks.push({ heading: 'Library', rows: [P.row('file', 'File', title), whoRow] });
  P.section(card, 'afterwards', 'Afterwards', [manager ? 'Only people who can still open the file get their tag back' : T.ONLY_OPENERS,
    'A tag never lets anyone open a file', 'Undo (for 24 hours) takes the tags off']);
  return {
    kind, verb: 'tag', division: DIVISION, record: title, card,
    items: [{ kind, division: DIVISION, recordId: `${docId}:${b.ctx.actionId}`, basePrint: filePrint(docId), before: { title, docId }, after: { title, docId },
      request: { mode: 'restore', docId, tagIds, manager, asked: namedOf(item) } }],
  };
}

// ── The registry entries ────────────────────────────────────────────────────

const ADD_SEES = { rows: ['file', 'people', 'note'], sections: ['cant_open', 'afterwards'] };
const REMOVE_SEES = { rows: ['file', 'people'], sections: ['afterwards'] };
const every = sees => C.cardFields({ sales: sees, level1: sees, level2: sees, level3: sees, admin: sees, platform: sees });
const policy = (authz, division) => B().libraryPolicy(authz, division);
const cardTier = (authz, division) => B().cardTier(authz, division);
const touched = (row, item) => {
  const id = docIdOf(item);
  return { kind: 'lib', divisions: [DIVISION], ids: id ? [String(id)] : [] };
};
const NO_UNDO_LEVEL = 'Undo is not available: your login has no Mathis library now.';

const KINDS = {
  [ADD]: Object.assign({
    key: ADD, family: 'tags', records: 'lib', verb: 'tag', danger: false, tool: 'propose_tag_people',
    policy, cardTier, cardFields: every(ADD_SEES),
    inverse: () => REMOVE,
    noUndoAtLevel: () => NO_UNDO_LEVEL,
    confirmText: null,
    touched,
    goneMessage: () => 'That file is no longer there. No one was tagged.',
    undoCheck, buildUndo,
  }, ADD_RUN),
  [REMOVE]: Object.assign({
    key: REMOVE, family: 'tags', records: 'lib', verb: 'untag', danger: false, tool: 'propose_untag',
    policy, cardTier, cardFields: every(REMOVE_SEES),
    inverse: () => ADD,
    noUndoAtLevel: () => NO_UNDO_LEVEL,
    confirmText: null,
    touched,
    goneMessage: () => 'That file is no longer there. Nothing was changed.',
    undoCheck, buildUndo,
  }, REMOVE_RUN),
};

const BUILDERS = {
  propose_tag_people: (b, input) => buildAdd(b, input),
  propose_untag: (b, input) => buildRemove(b, input),
};

module.exports = { ADD, REMOVE, DIVISION, TOOLS, KINDS, BUILDERS, ASK_WHO, ASK_WHO_OFF, NOTE_NOT_TYPED, WIDER, NOT_TAGGED_ME, DRAFT_FIRST,
  _test: { whichPeople, noteOf, restoreUsers, peopleWords, refOf, namedOf } };
