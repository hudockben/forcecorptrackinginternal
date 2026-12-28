'use strict';
/**
 * The Safety Center's documents (PR 3, G3): a weekly form left out of the
 * Employee Sign Rate or counted again, archived or brought back. The writes
 * are safety.html's own, in-process as the confirming login:
 *
 *   safety.document.exclude-rate  PUT    /api/safety-documents?id=  { excludeFromRate }
 *   safety.document.archive       DELETE ?id=            (red: the title typed)
 *   safety.document.restore       DELETE ?id=&restore=1
 *
 * Who: a safety supervisor (safetyCapabilities(...).canManage: the Safety
 * Center's admin and level 3), as the handler and the page; read with the
 * Safety Center's own level, where an explicit grant wins over a platform
 * admin's default. Archiving never deletes: the form and its signatures stay.
 *
 * Filed under the division 'safety'. A card names the form and its week.
 */

const R = require('../resolve');
const C = require('./common');

const { txt } = C;
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);
const DIVISION = 'safety';

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const DOC = S(200, 'The safety document, by its title as the user said it (a week too, when given), or a choice\'s text from an earlier question.');

const TOOLS = [
  {
    name: 'propose_safety_document_rate', kind: 'safety.document.exclude-rate', family: 'safety', verb: 'edit', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare leaving a Safety Center document out of the Employee Sign Rate, or counting it again, for the user to confirm. Several documents given the same change are one card: name them in documents (up to 25). Safety supervisors only.',
    oneDescription: 'Prepare leaving a Safety Center document out of the Employee Sign Rate, or counting it again, for the user to confirm. One document per card. Safety supervisors only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      document: DOC, exclude: { type: 'boolean', description: 'true: leave it out of the sign rate; false: count it again.' },
      documents: { type: 'array', maxItems: 25, items: DOC, description: 'Several documents given the same change, each by its title as the user said it. Instead of document.' },
    }, required: ['exclude'] }),
  },
  {
    name: 'propose_safety_document_archive', kind: 'safety.document.archive', family: 'safety', verb: 'archive', danger: true, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare ARCHIVING a Safety Center document (off the crew\'s list; it and its signatures are kept). The user must type the document\'s title to confirm. Safety supervisors only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { document: DOC }, required: ['document'] }),
  },
  {
    name: 'propose_safety_document_restore', kind: 'safety.document.restore', family: 'safety', verb: 'restore', danger: false, ledger: 'only:owner', home: DIVISION,
    description: 'Prepare bringing an archived Safety Center document back onto the crew\'s list, for the user to confirm. Safety supervisors only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { document: DOC }, required: ['document'] }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

function supervisorPolicy(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (division !== DIVISION) return { ok: false, tier: 'none', reason: 'Safety documents are the Safety Center\'s.' };
  const caps = require('../../safety').safetyCapabilities(authz);
  if (!caps.canView) return { ok: false, tier: 'none', reason: 'You do not have access to the Safety Center.' };
  if (!caps.canManage) return { ok: false, tier: caps.level || 'none', reason: 'Only a safety supervisor (Safety Center admin or level 3) can change a safety document.' };
  return { ok: true, tier: authz.isPlatformAdmin ? 'platform' : caps.level };
}

/** A card is read at the Safety Center's own level: a supervisor's, else nothing. */
function cardTier(authz) {
  const p = supervisorPolicy(authz, DIVISION);
  return p.ok ? p.tier : 'none';
}

// ── Reading ─────────────────────────────────────────────────────────────────

const pad2 = n => String(n).padStart(2, '0');
function isoDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : `${v.getFullYear()}-${pad2(v.getMonth() + 1)}-${pad2(v.getDate())}`;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v));
  return m ? m[1] : null;
}
const at = v => (v ? new Date(v).toISOString() : null);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function weekText(d) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(txt(d));
  return m ? `Week of ${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : '';
}

/** The company's safety documents, archived ones too (a supervisor's view of the record), with how many signed each. */
async function readDocs(sql, co) {
  const r = await sql`
    SELECT d.id, d.title, d.week_of, d.archived_at, d.archived_by, d.rate_excluded_at, d.rate_excluded_by, d.updated_at,
           (SELECT COUNT(*)::int FROM safety_signatures s WHERE s.company_code = d.company_code AND s.document_id = d.id) AS signatures
    FROM safety_documents d WHERE d.company_code = ${co} ORDER BY d.week_of DESC, d.uploaded_at DESC`;
  return rowsOf(r).map(d => ({
    id: String(d.id), title: txt(d.title).trim(), weekOf: isoDate(d.week_of), archivedAt: at(d.archived_at), archivedBy: txt(d.archived_by),
    excluded: Boolean(d.rate_excluded_at), updatedAt: at(d.updated_at), signatures: Number(d.signatures) || 0,
  }));
}
// Whether anyone has signed it is part of the record a card speaks for: an
// archived form no one signed drops out of the sign rate (safety.html rateModel).
const docPrint = d => C.printOf(d ? { id: d.id, at: d.updatedAt, excluded: d.excluded, archived: Boolean(d.archivedAt), signed: d.signatures > 0 } : null);
const docBase = d => [d.title, weekText(d.weekOf)].filter(Boolean).join(' \u00b7 ');

async function locate(b, input, kind, filter, where) {
  const P = C.preview();
  const all = (await readDocs(b.sql, b.co)).filter(filter);
  if (!all.length) return { out: { error: `There is no document ${where} in the Safety Center. Nothing was prepared.` } };
  const labels = C.uniqueLabels(all, docBase, d => d.id);
  const pick = C.pickNamed(b, all, input && input.document, { names: d => [d.title, docBase(d)], label: d => labels.get(d.id), what: 'document', where });
  if (!pick.hit) {
    return { out: Object.assign(P.needs('document', pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(d => ({ label: labels.get(d.id), value: labels.get(d.id) }))),
      { kind, division: DIVISION }) };
  }
  return { doc: pick.hit };
}

/**
 * What the Employee Sign Rate does with a form, as the Safety page works it
 * (rateModel): left out when excluded, and when it is archived with no
 * signature on it; else counted.
 */
function rateText(excluded, archived, signatures) {
  if (excluded) return 'Left out of the sign rate';
  if (archived && !signatures) return 'Left out (archived before anyone signed)';
  return 'Counted in the sign rate';
}
const signedText = n => (n ? `${C.plural(n, 'signature', 'signatures')}` : 'No one has signed it');
// The signatures a form has, as a line says they are kept: never "its
// signatures" on a form no one has signed.
const theSignatures = n => (n === 1 ? 'the signature on it' : `its ${n} signatures`);
const RATE_OFF = n => (n ? `The Employee Sign Rate stops counting it; the form and ${theSignatures(n)} stay as they are`
  : 'The Employee Sign Rate stops counting it; the form stays as it is');

function docRows(P, d, o) {
  const arch = x => (x ? 'Archived' : 'On the crew\'s list');
  const wasArchived = Boolean(d.archivedAt);
  const nowExcluded = o && o.excluded !== undefined ? o.excluded : d.excluded;
  const nowArchived = o && o.archived !== undefined ? o.archived : wasArchived;
  const before = rateText(d.excluded, wasArchived, d.signatures);
  const after = rateText(nowExcluded, nowArchived, d.signatures);
  return [
    P.row('title', 'Document', d.title),
    d.weekOf ? P.row('week', 'Week', weekText(d.weekOf)) : null,
    P.row('signed', 'Signed', signedText(d.signatures)),
    P.row('rate', 'Employee Sign Rate', after, after !== before ? { before } : {}),
    P.row('archived', 'List', arch(nowArchived), o && o.archived !== undefined ? { before: arch(wasArchived) } : {}),
  ].filter(Boolean);
}

// ── Building cards ──────────────────────────────────────────────────────────

async function buildRate(b, input, preset) {
  const kind = 'safety.document.exclude-rate';
  const P = C.preview();
  const pol = supervisorPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let d, exclude;
  if (preset) ({ doc: d, exclude } = preset);
  else {
    const loc = await locate(b, input, kind, () => true, 'in the Safety Center');
    if (!loc.doc) return loc.out;
    d = loc.doc;
    if (typeof input.exclude !== 'boolean') return { error: 'Say whether to leave it out of the sign rate or count it again.' };
    exclude = input.exclude;
  }
  if (d.excluded === exclude) return { error: `"${d.title}" is already ${exclude ? 'left out of' : 'counted in'} the Employee Sign Rate. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: DIVISION, title: exclude ? 'Leave a document out of the sign rate' : 'Count a document in the sign rate again',
    record: d.title, summary: docBase(d) });
  card.blocks.push({ heading: 'Safety document', rows: docRows(P, d, { excluded: exclude }) });
  const counts = !exclude && !(d.archivedAt && !d.signatures);
  P.section(card, 'afterwards', 'Afterwards', [
    exclude ? RATE_OFF(d.signatures)
      : counts ? 'The Employee Sign Rate counts it again' : 'It is no longer marked to be left out; archived before anyone signed, the sign rate still leaves it out',
    'Undo (safety supervisors, for 24 hours while no one changes it) switches it back',
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: d.title, card,
    items: [{ kind, division: DIVISION, recordId: d.id, basePrint: docPrint(d), before: { title: d.title, excluded: d.excluded }, after: { excluded: exclude },
      request: { call: { handler: 'safety-documents', method: 'PUT', query: { id: d.id }, body: { excludeFromRate: exclude } } } }],
  };
}

/**
 * documents (G6): the same change to several documents, one card
 * (./multi.js), all or nothing at the confirm (execute.js).
 */
async function buildRateMany(b, input) {
  const list = Array.isArray(input && input.documents) ? input.documents : null;
  if (!list || !list.length) {
    if (!txt(input && input.document).trim()) return { error: 'Name the document, or the documents.' };
    return buildRate(b, input);
  }
  if (txt(input.document).trim()) return { error: 'Name the documents in documents only, not document as well.' };
  return require('./multi').buildMany(b, list, ref => buildRate(b, { document: ref, exclude: input.exclude }), {
    noun: 'documents', one: 'document', which: ref => txt(ref).slice(0, 80),
    title: n => (input.exclude ? `Leave ${n} documents out of the sign rate` : `Count ${n} documents in the sign rate again`),
  });
}

async function buildArchive(b, input, preset) {
  const kind = 'safety.document.archive';
  const P = C.preview();
  const pol = supervisorPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let d;
  if (preset) d = preset.doc;
  else {
    const loc = await locate(b, input, kind, x => !x.archivedAt, 'on the crew\'s list');
    if (!loc.doc) return loc.out;
    d = loc.doc;
  }
  if (d.archivedAt) return { error: `"${d.title}" is already archived. Nothing was prepared.` };
  const typed = C.typeable(d.title);
  const card = P.baseCard(b, { kind, division: DIVISION, title: 'Archive a safety document', record: d.title, summary: docBase(d) });
  card.blocks.push({ heading: 'Safety document', rows: docRows(P, d, { archived: true }) });
  P.section(card, 'afterwards', 'Afterwards', [
    // The signatures it has, never "every signature" on a form no one has signed.
    `It comes off the crew's list in the Safety Center; the form${d.signatures ? ` and ${d.signatures === 1 ? 'the signature' : `the ${d.signatures} signatures`} on it are` : ' is'} kept`,
    'No one can sign it while it is archived',
    !d.excluded && !d.signatures ? 'The Employee Sign Rate stops counting it: no one has signed it' : null,
    'Undo (safety supervisors, for 24 hours while it stays archived) brings it back',
  ]);
  card.confirm = { label: 'Archive', typed, prompt: `Type ${typed} to archive` };
  return {
    kind, verb: 'archive', division: DIVISION, record: d.title, card,
    items: [{ kind, division: DIVISION, recordId: d.id, basePrint: docPrint(d), before: { title: d.title, archived: false, signatures: d.signatures }, after: { archived: true },
      request: { call: { handler: 'safety-documents', method: 'DELETE', query: { id: d.id }, body: {} }, confirmText: typed } }],
  };
}

async function buildRestore(b, input, preset) {
  const kind = 'safety.document.restore';
  const P = C.preview();
  const pol = supervisorPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let d;
  if (preset) d = preset.doc;
  else {
    const loc = await locate(b, input, kind, x => Boolean(x.archivedAt), 'archived');
    if (!loc.doc) return loc.out;
    d = loc.doc;
  }
  if (!d.archivedAt) return { error: `"${d.title}" is not archived. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: DIVISION, title: 'Bring back a safety document', record: d.title, summary: docBase(d) });
  card.blocks.push({ heading: 'Safety document', rows: docRows(P, d, { archived: false }) });
  P.section(card, 'afterwards', 'Afterwards', [
    `It is on the crew's list in the Safety Center again${d.signatures ? `, with ${theSignatures(d.signatures)}` : ''}`,
    'Crews can sign it again',
    !d.excluded && !d.signatures ? 'The Employee Sign Rate counts it again' : null,
    'Undo (safety supervisors, for 24 hours while no one changes it) archives it again',
  ]);
  return {
    kind, verb: 'restore', division: DIVISION, record: d.title, card,
    items: [{ kind, division: DIVISION, recordId: d.id, basePrint: docPrint(d), before: { title: d.title, archived: true }, after: { archived: false },
      request: { call: { handler: 'safety-documents', method: 'DELETE', query: { id: d.id, restore: '1' }, body: {} } } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const DONE = {
  'safety.document.exclude-rate': item => (item.after.excluded ? `Left "${item.before.title}" out of the Employee Sign Rate.` : `"${item.before.title}" counts in the Employee Sign Rate again.`),
  // The signatures on the form as read after the archive (else as the card
  // counted them); a card prepared before the count was carried says "any".
  'safety.document.archive': (item, d) => {
    const n = d ? d.signatures : item.before.signatures;
    const kept = typeof n !== 'number' ? 'It and any signatures on it are kept.' : n ? `It and ${theSignatures(n)} are kept.` : 'The form is kept.';
    return `Archived "${item.before.title}". ${kept}`;
  },
  'safety.document.restore': item => `"${item.before.title}" is back on the crew's list.`,
};
const holds = (key, d, item) => (key === 'safety.document.exclude-rate' ? d.excluded === Boolean(item.after.excluded) : Boolean(d.archivedAt) === Boolean(item.after.archived));

function runFor(key) {
  return {
    async preflight(ctx, row, item) {
      const d = (await readDocs(ctx.sql, ctx.authz.companyCode)).find(x => x.id === String(item.record_id));
      if (!d) return { stale: true, why: `"${item.before.title}" is no longer in the Safety Center. Nothing was changed.` };
      if (docPrint(d) !== item.base_print) return { stale: true };
      return { ok: true, current: d };
    },
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok) {
        const d = (await readDocs(ctx.sql, ctx.authz.companyCode)).find(x => x.id === String(item.record_id));
        return { outcome: 'landed', answer: a, after: Object.assign({}, item.after), afterPrint: d ? docPrint(d) : null, message: DONE[key](item, d) };
      }
      if (a.status === 404) return { outcome: 'refused', answer: a, message: `"${item.before.title}" is no longer in the Safety Center. Nothing was changed.` };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const d = (await readDocs(sql, row.company_code)).find(x => x.id === String(item.record_id));
      if (!d || !holds(key, d, item) || docPrint(d) === item.base_print) return { landed: false };
      return { landed: true, after: Object.assign({}, item.after), afterPrint: docPrint(d), message: DONE[key](item, d) };
    },
  };
}

function inverse(key) {
  if (key === 'safety.document.exclude-rate') return 'safety.document.exclude-rate';
  if (key === 'safety.document.archive') return 'safety.document.restore';
  if (key === 'safety.document.restore') return 'safety.document.archive';
  return null;
}

async function undoCheck(ctx, row, item) {
  const d = (await readDocs(ctx.sql, ctx.authz.companyCode)).find(x => x.id === String(item.record_id));
  if (!d || docPrint(d) !== item.after_print) return { reason: `"${(item.before && item.before.title) || 'The document'}" changed since, so Undo is no longer offered.` };
  return { ok: true, current: d };
}

function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind);
  if (inv === 'safety.document.exclude-rate') return buildRate(b, null, { doc: check.current, exclude: !check.current.excluded });
  if (inv === 'safety.document.restore') return buildRestore(b, null, { doc: check.current });
  if (inv === 'safety.document.archive') return buildArchive(b, null, { doc: check.current });
  return { error: 'An undo card could not be made.' };
}

// ── The registry entries ────────────────────────────────────────────────────

const SEES = { rows: ['title', 'week', 'signed', 'rate', 'archived'], sections: ['afterwards'] };
const FIELDS = C.cardFields({ level3: SEES, admin: SEES, platform: SEES });

function spec(key, o) {
  return Object.assign({
    key, family: 'safety', records: 'safety-doc', verb: o.verb, danger: Boolean(o.danger), tool: o.tool,
    policy: supervisorPolicy, cardTier, cardFields: FIELDS,
    inverse: () => inverse(key),
    noUndoAtLevel: () => 'Undo is not available at your level. A safety supervisor can change it in the Safety Center.',
    confirmText: o.danger ? (rec => txt(rec && (rec.title || rec))) : null,
    touched: (row, item) => ({ kind: 'safety-doc', divisions: [DIVISION], ids: [String(item.record_id)] }),
    undoCheck, buildUndo,
  }, runFor(key));
}

const KINDS = {
  'safety.document.exclude-rate': spec('safety.document.exclude-rate', { verb: 'edit', tool: 'propose_safety_document_rate' }),
  'safety.document.archive': spec('safety.document.archive', { verb: 'archive', danger: true, tool: 'propose_safety_document_archive' }),
  'safety.document.restore': spec('safety.document.restore', { verb: 'restore', tool: 'propose_safety_document_restore' }),
};

// G6: leaving documents out of the sign rate (or counting them) may be several on one card.
// Each document named by its title and week, with what changes; the lines
// every document's card carries said once, of them all.
const RATE_PLURAL = [
  [RATE_OFF(0), 'The Employee Sign Rate stops counting them; the forms stay as they are'],
  ['The Employee Sign Rate counts it again', 'The Employee Sign Rate counts them again'],
  ['It is no longer marked to be left out; archived before anyone signed, the sign rate still leaves it out',
    'They are no longer marked to be left out; archived before anyone signed, the sign rate still leaves them out'],
  ['Undo (safety supervisors, for 24 hours while no one changes it) switches it back', 'Undo (safety supervisors, for 24 hours while no one changes them) switches them back'],
];
// Said once of several forms only when every one carries the line, so a
// count of signatures is each form's: "the 2 signatures on each".
function ratePlural(t) {
  const hit = RATE_PLURAL.find(([one]) => one === t);
  if (hit) return hit[1];
  const m = /^The Employee Sign Rate stops counting it; the form and (?:the signature on it|its (\d+) signatures) stay as they are$/.exec(t);
  if (m) return `The Employee Sign Rate stops counting them; the forms and ${m[1] ? `the ${m[1]} signatures` : 'the signature'} on each stay as they are`;
  return t;
}
Object.assign(KINDS['safety.document.exclude-rate'], { multi: { max: 25, noun: 'documents', one: 'document', list: 'documents', single: 'document',
  identity: ['title', 'week'], plural: ratePlural },
  label: item => `"${txt(item && item.before && item.before.title) || 'the document'}"` });

const BUILDERS = {
  propose_safety_document_rate: buildRateMany,
  propose_safety_document_archive: buildArchive,
  propose_safety_document_restore: buildRestore,
};

module.exports = { DIVISION, TOOLS, KINDS, BUILDERS, supervisorPolicy, cardTier, _test: { docPrint, weekText, isoDate },
  // docs8 B: a document posted from chat is undone through this archive card.
  readDocs, buildArchive, docPrint, weekText };
