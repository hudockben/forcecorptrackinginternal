'use strict';
/**
 * Reports (PR 3, G3): a job division's Custom Reporting (its saved reports,
 * their schedules and the customer contacts they go to), the company's Auto
 * Reports and its report branding. Each written by the page's own handler,
 * in-process as the confirming login:
 *
 *   custom-report.create     POST   /api/custom-reports?division=  (a copy of a report the
 *                                   user can open: Save As, never a definition of chat's own)
 *   custom-report.edit       PUT    ?division=&id=  { name?, description?, visibility?, version }
 *                                   (never the definition: the builder's)
 *   custom-report.delete     DELETE ?division=&id=  (Recently Deleted, 30 days; red, the name typed)
 *   custom-report.restore    POST   ?division=&action=restore&id=
 *   custom-schedule.delete   DELETE /api/custom-report-schedules?division=&id=  (red)
 *   autoreport.schedule.toggle  PUT /api/email/report-schedules?id=  { enabled: false }
 *                                   (off only: turning one on is Manage System's)
 *   autoreport.schedule.delete  DELETE ?id=  (red)
 *   report-contact.create / .edit / .delete   /api/report-contacts?division=
 *   report-contact.restore   POST   the deleted contact again (the delete's Undo; a new id)
 *   branding.edit            PUT    /api/company/branding  (the text fields, never the logo)
 *
 * Who, as each page offers it: Custom Reporting is part of Analytics, which a
 * sales login cannot open, nor Turf level 1 and level 2; a report shared with
 * the division, its schedules and sharing are an admin's or level 3's
 * (canShare, canSchedule). Saved contacts are kept by admin, level 3 and
 * level 2 (Turf: admin and level 3, whose Analytics is open). Auto Reports
 * and the branding are Manage System's: a company admin's (stricter than the
 * handlers, which let any division admin in), and an Auto Report only of a
 * division the login may schedule (mayUseDivision).
 *
 * A card names reports, schedules and people: no cost, no budget, and never
 * a recipient's address beyond the contact the card is about.
 */

const policy = require('../policy');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');

const { txt } = C;
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);
const CR_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];
const COMPANY = 'company';
const RESTORE_DAYS = 30;
const MAX_NAME = 120;
const ELSEWHERE = 'Custom Reporting is on the Turf Management, Paving, Kiewit Pinetree and Kiewit Mansio job pages only.';
const ROLES = ['owner', 'gc', 'engineer', 'inspector', 'internal', 'other'];
const ROLE_LABEL = { owner: 'Owner', gc: 'General contractor', engineer: 'Engineer', inspector: 'Inspector', internal: 'Internal', other: 'Other' };
const BRAND_KEYS = ['display_name', 'phone', 'email', 'website', 'address', 'report_footer'];
const BRAND_LABEL = { display_name: 'Display name', phone: 'Phone', email: 'Email', website: 'Website', address: 'Address', report_footer: 'Report footer' };

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const DIVISION_PROP = S(40, 'Only when the user named a division: turf, paving, kiewit (Pinetree) or mansio.');
const REPORT_PROP = S(200, 'The saved report, by its name as the user said it, or a choice\'s text from an earlier question.');
const CONTACT_FIELDS = {
  name: S(120, 'The contact\'s name, as typed.'),
  title: S(120, 'Their title, as typed.'),
  organization: S(120, 'Their company or organization, as typed.'),
  email: S(254, 'Their email address, as typed.'),
  phone: S(40, 'Their phone, as typed.'),
  role: { type: 'string', enum: ROLES, description: 'What they are to the job: owner, gc, engineer, inspector, internal or other.' },
  auto_add: { type: 'boolean', description: 'Whether the Email Report dialog fills them in on its own.' },
};
const SCOPE = {
  job: S(200, 'The job the contact is saved against, as the user named it.'),
  client: S(200, 'Or the client (every job of that client), as the user named it.'),
};

const TOOLS = [
  {
    name: 'propose_custom_report_copy', kind: 'custom-report.create', family: 'report', verb: 'create', danger: false, ledger: 'only:owner', homes: CR_DIVISIONS,
    description: 'Prepare a COPY of a saved custom report the user can open (Save As), under a new name, kept private or shared with the division, for the user to confirm. Never a report of your own design.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_PROP, source: REPORT_PROP,
      name: S(MAX_NAME, 'The copy\'s name, exactly as typed. Leave out for "<name> (copy)".'),
      visibility: { type: 'string', enum: ['private', 'shared'], description: 'private (only the user) or shared (the division). Leave out for private.' },
    }, required: ['source'] }),
  },
  {
    name: 'propose_custom_report_change', kind: 'custom-report.edit', family: 'report', verb: 'edit', danger: false, ledger: 'only:owner', homes: CR_DIVISIONS,
    description: 'Prepare a change to a saved custom report\'s name, description, or who sees it (private or shared with the division), for the user to confirm. Never its sections or contents: those are the builder\'s.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_PROP, report: REPORT_PROP,
      name: S(MAX_NAME, 'The new name, exactly as typed.'),
      description: S(500, 'The new description, exactly as typed.'),
      visibility: { type: 'string', enum: ['private', 'shared'], description: 'private or shared, when the user asked to change who sees it.' },
    }, required: ['report'] }),
  },
  {
    name: 'propose_custom_report_delete', kind: 'custom-report.delete', family: 'report', verb: 'delete', danger: true, ledger: 'only:owner', homes: CR_DIVISIONS,
    description: 'Prepare a DELETE of a saved custom report (to Recently Deleted for 30 days). The user must type the report\'s name to confirm.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_PROP, report: REPORT_PROP }, required: ['report'] }),
  },
  {
    name: 'propose_custom_report_restore', kind: 'custom-report.restore', family: 'report', verb: 'restore', danger: false, ledger: 'only:owner', homes: CR_DIVISIONS,
    description: 'Prepare bringing back a custom report deleted in the last 30 days, for the user to confirm.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: { division: DIVISION_PROP, report: REPORT_PROP }, required: ['report'] }),
  },
  {
    name: 'propose_custom_schedule_delete', kind: 'custom-schedule.delete', family: 'report', verb: 'delete', danger: true, ledger: 'only:owner', homes: CR_DIVISIONS,
    description: 'Prepare a DELETE of a custom report\'s email schedule (its emails stop). The user must type the report\'s name to confirm. Admins and level 3.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      division: DIVISION_PROP, report: S(200, 'The report the schedule sends, by name as the user said it, or a choice\'s text from an earlier question.'),
    }, required: ['report'] }),
  },
  {
    name: 'propose_auto_report_off', kind: 'autoreport.schedule.toggle', family: 'report', verb: 'edit', danger: false, ledger: 'only:owner', home: COMPANY,
    description: 'Prepare turning OFF one of the company\'s Auto Reports (Manage System, Reports) so it stops sending, for the user to confirm. Turning one on is done in Manage System. Company admins only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      report: S(200, 'The scheduled report, by its report name, division or job as the user said it, or a choice\'s text from an earlier question.'),
    }, required: ['report'] }),
  },
  {
    name: 'propose_auto_report_delete', kind: 'autoreport.schedule.delete', family: 'report', verb: 'delete', danger: true, ledger: 'only:owner', home: COMPANY,
    description: 'Prepare a DELETE of one of the company\'s Auto Reports (Manage System, Reports). The user must type the report\'s name to confirm. Company admins only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      report: S(200, 'The scheduled report, by its report name, division or job as the user said it, or a choice\'s text from an earlier question.'),
    }, required: ['report'] }),
  },
  // A new report contact, or a change to one, is not offered from chat
  // until the owner decides on email: a saved contact is someone the
  // reports are emailed to. A contact deleted from chat is saved again in
  // Custom Reporting (no Undo here: its Undo would save one).
  {
    name: 'propose_report_contact_delete', kind: 'report-contact.delete', family: 'report-contact', verb: 'delete', danger: true, ledger: 'only:owner', homes: CR_DIVISIONS,
    description: 'Prepare a DELETE of a saved report contact. The user must type the contact\'s name (or email, when it has no name) to confirm.',
    schema: () => ({ type: 'object', additionalProperties: false,
      properties: Object.assign({ division: DIVISION_PROP, contact: S(200, 'The contact, by name or email as the user said it, or a choice\'s text from an earlier question.') }, SCOPE),
      required: ['contact'] }),
  },
  {
    name: 'propose_branding_change', kind: 'branding.edit', family: 'report', verb: 'edit', danger: false, ledger: 'only:owner', home: COMPANY,
    description: 'Prepare a change to the company\'s report branding text (display name, phone, email, website, address, report footer) for the user to confirm. Never the logo. Company admins only.',
    schema: () => ({ type: 'object', additionalProperties: false, properties: {
      display_name: S(120, 'The new display name, exactly as typed.'), phone: S(40, 'The new phone, as typed.'), email: S(254, 'The new email, as typed.'),
      website: S(200, 'The new website, as typed.'), address: S(300, 'The new address, as typed.'), report_footer: S(300, 'The new report footer, as typed.'),
      clear: { type: 'array', maxItems: 6, items: { type: 'string', enum: BRAND_KEYS }, description: 'Fields the user asked to blank out.' },
    } }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

/** Custom Reporting open to this login in `division` (the handler's and the page's): { ok, tier, reason }. */
function analyticsPolicy(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (!CR_DIVISIONS.includes(division)) return { ok: false, tier: 'none', reason: ELSEWHERE };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  const l = policy.levelIn(authz, division);
  if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: `You do not have access to ${policy.divisionLabel(division)}.` };
  if (l === 'sales') return { ok: false, tier: 'sales', reason: 'Custom Reporting is part of Analytics, which a sales login cannot open.' };
  if (division === 'turf' && (l === 'level1' || l === 'level2')) {
    return { ok: false, tier: l, reason: 'Custom Reporting is part of Analytics, which your Turf level cannot open.' };
  }
  return { ok: true, tier: l };
}
const canShare = (authz, division) => { const t = analyticsPolicy(authz, division); return t.ok && ['admin', 'level3', 'platform'].includes(t.tier); };

/** A schedule's delete: admin and level 3 (canSchedule). */
function schedulePolicy(authz, division) {
  const t = analyticsPolicy(authz, division);
  if (!t.ok || canShare(authz, division)) return t;
  return { ok: false, tier: t.tier, reason: 'Only an admin or level 3 user can schedule reports.' };
}

/** Saved contacts: admin, level 3 and level 2 (Turf admin and level 3). */
function contactPolicy(authz, division) {
  const t = analyticsPolicy(authz, division);
  if (!t.ok || t.tier === 'platform') return t;
  if (!['admin', 'level3', 'level2'].includes(t.tier)) return { ok: false, tier: t.tier, reason: 'Only admin, level 3 and level 2 users can change saved contacts.' };
  return t;
}

function companyPolicy(what) {
  return (authz, division) => {
    if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
    if (division !== COMPANY) return { ok: false, tier: 'none', reason: `${what} is a company record.` };
    if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
    if (!policy.companyAdmin(authz)) return { ok: false, tier: 'none', reason: `Only a company admin can change ${what}.` };
    return { ok: true, tier: 'admin' };
  };
}
const autoPolicy = companyPolicy('the Auto Reports');
const brandingPolicy = companyPolicy('the report branding');

/** A job division card's reader tier: their level where Custom Reporting is open to them, else none. */
function analyticsTier(authz, division) {
  if (!authz) return 'none';
  if (!division) {
    const d = CR_DIVISIONS.find(x => analyticsPolicy(authz, x).ok);
    return d ? analyticsTier(authz, d) : 'none';
  }
  return analyticsPolicy(authz, division).ok ? policy.rowTier(authz, division) : 'none';
}

/** An Auto Report this login may see and change (the handler's mayUseDivision and hiddenFromSales). */
function scheduleOpen(authz, s) {
  const cat = require('../../report-catalog');
  if (!cat.mayUseDivision(authz, s.division)) return false;
  return !(cat.isCustomType(s.report_type) && require('../../auth').isSalesIn(authz, s.division));
}

/**
 * Who else may read a card in the change log (execute.js divisionLog). A
 * private report is its owner's working copy, invisible on Custom Reporting
 * to everyone else, admins included: a card that names one (private before
 * or after, or copied from one) is its asker's and that report's owner's
 * alone. An Auto Report's card is read only by an admin who may use its
 * division on Manage System's list (scheduleOpen).
 */
function markPrivate(card, ownerId, visibilities) {
  if (visibilities.includes('private')) card._private = { owner: Number(ownerId) || null };
  return card;
}
const askedBy = (row, authz) => Boolean(authz) && Number.isSafeInteger(Number(authz.userId)) && Number(authz.userId) === Number(row && row.user_id);
function reportReaderSees(row, authz) {
  const card = (row && row.card) || {};
  // A question which report: its choices are the asker's own list, private
  // reports included, so it is the asker's alone.
  if (card.needs) return askedBy(row, authz);
  const p = card._private;
  if (!p) return true;
  return askedBy(row, authz) || (p.owner != null && Number(authz && authz.userId) === Number(p.owner));
}
function autoReaderSees(row, authz) {
  const a = row && row.card && row.card._auto;
  // A card that names no one Auto Report (a question which one): its asker's.
  if (!a) return askedBy(row, authz);
  return Boolean(authz) && scheduleOpen(authz, a);
}

// ── Shared reading and choosing ─────────────────────────────────────────────

const clean = v => txt(v).replace(/\s+/g, ' ').trim();
const lower = v => clean(v).toLowerCase();
const iso = v => (v ? new Date(v).toISOString() : null);
const WHEN = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const whenText = v => { const t = Date.parse(v); return Number.isFinite(t) ? WHEN.format(new Date(t)) : ''; };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function freqText(s) {
  const f = txt(s.frequency);
  const days = Array.isArray(s.days_of_week) && s.days_of_week.length ? s.days_of_week.map(d => DAYS[Number(d)] || '').filter(Boolean).join(', ') : '';
  const bits = [f ? f[0].toUpperCase() + f.slice(1) : 'Scheduled'];
  if (f === 'weekly' && days) bits.push(`on ${days}`);
  if (f === 'monthly' && s.day_of_month) bits.push(`on day ${s.day_of_month}`);
  if (s.send_time) bits.push(`at ${txt(s.send_time).slice(0, 5)}`);
  return bits.join(' ');
}

function needsOut(field, pick, label, kind, division) {
  const P = C.preview();
  return Object.assign(P.needs(field, pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(x => ({ label: label(x), value: label(x) }))),
    { kind, division: division || '' });
}

/**
 * The division the user meant, among those `pol` allows: { division } | { out }.
 * Named and typed; the only one allowed; else the one division where `finds`
 * (a lookup of the record named) has it; else a question.
 */
async function pickDivision(b, input, kind, pol, finds) {
  const P = C.preview();
  const named = lower(input.division);
  if (named && !CR_DIVISIONS.includes(named)) return { out: { refused: ELSEWHERE, kind, division: null } };
  if (named && P.divisionTyped(b, named)) {
    const p = pol(b.authz, named);
    return p.ok ? { division: named } : { out: { refused: p.reason, kind, division: named } };
  }
  const allowed = CR_DIVISIONS.filter(d => pol(b.authz, d).ok);
  if (!allowed.length) {
    const held = CR_DIVISIONS.find(d => policy.levelIn(b.authz, d) && policy.levelIn(b.authz, d) !== 'no_access');
    return { out: { refused: held ? pol(b.authz, held).reason : ELSEWHERE, kind, division: held || null } };
  }
  if (allowed.length === 1) return { division: allowed[0] };
  if (finds) {
    const found = [];
    for (const d of allowed) if (await finds(d)) found.push(d);
    if (found.length === 1) return { division: found[0] };
  }
  return { out: Object.assign(P.needs('division', 'Which division\'s Custom Reporting?', P.divisionChoices(allowed)), { kind, division: '' }) };
}

/** Does `text` name one of `names` (whole, or every typed word)? */
function names(text, list) {
  const t = R.norm(text);
  if (!t) return false;
  const words = R.tokens(text);
  return list.some(n => R.norm(n) === t || (words.length && words.every(w => R.tokens(n).includes(w))));
}

/**
 * What the chat's intent gate may know of the reader's saved reports (G3):
 * the names of the ones they can open (their own, and the shared ones in the
 * divisions whose Custom Reporting they may open, restorable deleted ones
 * included) and whether one is their own. A name only ever takes a change
 * word away from the typed text ("Send the Weekly Owner Update report to
 * Pat"), and "my report" names one only when they have one.
 */
async function gateRecords(sql, authz) {
  const none = { names: [], ownsReport: false };
  if (!authz || !authz.companyCode) return none;
  const divs = CR_DIVISIONS.filter(d => analyticsPolicy(authz, d).ok);
  if (!divs.length) return none;
  const rows = await sql`
    SELECT name, owner_user_id FROM custom_reports
     WHERE company_code = ${authz.companyCode} AND division = ANY(${divs}::text[])
       AND (deleted_at IS NULL OR deleted_at > NOW() - make_interval(days => ${RESTORE_DAYS}))
       AND (visibility = 'shared' OR owner_user_id = ${Number(authz.userId)})
     ORDER BY updated_at DESC LIMIT 500`;
  return {
    names: [...new Set(rows.map(r => clean(r.name)).filter(Boolean))],
    ownsReport: rows.some(r => Number(r.owner_user_id) === Number(authz.userId)),
  };
}

// ── Custom reports ──────────────────────────────────────────────────────────

async function readReports(ctx, division, deleted) {
  const r = await invoke('custom-reports', { method: 'GET', query: Object.assign({ division }, deleted ? { deleted: '1' } : {}), authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.reports)) {
    return { error: C.answerWords(r.body, 'The saved reports could not be read.'), status: r.status };
  }
  return { list: r.body.reports.map(x => Object.assign({}, x, { id: Number(x.id), version: Number(x.version), name: clean(x.name) })) };
}

function reportPrint(r) {
  return C.printOf(r ? { id: Number(r.id), version: Number(r.version), name: r.name, description: txt(r.description), visibility: r.visibility,
    deleted: Boolean(r.deleted_at) } : null);
}
const internal = r => Boolean(r && r.definition && r.definition.includeInternal === true);
const kindText = r => (r.kind === 'report' ? 'Report (saves its jobs)' : 'Template (jobs picked when run)');
const visText = v => (v === 'shared' ? 'Shared with the division' : 'Private (only the owner)');
const sectionsOf = r => (r.definition && Array.isArray(r.definition.sections) ? r.definition.sections.length : 0);

function reportLabels(list) { return C.uniqueLabels(list, r => r.name, r => r.id); }
function pickReport(b, list, ref, what, where) {
  const labels = reportLabels(list);
  return C.pickNamed(b, list, ref, { names: r => [r.name], label: r => labels.get(r.id), what, where });
}

async function locateReport(b, input, kind, pol, opts) {
  const ref = clean(input[opts.field]);
  const pick = await pickDivision(b, input, kind, pol, async d => {
    const l = await readReports(b.ctx, d, opts.deleted);
    return !l.error && l.list.some(r => names(ref, [r.name]));
  });
  if (!pick.division) return { out: pick.out };
  const division = pick.division;
  const all = await readReports(b.ctx, division, opts.deleted);
  if (all.error) return { out: { error: all.error } };
  const where = `${opts.deleted ? 'in Recently Deleted' : 'among the saved reports'} in ${policy.divisionLabel(division)}`;
  if (!all.list.length) return { out: { error: `There is no report ${where} that you can open. Nothing was prepared.` } };
  const p = pickReport(b, all.list, ref, 'report', where);
  if (!p.hit) {
    const labels = reportLabels(all.list);
    return { out: needsOut(opts.field, p, r => labels.get(r.id), kind, division) };
  }
  return { division, report: p.hit, list: all.list };
}

/** A name already taken where the copy or rename would put it (the handler's unique indexes). */
function nameTaken(list, b, name, visibility, exceptId) {
  return list.some(r => r.id !== exceptId && lower(r.name) === lower(name)
    && (visibility === 'shared' ? r.visibility === 'shared' : r.visibility === 'private' && Number(r.owner_user_id) === Number(b.authz.userId)));
}

function reportRows(P, r, o) {
  return [
    P.row('name', 'Report', o && o.name !== undefined ? o.name : r.name, o && o.name !== undefined && o.name !== r.name ? { before: r.name } : {}),
    o && o.source ? P.row('source', 'Copied from', o.source) : null,
    P.row('visibility', 'Who sees it', visText(o && o.visibility ? o.visibility : r.visibility),
      o && o.visibility && o.visibility !== r.visibility ? { before: visText(r.visibility) } : {}),
    (o && o.description !== undefined ? o.description : r.description)
      ? P.row('description', 'Description', o && o.description !== undefined ? o.description : r.description,
        o && o.description !== undefined && o.description !== txt(r.description) ? { before: txt(r.description) || 'None' } : {}) : null,
    P.row('owner', 'Owner', o && o.owner ? o.owner : (r.owner_username || ''),
      o && o.ownerBefore !== undefined && o.owner && o.ownerBefore !== o.owner ? { before: o.ownerBefore || 'None' } : {}),
    P.row('sections', 'Sections', `${C.plural(sectionsOf(r), 'section', 'sections')} · ${kindText(r)}`),
    P.row('safe', 'Customer-safe', internal(r) ? 'No: it includes internal data' : 'Yes'),
  ].filter(x => x && x.after);
}

function copyName(name) {
  const suffix = ' (copy)';
  return name.slice(0, MAX_NAME - suffix.length) + suffix;
}

async function buildReportCopy(b, input) {
  const kind = 'custom-report.create';
  const P = C.preview();
  const loc = await locateReport(b, input || {}, kind, analyticsPolicy, { field: 'source' });
  if (!loc.report) return loc.out;
  const { division, report: src, list } = loc;
  const label = policy.divisionLabel(division);
  if (internal(src)) {
    return { refused: `"${src.name}" includes internal data, so a copy of it is not made from chat. Use Save As in Custom Reporting.`, kind, division };
  }
  const visibility = input.visibility === 'shared' ? 'shared' : 'private';
  if (visibility === 'shared' && !canShare(b.authz, division)) {
    return { refused: 'Only an admin or level 3 user can share a report with the division.', kind, division };
  }
  let name = clean(input.name);
  if (name) {
    if (!b.inTyped(name)) return { error: `Use the user's own name for the copy: "${name.slice(0, 60)}" is not in what they typed.` };
    if (name.length > MAX_NAME) return { error: `Report names are limited to ${MAX_NAME} characters.` };
  } else name = copyName(src.name);
  if (nameTaken(list, b, name, visibility)) {
    return { error: visibility === 'shared' ? `There is already a shared template called "${name}". Ask the user for a different name.`
      : `The user already has a report called "${name}". Ask for a different name.` };
  }
  const card = P.baseCard(b, { kind, division, title: `Copy a report · ${label}`, record: name, summary: `A copy of ${src.name}` });
  markPrivate(card, b.authz.userId, [src.visibility, visibility]);
  card.blocks.push({ heading: 'New report', rows: reportRows(P, src, { name, source: src.name, visibility, owner: b.username }) });
  P.section(card, 'afterwards', 'Afterwards', [
    visibility === 'shared' ? `It is listed in ${label}'s Custom Reporting for the division` : `It is listed in your Custom Reporting in ${label}, for you alone`,
    'The copy has the same sections and settings; the original stays as it is',
    `Undo (for 24 hours while no one changes the copy) deletes the copy`,
  ]);
  return {
    kind, verb: 'create', division, record: name, card,
    items: [{ kind, division, recordId: 'new', basePrint: C.printOf({ source: src.id, version: src.version }),
      before: { source: { id: src.id, name: src.name, version: src.version } }, after: { name, visibility, description: src.description || null },
      request: { call: { handler: 'custom-reports', method: 'POST', query: { division }, body: { name, description: src.description || null, visibility } },
        sourceId: src.id } }],
  };
}

async function buildReportEdit(b, input, preset) {
  const kind = 'custom-report.edit';
  const P = C.preview();
  let division, r, list, want;
  if (preset) {
    ({ division, report: r, want } = preset);
    const all = await readReports(b.ctx, division);
    if (all.error) return { error: all.error };
    list = all.list;
  } else {
    const loc = await locateReport(b, input || {}, kind, analyticsPolicy, { field: 'report' });
    if (!loc.report) return loc.out;
    ({ division, report: r, list } = loc);
    want = {};
    const name = clean(input.name);
    if (name) {
      if (!b.inTyped(name)) return { error: `Use the user's own name: "${name.slice(0, 60)}" is not in what they typed.` };
      want.name = name;
    }
    const desc = txt(input.description).trim();
    if (desc) {
      if (!b.inTyped(desc)) return { error: 'Use the user\'s own words for the description.' };
      want.description = desc;
    }
    if (input.visibility === 'private' || input.visibility === 'shared') want.visibility = input.visibility;
  }
  const pol = analyticsPolicy(b.authz, division);
  if (!pol.ok) return { refused: pol.reason, kind, division };
  if (!r.can_edit) {
    return { refused: 'Only an admin or level 3 user can change a shared template. Use Save As to make your own copy.', kind, division };
  }
  const body = {};
  if (want.name !== undefined && want.name !== r.name) {
    if (want.name.length > MAX_NAME) return { error: `Report names are limited to ${MAX_NAME} characters.` };
    body.name = want.name;
  }
  if (want.description !== undefined && txt(want.description) !== txt(r.description)) body.description = want.description || null;
  if (want.visibility && want.visibility !== r.visibility) {
    if (!canShare(b.authz, division)) return { refused: 'Only an admin or level 3 user can share a report with the division, or make a shared one private.', kind, division };
    body.visibility = want.visibility;
  }
  if (!Object.keys(body).length) return { error: `"${r.name}" already reads that way. Nothing was prepared.` };
  const vis = body.visibility || r.visibility;
  if (nameTaken(list, b, body.name || r.name, vis, r.id)) return { error: `There is already a ${vis === 'shared' ? 'shared template' : 'report of yours'} called "${body.name || r.name}". Ask for a different name.` };
  const label = policy.divisionLabel(division);
  // Made private by someone who is not its owner: the handler gives it back
  // to its owner, who then sees it alone (the one who made it private loses
  // it, so there is nothing for them to undo); or, when the owner can no
  // longer open Custom Reporting here, to whoever made it private.
  const ownerId = Number(r.owner_user_id);
  const mine = ownerId === Number(b.authz.userId);
  let goesTo = null;
  if (body.visibility === 'private' && !mine) {
    const keeps = await require('../../../custom-reports')._internals.ownerCanStillOpen(b.sql, b.co, division, ownerId);
    goesTo = keeps ? { id: ownerId, username: r.owner_username || '', keeps: true } : { id: Number(b.authz.userId), username: b.username, keeps: false };
  }
  const card = P.baseCard(b, { kind, division, title: `Change a report · ${label}`, record: r.name,
    summary: Object.keys(body).map(k => ({ name: 'Name', description: 'Description', visibility: 'Who sees it' }[k])).join(', ') });
  markPrivate(card, goesTo ? goesTo.id : ownerId, [r.visibility, vis]);
  card.blocks.push({ heading: 'Report', rows: reportRows(P, r, { name: body.name !== undefined ? body.name : undefined,
    description: body.description !== undefined ? txt(body.description) : undefined, visibility: body.visibility,
    owner: goesTo && !goesTo.keeps ? goesTo.username : undefined, ownerBefore: goesTo && !goesTo.keeps ? (r.owner_username || '') : undefined }) });
  if (goesTo && goesTo.keeps) card.warnings.push(`You will no longer see it: it becomes ${goesTo.username || 'its owner'}'s private report.`);
  if (goesTo && !goesTo.keeps) card.warnings.push(`${r.owner_username || 'Its owner'} can no longer open Custom Reporting in ${label}, so it becomes your private report.`);
  // Schedules that send it as another login stop: a private report sends only as its owner.
  const runAsOthers = body.visibility === 'private' ? await schedulesRunningAsOthers(b, r.id, goesTo ? goesTo.id : ownerId) : 0;
  if (runAsOthers) card.warnings.push(`${C.plural(runAsOthers, 'schedule sends', 'schedules send')} it as another login: once it is private, ${runAsOthers === 1 ? 'it stops' : 'they stop'} sending it.`);
  const undoLine = goesTo && goesTo.keeps ? 'No Undo from chat: you will no longer see it'
    : goesTo ? 'Undo (for 24 hours while no one changes it) shares it again; it stays yours'
      : 'Undo (for 24 hours while no one changes it) puts it back as it was';
  P.section(card, 'afterwards', 'Afterwards', [
    body.visibility === 'shared' ? 'Everyone in the division who opens Custom Reporting sees it' : null,
    body.visibility === 'private' ? (goesTo && !goesTo.keeps ? 'Only you see it' : `Only ${(goesTo && goesTo.username) || r.owner_username || 'its owner'} sees it`) : null,
    'Its sections and settings stay as they are',
    undoLine,
  ]);
  return {
    kind, verb: 'edit', division, record: r.name, card,
    items: [{ kind, division, recordId: String(r.id), basePrint: reportPrint(r),
      before: Object.assign({ name: r.name, description: r.description || null, visibility: r.visibility, version: r.version },
        goesTo ? { goesTo: { id: goesTo.id, username: goesTo.username, keeps: goesTo.keeps } } : {}),
      after: Object.assign({}, body),
      request: { call: { handler: 'custom-reports', method: 'PUT', query: { division, id: String(r.id) }, body: Object.assign({}, body, { version: r.version }) } } }],
  };
}

async function schedulesSending(b, id) {
  const r = await b.sql`SELECT COUNT(*)::int AS n FROM report_schedules WHERE company_code = ${b.co} AND custom_report_id = ${id}`;
  return (rowsOf(r)[0] || {}).n || 0;
}

/** The switched-on schedules that send this report: their count and the soonest next send. */
async function schedulesOn(b, id) {
  const r = rowsOf(await b.sql`
    SELECT COUNT(*)::int AS n, MIN(next_run_at) AS next FROM report_schedules
     WHERE company_code = ${b.co} AND custom_report_id = ${id} AND enabled`)[0] || {};
  return { n: Number(r.n) || 0, next: r.next ? whenText(r.next) : '' };
}

/** Switched-on schedules of this report that run as someone other than `ownerId`. */
async function schedulesRunningAsOthers(b, id, ownerId) {
  const r = await b.sql`
    SELECT COUNT(*)::int AS n FROM report_schedules
     WHERE company_code = ${b.co} AND custom_report_id = ${id} AND enabled
       AND run_as_user_id IS DISTINCT FROM ${Number(ownerId)}::int`;
  return (rowsOf(r)[0] || {}).n || 0;
}

async function buildReportDelete(b, input, preset) {
  const kind = 'custom-report.delete';
  const P = C.preview();
  let division, r;
  if (preset) ({ division, report: r } = preset);
  else {
    const loc = await locateReport(b, input || {}, kind, analyticsPolicy, { field: 'report' });
    if (!loc.report) return loc.out;
    ({ division, report: r } = loc);
  }
  const pol = analyticsPolicy(b.authz, division);
  if (!pol.ok) return { refused: pol.reason, kind, division };
  if (!r.can_edit) return { refused: 'Only an admin or level 3 user can delete a shared template.', kind, division };
  const label = policy.divisionLabel(division);
  const typed = C.typeable(r.name);
  const sending = await schedulesSending(b, r.id);
  const card = P.baseCard(b, { kind, division, title: `Delete a report · ${label}`, record: r.name, summary: visText(r.visibility) });
  markPrivate(card, r.owner_user_id, [r.visibility]);
  card.blocks.push({ heading: 'Report', rows: reportRows(P, r) });
  if (sending) card.warnings.push(`${C.plural(sending, 'schedule sends', 'schedules send')} this report: they stop finding it, and send nothing until it is restored.`);
  P.section(card, 'afterwards', 'Afterwards', [
    `It moves to Recently Deleted in ${label}'s Custom Reporting: kept ${RESTORE_DAYS} days, then purged`,
    `Undo (for 24 hours, while it is still in Recently Deleted) restores it`,
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division, record: r.name, card,
    items: [{ kind, division, recordId: String(r.id), basePrint: reportPrint(r),
      before: { id: r.id, name: r.name, visibility: r.visibility, version: r.version, owner: r.owner_username || '' }, after: null,
      request: { call: { handler: 'custom-reports', method: 'DELETE', query: { division, id: String(r.id) }, body: {} }, confirmText: typed } }],
  };
}

async function buildReportRestore(b, input, preset) {
  const kind = 'custom-report.restore';
  const P = C.preview();
  let division, r;
  if (preset) ({ division, report: r } = preset);
  else {
    const loc = await locateReport(b, input || {}, kind, analyticsPolicy, { field: 'report', deleted: true });
    if (!loc.report) return loc.out;
    ({ division, report: r } = loc);
  }
  const pol = analyticsPolicy(b.authz, division);
  if (!pol.ok) return { refused: pol.reason, kind, division };
  if (!r.can_edit) return { refused: 'Only an admin or level 3 user can restore a shared template.', kind, division };
  const label = policy.divisionLabel(division);
  const card = P.baseCard(b, { kind, division, title: `Restore a report · ${label}`, record: r.name, summary: 'Out of Recently Deleted' });
  markPrivate(card, r.owner_user_id, [r.visibility]);
  card.blocks.push({ heading: 'Report', rows: reportRows(P, r).concat(r.deleted_at
    ? [P.row('deleted', 'Deleted', [whenText(r.deleted_at), r.deleted_by_username ? `by ${r.deleted_by_username}` : ''].filter(Boolean).join(' '))] : []) });
  // The schedules the delete stopped find it again and send at their next run.
  const on = await schedulesOn(b, r.id);
  const resumes = on.n ? `${C.plural(on.n, 'schedule starts', 'schedules start')} sending it again${on.next ? `: the next send is ${on.next}` : ''}` : '';
  if (resumes) card.warnings.push(`${resumes}.`);
  P.section(card, 'afterwards', 'Afterwards', [
    `It is listed in ${label}'s Custom Reporting again, as it was`,
    resumes || null,
    'Undo (for 24 hours while no one changes it) deletes it again',
  ]);
  return {
    kind, verb: 'restore', division, record: r.name, card,
    items: [{ kind, division, recordId: String(r.id), basePrint: reportPrint(r),
      before: Object.assign({ id: r.id, name: r.name, visibility: r.visibility, version: r.version }, on.n ? { resumes: on.n } : {}), after: null,
      request: { call: { handler: 'custom-reports', method: 'POST', query: { division, action: 'restore', id: String(r.id) }, body: {} } } }],
  };
}

async function firstConfirmed(sql, row) {
  const f = await sql`SELECT MIN(created_at) AS at FROM mathis_action_log WHERE company_code = ${row.company_code} AND action_id = ${row.id} AND event = 'confirmed'`;
  const at = (rowsOf(f)[0] || {}).at;
  return at ? new Date(at).toISOString() : null;
}

async function storedReport(sql, row, id) {
  const r = await sql`SELECT * FROM custom_reports WHERE company_code = ${row.company_code} AND division = ${row.division} AND id = ${Number(id)}`;
  return rowsOf(r)[0] || null;
}

const reportDone = {
  'custom-report.create': (row, item, r) => `Saved "${r.name}", a copy of "${item.before.source.name}", in ${policy.divisionLabel(row.division)}'s Custom Reporting.`,
  'custom-report.edit': (row, item, r) => `Changed the report "${r.name}" in ${policy.divisionLabel(row.division)}.`,
  'custom-report.delete': (row, item) => `Deleted the report "${item.before.name}": it is in Recently Deleted for ${RESTORE_DAYS} days.`,
  'custom-report.restore': (row, item) => `Restored the report "${item.before.name}" in ${policy.divisionLabel(row.division)}.`
    + (item.before.resumes ? ` ${C.plural(item.before.resumes, 'schedule sends', 'schedules send')} it again from ${item.before.resumes === 1 ? 'its' : 'their'} next run.` : ''),
};
const deletedPrint = (r) => C.printOf({ id: Number(r.id), version: Number(r.version), name: clean(r.name), deleted: true });

const reportRun = {
  'custom-report.create': {
    async preflight(ctx, row, item) {
      const all = await readReports(ctx, row.division);
      if (all.error) return all;
      const src = all.list.find(r => r.id === Number(item.request.sourceId));
      if (!src) return { stale: true, why: `"${item.before.source.name}" is no longer a report you can open. Nothing was saved.` };
      if (C.printOf({ source: src.id, version: src.version }) !== item.base_print || internal(src)) {
        return { stale: true, why: `"${src.name}" was saved again since this card was made. Nothing was saved.` };
      }
      return { ok: true, current: src };
    },
    async run(ctx, row, item, src) {
      const call = item.request.call;
      const a = await C.runCall(ctx, call, { body: Object.assign({}, call.body, { definition: src.definition }) });
      if ((a.status === 201 || a.status === 200) && a.body && a.body.report) {
        const r = a.body.report;
        return { outcome: 'landed', answer: a, after: { id: Number(r.id), name: r.name, visibility: r.visibility }, afterPrint: reportPrint(r), message: reportDone[row.kind](row, item, r) };
      }
      if (a.status === 409 && a.body && a.body.error === 'name_taken') return { outcome: 'refused', answer: a, message: `There is already a report called "${call.body.name}". Nothing was saved.` };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const at = await firstConfirmed(sql, row);
      if (!at) return { landed: false };
      const want = item.after || {};
      const r = rowsOf(await sql`
        SELECT * FROM custom_reports WHERE company_code = ${row.company_code} AND division = ${row.division} AND deleted_at IS NULL
          AND owner_user_id = ${Number(row.user_id)} AND visibility = ${want.visibility} AND lower(btrim(name)) = ${lower(want.name)}
          AND created_at >= ${at}::timestamptz ORDER BY id ASC LIMIT 1`)[0];
      if (!r) return { landed: false };
      return { landed: true, after: { id: Number(r.id), name: r.name, visibility: r.visibility }, afterPrint: reportPrint(r), message: reportDone[row.kind](row, item, r) };
    },
  },
  'custom-report.edit': {
    async preflight(ctx, row, item) {
      const all = await readReports(ctx, row.division);
      if (all.error) return all;
      const r = all.list.find(x => String(x.id) === String(item.record_id));
      if (!r) return { gone: true };
      if (reportPrint(r) !== item.base_print) return { stale: true };
      // Who it goes to when made private is the card's promise: read again.
      const g = item.before && item.before.goesTo;
      if (g) {
        const keeps = await require('../../../custom-reports')._internals.ownerCanStillOpen(ctx.sql, ctx.authz.companyCode, row.division, Number(r.owner_user_id));
        if (Boolean(keeps) !== Boolean(g.keeps)) return { stale: true, why: `Who "${r.name}" would belong to changed since this card was made. Nothing was changed.` };
      }
      return { ok: true, current: r };
    },
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.report) {
        const r = a.body.report;
        return { outcome: 'landed', answer: a, after: Object.assign({}, item.after, { version: Number(r.version) }), afterPrint: reportPrint(r), message: reportDone[row.kind](row, item, r) };
      }
      if (a.status === 409 && a.body && a.body.error === 'version_conflict') return { outcome: 'stale', answer: a };
      if (a.status === 409 && a.body && a.body.error === 'name_taken') return { outcome: 'refused', answer: a, message: `There is already a report called "${item.after.name}". Nothing was changed.` };
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const r = await storedReport(sql, row, item.record_id);
      if (!r || r.deleted_at || Number(r.version) <= Number(item.before.version)) return { landed: false };
      const want = item.after || {};
      if (Object.keys(want).some(k => txt(r[k]) !== txt(want[k]))) return { landed: false };
      return { landed: true, after: Object.assign({}, want, { version: Number(r.version) }), afterPrint: reportPrint(r), message: reportDone[row.kind](row, item, r) };
    },
    goneMessage(row, item) { return `"${item.before.name}" was deleted since. Nothing was changed.`; },
  },
  'custom-report.delete': {
    async preflight(ctx, row, item) {
      const all = await readReports(ctx, row.division);
      if (all.error) return all;
      const r = all.list.find(x => String(x.id) === String(item.record_id));
      if (!r) return { gone: true };
      if (reportPrint(r) !== item.base_print) return { stale: true };
      return { ok: true, current: r };
    },
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok) {
        return { outcome: 'landed', answer: a, after: { id: Number(item.record_id), deleted: true },
          afterPrint: deletedPrint(Object.assign({}, item.before, { id: item.record_id })), message: reportDone[row.kind](row, item) };
      }
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const r = await storedReport(sql, row, item.record_id);
      if (!r || !r.deleted_at || txt(r.deleted_by_username) !== txt(row.username)) return { landed: false };
      return { landed: true, after: { id: Number(r.id), deleted: true }, afterPrint: deletedPrint(r), message: reportDone[row.kind](row, item) };
    },
    goneMessage(row, item) { return `"${item.before.name}" was already deleted. Nothing more was deleted.`; },
  },
  'custom-report.restore': {
    async preflight(ctx, row, item) {
      // A shared one is restored by admin and level 3 only (the handler's
      // rule). Recently Deleted lists only what the caller may restore, so a
      // login moved below that since the card was made is told so, not that
      // the report was purged.
      if (item.before && item.before.visibility === 'shared' && !canShare(ctx.authz, row.division)) {
        return { error: 'Only an admin or level 3 user can restore a shared template.', status: 403 };
      }
      const del = await readReports(ctx, row.division, true);
      if (del.error) return del;
      const r = del.list.find(x => String(x.id) === String(item.record_id));
      if (!r) {
        const live = await readReports(ctx, row.division);
        if (!live.error && live.list.some(x => String(x.id) === String(item.record_id))) return { gone: true };
        return { stale: true, why: `"${item.before.name}" can no longer be restored (deleted more than ${RESTORE_DAYS} days ago, or purged). Nothing was changed.` };
      }
      if (reportPrint(r) !== item.base_print) return { stale: true };
      return { ok: true, current: r };
    },
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.report) {
        const r = a.body.report;
        return { outcome: 'landed', answer: a, after: { id: Number(r.id), name: r.name }, afterPrint: reportPrint(r), message: reportDone[row.kind](row, item) };
      }
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const r = await storedReport(sql, row, item.record_id);
      if (!r || r.deleted_at) return { landed: false };
      return { landed: true, after: { id: Number(r.id), name: r.name }, afterPrint: reportPrint(r), message: reportDone[row.kind](row, item) };
    },
    goneMessage(row, item) { return `"${item.before.name}" is already back in Custom Reporting. Nothing more was changed.`; },
  },
};

function reportInverse(key, item) {
  if (key === 'custom-report.create' || key === 'custom-report.restore') return 'custom-report.delete';
  if (key === 'custom-report.delete') return 'custom-report.restore';
  // Made private and given back to an owner who is not the one who asked:
  // they no longer see it, so there is nothing for them to undo.
  if (key === 'custom-report.edit') return item && item.before && item.before.goesTo && item.before.goesTo.keeps ? null : 'custom-report.edit';
  return null;
}

async function reportUndoCheck(ctx, row, item) {
  const rec = (row.card && row.card.record) || 'The report';
  if (row.kind === 'custom-report.delete') {
    const del = await readReports(ctx, row.division, true);
    if (del.error) return { reason: del.error, status: 503 };
    const r = del.list.find(x => String(x.id) === String(item.record_id));
    if (!r || deletedPrint(r) !== item.after_print) return { reason: `"${rec}" is not in Recently Deleted as the delete left it, so there is nothing to undo.` };
    return { ok: true, current: r };
  }
  const all = await readReports(ctx, row.division);
  if (all.error) return { reason: all.error, status: 503 };
  const id = row.kind === 'custom-report.create' ? item.after && item.after.id : item.record_id;
  const r = all.list.find(x => String(x.id) === String(id));
  if (!r) return { reason: `"${rec}" is not in Custom Reporting any more, so there is nothing to undo.` };
  if (reportPrint(r) !== item.after_print) return { reason: `"${rec}" changed since, so Undo is no longer offered.` };
  return { ok: true, current: r };
}

function reportUndo(b, row, item, check) {
  const inv = reportInverse(row.kind);
  if (inv === 'custom-report.delete') return buildReportDelete(b, null, { division: row.division, report: check.current });
  if (inv === 'custom-report.restore') return buildReportRestore(b, null, { division: row.division, report: check.current });
  const was = item.before || {};
  const want = {};
  for (const k of Object.keys(item.after || {})) if (k !== 'version') want[k] = was[k];
  return buildReportEdit(b, null, { division: row.division, report: check.current, want });
}

// ── A custom report's schedule ──────────────────────────────────────────────

async function readSchedules(ctx, division) {
  const r = await invoke('custom-report-schedules', { method: 'GET', query: { division }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.schedules)) {
    return { error: C.answerWords(r.body, 'The report schedules could not be read.'), status: r.status };
  }
  return { list: r.body.schedules.map(s => Object.assign({}, s, { id: Number(s.id) })), groups: Array.isArray(r.body.groups) ? r.body.groups : [] };
}
const scheduleName = s => clean(s.report_name) || 'A deleted report';
/** What a schedule's delete asks to type: "<name> schedule". */
const scheduleTyped = name => (/\bschedule$/i.test(name) ? name : `${name} schedule`);
/** How many sends a schedule's history holds (report_schedule_runs, which goes with it). */
async function sendHistory(b, id) {
  const r = await b.sql`SELECT COUNT(*)::int AS n FROM report_schedule_runs WHERE company_code = ${b.co} AND schedule_id = ${Number(id)}`;
  return (rowsOf(r)[0] || {}).n || 0;
}
const schedulePrint = s => C.printOf(s ? { id: Number(s.id), enabled: Boolean(s.enabled), next: iso(s.next_run_at), at: iso(s.updated_at) } : null);
function recipientsText(s, groups) {
  const byId = new Map((groups || []).map(g => [Number(g.id), g]));
  const ids = Array.isArray(s.group_ids) ? s.group_ids.map(Number) : [];
  const inGroups = ids.reduce((n, id) => n + (byId.has(id) ? Number(byId.get(id).count) || 0 : 0), 0);
  const extra = Array.isArray(s.emails) ? s.emails.length : 0;
  const bits = [];
  if (ids.length) bits.push(`${C.plural(ids.length, 'group', 'groups')} (${C.plural(inGroups, 'address', 'addresses')})`);
  if (extra) bits.push(C.plural(extra, 'more address', 'more addresses'));
  if (s.use_job_contacts) bits.push('each job\'s saved contacts');
  return bits.join(', ') || 'No one';
}

async function buildScheduleDelete(b, input) {
  const kind = 'custom-schedule.delete';
  const P = C.preview();
  const ref = clean(input && input.report);
  const pick = await pickDivision(b, input || {}, kind, schedulePolicy, async d => {
    const l = await readSchedules(b.ctx, d);
    return !l.error && l.list.some(s => names(ref, [scheduleName(s)]));
  });
  if (!pick.division) return pick.out;
  const division = pick.division;
  const all = await readSchedules(b.ctx, division);
  if (all.error) return { error: all.error };
  const label = policy.divisionLabel(division);
  if (!all.list.length) return { error: `${label} has no scheduled custom reports. Nothing was prepared.` };
  const labels = C.uniqueLabels(all.list, s => `${scheduleName(s)} · ${freqText(s)}`, s => s.id);
  const p = C.pickNamed(b, all.list, ref, { names: s => [scheduleName(s)], label: s => labels.get(s.id), what: 'schedule', where: `in ${label}` });
  if (!p.hit) return needsOut('report', p, s => labels.get(s.id), kind, division);
  const s = p.hit;
  const record = s.report_name ? clean(s.report_name) : `Schedule ${s.id}`;
  // The schedule's own words to type, never the report's name alone: that
  // is what a delete of the report asks for.
  const typed = C.typeable(scheduleTyped(record));
  const sent = await sendHistory(b, s.id);
  const card = P.baseCard(b, { kind, division, title: `Delete a report schedule · ${label}`, record, summary: freqText(s) });
  card.blocks.push({ heading: 'Schedule', rows: [
    P.row('report', 'Report', scheduleName(s)), P.row('frequency', 'Sends', freqText(s)),
    P.row('next', 'Next send', s.enabled ? (whenText(s.next_run_at) || 'Not set') : 'Paused'),
    P.row('recipients', 'Goes to', recipientsText(s, all.groups)),
  ] });
  P.section(card, 'afterwards', 'Afterwards', [
    'Its emails stop. The report itself stays as it is',
    sent ? `Its send history (${C.plural(sent, 'send', 'sends')}) goes with it` : null,
    'No Undo from chat: a schedule is set up again in Custom Reporting',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division, record, card,
    items: [{ kind, division, recordId: String(s.id), basePrint: schedulePrint(s), before: { id: s.id, report: scheduleName(s), frequency: freqText(s) }, after: null,
      request: { call: { handler: 'custom-report-schedules', method: 'DELETE', query: { division, id: String(s.id) }, body: {} }, confirmText: typed } }],
  };
}

const scheduleRun = {
  async preflight(ctx, row, item) {
    const all = await readSchedules(ctx, row.division);
    if (all.error) return all;
    const s = all.list.find(x => String(x.id) === String(item.record_id));
    if (!s) return { gone: true };
    if (schedulePrint(s) !== item.base_print) return { stale: true };
    return { ok: true, current: s };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok) {
      if (!a.body.deleted) return { outcome: 'gone', answer: a };
      return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted the schedule that sent "${item.before.report}". Its emails stop.` };
    }
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const r = await sql`SELECT id FROM report_schedules WHERE company_code = ${row.company_code} AND id = ${Number(item.record_id)}`;
    if (rowsOf(r).length) return { landed: false };
    return { landed: true, after: null, afterPrint: null, message: `Deleted the schedule that sent "${item.before.report}". Its emails stop.` };
  },
  goneMessage(row, item) { return `The schedule that sent "${item.before.report}" was already deleted. Nothing more was deleted.`; },
};

// ── Auto Reports (Manage System) ────────────────────────────────────────────

async function readAuto(ctx) {
  const r = await invoke('email/report-schedules', { method: 'GET', query: {}, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.schedules)) {
    return { error: C.answerWords(r.body, 'The Auto Reports could not be read.'), status: r.status };
  }
  const divNames = new Map((r.body.divisions || []).map(d => [d.key, d.name]));
  return { list: r.body.schedules.map(s => Object.assign({}, s, { id: Number(s.id), divisionName: divNames.get(s.division) || policy.divisionLabel(s.division) })),
    groups: Array.isArray(r.body.groups) ? r.body.groups : [] };
}
function autoName(s) {
  const cat = require('../../report-catalog');
  if (cat.isCustomType(s.report_type)) return clean(s.report_name) || 'Custom report';
  const def = cat.SCHEDULABLE[s.report_type];
  return clean(def && (def.name || def.label)) || clean(s.report_type);
}
/** The report type's own label ("Job Summary — Turf"): another name it goes by, and what a delete asks to type. */
function autoLabel(s) {
  const cat = require('../../report-catalog');
  if (cat.isCustomType(s.report_type)) return autoName(s);
  const def = cat.SCHEDULABLE[s.report_type];
  return clean(def && (def.label || def.name)) || autoName(s);
}
const autoBase = s => [autoName(s), s.divisionName, clean(s.project_name)].filter(Boolean).join(' · ');
const autoPrint = s => C.printOf(s ? { id: Number(s.id), enabled: Boolean(s.enabled), next: iso(s.next_run_at), at: iso(s.updated_at) } : null);

async function locateAuto(b, input, kind) {
  const all = await readAuto(b.ctx);
  if (all.error) return { out: { error: all.error } };
  const list = all.list.filter(s => scheduleOpen(b.authz, s));
  if (!list.length) return { out: { error: 'There are no Auto Reports you can change. Nothing was prepared.' } };
  const labels = C.uniqueLabels(list, s => `${autoBase(s)} · ${freqText(s)}`, s => s.id);
  const p = C.pickNamed(b, list, input && input.report, { names: s => [autoName(s), autoLabel(s), autoBase(s), clean(s.project_name)], label: s => labels.get(s.id),
    what: 'Auto Report', where: 'in Manage System' });
  if (!p.hit) return { out: needsOut('report', p, s => labels.get(s.id), kind, COMPANY) };
  return { schedule: p.hit, groups: all.groups };
}

function autoRows(P, s, enabled) {
  const ids = Array.isArray(s.group_ids) ? s.group_ids : [];
  return [
    P.row('report', 'Report', autoName(s)), P.row('division', 'Division', s.divisionName),
    clean(s.project_name) ? P.row('job', 'Job', clean(s.project_name)) : null,
    P.row('frequency', 'Sends', freqText(s)),
    P.row('next', 'Next send', s.enabled ? (whenText(s.next_run_at) || 'Not set') : 'Paused'),
    P.row('recipients', 'Recipient groups', String(ids.length)),
    enabled !== undefined ? P.row('state', 'Sending', enabled ? 'On' : 'Off', { before: s.enabled ? 'On' : 'Off' }) : null,
  ].filter(Boolean);
}

async function buildAutoOff(b, input) {
  const kind = 'autoreport.schedule.toggle';
  const P = C.preview();
  const pol = autoPolicy(b.authz, COMPANY);
  if (!pol.ok) return { refused: pol.reason, kind, division: COMPANY };
  const loc = await locateAuto(b, input, kind);
  if (!loc.schedule) return loc.out;
  const s = loc.schedule;
  if (!s.enabled) return { error: `"${autoBase(s)}" is already off. Turning it back on is done in Manage System, Reports. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: COMPANY, title: 'Turn off an Auto Report', record: autoName(s), summary: autoBase(s) });
  card._auto = { division: s.division, report_type: s.report_type };
  card.blocks.push({ heading: 'Auto Report', rows: autoRows(P, s, false) });
  P.section(card, 'afterwards', 'Afterwards', [
    'It stops sending; its settings and recipients stay as they are',
    'No Undo from chat: turn it back on in Manage System, Reports',
  ]);
  return {
    kind, verb: 'edit', division: COMPANY, record: autoName(s), card,
    items: [{ kind, division: COMPANY, recordId: String(s.id), basePrint: autoPrint(s), before: { id: s.id, name: autoBase(s), enabled: true }, after: { enabled: false },
      request: { call: { handler: 'email/report-schedules', method: 'PUT', query: { id: String(s.id) }, body: { enabled: false } } } }],
  };
}

async function buildAutoDelete(b, input) {
  const kind = 'autoreport.schedule.delete';
  const P = C.preview();
  const pol = autoPolicy(b.authz, COMPANY);
  if (!pol.ok) return { refused: pol.reason, kind, division: COMPANY };
  const loc = await locateAuto(b, input, kind);
  if (!loc.schedule) return loc.out;
  const s = loc.schedule;
  const record = autoName(s);
  // The report's name for a custom report; the report type's label, which
  // names its division too, for the others.
  const typed = C.typeable(scheduleTyped(autoLabel(s)));
  const card = P.baseCard(b, { kind, division: COMPANY, title: 'Delete an Auto Report', record, summary: autoBase(s) });
  card._auto = { division: s.division, report_type: s.report_type };
  card.blocks.push({ heading: 'Auto Report', rows: autoRows(P, s) });
  P.section(card, 'afterwards', 'Afterwards', [
    'It stops sending and comes off Manage System, Reports; its send history goes with it',
    'No Undo from chat: an Auto Report is set up again in Manage System',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division: COMPANY, record, card,
    items: [{ kind, division: COMPANY, recordId: String(s.id), basePrint: autoPrint(s), before: { id: s.id, name: autoBase(s), enabled: Boolean(s.enabled) }, after: null,
      request: { call: { handler: 'email/report-schedules', method: 'DELETE', query: { id: String(s.id) }, body: {} }, confirmText: typed } }],
  };
}

async function storedAuto(sql, row, id) {
  const r = await sql`SELECT id, enabled FROM report_schedules WHERE company_code = ${row.company_code} AND id = ${Number(id)}`;
  return rowsOf(r)[0] || null;
}

function autoPreflight(ctx, row, item) {
  return readAuto(ctx).then(all => {
    if (all.error) return all;
    const s = all.list.find(x => String(x.id) === String(item.record_id));
    if (!s) return { gone: true };
    if (!scheduleOpen(ctx.authz, s)) return { error: 'You can no longer change that Auto Report.', status: 403 };
    if (autoPrint(s) !== item.base_print) return { stale: true };
    return { ok: true, current: s };
  });
}

const autoRun = {
  'autoreport.schedule.toggle': {
    preflight: autoPreflight,
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok) {
        return { outcome: 'landed', answer: a, after: { enabled: false }, afterPrint: a.body.schedule ? autoPrint(a.body.schedule) : null,
          message: `Turned off the Auto Report "${item.before.name}". It sends nothing until it is turned on in Manage System.` };
      }
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const s = await storedAuto(sql, row, item.record_id);
      if (!s || s.enabled) return { landed: false };
      return { landed: true, after: { enabled: false }, afterPrint: null, message: `Turned off the Auto Report "${item.before.name}".` };
    },
    goneMessage(row, item) { return `The Auto Report "${item.before.name}" was deleted since. Nothing was changed.`; },
  },
  'autoreport.schedule.delete': {
    preflight: autoPreflight,
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok) {
        return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted the Auto Report "${item.before.name}".` };
      }
      return C.failure(a);
    },
    async landed(sql, row, item) {
      if (await storedAuto(sql, row, item.record_id)) return { landed: false };
      return { landed: true, after: null, afterPrint: null, message: `Deleted the Auto Report "${item.before.name}".` };
    },
    goneMessage(row, item) { return `The Auto Report "${item.before.name}" was already deleted. Nothing more was deleted.`; },
  },
};

// ── Saved report contacts ───────────────────────────────────────────────────

async function readContacts(ctx, division) {
  const r = await invoke('report-contacts', { method: 'GET', query: { division }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.contacts)) {
    return { error: C.answerWords(r.body, 'The saved contacts could not be read.'), status: r.status };
  }
  return { list: r.body.contacts.map(c => Object.assign({}, c, { id: Number(c.id) })) };
}
const PERSON_KEYS = ['name', 'title', 'organization', 'email', 'phone', 'role', 'auto_add'];
const contactPrint = c => C.printOf(c ? Object.assign({ id: Number(c.id), at: iso(c.updated_at) }, ...PERSON_KEYS.map(k => ({ [k]: c[k] == null ? null : c[k] }))) : null);
const contactName = c => clean(c.name) || clean(c.email);
async function scopeName(b, division, c) {
  if (c.project_id) {
    const j = (await b.projects(division)).find(p => String(p.id) === String(c.project_id));
    return j ? R.jobLabel(j) : 'A job not on the job list';
  }
  return clean(c.client_name) ? `Client: ${clean(c.client_name)}` : '';
}

function contactRows(P, v, scope, before) {
  const was = k => (before && txt(before[k]) !== txt(v[k]) ? { before: k === 'role' ? ROLE_LABEL[before[k]] || '' : k === 'auto_add' ? (before[k] ? 'Yes' : 'No') : txt(before[k]) || 'None' } : {});
  return [
    P.row('scope', 'Saved for', scope),
    P.row('name', 'Name', txt(v.name) || (before && before.name ? 'None' : ''), was('name')),
    P.row('title', 'Title', txt(v.title) || (before && before.title ? 'None' : ''), was('title')),
    P.row('organization', 'Organization', txt(v.organization) || (before && before.organization ? 'None' : ''), was('organization')),
    P.row('email', 'Email', txt(v.email), was('email')),
    P.row('phone', 'Phone', txt(v.phone) || (before && before.phone ? 'None' : ''), was('phone')),
    P.row('role', 'Role', ROLE_LABEL[v.role] || ROLE_LABEL.other, was('role')),
    P.row('auto_add', 'Filled in on its own', v.auto_add === false ? 'No' : 'Yes', was('auto_add')),
  ].filter(r => r.after);
}

/** The new values of a contact the user typed: { value } | { error }. */
function contactValues(b, src, partial) {
  const out = {};
  for (const k of ['name', 'title', 'organization', 'phone', 'email']) {
    if (src[k] === undefined) continue;
    const v = clean(src[k]);
    if (v && !b.inTyped(v)) return { error: `Use the user's own words: "${v.slice(0, 60)}" is not in what they typed.` };
    if (k === 'email') {
      const e = v.toLowerCase();
      if (!e || !require('../../email').isValidEmail(e)) return { error: v ? `"${v.slice(0, 80)}" is not a valid email address.` : 'An email address is required.' };
      out.email = e;
    } else if (k === 'phone' && v && !/^[0-9+().\-\sxXeEtT]*$/.test(v)) return { error: 'A phone may hold only digits, spaces and + ( ) . - x ext.' };
    else out[k] = v || null;
  }
  if (src.role !== undefined) out.role = ROLES.includes(src.role) ? src.role : 'other';
  if (typeof src.auto_add === 'boolean') out.auto_add = src.auto_add;
  if (!partial && !out.email) return { error: 'An email address is required for a saved contact. Ask the user for it.' };
  return { value: out };
}

async function locateContact(b, input, kind) {
  const ref = clean(input.contact);
  const pick = await pickDivision(b, input, kind, contactPolicy, async d => {
    const l = await readContacts(b.ctx, d);
    return !l.error && l.list.some(c => names(ref, [contactName(c), clean(c.email)]));
  });
  if (!pick.division) return { out: pick.out };
  const division = pick.division;
  const all = await readContacts(b.ctx, division);
  if (all.error) return { out: { error: all.error } };
  let list = all.list;
  const job = clean(input.job), client = clean(input.client);
  if (job && b.inTyped(job)) {
    const m = R.matchJob(await b.projects(division), job);
    if (m.job) list = list.filter(c => String(c.project_id) === String(m.job.id));
  } else if (client && b.inTyped(client)) list = list.filter(c => !c.project_id && lower(c.client_name) === lower(client));
  const label = policy.divisionLabel(division);
  if (!list.length) return { out: { error: `No saved contact fits that in ${label}. Nothing was prepared.` } };
  const scopes = new Map();
  for (const c of list) scopes.set(c.id, await scopeName(b, division, c));
  const labels = C.uniqueLabels(list, c => [contactName(c), scopes.get(c.id)].filter(Boolean).join(' · '), c => c.id);
  const p = C.pickNamed(b, list, ref, { names: c => [contactName(c), clean(c.email)], label: c => labels.get(c.id), what: 'contact', where: `in ${label}` });
  if (!p.hit) return { out: needsOut('contact', p, c => labels.get(c.id), kind, division) };
  return { division, contact: p.hit, scope: scopes.get(p.hit.id), list: all.list };
}

/**
 * The switched-on custom schedules in `division` that also email each job's
 * saved contacts (use_job_contacts): a contact filled in on its own goes on
 * their next sends of a report about its job or client (contactsForJobs).
 */
async function contactSchedules(b, division) {
  const r = await b.sql`SELECT COUNT(*)::int AS n FROM report_schedules
    WHERE company_code = ${b.co} AND division = ${division} AND enabled AND use_job_contacts`;
  return (rowsOf(r)[0] || {}).n || 0;
}
const schedulesWord = n => `${C.plural(n, 'scheduled custom report', 'scheduled custom reports')}`;

const sameScope = (a, b) => (a.project_id ? String(a.project_id) === String(b.project_id || '')
  : !b.project_id && lower(a.client_key || a.client_name) === lower(b.client_key || b.client_name));

async function buildContactCreate(b, input, preset) {
  const kind = preset && preset.restore ? 'report-contact.restore' : 'report-contact.create';
  const P = C.preview();
  let division, scope, scopeText, v;
  if (preset) {
    division = preset.division;
    const c = preset.contact;
    scope = c.project_id ? { project_id: String(c.project_id) } : { client_name: c.client_name || c.client_key };
    scopeText = await scopeName(b, division, c);
    v = {};
    PERSON_KEYS.forEach(k => { v[k] = c[k] == null ? null : c[k]; });
  } else {
    const pick = await pickDivision(b, input || {}, kind, contactPolicy, async d => Boolean(clean(input.job)) && Boolean(R.matchJob(await b.projects(d), clean(input.job)).job));
    if (!pick.division) return pick.out;
    division = pick.division;
    const job = clean(input.job), client = clean(input.client);
    if (job) {
      const r = await P.resolveJob(b, division, job, { question: 'Which job is the contact for?' });
      if (!r.job) return Object.assign(r, { kind, division });
      scope = { project_id: String(r.job.id) };
      scopeText = R.jobLabel(r.job);
    } else if (client) {
      if (!b.inTyped(client)) return { error: `Use the user's own words for the client: "${client.slice(0, 60)}" is not in what they typed.` };
      scope = { client_name: client };
      scopeText = `Client: ${client}`;
    } else {
      return Object.assign(P.needs('job', 'Which job (or which client) is the contact saved for?', []), { kind, division });
    }
    const vals = contactValues(b, input, false);
    if (vals.error) return { error: vals.error };
    v = Object.assign({ name: null, title: null, organization: null, phone: null, role: 'other', auto_add: true }, vals.value);
  }
  const pol = contactPolicy(b.authz, division);
  if (!pol.ok) return { refused: pol.reason, kind, division };
  const all = await readContacts(b.ctx, division);
  if (all.error) return { error: all.error };
  const dup = all.list.find(c => sameScope(Object.assign({}, scope, { client_key: scope.client_name }), c) && lower(c.email) === lower(v.email));
  if (dup) return { error: `${v.email} is already a saved contact for ${scopeText}. Nothing was prepared.` };
  const label = policy.divisionLabel(division);
  const restore = kind === 'report-contact.restore';
  const card = P.baseCard(b, { kind, division, title: `${restore ? 'Save a contact again' : 'Add a report contact'} · ${label}`, record: contactName(v),
    summary: [contactName(v), scopeText].join(' · ') });
  card.blocks.push({ heading: restore ? 'Contact' : 'New contact', rows: contactRows(P, v, scopeText) });
  const sched = v.auto_add === false ? 0 : await contactSchedules(b, division);
  if (sched) {
    card.warnings.push(`${schedulesWord(sched)} in ${label} ${sched === 1 ? 'emails' : 'email'} each job's saved contacts: from the next send, any that covers ${scopeText.replace(/^Client: /, '')} emails ${v.email} too.`);
  }
  P.section(card, 'afterwards', 'Afterwards', [
    v.auto_add === false ? 'The Email Report dialog offers them for this job\'s reports' : 'The Email Report dialog fills them in for this job\'s reports',
    restore ? 'Saved again as a new contact' : null,
    'Undo (for 24 hours while no one changes it) deletes it again',
  ]);
  const body = Object.assign({}, scope, v);
  return {
    kind, verb: restore ? 'restore' : 'create', division, record: contactName(v), card,
    items: [{ kind, division, recordId: 'new', basePrint: C.printOf({ scope, email: lower(v.email) }), before: restore ? C.clone(preset.contact) : null,
      after: Object.assign({}, v, { scope: scopeText }),
      request: { call: { handler: 'report-contacts', method: 'POST', query: { division }, body }, scope } }],
  };
}

async function buildContactEdit(b, input, preset) {
  const kind = 'report-contact.edit';
  const P = C.preview();
  let division, c, scopeText, changes;
  if (preset) {
    ({ division, contact: c } = preset);
    scopeText = await scopeName(b, division, c);
    changes = Object.assign({}, preset.want);
  } else {
    const loc = await locateContact(b, input || {}, kind);
    if (!loc.contact) return loc.out;
    ({ division, contact: c, scope: scopeText } = loc);
    const vals = contactValues(b, (input && input.set) || {}, true);
    if (vals.error) return { error: vals.error };
    changes = vals.value;
  }
  const pol = contactPolicy(b.authz, division);
  if (!pol.ok) return { refused: pol.reason, kind, division };
  const body = {};
  for (const k of Object.keys(changes)) if (txt(changes[k]) !== txt(c[k])) body[k] = changes[k];
  if (!Object.keys(body).length) return { error: `${contactName(c)} already reads that way. Nothing was prepared.` };
  if (body.email) {
    const all = await readContacts(b.ctx, division);
    if (!all.error && all.list.some(x => x.id !== c.id && sameScope(c, x) && lower(x.email) === lower(body.email))) {
      return { error: `${body.email} is already a saved contact for ${scopeText}. Nothing was prepared.` };
    }
  }
  const label = policy.divisionLabel(division);
  const v = Object.assign({}, c, body);
  const card = P.baseCard(b, { kind, division, title: `Change a report contact · ${label}`, record: contactName(c), summary: scopeText });
  card.blocks.push({ heading: 'Contact', rows: contactRows(P, v, scopeText, c) });
  // Who the scheduled reports email changes with the address or the auto-add.
  const wasOn = c.auto_add !== false, nowOn = v.auto_add !== false;
  if ((wasOn || nowOn) && (wasOn !== nowOn || lower(v.email) !== lower(c.email))) {
    const sched = await contactSchedules(b, division);
    if (sched) {
      card.warnings.push(`${schedulesWord(sched)} in ${label} ${sched === 1 ? 'emails' : 'email'} each job's saved contacts: from the next send, `
        + (!nowOn ? `they stop emailing ${c.email}.` : !wasOn ? `any that covers this job emails ${v.email} too.` : `they email ${v.email} instead of ${c.email}.`));
    }
  }
  P.section(card, 'afterwards', 'Afterwards', ['Undo (for 24 hours while no one changes it) puts it back as it was']);
  const before = {};
  Object.keys(body).forEach(k => { before[k] = c[k] == null ? null : c[k]; });
  return {
    kind, verb: 'edit', division, record: contactName(c), card,
    items: [{ kind, division, recordId: String(c.id), basePrint: contactPrint(c), before, after: Object.assign({}, body),
      request: { call: { handler: 'report-contacts', method: 'PUT', query: { division, id: String(c.id) }, body } } }],
  };
}

async function buildContactDelete(b, input, preset) {
  const kind = 'report-contact.delete';
  const P = C.preview();
  let division, c, scopeText;
  if (preset) {
    ({ division, contact: c } = preset);
    scopeText = await scopeName(b, division, c);
  } else {
    const loc = await locateContact(b, input || {}, kind);
    if (!loc.contact) return loc.out;
    ({ division, contact: c, scope: scopeText } = loc);
  }
  const pol = contactPolicy(b.authz, division);
  if (!pol.ok) return { refused: pol.reason, kind, division };
  const label = policy.divisionLabel(division);
  const record = contactName(c);
  const typed = C.typeable(record);
  const card = P.baseCard(b, { kind, division, title: `Delete a report contact · ${label}`, record, summary: scopeText });
  card.blocks.push({ heading: 'Contact', rows: contactRows(P, c, scopeText) });
  const sched = c.auto_add === false ? 0 : await contactSchedules(b, division);
  P.section(card, 'afterwards', 'Afterwards', [
    'The Email Report dialog stops offering them; reports already sent stay as they are',
    sched ? `The ${schedulesWord(sched)} in ${label} that email each job's saved contacts stop emailing them` : null,
    'No Undo from chat: to have them emailed again, save the contact again in Custom Reporting',
  ]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  return {
    kind, verb: 'delete', division, record, card,
    items: [{ kind, division, recordId: String(c.id), basePrint: contactPrint(c), before: C.clone(c), after: null,
      request: { call: { handler: 'report-contacts', method: 'DELETE', query: { division, id: String(c.id) }, body: {} }, confirmText: typed } }],
  };
}

async function storedContact(sql, row, id) {
  return rowsOf(await sql`SELECT * FROM report_contacts WHERE company_code = ${row.company_code} AND division = ${row.division} AND id = ${Number(id)}`)[0] || null;
}

const contactPost = {
  async preflight(ctx, row, item) {
    const all = await readContacts(ctx, row.division);
    if (all.error) return all;
    const scope = item.request.scope || {};
    const email = lower(item.request.call.body.email);
    if (all.list.some(c => sameScope(Object.assign({}, scope, { client_key: scope.client_name }), c) && lower(c.email) === email)) {
      return { stale: true, why: `${email} is already a saved contact there. Nothing was saved.` };
    }
    return { ok: true, current: null };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if ((a.status === 201 || a.status === 200) && a.body && a.body.contact) {
      const c = a.body.contact;
      return { outcome: 'landed', answer: a, after: Object.assign({}, c), afterPrint: contactPrint(c),
        message: `${row.kind === 'report-contact.restore' ? 'Saved again' : 'Saved'} the report contact ${contactName(c)} in ${policy.divisionLabel(row.division)}.` };
    }
    if (a.status === 409) return { outcome: 'refused', answer: a, message: `${item.request.call.body.email} is already a saved contact there. Nothing was saved.` };
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const at = await firstConfirmed(sql, row);
    if (!at) return { landed: false };
    const body = item.request.call.body;
    const scope = item.request.scope || {};
    const c = rowsOf(await sql`
      SELECT * FROM report_contacts WHERE company_code = ${row.company_code} AND division = ${row.division} AND deleted_at IS NULL
        AND lower(email) = ${lower(body.email)} AND created_by_username = ${row.username} AND created_at >= ${at}::timestamptz
        AND COALESCE(project_id, '') = ${scope.project_id ? String(scope.project_id) : ''}
        AND COALESCE(client_key, '') = ${scope.project_id ? '' : require('../../report-contacts').clientKeyOf(txt(scope.client_name))}
      ORDER BY id ASC LIMIT 1`)[0];
    if (!c) return { landed: false };
    const shaped = Object.assign({}, c, { id: Number(c.id) });
    return { landed: true, after: shaped, afterPrint: contactPrint(shaped), message: `Saved the report contact ${contactName(c)} in ${policy.divisionLabel(row.division)}.` };
  },
};

async function contactPre(ctx, row, item) {
  const all = await readContacts(ctx, row.division);
  if (all.error) return all;
  const c = all.list.find(x => String(x.id) === String(item.record_id));
  if (!c) return { gone: true };
  if (contactPrint(c) !== item.base_print) return { stale: true };
  return { ok: true, current: c };
}

const contactRun = {
  'report-contact.create': contactPost,
  'report-contact.restore': contactPost,
  'report-contact.edit': {
    preflight: contactPre,
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.contact) {
        return { outcome: 'landed', answer: a, after: Object.assign({}, item.after), afterPrint: contactPrint(a.body.contact),
          message: `Changed the report contact ${contactName(a.body.contact)} in ${policy.divisionLabel(row.division)}.` };
      }
      if (a.status === 404) return { outcome: 'gone', answer: a };
      if (a.status === 409) return { outcome: 'refused', answer: a, message: 'That email is already a saved contact there. Nothing was changed.' };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const c = await storedContact(sql, row, item.record_id);
      if (!c || c.deleted_at || txt(c.updated_by_username) !== txt(row.username)) return { landed: false };
      if (Object.keys(item.after || {}).some(k => txt(c[k]) !== txt(item.after[k]))) return { landed: false };
      const shaped = Object.assign({}, c, { id: Number(c.id) });
      return { landed: true, after: Object.assign({}, item.after), afterPrint: contactPrint(shaped), message: `Changed the report contact ${contactName(c)}.` };
    },
    goneMessage(row, item) { return `${(row.card && row.card.record) || 'The contact'} was deleted since. Nothing was changed.`; },
  },
  'report-contact.delete': {
    preflight: contactPre,
    async run(ctx, row, item) {
      const a = await C.runCall(ctx, item.request.call);
      if (a.status === 200 && a.body && a.body.ok) {
        return { outcome: 'landed', answer: a, after: null, afterPrint: null, message: `Deleted the report contact ${contactName(item.before)} from ${policy.divisionLabel(row.division)}.` };
      }
      if (a.status === 404) return { outcome: 'gone', answer: a };
      return C.failure(a);
    },
    async landed(sql, row, item) {
      const c = await storedContact(sql, row, item.record_id);
      if (!c || !c.deleted_at) return { landed: false };
      return { landed: true, after: null, afterPrint: null, message: `Deleted the report contact ${contactName(item.before)}.` };
    },
    goneMessage(row, item) { return `${contactName(item.before)} was already deleted. Nothing more was deleted.`; },
  },
};

// Only the delete is offered from chat (see TOOLS), and it has no Undo: its
// Undo would save a contact, who is then emailed. The other kinds are kept
// for the owner's decision on email, and are not registered (KINDS).
function contactInverse(key) {
  if (key === 'report-contact.create' || key === 'report-contact.restore') return 'report-contact.delete';
  if (key === 'report-contact.edit') return 'report-contact.edit';
  return null;
}

async function contactUndoCheck(ctx, row, item) {
  const rec = (row.card && row.card.record) || 'The contact';
  const all = await readContacts(ctx, row.division);
  if (all.error) return { reason: all.error, status: 503 };
  if (row.kind === 'report-contact.delete') {
    const b = item.before || {};
    if (all.list.some(c => sameScope(b, c) && lower(c.email) === lower(b.email))) return { reason: `${rec} is saved there again, so there is nothing to undo.` };
    return { ok: true, current: b };
  }
  const id = row.kind === 'report-contact.edit' ? item.record_id : item.after && item.after.id;
  const c = all.list.find(x => String(x.id) === String(id));
  if (!c) return { reason: `${rec} is not saved there any more, so there is nothing to undo.` };
  if (contactPrint(c) !== item.after_print) return { reason: `${rec} changed since, so Undo is no longer offered.` };
  return { ok: true, current: c };
}

function contactUndo(b, row, item, check) {
  const inv = contactInverse(row.kind);
  if (inv === 'report-contact.delete') return buildContactDelete(b, null, { division: row.division, contact: check.current });
  if (inv === 'report-contact.restore') return buildContactCreate(b, null, { division: row.division, contact: check.current, restore: true });
  return buildContactEdit(b, null, { division: row.division, contact: check.current, want: Object.assign({}, item.before) });
}

// ── Branding ────────────────────────────────────────────────────────────────

async function readBranding(ctx) {
  const r = await invoke('company/branding', { method: 'GET', query: {}, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !r.body.ok) return { error: C.answerWords(r.body, 'The branding could not be read.'), status: r.status };
  const v = r.body.branding || {};
  const out = { updated_at: iso(v.updated_at) };
  BRAND_KEYS.forEach(k => { out[k] = v[k] == null ? null : txt(v[k]); });
  return { branding: out };
}
const brandPrint = v => C.printOf(v ? Object.assign({ at: v.updated_at || null }, ...BRAND_KEYS.map(k => ({ [k]: v[k] == null ? null : v[k] }))) : null);

async function buildBranding(b, input, preset) {
  const kind = 'branding.edit';
  const P = C.preview();
  const pol = brandingPolicy(b.authz, COMPANY);
  if (!pol.ok) return { refused: pol.reason, kind, division: COMPANY };
  const cur = await readBranding(b.ctx);
  if (cur.error) return { error: cur.error };
  const now = cur.branding;
  const readField = require('../../../company/branding')._internals.readField;
  const body = {};
  if (preset) Object.assign(body, preset.want);
  else {
    const clear = new Set(Array.isArray(input && input.clear) ? input.clear : []);
    for (const k of BRAND_KEYS) {
      if (clear.has(k)) { body[k] = null; continue; }
      const raw = txt(input && input[k]).trim();
      if (!raw) continue;
      if (!b.inTyped(raw)) return { error: `Use the user's own words for the ${BRAND_LABEL[k].toLowerCase()}: "${raw.slice(0, 60)}" is not in what they typed.` };
      const f = readField(k, raw);
      if (f.error) return { error: `${f.error}. Nothing was prepared.` };
      body[k] = f.value;
    }
  }
  for (const k of Object.keys(body)) if (txt(body[k]) === txt(now[k])) delete body[k];
  if (!Object.keys(body).length) return { error: 'The branding already reads that way. Nothing was prepared.' };
  const card = P.baseCard(b, { kind, division: COMPANY, title: 'Change the report branding', record: 'Report branding',
    summary: Object.keys(body).map(k => BRAND_LABEL[k]).join(', ') });
  card.blocks.push({ heading: 'Report branding', rows: Object.keys(body).map(k => P.row(k, BRAND_LABEL[k], txt(body[k]) || 'None', { before: txt(now[k]) || 'None' })) });
  P.section(card, 'afterwards', 'Afterwards', [
    'Custom reports, Auto Reports and report emails use it from the next one made; the logo stays as it is',
    'Undo (company admins, for 24 hours while no one changes it) puts these back',
  ]);
  card.notes.push('A Branding tab already open on another screen still holds the old text: read it again there before saving.');
  const before = {};
  Object.keys(body).forEach(k => { before[k] = now[k]; });
  return {
    kind, verb: 'edit', division: COMPANY, record: 'Report branding', card,
    items: [{ kind, division: COMPANY, recordId: 'branding', basePrint: brandPrint(now), before, after: Object.assign({}, body),
      request: { call: { handler: 'company/branding', method: 'PUT', query: {}, body } } }],
  };
}

const brandingRun = {
  async preflight(ctx, row, item) {
    const cur = await readBranding(ctx);
    if (cur.error) return cur;
    if (brandPrint(cur.branding) !== item.base_print) return { stale: true, why: 'The report branding changed since this card was made. Nothing was changed.' };
    return { ok: true, current: cur.branding };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (a.status === 200 && a.body && a.body.ok) {
      const v = a.body.branding || {};
      const after = { updated_at: iso(v.updated_at) };
      BRAND_KEYS.forEach(k => { after[k] = v[k] == null ? null : txt(v[k]); });
      return { outcome: 'landed', answer: { status: a.status, body: { ok: true } }, after: Object.assign({}, item.after), afterPrint: brandPrint(after),
        message: `Changed the report branding (${Object.keys(item.after).map(k => BRAND_LABEL[k].toLowerCase()).join(', ')}).` };
    }
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const r = rowsOf(await sql`SELECT * FROM company_branding WHERE company_code = ${row.company_code} AND division = ''`)[0];
    if (!r || txt(r.updated_by_username) !== txt(row.username) || Object.keys(item.after || {}).some(k => txt(r[k]) !== txt(item.after[k]))) return { landed: false };
    return { landed: true, after: Object.assign({}, item.after), afterPrint: null, message: 'Changed the report branding.' };
  },
};

async function brandingUndoCheck(ctx, row, item) {
  const cur = await readBranding(ctx);
  if (cur.error) return { reason: cur.error, status: 503 };
  if (brandPrint(cur.branding) !== item.after_print) return { reason: 'The report branding changed since, so Undo is no longer offered.' };
  return { ok: true, current: cur.branding };
}

function brandingUndo(b, row, item) {
  return buildBranding(b, null, { want: Object.assign({}, item.before) });
}

// ── docs8 B: the report logo, from a chat file ──────────────────────────────
//
//   branding.logo   PUT /api/company/branding  { logo: { base64, mime } }  (the
//                   text fields kept; Undo puts back the previous logo or none)
//
// Company admins only (brandingPolicy: stricter than the handler, which lets
// any division admin in). The image is read from the library as the asker
// and checked with the handler's own rules (readLogo: PNG or JPEG, 200 KB,
// 1200 x 600) and its words; it goes on customer reports and their emails,
// so a library file narrower than everyone needs its owner and a tick box.

const LOGO_KIND = 'branding.logo';
const crypto = require('crypto');
const logoSha = b64 => (b64 ? crypto.createHash('sha256').update(String(b64)).digest('hex') : null);
const logoText = l => (l ? `${l.mime === 'image/png' ? 'PNG' : 'JPEG'}, ${l.width}\u00d7${l.height} pixels` : 'None');

// Its tool, kind and builder are LOGO's (below), which kinds/index.js adds
// after every other module's, so the families before it keep their order.
const LOGO_TOOLS = [{
  name: 'propose_branding_logo', kind: LOGO_KIND, family: 'places', verb: 'edit', danger: false, ledger: 'only:owner', home: COMPANY, places: true,
  description: 'Prepare making ONE image the company\'s report logo (on custom reports, Auto Reports and their emails), for the user to confirm: a PNG or JPEG attached to this message or an earlier one, or a library image they can read. Company admins only. Nothing changes until they press Confirm on the card.',
  schema: () => ({ type: 'object', additionalProperties: false, properties: { file: require('./library').FILE_ONE_REF }, required: ['file'] }),
}];

/** The logo now, as the page's own GET gives it, with when the branding last changed. */
async function readLogoNow(ctx) {
  const r = await invoke('company/branding', { method: 'GET', query: {}, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !r.body.ok) return { error: C.answerWords(r.body, 'The branding could not be read.'), status: r.status };
  const v = r.body.branding || {};
  const l = v.logo && v.logo.base64 ? { mime: txt(v.logo.mime), base64: txt(v.logo.base64), width: Number(v.logo.width) || 0, height: Number(v.logo.height) || 0 } : null;
  return { at: iso(v.updated_at), logo: l };
}
// The card's own print: when the branding last changed, and the logo's bytes.
const logoPrint = v => C.printOf(v ? { at: v.at || null, logoSha: v.logo ? logoSha(v.logo.base64) : null, mime: v.logo ? v.logo.mime : null } : null);

/** The image a library file holds, checked as the handler checks a logo: { value } | { refused }. */
async function logoFromFile(sql, authz, src) {
  const F = require('../files');
  const why = F.fileProblem(src);
  if (why && why !== F.SAYS.type && why !== F.SAYS.md) return { refused: why };
  let buf;
  try { buf = await F.readBytes(sql, authz, src.meta.id, Number(src.meta.partCount) || 1); } catch { return { refused: F.NO_SUCH_FILE }; }
  if (src.meta.sha256 && crypto.createHash('sha256').update(buf).digest('hex') !== src.meta.sha256) {
    return { refused: 'That file changed while it was being read. Ask again.' };
  }
  const mime = txt(src.meta.contentType).split(';')[0].trim().toLowerCase();
  const l = require('../../../company/branding')._internals.readLogo({ base64: buf.toString('base64'), mime });
  if (l.error) return { refused: l.error };
  return { value: l.value };
}

async function buildLogo(b, input, preset) {
  const kind = LOGO_KIND;
  const P = C.preview();
  const pol = brandingPolicy(b.authz, COMPANY);
  if (!pol.ok) return { refused: pol.reason, kind, division: COMPANY };
  const F = require('../files');
  let value = null;
  let file = null;
  let aud = { needsAck: false };
  let title = 'Report logo';
  if (preset) value = preset.logo || null;
  else {
    if (!require('../../mathis-library').hasLibrary(b.authz)) return { refused: 'Your login has no Mathis library.', kind, division: COMPANY };
    const one = await F.placeSource(b, (input || {}).file, kind, COMPANY);
    if (!one.src) return one;
    aud = F.placeAudience(b.authz, one.src, one.origin, 'logo');
    if (aud.refused) return { refused: aud.refused, kind, division: COMPANY };
    const got = await logoFromFile(b.sql, b.authz, one.src);
    if (got.refused) return { refused: got.refused, kind, division: COMPANY };
    value = got.value;
    title = txt(one.src.meta.title || one.src.meta.filename) || 'the image';
    file = { libraryId: Number(one.src.meta.id), sha256: one.src.meta.sha256, partCount: Number(one.src.meta.partCount) || 1, mime: value.mime };
  }
  const cur = await readLogoNow(b.ctx);
  if (cur.error) return { error: cur.error };
  if (logoSha(cur.logo && cur.logo.base64) === logoSha(value && value.base64)) {
    return { refused: value ? 'That image is already the report logo.' : 'The report has no logo now.', kind, division: COMPANY };
  }
  const card = P.baseCard(b, { kind, division: COMPANY, title: preset ? (value ? 'Put back the previous report logo' : 'Take the report logo off') : `Use ${title} as the report logo`,
    record: 'Report logo', summary: value ? logoText(value) : 'No logo' });
  const rows = [P.row('logo', 'Logo', value ? (preset ? `The previous logo (${logoText(value)})` : `${title} (${logoText(value)})`) : 'None', { before: cur.logo ? `The logo now (${logoText(cur.logo)})` : 'None' })];
  if (aud.sourceLine) rows.push(P.row('source', 'From', aud.sourceLine));
  card.blocks.push({ heading: 'Report branding', rows });
  P.section(card, 'afterwards', 'Afterwards', [
    value ? 'Custom reports, Auto Reports and report emails show it from the next one made; the branding text stays as it is'
      : 'Custom reports, Auto Reports and report emails have no logo from the next one made; the branding text stays as it is',
    cur.logo ? 'Undo (company admins, for 24 hours while no one changes the branding) puts the logo there now back'
      : 'Undo (company admins, for 24 hours while no one changes the branding) takes it off again',
  ]);
  card.notes.push('A Branding tab already open on another screen still holds the old logo: read it again there before saving.');
  if (aud.needsAck) card.ack = { key: 'audience', label: aud.ackText };
  // The library file's own title is for its asker only (logoViewFor).
  if (file) card._logoFile = { title, text: logoText(value) };
  return {
    kind, verb: 'edit', division: COMPANY, record: 'Report logo', card,
    items: [{ kind, division: COMPANY, recordId: 'branding', basePrint: logoPrint(cur),
      before: { logo: cur.logo }, after: { logoSha: logoSha(value && value.base64), mime: value ? value.mime : null },
      request: file ? { file, needsAck: Boolean(aud.needsAck) } : { logo: value } }],
  };
}

const logoRun = {
  async preflight(ctx, row, item) {
    const cur = await readLogoNow(ctx);
    if (cur.error) return cur;
    if (logoPrint(cur) !== item.base_print) return { stale: true, why: 'The report branding changed since this card was made. Nothing was changed.' };
    return { ok: true, current: cur };
  },
  async run(ctx, row, item) {
    const req = item.request || {};
    let logo = req.logo === undefined ? null : req.logo;
    if (req.file) {
      // The image read again as the confirming login, under the same rules.
      const F = require('../files');
      const src = await require('../../mathis-library').fileSource(ctx.sql, ctx.authz, req.file.libraryId);
      if (!src) return { outcome: 'refused', answer: { status: 404 }, message: `${F.NO_SUCH_FILE} Nothing was changed.` };
      const aud = F.placeAudience(ctx.authz, src, 'library', 'logo');
      if (aud.refused) return { outcome: 'refused', answer: { status: 403 }, message: aud.refused };
      if (aud.needsAck && !req.needsAck) return { outcome: 'stale', why: 'Who can read that library file changed since this card was made. Nothing was changed.' };
      const got = await logoFromFile(ctx.sql, ctx.authz, src);
      if (got.refused) return { outcome: 'refused', answer: { status: 400 }, message: got.refused };
      if (logoSha(got.value.base64) !== item.after.logoSha) return { outcome: 'stale', why: 'That image changed since this card was made. Nothing was changed.' };
      logo = { base64: got.value.base64, mime: got.value.mime };
    } else if (logo) logo = { base64: logo.base64, mime: logo.mime };
    const a = await C.runCall(ctx, { handler: 'company/branding', method: 'PUT', query: {}, body: { logo } });
    if (a.status === 200 && a.body && a.body.ok) {
      const v = a.body.branding || {};
      const after = { at: iso(v.updated_at), logo: v.logo && v.logo.base64 ? { mime: txt(v.logo.mime), base64: txt(v.logo.base64) } : null };
      return { outcome: 'landed', answer: { status: a.status, body: { ok: true } }, after: Object.assign({}, item.after), afterPrint: logoPrint(after),
        message: logo ? 'The report logo is changed.' : 'The report logo is taken off.' };
    }
    return C.failure(a);
  },
  async landed(sql, row, item) {
    const r = rowsOf(await sql`SELECT logo_base64, updated_by_username FROM company_branding WHERE company_code = ${row.company_code} AND division = ''`)[0];
    if (!r || txt(r.updated_by_username) !== txt(row.username) || logoSha(r.logo_base64) !== item.after.logoSha) return { landed: false };
    return { landed: true, after: Object.assign({}, item.after), afterPrint: null, message: item.after.logoSha ? 'The report logo is changed.' : 'The report logo is taken off.' };
  },
};

/**
 * The logo card for a reader other than its asker (the company change log):
 * the library file it came from is the asker's, so its title, and the typed
 * words that may name it, are said as "an image from <asker>'s Mathis
 * library" (as a file card is, files.js redactCard).
 */
function logoViewFor(card, row, authz) {
  if (!card || !row || !card._logoFile) return card;
  const own = authz && Number(authz.userId) === Number(row.user_id)
    && String(authz.companyCode || '').toUpperCase() === String(row.company_code || '').toUpperCase();
  if (own) return card;
  const from = `an image from ${txt(row.username) || 'its asker'}'s Mathis library`;
  const out = Object.assign({}, card, {
    title: `Use ${from} as the report logo`,
    request: `A report logo request from ${txt(row.username) || 'its asker'}`,
    notes: [], ack: null,
  });
  out.blocks = (card.blocks || []).map(bl => Object.assign({}, bl, { rows: (bl.rows || []).map(r => (r && r.key === 'logo'
    ? Object.assign({}, r, { after: `${from.charAt(0).toUpperCase()}${from.slice(1)} (${txt(card._logoFile.text)})` }) : r)) }));
  return out;
}

async function logoUndoCheck(ctx, row, item) {
  const cur = await readLogoNow(ctx);
  if (cur.error) return { reason: cur.error, status: 503 };
  if (logoPrint(cur) !== item.after_print) return { reason: 'The report branding changed since, so Undo is no longer offered.' };
  return { ok: true, current: cur };
}

function logoUndo(b, row, item) {
  return buildLogo(b, null, { logo: (item.before && item.before.logo) || null });
}

// ── The registry entries ────────────────────────────────────────────────────

const noUndoCheck = () => ({ reason: 'No Undo for this change.' });
const noUndoCard = () => ({ error: 'No Undo for this change.' });

const REPORT_SEES = { rows: ['name', 'source', 'visibility', 'description', 'owner', 'sections', 'safe', 'deleted', 'report', 'frequency', 'next', 'recipients'],
  sections: ['afterwards'] };
const REPORT_FIELDS = C.cardFields({ level1: REPORT_SEES, level2: REPORT_SEES, level3: REPORT_SEES, admin: REPORT_SEES, platform: REPORT_SEES });
const CONTACT_SEES = { rows: ['scope', 'name', 'title', 'organization', 'email', 'phone', 'role', 'auto_add'], sections: ['afterwards'] };
const CONTACT_FIELDS_TIERS = C.cardFields({ level1: CONTACT_SEES, level2: CONTACT_SEES, level3: CONTACT_SEES, admin: CONTACT_SEES, platform: CONTACT_SEES });
const AUTO_SEES = { rows: ['report', 'division', 'job', 'frequency', 'next', 'recipients', 'state'], sections: ['afterwards'] };
const AUTO_FIELDS = C.cardFields({ admin: AUTO_SEES, platform: AUTO_SEES });
const BRAND_SEES = { rows: BRAND_KEYS.slice(), sections: ['afterwards'] };
const BRAND_FIELDS = C.cardFields({ admin: BRAND_SEES, platform: BRAND_SEES });

function spec(key, o) {
  return Object.assign({
    key, family: o.family, records: o.records, verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: o.policy, cardTier: o.cardTier, cardFields: o.fields,
    inverse: item => o.inverse(key, item),
    noUndoAtLevel: o.noUndoAtLevel || (() => 'Undo is not available at your level.'),
    noUndoNote: o.noUndoNote || null,
    readerSees: o.readerSees || null,
    confirmText: o.danger ? o.confirmText : null,
    touched: o.touched,
    undoCheck: o.undoCheck || noUndoCheck, buildUndo: o.buildUndo || noUndoCard,
  }, o.run);
  // cardTier undefined: the division tier (kinds/index.js tierFor).
}

const reportTouched = (row, item, after) => ({ kind: 'custom-report', divisions: [row.division],
  ids: [String((after && after.id) || (item.after && item.after.id) || item.record_id)].filter(x => x && x !== 'new' && x !== 'undefined') });
const contactTouched = (row, item, after) => ({ kind: 'report-contact', divisions: [row.division],
  ids: [String((after && after.id) || (item.after && item.after.id) || item.record_id)].filter(x => x && x !== 'new' && x !== 'undefined') });
const autoTouched = (row, item) => ({ kind: 'auto-report', divisions: [COMPANY], ids: [String(item.record_id)] });
const brandingTouched = () => ({ kind: 'branding', divisions: [COMPANY], ids: [] });
const reportUndoLevel = () => 'Undo is not available at your level. It can be changed in Custom Reporting by whoever may change the report.';

const KINDS = {};
for (const [key, o] of Object.entries({
  'custom-report.create': { verb: 'create', tool: 'propose_custom_report_copy' },
  'custom-report.edit': { verb: 'edit', tool: 'propose_custom_report_change' },
  'custom-report.delete': { verb: 'delete', danger: true, tool: 'propose_custom_report_delete' },
  'custom-report.restore': { verb: 'restore', tool: 'propose_custom_report_restore' },
})) {
  KINDS[key] = spec(key, Object.assign({ family: 'report', records: 'custom-report', policy: analyticsPolicy, cardTier: analyticsTier, fields: REPORT_FIELDS,
    inverse: reportInverse, confirmText: rec => txt(rec && (rec.name || rec)), touched: reportTouched, undoCheck: reportUndoCheck, buildUndo: reportUndo,
    noUndoAtLevel: reportUndoLevel, noUndoNote: () => 'No Undo from chat: you no longer see it. Its owner can share it again in Custom Reporting.',
    readerSees: reportReaderSees, run: reportRun[key] }, o));
}
KINDS['custom-schedule.delete'] = spec('custom-schedule.delete', { family: 'report', records: 'custom-report', verb: 'delete', danger: true,
  tool: 'propose_custom_schedule_delete', policy: schedulePolicy, cardTier: analyticsTier, fields: REPORT_FIELDS, inverse: () => null,
  confirmText: rec => scheduleTyped(txt(rec && (rec.report_name || rec))), touched: reportTouched, run: scheduleRun });
KINDS['autoreport.schedule.toggle'] = spec('autoreport.schedule.toggle', { family: 'report', records: 'auto-report', verb: 'edit',
  tool: 'propose_auto_report_off', policy: autoPolicy, fields: AUTO_FIELDS, inverse: () => null, touched: autoTouched, readerSees: autoReaderSees,
  run: autoRun['autoreport.schedule.toggle'] });
KINDS['autoreport.schedule.delete'] = spec('autoreport.schedule.delete', { family: 'report', records: 'auto-report', verb: 'delete', danger: true,
  tool: 'propose_auto_report_delete', policy: autoPolicy, fields: AUTO_FIELDS, inverse: () => null, confirmText: rec => scheduleTyped(txt(rec && (rec.name || rec))),
  touched: autoTouched, readerSees: autoReaderSees, run: autoRun['autoreport.schedule.delete'] });
// Report contacts: the delete alone from chat (see TOOLS).
for (const [key, o] of Object.entries({
  'report-contact.delete': { verb: 'delete', danger: true, tool: 'propose_report_contact_delete',
    noUndoNote: () => 'No Undo from chat: to have them emailed again, save the contact again in Custom Reporting.' },
})) {
  KINDS[key] = spec(key, Object.assign({ family: 'report-contact', records: 'report-contact', policy: contactPolicy, cardTier: analyticsTier, fields: CONTACT_FIELDS_TIERS,
    inverse: contactInverse, confirmText: rec => txt(rec && (rec.name || rec.email || rec)), touched: contactTouched,
    undoCheck: contactUndoCheck, buildUndo: contactUndo,
    noUndoAtLevel: () => 'Undo is not available at your level. Admin, level 3 and level 2 users can change saved contacts in Custom Reporting.', run: contactRun[key] }, o));
}
KINDS['branding.edit'] = spec('branding.edit', { family: 'report', records: 'branding', verb: 'edit', tool: 'propose_branding_change',
  policy: brandingPolicy, fields: BRAND_FIELDS, inverse: () => 'branding.edit', touched: brandingTouched,
  undoCheck: brandingUndoCheck, buildUndo: brandingUndo, noUndoAtLevel: () => 'Undo is not available at your level. A company admin can change the branding in Manage System.',
  run: brandingRun });
// docs8 B: the report logo from a chat file (a place: offered by placeToolsFor only).
const LOGO_SEES = { rows: ['logo', 'source'], sections: ['afterwards'] };
const LOGO_KINDS = {};
LOGO_KINDS[LOGO_KIND] = spec(LOGO_KIND, { family: 'places', records: 'branding', verb: 'edit', tool: 'propose_branding_logo',
  policy: brandingPolicy, fields: C.cardFields({ admin: LOGO_SEES, platform: LOGO_SEES }), inverse: () => LOGO_KIND, touched: brandingTouched,
  undoCheck: logoUndoCheck, buildUndo: logoUndo, noUndoAtLevel: () => 'Undo is not available at your level. A company admin can change the logo in Manage System.',
  run: logoRun });
LOGO_KINDS[LOGO_KIND].viewFor = logoViewFor;

const BUILDERS = {
  propose_custom_report_copy: buildReportCopy,
  propose_custom_report_change: buildReportEdit,
  propose_custom_report_delete: buildReportDelete,
  propose_custom_report_restore: buildReportRestore,
  propose_custom_schedule_delete: buildScheduleDelete,
  propose_auto_report_off: buildAutoOff,
  propose_auto_report_delete: buildAutoDelete,
  propose_report_contact_delete: buildContactDelete,
  propose_branding_change: buildBranding,
};
// docs8 B: the report logo's tool, kind and builder (kinds/index.js adds them last).
const LOGO = { TOOLS: LOGO_TOOLS, KINDS: LOGO_KINDS, BUILDERS: { propose_branding_logo: buildLogo } };

module.exports = { CR_DIVISIONS, TOOLS, KINDS, BUILDERS, LOGO, gateRecords, analyticsPolicy, schedulePolicy, contactPolicy, autoPolicy, brandingPolicy, analyticsTier, canShare,
  _test: { logoPrint, logoSha, logoViewFor, reportPrint, contactPrint, brandPrint, schedulePrint, autoPrint, autoName, autoLabel, freqText, copyName, recipientsText, internal, scheduleOpen } };
