'use strict';
/**
 * The CRM (PR 5, G7): a division's CRM records and Turf's CRM pick lists,
 * changed one record at a time through the pages' own endpoint, POST
 * /api/data/<key> (api/lib/list-entries.js), as the confirming login:
 *
 *   crm.person.add / .edit / .delete / .restore        a contact (People tab)
 *   crm.company.add / .edit / .delete / .restore       a company or school
 *   crm.opportunity.add / .edit / .delete / .restore   an opportunity
 *   crm.field.add / .edit / .delete / .restore         a field (Turf's Fields list)
 *   crm.list.add / .delete / .restore                  a value of one of Turf's
 *                                                      CRM pick lists (fct_lists)
 *   (family 'crm')
 *
 * Every write is one operation with `atomic: true` and a `rid` naming the card
 * (mathis.<card id>; .item.<seq> for a card of several records, .back.<seq>
 * for a put-back), so a re-sent request is answered from its receipt and
 * nothing is applied twice. A record's id is made here, in the page's uid()
 * form, when the card is made: a re-sent add is the same add. A `set` carries
 * the values it changes as read (`expect`); a `remove` the whole record as
 * read, so a colleague's change in between answers Conflict.
 *
 * A Turf opportunity's Stage or Status move also adds the Status Changes
 * log's entry the page writes (tracker.html logCrmStatusChange) in a second
 * request; its failure is a line on the done card, never hidden. Paving
 * keeps no such log.
 *
 * Who: Turf Management and Paving, at sales, level 3, admin and platform, as
 * the CRM tab is shown (planning.js crmTierIn) and the endpoint allows
 * (LIST_LEVELS 'CRM', 'CRM pick lists'). The Fields list and the pick lists
 * are Turf's only. Kiewit Pinetree and Kiewit Mansio have no CRM. A card
 * shows the record's fields as the CRM tab does, to sales, level 3 and admin
 * alike (D4); level 1 and 2 are refused and see nothing of a card.
 *
 * Not from chat (section 4): the CSV imports and Replace all, a pick list
 * value's rename (it rewrites records across four keys), touches and the
 * status log's own entries, Lucius's scans.
 */

const crypto = require('crypto');
const policy = require('../policy');
const R = require('../resolve');
const JV = require('../../job-version');
const LE = require('../../list-entries');
const C = require('./common');

const { txt } = C;
// Required when first asked (it reads the data engine, which the registry
// does not need at load).
const planning = () => require('../../mathis-data/planning');

const CRM_DIVISIONS = ['turf', 'paving'];
const NO_CRM_DIVISIONS = ['kiewit', 'mansio'];
const KEYS = {
  turf: { person: 'fct_crm_people', company: 'fct_crm_companies', opportunity: 'fct_crm_opportunities', field: 'fct_crm_fields' },
  paving: { person: 'fct_paving_crm_people', company: 'fct_paving_crm_companies', opportunity: 'fct_paving_crm_opportunities' },
};
const STATUS_LOG_KEY = 'fct_crm_status_log';
const LISTS_KEY = 'fct_lists';
const TYPES = ['person', 'company', 'opportunity', 'field'];
const TAB = { person: 'People', company: 'Companies', school: 'Schools', opportunity: 'Opportunities', field: 'Fields' };
const ONE = { person: 'contact', company: 'company', school: 'school', opportunity: 'opportunity', field: 'field' };
const WORD = { person: 'PERSON', company: 'COMPANY', school: 'COMPANY', opportunity: 'OPPORTUNITY', field: 'FIELD' };
const CRM_LIST_NAMES = Object.keys(LE.CRM_LISTS);
const LIST_LABEL = {
  crm_contact_types: 'Contact Type', crm_org_types: 'Organisation Type', crm_field_types: 'Field Type',
  crm_turf_products: 'Turf Product', crm_sources: 'Opportunity Source', crm_loss_reasons: 'Loss Reason',
  crm_lead_contacts: 'Lead Contact',
};
// Which CRM fields each list feeds (tracker.html _CRM_LIST_USAGE).
const LIST_USAGE = {
  crm_contact_types: [['person', 'contact_type']],
  crm_org_types: [['company', 'contact_type']],
  crm_field_types: [['company', 'field_type'], ['field', 'field_type']],
  crm_turf_products: [['person', 'turf_product'], ['company', 'turf_product'], ['field', 'turf_product'], ['opportunity', 'turf_product']],
  crm_sources: [['opportunity', 'source']],
  crm_loss_reasons: [['opportunity', 'loss_reason']],
  crm_lead_contacts: [['person', 'lead_contact'], ['company', 'lead_contact'], ['opportunity', 'lead_contact']],
};
const ELSEWHERE = 'The CRM is kept for Turf Management and Paving only.';
const NO_FIELDS = 'The Fields list is kept in Turf Management\'s CRM only: Paving\'s CRM has none.';
const NO_LISTS = 'The CRM\'s pick lists are Turf Management\'s only: Paving\'s CRM types its values in.';
const CLEAR_WORDS = /\b(?:clear|clears|clearing|blank|empty|erase|remove|delete|take\s+(?:off|out)|no\s+longer|unset)\b/i;
const SCHOOL_RE = /school|college|universit|academy|\bhs\b/i;   // tracker.html _CRM_SCHOOL_TYPE_RE

// The CRM tab's fixed choices (tracker.html and paving.html).
const OPTS = {
  tag: ['Hot', 'Followup', 'Soon', 'Upsale', 'Cold', 'Warm'],
  stage: ['Prospecting', 'Qualification', 'Proposal', 'Negotiation', 'Closed Won', 'Closed Lost'],
  status: ['Open', 'Won', 'Lost', 'On Hold'],
  priority: ['Low', 'Medium', 'High', 'Critical'],
  sector: ['Public', 'Private'],
  territory: ['Inside', 'On/near boundary'],
};
const STATES = ['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN',
  'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY'];

/**
 * Each field as the CRM tab shows it: its label, and what it takes. `list`
 * is the Turf pick list behind it (Paving types the same field in), `opts`
 * a fixed choice, `num` a figure (stored as text, as the page's inputs do).
 */
const DEF = {
  tag: { label: 'Tag', opts: 'tag' },
  lead_contact: { label: 'Lead Contact', list: 'crm_lead_contacts' },
  name: { label: 'Name' },
  company: { label: 'Company' },
  work_email: { label: 'Work Email' },
  title: { label: 'Title' },
  contact_type: { label: 'Contact Type' },
  work_phone: { label: 'Work Phone' },
  work_website: { label: 'Work Website' },
  email_domain: { label: 'Email Domain' },
  address: { label: 'Address' },
  city: { label: 'City' },
  county: { label: 'County' },
  state: { label: 'State', state: true },
  zip: { label: 'Zip' },
  linkedin: { label: 'LinkedIn' },
  personal_interest: { label: 'Personal Interest' },
  turf_product: { label: 'Turf Product', list: 'crm_turf_products' },
  description: { label: 'Description' },
  company_name: { label: 'Company Name' },
  field_type: { label: 'Field Type', list: 'crm_field_types' },
  field_size: { label: 'Field Size' },
  sector: { label: 'Public / Private', opts: 'sector', school: true },
  athletics_level: { label: 'Athletics', school: true },
  enrollment: { label: 'Enrollment', num: true, school: true },
  territory: { label: 'Territory', opts: 'territory', school: true },
  miles_to_line: { label: 'Mi to Line', num: true, school: true },
  athletics_url: { label: 'Athletics Page', school: true },
  notes: { label: 'Notes' },
  nces_id: { label: 'NCES ID', school: true },
  stage: { label: 'Stage', opts: 'stage' },
  value: { label: 'Value', num: true, money: true },
  close_date: { label: 'Close Date', date: true },
  win_pct: { label: 'Win %', num: true, pct: true },
  status: { label: 'Status', opts: 'status' },
  loss_reason: { label: 'Loss Reason', list: 'crm_loss_reasons' },
  priority: { label: 'Priority', opts: 'priority' },
  source: { label: 'Source', list: 'crm_sources' },
  field_name: { label: 'Field Name' },
  installed_year: { label: 'Installed', num: true, year: true },
};
// What each tab shows, per division (the columns, in their order).
const COLUMNS = {
  turf: {
    person: ['tag', 'lead_contact', 'name', 'company', 'work_email', 'title', 'contact_type', 'work_phone', 'work_website', 'address',
      'city', 'state', 'zip', 'linkedin', 'personal_interest', 'turf_product', 'description'],
    // The Companies tab's columns, then the Schools tab's own (a school is a
    // company whose type names one, and a change of type moves it between them).
    company: ['tag', 'lead_contact', 'company_name', 'contact_type', 'work_phone', 'email_domain', 'work_website', 'address', 'city',
      'county', 'state', 'zip', 'field_type', 'field_size', 'personal_interest', 'turf_product', 'sector', 'athletics_level', 'enrollment',
      'territory', 'miles_to_line', 'athletics_url', 'notes', 'nces_id'],
    opportunity: ['tag', 'lead_contact', 'name', 'company', 'stage', 'value', 'close_date', 'win_pct', 'status', 'loss_reason', 'priority',
      'source', 'personal_interest', 'turf_product', 'description'],
    field: ['company_name', 'field_name', 'field_type', 'field_size', 'installed_year', 'turf_product', 'notes'],
  },
  paving: {
    person: ['tag', 'name', 'company', 'work_email', 'title', 'contact_type', 'work_phone', 'work_website', 'address', 'city', 'state',
      'zip', 'linkedin', 'description'],
    company: ['tag', 'company_name', 'contact_type', 'work_phone', 'email_domain', 'work_website', 'address', 'city', 'state', 'zip',
      'field_type', 'field_size'],
    opportunity: ['tag', 'name', 'company', 'stage', 'value', 'close_date', 'win_pct', 'status', 'loss_reason', 'priority', 'source',
      'description'],
  },
};
// The field that names a record of each type.
const NAME_FIELD = { person: 'name', company: 'company_name', opportunity: 'name', field: 'field_name' };
// A new record as the page's own add makes it, every field blank.
const BLANK = {
  turf: {
    person: () => ({ tag: '', lead_contact: '', name: '', company: '', work_email: '', title: '', contact_type: '', work_phone: '',
      work_website: '', address: '', city: '', state: '', zip: '', linkedin: '', personal_interest: '', turf_product: '', description: '' }),
    company: () => ({ tag: '', lead_contact: '', company_name: '', contact_type: '', work_phone: '', email_domain: '', work_website: '',
      address: '', city: '', state: '', zip: '', field_type: '', field_size: '', personal_interest: '', turf_product: '' }),
    school: () => ({ tag: '', lead_contact: '', company_name: '', contact_type: 'High School', sector: '', athletics_level: '', enrollment: '',
      territory: '', miles_to_line: '', work_phone: '', email_domain: '', work_website: '', athletics_url: '', address: '', city: '',
      county: '', state: '', zip: '', field_type: '', field_size: '', personal_interest: '', turf_product: '', notes: '', nces_id: '' }),
    opportunity: () => ({ tag: '', lead_contact: '', name: '', company: '', stage: '', value: '', close_date: '', win_pct: '', status: '',
      loss_reason: '', priority: '', source: '', personal_interest: '', turf_product: '', description: '' }),
    field: () => ({ company_id: '', company_name: '', field_name: '', field_type: '', field_size: '', installed_year: '', turf_product: '',
      notes: '', osm_id: '', osm_lat: null, osm_lng: null }),
  },
  paving: {
    person: () => ({ tag: '', name: '', company: '', work_email: '', title: '', contact_type: '', work_phone: '', work_website: '',
      address: '', city: '', state: '', zip: '', linkedin: '', description: '' }),
    company: () => ({ tag: '', company_name: '', contact_type: '', work_phone: '', email_domain: '', work_website: '', address: '',
      city: '', state: '', zip: '', field_type: '', field_size: '' }),
    opportunity: () => ({ tag: '', name: '', company: '', stage: '', value: '', close_date: '', win_pct: '', status: '', loss_reason: '',
      priority: '', source: '', description: '' }),
  },
};
// The fields a model may give (add's fields, a change's set and clear).
const SETTABLE = [...new Set(Object.values(COLUMNS).flatMap(d => Object.values(d).flat()).concat(['company']))]
  .filter(f => f !== 'company_name' && f !== 'field_name' && f !== 'name');

/** A record id in the page's uid() form: the time and random letters, base 36. */
function uid() {
  return Date.now().toString(36) + BigInt('0x' + crypto.randomBytes(8).toString('hex')).toString(36).slice(0, 11);
}

// ── Tools ───────────────────────────────────────────────────────────────────

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const NUM = description => ({ type: ['number', 'string'], maxLength: 20, description });
const DIVISION_PROP = S(40, 'Only when the user named a division: Turf Management or Paving.');
const TYPE_PROP = { type: 'string', enum: ['person', 'company', 'school', 'opportunity', 'field'],
  description: 'person (a contact on the People tab), company, school, opportunity, or field (a sports field on Turf\'s Fields list).' };
const FIELD_PROPS = {};
for (const f of SETTABLE) {
  const d = DEF[f] || { label: 'Company' };
  if (f === 'company') FIELD_PROPS[f] = S(160, 'A contact\'s or opportunity\'s company, as given; a field\'s company or school (one in the CRM).');
  else if (d.num) FIELD_PROPS[f] = NUM(`${d.label}, as given.`);
  else if (d.date) FIELD_PROPS[f] = S(10, `${d.label}: the date the user gave, YYYY-MM-DD.`);
  else if (d.opts) FIELD_PROPS[f] = S(40, `${d.label}: ${OPTS[d.opts].join(', ')}.`);
  else FIELD_PROPS[f] = S(f === 'notes' || f === 'description' ? 500 : 300, `${d.label}, as given.`);
}
const FIELDS_SCHEMA = { type: 'object', additionalProperties: false, properties: FIELD_PROPS };
const LIST_PROP = { type: 'string', enum: CRM_LIST_NAMES,
  description: 'The CRM pick list: crm_contact_types (a person\'s contact type), crm_org_types (a company\'s or school\'s type), crm_field_types, crm_turf_products, crm_sources (opportunity source), crm_loss_reasons, crm_lead_contacts.' };
const RECORD_HOMES = CRM_DIVISIONS.slice();

const TOOLS = [
  {
    name: 'propose_crm_record',
    kind: 'crm.person.add',
    family: 'crm',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    homes: RECORD_HOMES,
    description: 'Prepare a NEW record in a division\'s CRM (Turf Management or Paving) for the user to confirm: a contact (person), a company or school, an opportunity, or a field on Turf\'s Fields list, with the fields the user gave.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, type: TYPE_PROP, name: S(160, 'The new record\'s name, as given: the person\'s, company\'s or school\'s, the opportunity\'s, or the field\'s.'), fields: FIELDS_SCHEMA },
      required: ['type', 'name'],
    }),
  },
  {
    name: 'propose_crm_record_change',
    kind: 'crm.person.edit',
    family: 'crm',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    homes: RECORD_HOMES,
    description: 'Prepare a change to a record in a division\'s CRM (a contact, company or school, opportunity, or Turf field) for the user to confirm: fields set (set) or cleared (clear), or a new name (set.name). Several records of one type may take the same change on one card (records), e.g. five opportunities marked Lost.',
    oneDescription: 'Prepare a change to a record in a division\'s CRM (a contact, company or school, opportunity, or Turf field) for the user to confirm: fields set (set) or cleared (clear), or a new name (set.name).',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        division: DIVISION_PROP, type: TYPE_PROP,
        record: S(160, 'The record, as the user named it, or a choice\'s text from an earlier question.'),
        records: { type: 'array', maxItems: 25, items: S(160, 'One record, as named.'), description: 'Several records of the one type taking the same change (at most 25).' },
        set: { type: 'object', additionalProperties: false, properties: Object.assign({ name: S(160, 'Only when the user asked to rename the record: the new name.') }, FIELD_PROPS) },
        clear: { type: 'array', maxItems: 10, items: { type: 'string', enum: SETTABLE }, description: 'Fields the user asked to clear.' },
      },
      required: ['type', 'record'],
    }),
  },
  {
    name: 'propose_crm_record_delete',
    kind: 'crm.person.delete',
    family: 'crm',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    homes: RECORD_HOMES,
    description: 'Prepare a DELETE of one record from a division\'s CRM (a contact, company or school, opportunity, or Turf field). The user must type the record\'s name on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { division: DIVISION_PROP, type: TYPE_PROP, record: S(160, 'The record, as the user named it, or a choice\'s text from an earlier question.') },
      required: ['type', 'record'],
    }),
  },
  {
    name: 'propose_crm_list_value',
    kind: 'crm.list.add',
    family: 'crm',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    homes: ['turf'],
    description: 'Prepare a NEW value on one of Turf Management\'s CRM pick lists (contact types, organisation types, field types, turf products, opportunity sources, loss reasons, lead contacts) for the user to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { list: LIST_PROP, value: S(120, 'The new value, as given.') },
      required: ['list', 'value'],
    }),
  },
  {
    name: 'propose_crm_list_value_delete',
    kind: 'crm.list.delete',
    family: 'crm',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    homes: ['turf'],
    description: 'Prepare a DELETE of a value from one of Turf Management\'s CRM pick lists. Records holding it keep it, shown as off-list. The user must type the value on the card to confirm.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { list: LIST_PROP, value: S(120, 'The value, as the user named it, or a choice\'s text from an earlier question.') },
      required: ['list', 'value'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

/**
 * Who may change the CRM in `division`: sales, level 3, admin (the CRM tab
 * shows to them, crmTierIn) and platform; `scope` 'fields' and 'lists' are
 * Turf's only. Kiewit and Mansio have no CRM, for anyone.
 */
function crmPolicy(scope) {
  return function (authz, division) {
    if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
    if (NO_CRM_DIVISIONS.includes(division)) return { ok: false, tier: 'none', reason: LE.NO_CRM };
    if (!CRM_DIVISIONS.includes(division)) return { ok: false, tier: 'none', reason: ELSEWHERE };
    if (scope === 'fields' && division !== 'turf') return { ok: false, tier: 'none', reason: NO_FIELDS };
    if (scope === 'lists' && division !== 'turf') return { ok: false, tier: 'none', reason: NO_LISTS };
    if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
    const label = policy.divisionLabel(division);
    const l = policy.levelIn(authz, division);
    if (!l || l === 'no_access') return { ok: false, tier: 'none', reason: `You do not have access to ${label}.` };
    const what = scope === 'lists' ? 'The CRM\'s pick lists are' : 'The CRM is';
    if (!['sales', 'level3', 'admin'].includes(l) || !planning().crmTierIn(authz, division)) {
      return { ok: false, tier: l, reason: `${what} changed by sales, level 3 and admin only, so Mathis cannot change ${scope === 'lists' ? 'them' : 'it'} at your level in ${label}.` };
    }
    return { ok: true, tier: l };
  };
}
const recordPolicy = crmPolicy('records');
const fieldPolicy = crmPolicy('fields');
const listPolicy = crmPolicy('lists');
const policyOf = type => (type === 'field' ? fieldPolicy : recordPolicy);

// ── Reading ─────────────────────────────────────────────────────────────────

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const baseOf = t => (t === 'school' ? 'company' : t);
const isSchool = (d, rec) => d === 'turf' && isObj(rec) && SCHOOL_RE.test(txt(rec.contact_type));
const typeWord = (d, type, rec) => (type === 'company' && isSchool(d, rec) ? 'school' : type);

async function readKey(sql, co, key) {
  const r = await JV.readVersioned(sql, `${co}:${key}`);
  return { value: r.value, version: r.version };
}

/** A CRM key's records as stored, each with its id and position (only records with an id can be changed one at a time). */
function recordsOf(value) {
  const arr = Array.isArray(value) ? value : [];
  const out = [];
  arr.forEach((raw, i) => {
    if (!isObj(raw)) return;
    const id = LE.entryKey(LE.shapesFor('fct_crm_people').get(''), raw);
    if (!id) return;
    out.push({ raw, id, pos: i + 1 });
  });
  const n = new Map();
  for (const it of out) n.set(it.id, (n.get(it.id) || 0) + 1);
  for (const it of out) it.twice = n.get(it.id) > 1;
  return out;
}
const nameOf = (type, raw) => txt(isObj(raw) ? raw[NAME_FIELD[type]] : '').replace(/\s+/g, ' ').trim();
/** How a record is named (the CRM chains): its name; a contact with none, by its email. */
const shownName = (type, raw) => nameOf(type, raw) || (type === 'person' && isObj(raw) ? txt(raw.work_email).replace(/\s+/g, ' ').trim() : '');

/** One record as a card and a choice name it: its name (a contact's email), numbered where two share it, else its type word and position. */
function labelFor(type, items) {
  const count = new Map();
  for (const it of items) { const k = R.norm(shownName(type, it.raw)); if (k) count.set(k, (count.get(k) || 0) + 1); }
  return it => {
    const n = shownName(type, it.raw);
    if (!n) return `${WORD[type]} ${it.pos}`;
    return count.get(R.norm(n)) > 1 ? `${n} #${it.pos}` : n;
  };
}
/** What a delete card asks to be typed (the CRM chains): the name; a contact's email; else PERSON / COMPANY / … and its position. */
function typedOf(type, it) {
  const n = shownName(type, it.raw);
  return n ? C.typeable(n) : `${WORD[type]} ${it.pos}`;
}

/** The record's fields as its tab shows them (the print reads these, by id). */
function shownOf(d, type, raw) {
  const out = {};
  const cols = (COLUMNS[d] || {})[type] || [];
  for (const f of cols.concat(type === 'field' ? ['company_id'] : [])) out[f] = isObj(raw) && raw[f] != null ? raw[f] : '';
  return out;
}
/** F: the record's shown fields, by id. */
function printFor(key, d, type, id, raw, extra) {
  return C.printOf(Object.assign({ key, id, entry: raw ? shownOf(d, type, raw) : null }, extra || {}));
}
/** A delete's print: the record whole, as its remove expects it. */
const wholePrint = (key, id, raw) => C.printOf({ key, id, whole: raw });

// ── Card pieces ─────────────────────────────────────────────────────────────

function valueText(f, v) {
  if (v === undefined || v === null || v === '') return 'Blank';
  const d = DEF[f] || {};
  if (d.money) { const n = Number(String(v).replace(/[$,\s]/g, '')); return Number.isFinite(n) ? R.money(n) : txt(v); }
  if (d.pct) return `${txt(v)}%`;
  return txt(v).replace(/\s+/g, ' ').trim();
}
function labelOfField(d, type, rec, f) {
  if (type === 'field' && f === 'company_name') return 'Company';
  if (type === 'company' && isSchool(d, rec)) {
    if (f === 'company_name') return 'School';
    if (f === 'contact_type') return 'Type';
  }
  return (DEF[f] || {}).label || f;
}
const weighted = rec => {
  const v = Number(String(isObj(rec) ? rec.value : '').replace(/[$,\s]/g, ''));
  const w = Number(String(isObj(rec) ? rec.win_pct : '').replace(/[%\s]/g, ''));
  return isObj(rec) && txt(rec.value).trim() && txt(rec.win_pct).trim() && Number.isFinite(v) && Number.isFinite(w) ? v * w / 100 : null;
};

/** The rows that show a record whole: every field its tab shows that holds something (and an opportunity's weighted value). */
function recordRows(d, type, rec, o) {
  const P = C.preview();
  const rows = [];
  const nf = NAME_FIELD[type];
  for (const f of (COLUMNS[d] || {})[type] || []) {
    const v = isObj(rec) ? rec[f] : '';
    if (f !== nf && (v === undefined || v === null || v === '')) continue;
    if (DEF[f] && DEF[f].school && !isSchool(d, rec)) continue;
    rows.push(P.row(f, labelOfField(d, type, rec, f), f === nf ? (txt(v).trim() || 'Blank') : valueText(f, v), f === nf && o && o.badge ? { badge: o.badge } : {}));
  }
  if (type === 'opportunity' && weighted(rec) != null) rows.push(P.row('weighted_value', 'Weighted value', R.money(weighted(rec))));
  return rows;
}
/** A change: the record named, then each field it changes (before and after). */
function changeRows(d, type, it, set, label) {
  const P = C.preview();
  const after = Object.assign({}, it.raw, set);
  const nf = NAME_FIELD[type];
  const rows = [P.row(nf, labelOfField(d, type, it.raw, nf), label)];
  if (type === 'field' && txt(it.raw.company_name).trim() && !('company_name' in set)) rows.push(P.row('company_name', 'Company', txt(it.raw.company_name)));
  for (const f of Object.keys(set)) {
    if (f === 'company_id') continue;
    const row = P.row(f === nf ? `${nf}` : f, f === nf ? 'New name' : labelOfField(d, type, after, f), valueText(f, set[f]), { before: valueText(f, it.raw[f]) });
    if (f === nf) rows[0] = P.row(nf, labelOfField(d, type, it.raw, nf), set[f], { before: label });
    else rows.push(row);
  }
  if (type === 'opportunity' && ('value' in set || 'win_pct' in set)) {
    // The value the weighted value is taken from, when only the win % moves.
    if (!('value' in set) && txt(it.raw.value).trim()) rows.push(P.row('value', 'Value', valueText('value', it.raw.value)));
    const was = weighted(it.raw), now = weighted(after);
    rows.push(P.row('weighted_value', 'Weighted value', now == null ? 'Blank' : R.money(now), { before: was == null ? 'Blank' : R.money(was) }));
  }
  return rows;
}

const statusMoves = (d, type, before, set) => (d === 'turf' && type === 'opportunity' ? ['stage', 'status'] : [])
  .filter(f => f in set && txt(before && before[f]) !== txt(set[f]))
  .map(f => ({ field: f, from: txt(before && before[f]), to: txt(set[f]) }));
const moveText = m => `${m.field === 'stage' ? 'Stage' : 'Status'}: ${m.from || '(blank)'} \u2192 ${m.to || '(blank)'}`;
function logSection(card, moves) {
  if (!moves.length) return;
  C.preview().section(card, 'log', 'Status Changes report', moves.map(m => `Logs the move ${moveText(m)}`));
}

function withKind(out, kind, division) {
  return Object.assign(out || {}, { kind, division: division === undefined ? null : division });
}

function divisionNamed(text) {
  const n = R.norm(text);
  if (!n) return null;
  for (const d of CRM_DIVISIONS.concat(NO_CRM_DIVISIONS)) if (n === d || n === R.norm(policy.divisionLabel(d))) return d;
  if (/\bturf\b/.test(n)) return 'turf';
  if (/\bpaving\b/.test(n)) return 'paving';
  if (/\bmansio\b/.test(n)) return 'mansio';
  if (/\bpinetree\b|\bkiewit\b/.test(n)) return 'kiewit';
  return null;
}

/**
 * The division the change is for: one the user named, else the only CRM this
 * login may change, else the only one holding what was named (`has`), else
 * asked. Nothing of a CRM is read before the policy allows it.
 */
async function pickDivision(b, input, kind, pol, has) {
  const P = C.preview();
  const said = txt(input.division).trim();
  if (said) {
    const d = divisionNamed(said);
    if (!d) return { out: { refused: ELSEWHERE, kind, division: null } };
    if (NO_CRM_DIVISIONS.includes(d)) return { out: { refused: LE.NO_CRM, kind, division: d } };
    if (P.divisionTyped(b, d) || b.typed.some(t => R.norm(t) === R.norm(policy.divisionLabel(d)))) {
      const p = pol(b.authz, d);
      return p.ok ? { division: d } : { out: { refused: p.reason, kind, division: d } };
    }
  }
  const allowed = CRM_DIVISIONS.filter(d => pol(b.authz, d).ok);
  if (!allowed.length) {
    const held = CRM_DIVISIONS.find(d => { const l = policy.levelIn(b.authz, d); return l && l !== 'no_access'; });
    if (held) return { out: { refused: pol(b.authz, held).reason, kind, division: held } };
    const other = NO_CRM_DIVISIONS.find(d => { const l = policy.levelIn(b.authz, d); return l && l !== 'no_access'; });
    return { out: { refused: other ? LE.NO_CRM : 'You do not hold a role in a division with a CRM.', kind, division: other || null } };
  }
  if (allowed.length === 1) return { division: allowed[0] };
  if (has) {
    const found = [];
    for (const d of allowed) {
      try { if (await has(d)) found.push(d); } catch (err) { /* asked below */ }
    }
    if (found.length === 1) return { division: found[0] };
  }
  return { out: withKind(P.needs('division', 'Which division\'s CRM?', P.divisionChoices(allowed)), kind, '') };
}

/** The record the user named: { it, label } | { out } (a question). */
function locate(b, d, type, items, ref, wantSchool) {
  const P = C.preview();
  const pool = wantSchool ? (items.filter(it => isSchool(d, it.raw)).length ? items.filter(it => isSchool(d, it.raw)) : items) : items;
  const label = labelFor(type, pool);
  const what = wantSchool ? 'school' : ONE[type];
  const r = C.pickNamed(b, pool, ref, {
    names: it => [nameOf(type, it.raw)].concat(type === 'person' && txt(it.raw.work_email).trim() ? [txt(it.raw.work_email).trim()] : []).filter(Boolean),
    label, what, where: `in the ${policy.divisionLabel(d)} CRM`,
  });
  if (r.hit) return { it: r.hit, label: label(r.hit) };
  return { out: P.needs('record', r.question, (r.choices || []).slice(0, R.MAX_CHOICES).map(it => ({ label: label(it), value: label(it) }))) };
}
/** Does division `d`'s CRM hold a record of the name the user gave? (pickDivision's `has`) */
function hasNamed(b, type, ref) {
  const want = R.norm(ref);
  if (!want) return null;
  return async d => {
    const key = (KEYS[d] || {})[type];
    if (!key) return false;
    return recordsOf((await readKey(b.sql, b.co, key)).value).some(it => R.norm(nameOf(type, it.raw)) === want
      || (type === 'person' && R.norm(it.raw.work_email) === want));
  };
}

/** Turf's CRM pick lists as stored: { value (the lists record), items(list) }. */
async function readLists(sql, co) {
  const r = await readKey(sql, co, LISTS_KEY);
  return isObj(r.value) ? r.value : {};
}
/** A pick list's values as stored, each with its key, position and place among those of its key. */
function valuesOf(lists, list) {
  const shape = LE.CRM_LISTS[list];
  const arr = isObj(lists) && Array.isArray(lists[list]) ? lists[list] : [];
  const items = arr.map((raw, i) => ({ raw, key: LE.entryKey(shape, raw), pos: i + 1, text: txt(raw).replace(/\s+/g, ' ').trim() }));
  const count = new Map();
  for (const it of items) count.set(it.key, (count.get(it.key) || 0) + 1);
  const seen = new Map();
  for (const it of items) { const n = (seen.get(it.key) || 0) + 1; seen.set(it.key, n); it.nth = n; it.of = count.get(it.key); }
  return items;
}

/**
 * The fields as the user gave them: { value } | { error } | { out } (a
 * question about a field's company). A figure must be one they typed, a date
 * one they gave, text their own words; a fixed choice one of its options; a
 * Turf pick-list field a value on its list, in the list's spelling (as the
 * CRM tab offers it).
 */
async function typedFields(b, d, type, src, ctx) {
  const out = {};
  const label = policy.divisionLabel(d);
  const cols = (COLUMNS[d] || {})[type] || [];
  for (const [f0, v] of Object.entries(isObj(src) ? src : {})) {
    if (v === undefined || v === null || v === '') continue;
    const f = f0 === 'name' ? NAME_FIELD[type] : f0;
    if (type === 'field' && f === 'company') {
      const s = txt(v).replace(/\s+/g, ' ').trim();
      const cos = recordsOf((await readKey(b.sql, b.co, KEYS.turf.company)).value);
      const loc = locate(b, d, 'company', cos, s, false);
      if (!loc.it) return { out: withKind(loc.out, ctx.kind, d) };
      out.company_id = loc.it.id;
      out.company_name = nameOf('company', loc.it.raw);
      continue;
    }
    if (!cols.includes(f)) {
      return { error: `A ${ONE[type]} in the ${label} CRM has no ${(DEF[f] || {}).label || f.replace(/_/g, ' ')}: ${ONE[type] === 'field' ? 'a field' : `the ${TAB[type]} tab`} does not keep one.` };
    }
    const def = DEF[f] || {};
    if (def.num) {
      const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,%\s]/g, ''));
      if (!Number.isFinite(n) || n < 0) return { error: `The ${def.label.toLowerCase()} must be a number of 0 or more.` };
      if (def.pct && n > 100) return { error: 'The win % must be between 0 and 100.' };
      if (def.year && !(Number.isInteger(n) && n >= 1900 && n <= 2200)) return { error: 'The installed year must be a year, like 2014.' };
      if (!b.numTypedOrDocs(n)) return { error: `Use the figure the user gave for the ${def.label.toLowerCase()}: ${n} is not in what they typed.` };
      out[f] = String(n);
      continue;
    }
    const s = txt(v).replace(/\s+/g, ' ').trim();
    if (!s) continue;
    if (def.date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`))) return { error: 'The close date must be a date (YYYY-MM-DD).' };
      if (!b.dateTypedOrDocs(s)) return { error: `Use the date the user gave for the close date: ${s} is not in what they typed.` };
      out[f] = s;
      continue;
    }
    if (def.opts) {
      const hit = OPTS[def.opts].find(o => R.norm(o) === R.norm(s));
      if (!hit) return { error: `"${s.slice(0, 40)}" is not a ${def.label.toLowerCase()} the CRM offers: ${OPTS[def.opts].join(', ')}.` };
      if (!b.inTyped(hit) && !b.inTyped(s)) return { error: `Use the user's own words for the ${def.label.toLowerCase()}: "${s.slice(0, 40)}" is not in what they typed.` };
      out[f] = hit;
      continue;
    }
    if (def.state) {
      const st = s.toUpperCase();
      if (!STATES.includes(st)) return { error: `"${s.slice(0, 20)}" is not a state the CRM offers: give its two letters (PA, NJ, OH...).` };
      if (!b.inTyped(s)) return { error: `Use the user's own words for the state: "${s.slice(0, 20)}" is not in what they typed.` };
      out[f] = st;
      continue;
    }
    if (!b.inTyped(s)) return { error: `Use the user's own words for the ${(def.label || f).toLowerCase()}: "${s.slice(0, 60)}" is not in what they typed.` };
    // A Turf pick list behind the field: a value on it, as the tab offers it.
    const list = d === 'turf' ? (f === 'contact_type' ? (type === 'person' ? 'crm_contact_types' : 'crm_org_types') : def.list) : null;
    if (list) {
      const lists = ctx.lists || (ctx.lists = await readLists(b.sql, b.co));
      const hit = valuesOf(lists, list).find(x => x.key === LE.foldKey(LE.CRM_LISTS[list], s) && x.text);
      if (!hit) {
        return { error: `"${s.slice(0, 60)}" is not on the CRM's ${LIST_LABEL[list]} list in ${label}, and the CRM tab offers only a value from that list. Nothing was prepared: it can be added to that list first (a CRM list value), then set.` };
      }
      // Stored as the list holds it, every space as it is there: the tab
      // shows a record's value as on the list only when it is the same text.
      out[f] = typeof hit.raw === 'string' ? hit.raw : hit.text;
      continue;
    }
    out[f] = s;
  }
  return { value: out };
}
/** The fields a change sets: typed ones, and those the user asked to clear (blank). */
async function changeSet(b, d, type, input, ctx) {
  const p = await typedFields(b, d, type, input.set || {}, ctx);
  if (p.error || p.out) return p;
  const set = p.value;
  const cols = (COLUMNS[d] || {})[type] || [];
  const clear = Array.isArray(input.clear) ? input.clear.map(String) : [];
  for (const f0 of clear) {
    const f = type === 'field' && f0 === 'company' ? 'company_name' : f0;
    if (!cols.includes(f) || f === NAME_FIELD[type]) return { error: `A ${ONE[type]} in the ${policy.divisionLabel(d)} CRM has no ${(DEF[f] || {}).label || f.replace(/_/g, ' ')} to clear.` };
  }
  if (clear.length && !b.typed.some(t => CLEAR_WORDS.test(t))) return { error: 'Clear a field only when the user asked to clear it.' };
  for (const f0 of clear) {
    if (type === 'field' && (f0 === 'company' || f0 === 'company_name')) {
      if (!('company_name' in set)) { set.company_name = ''; set.company_id = ''; }
      continue;
    }
    if (!(f0 in set)) set[f0] = '';
  }
  return { value: set };
}

const undoLine = what => `Undo (sales, level 3 and admin, for 24 hours while no one changes it) ${what}`;
/** The rid of a card's request (11.3 item 10). */
function ridOf(row, item) {
  const req = (item && item.request) || {};
  if (typeof req.rid === 'string' && req.rid) return req.rid;
  return Number(item && item.seq) > 1 ? `mathis.${row.id}.item.${item.seq}` : `mathis.${row.id}`;
}
/** The rid of its Status Changes log entry: mathis.<card>.log.<seq>, or a put-back's mathis.<card>.backlog.<seq>. */
function logRidOf(row, item) {
  const rid = ridOf(row, item);
  const back = /^(mathis\.[0-9a-f]{32})\.back\.(\d+)$/.exec(rid);
  if (back) return `${back[1]}.backlog.${back[2]}`;
  const m = /^(mathis\.[0-9a-f]{32})(?:\.item\.(\d+))?$/.exec(rid);
  if (m) return `${m[1]}.log.${m[2] || 1}`;
  return `${rid}.log`.slice(0, 80);
}
function callOf(key, op) {
  return { handler: 'data/[key]', method: 'POST', query: { key }, body: { ops: [op], atomic: true } };
}

// ── Builders: records ───────────────────────────────────────────────────────

function typeOf(input) {
  const t = txt(input && input.type).trim().toLowerCase();
  return ['person', 'company', 'school', 'opportunity', 'field'].includes(t) ? t : null;
}
const NAME_TYPE = 'Name the record\'s type: person, company, school, opportunity or field.';

async function buildAdd(b, input) {
  const P = C.preview();
  const t = typeOf(input);
  if (!t) return { error: NAME_TYPE };
  const type = baseOf(t);
  const kind = `crm.${type}.add`;
  const pick = await pickDivision(b, input, kind, policyOf(type), null);
  if (!pick.division) return pick.out;
  const d = pick.division;
  const key = KEYS[d][type];
  const name = txt(input.name).replace(/\s+/g, ' ').trim();
  if (!name) return withKind(P.needs('name', `What is the new ${ONE[t]}'s name?`, []), kind, d);
  if (!b.inTyped(name)) return { error: `Use the user's own words for the ${ONE[t]}: "${name.slice(0, 60)}" is not in what they typed.` };
  const ctx = { kind };
  const f = await typedFields(b, d, type, input.fields || {}, ctx);
  if (f.out) return f.out;
  if (f.error) return { error: f.error };
  const blank = (t === 'school' && d === 'turf' ? BLANK.turf.school : BLANK[d][type])();
  const rec = Object.assign({ id: uid() }, blank, { [NAME_FIELD[type]]: name }, f.value);
  if (t === 'school' && d === 'turf' && !isSchool(d, rec)) {
    return { error: `"${txt(rec.contact_type)}" is not a school's type: a school's type names a school, college, university or academy.` };
  }
  if (t === 'school' && d !== 'turf') return { error: 'Paving\'s CRM has no Schools tab: add it as a company.' };
  for (const [k, v] of Object.entries(f.value)) {
    if (DEF[k] && DEF[k].school && v !== '' && !isSchool(d, rec)) return { error: `${DEF[k].label} is kept on the Schools tab, for a school: give the school's type, or leave it out.` };
  }
  if (type === 'opportunity' && d === 'turf') rec.created_at = new Date().toISOString();
  const read = await readKey(b.sql, b.co, key);
  const items = recordsOf(read.value);
  const word = typeWord(d, type, rec);
  const same = items.filter(it => R.norm(nameOf(type, it.raw)) === R.norm(name));
  const card = P.baseCard(b, { kind, division: d, title: `Add to the CRM \u00b7 ${name}`, record: name, summary: `${TAB[word]} \u00b7 ${name}` });
  card.blocks.push({ heading: `New ${ONE[word]}`, rows: recordRows(d, type, rec, { badge: 'new' }) });
  if (same.length) card.notes.push(`${same.length === 1 ? 'A' : same.length} ${ONE[word]}${same.length === 1 ? '' : 's'} named "${name}" ${same.length === 1 ? 'is' : 'are'} already in the CRM; this adds another.`);
  const moves = statusMoves(d, type, {}, rec);
  logSection(card, moves);
  P.section(card, 'afterwards', 'Afterwards', [
    `The CRM's ${TAB[word]} tab in ${policy.divisionLabel(d)} lists it${d === 'turf' ? ', at the top' : ''}`,
    undoLine('deletes it again'),
  ]);
  // Turf's page puts a new record first, Paving's last.
  const op = Object.assign({ op: 'add', list: '', entry: rec }, d === 'turf' ? { after: null } : {});
  return {
    kind, verb: 'create', division: d, record: name, card,
    items: [{ kind, division: d, recordId: `${type}:${rec.id}`, basePrint: C.printOf({ key, add: rec.id }),
      before: null, after: { type, id: rec.id, entry: rec, display: name },
      request: { what: 'record', key, type, id: rec.id, moves, call: callOf(key, op) } }],
  };
}

async function buildEdit(b, input, preset) {
  const P = C.preview();
  let d, type, key, it, label, set, t;
  if (preset) {
    ({ division: d, type, it, set } = preset);
    t = type;
    const kind = `crm.${type}.edit`;
    const pol = policyOf(type)(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind, division: d };
    key = KEYS[d][type];
    const items = preset.items || [it];
    label = labelFor(type, items)(it);
  } else {
    t = typeOf(input);
    if (!t) return { error: NAME_TYPE };
    type = baseOf(t);
    const kind = `crm.${type}.edit`;
    const pick = await pickDivision(b, input, kind, policyOf(type), hasNamed(b, type, input.record));
    if (!pick.division) return pick.out;
    d = pick.division;
    key = KEYS[d][type];
    const items = recordsOf((await readKey(b.sql, b.co, key)).value);
    const loc = locate(b, d, type, items, input.record, t === 'school');
    if (!loc.it) return withKind(loc.out, kind, d);
    it = loc.it;
    label = loc.label;
    if (it.twice) return { refused: `${label} is listed twice in the CRM under one id; change it on the CRM tab.`, kind, division: d };
    const s = await changeSet(b, d, type, input, { kind });
    if (s.out) return s.out;
    if (s.error) return { error: s.error };
    set = s.value;
  }
  const kind = `crm.${type}.edit`;
  for (const f of Object.keys(set)) if (LE.sameValue(it.raw[f], set[f])) delete set[f];
  if (type === 'field' && !('company_name' in set)) delete set.company_id;
  if (!Object.keys(set).length) return { error: `Nothing would change: ${label} already holds that.` };
  const after = Object.assign({}, it.raw, set);
  for (const k of Object.keys(set)) {
    if (DEF[k] && DEF[k].school && set[k] !== '' && !isSchool(d, after)) return { error: `${DEF[k].label} is kept on the Schools tab, for a school: ${label} is not one.` };
  }
  const word = typeWord(d, type, it.raw);
  const card = P.baseCard(b, { kind, division: d, title: `Change in the CRM \u00b7 ${label}`, record: label, summary: `${TAB[word]} \u00b7 ${label}` });
  card.blocks.push({ heading: label, rows: changeRows(d, type, it, set, label) });
  const moves = statusMoves(d, type, it.raw, set);
  logSection(card, moves);
  if (type === 'company' && isSchool(d, it.raw) !== isSchool(d, after)) {
    card.notes.push(`Its type moves it to the ${isSchool(d, after) ? 'Schools' : 'Companies'} tab.`);
  }
  P.section(card, 'afterwards', 'Afterwards', [undoLine('sets it back')]);
  const expect = {};
  for (const f of Object.keys(set)) expect[f] = it.raw[f] === undefined ? '' : it.raw[f];
  const op = { op: 'set', list: '', match: it.id, fields: set, expect };
  return {
    kind, verb: 'edit', division: d, record: label, card,
    items: [{ kind, division: d, recordId: `${type}:${it.id}`, basePrint: printFor(key, d, type, it.id, it.raw),
      before: { type, id: it.id, entry: it.raw, display: label }, after: { type, id: it.id, entry: after, display: label },
      request: { what: 'record', key, type, id: it.id, moves, call: callOf(key, op) } }],
  };
}

/** records (multi): the same change to several records of one type, one card, all or nothing. */
async function buildEditMany(b, input) {
  const list = Array.isArray(input && input.records) ? input.records : null;
  if (!list || !list.length) return buildEdit(b, input);
  if (txt(input.record).trim()) {
    const same = list.length === 1 && R.norm(list[0]) === R.norm(input.record);
    if (!same && !list.some(x => R.norm(x) === R.norm(input.record))) return { error: 'Name the records in records only, not record as well.' };
  }
  const t = typeOf(input);
  return require('./multi').buildMany(b, list, ref => buildEdit(b, Object.assign({}, input, { records: undefined, record: ref })), {
    noun: 'records', one: 'record', which: ref => txt(ref).slice(0, 80),
    title: n => `Change ${n} CRM ${t === 'person' ? 'contacts' : t === 'company' ? 'companies' : t === 'school' ? 'schools' : t === 'opportunity' ? 'opportunities' : 'fields'}`,
  });
}

async function buildDelete(b, input, preset) {
  const P = C.preview();
  let d, type, key, it, label, items, t;
  if (preset) {
    ({ division: d, type, it } = preset);
    const pol = policyOf(type)(b.authz, d);
    if (!pol.ok) return { refused: pol.reason, kind: `crm.${type}.delete`, division: d };
    key = KEYS[d][type];
    items = recordsOf((await readKey(b.sql, b.co, key)).value);
    const now = items.find(x => x.id === it.id) || it;
    it = now;
    label = labelFor(type, items)(it);
  } else {
    t = typeOf(input);
    if (!t) return { error: NAME_TYPE };
    type = baseOf(t);
    const kind = `crm.${type}.delete`;
    const pick = await pickDivision(b, input, kind, policyOf(type), hasNamed(b, type, input.record));
    if (!pick.division) return pick.out;
    d = pick.division;
    key = KEYS[d][type];
    items = recordsOf((await readKey(b.sql, b.co, key)).value);
    const loc = locate(b, d, type, items, input.record, t === 'school');
    if (!loc.it) return withKind(loc.out, kind, d);
    it = loc.it;
    label = loc.label;
  }
  const kind = `crm.${type}.delete`;
  if (it.twice) return { refused: `${label} is listed twice in the CRM under one id; delete it on the CRM tab.`, kind, division: d };
  const typed = typedOf(type, it);
  const word = typeWord(d, type, it.raw);
  const card = P.baseCard(b, { kind, division: d, title: `Delete from the CRM \u00b7 ${label}`, record: label, summary: `${TAB[word]} \u00b7 ${label}` });
  card.blocks.push({ heading: label, rows: recordRows(d, type, it.raw) });
  if (type === 'company' && d === 'turf') {
    let n = null;
    try { n = recordsOf((await readKey(b.sql, b.co, KEYS.turf.field)).value).filter(x => txt(x.raw.company_id) === it.id).length; } catch (err) { n = null; }
    if (n) P.section(card, 'stays', 'Stays', [n === 1 ? '1 field on the Fields list stays, still naming it' : `${n} fields on the Fields list stay, still naming it`]);
  }
  P.section(card, 'afterwards', 'Afterwards', [undoLine('puts it back where it was, as it was').replace('while no one changes it', 'while no one adds it again')]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const op = { op: 'remove', list: '', match: it.id, expect: it.raw };
  return {
    kind, verb: 'delete', division: d, record: label, card,
    // A delete is of the record whole (its remove expects it whole): any
    // change to it since, a field the card does not show included, is stale.
    items: [{ kind, division: d, recordId: `${type}:${it.id}`, basePrint: wholePrint(key, it.id, it.raw),
      before: { type, id: it.id, entry: it.raw, display: label, pos: it.pos }, after: null,
      request: { what: 'record', key, type, id: it.id, moves: [], whole: true, call: callOf(key, op), confirmText: typed, tombId: it.id } }],
  };
}

/**
 * A put-back's print: what it restores and the delete tombstone it read (its
 * copy, by whom, through what, when). A delete writes its record's
 * tombstone again, so a colleague who adds the record back and deletes it
 * once more leaves another tombstone: the card is then stale (preflight).
 */
function restorePrint(what, t) {
  const tomb = isObj(t) ? { snapshot: t.snapshot === undefined ? null : t.snapshot, by: txt(t.deleted_by), via: txt(t.via),
    at: t.deleted_at ? new Date(t.deleted_at).toISOString() : '' } : null;
  return C.printOf(Object.assign({}, what, { tomb }));
}

/** A delete's Undo: the record put back from its tombstone, where it was. */
async function buildRestore(b, g) {
  const P = C.preview();
  const kind = `crm.${g.type}.restore`;
  const pol = policyOf(g.type)(b.authz, g.division);
  if (!pol.ok) return { refused: pol.reason, kind, division: g.division };
  const key = KEYS[g.division][g.type];
  const name = shownName(g.type, g.entry) || `the ${ONE[g.type]}`;
  const word = typeWord(g.division, g.type, g.entry);
  const card = P.baseCard(b, { kind, division: g.division, title: `Put back in the CRM \u00b7 ${name}`, record: name, summary: `${TAB[word]} \u00b7 ${name}` });
  card.blocks.push({ heading: name, rows: recordRows(g.division, g.type, g.entry) });
  card.notes.push('Put back where it was on its tab, with the details it had when it was deleted.');
  return {
    kind, verb: 'restore', division: g.division, record: name, card,
    // The delete it puts back, by its tombstone (restorePrint): another
    // delete of the record since makes this card stale, never a put-back of
    // that one's copy.
    items: [{ kind, division: g.division, recordId: `${g.type}:${g.id}`, basePrint: restorePrint({ restore: g.id, key }, g.tomb),
      before: { type: g.type, id: g.id, entry: g.entry, display: name }, after: { type: g.type, id: g.id, entry: g.entry, display: name },
      request: { what: 'record', key, type: g.type, id: g.id, moves: [], tombId: g.id, call: callOf(key, { op: 'restore', list: '', recordId: g.id }) } }],
  };
}

// ── Builders: Turf's CRM pick lists ─────────────────────────────────────────

/** The records still holding `value` on a pick list's fields (tracker.html _crmCountListValue: exact). */
async function usageOf(b, list, value) {
  let n = 0;
  for (const [type, field] of LIST_USAGE[list] || []) {
    const items = recordsOf((await readKey(b.sql, b.co, KEYS.turf[type])).value);
    n += items.filter(it => it.raw[field] === value).length;
  }
  return n;
}
const listLabelOf = it => (it.text ? (it.of > 1 ? `${it.text} #${it.nth}` : it.text) : `VALUE ${it.pos}`);

/**
 * The pick lists are Turf's: a list of another division named in the typed
 * words ("the Paving CRM's sources") is refused, never taken as Turf's. A
 * division's word inside the value itself names no division.
 */
const DIV_WORDS = { paving: ['paving'], kiewit: ['kiewit', 'pinetree'], mansio: ['mansio'] };
function otherListDivision(b, kind, value) {
  const P = C.preview();
  if (P.divisionTyped(b, 'turf')) return null;
  const own = new Set(R.tokens(value));
  const d = Object.keys(DIV_WORDS).find(x => P.divisionTyped(b, x) && !DIV_WORDS[x].some(w => own.has(w)));
  return d ? { refused: d === 'paving' ? NO_LISTS : LE.NO_CRM, kind, division: d } : null;
}

async function buildListAdd(b, input) {
  const P = C.preview();
  const kind = 'crm.list.add';
  const list = txt(input.list);
  if (!LE.CRM_LISTS[list]) return { error: `Name the CRM list: ${CRM_LIST_NAMES.join(', ')}.` };
  const other = otherListDivision(b, kind, input.value);
  if (other) return other;
  const pick = await pickDivision(b, Object.assign({}, input, { division: input.division || 'turf' }), kind, listPolicy, null);
  if (!pick.division) return pick.out;
  const value = txt(input.value).replace(/\s+/g, ' ').trim();
  if (!value) return withKind(P.needs('value', `What is the new ${LIST_LABEL[list].toLowerCase()}?`, []), kind, 'turf');
  if (!b.inTyped(value)) return { error: `Use the user's own words for the value: "${value.slice(0, 60)}" is not in what they typed.` };
  const lists = await readLists(b.sql, b.co);
  const items = valuesOf(lists, list);
  const k = LE.foldKey(LE.CRM_LISTS[list], value);
  const there = items.find(x => x.key === k);
  if (there) return { error: `${listLabelOf(there)} is already on the CRM's ${LIST_LABEL[list]} list. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: 'turf', title: `Add to a CRM list \u00b7 ${value}`, record: value, summary: `${LIST_LABEL[list]} \u00b7 ${value}` });
  card.blocks.push({ heading: `New ${LIST_LABEL[list].toLowerCase()}`, rows: [P.row('list', 'List', LIST_LABEL[list]), P.row('value', 'Value', value, { badge: 'new' })] });
  P.section(card, 'afterwards', 'Afterwards', [`The CRM's ${LIST_LABEL[list]} picker in Turf Management offers it`, undoLine('deletes it again')]);
  const pred = items.length ? items[items.length - 1].key : null;
  return {
    kind, verb: 'create', division: 'turf', record: value, card,
    items: [{ kind, division: 'turf', recordId: `list:${list}:${k}`, basePrint: C.printOf({ key: LISTS_KEY, list, add: k }),
      before: null, after: { list, key: k, entry: value, display: value },
      request: { what: 'list', key: LISTS_KEY, list, entryKey: k, pred, call: callOf(LISTS_KEY, { op: 'add', list, entry: value }) } }],
  };
}

async function buildListDelete(b, input, preset) {
  const P = C.preview();
  const kind = 'crm.list.delete';
  let list, it;
  if (preset) {
    ({ list, it } = preset);
    const pol = listPolicy(b.authz, 'turf');
    if (!pol.ok) return { refused: pol.reason, kind, division: 'turf' };
  } else {
    list = txt(input.list);
    if (!LE.CRM_LISTS[list]) return { error: `Name the CRM list: ${CRM_LIST_NAMES.join(', ')}.` };
    const other = otherListDivision(b, kind, input.value);
    if (other) return other;
    const pick = await pickDivision(b, Object.assign({}, input, { division: input.division || 'turf' }), kind, listPolicy, null);
    if (!pick.division) return pick.out;
    const items = valuesOf(await readLists(b.sql, b.co), list);
    const r = C.pickNamed(b, items, input.value, { names: x => [x.text].filter(Boolean), label: listLabelOf, what: 'value', where: `on the CRM's ${LIST_LABEL[list]} list` });
    if (!r.hit) {
      return withKind(P.needs('value', r.question, (r.choices || []).slice(0, R.MAX_CHOICES).map(x => ({ label: listLabelOf(x), value: listLabelOf(x) }))), kind, 'turf');
    }
    it = r.hit;
  }
  const name = listLabelOf(it);
  const typed = it.text ? C.typeable(it.text) : `VALUE ${it.pos}`;
  const dup = it.of > 1;
  const card = P.baseCard(b, { kind, division: 'turf', title: `Delete from a CRM list \u00b7 ${name}`, record: name, summary: `${LIST_LABEL[list]} \u00b7 ${name}` });
  card.blocks.push({ heading: name, rows: [P.row('list', 'List', LIST_LABEL[list]), P.row('value', 'Value', it.text || 'Blank')] });
  let used = null;
  try { used = await usageOf(b, list, it.raw); } catch (err) { used = null; }
  P.section(card, 'stays', 'Stays', [used == null
    ? 'Records holding it keep the value, and the CRM tab shows it as off-list'
    : used === 0 ? 'No record holds it now'
      : `${C.plural(used, 'record still holds', 'records still hold')} it: ${used === 1 ? 'it keeps' : 'they keep'} the value, and the CRM tab shows it as off-list`]);
  if (dup) card.notes.push(`This is number ${it.nth} of ${it.of} values "${it.text || 'blank'}" on the list. Its delete has no Undo: the other one keeps the value on the list.`);
  P.section(card, 'afterwards', 'Afterwards', [`The CRM's ${LIST_LABEL[list]} picker stops offering it`,
    dup ? 'No Undo for this delete (see above)' : undoLine('puts it back where it was').replace('while no one changes it', 'while no one adds it again')]);
  card.confirm = { label: 'Delete', typed, prompt: `Type ${typed} to delete` };
  const match = dup ? { key: it.key, nth: it.nth, of: it.of } : it.key;
  return {
    kind, verb: 'delete', division: 'turf', record: name, card,
    items: [{ kind, division: 'turf', recordId: `list:${list}:${it.key}${dup ? `#${it.nth}` : ''}`,
      basePrint: C.printOf({ key: LISTS_KEY, list, entryKey: it.key, nth: it.nth, of: it.of, entry: it.raw }),
      before: { list, key: it.key, entry: it.raw, display: it.text, pos: it.pos }, after: null,
      request: { what: 'list', key: LISTS_KEY, list, entryKey: it.key, nth: it.nth, of: it.of, dup, confirmText: typed,
        tombId: dup ? LE.dupRecordId(it.key, it.raw) : it.key, call: callOf(LISTS_KEY, { op: 'remove', list, match, expect: it.raw }) } }],
  };
}

async function buildListRestore(b, g) {
  const P = C.preview();
  const kind = 'crm.list.restore';
  const pol = listPolicy(b.authz, 'turf');
  if (!pol.ok) return { refused: pol.reason, kind, division: 'turf' };
  const value = txt(g.entry).replace(/\s+/g, ' ').trim() || 'the value';
  const card = P.baseCard(b, { kind, division: 'turf', title: `Put back on a CRM list \u00b7 ${value}`, record: value, summary: `${LIST_LABEL[g.list]} \u00b7 ${value}` });
  card.blocks.push({ heading: value, rows: [P.row('list', 'List', LIST_LABEL[g.list]), P.row('value', 'Value', value)] });
  card.notes.push('Put back where it was on the list.');
  const k = LE.entryKey(LE.CRM_LISTS[g.list], g.entry);
  return {
    kind, verb: 'restore', division: 'turf', record: value, card,
    items: [{ kind, division: 'turf', recordId: `list:${g.list}:${k}`, basePrint: restorePrint({ restore: g.tombId, key: LISTS_KEY, list: g.list }, g.tomb),
      before: { list: g.list, key: k, entry: g.entry, display: value }, after: { list: g.list, key: k, entry: g.entry, display: value },
      request: { what: 'list', key: LISTS_KEY, list: g.list, entryKey: k, tombId: g.tombId, call: callOf(LISTS_KEY, { op: 'restore', list: g.list, recordId: g.tombId }) } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const opOf = req => req.call.body.ops[req.call.body.ops.length - 1];
const recName = item => txt(item && ((item.before && item.before.display) || (item.after && item.after.display))) || 'The record';
function placeOf(row, item) {
  const req = item.request;
  if (req.what === 'list') return `the CRM's ${LIST_LABEL[req.list]} list`;
  return `the ${policy.divisionLabel(row.division)} CRM`;
}

async function receiptAt(sql, co, scope, rid, username) {
  const r = await sql`
    SELECT snapshot, deleted_by FROM record_tombstones
     WHERE company_code = ${co} AND kind = 'list_req' AND scope = ${scope} AND record_id = ${rid}`;
  const rec = (Array.isArray(r) ? r : (r && r.rows) || [])[0] || null;
  return rec && rec.deleted_by === username ? rec : null;
}
/** The receipt of the card's request, where it is the card's own (its login, its operations). */
async function receiptOf(sql, row, item) {
  const rec = await receiptAt(sql, row.company_code, item.request.key, ridOf(row, item), row.username);
  if (!rec) return null;
  const snap = isObj(rec.snapshot) ? rec.snapshot : {};
  if (snap.ops !== undefined && snap.ops !== LE.opsPrint(item.request.call.body.ops)) return null;
  return rec;
}
async function tombOf(sql, co, scope, id) {
  const r = await sql`
    SELECT reason, moved_to, snapshot, parent_id, deleted_by, via, deleted_at FROM record_tombstones
     WHERE company_code = ${co} AND kind = 'list_entry' AND scope = ${scope} AND record_id = ${id}`;
  return (Array.isArray(r) ? r : (r && r.rows) || [])[0] || null;
}
const tombScope = req => (req.what === 'list' ? `${req.key}/${req.list}` : `${req.key}/`);

/** Where the card's record stands now: { items, it } (it null where it is not there). */
async function readNow(sql, co, item) {
  const req = item.request;
  const read = await readKey(sql, co, req.key);
  if (req.what === 'list') {
    const items = valuesOf(isObj(read.value) ? read.value : {}, req.list);
    const hits = items.filter(x => x.key === req.entryKey);
    return { items, it: hits[(req.nth || 1) - 1] || hits[0] || null, count: hits.length };
  }
  const items = recordsOf(read.value);
  return { items, it: items.find(x => x.id === req.id) || null, count: items.filter(x => x.id === req.id).length };
}
function printNow(row, item, now) {
  const req = item.request;
  if (!now.it) return null;
  if (req.what === 'list') return C.printOf({ key: req.key, list: req.list, entryKey: now.it.key, nth: now.it.nth, of: now.it.of, entry: now.it.raw });
  if (req.whole) return wholePrint(req.key, now.it.id, now.it.raw);
  return printFor(req.key, row.division, req.type, now.it.id, now.it.raw);
}
/**
 * The state a landed change left, and its print (what Undo compares). Not
 * read back (the record gone again at once): after null, and no Undo is
 * offered (inverse).
 */
function afterOf(row, item, now) {
  const req = item.request;
  if (opOf(req).op === 'remove') return { after: null, afterPrint: null };
  if (!now.it) return { after: null, afterPrint: null, missing: true };
  const display = req.what === 'list' ? now.it.text : (shownName(req.type, now.it.raw) || recName(item));
  return {
    after: req.what === 'list' ? { list: req.list, key: now.it.key, nth: now.it.nth, entry: now.it.raw, display }
      : { type: req.type, id: now.it.id, entry: now.it.raw, display },
    afterPrint: printNow(row, item, now),
  };
}

function doneMessage(row, item) {
  const where = placeOf(row, item);
  const name = recName(item);
  switch (opOf(item.request).op) {
    case 'add': return `Added ${name} to ${where}.`;
    case 'set': return `Changed ${name} in ${where}.`;
    case 'remove': return `Deleted ${name} from ${where}.`;
    case 'restore': return `Put ${name} back in ${where}.`;
    default: return 'Done.';
  }
}

const LOG_MISSING = moves => `Not in the Status Changes report: the ${moves.map(m => (m.field === 'stage' ? 'Stage' : 'Status')).join(' and ')} move${moves.length > 1 ? 's were' : ' was'} saved on the opportunity, but not logged`;

/**
 * The Status Changes log's entries for a landed Turf opportunity move (the
 * page's logCrmStatusChange): sent once, under the card's own log rid.
 * Returns the done card's lines: none when logged (or nothing to log).
 */
async function sendLog(ctx, row, item, entry) {
  const req = item.request;
  const moves = Array.isArray(req.moves) ? req.moves : [];
  if (!moves.length || req.what !== 'record' || req.type !== 'opportunity' || row.division !== 'turf') return [];
  const rid = logRidOf(row, item);
  try {
    if (await receiptAt(ctx.sql, row.company_code, STATUS_LOG_KEY, rid, row.username)) return [];
  } catch (err) { /* sent below: a re-sent one is answered from its receipt */ }
  const by = txt(ctx.authz && (ctx.authz.name || ctx.authz.username));
  const at = new Date().toISOString();
  const opp = isObj(entry) ? entry : {};
  const ops = moves.map(m => ({ op: 'add', list: '', entry: {
    id: uid(), at, opp_id: req.id, opp_name: txt(opp.name), company: txt(opp.company),
    field: m.field === 'stage' ? 'Stage' : 'Status', from: m.from || '(blank)', to: m.to || '(blank)', by,
  } }));
  let a;
  try {
    a = await C.runCall(ctx, { handler: 'data/[key]', method: 'POST', query: { key: STATUS_LOG_KEY }, body: { ops, atomic: true } },
      { body: { rid, ops, atomic: true } });
  } catch (err) { a = { status: 500, body: {} }; }
  const body = (a && a.body) || {};
  if (a && a.status === 200 && body.ok) return [];
  const why = a && a.status >= 500 ? 'the log could not be written just now' : C.answerWords(body, 'the log refused it');
  return [`${LOG_MISSING(moves)} (${txt(why).replace(/\.$/, '')})`];
}

/**
 * The log's lines on the done card. A card of several records shows each
 * record's message, not its lines (execute.js doneMulti), so there a line
 * goes in that record's own message, never dropped.
 */
async function withLines(sql, row, message, lines) {
  if (!lines.length) return { message, lines };
  let n = 1;
  try { n = (await require('../store').getItems(sql, row.id)).length; } catch (err) { n = 2; }
  return n > 1 ? { message: `${message} ${lines.map(l => `${l}.`).join(' ')}`, lines } : { message, lines };
}

function staleWhy(row, item, r) {
  const name = recName(item);
  if (r && r.status === 'exists') {
    if (opOf(item.request).op === 'restore') return `${name} is in ${placeOf(row, item)} again since this card was made. Nothing was changed.`;
    return `${name} was added to ${placeOf(row, item)} since this card was made. Nothing was changed.`;
  }
  return null;
}

/** The endpoint's answer as the confirm's outcome. */
async function outcomeOf(ctx, row, item, a) {
  const body = (a && a.body) || {};
  const results = Array.isArray(body.results) ? body.results : [];
  const r = results[results.length - 1] || {};
  if (a.status === 200 && body.ok) {
    if (r.status === 'ok') {
      // Read back: what the change left, as Undo compares it. A read that
      // failed leaves after null, so no Undo is offered (inverse): nothing
      // could tell later that the record is as the change left it.
      let st = { after: null, afterPrint: null };
      try { st = afterOf(row, item, await readNow(ctx.sql, row.company_code, item)); } catch (err) { st = { after: null, afterPrint: null }; }
      // The move landed, so it is logged whether or not it was read back
      // (from what the card set, where it was not).
      const lines = await sendLog(ctx, row, item, st.after ? st.after.entry : item.after && item.after.entry);
      const said = await withLines(ctx.sql, row, doneMessage(row, item), lines);
      return { outcome: 'landed', answer: a, after: st.after, afterPrint: st.afterPrint, message: said.message, lines: said.lines };
    }
    if (r.status === 'alreadyGone') return { outcome: 'gone', answer: a };
    if (r.status === 'Deleted') return { outcome: 'gone', answer: a };
    if (r.status === 'refused') return { outcome: 'refused', answer: a, message: txt(r.detail) || 'The change was refused.' };
    return { outcome: 'stale', answer: a, why: staleWhy(row, item, r) };
  }
  if (a.status === 409 && body.error === 'Conflict') {
    if (r.status === 'Deleted') return { outcome: 'gone', answer: a };
    if (r.status === 'refused') return { outcome: 'refused', answer: a, message: txt(r.detail) || 'The change was refused.' };
    return { outcome: 'stale', answer: a, why: staleWhy(row, item, r) };
  }
  if (!a.status || a.status >= 500) return { outcome: 'error', answer: a };
  return { outcome: 'refused', answer: a, message: txt(body.detail) || C.answerWords(body, 'The change was refused.') };
}

async function preflight(ctx, row, item) {
  const req = item.request;
  // Sent before and applied (an interrupted attempt): sent again, it is
  // answered from its receipt.
  if (await receiptOf(ctx.sql, row, item)) return { ok: true, current: null, replay: true };
  const now = await readNow(ctx.sql, row.company_code, item);
  const op = opOf(req).op;
  if (op === 'add') {
    if (now.count) return { stale: true, why: `${recName(item)} was added to ${placeOf(row, item)} since this card was made. Nothing was changed.` };
    return { ok: true, current: null };
  }
  if (op === 'restore') {
    if (now.count) return { stale: true, why: `${recName(item)} is in ${placeOf(row, item)} again since this card was made. Nothing was changed.` };
    const t = await tombOf(ctx.sql, row.company_code, tombScope(req), req.tombId);
    if (!t || t.reason !== 'deleted') return { stale: true, why: `${recName(item)} is no longer kept to be put back. Nothing was changed.` };
    // The delete this card puts back, still the last one (D5: a delete made
    // since, a colleague's after adding it back, stays deleted).
    const what = req.what === 'list' ? { restore: req.tombId, key: req.key, list: req.list } : { restore: req.id, key: req.key };
    if (restorePrint(what, t) !== item.base_print) {
      return { stale: true, why: `${recName(item)} was added back and deleted again since this card was made, so this card no longer puts back the copy it shows. Nothing was changed.` };
    }
    return { ok: true, current: null };
  }
  if (!now.it) return { gone: true };
  if (req.what === 'record' && now.count > 1) return { stale: true };
  if (req.what === 'list' && now.count !== (req.of || 1)) return { stale: true };
  if (printNow(row, item, now) !== item.base_print) return { stale: true };
  return { ok: true, current: now.it };
}

async function run(ctx, row, item) {
  const call = item.request.call;
  const a = await C.runCall(ctx, call, { body: Object.assign({ rid: ridOf(row, item) }, call.body) });
  return outcomeOf(ctx, row, item, a);
}

/** Has the Status Changes log this card's moves? (Its own log receipt.) */
async function logOwed(sql, row, item) {
  const req = item.request;
  if (!(req.what === 'record' && req.type === 'opportunity' && row.division === 'turf' && Array.isArray(req.moves) && req.moves.length)) return false;
  try { return !(await receiptAt(sql, row.company_code, STATUS_LOG_KEY, logRidOf(row, item), row.username)); } catch (err) { return true; }
}

/**
 * Did an interrupted attempt land? Its receipt says so, else the record as
 * the card says it should be. `ctx` (Confirm again: the confirming login's
 * sign-in): a Turf opportunity's move still owed to the Status Changes log is
 * sent now, under the card's own log rid, while the login may still change
 * the CRM. With none (the sweep), or where it cannot be sent, the done card
 * says it is not logged.
 */
async function landed(sql, row, item, ctx) {
  const req = item.request;
  const rec = await receiptOf(sql, row, item);
  const now = await readNow(sql, row.company_code, item);
  const op = opOf(req).op;
  const done = async st => {
    let lines = [];
    if (await logOwed(sql, row, item)) {
      lines = ctx && ctx.authz && ctx.sql && recordPolicy(ctx.authz, row.division).ok
        ? await sendLog(ctx, row, item, st.after ? st.after.entry : item.after && item.after.entry)
        : [LOG_MISSING(req.moves)];
    }
    const said = await withLines(sql, row, doneMessage(row, item), lines);
    return { landed: true, after: st.after, afterPrint: st.afterPrint, message: said.message, lines: said.lines };
  };
  if (rec) {
    const results = rec.snapshot && Array.isArray(rec.snapshot.results) ? rec.snapshot.results : [];
    const r = results[results.length - 1] || {};
    if (r.status !== 'ok' && r.status !== 'alreadyGone') return { landed: false };
    return done(afterOf(row, item, now));
  }
  if (op === 'remove') {
    const t = await tombOf(sql, row.company_code, tombScope(req), req.tombId);
    if (!t || t.reason !== 'deleted' || now.count >= (req.of || 1)) return { landed: false };
    return done({ after: null, afterPrint: null });
  }
  const st = afterOf(row, item, now);
  if (!st.after) return { landed: false };
  if (req.what === 'list') {
    if (!LE.sameEntry(now.it.raw, op === 'add' ? opOf(req).entry : item.after.entry)) return { landed: false };
  } else if (op === 'add' || op === 'restore') {
    const want = op === 'add' ? opOf(req).entry : item.after.entry;
    if (!LE.sameEntry(shownOf(row.division, req.type, now.it.raw), shownOf(row.division, req.type, want))) return { landed: false };
  } else if (op === 'set') {
    if (Object.entries(opOf(req).fields).some(([k, v]) => !LE.sameValue(now.it.raw[k], v))) return { landed: false };
  }
  return done(st);
}

function goneMessage(row, item) {
  const name = recName(item);
  if (opOf(item.request).op === 'remove') return `${name} was already deleted from ${placeOf(row, item)}. Nothing more was deleted.`;
  return `${name} is not in ${placeOf(row, item)} any more: someone deleted it since this card was made. Nothing was changed.`;
}

// ── Undo ────────────────────────────────────────────────────────────────────

// A change that was not read back as it left the record (afterOf): no Undo.
const notReadBack = (verb, item) => verb !== 'delete' && Boolean(item) && item.after === null;
function inverse(kind, item) {
  const req = (item && item.request) || {};
  const m = /^crm\.(person|company|opportunity|field|list)\.(add|edit|delete|restore)$/.exec(kind);
  if (!m) return null;
  const [, type, verb] = m;
  if (notReadBack(verb, item)) return null;
  if (verb === 'add' || verb === 'restore') return `crm.${type}.delete`;
  if (verb === 'edit') return `crm.${type}.edit`;
  return req.dup ? null : `crm.${type}.restore`;
}
function noUndoNote(item) {
  const req = (item && item.request) || {};
  if (req.dup) return 'No Undo: another value of the same text keeps its place on the list, so this one could not be put back. Add it again if it should be there.';
  if (req.call && opOf(req).op !== 'remove' && item.after === null) {
    return 'No Undo: the CRM could not be read back as this change left it, so Undo could not tell whether anyone changed it since. Ask for the change you want instead.';
  }
  return 'No Undo for this change.';
}

/** Is the delete tombstone `t` the one this card's delete wrote: by its login, through Mathis, of the record as the card removed it, no later than the card finished? */
function ownDelete(row, item, t) {
  if (t.via !== 'mathis' || t.deleted_by !== row.username) return false;
  if (!LE.sameEntry(t.snapshot, item.before && item.before.entry)) return false;
  const at = new Date(t.deleted_at).getTime();
  const done = row.finished_at ? new Date(row.finished_at).getTime() : NaN;
  return Number.isFinite(at) && Number.isFinite(done) && at <= done;
}

async function undoCheck(ctx, row, item) {
  const req = item.request;
  const rec = (row.card && row.card.record) || recName(item);
  let now;
  try { now = await readNow(ctx.sql, row.company_code, item); } catch (err) { return { reason: 'The CRM could not be read just now.', status: 503 }; }
  const changed = `${rec} changed since, so Undo is no longer offered. Ask for the change you want instead.`;
  if (opOf(req).op === 'remove') {
    if (now.count) return { reason: `${rec} is in ${placeOf(row, item)} again, so there is nothing to undo.` };
    const t = await tombOf(ctx.sql, row.company_code, tombScope(req), req.tombId);
    if (!t || t.reason !== 'deleted') return { reason: `${rec} is no longer kept to be put back, so Undo is no longer offered.` };
    if (!ownDelete(row, item, t)) return { reason: changed };
    return { ok: true, current: { tombId: req.tombId, entry: t.snapshot, tomb: t } };
  }
  if (!now.it) return { reason: `${rec} is not in ${placeOf(row, item)} as the change left it any more, so there is nothing to undo.` };
  if (printNow(row, item, now) !== item.after_print) return { reason: changed };
  return { ok: true, current: now.it };
}

async function buildUndo(b, row, item, check) {
  const inv = inverse(row.kind, item);
  const req = item.request;
  const d = row.division;
  let out = null;
  if (inv === 'crm.list.delete') out = await buildListDelete(b, null, { list: req.list, it: check.current });
  else if (inv === 'crm.list.restore') out = await buildListRestore(b, { list: req.list, tombId: check.current.tombId, entry: check.current.entry, tomb: check.current.tomb });
  else if (inv && /\.delete$/.test(inv)) out = await buildDelete(b, null, { division: d, type: req.type, it: check.current });
  else if (inv && /\.restore$/.test(inv)) out = await buildRestore(b, { division: d, type: req.type, id: req.id, entry: check.current.entry, tomb: check.current.tomb });
  else if (inv && /\.edit$/.test(inv)) {
    const set = {};
    const was = (item.before && item.before.entry) || {};
    for (const f of Object.keys(opOf(req).fields || {})) set[f] = was[f] === undefined ? '' : was[f];
    out = await buildEdit(b, null, { division: d, type: req.type, it: check.current, set });
  }
  if (!out) return { error: 'An undo card could not be made.' };
  // A put-back (a multi card's, or Retry undo) is the card's own request: its own rid.
  if (Array.isArray(out.items) && out.items.length === 1 && b.ctx.actionId === row.id) out.items[0].request.rid = `mathis.${row.id}.back.${item.seq}`;
  return out;
}

// ── The registry entries ────────────────────────────────────────────────────

const ROWS = [...new Set(Object.keys(DEF).concat(['weighted_value', 'list', 'value']))];
const SEES = { rows: ROWS, sections: ['afterwards', 'stays', 'log'] };
// Sales, level 3, admin and platform alike (D4): level 1 and 2 see nothing of a card.
const CRM_FIELDS = C.cardFields({ sales: SEES, level3: SEES, admin: SEES, platform: SEES });

/** The card's reader tier: their level in its division; before a division is chosen, the best they hold where they may change the CRM. */
function cardTier(authz, division) {
  if (!authz) return 'none';
  if (!division) {
    const d = CRM_DIVISIONS.find(x => recordPolicy(authz, x).ok);
    return d ? policy.rowTier(authz, d) : 'none';
  }
  if (!CRM_DIVISIONS.includes(division)) return 'none';
  return policy.rowTier(authz, division);
}

function spec(key, o) {
  const [, type] = key.split('.');
  const pol = type === 'list' ? listPolicy : policyOf(type);
  return {
    key, family: 'crm', records: 'crm', verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: pol, cardTier, cardFields: CRM_FIELDS,
    confirmText: o.danger ? (rec => {
      const r = rec || {};
      const name = txt(r.display).replace(/\s+/g, ' ').trim();
      return name ? C.typeable(name) : `${type === 'list' ? 'VALUE' : WORD[type]} ${Number(r.pos) || 1}`;
    }) : null,
    preflight, run, landed, goneMessage,
    touched: (row, item) => {
      const req = (item && item.request) || {};
      if (type === 'list') return { kind: 'crm', divisions: ['turf'], ids: [txt(req.list)], also: [{ kind: 'lists', divisions: ['turf'], ids: [txt(req.list)] }] };
      return { kind: 'crm', divisions: [row.division], ids: [txt(req.id)] };
    },
    inverse: item => inverse(key, item),
    noUndoNote,
    noUndoAtLevel: () => 'Undo is not available at your level. Sales, level 3 or admin can change it on the CRM tab.',
    undoCheck, buildUndo,
    readerSees: (row, authz) => pol(authz, row.division).ok,
  };
}

const KINDS = {};
for (const type of TYPES) {
  KINDS[`crm.${type}.add`] = spec(`crm.${type}.add`, { verb: 'create', tool: 'propose_crm_record' });
  KINDS[`crm.${type}.edit`] = spec(`crm.${type}.edit`, { verb: 'edit', tool: 'propose_crm_record_change' });
  KINDS[`crm.${type}.delete`] = spec(`crm.${type}.delete`, { verb: 'delete', danger: true, tool: 'propose_crm_record_delete' });
  KINDS[`crm.${type}.restore`] = spec(`crm.${type}.restore`, { verb: 'restore' });
  // Several records of one type on one card: edits only, up to 25.
  Object.assign(KINDS[`crm.${type}.edit`], {
    multi: { max: 25, noun: 'records', one: 'record', list: 'records', single: 'record', identity: ['name', 'company_name', 'field_name'],
      plural: t => (t === undoLine('sets it back') ? undoLine('sets them back').replace('while no one changes it', 'while no one changes them') : t) },
    label: item => `"${recName(item)}"`,
  });
}
KINDS['crm.list.add'] = spec('crm.list.add', { verb: 'create', tool: 'propose_crm_list_value' });
KINDS['crm.list.delete'] = spec('crm.list.delete', { verb: 'delete', danger: true, tool: 'propose_crm_list_value_delete' });
KINDS['crm.list.restore'] = spec('crm.list.restore', { verb: 'restore' });

const BUILDERS = {
  propose_crm_record: buildAdd,
  propose_crm_record_change: buildEditMany,
  propose_crm_record_delete: buildDelete,
  propose_crm_list_value: buildListAdd,
  propose_crm_list_value_delete: buildListDelete,
};

module.exports = { CRM_DIVISIONS, KEYS, TOOLS, KINDS, BUILDERS, recordPolicy, fieldPolicy, listPolicy, COLUMNS, OPTS,
  _test: { uid, recordsOf, valuesOf, labelFor, typedOf, shownOf, printFor, ridOf, logRidOf, inverse, statusMoves, LIST_USAGE } };
