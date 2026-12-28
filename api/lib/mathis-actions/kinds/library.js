'use strict';
/**
 * docs8 B: a file filed in the user's Mathis library from chat (library.file):
 * into one of their library folders, and for who may read it (Only me; a
 * division they hold, from a level up to their own there; or, for a company
 * admin, the whole company). The write is the Library drawer's own
 * (mathis-library.js updateDoc), in process as the confirming login, so the
 * drawer's rules hold whatever this card says.
 *
 *   library.file   updateDoc(id, { visibility, division, minLevel, folderId })
 *
 * Who: whoever may re-file it in the drawer (managesFiling: its owner, level 3
 * or admin where it is filed, a company admin for a company file), to a place
 * the drawer offers them (targetsFor). Levels are the library's three tiers:
 * "everyone" (sales included), "level 1 and up", "level 3 and admins only";
 * any other level is asked, never mapped. Inside a folder a filing is never
 * wider than the folder; out of a narrower folder only for a login who could
 * file it there. A change that lets more people read it carries a tick box.
 *
 * Filed under the division 'library'. The card shows the file, its folder and
 * who can read it: no money at any level.
 */

const C = require('./common');

const { txt } = C;
const KIND = 'library.file';
const DIVISION = 'library';
const lib = () => require('../../mathis-library');
const files = () => require('../files');

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const N = description => ({ type: ['number', 'string'], description });

/** One file, by one way of naming it (a place's card files one file). */
const FILE_ONE_REF = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attached:   N('A file attached to THIS message, by its position: 1, 2 or 3.'),
    library_id: N('A library document id, only one shown to you on this turn: an attached file, a library search or read result, or a choice the user picked.'),
    title:      S(200, 'A library document by its title or file name, exactly as the user typed it.'),
    earlier:    S(200, 'A file the user attached to an earlier message of this conversation, by its title or what it is (for example "receipt"), as the user said it, or "file #<id>" exactly as the user sent it back from a question.'),
  },
};

const TOOLS = [
  {
    name: 'propose_library_filing', kind: KIND, family: 'places', verb: 'file', danger: false, ledger: 'only:owner', home: DIVISION, places: true,
    description: 'Prepare filing ONE file in the user\'s Mathis library, for the user to confirm: into one of their library folders, and for who may read it (only me; a division they hold, from a level up; or, for a company admin, the whole company). The file is one attached to this message or an earlier one, or a library file they can read. Give the folder, the division and the level only as the user typed them. Library levels are "everyone" (sales included), "level 1 and up" and "level 3 and admins only"; for any other level the server asks. A job\'s Documents is propose_file_to_documents. Nothing changes until they press Confirm on the card.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      file: FILE_ONE_REF,
      folder: S(120, 'The library folder, by its name or its place ("Jobs 2026 \u203a Specs") as the user typed it; "top" for the top of the library; or "folder #<id>" exactly as the user sent it back from a question. Leave it out to keep the folder.'),
      who: { type: 'string', enum: ['only_me', 'division', 'company'], description: 'Who may read it, only when the user said: only me, a division, or the whole company. Leave it out to keep who can read it.' },
      division: S(40, 'With who=division: the division, as the user typed it.'),
      level: S(40, 'The level, as the user typed it ("level 1 and up", "level 3", "everyone").'),
    }, required: ['file'] }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

const NO_LIB = 'Your login has no Mathis library.';
const TIER_OF = { sales: 'sales', basic: 'level1', full: 'level3' };

/** Any login with a Mathis library may ask; what it may file is the drawer's rule, checked on the file. */
function libraryPolicy(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (division !== DIVISION) return { ok: false, tier: 'none', reason: 'A library filing is the library\'s.' };
  const s = lib().libraryScope(authz);
  if (!s) return { ok: false, tier: 'none', reason: NO_LIB };
  return { ok: true, tier: cardTier(authz) };
}

/** A card is read at the login's best library level (every tier sees the same fields). */
function cardTier(authz) {
  if (!authz) return 'none';
  if (authz.isPlatformAdmin) return 'platform';
  const s = lib().libraryScope(authz);
  return s ? (TIER_OF[s.best] || 'level1') : 'none';
}

// ── Reading ─────────────────────────────────────────────────────────────────

const at = v => (v ? new Date(v).toISOString() : null);
const num = v => (v == null ? null : Number(v));
const filingOf = r => ({ visibility: r.visibility, division: r.division || null, minLevel: r.min_level || r.minLevel || null });
const docPrint = r => C.printOf(r ? { title: txt(r.title), visibility: r.visibility, division: r.division || null, min_level: r.min_level,
  folder_id: num(r.folder_id), updated_at: at(r.updated_at) } : null);

/** The document as this login may read it now (the drawer's read rule), with the scope it was read in. */
async function readRow(sql, authz, id) {
  const L = lib();
  const s0 = L.libraryScope(authz);
  if (!s0) return { s: null, row: null };
  const s = await L.withFolders(sql, s0);
  const row = await L._plans.readableRow(sql, s, Number(id));
  return { s, row };
}

/**
 * The document as stored, with no sign-in (did an interrupted change land?).
 * A file in the trash reads as none: its live filing is private to its
 * uploader while it is there, which must never pass for a filing that landed.
 */
async function rawRow(sql, co, id) {
  const r = await sql`SELECT id, title, visibility, division, min_level, folder_id, updated_at
    FROM mathis_library_docs WHERE id = ${Number(id)} AND company_code = ${String(co).toUpperCase()} AND deleted_at IS NULL`;
  return (Array.isArray(r) ? r : (r && r.rows) || [])[0] || null;
}

/** A readable folder's place from the top ("Jobs 2026 \u203a Specs"); "Top of your library" for none. */
async function folderPath(sql, s, id) {
  if (id == null) return 'Top of your library';
  const L = lib();
  const chain = L._plans.chainOf(s, id);
  if (!chain.length || !chain.every(f => L.folderReadable(s, f.id))) return 'A folder you can read';
  const ids = chain.map(f => f.id);
  const r = await sql`SELECT id, name FROM mathis_library_folders WHERE company_code = ${s.companyCode} AND id = ANY(${ids}::bigint[])`;
  const names = new Map((Array.isArray(r) ? r : (r && r.rows) || []).map(x => [Number(x.id), txt(x.name)]));
  return chain.slice().reverse().map(f => names.get(f.id) || '').join(' \u203a ');
}

/** Who can read a filing, in the library's own words. */
function whoWords(f, s) {
  const L = lib();
  if (f.visibility === 'private') return 'Only me';
  // "Everyone in Paving, sales included", never "Everyone in Paving, everyone there, ...".
  const lvl = f.minLevel === 'sales' ? 'sales included' : (L.LEVEL_WORDS[f.minLevel] || '');
  if (f.visibility === 'division') return `Everyone in ${L.DIVISION_NAMES[f.division] || f.division}, ${lvl}`;
  if (f.visibility === 'company') return `Everyone in the company, ${lvl}`;
  return L._test.accessWords(f, s);
}

// ── What the user typed ─────────────────────────────────────────────────────

const PRIVATE_RE = /\b(?:only\s+me|just\s+me|private(?:ly)?|myself|only\s+for\s+me|nobody\s+else|no\s+one\s+else)\b/i;
const COMPANY_RE = /\b(?:whole\s+company|entire\s+company|company[\s-]?wide|everyone\s+in\s+the\s+company|all\s+of\s+the\s+company|the\s+company)\b/i;
const TOP_RE = /^\s*(?:the\s+)?(?:top(?:\s+of\s+(?:my|the)\s+(?:mathis\s+)?library)?|no\s+folder|out\s+of\s+(?:the|its|this|that)\s+folder|root)\s*$/i;
const FOLDER_PICK = /^\s*folder\s*#\s*(\d{1,15})\s*$/i;

/**
 * A level as the library has it, from the user's words: 'sales', 'basic',
 * 'full', 'ask' (a level that is not one of the three: never mapped), or null.
 */
function levelOf(text) {
  const t = txt(text).toLowerCase();
  if (!t.trim()) return null;
  // A level that is not one of the three is asked, whatever else is said
  // ("everyone at level 2" is never read as everyone); then the narrower
  // level first, so mixed words never widen.
  if (/\b(?:level|lvl)\s*-?\s*[02456789]\b|\blevel\s+(?:two|four|five)\b|\bl\s*-?\s*[2456]\b/.test(t)) return 'ask';
  if (/\b(?:level|lvl|l)\s*-?\s*3\b|\blevel\s+three\b|\badmins?\b|\badministrators?\b/.test(t)) return 'full';
  if (/\b(?:level|lvl|l)\s*-?\s*1\b|\blevel\s+one\b|\bbasic\b/.test(t)) return 'basic';
  if (/\b(?:sales|everyone|everybody|anyone|all\s+levels|every\s+level)\b/.test(t)) return 'sales';
  return null;
}

/**
 * The words with the names in them taken out: the file's title and file
 * name, the folder named and anything in quotes. "Sales" in "Sales Tax
 * Summary", or "Admin" in a folder "Admin Docs", is a name, never a level.
 */
function withoutNames(text, names) {
  let t = txt(text).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"');
  t = t.replace(/"[^"]{1,200}"/g, ' ');
  const list = [];
  for (const n of names || []) {
    const one = txt(n).replace(/[\u2018\u2019]/g, "'").trim();
    if (!one) continue;
    list.push(one);
    const bare = one.replace(/\.[a-z0-9]{1,5}$/i, '').trim();
    if (bare && bare !== one) list.push(bare);
    const spaced = bare.replace(/[-_]+/g, ' ').trim();
    if (spaced && spaced !== bare) list.push(spaced);
  }
  list.sort((a, b) => b.length - a.length);
  for (const n of list) {
    const re = new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'gi');
    t = t.replace(re, ' ');
  }
  return t;
}

/**
 * The level the user's words name, newest first: the message, then the
 * chain's answers newest first, then the request that began it. A level
 * that is not one of the three ('ask') stands until a later answer names
 * one; an answer that names none ("just Paving please") never settles it.
 * The model's level input is never read: only what was typed.
 */
function levelSaid(b, names) {
  const chain = Array.isArray(b.ctx.chain) ? b.ctx.chain.map(String) : b.typed.slice(1);
  const order = [txt(b.ctx.message)].concat(chain.slice(1).reverse(), chain.slice(0, 1));
  for (const t of order) {
    const l = levelOf(withoutNames(t, names));
    if (l) return l;
  }
  return null;
}

/** Who a typed request shares with, for a tool that has no "who" input: 'only_me', 'company', 'division' or null. */
function whoTyped(message) {
  const t = txt(message);
  if (!t.trim()) return null;
  if (PRIVATE_RE.test(t)) return 'only_me';
  const sharing = /\b(?:shar(?:e|es|ed|ing)|visible|readable|let\s+(?:\w+\s+){1,4}read|for\s+everyone)\b/i.test(t);
  if (!sharing) return null;
  if (COMPANY_RE.test(t)) return 'company';
  return 'division';
}

/** The division a target names, as typed: its key, its name or its words. */
function divisionNamed(b, targets, said) {
  const P = C.preview();
  const R = require('../resolve');
  const want = txt(said).toLowerCase().replace(/\s+/g, ' ').trim();
  const typed = new Set(b.typed.flatMap(t => R.tokens(t)));
  const fits = t => {
    if (P.divisionTyped(b, t.division)) return true;
    const words = R.tokens(t.name);
    return words.length > 0 && words.every(w => typed.has(w)) || typed.has(t.division);
  };
  const list = targets.filter(t => t.visibility === 'division');
  const byWord = want ? list.filter(t => t.division === want || t.name.toLowerCase() === want || R.tokens(t.name)[0] === R.tokens(want)[0]) : [];
  const hit = byWord.filter(fits);
  if (hit.length === 1) return hit[0];
  const any = list.filter(fits);
  return any.length === 1 ? any[0] : null;
}

/** The buttons of the level question, capped by what the asker holds there. */
function levelChoices(max) {
  const L = lib();
  const rank = { sales: 1, basic: 2, full: 3 };
  const out = ['basic', 'full'].filter(l => rank[max] >= rank[l]).map(l => ({ label: L.LEVEL_WORDS[l], value: L.LEVEL_WORDS[l] }));
  return out.length ? out : [{ label: L.LEVEL_WORDS.sales, value: L.LEVEL_WORDS.sales }];
}

/** The level question, in the words of the buttons it offers. */
function levelQuestion(t) {
  const L = lib();
  const P = C.preview();
  const choices = levelChoices(t.maxLevel);
  if (choices.length > 1) {
    return P.needs('level', `Library files are shared by level: ${wordsOr(choices.map(c => c.label))}. Which one in ${t.name}?`, choices);
  }
  const only = choices[0].label;
  const wider = choices[0].value === L.LEVEL_WORDS.sales ? ', which is wider than the level you named' : '';
  return P.needs('level', `Library files are shared by level, and in ${t.name} you can share a file only for ${only}${wider}. Share it for ${only}?`, choices);
}
const wordsOr = list => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')}, or ${list[list.length - 1]}`);

/**
 * Who may read it, from the user's words: a filing { visibility, division,
 * minLevel } (to check with resolveTarget), null for no change, or a
 * question / refusal.
 */
function whoFrom(b, inp, s, cur, names) {
  const P = C.preview();
  const L = lib();
  const targets = L.uploadTargets(b.authz);
  const typedAll = b.typed.join(' \n ');
  // The newest level typed wins: an answer to the level question over the
  // request's 'level 2'; a level that is not one of the three is asked until
  // an answer names one (docs8 B-12).
  const level = levelSaid(b, names);
  let vis = null;
  if (inp.who === 'only_me' && PRIVATE_RE.test(typedAll)) vis = 'private';
  else if (inp.who === 'company' && COMPANY_RE.test(typedAll)) vis = 'company';
  else if (inp.who === 'division' || txt(inp.division).trim()) vis = 'division';
  else if (level && level !== 'ask' && cur.visibility !== 'private') vis = cur.visibility;
  if (!vis) return { none: true };
  if (vis === 'private') return { filing: { visibility: 'private', division: null, minLevel: 'basic' } };
  let t;
  if (vis === 'company') {
    t = targets.find(x => x.visibility === 'company');
    if (!t) return { refused: 'Only a company admin can file a document for the whole company.' };
  } else if (cur.visibility === 'division' && !txt(inp.division).trim() && inp.who !== 'division') {
    t = targets.find(x => x.visibility === 'division' && x.division === cur.division);
    if (!t) return { refused: 'A document can only be filed to a division you hold.' };
  } else {
    t = divisionNamed(b, targets, inp.division);
    if (!t) {
      const list = targets.filter(x => x.visibility === 'division');
      if (!list.length) return { refused: 'A document can only be filed to a division you hold.' };
      if (txt(inp.division).trim() && b.inTyped(inp.division) && list.length) {
        // Named, but not a division this login holds: the library's words.
        const named = list.some(x => x.name.toLowerCase() === txt(inp.division).toLowerCase().trim());
        if (!named) return { refused: 'A document can only be filed to a division you hold.' };
      }
      return { needs: P.needs('division', 'Share it with which division?', list.map(x => ({ label: x.name, value: x.name }))) };
    }
  }
  if (level === 'ask') return { needs: levelQuestion(t) };
  // No level said: the drawer's own default (level 1 and up, or the asker's
  // own level where that is lower); the card and its tick box name it.
  const minLevel = level || (cur.visibility === t.visibility && cur.division === (t.division || null) ? cur.minLevel : null);
  return { filing: { visibility: t.visibility, division: t.division || null, minLevel } };
}

/** The folder the user's words name: { id } (null: the top), { keep }, or a question / refusal. */
async function folderFrom(b, inp, s) {
  const F = files();
  const raw = txt(inp.folder).trim();
  if (!raw) return { keep: true };
  if (TOP_RE.test(raw)) return b.inTyped(raw) || /\btop\b/i.test(b.typed.join(' ')) ? { id: null } : { keep: true };
  const pick = FOLDER_PICK.exec(raw);
  const L = lib();
  if (pick) {
    const id = Number(pick[1]);
    const re = new RegExp(`(^|[^a-z0-9])folder\\s*#\\s*0*${id}(?![0-9])`, 'i');
    if (!b.typed.some(t => re.test(t))) return { error: `"${raw.slice(0, 60)}" is not a folder the user picked. Ask them which folder.` };
    if (!L.folderReadable(s, id)) return { refused: L.NO_FOLDER };
    return { id };
  }
  const name = raw.replace(/\b(?:my|our|the|mathis|library|folder)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!name) {
    const pool = await readableFolders(b.sql, s);
    if (!pool.length) return { refused: 'You have no library folder you can file into. The file can stay at the top of your library.' };
    return { needs: F.needsMany('folder', 'Which library folder?', pool.slice(0, 12).map(f => ({ label: f.path, value: `folder #${f.id}` })), 12) };
  }
  if (!b.inTyped(name)) return { error: `"${name.slice(0, 60)}" is not how the user named the folder. Use the name they typed, or ask them.` };
  const found = await L.folderSources(b.sql, b.authz, name, { max: 1 });
  if (!found.folders.length) return { refused: 'No library folder of that name is one you can read.' };
  if (found.folders.length > 1) {
    return { needs: F.needsMany('folder', `Which "${name.slice(0, 60)}" folder in your library? More than one you can read has that name.`,
      found.folders.slice(0, 12).map(f => ({ label: `${f.path.join(' \u203a ')} (${f.access})`, value: `folder #${f.id}` })), 12) };
  }
  return { id: found.folders[0].id };
}

/** The folders this login may read, each with its place: for the folder question. */
async function readableFolders(sql, s) {
  const r = await sql`SELECT id, name FROM mathis_library_folders WHERE company_code = ${s.companyCode} ORDER BY id`;
  const names = new Map((Array.isArray(r) ? r : (r && r.rows) || []).filter(x => lib().folderReadable(s, Number(x.id))).map(x => [Number(x.id), txt(x.name)]));
  const out = [];
  for (const id of names.keys()) {
    const chain = lib()._plans.chainOf(s, id);
    if (!chain.every(f => names.has(f.id))) continue;
    out.push({ id, path: chain.slice().reverse().map(f => names.get(f.id)).join(' \u203a ') });
  }
  return out.sort((a, c) => a.path.localeCompare(c.path) || a.id - c.id);
}

// ── Building the card ───────────────────────────────────────────────────────

const RANK = { sales: 1, basic: 2, full: 3 };
const MOVE_OUT = 'You can\'t move this out of its folder: it would become visible to more people than you can share with.';

/** Does every reader of `after` already read `before`? Each is a list of filings a reader must pass. */
function narrowerOrSame(after, before) {
  const { within } = lib()._test;
  return before.every(c => after.some(a => within(a, c)));
}

/**
 * The sharing words of this request (Q19): this message's; or, on the
 * answer to a question this request raised ("level 1 and up", a pressed
 * button), the chain's newest first, then the request that began it, as
 * levelSaid reads levels. An answer that says who itself ("only me", the
 * whole company) is never filled from older words.
 */
function shareSaid(b) {
  const I = require('../intent');
  const now = I.shareWordsOf(b.ctx.message);
  if (now) return now;
  const m = txt(b.ctx.message);
  if (PRIVATE_RE.test(m) || COMPANY_RE.test(m)) return null;
  const chain = Array.isArray(b.ctx.chain) ? b.ctx.chain.map(String) : [];
  for (const t of chain.slice(1).reverse().concat(chain.slice(0, 1))) {
    const w = I.shareWordsOf(t);
    if (w) return w;
  }
  return null;
}

/**
 * The card. `preset` (Undo): { docId, filing, folderId } put back exactly,
 * with the same checks as a typed request.
 */
async function buildFiling(b, input, preset) {
  const P = C.preview();
  const F = files();
  const L = lib();
  // Q19: "share this with Paving, level 1 and up", with who or the division
  // left out: the typed sharing words fill them (one division as typed, or
  // the whole company), as the gate read them; never over what the model
  // gave. So a division the login does not hold is refused, not asked about
  // among its own. The level is read from the typed words as always, and
  // every check below still holds.
  const inp = Object.assign({}, input || {});
  const said = !preset ? shareSaid(b) : null;
  if (said && !inp.who && !txt(inp.division).trim()) inp.who = said.who;
  if (said && said.division && inp.who === 'division' && !txt(inp.division).trim()) inp.division = said.division;
  const kind = KIND;
  const division = DIVISION;
  const s0 = L.libraryScope(b.authz);
  if (!s0) return { refused: NO_LIB, kind, division };
  let src;
  const notes = [];
  if (preset) {
    src = await L.fileSource(b.sql, b.authz, preset.docId);
    if (!src) return { refused: F.NO_SUCH_FILE, kind, division };
  } else {
    if (inp.many) notes.push('Mathis files one file per card in the library: this card is for the first. Confirm it, then ask for the next.');
    const one = await F.placeSource(b, inp.file, kind, division);
    if (!one.src) return one;
    src = one.src;
    notes.push(...(one.notes || []));
  }
  const { s, row } = await readRow(b.sql, b.authz, src.meta.id);
  if (!row) return { refused: F.NO_SUCH_FILE, kind, division };
  if (row.status === 'uploading') return { refused: 'Still being uploaded or read. Ask again once it is ready.', kind, division };
  if (row.kind === L.PLAN_KIND) return { refused: 'A plan set is filed from the Library drawer, where its job link is kept with it.', kind, division };
  if (!L.manageableBy(s, row)) return { refused: 'You can read this document but not change it.', kind, division };

  const cur = filingOf(row);
  const from = row.folder_id == null ? null : Number(row.folder_id);
  let filing = cur;
  let to = from;
  if (preset) {
    filing = preset.filing;
    to = preset.folderId == null ? null : Number(preset.folderId);
  } else {
    const fileRef = inp.file && typeof inp.file === 'object' ? inp.file : {};
    const who = whoFrom(b, inp, s, cur, [row.title, row.filename, inp.folder, fileRef.title, fileRef.filename, fileRef.name]);
    if (who.refused) return { refused: who.refused, kind, division };
    if (who.needs) return F.withKind(who.needs, kind, division, b, [src.meta.id]);
    if (who.filing) filing = who.filing;
    const where = await folderFrom(b, inp, s);
    if (where.error) return { error: where.error };
    if (where.refused) return { refused: where.refused, kind, division };
    if (where.needs) return F.withKind(where.needs, kind, division, b, [src.meta.id]);
    if (!where.keep) to = where.id;
  }
  const same = (a, c) => a.visibility === c.visibility && (a.division || null) === (c.division || null) && (a.minLevel || null) === (c.minLevel || null);
  let refiled = !same(filing, cur);
  if (refiled) {
    if (filing.visibility === 'private' && Number(row.owner_id) !== s.userId) {
      return { refused: 'Only the person who uploaded a document can make it private.', kind, division };
    }
    try {
      filing = L._plans.resolveTarget(s, filing, 'document');
    } catch (err) {
      if (err instanceof L.LibraryError) return { refused: err.message, kind, division };
      throw err;
    }
    refiled = !same(filing, cur);
  }
  const moving = to !== from;
  if (!refiled && !moving) {
    const here = from == null ? '' : ` (${await folderPath(b.sql, s, from)})`;
    // Q19: asked to share it as it is already shared: say so, not "say who".
    if (said && cur.visibility !== 'private' && said.who === cur.visibility) {
      return { refused: `"${txt(row.title)}" is already shared that way in your library${here}: ${whoWords(cur, s)}. There is nothing to change.`, kind, division };
    }
    return { refused: `"${txt(row.title)}" is already in your library${here}: ${whoWords(cur, s)}. Say who to share it with, or which folder, if you want that.`, kind, division };
  }
  // Rule A: a file Mathis made from records some levels are not shown is
  // never filed for them. Until a made file records which divisions' records
  // it came from (lane C), the level alone cannot say who may read it (a
  // Turf level 3 file shared with Paving level 3), so a made file is never
  // shared from here, as it is never posted or made the logo.
  if (src.madeFromTier && src.madeKeys == null && refiled && filing.visibility !== 'private') {
    return { refused: 'Mathis made this file from company records, so it stays private to you in your library: it cannot be shared from here yet.', kind, division };
  }
  // docs8 D (D2): a saved made file, which keeps what it was made from, goes
  // only where every reader of its filing and of every folder above it meets
  // those keys (the drawer's own check, mathis-library.js updateDoc).
  if (src.madeKeys != null && (refiled || to !== from)) {
    try {
      await L._made.madeFilingCheck(b.sql, s, b.authz, src.madeKeys, filing, to);
    } catch (err) {
      if (err instanceof L.LibraryError) return { refused: err.message, kind, division };
      throw err;
    }
  }
  // The folder: readable, and never narrower than what goes in it.
  if (moving && to != null && !L.folderReadable(s, to)) return { refused: L.NO_FOLDER, kind, division };
  if (refiled && to != null) {
    const folder = s.folders.byId.get(to);
    if (!folder || !L._test.within(filing, folder)) {
      return { refused: L._plans.notWithin('file', folder || { visibility: 'private' }, s).message, kind, division };
    }
  }
  if (moving && from != null && !(to != null && L._plans.chainOf(s, to).some(f => f.id === from))
      && !refiled && !L._plans.canFileAt(s, row, row.owner_id)) {
    return { refused: MOVE_OUT, kind, division };
  }

  // Who reads it before and after: its own filing and every folder above it.
  const chainBefore = L._plans.chainOf(s, from);
  const chainAfter = L._plans.chainOf(s, to);
  const widens = !narrowerOrSame([filing].concat(chainAfter), [cur].concat(chainBefore));
  const whoAfter = whoWords(filing, s);
  const pathBefore = await folderPath(b.sql, s, from);
  const pathAfter = await folderPath(b.sql, s, to);
  const title = txt(row.title) || txt(row.filename) || 'the file';
  const card = P.baseCard(b, { kind, division, title: preset ? `Put back ${title} in your library` : `File ${title} in your library`, record: title,
    summary: `${pathAfter} \u00b7 ${whoAfter}` });
  card.blocks.push({ heading: 'Library', rows: [
    P.row('file', 'File', title),
    P.row('folder', 'Folder', pathAfter, moving ? { before: pathBefore } : {}),
    P.row('who', 'Who can read it', whoAfter, refiled ? { before: whoWords(cur, s) } : {}),
  ] });
  const limits = chainAfter.length && filing.visibility !== 'private' ? ` As far as its folder (${L._test.accessWords(chainAfter[0], s)}) lets them.` : '';
  P.section(card, 'afterwards', 'Afterwards', [
    filing.visibility === 'private' ? 'Only you can read it, and Mathis when you ask.' : `${whoAfter} can read it, and Mathis when any of them asks.${limits}`,
    'Nothing is copied: the one library file is filed again.',
    'Undo (for 24 hours, while no one changes it) puts it back as it was.',
  ]);
  // Several files attached ("share these with Paving"): the card is for one;
  // it says so, and that the others are not changed (the Documents route's
  // own note, inp.many, says it already).
  const sent = (b.ctx.attachments || []).length || (Array.isArray(b.ctx.carriedAttached) ? b.ctx.carriedAttached.length : 0);
  if (!preset && !inp.many && sent > 1) {
    notes.push(`Mathis files one file per card in the library: this card is for "${title}" only. ${sent === 2 ? 'The other file attached is' : `The other ${sent - 1} files attached are`} not changed: confirm this one, then ask for the next.`);
  }
  card.notes = notes;
  if (widens) {
    card.ack = { key: 'audience', label: filing.visibility === 'private' ? 'Only you will be able to read this file.'
      : `${whoAfter}, and Mathis when any of them asks, will be able to read this file.${limits}` };
  }
  const after = { visibility: filing.visibility, division: filing.division || null, minLevel: filing.minLevel, folderId: to };
  return {
    kind, verb: 'file', division, record: title, card,
    items: [{ kind, division, recordId: String(row.id), basePrint: docPrint(row),
      before: { title, visibility: cur.visibility, division: cur.division, minLevel: cur.minLevel, folderId: from, ownerId: Number(row.owner_id) },
      after,
      request: { patch: Object.assign(refiled ? { visibility: filing.visibility, division: filing.division, minLevel: filing.minLevel } : {},
        moving ? { folderId: to } : {}), needsAck: widens } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const holds = (r, after) => r && r.visibility === after.visibility && (r.division || null) === (after.division || null)
  && r.min_level === after.minLevel && num(r.folder_id) === (after.folderId == null ? null : Number(after.folderId));
const doneMessage = (item, s) => `Filed "${item.before.title}" in your library: ${whoWords(item.after, s)}.`;

const RUN = {
  async preflight(ctx, row, item) {
    const { s, row: d } = await readRow(ctx.sql, ctx.authz, item.record_id);
    if (!d) return { stale: true, why: `"${item.before.title}" is no longer a file you can open. Nothing was changed.` };
    if (docPrint(d) !== item.base_print) return { stale: true };
    // The folders above it, as they are now: a folder narrowed or widened
    // since the card was made can make this filing widen who reads it, and a
    // card made with no tick box never does that.
    const req = item.request || {};
    if (!req.needsAck && s) {
      const L = lib();
      const after = item.after || {};
      const to = after.folderId == null ? null : Number(after.folderId);
      const from = d.folder_id == null ? null : Number(d.folder_id);
      const filing = { visibility: after.visibility, division: after.division || null, minLevel: after.minLevel };
      const widens = !narrowerOrSame([filing].concat(L._plans.chainOf(s, to)), [filingOf(d)].concat(L._plans.chainOf(s, from)));
      if (widens) return { stale: true, why: 'Who can read it changed since this card was made. Nothing was changed.' };
    }
    return { ok: true, current: d };
  },
  async run(ctx, row, item) {
    const L = lib();
    try {
      await L.updateDoc(ctx.sql, ctx.authz, Number(item.record_id), item.request.patch || {});
    } catch (err) {
      if (err instanceof L.LibraryError) {
        if (err.status === 404) return { outcome: 'refused', answer: { status: 404 }, message: `"${item.before.title}" is no longer a file you can open. Nothing was changed.` };
        return { outcome: 'refused', answer: { status: err.status === 400 ? 400 : err.status === 409 ? 409 : 403 }, message: err.message };
      }
      console.error('[mathis-actions] library filing failed:', err.message);
      return { outcome: 'error', answer: { status: 500 } };
    }
    const { s, row: d } = await readRow(ctx.sql, ctx.authz, item.record_id);
    return { outcome: 'landed', answer: { status: 200, body: { ok: true } }, after: Object.assign({}, item.after),
      afterPrint: d ? docPrint(d) : null, message: doneMessage(item, s) };
  },
  async landed(sql, row, item) {
    const d = await rawRow(sql, row.company_code, item.record_id);
    if (!d || !holds(d, item.after) || docPrint(d) === item.base_print) return { landed: false };
    return { landed: true, after: Object.assign({}, item.after), afterPrint: docPrint(d), message: doneMessage(item, null) };
  },
};

async function undoCheck(ctx, row, item) {
  const { row: d } = await readRow(ctx.sql, ctx.authz, item.record_id);
  if (!d || docPrint(d) !== item.after_print) return { reason: `"${(item.before && item.before.title) || 'The file'}" changed since, so Undo is no longer offered.` };
  return { ok: true, current: d };
}

function buildUndo(b, row, item) {
  const bf = item.before || {};
  return buildFiling(b, null, { docId: Number(item.record_id), filing: { visibility: bf.visibility, division: bf.division || null, minLevel: bf.minLevel },
    folderId: bf.folderId == null ? null : Number(bf.folderId) });
}

// ── The registry entry ──────────────────────────────────────────────────────

const SEES = { rows: ['file', 'folder', 'who'], sections: ['afterwards'] };
const FIELDS = C.cardFields({ sales: SEES, level1: SEES, level2: SEES, level3: SEES, admin: SEES, platform: SEES });

const KINDS = {
  [KIND]: Object.assign({
    key: KIND, family: 'places', records: 'lib', verb: 'file', danger: false, tool: 'propose_library_filing',
    policy: libraryPolicy, cardTier, cardFields: FIELDS,
    inverse: () => KIND,
    noUndoAtLevel: () => 'Undo is not available at your level. Its owner can file it again from the Library drawer.',
    confirmText: null,
    touched: (row, item) => ({ kind: 'lib', divisions: [DIVISION], ids: [String(item.record_id)] }),
    goneMessage: row => `${(row.card && row.card.record) || 'The file'} is no longer a file you can open. Nothing was changed.`,
    undoCheck, buildUndo,
  }, RUN),
};

const BUILDERS = { propose_library_filing: (b, input) => buildFiling(b, input) };

module.exports = { DIVISION, KIND, TOOLS, KINDS, BUILDERS, FILE_ONE_REF, libraryPolicy, cardTier, levelOf, whoTyped,
  _test: { docPrint, levelOf, whoWords, narrowerOrSame, withoutNames, levelQuestion },
  // docs8 D: the save card (./library-save.js) asks and words as this card does.
  _made: { divisionNamed, levelSaid, whoWords, folderFrom, folderPath, readRow, docPrint, filingOf, levelChoices, levelQuestion,
    readableFolders, PRIVATE_RE, COMPANY_RE, NO_LIB, TIER_OF } };
