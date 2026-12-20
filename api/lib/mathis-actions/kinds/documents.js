'use strict';
/**
 * A job's Documents (PR 3, G2): the vault tab of Turf, Paving, Kiewit
 * Pinetree and Kiewit Mansio, a job's or the General / Non-Job area's. The
 * writes are the page's own (api/documents.js), in-process as the confirming
 * login, each tagged for the document audit log (req.mathis: via 'mathis' and
 * the card's id):
 *   docs.edit            PATCH  ?division=&id=  { addPoId, poNumber } | { removePoId }
 *                        (the file's "Link to PO" and its Remove)
 *                        | { removeProcurementId } | { removePoLineId }
 *                        (Detach in a Procurement row's or a delivery's
 *                        paperclip dialog; the page asks first, so the card
 *                        is red and the file's name is typed) | { addProcurementId }
 *                        (the row Detach's Undo; a delivery's has none: the
 *                        handler has no addPoLineId)
 *   docs.delete          DELETE ?division=&id=  (to the trash; red card, the file name typed)
 *   docs.restore         PATCH  { restore: true } (the delete's Undo; an admin's)
 *   docs.folder.create   POST   ?division=&folder=1[&projectId=]  { name, parentId }
 *   docs.folder.delete   DELETE ?division=&folderId=  (the new folder's Undo, while it is empty)
 *
 * Only what the Documents tab itself offers: it has no rename, no note to
 * edit and no move between folders, so neither has Mathis (a file's name,
 * note and folders are set when it is uploaded or filed).
 *
 * Who, as the page and the handler (api/lib/auth.js capabilities, read per
 * division behind hasDivisionAccess):
 *   - linking a file to an order, or taking it off, and detaching it from a
 *     Procurement row or a delivery: level 2 and up, level 2 on its own
 *     uploads only (the handler's "your own uploads" rule, the page's
 *     mayDetach);
 *   - a delete: an admin any file; level 2 and level 3 their own upload, for
 *     24 hours after uploading it (D1, by the database's clock);
 *   - putting a deleted file back: an admin;
 *   - a new folder: level 2 and up; deleting it again (its Undo): level 3
 *     and admin, while it is empty.
 * Level 1 and sales change nothing here; the purchasing carve-out (an order's
 * paperwork only) is never a way in.
 */

const auth = require('../../auth');
const policy = require('../policy');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');
const procDocs = require('../../procurement-docs');

const { txt } = C;
// files.js requires the registry, which loads this module: read when used.
const F = () => require('../files');

const DIVISIONS = policy.DOCS_DIVISIONS;
const ELSEWHERE = 'Documents are kept for Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio only.';
const GENERAL = 'General / Non-Job';
const GENERAL_WORDS = ['general', 'non job', 'nonjob', 'general non job', 'general area', 'shop', 'office'];
const OWN_TRASH_HOURS = 24;
const TRASH_DAYS = 30;

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const DIVISION_PROP = S(40, 'Only when the user named a division: turf, paving, kiewit (Pinetree) or mansio.');
const JOB_PROP = S(200, 'The job whose Documents, as the user named it, or "General" for the General / Non-Job area. Leave out when they named neither.');
const FILE_PROP = S(255, 'The file, by its name as the user said it, or a choice\'s text from an earlier question.');

const TOOLS = [
  {
    name: 'propose_document_po_link',
    kind: 'docs.edit',
    family: 'doc',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    homes: DIVISIONS,
    description: 'Prepare a change to a file in a job\'s Documents for the user to confirm: link it to a purchase order, or take it off one (the Documents tab\'s "Link to PO" and its Remove); or detach it from a Procurement row, or from one delivery of an order (the Detach in the row\'s or the delivery\'s paperclip: the file is not deleted, and the user types its name to confirm). One of these per card. The tab offers no rename, note edit or move between folders, so neither does this tool.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP, job: JOB_PROP, file: FILE_PROP,
        link_po: S(80, 'The purchase order to link the file to, by its number or description as the user said it.'),
        unlink_po: S(80, 'The purchase order to take the file off, by its number or description as the user said it.'),
        detach_row: S(200, 'The Procurement row to detach the file from, by its material as the user said it.'),
        detach_delivery: S(120, 'The delivery to detach the file from, by its date, ticket or invoice number as the user said it.'),
        delivery_po: S(80, 'With detach_delivery: the purchase order the delivery is on, by its number as the user said it. Leave out when they did not say.'),
      },
      required: ['file'],
    }),
  },
  {
    name: 'propose_document_delete',
    kind: 'docs.delete',
    family: 'doc',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    homes: DIVISIONS,
    description: 'Prepare a DELETE of a file in a job\'s Documents (it moves to the trash, where an admin can restore it for 30 days). The user must type the file name on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, job: JOB_PROP, file: FILE_PROP },
      required: ['file'],
    }),
  },
  {
    name: 'propose_document_folder',
    kind: 'docs.folder.create',
    family: 'doc',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    homes: DIVISIONS,
    description: 'Prepare a NEW folder in a job\'s Documents (or the General / Non-Job area\'s), optionally inside a folder already there, for the user to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP, job: JOB_PROP,
        name: S(120, 'The new folder\'s name, as the user gave it.'),
        parent: S(200, 'The folder it goes inside, by its name as the user said it. Leave out for the top of the job\'s Documents.'),
      },
      required: ['name'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

function docLevel(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (!DIVISIONS.includes(division)) return { ok: false, tier: 'none', reason: ELSEWHERE };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform', level: 'admin' };
  const l = policy.levelIn(authz, division);
  if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: `You do not have access to ${policy.divisionLabel(division)}.` };
  if (l === 'sales' || auth.isSalesIn(authz, division)) return { ok: false, tier: 'sales', reason: 'Documents cannot be changed from a sales login.' };
  return { ok: true, tier: l, level: l };
}

/** The tab's Upload, New Folder and Link to PO (capabilities canUpload). */
function uploadPolicy(authz, division) {
  const t = docLevel(authz, division);
  if (!t.ok || t.tier === 'platform') return t;
  if (!auth.capabilities(authz, division).canUpload) {
    return { ok: false, tier: t.tier, reason: `Changing ${policy.divisionLabel(division)} Documents takes level 2 or above there.` };
  }
  return t;
}

/** Deleting a folder (canManage): the new folder's Undo. */
function managePolicy(authz, division) {
  const t = docLevel(authz, division);
  if (!t.ok || t.tier === 'platform') return t;
  if (!auth.capabilities(authz, division).canManage) {
    return { ok: false, tier: t.tier, reason: `Deleting a folder in ${policy.divisionLabel(division)} Documents takes level 3 or above there.` };
  }
  return t;
}

/** Putting a deleted file back (canDelete): an admin's. */
function adminPolicy(authz, division) {
  const t = docLevel(authz, division);
  if (!t.ok || t.tier === 'platform') return t;
  if (!auth.capabilities(authz, division).canDelete) {
    return { ok: false, tier: t.tier, reason: `Only a ${policy.divisionLabel(division)} admin can restore a deleted file.` };
  }
  return t;
}

/** Any file (canManage), or only one's own uploads (level 2): the PATCH rule. */
function managesAny(authz, division) {
  return Boolean(authz) && (authz.isPlatformAdmin || auth.capabilities(authz, division).canManage);
}
function deletesAny(authz, division) {
  return Boolean(authz) && (authz.isPlatformAdmin || auth.capabilities(authz, division).canDelete);
}

function cardTier(authz, division) {
  if (!authz) return 'none';
  if (!division) {
    // A question before the card (which division?) names no file.
    const d = DIVISIONS.find(x => uploadPolicy(authz, x).ok);
    return d ? policy.rowTier(authz, d) : 'none';
  }
  return policy.rowTier(authz, division);
}

// ── Reading ─────────────────────────────────────────────────────────────────

const iso = v => (v == null || v === '' ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const arr = v => (typeof v === 'string' ? JSON.parse(v) : (v || [])).map(String).sort();
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);

/** A document and its links, read directly (the sweep holds no sign-in): files.js readDoc plus the dates. */
async function readDoc(sql, co, division, id) {
  if (!id) return null;
  const r = await sql`
    SELECT d.id, d.project_id, d.filename, d.content_type, d.size_bytes, d.note, d.uploaded_by, d.uploaded_at, d.updated_at,
      d.deleted_at, d.deleted_by,
      COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'folder'), '[]'::jsonb)      AS folder_ids,
      COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po'), '[]'::jsonb)          AS po_ids,
      COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'po_line'), '[]'::jsonb)     AS po_line_ids,
      COALESCE(jsonb_agg(DISTINCT l.target_id) FILTER (WHERE l.link_type = 'procurement'), '[]'::jsonb) AS procurement_ids
    FROM project_documents d
    LEFT JOIN document_links l ON l.document_id = d.id
    WHERE d.id = ${String(id)} AND d.company_code = ${co} AND d.division = ${division}
    GROUP BY d.id
  `;
  const d = rowsOf(r)[0];
  if (!d) return null;
  return {
    id: String(d.id), project_id: d.project_id == null ? null : String(d.project_id), filename: txt(d.filename), content_type: txt(d.content_type),
    size_bytes: Number(d.size_bytes) || 0, note: d.note == null ? null : txt(d.note), uploaded_by: txt(d.uploaded_by), uploaded_at: iso(d.uploaded_at),
    updated_at: iso(d.updated_at), deleted_at: iso(d.deleted_at), deleted_by: d.deleted_by == null ? null : txt(d.deleted_by),
    folder_ids: arr(d.folder_ids), po_ids: arr(d.po_ids), po_line_ids: arr(d.po_line_ids), procurement_ids: arr(d.procurement_ids),
  };
}

/** The fingerprint: the name, note and every link (files.js afterPrintOf), and when it was changed or deleted. */
function docPrint(doc) {
  return C.printOf(doc ? { links: F().afterPrintOf(doc), updated_at: doc.updated_at, deleted_at: doc.deleted_at } : null);
}

/** The job's (or General area's) Documents as this login reads them: GET /api/documents?division[&projectId]. */
async function listing(ctx, division, projectId) {
  const r = await invoke('documents', { method: 'GET', query: Object.assign({ division }, projectId ? { projectId } : {}), authorization: ctx.authorization });
  if (r.status !== 200 || !r.body) return { error: C.answerWords(r.body, 'The Documents could not be read.'), status: r.status };
  return { folders: Array.isArray(r.body.folders) ? r.body.folders : [], documents: Array.isArray(r.body.documents) ? r.body.documents : [] };
}

function folderPath(folders, f, place) {
  const byId = new Map(folders.map(x => [String(x.id), x]));
  const names = [];
  const seen = new Set();
  let cur = f;
  while (cur && !seen.has(String(cur.id))) {
    seen.add(String(cur.id));
    names.unshift(txt(cur.name));
    cur = cur.parent_id ? byId.get(String(cur.parent_id)) : null;
  }
  return [`Documents \u203a ${place}`].concat(names).join(' \u203a ');
}

const fold = v => txt(v).normalize('NFC').toLowerCase().replace(/[\u2018\u2019'"]/g, '').replace(/\s+/g, ' ').trim();
const stem = name => txt(name).replace(/\.[a-z0-9]{1,8}$/i, '');
const WHEN = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
function whenText(v) {
  const t = Date.parse(v);
  return Number.isFinite(t) ? WHEN.format(new Date(t)) : '';
}
function sizeText(n) {
  const v = Number(n) || 0;
  if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(v / 1024))} KB`;
}

// ── Where: the division, the job (or General area), the file ────────────────

function withKind(out, kind, division) {
  return Object.assign(out || {}, { kind, division: division || '' });
}

function generalNamed(text) {
  const n = R.norm(text).replace(/\//g, ' ').replace(/\s+/g, ' ');
  return GENERAL_WORDS.includes(n) || /^general\s*\/?\s*non[\s-]*job$/i.test(txt(text).trim());
}

async function liveDocs(b, division) {
  const r = await b.sql`
    SELECT id, project_id, filename, uploaded_by, uploaded_at FROM project_documents
    WHERE company_code = ${b.co} AND division = ${division} AND deleted_at IS NULL
    ORDER BY uploaded_at DESC
    LIMIT 5000
  `;
  // Only the jobs on the page's live job list, and the General area: an
  // archived job's Documents are not open on the page.
  const jobs = new Set((await b.projects(division)).map(p => String(p.id)));
  return rowsOf(r).filter(d => d.project_id == null || d.project_id === '' || jobs.has(String(d.project_id)))
    .map(d => ({ id: String(d.id), project_id: d.project_id ? String(d.project_id) : null, filename: txt(d.filename),
      uploaded_by: txt(d.uploaded_by), uploaded_at: iso(d.uploaded_at) }));
}

function fileMatches(list, ref) {
  const want = fold(ref);
  const exact = list.filter(d => fold(d.filename) === want || fold(stem(d.filename)) === want);
  if (exact.length) return exact;
  const words = R.tokens(ref);
  return list.filter(d => {
    const have = new Set(R.tokens(d.filename));
    return words.length && words.every(w => have.has(w));
  });
}

// Words that name no one file ("the photo", "a pdf"): a near match on them
// alone offers nothing.
const PLAIN_WORDS = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'for', 'from', 'on', 'in', 'at', 'by', 'with', 'this', 'that', 'my',
  'file', 'files', 'document', 'documents', 'doc', 'docs', 'photo', 'photos', 'picture', 'pictures', 'image', 'images', 'img', 'scan', 'scans',
  'copy', 'final', 'new', 'old', 'rev', 'pdf', 'jpg', 'jpeg', 'png', 'heic', 'docx', 'xlsx', 'attached', 'attachment']);
const keyWords = name => R.tokens(stem(name)).filter(w => !PLAIN_WORDS.has(w) && (w.length >= 3 || /\d/.test(w)));
/** Files sharing a word of their own with `ref` (not "photo" or "pdf"): offered when nothing matches it whole. */
function nearFiles(list, ref) {
  const want = new Set(keyWords(ref));
  if (!want.size) return [];
  return list.filter(d => keyWords(d.filename).some(w => want.has(w)));
}

// A choice that names one file when two read alike ("image.jpg" twice in a
// job): its folders, who uploaded it and when, then the start of its id.
const SHORT_ID = 8;
const idOf = text => { const m = /\s#([A-Za-z0-9_-]{2,64})\s*$/.exec(txt(text)); return m ? m[1] : null; };
const withoutId = text => txt(text).replace(/\s#[A-Za-z0-9_-]{2,64}\s*$/, '');

async function folderNamesOf(b, ids) {
  const out = new Map(ids.map(id => [id, []]));
  if (!ids.length) return out;
  const r = await b.sql`
    SELECT l.document_id, f.name FROM document_links l
    JOIN project_folders f ON f.id = l.target_id AND f.company_code = l.company_code
    WHERE l.company_code = ${b.co} AND l.link_type = 'folder' AND l.document_id = ANY(${ids})
    ORDER BY f.name
  `;
  for (const x of rowsOf(r)) if (out.has(String(x.document_id))) out.get(String(x.document_id)).push(txt(x.name));
  return out;
}

/** Each file's choice text, unique among `docs`: { id -> { base, detail, full, label } }. */
async function fileLabels(b, division, docs) {
  const out = new Map();
  for (const d of docs) out.set(d.id, { base: `${d.filename} \u00b7 ${await placeLabel(b, division, d.project_id)}` });
  const count = (key) => { const n = new Map(); for (const v of out.values()) n.set(R.norm(v[key]), (n.get(R.norm(v[key])) || 0) + 1); return n; };
  const folders = await folderNamesOf(b, docs.map(d => d.id));
  for (const d of docs) {
    const v = out.get(d.id);
    const who = [d.uploaded_by, whenText(d.uploaded_at)].filter(Boolean).join(' ');
    v.detail = [v.base, (folders.get(d.id) || []).join(', '), who].filter(Boolean).join(' \u00b7 ');
    v.full = `${v.detail} #${d.id.slice(0, SHORT_ID)}`;
  }
  const bases = count('base');
  const details = count('detail');
  for (const v of out.values()) {
    v.label = bases.get(R.norm(v.base)) === 1 ? v.base : details.get(R.norm(v.detail)) === 1 ? v.detail : v.full;
  }
  return out;
}

/** The division the user meant, among those `pol` allows: { division } | { out }. */
async function pickDivision(b, input, kind, pol) {
  const P = C.preview();
  const named = txt(input.division).trim().toLowerCase();
  if (named && !DIVISIONS.includes(named)) return { out: { refused: ELSEWHERE, kind, division: null } };
  if (named && P.divisionTyped(b, named)) {
    const p = pol(b.authz, named);
    return p.ok ? { division: named } : { out: { refused: p.reason, kind, division: named } };
  }
  const allowed = DIVISIONS.filter(d => pol(b.authz, d).ok);
  if (!allowed.length) {
    const held = DIVISIONS.find(d => docLevel(b.authz, d).ok) || DIVISIONS.find(d => policy.levelIn(b.authz, d));
    return { out: { refused: held ? pol(b.authz, held).reason : 'You do not hold a role in a division with a Documents tab.', kind, division: held || null } };
  }
  if (allowed.length === 1) return { division: allowed[0] };
  const job = txt(input.job).trim();
  if (job && !generalNamed(job) && b.inTyped(job)) {
    const found = [];
    for (const d of allowed) if (R.matchJob(await b.projects(d), job).job) found.push(d);
    if (found.length === 1) return { division: found[0] };
  }
  const file = txt(input.file).replace(/\s+\u00b7.*$/, '').trim();
  if (file && (b.inTyped(file) || b.inTyped(stem(file)))) {
    const found = [];
    for (const d of allowed) if (fileMatches(await liveDocs(b, d), file).length) found.push(d);
    if (found.length === 1) return { division: found[0] };
  }
  return { out: withKind(P.needs('division', 'Which division\'s Documents?', P.divisionChoices(allowed)), kind, '') };
}

/** The job the user named, or the General area: { projectId, place, job } | { any } | { out }. */
async function pickPlace(b, division, input, kind) {
  const P = C.preview();
  const jobText = txt(input.job).trim();
  if (!jobText) return { any: true };
  if (generalNamed(jobText)) {
    if (!b.inTyped(jobText) && !b.typed.some(t => /\b(general|non[\s-]*job)\b/i.test(t))) {
      return { out: { error: `"${jobText.slice(0, 60)}" is not how the user named the place. Use their words, or ask them.` } };
    }
    return { projectId: null, place: GENERAL, job: null };
  }
  if (!b.inTyped(jobText)) return { out: { error: `"${jobText.slice(0, 60)}" is not how the user named the job. Use their words, or ask them.` } };
  const m = R.matchJob(await b.projects(division), jobText);
  if (m.job) return { projectId: String(m.job.id), place: R.jobLabel(m.job), job: m.job };
  if (m.choices && m.choices.length && !m.none) {
    return { out: withKind(P.needs('job', 'Which job\'s Documents, or the General / Non-Job area?',
      [{ label: GENERAL, value: GENERAL }].concat(P.jobChoices(m.choices).slice(0, 4))), kind, division) };
  }
  return { out: { refused: `No job "${jobText.slice(0, 60)}" is on ${policy.divisionLabel(division)}'s job list. Archived jobs' Documents are not open on the page.`, kind, division } };
}

async function placeLabel(b, division, projectId) {
  if (!projectId) return GENERAL;
  const j = await b.job(division, projectId);
  return j ? R.jobLabel(j) : 'a job not on the job list';
}

/** The file the user named: { doc, place, list } (the file read whole, and its job's listing) | { out }. */
async function locateFile(b, division, input, kind) {
  const P = C.preview();
  const where = await pickPlace(b, division, input, kind);
  if (where.out) return { out: where.out };
  const ref = txt(input.file).trim();
  const name = withoutId(ref).trim();
  let pool = await liveDocs(b, division);
  if (!where.any) pool = pool.filter(d => (d.project_id || null) === where.projectId);
  const label = policy.divisionLabel(division);
  const inPlace = where.any ? '' : ` \u203a ${where.place}`;
  let hit = null;
  let hits = [];
  // A choice that named one file by the start of its id, as the user's own
  // answer carries it (the model may pass the choice on without that end).
  const answer = b.typed.find(t => idOf(t) && (idOf(ref) ? idOf(ref) === idOf(t) : name && R.norm(withoutId(t)).startsWith(R.norm(name))));
  if (answer) {
    const byId = pool.filter(d => d.id.startsWith(idOf(answer)));
    if (byId.length === 1) hits = [hit = byId[0]];
  }
  if (!hit) {
    // Its choice text (its name and place, or more where two read alike), else its name.
    const near = pool.filter(d => R.norm(name).startsWith(R.norm(d.filename)));
    const labels = await fileLabels(b, division, near);
    const asked = near.filter(d => [labels.get(d.id).base, labels.get(d.id).detail].some(x => R.norm(x) === R.norm(name)));
    hits = asked.length ? asked : fileMatches(pool, name);
    if (hits.length === 1) {
      const d = hits[0];
      const v = labels.get(d.id) || (await fileLabels(b, division, [d])).get(d.id);
      if (b.inTyped(name) || b.inTyped(stem(d.filename)) || [v.base, v.detail].some(f => b.typed.some(t => R.norm(t) === R.norm(f)))) hit = d;
    }
  }
  if (hit) {
    const doc = await readDoc(b.sql, b.co, division, hit.id);
    if (!doc || doc.deleted_at) return { out: { error: 'That file is no longer in Documents.' } };
    const list = await listing(b.ctx, division, doc.project_id);
    if (list.error) return { out: { error: list.error } };
    const shown = list.documents.find(d => String(d.id) === doc.id);
    if (!shown) return { out: { error: 'That file is not in the Documents this login reads.' } };
    return { doc, shown, list, place: await placeLabel(b, division, doc.project_id) };
  }
  // Nothing by that name: said so, offering only files that share a word of
  // their own with it, never the rest of Documents in its place.
  const offer = (hits.length ? hits : nearFiles(pool, name)).slice(0, R.MAX_CHOICES);
  if (!offer.length) return { out: { error: `No file named "${name.slice(0, 80)}" is in ${label} Documents${inPlace}. Nothing was prepared.` } };
  const labels = await fileLabels(b, division, offer);
  const q = hits.length > 1 ? `More than one file in ${label} Documents fits "${name.slice(0, 60)}". Which one?`
    : hits.length ? 'Which file?'
      : `No file in ${label} Documents${inPlace} is named "${name.slice(0, 60)}". Did you mean one of these?`;
  return { out: withKind(P.needs('file', q, offer.map(d => ({ label: labels.get(d.id).label, value: labels.get(d.id).label }))), kind, division) };
}

// ── Cards ───────────────────────────────────────────────────────────────────

async function orderNumbers(b, division, ids) {
  if (!ids.length) return [];
  const l = await b.list(division);
  const byId = new Map(((l && l.list) || []).map(o => [String(o.id), o]));
  return ids.map(id => (byId.get(String(id)) ? txt(byId.get(String(id)).po_number) || 'an order with no number' : 'an order no longer on the list'));
}

async function fileRows(b, division, doc, list, place, opts) {
  const P = C.preview();
  const o = opts || {};
  const folders = (list.folders || []).filter(f => doc.folder_ids.includes(String(f.id)));
  const rows = [
    P.row('file', 'File', doc.filename),
    P.row('job', 'Job', place),
    P.row('folders', folders.length === 1 ? 'Folder' : 'Folders', folders.map(f => folderPath(list.folders, f, place)).join('; ') || 'No folder'),
  ];
  if (doc.note) rows.push(P.row('note', 'Note', doc.note));
  if (!o.skipOrders) {
    const nums = await orderNumbers(b, division, doc.po_ids);
    if (nums.length) rows.push(P.row('orders', 'Purchase orders', nums.join(', ')));
  }
  rows.push(P.row('uploaded', 'Uploaded', [doc.uploaded_by, whenText(doc.uploaded_at)].filter(Boolean).join(' \u00b7 ')));
  rows.push(P.row('size', 'Size', sizeText(doc.size_bytes)));
  return rows.filter(r => r.after);
}

const docTouched = (division, doc, extraPo) => {
  const poIds = [...new Set(((doc && doc.po_ids) || []).concat(extraPo || []).map(String))];
  return {
    kind: 'doc', divisions: [division], ids: poIds, poIds, poLineIds: ((doc && doc.po_line_ids) || []).map(String),
    projectIds: doc && doc.project_id ? [String(doc.project_id)] : [], documentIds: doc ? [String(doc.id)] : [],
  };
};

// ── docs.edit: link to an order, or take it off ────────────────────────────

/** The Link to PO picker's rule: an order of the file's job, or one on no job (every order for a General-area file). */
const orderFits = (doc, o) => !doc.project_id || !o.project_id || String(o.project_id) === String(doc.project_id);

function orderTyped(b, ref) {
  const n = R.poNumberOf(ref);
  return n != null ? R.anchoredNumber(n, b.typed) : b.inTyped(ref);
}

async function findOrder(b, division, doc, ref, { onFile }) {
  const P = C.preview();
  if (!orderTyped(b, ref)) return { error: `"${ref.slice(0, 60)}" is not how the user named the order. Use the PO number or description they typed, or ask them.` };
  const l = await b.list(division);
  if (l.error) return { error: l.error };
  // The page's picker: the orders of the file's job, and those with no job
  // (every order for a General-area file); to take one off, the file's own.
  const pool = onFile ? l.list.filter(o => doc.po_ids.includes(String(o.id)))
    : l.list.filter(o => orderFits(doc, o));
  const m = R.matchOrder(pool, ref);
  if (m.order) return { order: m.order };
  if (m.choices && m.choices.length) {
    return { out: P.needs('po', `Which purchase order did you mean by "${ref.slice(0, 60)}"?`,
      m.choices.slice(0, R.MAX_CHOICES).map(o => ({ label: R.orderLabel(o), value: o.po_number || o.title }))) };
  }
  return { error: onFile ? `${doc.filename} is not on a purchase order matching "${ref.slice(0, 60)}".`
    : `No purchase order matching "${ref.slice(0, 60)}" is on ${policy.divisionLabel(division)}'s list for that job.` };
}

// ── docs.edit: detach from a Procurement row or a delivery ─────────────────
// The paperclip dialogs' Detach (documents.js): the page asks first ("Detach
// <file> from <row>? The file is not deleted"), so the card is red and the
// file's name is typed. Who, as the page's mayDetach and the PATCH: any file
// at level 3 and up, one's own upload at level 2.

const PROC_STOP = new Set(['the', 'a', 'row', 'rows', 'line', 'lines', 'procurement', 'sheet', 'on', 'item', 'material']);
const ROW_DETACH_UNDO = 'Undo (for 24 hours while no one changes the file or the row) attaches it to the row again';
const LINE_NO_UNDO = 'No Undo: a file goes onto a delivery only by being attached from the delivery\'s paperclip. To put it back, attach it again there';
const LINE_NO_UNDO_NOTE = 'No Undo: a file goes onto a delivery only by being attached from its paperclip. Attach it again there.';

/** A delivery as the paperclip dialog names it: its date, quantity and ticket (never a cost; files.js lineText). */
function deliveryText(order, l) {
  const bits = [R.shortDate(l && l.date) || 'undated'];
  const qty = R.num(l && l.qty);
  const unit = txt((l && l.unit) || (order && order.unit)).trim();
  if (qty != null) bits.push(`${R.qtyText(qty)}${unit ? ` ${unit}` : ''}`);
  if (l && l.invoice_num) bits.push(`ticket ${l.invoice_num}`);
  return bits.join(' \u00b7 ');
}

/** The Turf Procurement rows a file is attached to (live and deleted), read directly. */
async function procurementRowsOf(b, doc) {
  if (!doc.procurement_ids.length || !doc.project_id) return [];
  const r = await b.sql`
    SELECT id, project_id, description, cost_code, sub_code, vendor, deleted_at FROM procurement_items
    WHERE company_code = ${b.co} AND division = 'turf' AND project_id = ${String(doc.project_id)}`;
  return rowsOf(r).filter(x => doc.procurement_ids.includes(String(x.id)));
}
const procRowName = r => txt(r && r.description).trim() || [r && r.cost_code, r && r.sub_code].filter(Boolean).join(' / ') || 'the row with no material';
const procRowLabel = r => [procRowName(r), txt(r.description).trim() ? [r.cost_code, r.sub_code].filter(Boolean).join(' / ') : '', txt(r.vendor)].filter(Boolean).join(' \u00b7 ');

/**
 * The row's cost code as the sheet shows it (its bid line's while that is on
 * the bid), and whether the file is filed in that code's folder on its job:
 * { code, filed }. Attaching files it there (api/documents.js
 * fileUnderCostCode); detaching leaves it. A row with no code has no folder.
 */
async function rowCodeFolder(b, doc, rowId) {
  try {
    const live = await procDocs.liveCostCodes(b.sql, { companyCode: b.co, division: 'turf', rowIds: [String(rowId)] });
    const line = live.get(String(rowId));
    if (!line || !line.code || !doc.project_id) return { code: '', filed: false };
    const folderId = await procDocs.findCostCodeFolder(b.sql, { companyCode: b.co, division: 'turf', projectId: doc.project_id, code: line.rawCode });
    return { code: line.code, filed: Boolean(folderId) && doc.folder_ids.includes(String(folderId)) };
  } catch (err) {
    console.error('[mathis-actions] a Procurement row\'s cost-code folder not read:', err.message);
    return { code: '', filed: false };
  }
}

/** Is this Procurement row still on the file's job's sheet? (the handler's addProcurementId rule) */
async function liveRow(sql, co, doc, id) {
  const r = await sql`SELECT id, description, cost_code, sub_code, vendor, deleted_at FROM procurement_items
    WHERE company_code = ${co} AND division = 'turf' AND id = ${String(id)} AND project_id = ${String(doc.project_id || '')}`;
  const row = rowsOf(r)[0];
  return row && !row.deleted_at ? row : null;
}

async function pickRow(b, doc, ref) {
  const P = C.preview();
  if (!b.inTyped(ref)) return { error: `"${ref.slice(0, 60)}" is not how the user named the row. Use the material they typed, or ask them.` };
  const rows = (await procurementRowsOf(b, doc)).filter(r => !r.deleted_at);
  if (!rows.length) return { error: `${doc.filename} is not attached to a row on the Procurement sheet.` };
  const words = R.tokens(ref).filter(w => !PROC_STOP.has(w));
  const exact = rows.filter(r => R.norm(procRowName(r)) === R.norm(ref) || R.norm(procRowLabel(r)) === R.norm(ref));
  const hits = exact.length ? exact : rows.filter(r => { const have = new Set(R.tokens(procRowLabel(r))); return words.length && words.every(w => have.has(w)); });
  if (hits.length === 1) return { row: hits[0] };
  const choices = (hits.length ? hits : rows).slice(0, R.MAX_CHOICES).map(r => ({ label: procRowLabel(r), value: procRowName(r) }));
  if (hits.length > 1 || rows.length > 1) return { out: P.needs('row', `Which Procurement row should ${doc.filename} come off?`, choices) };
  return { error: `${doc.filename} is attached to ${procRowName(rows[0])} only, not to a row matching "${ref.slice(0, 60)}".` };
}

async function pickDelivery(b, division, doc, ref, poRef) {
  const P = C.preview();
  const pairs = doc.po_line_ids.map(t => { const i = t.indexOf(':'); return i < 0 ? null : { poId: t.slice(0, i), lineId: t.slice(i + 1) }; }).filter(Boolean);
  if (!pairs.length) return { error: `${doc.filename} is not attached to a delivery of any order.` };
  const l = await b.list(division);
  if (l.error) return { error: l.error };
  let orders = l.list.filter(o => pairs.some(x => x.poId === String(o.id)));
  if (poRef) {
    if (!orderTyped(b, poRef)) return { error: `"${poRef.slice(0, 60)}" is not how the user named the order. Use the PO number they typed, or ask them.` };
    const m = R.matchOrder(orders, poRef);
    if (!m.order) return { error: `${doc.filename} is not on a delivery of an order matching "${poRef.slice(0, 60)}".` };
    orders = [m.order];
  }
  const lines = [];
  for (const o of orders) for (const ln of (o.lines || [])) if (pairs.some(x => x.poId === String(o.id) && x.lineId === String(ln.id))) lines.push({ o, ln });
  if (!lines.length) return { error: `The deliveries ${doc.filename} is attached to are no longer on their orders.` };
  if (!R.datesIn(ref).length && !R.numbersIn(ref).length && !b.inTyped(ref)) return { error: `"${ref.slice(0, 60)}" is not how the user named the delivery. Use their words, or ask them.` };
  const m = R.matchDelivery(lines.map(x => x.ln), ref, b.today);
  const label = x => `PO ${txt(x.o.po_number) || '(no number)'} \u00b7 ${deliveryText(x.o, x.ln)}`;
  if (m.line) return { line: lines.find(x => x.ln === m.line) };
  const pool = m.choices && m.choices.length ? lines.filter(x => m.choices.includes(x.ln)) : lines;
  if (pool.length === 1 && !(m.choices && m.choices.length)) return { error: `${doc.filename} is on the delivery ${label(pool[0])} only, not one matching "${ref.slice(0, 60)}".` };
  return { out: P.needs('delivery', `Which delivery should ${doc.filename} come off?`, pool.slice(0, R.MAX_CHOICES).map(x => ({ label: label(x), value: label(x) }))) };
}

async function buildDetach(b, input, preset) {
  const kind = 'docs.edit';
  const P = C.preview();
  let division, doc, list, place, change;
  if (preset) {
    ({ division, doc, change } = preset);
    const p = uploadPolicy(b.authz, division);
    if (!p.ok) return { refused: p.reason, kind, division };
    list = await listing(b.ctx, division, doc.project_id);
    if (list.error) return { error: list.error };
    place = await placeLabel(b, division, doc.project_id);
    if (change.addProcurementId && !(await liveRow(b.sql, b.co, doc, change.addProcurementId))) {
      return { refused: `${change.rowName || 'That row'} is no longer on the job's Procurement sheet, so Undo cannot attach the file to it again.`, kind, division };
    }
  } else {
    const pick = await pickDivision(b, input || {}, kind, uploadPolicy);
    if (!pick.division) return pick.out;
    division = pick.division;
    const rowRef = txt(input.detach_row).trim();
    const lineRef = txt(input.detach_delivery).trim();
    if (rowRef && lineRef) return { error: 'One detach per card: the Procurement row, or the delivery.' };
    if (txt(input.link_po).trim() || txt(input.unlink_po).trim()) return { error: 'One change per card: an order linked or taken off, or a detach.' };
    if (rowRef && division !== 'turf') return { error: 'No Procurement sheet is kept for this job.' };
    const loc = await locateFile(b, division, input, kind);
    if (!loc.doc) return loc.out;
    ({ doc, list, place } = loc);
    change = {};
    if (rowRef) {
      const r = await pickRow(b, doc, rowRef);
      if (r.out) return withKind(r.out, kind, division);
      if (r.error) return { error: r.error };
      Object.assign(change, { removeProcurementId: String(r.row.id), rowName: procRowName(r.row) });
    } else {
      const d = await pickDelivery(b, division, doc, lineRef, txt(input.delivery_po).trim());
      if (d.out) return withKind(d.out, kind, division);
      if (d.error) return { error: d.error };
      Object.assign(change, { removePoLineId: `${d.line.o.id}:${d.line.ln.id}`, poNumber: txt(d.line.o.po_number),
        lineText: deliveryText(d.line.o, d.line.ln) });
    }
  }
  if (!managesAny(b.authz, division) && doc.uploaded_by !== b.username) {
    return { refused: 'You can only change your own uploads (level 2 detaches only the files it uploaded).', kind, division };
  }
  const label = policy.divisionLabel(division);
  const rows = await fileRows(b, division, doc, list, place, { skipOrders: false });
  let card;
  const body = {};
  let after;
  if (change.removeProcurementId || change.addProcurementId) {
    const all = (await procurementRowsOf(b, doc)).filter(r => !r.deleted_at);
    const names = ids => ids.map(id => { const r = all.find(x => String(x.id) === String(id)); return r ? procRowName(r) : null; }).filter(Boolean);
    const removing = Boolean(change.removeProcurementId);
    const id = String(change.removeProcurementId || change.addProcurementId);
    const afterIds = removing ? doc.procurement_ids.filter(x => x !== id) : doc.procurement_ids.concat([id]);
    card = P.baseCard(b, { kind, division, title: `${removing ? 'Detach a file from a Procurement row' : 'Attach a file to a Procurement row again'} \u00b7 ${label}`,
      record: doc.filename, summary: `${doc.filename} \u00b7 ${change.rowName || 'a Procurement row'}` });
    // The row that changes, as other cards show one taken off a list or put
    // on it ("Also books to"), and the rows the file stays on, plain: never
    // the whole list struck through with a row that stays in it.
    const rowName = change.rowName || names([id])[0] || 'the row';
    rows.push(P.row('procurement', 'Procurement row', removing ? 'Taken off' : rowName, removing ? { before: rowName } : { before: '', badge: 'new' }));
    const staying = names(doc.procurement_ids.filter(x => x !== id));
    if (staying.length) rows.push(P.row('procurement', 'Still attached to', staying.join(', ')));
    card.blocks.push({ heading: doc.filename, rows });
    const cc = await rowCodeFolder(b, doc, id);
    P.section(card, 'stays', 'Also', [removing
      ? `The file is not deleted: it stays in the Vault, in every folder it is filed in${cc.filed ? ` (the row's ${cc.code} folder too)` : ''}, as the row's Detach leaves it`
      : !cc.code ? 'It stays in every folder it is filed in'
        : cc.filed ? `It stays in every folder it is filed in, the row's ${cc.code} folder too`
          : `It stays in every folder it is filed in, and goes in the row's ${cc.code} folder too (made if it is missing), as attaching from the row files it`]);
    P.section(card, 'afterwards', 'Afterwards', [removing ? ROW_DETACH_UNDO : 'Undo (for 24 hours while no one changes the file or the row) detaches it again, the file\'s name typed']);
    if (removing) body.removeProcurementId = id; else body.addProcurementId = id;
    after = Object.assign({}, doc, { procurement_ids: afterIds.slice().sort() });
  } else {
    card = P.baseCard(b, { kind, division, title: `Detach a file from a delivery \u00b7 ${label}`, record: doc.filename,
      summary: `${doc.filename} \u00b7 PO ${change.poNumber || ''} \u00b7 ${change.lineText || 'a delivery'}` });
    // The delivery it comes off, struck, as a delivery taken off an order is
    // shown: not "Attached" struck with the delivery read as the new value.
    rows.push(P.row('delivery', 'Delivery', 'Taken off', { before: `PO ${change.poNumber || '(no number)'} \u00b7 ${change.lineText || ''}` }));
    card.blocks.push({ heading: doc.filename, rows });
    // It stays on the order where it is on it (a delivery's file is, as the
    // handler links it; an older link may hang off the delivery alone).
    const onOrder = doc.po_ids.includes(String(change.removePoLineId).split(':')[0]);
    P.section(card, 'stays', 'Also', [`The file is not deleted: it stays${onOrder ? ` on PO ${change.poNumber || 'the order'}, and` : ''} in every folder it is filed in, as the delivery's Detach leaves it`]);
    P.section(card, 'afterwards', 'Afterwards', [LINE_NO_UNDO]);
    body.removePoLineId = change.removePoLineId;
    after = Object.assign({}, doc, { po_line_ids: doc.po_line_ids.filter(x => x !== change.removePoLineId) });
  }
  const detaching = !body.addProcurementId;
  const typed = C.typeable(doc.filename);
  if (detaching) {
    card.danger = true;
    card.confirm = { label: 'Detach', typed, prompt: `Type ${typed} to detach it` };
  }
  return {
    kind, verb: 'edit', division, record: doc.filename, card,
    items: [{ kind, division, recordId: doc.id, basePrint: docPrint(doc), before: C.clone(doc), after,
      request: { call: { handler: 'documents', method: 'PATCH', query: { division, id: doc.id }, body },
        rowName: change.rowName || null, poNumber: change.poNumber || null, lineText: change.lineText || null,
        ...(detaching ? { confirmText: typed } : {}) } }],
  };
}
const detaching = input => input && (txt(input.detach_row).trim() || txt(input.detach_delivery).trim());
const detachChange = change => change && (change.removeProcurementId || change.addProcurementId || change.removePoLineId);

async function buildEdit(b, input, preset) {
  if (preset ? detachChange(preset.change) : detaching(input)) return buildDetach(b, input, preset);
  const kind = 'docs.edit';
  const P = C.preview();
  let division, doc, list, place, change;
  if (preset) {
    ({ division, doc, change } = preset);
    const p = uploadPolicy(b.authz, division);
    if (!p.ok) return { refused: p.reason, kind, division };
    list = await listing(b.ctx, division, doc.project_id);
    if (list.error) return { error: list.error };
    place = await placeLabel(b, division, doc.project_id);
    // Undo puts the file back on an order only while the order is on the
    // list for the file's job, as the tab's Link to PO picker offers it: the
    // handler would make a folder for an order that is gone.
    if (change.addPoId) {
      const l = await b.list(division);
      if (l.error) return { error: l.error };
      const o = l.list.find(x => String(x.id) === String(change.addPoId));
      const n = change.poNumber || (o && txt(o.po_number)) || 'That order';
      if (!o) return { refused: `${n} is no longer on ${policy.divisionLabel(division)}'s list, so Undo cannot put the file back on it.`, kind, division };
      if (!orderFits(doc, o)) return { refused: `${n} is on another job now, so Undo cannot put the file back on it.`, kind, division };
    }
  } else {
    const pick = await pickDivision(b, input || {}, kind, uploadPolicy);
    if (!pick.division) return pick.out;
    division = pick.division;
    const loc = await locateFile(b, division, input, kind);
    if (!loc.doc) return loc.out;
    ({ doc, list, place } = loc);
    change = {};
    const linkRef = txt(input.link_po).trim();
    const unlinkRef = txt(input.unlink_po).trim();
    if (!linkRef && !unlinkRef) return { error: 'Say which purchase order to link the file to, or take it off. Documents offers no other change to a file.' };
    if (linkRef) {
      const f = await findOrder(b, division, doc, linkRef, { onFile: false });
      if (f.out) return withKind(f.out, kind, division);
      if (f.error) return { error: f.error };
      if (doc.po_ids.includes(String(f.order.id))) return { error: `${doc.filename} is already on ${f.order.po_number || 'that order'}. Nothing was prepared.` };
      Object.assign(change, { addPoId: String(f.order.id), poNumber: txt(f.order.po_number) });
    }
    if (unlinkRef) {
      if (!doc.po_ids.length) return { error: `${doc.filename} is not on any purchase order.` };
      const f = await findOrder(b, division, doc, unlinkRef, { onFile: true });
      if (f.out) return withKind(f.out, kind, division);
      if (f.error) return { error: f.error };
      Object.assign(change, { removePoId: String(f.order.id), removedNumber: txt(f.order.po_number) });
    }
  }
  if (!managesAny(b.authz, division) && doc.uploaded_by !== b.username) {
    return { refused: 'You can only change your own uploads (level 2 changes only the files it uploaded).', kind, division };
  }
  const label = policy.divisionLabel(division);
  const before = await orderNumbers(b, division, doc.po_ids);
  const afterIds = doc.po_ids.filter(id => id !== change.removePoId).concat(change.addPoId ? [change.addPoId] : []);
  const after = await orderNumbers(b, division, afterIds);
  const lines = change.removePoId ? doc.po_line_ids.filter(t => t.split(':')[0] === change.removePoId).length : 0;
  const card = P.baseCard(b, { kind, division, title: `${change.addPoId && !change.removePoId ? 'Link a file to an order' : change.addPoId ? 'Move a file to another order' : 'Take a file off an order'} \u00b7 ${label}`,
    record: doc.filename, summary: `${doc.filename} \u00b7 ${place}` });
  const rows = (await fileRows(b, division, doc, list, place, { skipOrders: true }))
    .concat([P.row('orders', 'Purchase orders', after.join(', ') || 'None', { before: before.join(', ') || 'None' })]);
  card.blocks.push({ heading: doc.filename, rows });
  const stays = [];
  // api/documents.js ensurePoFolder: under the job's Purchase Orders, or the
  // General / Non-Job area's Unassigned POs for a file on no job.
  if (change.addPoId) stays.push(`It also goes in the order's own folder under ${doc.project_id ? 'Purchase Orders' : 'Unassigned POs'} (PO ${change.poNumber || 'its number'}), as Link to PO files it`);
  if (change.removePoId) stays.push('It stays in every folder it is in, the order\'s own folder too');
  if (lines) stays.push(`It is on ${lines === 1 ? 'one of the order\'s deliveries' : `${lines} of the order's deliveries`}: taking it off the order takes it off ${lines === 1 ? 'that delivery' : 'those'} too`);
  P.section(card, 'stays', 'Also', stays);
  const undoLine = lines
    ? 'No Undo: the deliveries it comes off cannot be put back from here (attach it again from the delivery\'s paperclip)'
    : change.addPoId && !change.removePoId
      ? 'Undo (for 24 hours while no one changes the file) takes it off the order again; it stays in the order\'s folder'
      : 'Undo (for 24 hours while no one changes the file) puts it back as it was';
  P.section(card, 'afterwards', 'Afterwards', [undoLine]);
  const body = {};
  if (change.addPoId) Object.assign(body, { addPoId: change.addPoId, poNumber: change.poNumber || undefined });
  if (change.removePoId) body.removePoId = change.removePoId;
  return {
    kind, verb: 'edit', division, record: doc.filename, card,
    items: [{ kind, division, recordId: doc.id, basePrint: docPrint(doc), before: C.clone(doc), after: Object.assign({}, doc, { po_ids: afterIds.slice().sort() }),
      request: { call: { handler: 'documents', method: 'PATCH', query: { division, id: doc.id }, body },
        poNumber: change.poNumber || null, removedNumber: change.removedNumber || null, lineLinks: lines } }],
  };
}

// ── docs.delete, and docs.restore (its Undo) ────────────────────────────────

const TRASH_LINE = `Moves to the trash. An admin can restore it for ${TRASH_DAYS} days, then it is purged.`;

async function buildDelete(b, input, preset) {
  const kind = 'docs.delete';
  const P = C.preview();
  let division, doc, list, place, shown;
  if (preset) {
    ({ division, doc } = preset);
    const p = uploadPolicy(b.authz, division);
    if (!p.ok) return { refused: p.reason, kind, division };
    list = await listing(b.ctx, division, doc.project_id);
    if (list.error) return { error: list.error };
    shown = list.documents.find(d => String(d.id) === doc.id);
    if (!shown) return { error: `${doc.filename} is not in Documents now.` };
    place = await placeLabel(b, division, doc.project_id);
  } else {
    const pick = await pickDivision(b, input || {}, kind, uploadPolicy);
    if (!pick.division) return pick.out;
    division = pick.division;
    const loc = await locateFile(b, division, input, kind);
    if (!loc.doc) return loc.out;
    ({ doc, list, place, shown } = loc);
  }
  const admin = deletesAny(b.authz, division);
  // The listing's own word on it, by the database's clock: an admin any
  // file; anyone else who uploads here, their own upload for 24 hours.
  if (!admin && shown.canTrash !== true) {
    const mine = doc.uploaded_by && doc.uploaded_by === b.username;
    return { refused: mine
      ? `You can move your own upload to the trash only within ${OWN_TRASH_HOURS} hours of uploading it. Ask an administrator to delete it.`
      : 'You can only move your own uploads to the trash. Ask an administrator to delete this one.', kind, division };
  }
  const label = policy.divisionLabel(division);
  const card = P.baseCard(b, { kind, division, title: `Delete a file \u00b7 ${label}`, record: doc.filename, summary: `${doc.filename} \u00b7 ${place}` });
  card.blocks.push({ heading: doc.filename, rows: await fileRows(b, division, doc, list, place) });
  P.section(card, 'deleted', 'Deleted', [TRASH_LINE]);
  P.section(card, 'afterwards', 'Afterwards', [admin
    ? 'Undo (admins, for 24 hours while it is still in the trash) restores it'
    : `No Undo at your level: an admin can restore it for ${TRASH_DAYS} days`]);
  // The whole name, as a keyboard types it (C.typeable: "Survey - Rev B.pdf"
  // for "Survey – Rev B.pdf"); the confirm reads what is typed the same way.
  const typed = C.typeable(doc.filename);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division, record: doc.filename, card,
    items: [{ kind, division, recordId: doc.id, basePrint: docPrint(doc), before: C.clone(doc), after: null,
      request: { call: { handler: 'documents', method: 'DELETE', query: { division, id: doc.id }, body: {} }, confirmText: typed,
        since: new Date().toISOString(), own: !admin } }],
  };
}

async function buildRestore(b, division, gone) {
  const kind = 'docs.restore';
  const P = C.preview();
  const p = adminPolicy(b.authz, division);
  if (!p.ok) return { refused: p.reason, kind, division };
  const place = await placeLabel(b, division, gone.project_id);
  const list = await listing(b.ctx, division, gone.project_id);
  if (list.error) return { error: list.error };
  const label = policy.divisionLabel(division);
  const card = P.baseCard(b, { kind, division, title: `Restore a file \u00b7 ${label}`, record: gone.filename, summary: `${gone.filename} \u00b7 ${place}` });
  card.blocks.push({ heading: gone.filename, rows: await fileRows(b, division, gone, list, place) });
  card.notes.push('It comes back to the folders it was in; to the General / Non-Job area\'s Recovered folder if none of them is left.');
  return {
    kind, verb: 'restore', division, record: gone.filename, card,
    items: [{ kind, division, recordId: gone.id, basePrint: docPrint(gone), before: C.clone(gone), after: Object.assign({}, gone, { deleted_at: null }),
      request: { call: { handler: 'documents', method: 'PATCH', query: { division, id: gone.id }, body: { restore: true } } } }],
  };
}

// ── docs.folder.create, and docs.folder.delete (its Undo) ──────────────────

async function buildFolder(b, input) {
  const kind = 'docs.folder.create';
  const P = C.preview();
  const pick = await pickDivision(b, input || {}, kind, uploadPolicy);
  if (!pick.division) return pick.out;
  const division = pick.division;
  const name = txt(input.name).replace(/\s+/g, ' ').trim();
  if (!name) return withKind(P.needs('name', 'What should the new folder be called?', []), kind, division);
  if (!b.inTyped(name)) return { error: `Use the user's own words for the folder's name: "${name.slice(0, 60)}" is not in what they typed.` };
  if (name.length > 120) return { refused: 'Folder name is too long', kind, division };
  const where = await pickPlace(b, division, input, kind);
  if (where.out) return where.out;
  if (where.any) {
    const projects = await b.projects(division);
    const typedToks = new Set(b.typed.flatMap(t => R.tokens(t)));
    const hits = projects.filter(p => { const w = R.tokens(p.name); return w.length && w.every(x => typedToks.has(x)); }).slice(0, 4);
    return withKind(P.needs('job', 'Which job\'s Documents, or the General / Non-Job area?',
      [{ label: GENERAL, value: GENERAL }].concat(P.jobChoices(hits))), kind, division);
  }
  const list = await listing(b.ctx, division, where.projectId);
  if (list.error) return { error: list.error };
  // The tab makes a place's standard folders the first time it is opened
  // (its PUT), and "+ New Folder" is there only once it is: a folder made
  // before would take a standard folder's name for good ("Submittals (2)").
  if (!list.folders.length) return { refused: unseeded(where.place), kind, division };
  const live = list.folders.filter(f => f && f.kind !== 'trash' && !f.archived && f.slug !== 'recovered');
  let parent = null;
  const parentText = txt(input.parent).replace(/\bfolder\b/i, '').trim();
  if (parentText) {
    if (!b.inTyped(parentText)) return { error: `"${parentText.slice(0, 60)}" is not how the user named the folder it goes in. Use their words, or ask them.` };
    const hits = live.filter(f => fold(f.name) === fold(parentText) || (f.slug && fold(txt(f.slug).replace(/-/g, ' ')) === fold(parentText)));
    if (hits.length !== 1) {
      const tops = live.filter(f => !f.parent_id).slice(0, 12);
      return withKind(P.needs('parent', hits.length > 1 ? `More than one folder in Documents \u203a ${where.place} is called that. Which one?`
        : `There is no folder "${parentText.slice(0, 60)}" in Documents \u203a ${where.place}. Which folder does it go in?`,
      (hits.length > 1 ? hits : tops).map(f => ({ label: folderPath(list.folders, f, where.place), value: f.name }))), kind, division);
    }
    parent = hits[0];
  }
  const parentId = parent ? String(parent.id) : null;
  const clash = list.folders.find(f => String(f.parent_id || '') === String(parentId || '') && fold(f.name) === fold(name));
  if (clash) return { refused: 'A folder with that name already exists here.', kind, division };
  const label = policy.divisionLabel(division);
  const inside = parent ? folderPath(list.folders, parent, where.place) : `Documents \u203a ${where.place}`;
  const card = P.baseCard(b, { kind, division, title: `Add a folder \u00b7 ${label}`, record: name, summary: `${inside} \u203a ${name}` });
  card.blocks.push({ heading: 'New folder', rows: [P.row('name', 'Folder', name), P.row('job', 'Job', where.place), P.row('parent', 'Inside', inside)] });
  const undoOk = managePolicy(b.authz, division).ok;
  P.section(card, 'afterwards', 'Afterwards', [undoOk
    ? 'Undo (level 3 and admins, for 24 hours while it is still empty) deletes it again'
    : `No Undo at your level: a level 3 or admin can delete it while it is empty`]);
  const query = Object.assign({ division, folder: '1' }, where.projectId ? { projectId: where.projectId } : {});
  return {
    kind, verb: 'create', division, record: name, card,
    items: [{ kind, division, recordId: 'new', basePrint: C.printOf({ parentId, names: list.folders.filter(f => String(f.parent_id || '') === String(parentId || '')).map(f => fold(f.name)).sort() }),
      before: null, after: { name, parent_id: parentId, project_id: where.projectId },
      request: { call: { handler: 'documents', method: 'POST', query, body: Object.assign({ name }, parentId ? { parentId } : {}) },
        projectId: where.projectId, place: where.place } }],
  };
}

const unseeded = place => `${place}'s standard folders are made the first time its Documents tab is opened. Open it once, then ask again.`;

async function folderEmpty(sql, id) {
  const held = await sql`SELECT COUNT(*)::int AS n FROM document_links WHERE link_type = 'folder' AND target_id = ${String(id)}`;
  const kids = await sql`SELECT COUNT(*)::int AS n FROM project_folders WHERE parent_id = ${String(id)}`;
  return !Number(rowsOf(held)[0].n) && !Number(rowsOf(kids)[0].n);
}

const folderPrint = f => C.printOf(f ? { id: String(f.id), name: txt(f.name), parent_id: f.parent_id ? String(f.parent_id) : null } : null);

async function buildFolderDelete(b, division, folder, projectId) {
  const kind = 'docs.folder.delete';
  const P = C.preview();
  const p = managePolicy(b.authz, division);
  if (!p.ok) return { refused: p.reason, kind, division };
  const place = await placeLabel(b, division, projectId);
  const list = await listing(b.ctx, division, projectId);
  if (list.error) return { error: list.error };
  const label = policy.divisionLabel(division);
  const path = folderPath(list.folders, folder, place);
  const card = P.baseCard(b, { kind, division, title: `Delete a folder \u00b7 ${label}`, record: txt(folder.name), summary: path });
  card.blocks.push({ heading: txt(folder.name), rows: [P.row('name', 'Folder', folder.name), P.row('job', 'Job', place), P.row('parent', 'Where', path)] });
  P.section(card, 'deleted', 'Deleted', ['The folder is empty: nothing in it is deleted']);
  const typed = C.typeable(folder.name);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division, record: txt(folder.name), card,
    items: [{ kind, division, recordId: String(folder.id), basePrint: folderPrint(folder), before: Object.assign({ project_id: projectId }, C.clone(folder)), after: null,
      request: { call: { handler: 'documents', method: 'DELETE', query: Object.assign({ division, folderId: String(folder.id) }, projectId ? { projectId } : {}), body: {} },
        confirmText: typed, projectId } }],
  };
}

async function readFolder(sql, co, division, id) {
  const r = await sql`SELECT id, parent_id, name, kind, project_id FROM project_folders WHERE id = ${String(id)} AND company_code = ${co} AND division = ${division}`;
  const f = rowsOf(r)[0];
  return f ? { id: String(f.id), parent_id: f.parent_id ? String(f.parent_id) : null, name: txt(f.name), kind: txt(f.kind), project_id: f.project_id ? String(f.project_id) : null } : null;
}

// ── Execution ───────────────────────────────────────────────────────────────

function failure(a) {
  if (a.status >= 500 || !a.status) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: C.answerWords(a.body) };
}

function call(ctx, row, item) {
  const c = item.request.call;
  return invoke(c.handler, { method: c.method, query: c.query, body: c.body, authorization: ctx.authorization, mathis: { actionId: row.id } });
}

const where = row => `${policy.divisionLabel(row.division)} Documents`;

function editMessage(row, item) {
  const r = item.request || {};
  const name = item.before && item.before.filename;
  const body = (r.call && r.call.body) || {};
  if (body.removeProcurementId) return `Detached ${name} from the Procurement row ${r.rowName || ''} in ${where(row)}. The file is not deleted.`.replace(/row {2}in/, 'row in');
  if (body.addProcurementId) return `Attached ${name} to the Procurement row ${r.rowName || ''} again in ${where(row)}.`.replace(/row {2}again/, 'row again');
  if (body.removePoLineId) return `Detached ${name} from the delivery ${r.lineText || ''} on PO ${r.poNumber || ''} in ${where(row)}. The file is not deleted.`;
  if (body.addPoId && body.removePoId) return `Moved ${name} from ${r.removedNumber || 'the order'} to ${r.poNumber || 'the order'} in ${where(row)}.`;
  if (body.addPoId) return `Linked ${name} to ${r.poNumber || 'the order'} in ${where(row)}.`;
  return `Took ${name} off ${r.removedNumber || 'the order'} in ${where(row)}.`;
}

/** The record-level rule the PATCH applies: any file at level 3 and up, one's own at level 2. */
function ownProblem(authz, division, doc) {
  if (managesAny(authz, division)) return null;
  return doc.uploaded_by === authz.username ? null : 'You can only change your own uploads';
}

const run = {
  'docs.edit': {
    async preflight(ctx, row, item) {
      const doc = await readDoc(ctx.sql, ctx.authz.companyCode, row.division, item.record_id);
      if (!doc || doc.deleted_at) return { stale: true, why: `${(item.before && item.before.filename) || 'The file'} was deleted since this card was made. Nothing was changed.` };
      const own = ownProblem(ctx.authz, row.division, doc);
      if (own) return { error: own, status: 403 };
      // The order it goes on, still on the list for the file's job as the
      // card showed it (the handler would file it under an order that is
      // gone, or moved to another job or division).
      const body = (item.request.call && item.request.call.body) || {};
      if (body.addPoId) {
        const l = await R.loadList(ctx.authorization, row.division);
        if (l.error) return { error: l.error, status: l.status };
        const o = l.list.find(x => String(x.id) === String(body.addPoId));
        const n = item.request.poNumber || 'The order';
        if (!o) return { stale: true, why: `${n} is no longer on ${policy.divisionLabel(row.division)}'s list. Nothing was changed.` };
        if (!orderFits(doc, o)) return { stale: true, why: `${n} is on another job now. Nothing was changed.` };
      }
      if (body.addProcurementId && !(await liveRow(ctx.sql, ctx.authz.companyCode, doc, body.addProcurementId))) {
        return { stale: true, why: `${item.request.rowName || 'That row'} is no longer on the job's Procurement sheet. Nothing was changed.` };
      }
      if (docPrint(doc) !== item.base_print) return { stale: true };
      return { ok: true, current: doc };
    },
    async run(ctx, row, item) {
      const a = await call(ctx, row, item);
      if (a.status === 200 && a.body && a.body.document) {
        const doc = await readDoc(ctx.sql, ctx.authz.companyCode, row.division, item.record_id);
        return { outcome: 'landed', answer: a, after: doc, afterPrint: docPrint(doc), message: editMessage(row, item) };
      }
      if (a.status === 404) return { outcome: 'stale', answer: a, why: `${(item.before && item.before.filename) || 'The file'} is not where it was. Nothing was changed.` };
      return failure(a);
    },
    async landed(sql, row, item) {
      const doc = await readDoc(sql, row.company_code, row.division, item.record_id);
      if (!doc || doc.deleted_at) return { landed: false };
      const body = (item.request.call && item.request.call.body) || {};
      if (body.addPoId && !doc.po_ids.includes(String(body.addPoId))) return { landed: false };
      if (body.removePoId && doc.po_ids.includes(String(body.removePoId))) return { landed: false };
      if (body.removeProcurementId && doc.procurement_ids.includes(String(body.removeProcurementId))) return { landed: false };
      if (body.addProcurementId && !doc.procurement_ids.includes(String(body.addProcurementId))) return { landed: false };
      if (body.removePoLineId && doc.po_line_ids.includes(String(body.removePoLineId))) return { landed: false };
      if (docPrint(doc) === item.base_print) return { landed: false };
      return { landed: true, after: doc, afterPrint: docPrint(doc), message: editMessage(row, item) };
    },
  },
  'docs.delete': {
    async preflight(ctx, row, item) {
      const doc = await readDoc(ctx.sql, ctx.authz.companyCode, row.division, item.record_id);
      if (!doc || doc.deleted_at) return { gone: true };
      if (docPrint(doc) !== item.base_print) return { stale: true };
      return { ok: true, current: doc };
    },
    async run(ctx, row, item) {
      const a = await call(ctx, row, item);
      const name = item.before && item.before.filename;
      if (a.status === 200 && a.body && a.body.alreadyDeleted) return { outcome: 'gone', answer: a };
      if (a.status === 200) {
        const doc = await readDoc(ctx.sql, ctx.authz.companyCode, row.division, item.record_id);
        return { outcome: 'landed', answer: a, after: doc, afterPrint: docPrint(doc),
          message: `Moved ${name} to the trash in ${where(row)}. An admin can restore it for ${TRASH_DAYS} days.` };
      }
      if (a.status === 404) return { outcome: 'gone', answer: a };
      if (a.status === 409) return { outcome: 'stale', answer: a, why: `${name} changed just now. Nothing was deleted.` };
      return failure(a);
    },
    async landed(sql, row, item) {
      const doc = await readDoc(sql, row.company_code, row.division, item.record_id);
      if (!doc || !doc.deleted_at || doc.deleted_by !== row.username || Date.parse(doc.deleted_at) < Date.parse(item.request.since)) return { landed: false };
      return { landed: true, after: doc, afterPrint: docPrint(doc),
        message: `Moved ${doc.filename} to the trash in ${where(row)}. An admin can restore it for ${TRASH_DAYS} days.` };
    },
    goneMessage(row, item) { return `${(item.before && item.before.filename) || 'The file'} was already in the trash. Nothing more was deleted.`; },
  },
  'docs.restore': {
    async preflight(ctx, row, item) {
      const doc = await readDoc(ctx.sql, ctx.authz.companyCode, row.division, item.record_id);
      if (!doc) return { stale: true, why: `${(item.before && item.before.filename) || 'The file'} has been purged from the trash. Nothing was restored.` };
      if (!doc.deleted_at) return { stale: true, why: `${doc.filename} is back in Documents already. Nothing was changed.` };
      if (docPrint(doc) !== item.base_print) return { stale: true };
      return { ok: true, current: doc };
    },
    async run(ctx, row, item) {
      const a = await call(ctx, row, item);
      const name = item.before && item.before.filename;
      if (a.status === 200 && a.body) {
        const doc = await readDoc(ctx.sql, ctx.authz.companyCode, row.division, item.record_id);
        const re = a.body.rehomed ? ' None of its folders was left, so it is in the General / Non-Job area\'s Recovered folder.' : '';
        return { outcome: 'landed', answer: a, after: doc, afterPrint: docPrint(doc), message: `Restored ${name} in ${where(row)}.${re}` };
      }
      if (a.status === 404) return { outcome: 'stale', answer: a, why: `${name} has been purged from the trash. Nothing was restored.` };
      return failure(a);
    },
    async landed(sql, row, item) {
      const doc = await readDoc(sql, row.company_code, row.division, item.record_id);
      if (!doc || doc.deleted_at) return { landed: false };
      return { landed: true, after: doc, afterPrint: docPrint(doc), message: `Restored ${doc.filename} in ${where(row)}.` };
    },
  },
  'docs.folder.create': {
    async preflight(ctx, row, item) {
      const r = item.request;
      // The job still on the job list (a folder under a deleted job is seen
      // by no one), and its folders made by the tab.
      if (r.projectId) {
        const cat = await R.loadCatalog(ctx.authorization);
        if (cat.error) return { error: cat.error, status: cat.status };
        const jobs = (cat.divisions[row.division] && cat.divisions[row.division].projects) || [];
        if (!jobs.some(p => String(p.id) === String(r.projectId))) {
          return { stale: true, why: `${r.place} is no longer on ${policy.divisionLabel(row.division)}'s job list. Nothing was made.` };
        }
      }
      const list = await listing(ctx, row.division, r.projectId);
      if (list.error) return list;
      if (!list.folders.length) return { stale: true, why: `${unseeded(r.place)} Nothing was made.` };
      const parentId = (r.call.body && r.call.body.parentId) || null;
      if (parentId && !list.folders.some(f => String(f.id) === String(parentId))) {
        return { stale: true, why: `The folder it was to go in is no longer in Documents \u203a ${r.place}. Nothing was made.` };
      }
      const names = list.folders.filter(f => String(f.parent_id || '') === String(parentId || '')).map(f => fold(f.name)).sort();
      if (names.includes(fold(r.call.body.name))) return { stale: true, why: `A folder called ${r.call.body.name} was made there since this card was. Nothing was made.` };
      return { ok: true, current: null };
    },
    async run(ctx, row, item) {
      const a = await call(ctx, row, item);
      if (a.status === 201 && a.body && a.body.folder) {
        const f = a.body.folder;
        const after = { id: String(f.id), name: txt(f.name), parent_id: f.parent_id ? String(f.parent_id) : null, project_id: item.request.projectId || null };
        return { outcome: 'landed', answer: a, after, afterPrint: folderPrint(after),
          message: `Added the folder ${after.name} in Documents \u203a ${item.request.place} (${policy.divisionLabel(row.division)}).` };
      }
      if (a.status === 404) return { outcome: 'stale', answer: a, why: `The folder it was to go in is no longer in Documents \u203a ${item.request.place}. Nothing was made.` };
      return failure(a);
    },
    async landed(sql, row, item) {
      const r = await sql`
        SELECT folder_id FROM document_audit_log
        WHERE company_code = ${row.company_code} AND division = ${row.division} AND action = 'FOLDER_CREATE' AND detail->>'action_id' = ${row.id}
        ORDER BY id DESC LIMIT 1
      `;
      const id = (rowsOf(r)[0] || {}).folder_id;
      const f = id ? await readFolder(sql, row.company_code, row.division, id) : null;
      if (!f) return { landed: false };
      const after = { id: f.id, name: f.name, parent_id: f.parent_id, project_id: f.project_id };
      return { landed: true, after, afterPrint: folderPrint(after),
        message: `Added the folder ${f.name} in Documents \u203a ${item.request.place} (${policy.divisionLabel(row.division)}).` };
    },
  },
  'docs.folder.delete': {
    async preflight(ctx, row, item) {
      const f = await readFolder(ctx.sql, ctx.authz.companyCode, row.division, item.record_id);
      if (!f) return { gone: true };
      if (folderPrint(f) !== item.base_print) return { stale: true };
      if (!(await folderEmpty(ctx.sql, f.id))) return { stale: true, why: `${f.name} holds files or folders now, so it is not deleted. Nothing was changed.` };
      return { ok: true, current: f };
    },
    async run(ctx, row, item) {
      const a = await call(ctx, row, item);
      if (a.status === 200) {
        return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted the empty folder ${item.before && item.before.name} from ${where(row)}.` };
      }
      if (a.status === 404) return { outcome: 'gone', answer: a };
      if (a.status === 400) return { outcome: 'stale', answer: a, why: `${C.answerWords(a.body)} Nothing was changed.` };
      return failure(a);
    },
    async landed(sql, row, item) {
      const f = await readFolder(sql, row.company_code, row.division, item.record_id);
      if (f) return { landed: false };
      return { landed: true, after: null, afterPrint: null, message: `Deleted the empty folder ${item.before && item.before.name} from ${where(row)}.` };
    },
    goneMessage(row, item) { return `The folder ${(item.before && item.before.name) || ''} was already deleted. Nothing more was deleted.`; },
  },
};

// ── Undo ────────────────────────────────────────────────────────────────────

function inverse(key, item) {
  if (key === 'docs.edit') {
    const body = (item && item.request && item.request.call && item.request.call.body) || {};
    // A delivery's Detach has no Undo: the handler has no addPoLineId.
    return item && item.request && (Number(item.request.lineLinks) > 0 || body.removePoLineId) ? null : 'docs.edit';
  }
  if (key === 'docs.delete') return 'docs.restore';
  if (key === 'docs.restore') return 'docs.delete';
  if (key === 'docs.folder.create') return 'docs.folder.delete';
  return null;
}

async function undoCheck(ctx, row, item) {
  const rec = (row.card && row.card.record) || 'The file';
  const changed = { reason: `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.` };
  if (row.kind === 'docs.folder.create') {
    const id = item.after && item.after.id;
    const f = id ? await readFolder(ctx.sql, ctx.authz.companyCode, row.division, id) : null;
    if (!f) return { reason: `${rec} is not in Documents any more, so there is nothing to undo.` };
    if (folderPrint(f) !== item.after_print) return changed;
    if (!(await folderEmpty(ctx.sql, f.id))) return { reason: `${rec} holds files or folders now, so Undo is no longer offered.` };
    return { ok: true, current: f };
  }
  const doc = await readDoc(ctx.sql, ctx.authz.companyCode, row.division, item.record_id);
  if (!doc) return { reason: `${rec} has been purged, so there is nothing to undo.` };
  if (row.kind === 'docs.delete' && !doc.deleted_at) return { reason: `${rec} is back in Documents, so there is nothing to undo.` };
  if (row.kind !== 'docs.delete' && doc.deleted_at) return { reason: `${rec} is in the trash now, so Undo is no longer offered.` };
  if (docPrint(doc) !== item.after_print) return changed;
  if (row.kind === 'docs.edit') {
    const own = ownProblem(ctx.authz, row.division, doc);
    if (own) return { reason: `${own}: ${rec} is not, so Undo is not offered at your level.`, status: 403 };
  }
  return { ok: true, current: doc };
}

async function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind, item);
  if (inv === 'docs.edit') {
    const body = (item.request.call && item.request.call.body) || {};
    const change = {};
    if (body.removeProcurementId) Object.assign(change, { addProcurementId: String(body.removeProcurementId), rowName: item.request.rowName || '' });
    if (body.addProcurementId) Object.assign(change, { removeProcurementId: String(body.addProcurementId), rowName: item.request.rowName || '' });
    if (body.addPoId) Object.assign(change, { removePoId: String(body.addPoId), removedNumber: item.request.poNumber || '' });
    if (body.removePoId) Object.assign(change, { addPoId: String(body.removePoId), poNumber: item.request.removedNumber || '' });
    return buildEdit(b, null, { division: row.division, doc: check.current, change });
  }
  if (inv === 'docs.restore') return buildRestore(b, row.division, check.current);
  if (inv === 'docs.delete') return buildDelete(b, null, { division: row.division, doc: check.current });
  if (inv === 'docs.folder.delete') return buildFolderDelete(b, row.division, check.current, check.current.project_id || null);
  return { error: 'An undo card could not be made.' };
}

// ── The registry entries ────────────────────────────────────────────────────

const SEES = { rows: ['file', 'job', 'folders', 'note', 'orders', 'procurement', 'delivery', 'uploaded', 'size', 'name', 'parent'], sections: ['stays', 'deleted', 'afterwards'] };
// Level 1 reads every file of the tab, as level 2 and up do; sales nothing.
const FIELDS = C.cardFields({ level1: SEES, level2: SEES, level3: SEES, admin: SEES, platform: SEES });

const NO_UNDO = {
  'docs.edit': 'Undo is not available at your level. Level 2 and up can change the file\'s orders on the Documents tab.',
  'docs.delete': `Undo is not available at your level: an admin can restore it for ${TRASH_DAYS} days.`,
  'docs.restore': 'Undo is not available at your level. An admin can delete it on the Documents tab.',
  'docs.folder.create': 'Undo is not available at your level: a level 3 or admin can delete the folder while it is empty.',
};

function spec(key, o) {
  return Object.assign({
    key, family: 'doc', records: 'doc', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: o.policy, cardTier, cardFields: FIELDS,
    inverse: item => inverse(key, item),
    noUndoAtLevel: () => NO_UNDO[key] || 'Undo is not available at your level.',
    confirmText: o.danger ? (rec => txt(rec && (rec.filename || rec.name))) : null,
    touched: (row, item, after) => {
      if (key === 'docs.folder.create' || key === 'docs.folder.delete') {
        const pid = (item.request && item.request.projectId) || null;
        return { kind: 'doc', divisions: [row.division], ids: [], poIds: [], poLineIds: [], projectIds: pid ? [String(pid)] : [], documentIds: [] };
      }
      const body = (item.request && item.request.call && item.request.call.body) || {};
      const t = docTouched(row.division, after || item.before, [body.addPoId, body.removePoId].filter(Boolean).concat((item.before && item.before.po_ids) || []));
      if (body.removePoLineId) t.poLineIds = [...new Set(t.poLineIds.concat([String(body.removePoLineId)]))];
      // A row's Detach (or its Undo) changes the Procurement sheet's paperclip
      // too: the Turf page reads the sheet again as well.
      const rowId = body.removeProcurementId || body.addProcurementId;
      if (rowId) t.also = [{ kind: 'procurement', divisions: [row.division], ids: [String(rowId)] }];
      return t;
    },
    noUndoNote: item => {
      const body = (item && item.request && item.request.call && item.request.call.body) || {};
      return key === 'docs.edit' && body.removePoLineId ? LINE_NO_UNDO_NOTE : null;
    },
    undoCheck, buildUndo,
  }, run[key]);
}

const KINDS = {
  'docs.edit': spec('docs.edit', { verb: 'edit', tool: 'propose_document_po_link', policy: uploadPolicy }),
  'docs.delete': spec('docs.delete', { verb: 'delete', danger: true, tool: 'propose_document_delete', policy: uploadPolicy }),
  'docs.restore': spec('docs.restore', { verb: 'restore', policy: adminPolicy }),
  'docs.folder.create': spec('docs.folder.create', { verb: 'create', tool: 'propose_document_folder', policy: uploadPolicy }),
  'docs.folder.delete': spec('docs.folder.delete', { verb: 'delete', danger: true, policy: managePolicy }),
};

const BUILDERS = {
  propose_document_po_link: buildEdit,
  propose_document_delete: buildDelete,
  propose_document_folder: buildFolder,
};

module.exports = { DIVISIONS, TOOLS, KINDS, BUILDERS, uploadPolicy, managePolicy, adminPolicy, cardTier,
  _test: { readDoc, docPrint, inverse, stem, fileMatches, nearFiles, generalNamed, idOf, withoutId } };
