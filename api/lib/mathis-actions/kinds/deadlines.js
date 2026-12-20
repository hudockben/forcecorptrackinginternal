'use strict';
/**
 * The Home tab's deadlines (PR 3, G2): Turf, Paving, Kiewit Pinetree and
 * Kiewit Mansio each post them on their job page's Home tab. The writes are
 * the page's own, in-process as the confirming login:
 *   deadline.create    POST   /api/deadlines?division=  { message, deadline_date, project_name }
 *   deadline.delete    DELETE ?division=&id=   (a hard delete; red card, the message typed)
 *   deadline.restore   POST   the deleted deadline's words again (the delete's Undo; a new id)
 *
 * Who: posting is the Home tab's composer, which each page shows to the
 * levels the handler lets post (api/deadlines.js MAY_POST): Turf level 3 and
 * admin; Paving level 2 and up; Kiewit Pinetree and Kiewit Mansio level 2 and
 * up. Deleting is the Home tab's ✕, a division admin's (the handler's
 * levelFor(division) === 'admin'). Each read per division, behind
 * hasDivisionAccess (policy.levelIn); a platform admin is admin everywhere.
 *
 * A card is read at the level that sees the Home tab (cardTier): anyone else
 * in the division, sales included, sees nothing of it.
 */

const store = require('../store');
const policy = require('../policy');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');

const { txt } = C;
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);
const HOME_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
// Each page's job blobs (api/po-catalog.js DIVISION_BLOBS): a job's end date
// is read from its own.
const JOB_PREFIX = { turf: 'fct_', paving: 'fct_paving_', kiewit: 'fct_kiewit_', mansio: 'fct_mansio_' };
const ELSEWHERE = 'Deadlines are posted on the Home tab of Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio only.';
const CONFIRM_CHARS = 60;

// api/deadlines.js MAY_POST, read the same way: the levels each page shows its Home tab to.
const MAY_POST = {
  turf:   level => !['level1', 'level2', 'sales'].includes(level),
  paving: level => !['level1', 'sales'].includes(level),
  kiewit: level => ['admin', 'level3', 'level2'].includes(level),
  mansio: level => ['admin', 'level3', 'level2'].includes(level),
};
const HOME_LEVELS = { turf: 'level 3 and admin', paving: 'level 2 and up', kiewit: 'level 2 and up', mansio: 'level 2 and up' };

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const DIVISION_PROP = S(40, 'Only when the user named a division: turf, paving, kiewit (Pinetree) or mansio.');
const JOB_PROP = S(200, 'The job the deadline is for, as the user named it. Leave out when they named none.');

const TOOLS = [
  {
    name: 'propose_deadline',
    kind: 'deadline.create',
    family: 'deadline',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    homes: HOME_DIVISIONS,
    description: 'Prepare a NEW deadline on a job division\'s Home tab (the words, an optional date and an optional job) for the user to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP,
        message: S(500, 'What the deadline says, in the user\'s own words.'),
        date: S(40, 'The deadline\'s date as the user gave it (for example 1/15 or 2027-01-15). Leave out when they gave none.'),
        job: JOB_PROP,
      },
      required: ['message'],
    }),
  },
  {
    name: 'propose_deadline_delete',
    kind: 'deadline.delete',
    family: 'deadline',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    homes: HOME_DIVISIONS,
    description: 'Prepare a DELETE of a deadline on a job division\'s Home tab. The user must type the deadline\'s words (as the card shows them) to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP,
        deadline: S(500, 'The deadline, by its words as the user said them, or a choice\'s text from an earlier question.'),
        date: S(40, 'Its date, only when the user gave one.'),
        job: JOB_PROP,
      },
      required: ['deadline'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

function homeLevel(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (!HOME_DIVISIONS.includes(division)) return { ok: false, tier: 'none', reason: ELSEWHERE };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const l = policy.levelIn(authz, division);
  if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: `You do not have access to ${policy.divisionLabel(division)}.` };
  return { ok: true, tier: l };
}

/** Posting: the Home tab's composer (api/deadlines.js MAY_POST). */
function createPolicy(authz, division) {
  const t = homeLevel(authz, division);
  if (!t.ok || t.tier === 'platform') return t;
  if (!MAY_POST[division](t.tier)) {
    return { ok: false, tier: t.tier, reason: `Deadlines are posted from the ${policy.divisionLabel(division)} Home tab, which is shown to ${HOME_LEVELS[division]} only.` };
  }
  return t;
}

/** Deleting, and posting a deleted one again (its Undo): the division's admin. */
function adminPolicy(authz, division) {
  const t = homeLevel(authz, division);
  if (!t.ok || t.tier === 'platform') return t;
  if (t.tier !== 'admin') return { ok: false, tier: t.tier, reason: `Only a ${policy.divisionLabel(division)} admin can delete a deadline.` };
  return t;
}

/** The card's reader tier: their level where their page shows the Home tab, else none. */
function cardTier(authz, division) {
  if (!authz) return 'none';
  if (!division) {
    // A question before the card (which division?) names no deadline.
    const d = HOME_DIVISIONS.find(x => createPolicy(authz, x).ok);
    return d ? cardTier(authz, d) : 'none';
  }
  if (!createPolicy(authz, division).ok) return 'none';
  return policy.rowTier(authz, division);
}

// ── Reading ─────────────────────────────────────────────────────────────────

const pad2 = n => String(n).padStart(2, '0');

/** A DATE as YYYY-MM-DD, however the driver handed it over. */
function isoDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v));
  return m ? m[1] : null;
}

function shape(r) {
  if (!r) return null;
  return {
    id: Number(r.id), message: txt(r.message), deadline_date: isoDate(r.deadline_date), project_name: txt(r.project_name),
    author_user: txt(r.author_user), created_at: r.created_at instanceof Date ? r.created_at.toISOString() : (txt(r.created_at) || null),
  };
}

async function deadlines(ctx, division) {
  const r = await invoke('deadlines', { method: 'GET', query: { division }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.deadlines)) {
    return { error: C.answerWords(r.body, 'The deadlines could not be read.'), status: r.status };
  }
  return { list: r.body.deadlines.map(shape) };
}

function deadlinePrint(d) {
  return C.printOf(d ? { id: d.id, message: d.message, date: d.deadline_date, project_name: d.project_name } : null);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function dateText(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(txt(iso));
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : '';
}

const oneLine = s => txt(s).replace(/\s+/g, ' ').trim();
/** What a delete card asks to be typed: the message as the card shows it (its first 60 characters). */
function confirmOf(d) { return oneLine(d && d.message).slice(0, CONFIRM_CHARS).trim(); }

function labelOf(d) {
  return [oneLine(d.message).slice(0, 80), dateText(d.deadline_date), d.project_name].filter(Boolean).join(' \u00b7 ');
}

// A choice that names one deadline when two read alike (the same words,
// date and job, which the create card allows): who posted it and when, then
// its number.
const POSTED = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
function postedText(v) {
  const t = Date.parse(v);
  return Number.isFinite(t) ? POSTED.format(new Date(t)) : '';
}
const detailOf = d => [labelOf(d), ['posted by', d.author_user, postedText(d.created_at)].filter(Boolean).join(' ')].filter(Boolean).join(' \u00b7 ');
const idOf = text => { const m = /\s#(\d{1,10})\s*$/.exec(txt(text)); return m ? m[1] : null; };
const withoutId = text => txt(text).replace(/\s#\d{1,10}\s*$/, '');
/** Each deadline's choice text, unique among `list`: the label, more where two read alike, its number where still alike. */
function choiceLabels(list) {
  const count = f => { const n = new Map(); for (const d of list) n.set(R.norm(f(d)), (n.get(R.norm(f(d))) || 0) + 1); return n; };
  const bases = count(labelOf);
  const details = count(detailOf);
  return new Map(list.map(d => [d.id, bases.get(R.norm(labelOf(d))) === 1 ? labelOf(d)
    : details.get(R.norm(detailOf(d))) === 1 ? detailOf(d) : `${detailOf(d)} #${d.id}`]));
}
function choicesOf(list) {
  const shown = list.slice(0, R.MAX_CHOICES);
  const labels = choiceLabels(shown);
  return shown.map(d => ({ label: labels.get(d.id), value: labels.get(d.id) }));
}

/** Same words, date and job (what a near copy, and a deadline posted again, is). */
function sameDeadline(a, b) {
  return C.sameText(a.message, b.message) && (a.deadline_date || null) === (b.deadline_date || null) && C.sameText(a.project_name, b.project_name);
}

/**
 * Did an earlier attempt of this card post its deadline? Only a deadline
 * posted since this card was first confirmed (its log's first 'confirmed',
 * written before any of its POSTs), with its words, date, job and author,
 * that no other card has as its own: never one another card, or the page,
 * posted before (its Undo would delete that one).
 */
async function landedPost(sql, row, item) {
  const v = item.request.post || {};
  const f = await sql`
    SELECT MIN(created_at) AS at FROM mathis_action_log
    WHERE company_code = ${row.company_code} AND action_id = ${row.id} AND event = 'confirmed'
  `;
  const at = (rowsOf(f)[0] || {}).at;
  if (!at) return { landed: false };
  const r = await sql`
    SELECT d.id, d.message, d.deadline_date, d.project_name, d.author_user, d.created_at FROM deadlines d
    WHERE d.company_code = ${row.company_code} AND d.division = ${row.division}
      AND d.message = ${txt(v.message)} AND d.deadline_date IS NOT DISTINCT FROM ${v.deadline_date || null}::date
      AND d.project_name = ${txt(v.project_name)} AND d.author_user = ${txt(row.username)}
      AND d.created_at >= ${new Date(at).toISOString()}::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM mathis_action_items i JOIN mathis_actions a ON a.id = i.action_id
        WHERE a.company_code = ${row.company_code} AND i.action_id <> ${row.id}
          AND i.kind IN ('deadline.create', 'deadline.restore') AND i.status = 'done' AND i.after->>'id' = d.id::text
      )
    ORDER BY d.id ASC LIMIT 1
  `;
  const d = shape(rowsOf(r)[0]);
  return d ? { landed: true, after: d, afterPrint: deadlinePrint(d) } : { landed: false };
}

/**
 * On the job pages' Schedule tab, a job with no end date takes its deadline
 * from these (tracker.html _schedGetDeadline): a line saying so, for a
 * deadline with a date and a job on the job list that has none.
 */
async function scheduleLine(b, division, d, gone) {
  if (!d.deadline_date || !d.project_name || !JOB_PREFIX[division]) return null;
  const job = (await b.projects(division)).find(p => C.sameText(p.name, d.project_name));
  if (!job) return null;
  const r = await b.sql`SELECT value->>'end-date' AS end_date FROM app_data WHERE key = ${`${b.co}:${JOB_PREFIX[division]}project_${job.id}`}`;
  const row = rowsOf(r)[0];
  if (!row || txt(row.end_date).trim()) return null;
  return `${job.name} has no end date, so the Schedule tab takes its deadline from the Home tab's deadlines: this one ${gone ? 'stops counting there' : 'counts there too'}`;
}

// ── Building cards ──────────────────────────────────────────────────────────

function withKind(out, kind, division) {
  return Object.assign(out || {}, { kind, division: division || '' });
}

/** The division the user meant, among those `pol` allows: { division } | { out }. */
async function pickDivision(b, input, kind, pol) {
  const P = C.preview();
  const named = txt(input.division).trim().toLowerCase();
  if (named && !HOME_DIVISIONS.includes(named)) return { out: { refused: ELSEWHERE, kind, division: null } };
  if (named && P.divisionTyped(b, named)) {
    const p = pol(b.authz, named);
    return p.ok ? { division: named } : { out: { refused: p.reason, kind, division: named } };
  }
  const allowed = HOME_DIVISIONS.filter(d => pol(b.authz, d).ok);
  if (!allowed.length) {
    const held = HOME_DIVISIONS.find(d => homeLevel(b.authz, d).ok);
    return { out: { refused: held ? pol(b.authz, held).reason : ELSEWHERE, kind, division: held || null } };
  }
  if (allowed.length === 1) return { division: allowed[0] };
  const job = txt(input.job).trim();
  if (job && b.inTyped(job)) {
    const found = [];
    for (const d of allowed) {
      const m = R.matchJob(await b.projects(d), job);
      if (m.job) found.push(d);
    }
    if (found.length === 1) return { division: found[0] };
  }
  return { out: withKind(P.needs('division', 'Which division\'s Home tab?', P.divisionChoices(allowed)), kind, '') };
}

function deadlineRows(d, author) {
  const P = C.preview();
  return [
    P.row('message', 'Deadline', oneLine(d.message)),
    d.deadline_date ? P.row('date', 'Date', dateText(d.deadline_date)) : P.row('date', 'Date', 'No date'),
    P.row('job', 'Job', d.project_name || 'No job'),
    P.row('author', 'Posted by', author || d.author_user || ''),
  ].filter(r => r.after);
}

async function buildCreate(b, input) {
  const kind = 'deadline.create';
  const P = C.preview();
  const pick = await pickDivision(b, input || {}, kind, createPolicy);
  if (!pick.division) return pick.out;
  const division = pick.division;
  const label = policy.divisionLabel(division);
  const message = oneLine(input.message);
  if (!message) return withKind(P.needs('message', 'What should the deadline say?', []), kind, division);
  if (!b.inTyped(message)) return { error: `Use the user's own words for the deadline: "${message.slice(0, 60)}" is not in what they typed.` };
  let date = null;
  const dateIn = txt(input.date).trim();
  if (dateIn) {
    date = R.dateValue(dateIn, b.today);
    if (!date) return { error: `"${dateIn.slice(0, 30)}" is not a date. Ask the user for the date.` };
    if (!R.anchoredDate(date, b.typed, b.today)) return { error: `Use the user's own date: ${dateIn.slice(0, 30)} is not in what they typed.` };
  }
  let projectName = '';
  const jobIn = txt(input.job).trim();
  if (jobIn) {
    const r = await P.resolveJob(b, division, jobIn, { question: 'Which job is the deadline for?' });
    if (!r.job) return withKind(r, kind, division);
    projectName = txt(r.job.name);
  }
  const v = { message, deadline_date: date, project_name: projectName };
  const all = await deadlines(b.ctx, division);
  if (all.error) return { error: all.error };
  const card = P.baseCard(b, { kind, division, title: `Add a deadline · ${label}`, record: confirmOf(v), summary: labelOf(v) });
  card.blocks.push({ heading: 'New deadline', rows: deadlineRows(v, b.username) });
  const near = all.list.filter(d => sameDeadline(d, v));
  if (near.length) card.warnings.push(`The ${label} Home tab already has a deadline with these words${date ? ' and this date' : ''}${near[0].author_user ? ` (posted by ${near[0].author_user})` : ''}. Confirm only if a second one is meant.`);
  const undoOk = adminPolicy(b.authz, division).ok;
  P.section(card, 'afterwards', 'Afterwards', [
    `It shows on the ${label} Home tab, with you as its author`,
    await scheduleLine(b, division, v, false),
    undoOk ? `Undo (${label} admins, for 24 hours while it is still there) deletes it again`
      : `No Undo at your level: a ${label} admin can delete it on the Home tab`,
  ].filter(Boolean));
  return {
    kind, verb: 'create', division, record: card.record, card,
    items: [{ kind, division, recordId: 'new', basePrint: C.printOf({ near: near.map(d => d.id) }), before: null, after: Object.assign({}, v, { author_user: b.username }),
      request: { call: { handler: 'deadlines', method: 'POST', query: { division }, body: { message, deadline_date: date, project_name: projectName } },
        post: v, near: near.map(d => d.id), since: new Date().toISOString() } }],
  };
}

async function locate(b, division, input) {
  const P = C.preview();
  const all = await deadlines(b.ctx, division);
  if (all.error) return { out: { error: all.error } };
  const label = policy.divisionLabel(division);
  const ref = txt(input.deadline);
  const name = withoutId(ref).trim();
  // A choice that named one deadline by its number, as the user's own answer
  // carries it (the model may pass the choice on without that end).
  const answer = b.typed.find(t => idOf(t) && (idOf(ref) ? idOf(ref) === idOf(t) : name && R.norm(withoutId(t)).startsWith(R.norm(name))));
  if (answer) {
    const d = all.list.find(x => String(x.id) === idOf(answer));
    if (d) return { deadline: d };
  }
  let list = all.list;
  const dateIn = txt(input.date).trim();
  if (dateIn) {
    const iso = R.dateValue(dateIn, b.today);
    if (iso && R.anchoredDate(iso, b.typed, b.today)) list = list.filter(d => d.deadline_date === iso);
  }
  const jobIn = txt(input.job).trim();
  if (jobIn && b.inTyped(jobIn)) {
    // The job the user named holds: never another job's deadline in its place.
    const forJob = d => d.project_name && (R.anchoredWords(d.project_name, [jobIn]) || R.anchoredWords(jobIn, [d.project_name]));
    const theirs = list.filter(forJob);
    if (!theirs.length) {
      const ofJob = all.list.filter(forJob);
      if (!ofJob.length) return { out: { error: `No deadline for ${jobIn.slice(0, 60)} is on the ${label} Home tab. Nothing was prepared.` } };
      return { out: withKind(P.needs('deadline', `No deadline for ${jobIn.slice(0, 60)} on the ${label} Home tab matches "${name.slice(0, 60)}". Which one?`,
        choicesOf(ofJob)), 'deadline.delete', division) };
    }
    list = theirs;
  }
  const forms = d => [labelOf(d), detailOf(d)];
  let hits = list.filter(d => forms(d).some(f => R.norm(f) === R.norm(name)));
  if (!hits.length) hits = list.filter(d => R.norm(d.message) === R.norm(name) || R.norm(confirmOf(d)) === R.norm(name));
  const typedIt = d => b.inTyped(name) || b.inTyped(d.message) || forms(d).some(f => b.typed.some(t => R.norm(t) === R.norm(f)));
  if (hits.length === 1) {
    const d = hits[0];
    if (!typedIt(d)) return { out: withKind(P.needs('deadline', 'Which deadline?', choicesOf([d])), 'deadline.delete', division) };
    return { deadline: d };
  }
  const words = R.tokens(name);
  const pool = hits.length ? hits : list.filter(d => {
    const have = new Set(R.tokens(labelOf(d)));
    return words.length && words.every(w => have.has(w));
  });
  if (pool.length === 1 && b.inTyped(name)) return { deadline: pool[0] };
  return { out: withKind(P.needs('deadline', pool.length > 1
    ? `More than one deadline on the ${label} Home tab fits "${name.slice(0, 60)}". Which one?`
    : `No deadline on the ${label} Home tab matches "${name.slice(0, 60)}". Which deadline?`, choicesOf(pool.length ? pool : list)), 'deadline.delete', division) };
}

async function buildDelete(b, input, preset) {
  const kind = 'deadline.delete';
  const P = C.preview();
  let division, d;
  if (preset) {
    ({ division, deadline: d } = preset);
    const p = adminPolicy(b.authz, division);
    if (!p.ok) return { refused: p.reason, kind, division };
  } else {
    const pick = await pickDivision(b, input || {}, kind, adminPolicy);
    if (!pick.division) return pick.out;
    division = pick.division;
    const loc = await locate(b, division, input);
    if (!loc.deadline) return loc.out;
    d = loc.deadline;
  }
  const label = policy.divisionLabel(division);
  const record = confirmOf(d);
  // As a keyboard types it ("Northfield Park - Field 1" for its en dash);
  // the confirm reads what is typed the same way (C.typeable).
  const typed = C.typeable(record);
  const card = P.baseCard(b, { kind, division, title: `Delete a deadline · ${label}`, record, summary: labelOf(d) });
  card.blocks.push({ heading: 'Deadline', rows: deadlineRows(d) });
  P.section(card, 'afterwards', 'Afterwards', [
    `It comes off the ${label} Home tab`,
    await scheduleLine(b, division, d, true),
    `Undo (${label} admins, for 24 hours) posts the same words again as a new deadline, with whoever confirms the Undo as its author`,
  ].filter(Boolean));
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division, record, card,
    items: [{ kind, division, recordId: String(d.id), basePrint: deadlinePrint(d), before: C.clone(d), after: null,
      request: { call: { handler: 'deadlines', method: 'DELETE', query: { division, id: String(d.id) }, body: {} }, confirmText: typed } }],
  };
}

/** The delete's Undo: the same words, date and job posted again (a new id; the author is the one who confirms). */
async function buildRestore(b, division, gone) {
  const kind = 'deadline.restore';
  const P = C.preview();
  const p = adminPolicy(b.authz, division);
  if (!p.ok) return { refused: p.reason, kind, division };
  const label = policy.divisionLabel(division);
  const v = { message: gone.message, deadline_date: gone.deadline_date || null, project_name: gone.project_name || '' };
  const card = P.baseCard(b, { kind, division, title: `Post a deadline again · ${label}`, record: confirmOf(v), summary: labelOf(v) });
  card.blocks.push({ heading: 'Deadline', rows: deadlineRows(v, b.username) });
  card.notes.push(`Posted again as a new deadline, with you as its author${gone.author_user && gone.author_user !== b.username ? ` (${gone.author_user} posted the one deleted)` : ''}.`);
  const sched = await scheduleLine(b, division, v, false);
  if (sched) P.section(card, 'afterwards', 'Afterwards', [sched]);
  return {
    kind, verb: 'restore', division, record: card.record, card,
    items: [{ kind, division, recordId: 'new', basePrint: C.printOf({ goneId: gone.id }), before: C.clone(gone), after: Object.assign({}, v, { author_user: b.username }),
      request: { call: { handler: 'deadlines', method: 'POST', query: { division }, body: { message: v.message, deadline_date: v.deadline_date, project_name: v.project_name } },
        post: v, goneId: gone.id, since: new Date().toISOString() } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

function failure(a) {
  if (a.status >= 500 || !a.status) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: C.answerWords(a.body) };
}

const posted = (row, d, again) => `${again ? 'Posted again' : 'Posted'} the deadline "${confirmOf(d)}" on the ${policy.divisionLabel(row.division)} Home tab.`;

const postRun = {
  async run(ctx, row, item) {
    const call = item.request.call;
    const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
    if ((a.status === 201 || a.status === 200) && a.body && a.body.deadline) {
      const d = shape(a.body.deadline);
      return { outcome: 'landed', answer: a, after: d, afterPrint: deadlinePrint(d), message: posted(row, d, row.kind === 'deadline.restore') };
    }
    return failure(a);
  },
  async landed(sql, row, item) {
    const l = await landedPost(sql, row, item);
    return l.landed ? Object.assign(l, { message: posted(row, l.after, row.kind === 'deadline.restore') }) : l;
  },
};

const run = {
  'deadline.create': Object.assign({
    async preflight(ctx, row, item) {
      const all = await deadlines(ctx, row.division);
      if (all.error) return all;
      // The same words, date and job posted since the card was made (by a
      // colleague, or by an earlier attempt of this card that landed() did
      // not see): asked again, never posted twice. Read by the deadlines'
      // numbers, never by a clock: a near copy the card already warned of
      // (its `near`) is one the user chose to post beside.
      const v = item.request.post || {};
      const seen = new Set((Array.isArray(item.request.near) ? item.request.near : []).map(String));
      const since = all.list.find(d => sameDeadline(d, v) && !seen.has(String(d.id)));
      if (since) return { stale: true, why: `A deadline with the same words${v.deadline_date ? ' and date' : ''} was posted on the ${policy.divisionLabel(row.division)} Home tab${since.author_user ? ` by ${since.author_user}` : ''} since this card was made. Nothing was posted.` };
      return { ok: true, current: null };
    },
  }, postRun),
  'deadline.delete': {
    async preflight(ctx, row, item) {
      const all = await deadlines(ctx, row.division);
      if (all.error) return all;
      const d = all.list.find(x => String(x.id) === String(item.record_id));
      if (!d) return { gone: true };
      if (deadlinePrint(d) !== item.base_print) return { stale: true };
      return { ok: true, current: d };
    },
    async run(ctx, row, item) {
      const call = item.request.call;
      const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
      if (a.status === 200) {
        return { outcome: 'landed', answer: a, after: null, afterPrint: null,
          message: `Deleted the deadline "${confirmOf(item.before)}" from the ${policy.divisionLabel(row.division)} Home tab.` };
      }
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await sql`SELECT id FROM deadlines WHERE company_code = ${row.company_code} AND division = ${row.division} AND id = ${Number(item.record_id)}`;
      if ((Array.isArray(r) ? r : (r && r.rows) || []).length) return { landed: false };
      return { landed: true, after: null, afterPrint: null, message: `Deleted the deadline "${confirmOf(item.before)}" from the ${policy.divisionLabel(row.division)} Home tab.` };
    },
    goneMessage(row, item) { return `The deadline "${confirmOf(item.before)}" was already deleted. Nothing more was deleted.`; },
  },
  'deadline.restore': Object.assign({
    async preflight(ctx, row, item) {
      const all = await deadlines(ctx, row.division);
      if (all.error) return all;
      if (all.list.some(d => sameDeadline(d, item.request.post || {}))) {
        return { stale: true, why: `The deadline "${confirmOf(item.before)}" is on the Home tab again. Nothing was posted.` };
      }
      return { ok: true, current: null };
    },
  }, postRun),
};

// ── Undo ────────────────────────────────────────────────────────────────────

function inverse(key) {
  if (key === 'deadline.create' || key === 'deadline.restore') return 'deadline.delete';
  if (key === 'deadline.delete') return 'deadline.restore';
  return null;
}

async function undoCheck(ctx, row, item) {
  const rec = (row.card && row.card.record) || 'The deadline';
  const all = await deadlines(ctx, row.division);
  if (all.error) return { reason: all.error, status: 503 };
  if (row.kind === 'deadline.delete') {
    if (all.list.some(d => sameDeadline(d, item.before || {}))) return { reason: `"${rec}" is on the Home tab again, so there is nothing to undo.` };
    return { ok: true, current: item.before };
  }
  const id = item.after && item.after.id;
  const d = all.list.find(x => String(x.id) === String(id));
  if (!d) return { reason: `"${rec}" is not on the Home tab any more, so there is nothing to undo.` };
  if (deadlinePrint(d) !== item.after_print) return { reason: `"${rec}" changed since, so Undo is no longer offered.` };
  return { ok: true, current: d };
}

async function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind);
  if (inv === 'deadline.delete') return buildDelete(b, null, { division: row.division, deadline: check.current });
  if (inv === 'deadline.restore') return buildRestore(b, row.division, check.current);
  return { error: 'An undo card could not be made.' };
}

// ── The registry entries ────────────────────────────────────────────────────

const SEES = { rows: ['message', 'date', 'job', 'author'], sections: ['afterwards'] };
// Every level that sees the Home tab (cardTier says which those are in each division).
const FIELDS = C.cardFields({ level2: SEES, level3: SEES, admin: SEES, platform: SEES });

function spec(key, o) {
  return Object.assign({
    key, family: 'deadline', records: 'deadline', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: o.policy, cardTier, cardFields: FIELDS,
    inverse: () => inverse(key),
    noUndoAtLevel: item => (inverse(key) === 'deadline.delete'
      ? `Undo is not available at your level. A ${policy.divisionLabel(item && item.division)} admin can delete the deadline on the Home tab.`
      : `Undo is not available at your level. A ${policy.divisionLabel(item && item.division)} admin can post it again on the Home tab.`),
    confirmText: o.danger ? (rec => confirmOf(rec)) : null,
    touched: (row, item, after) => ({ kind: 'deadline', divisions: [row.division],
      ids: [String((after && after.id) || (item.after && item.after.id) || item.record_id)].filter(x => x && x !== 'new') }),
    undoCheck, buildUndo,
  }, run[key]);
}

const KINDS = {
  'deadline.create': spec('deadline.create', { verb: 'create', tool: 'propose_deadline', policy: createPolicy }),
  'deadline.delete': spec('deadline.delete', { verb: 'delete', danger: true, tool: 'propose_deadline_delete', policy: adminPolicy }),
  'deadline.restore': spec('deadline.restore', { verb: 'restore', policy: adminPolicy }),
};

const BUILDERS = {
  propose_deadline: buildCreate,
  propose_deadline_delete: buildDelete,
};

module.exports = { HOME_DIVISIONS, MAY_POST, TOOLS, KINDS, BUILDERS, createPolicy, adminPolicy, cardTier,
  _test: { confirmOf, labelOf, isoDate, deadlinePrint, sameDeadline, inverse, choiceLabels, idOf, withoutId } };
