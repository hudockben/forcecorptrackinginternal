'use strict';
/**
 * People and vacation (PR 3, G3): the office records divisions.html keeps in
 * Manage System and the Team Directory, each written by the page's own
 * handler, in-process as the confirming login:
 *
 *   employees.patch.person     PATCH /api/employees?name=  { phone, email, supervisor_name }
 *                              (the Team Directory's Save: the same card onto
 *                              each of the person's logins, as the page sends it)
 *   employees.patch.scheduler  PATCH /api/employees?scheduler=  { on }
 *                              (Manage System, Scheduler: on the crew list or kept off)
 *   vacation.set-hours         PUT  /api/vacation?user_id=&year=  { hours }
 *   vacation.clear-hours       PUT  the same, { hours: null } (red: the login typed)
 *   vacation.copy-year         POST /api/vacation?action=copy&from=&to=
 *
 * Who: a company admin (users.role admin, or a platform admin), as each
 * handler and each page: the Team Directory's Edit, Manage System's
 * Scheduler and Vacation tabs are a company admin's. Never a login's role,
 * flags, password or grants (not from chat, ever), and never the Supervisor
 * and Driver flags: those are Manage System's Roles.
 *
 * Filed under the division 'company'. A card carries names, contact details
 * and vacation hours: no pay rate and no dollar figure.
 */

const policy = require('../policy');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');

const { txt } = C;
const rowsOf = r => (Array.isArray(r) ? r : (r && r.rows) || []);
const DIVISION = 'company';
const MAX_HOURS = 1000;
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const LIST_MAX = 25;

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const PERSON = S(120, 'The person, by their name as the user gave it (or a login name), or a choice\'s text from an earlier question.');
const LOGIN = S(120, 'The login (a username) or the person it belongs to, as the user named them, or a choice\'s text from an earlier question.');
const YEAR = S(4, 'The year, four digits, exactly as the user typed it. Leave out when they gave none.');

const TOOLS = [
  {
    name: 'propose_person_contact_change',
    kind: 'employees.patch.person',
    family: 'people',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare a change to one person\'s card in the Team Directory (their cell phone, email address, or who they report to) for the user to confirm. Company admins only. Never a login, role, password or the Supervisor and Driver flags.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        person: PERSON,
        phone: S(40, 'The new phone number exactly as typed. Leave out to keep it.'),
        email: S(160, 'The new email address exactly as typed. Leave out to keep it.'),
        supervisor: S(120, 'Who they now report to, by name as typed. Leave out to keep it.'),
        clear: { type: 'array', maxItems: 3, items: { type: 'string', enum: ['phone', 'email', 'supervisor'] },
          description: 'Fields the user asked to blank out.' },
      },
      required: ['person'],
    }),
  },
  {
    name: 'propose_scheduler_crew_change',
    kind: 'employees.patch.scheduler',
    family: 'people',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare taking a person off the Scheduler\'s crew list, or putting them back on it (Manage System, Scheduler), for the user to confirm. Company admins only.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        person: PERSON,
        on: { type: 'boolean', description: 'true: on the Scheduler\'s crew list; false: kept off it.' },
      },
      required: ['person', 'on'],
    }),
  },
  {
    name: 'propose_vacation_hours',
    kind: 'vacation.set-hours',
    family: 'vacation',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare setting one login\'s vacation hours for a year (Manage System, Vacation) for the user to confirm. Company admins only.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        login: LOGIN,
        year: YEAR,
        hours: { type: 'number', description: 'The vacation hours for the year, exactly as typed (0 to 1000).' },
      },
      required: ['login', 'hours'],
    }),
  },
  {
    name: 'propose_vacation_clear',
    kind: 'vacation.clear-hours',
    family: 'vacation',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare clearing one login\'s vacation hours for a year (no longer tracked). The user must type the login\'s username to confirm. Company admins only.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { login: LOGIN, year: YEAR },
      required: ['login'],
    }),
  },
  {
    name: 'propose_vacation_copy_year',
    kind: 'vacation.copy-year',
    family: 'vacation',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare copying every login\'s vacation hours from one year into another year (only to logins with no hours set for that year yet) for the user to confirm. Company admins only.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: {
        from: S(4, 'The year to copy from, four digits, as typed.'),
        to: S(4, 'The year to copy into, four digits, as typed.'),
      },
      required: ['from', 'to'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

/** A company admin's, as each handler (refuseUnlessCompanyAdmin, isCompanyAdmin) and each page. */
function adminPolicy(what) {
  return (authz, division) => {
    if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
    if (division !== DIVISION) return { ok: false, tier: 'none', reason: `${what} is a company record.` };
    if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
    if (!policy.companyAdmin(authz)) return { ok: false, tier: 'none', reason: `Only a company admin can change ${what}.` };
    return { ok: true, tier: 'admin' };
  };
}
const directoryPolicy = adminPolicy('the Team Directory');
const schedulerPolicy = adminPolicy('who is on the Scheduler\'s crew list');
const vacationPolicy = adminPolicy('vacation hours');

// ── Reading ─────────────────────────────────────────────────────────────────

const clean = v => txt(v).trim();
const lower = v => clean(v).toLowerCase();

/** The list of people the Team Directory and the Scheduler tab draw (GET ?view=people). */
async function readPeople(ctx) {
  const r = await invoke('employees', { method: 'GET', query: { view: 'people' }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.employees)) {
    return { error: C.answerWords(r.body, 'The roster could not be read.'), status: r.status };
  }
  const list = r.body.employees.filter(e => e && clean(e.name)).map(e => ({
    name: clean(e.name), phone: clean(e.phone), email: clean(e.email), supervisor_name: clean(e.supervisor_name),
    is_supervisor: e.is_supervisor === true, login: e.login === true, offCrew: e.offCrew === true,
    offScheduler: e.offScheduler === true, logins: Array.isArray(e.logins) ? e.logins.map(clean).filter(Boolean) : [],
  }));
  return { list };
}

const findPerson = (list, name) => list.find(p => lower(p.name) === lower(name)) || null;
const cardOf = p => ({ phone: clean(p.phone), email: lower(p.email), supervisor_name: clean(p.supervisor_name) });
function personPrint(p) {
  return C.printOf(p ? { name: p.name, card: cardOf(p), logins: p.logins.map(lower).sort() } : null);
}
const sameCard = (a, b) => a.phone === b.phone && a.email === b.email && lower(a.supervisor_name) === lower(b.supervisor_name);

/** Who the directory offers as a supervisor: flagged in Roles, or already named as someone's (divisions.html directorySupervisors). */
function supervisorsOf(list) {
  const names = new Map();
  list.forEach(p => { if (p.is_supervisor) names.set(lower(p.name), p.name); });
  list.forEach(p => { if (p.supervisor_name && !names.has(lower(p.supervisor_name))) names.set(lower(p.supervisor_name), p.supervisor_name); });
  // Anyone on the directory may be typed in the box; the flagged come first.
  list.forEach(p => { if (!p.login && !names.has(lower(p.name))) names.set(lower(p.name), p.name); });
  return [...names.values()];
}

function needsOut(P, field, pick, label, kind) {
  return Object.assign(P.needs(field, pick.question, pick.choices.slice(0, R.MAX_CHOICES).map(x => ({ label: label(x), value: label(x) }))),
    { kind, division: DIVISION });
}

function pickPerson(b, list, ref, kind) {
  const P = C.preview();
  const pick = C.pickNamed(b, list, ref, { names: p => [p.name].concat(p.logins), label: p => p.name, what: 'person', where: 'on the roster' });
  return pick.hit ? { person: pick.hit } : { out: needsOut(P, 'person', pick, p => p.name, kind) };
}

// ── employees.patch.person ──────────────────────────────────────────────────

const shown = v => v || 'None';
const LABELS = { phone: 'Phone', email: 'Email', supervisor_name: 'Reports to' };
const ROW_KEY = { phone: 'phone', email: 'email', supervisor_name: 'supervisor' };

async function buildPerson(b, input, preset) {
  const kind = 'employees.patch.person';
  const P = C.preview();
  const pol = directoryPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const all = await readPeople(b.ctx);
  if (all.error) return { error: all.error };
  let person, next;
  if (preset) {
    person = findPerson(all.list, preset.name);
    if (!person) return { error: `${preset.name} is no longer on the roster.` };
    next = Object.assign({}, preset.want);
  } else {
    const p = pickPerson(b, all.list, input && input.person, kind);
    if (!p.person) return p.out;
    person = p.person;
    next = cardOf(person);
    const clear = new Set(Array.isArray(input.clear) ? input.clear : []);
    if (clear.has('phone')) next.phone = '';
    if (clear.has('email')) next.email = '';
    if (clear.has('supervisor')) next.supervisor_name = '';
    const phone = clean(input.phone);
    if (phone) {
      if (!b.inTyped(phone)) return { error: `Use the user's own number: ${phone.slice(0, 40)} is not in what they typed.` };
      next.phone = phone;
    }
    const email = clean(input.email);
    if (email) {
      if (!b.inTyped(email)) return { error: `Use the user's own address: ${email.slice(0, 60)} is not in what they typed.` };
      next.email = email;
    }
    const sup = clean(input.supervisor);
    if (sup) {
      const s = C.pickNamed(b, supervisorsOf(all.list).filter(n => lower(n) !== lower(person.name)).map(n => ({ name: n })), sup,
        { names: x => [x.name], label: x => x.name, what: 'supervisor', where: 'on the Team Directory' });
      if (!s.hit) return needsOut(P, 'supervisor', s, x => x.name, kind);
      next.supervisor_name = s.hit.name;
    }
  }
  // The handler's own reading: trimmed, an email lower-cased, never one's own supervisor.
  const norm = require('../../../employees')._test.normalizeContact(next, person.name);
  if (norm.error) return { error: `${norm.error[0].toUpperCase()}${norm.error.slice(1)}. Nothing was prepared.` };
  const after = { phone: txt(norm.fields.phone), email: txt(norm.fields.email), supervisor_name: txt(norm.fields.supervisor_name) };
  const before = cardOf(person);
  if (sameCard(before, after)) return { error: `${person.name}'s card already reads that way. Nothing was prepared.` };
  const changed = Object.keys(after).filter(k => (k === 'supervisor_name' ? lower(after[k]) !== lower(before[k]) : after[k] !== before[k]));
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Change ${person.name}'s contact card`, record: person.name,
    summary: changed.map(k => LABELS[k]).join(', ') });
  card.blocks.push({ heading: 'Team Directory', rows: [
    P.row('person', 'Person', person.name),
    ...Object.keys(after).map(k => P.row(ROW_KEY[k], LABELS[k], shown(after[k]), changed.includes(k) ? { before: shown(before[k]) } : {})),
    person.logins.length ? P.row('logins', 'Also onto the logins', person.logins.join(', ')) : null,
  ].filter(Boolean) });
  P.section(card, 'afterwards', 'Afterwards', [
    'The Team Directory shows it, and Custom Reporting\'s people with it',
    person.logins.length ? `The same card is saved onto ${C.plural(person.logins.length, 'login', 'logins')} (${person.logins.join(', ')}), as the directory saves it` : null,
    'Undo (company admins, for 24 hours while no one changes the card) puts the card back as it was',
  ]);
  card.notes.push(`A Team Directory row for ${person.name} already open for editing on another screen still holds the old card: close it there before saving.`);
  // G6: to a console that draws a card of several records, the person and
  // each login is its own record (its own PATCH, its own fingerprint and
  // before), all or nothing: a login that cannot be saved puts back what was.
  // An older console keeps the one record whose logins follow it (G3).
  if (b.ctx.multi && person.logins.length) {
    const rows = await readRows(b.ctx);
    if (rows.error) return { error: rows.error };
    const own = rowOf(rows.list, person.name);
    const items = [partItem('person', person.name, personPrint(person), own, after, person.name)];
    for (const login of person.logins) {
      const cur = rowOf(rows.list, login);
      if (cur && sameCard(cardOf(cur), after)) continue;
      items.push(partItem('login', login, rowPrint(cur ? cardOf(cur) : null), cur, after, person.name));
    }
    if (items.length > LIST_MAX) return { error: `${person.name} has more logins than one card can save. Nothing was prepared.` };
    if (items.length > 1) {
      card.sections.find(x => x.key === 'afterwards').items.unshift(`All or nothing: ${person.name}'s card is saved first, then each login. If one cannot be saved, those already saved are put back, and the card says which`);
      // Under the directory's folded card, each row the card saves, with
      // what that row holds now: a login's own row can differ from the
      // folded card (its own phone, no email), and its Undo puts back that.
      card.blocks[0].heading = 'Team Directory (as the directory shows it)';
      for (const it of items) card.blocks.push(partBlock(P, it));
    }
    return { kind, verb: 'edit', division: DIVISION, record: person.name, card, items };
  }
  return {
    kind, verb: 'edit', division: DIVISION, record: person.name, card,
    items: [{ kind, division: DIVISION, recordId: person.name, basePrint: personPrint(person), before: before, after,
      request: { call: { handler: 'employees', method: 'PATCH', query: { name: person.name }, body: after }, logins: person.logins.slice() } }],
  };
}

// ── G6: the person and each of their logins, one record each ───────────────

const EMPTY_CARD = { phone: '', email: '', supervisor_name: '' };

/** The roster's rows as stored, a login's own row included (GET without ?view, as Manage Users \u2192 Roles reads it). */
async function readRows(ctx) {
  const r = await invoke('employees', { method: 'GET', query: {}, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.employees)) {
    return { error: C.answerWords(r.body, 'The roster could not be read.'), status: r.status };
  }
  return { list: r.body.employees.filter(e => e && clean(e.name)).map(e => ({ name: clean(e.name), phone: clean(e.phone), email: clean(e.email),
    supervisor_name: clean(e.supervisor_name) })) };
}
const rowOf = (list, name) => list.find(x => lower(x.name) === lower(name)) || null;
/** One row's card, as its fingerprint (null: no row of that name). */
const rowPrint = c => C.printOf(c ? { phone: clean(c.phone), email: lower(c.email), supervisor_name: lower(c.supervisor_name) } : null);
const partLabel = item => (item && item.request && item.request.part === 'login' ? `the login ${item.record_id}` : `${item && item.record_id}'s card`);

/** One record of a person's card: the person's own row, or one login's. */
function partItem(part, name, basePrint, cur, after, person) {
  const kind = 'employees.patch.person';
  return { kind, division: DIVISION, recordId: name, basePrint, before: Object.assign({}, EMPTY_CARD, cur ? cardOf(cur) : {}), after: Object.assign({}, after),
    request: { call: { handler: 'employees', method: 'PATCH', query: { name }, body: Object.assign({}, after) }, part, person } };
}

/** One record's block on a person's card of several (G6): its row, each field as the row holds it now and as it is saved. */
function partBlock(P, item) {
  const login = item.request.part === 'login';
  const name = String(item.recordId);
  const now = Object.assign({}, EMPTY_CARD, item.before || {});
  const want = Object.assign({}, EMPTY_CARD, item.after || {});
  const changed = Object.keys(LABELS).filter(k => (k === 'supervisor_name' ? lower(want[k]) !== lower(now[k]) : want[k] !== now[k]));
  return { heading: login ? `Login ${name}` : `${name}'s own row`, rows: [
    P.row('person', login ? 'Login' : 'Person', name),
    ...(changed.length ? changed.map(k => P.row(ROW_KEY[k], LABELS[k], shown(want[k]), { before: shown(now[k]) }))
      : [P.row('unchanged', 'Card', 'Already reads this way: saved again as it is')]),
  ] };
}

/** The Undo of one record of a person's card (G6): that row put back as it was, on a card of its own. */
async function buildPersonRow(b, item, current) {
  const kind = 'employees.patch.person';
  const P = C.preview();
  const pol = directoryPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const part = item.request.part === 'login' ? 'login' : 'person';
  const name = String(item.record_id);
  let basePrint;
  if (part === 'person') {
    const all = await readPeople(b.ctx);
    if (all.error) return { error: all.error };
    const p = findPerson(all.list, name);
    if (!p) return { error: `${name} is no longer on the roster.` };
    basePrint = personPrint(p);
  } else basePrint = rowPrint(current);
  const norm = require('../../../employees')._test.normalizeContact(Object.assign({}, EMPTY_CARD, item.before || {}), name);
  if (norm.error) return { error: `${norm.error[0].toUpperCase()}${norm.error.slice(1)}. Nothing was prepared.` };
  const want = { phone: txt(norm.fields.phone), email: txt(norm.fields.email), supervisor_name: txt(norm.fields.supervisor_name) };
  const now = Object.assign({}, EMPTY_CARD, current || {});
  const changed = Object.keys(want).filter(k => (k === 'supervisor_name' ? lower(want[k]) !== lower(now[k]) : want[k] !== now[k]));
  const what = part === 'login' ? `the login ${name}` : name;
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Put back ${what}'s contact card`, record: name,
    summary: changed.map(k => LABELS[k]).join(', ') || null });
  card.blocks.push({ heading: part === 'login' ? `Login ${name}` : name, rows: [
    P.row('person', part === 'login' ? 'Login' : 'Person', name),
    ...Object.keys(want).map(k => P.row(ROW_KEY[k], LABELS[k], shown(want[k]), changed.includes(k) ? { before: shown(now[k]) } : {})),
  ] });
  P.section(card, 'afterwards', 'Afterwards', [
    'The Team Directory shows it, and Custom Reporting\'s people with it',
    'Undo (company admins, for 24 hours while no one changes the card) saves it again as it is now',
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: name, card,
    items: [{ kind, division: DIVISION, recordId: name, basePrint, before: now, after: want,
      request: { call: { handler: 'employees', method: 'PATCH', query: { name }, body: want }, part, person: item.request.person || null } }],
  };
}

const savedCard = (row, item) => `Saved ${item.record_id}'s contact card in the Team Directory.`;

async function cardsStored(sql, co, names) {
  const r = await sql`SELECT name, phone, email, supervisor_name FROM employees WHERE company_code = ${co} AND name = ANY(${names}::text[])`;
  return new Map(rowsOf(r).map(x => [x.name, { phone: clean(x.phone), email: lower(x.email), supervisor_name: clean(x.supervisor_name) }]));
}

const partDone = (row, item) => (item.request.part === 'login' ? `Saved the same card onto the login ${item.record_id}.` : savedCard(row, item));

const personRun = {
  async preflight(ctx, row, item) {
    if (item.request && item.request.part === 'login') {
      const r = await readRows(ctx);
      if (r.error) return r;
      const cur = rowOf(r.list, item.record_id);
      const card = cur ? cardOf(cur) : null;
      if (rowPrint(card) === item.base_print) return { ok: true, current: card };
      if (Number(row.attempts) > 1 && card && sameCard(card, item.after || {})) return { ok: true, current: card };
      return { stale: true, why: `The login ${item.record_id}'s card changed since this card was made. Nothing was changed.` };
    }
    const all = await readPeople(ctx);
    if (all.error) return all;
    const p = findPerson(all.list, item.record_id);
    if (!p) return { stale: true, why: `${item.record_id} is no longer on the roster. Nothing was changed.` };
    if (personPrint(p) === item.base_print) return { ok: true, current: p };
    // An earlier attempt of this card saved the person and not every login:
    // the rest is sent again (the page's "try again").
    if (Number(row.attempts) > 1 && sameCard(cardOf(p), item.after || {})) return { ok: true, current: p };
    return { stale: true, why: `${item.record_id}'s card changed since this card was made. Nothing was changed.` };
  },
  async run(ctx, row, item) {
    const call = item.request.call;
    const a = await C.runCall(ctx, call);
    if (!(a.status === 200 && a.body && a.body.ok)) return C.failure(a);
    // G6: one row, its after-print from the row the handler saved.
    if (item.request.part) {
      const e = a.body.employee || item.after || {};
      return { outcome: 'landed', answer: a, after: Object.assign({}, item.after), afterPrint: rowPrint(cardOf(e)), message: partDone(row, item) };
    }
    for (const login of (item.request.logins || [])) {
      const l = await C.runCall(ctx, call, { query: { name: login } });
      if (!(l.status === 200 && l.body && l.body.ok)) {
        return { outcome: 'error', answer: l, message: `Saved ${item.record_id}, but not the login ${login}. Confirm again to finish, or cancel.` };
      }
    }
    const all = await readPeople(ctx);
    const p = all.list ? findPerson(all.list, item.record_id) : null;
    return { outcome: 'landed', answer: a, after: Object.assign({}, item.after), afterPrint: p ? personPrint(p) : null, message: savedCard(row, item) };
  },
  async landed(sql, row, item) {
    if (item.request.part) {
      const one = (await cardsStored(sql, row.company_code, [String(item.record_id)])).get(String(item.record_id));
      if (!one || !sameCard(one, item.after || {}) || rowPrint(one) === item.base_print) return { landed: false };
      return { landed: true, after: Object.assign({}, item.after), afterPrint: rowPrint(one), message: partDone(row, item) };
    }
    const names = [item.record_id].concat(item.request.logins || []);
    const got = await cardsStored(sql, row.company_code, names);
    if (!names.every(n => got.has(n) && sameCard(got.get(n), item.after || {}))) return { landed: false };
    return { landed: true, after: Object.assign({}, item.after), afterPrint: null, message: savedCard(row, item) };
  },
  // Cancelled after an attempt saved the person and not every login: what
  // was saved stays (as the directory's own Save leaves it), and the card
  // says which, with what it was, never "Nothing was saved".
  async cancelMessage(sql, row, item) {
    const names = [item.record_id].concat(item.request.logins || []);
    const got = await cardsStored(sql, row.company_code, names);
    const saved = names.filter(n => got.has(n) && sameCard(got.get(n), item.after || {}));
    if (!saved.length) return null;
    const left = names.filter(n => !saved.includes(n));
    const was = item.before || {};
    const now = item.after || {};
    const changed = Object.keys(LABELS).filter(k => txt(was[k]) !== txt(now[k]))
      .map(k => `${LABELS[k]} was ${shown(was[k])}, now ${shown(now[k])}`);
    const who = n => (n === item.record_id ? `${n}'s card` : `the login ${n}`);
    return `Cancelled. ${saved.map(who).join(' and ')} ${saved.length === 1 ? 'was' : 'were'} already saved`
      + (changed.length ? ` (${changed.join('; ')})` : '')
      + (left.length ? `; ${left.map(who).join(' and ')} ${left.length === 1 ? 'was' : 'were'} not` : '')
      + `. To put it back, edit ${item.record_id} in the Team Directory.`;
  },
};

async function personUndoCheck(ctx, row, item) {
  // G6: one row, as the change left it.
  if (item.request && item.request.part) {
    const r = await readRows(ctx);
    if (r.error) return { reason: r.error, status: 503 };
    const cur = rowOf(r.list, item.record_id);
    if (!cur || rowPrint(cardOf(cur)) !== item.after_print) return { reason: `${partLabel(item)} changed since, so Undo is no longer offered.` };
    return { ok: true, current: cardOf(cur) };
  }
  const all = await readPeople(ctx);
  if (all.error) return { reason: all.error, status: 503 };
  const p = findPerson(all.list, item.record_id);
  if (!p || (item.after_print ? personPrint(p) !== item.after_print : !sameCard(cardOf(p), item.after || {}))) {
    return { reason: `${item.record_id}'s card changed since, so Undo is no longer offered.` };
  }
  return { ok: true, current: p };
}

function personUndo(b, row, item, check) {
  if (item.request && item.request.part) return buildPersonRow(b, item, check.current);
  return buildPerson(b, null, { name: check.current.name, want: Object.assign({}, item.before) });
}

// ── employees.patch.scheduler ───────────────────────────────────────────────

const onText = on => (on ? 'On the Scheduler' : 'Off the Scheduler');
const schedPrint = p => C.printOf(p ? { name: lower(p.name), off: Boolean(p.offScheduler || p.offCrew) } : null);

async function buildScheduler(b, input, preset) {
  const kind = 'employees.patch.scheduler';
  const P = C.preview();
  const pol = schedulerPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const all = await readPeople(b.ctx);
  if (all.error) return { error: all.error };
  let person, on;
  if (preset) {
    person = findPerson(all.list, preset.name);
    if (!person) return { error: `${preset.name} is no longer on the roster.` };
    on = preset.on;
  } else {
    const p = pickPerson(b, all.list, input && input.person, kind);
    if (!p.person) return p.out;
    person = p.person;
    if (typeof input.on !== 'boolean') return Object.assign(P.needs('on', `On the Scheduler's crew list, or off it?`, [
      { label: 'On the Scheduler', value: 'On the Scheduler' }, { label: 'Off the Scheduler', value: 'Off the Scheduler' }]), { kind, division: DIVISION });
    on = input.on;
  }
  if (person.offCrew) {
    return { refused: `${person.name} is a login marked "Not on the crew list" in the Scheduler's Login names: change it there.`, kind, division: DIVISION };
  }
  const now = !person.offScheduler;
  if (now === on) return { error: `${person.name} is already ${on ? 'on' : 'off'} the Scheduler's crew list. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: DIVISION, title: on ? `Put ${person.name} back on the Scheduler` : `Keep ${person.name} off the Scheduler`,
    record: person.name, summary: `${onText(now)} \u2192 ${onText(on)}` });
  card.blocks.push({ heading: 'Scheduler crew list', rows: [P.row('person', 'Person', person.name), P.row('scheduler', 'Scheduler', onText(on), { before: onText(now) })] });
  P.section(card, 'afterwards', 'Afterwards', [
    on ? `The Scheduler offers ${person.name} as crew again` : `The Scheduler stops offering ${person.name} as crew; days already booked stay as they are`,
    'Undo (company admins, for 24 hours while no one changes it) switches it back',
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: person.name, card,
    items: [{ kind, division: DIVISION, recordId: person.name, basePrint: schedPrint(person), before: { on: now }, after: { on },
      request: { call: { handler: 'employees', method: 'PATCH', query: { scheduler: person.name }, body: { on } } } }],
  };
}

const schedDone = (item, on) => `${item.record_id} is ${on ? 'back on' : 'now off'} the Scheduler's crew list.`;

async function offStored(sql, co, name) {
  const r = await sql`SELECT value FROM app_data WHERE key = ${`${co}:fct_off_scheduler`}`;
  const v = (rowsOf(r)[0] || {}).value;
  const people = v && typeof v === 'object' && v.people && typeof v.people === 'object' ? v.people : {};
  return Object.prototype.hasOwnProperty.call(people, lower(name));
}

const schedRun = {
  async preflight(ctx, row, item) {
    const all = await readPeople(ctx);
    if (all.error) return all;
    const p = findPerson(all.list, item.record_id);
    if (!p) return { stale: true, why: `${item.record_id} is no longer on the roster. Nothing was changed.` };
    if (schedPrint(p) !== item.base_print) return { stale: true, why: `Whether ${item.record_id} is on the Scheduler changed since this card was made. Nothing was changed.` };
    return { ok: true, current: p };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok)) return C.failure(a);
    const on = item.after.on;
    return { outcome: 'landed', answer: a, after: { on }, afterPrint: C.printOf({ name: lower(item.record_id), off: !on }), message: schedDone(item, on) };
  },
  async landed(sql, row, item) {
    const on = item.after && item.after.on;
    if ((await offStored(sql, row.company_code, item.record_id)) === !on) {
      return { landed: true, after: { on }, afterPrint: C.printOf({ name: lower(item.record_id), off: !on }), message: schedDone(item, on) };
    }
    return { landed: false };
  },
};

async function schedUndoCheck(ctx, row, item) {
  const all = await readPeople(ctx);
  if (all.error) return { reason: all.error, status: 503 };
  const p = findPerson(all.list, item.record_id);
  if (!p || schedPrint(p) !== item.after_print) return { reason: `Whether ${item.record_id} is on the Scheduler changed since, so Undo is no longer offered.` };
  return { ok: true, current: p };
}

function schedUndo(b, row, item, check) {
  return buildScheduler(b, null, { name: check.current.name, on: Boolean(item.before && item.before.on) });
}

// ── Vacation ────────────────────────────────────────────────────────────────

function yearOf(v) {
  const s = clean(v);
  if (!/^\d{4}$/.test(s)) return null;
  const n = Number(s);
  return n >= MIN_YEAR && n <= MAX_YEAR ? n : null;
}

/** The Vacation tab for a year (GET ?year=): each login with its hours, spent and left. */
async function readTab(ctx, year) {
  const r = await invoke('vacation', { method: 'GET', query: { year: String(year) }, authorization: ctx.authorization });
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.people)) {
    return { error: C.answerWords(r.body, 'The vacation hours could not be read.'), status: r.status };
  }
  return { list: r.body.people.map(p => ({
    user_id: Number(p.user_id), username: clean(p.username), person: clean(p.person),
    hours: p.hours == null ? null : Number(p.hours), approved: Number(p.approved) || 0, pending: Number(p.pending) || 0,
    updated_at: p.updated_at ? new Date(p.updated_at).toISOString() : null,
  })) };
}

const loginLabel = l => (l.person && lower(l.person) !== lower(l.username) ? `${l.username} (${l.person})` : l.username);
const vacPrint = (l, year) => C.printOf(l ? { user_id: l.user_id, year, hours: l.hours, updated_at: l.updated_at } : null);
const hoursText = h => (h == null ? 'Not tracked' : `${R.qtyText(h)} ${Number(h) === 1 ? 'hour' : 'hours'}`);
const leftOf = (h, l) => (h == null ? null : Math.round((h - l.approved - l.pending) * 100) / 100);

/** The year the user named, else a question. */
function pickYear(b, input, kind) {
  const P = C.preview();
  const raw = clean(input && input.year);
  if (raw) {
    const y = yearOf(raw);
    if (y == null) return { out: { error: `"${raw.slice(0, 10)}" is not a year from ${MIN_YEAR} to ${MAX_YEAR}.` } };
    if (!R.anchoredNumber(y, b.typed)) return { out: { error: `Use the user's own year: ${y} is not in what they typed.` } };
    return { year: y };
  }
  const now = Number(txt(b.today).slice(0, 4)) || new Date().getFullYear();
  return { out: Object.assign(P.needs('year', 'For which year?', [now, now + 1].map(y => ({ label: String(y), value: String(y) }))), { kind, division: DIVISION }) };
}

async function pickLogin(b, input, kind) {
  const P = C.preview();
  const y = pickYear(b, input, kind);
  if (y.year == null) return y;
  const tab = await readTab(b.ctx, y.year);
  if (tab.error) return { out: { error: tab.error } };
  const pick = C.pickNamed(b, tab.list, input && input.login, { names: l => [l.username, l.person], label: loginLabel, what: 'login', where: `on the ${y.year} Vacation tab` });
  if (!pick.hit) return { out: needsOut(P, 'login', pick, loginLabel, kind) };
  return { year: y.year, login: pick.hit };
}

function vacationRows(P, l, year, hours, before) {
  const left = leftOf(hours, l);
  return [
    P.row('login', 'Login', l.username),
    l.person && lower(l.person) !== lower(l.username) ? P.row('person', 'Person', l.person) : null,
    P.row('year', 'Year', String(year)),
    P.row('hours', 'Vacation hours', hoursText(hours), before !== undefined ? { before: hoursText(before) } : {}),
    P.row('approved', 'Taken (approved)', hoursText(l.approved)),
    P.row('pending', 'Waiting for approval', hoursText(l.pending)),
    left == null ? null : P.row('left', 'Left', hoursText(left)),
  ].filter(Boolean);
}

async function buildSetHours(b, input, preset) {
  const kind = 'vacation.set-hours';
  const P = C.preview();
  const pol = vacationPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let year, login, want;
  if (preset) {
    ({ year, login } = preset);
    want = preset.hours;
  } else {
    const raw = input && input.hours;
    if (raw == null || raw === '') return Object.assign(P.needs('hours', 'How many vacation hours?', []), { kind, division: DIVISION });
    want = Number(raw);
    if (!Number.isFinite(want)) return { error: 'The vacation hours must be a number.' };
    if (!R.anchoredNumber(want, b.typed)) return { error: `Use the user's own number: ${String(raw).slice(0, 20)} is not in what they typed.` };
    const p = await pickLogin(b, input, kind);
    if (!p.login) return p.out;
    ({ year, login } = p);
  }
  if (!(want >= 0 && want <= MAX_HOURS)) return { refused: `Vacation hours must be from 0 to ${MAX_HOURS}.`, kind, division: DIVISION };
  want = Math.round(want * 100) / 100;
  if (login.hours === want) return { error: `${login.username} already has ${hoursText(want)} for ${year}. Nothing was prepared.` };
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Set vacation hours · ${year}`, record: login.username,
    summary: `${login.username} · ${hoursText(login.hours)} \u2192 ${hoursText(want)}` });
  card.blocks.push({ heading: 'Vacation', rows: vacationRows(P, login, year, want, login.hours) });
  P.section(card, 'afterwards', 'Afterwards', [
    `The Vacation tab, Payroll and ${login.username}'s Timesheet show ${hoursText(want)} for ${year}`,
    login.hours == null ? `Undo (company admins, for 24 hours while no one changes it) clears it again`
      : `Undo (company admins, for 24 hours while no one changes it) sets it back to ${hoursText(login.hours)}`,
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: login.username, card,
    items: [{ kind, division: DIVISION, recordId: `${login.user_id}:${year}`, basePrint: vacPrint(login, year),
      before: { user_id: login.user_id, username: login.username, year, hours: login.hours }, after: { user_id: login.user_id, username: login.username, year, hours: want },
      request: { call: { handler: 'vacation', method: 'PUT', query: { user_id: String(login.user_id), year: String(year) }, body: { hours: want } } } }],
  };
}

async function buildClearHours(b, input, preset) {
  const kind = 'vacation.clear-hours';
  const P = C.preview();
  const pol = vacationPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let year, login;
  if (preset) ({ year, login } = preset);
  else {
    const p = await pickLogin(b, input, kind);
    if (!p.login) return p.out;
    ({ year, login } = p);
  }
  if (login.hours == null) return { error: `${login.username} has no vacation hours set for ${year}. Nothing was prepared.` };
  const typed = C.typeable(login.username);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Clear vacation hours · ${year}`, record: login.username,
    summary: `${login.username} · ${hoursText(login.hours)} \u2192 not tracked` });
  card.blocks.push({ heading: 'Vacation', rows: vacationRows(P, login, year, null, login.hours) });
  P.section(card, 'afterwards', 'Afterwards', [
    `${login.username}'s vacation is no longer tracked for ${year}: the Vacation tab, Payroll and the Timesheet show no balance`,
    'Their vacation days filed stay as they are',
    `Undo (company admins, for 24 hours while it stays clear) sets ${hoursText(login.hours)} again`,
  ]);
  card.confirm = { label: 'Clear', typed, prompt: `Type ${typed} to clear` };
  return {
    kind, verb: 'delete', division: DIVISION, record: login.username, card,
    items: [{ kind, division: DIVISION, recordId: `${login.user_id}:${year}`, basePrint: vacPrint(login, year),
      before: { user_id: login.user_id, username: login.username, year, hours: login.hours }, after: { user_id: login.user_id, username: login.username, year, hours: null },
      request: { call: { handler: 'vacation', method: 'PUT', query: { user_id: String(login.user_id), year: String(year) }, body: { hours: null } }, confirmText: typed } }],
  };
}

const vacDone = (item, h) => (h == null ? `Cleared ${item.after.username}'s vacation hours for ${item.after.year}.`
  : `Set ${item.after.username}'s vacation hours for ${item.after.year} to ${hoursText(h)}.`);

async function storedHours(sql, co, userId, year) {
  const r = await sql`SELECT hours::float8 AS hours, updated_at FROM vacation_allowances WHERE company_code = ${co} AND user_id = ${userId} AND year = ${year}`;
  const x = rowsOf(r)[0];
  return x ? { hours: Number(x.hours), updated_at: x.updated_at ? new Date(x.updated_at).toISOString() : null } : null;
}

const vacRun = {
  async preflight(ctx, row, item) {
    const year = item.before.year;
    const tab = await readTab(ctx, year);
    if (tab.error) return tab;
    const l = tab.list.find(x => x.user_id === Number(item.before.user_id));
    const now = l ? vacPrint(l, year) : C.printOf({ user_id: Number(item.before.user_id), year, hours: null, updated_at: null });
    if (now !== item.base_print) return { stale: true, why: `${item.before.username}'s vacation hours for ${year} changed since this card was made. Nothing was changed.` };
    return { ok: true, current: l };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok)) return C.failure(a);
    const h = a.body.hours == null ? null : Number(a.body.hours);
    const at = a.body.updated_at ? new Date(a.body.updated_at).toISOString() : null;
    const after = Object.assign({}, item.after, { hours: h });
    return { outcome: 'landed', answer: a, after, afterPrint: C.printOf({ user_id: Number(item.after.user_id), year: item.after.year, hours: h, updated_at: at }),
      message: vacDone(item, h) };
  },
  async landed(sql, row, item) {
    const s = await storedHours(sql, row.company_code, Number(item.after.user_id), item.after.year);
    const want = item.after.hours;
    const ok = want == null ? !s : Boolean(s) && s.hours === want && C.printOf({ user_id: Number(item.after.user_id), year: item.after.year, hours: s.hours, updated_at: s.updated_at }) !== item.base_print;
    if (!ok) return { landed: false };
    return { landed: true, after: Object.assign({}, item.after),
      afterPrint: C.printOf({ user_id: Number(item.after.user_id), year: item.after.year, hours: want, updated_at: s ? s.updated_at : null }), message: vacDone(item, want) };
  },
  goneMessage() { return 'That login is gone. Nothing was changed.'; },
  /**
   * G6: every figure of a card of several read at once (the Vacation tab once
   * per year), each compared as preflight compares it: a card of 25 figures
   * reads the tab once, not 25 times. A Map seq -> preflight's answer.
   */
  async preflightMany(ctx, row, items) {
    const out = new Map();
    const years = [...new Set(items.map(i => i.before && i.before.year))];
    for (const year of years) {
      const tab = await readTab(ctx, year);
      for (const item of items.filter(i => i.before && i.before.year === year)) {
        if (tab.error) { out.set(item.seq, tab); continue; }
        const l = tab.list.find(x => x.user_id === Number(item.before.user_id));
        const now = l ? vacPrint(l, year) : C.printOf({ user_id: Number(item.before.user_id), year, hours: null, updated_at: null });
        out.set(item.seq, now !== item.base_print
          ? { stale: true, why: `${item.before.username}'s vacation hours for ${year} changed since this card was made. Nothing was changed.` }
          : { ok: true, current: l });
      }
    }
    return out;
  },
};

async function vacUndoCheck(ctx, row, item) {
  const year = item.after.year;
  const tab = await readTab(ctx, year);
  if (tab.error) return { reason: tab.error, status: 503 };
  // A login with no hours, off the Timesheet and with nothing filed, is not
  // listed on the tab: it reads as not tracked.
  const l = tab.list.find(x => x.user_id === Number(item.after.user_id))
    || { user_id: Number(item.after.user_id), username: item.after.username, person: '', hours: null, approved: 0, pending: 0, updated_at: null };
  if (vacPrint(l, year) !== item.after_print) return { reason: `${item.after.username}'s vacation hours for ${year} changed since, so Undo is no longer offered.` };
  return { ok: true, current: l };
}

function vacUndo(b, row, item, check) {
  const was = item.before && item.before.hours;
  const preset = { year: item.after.year, login: check.current };
  if (was == null) return buildClearHours(b, null, preset);
  return buildSetHours(b, null, Object.assign(preset, { hours: Number(was) }));
}

// ── vacation.copy-year ──────────────────────────────────────────────────────

async function copyPlan(ctx, from, to) {
  const [a, z] = await Promise.all([readTab(ctx, from), readTab(ctx, to)]);
  if (a.error || z.error) return { error: a.error || z.error };
  const have = new Set(z.list.filter(l => l.hours != null).map(l => l.user_id));
  const get = a.list.filter(l => l.hours != null && !have.has(l.user_id));
  return { get, have: [...have].sort((x, y) => x - y) };
}
const copyPrint = plan => C.printOf({ get: plan.get.map(l => [l.user_id, l.hours]), have: plan.have });

async function buildCopy(b, input) {
  const kind = 'vacation.copy-year';
  const P = C.preview();
  const pol = vacationPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const from = yearOf(input && input.from), to = yearOf(input && input.to);
  if (from == null || to == null) return { error: `Give two years from ${MIN_YEAR} to ${MAX_YEAR}, as the user typed them.` };
  if (from === to) return { error: 'The years to copy from and into must be different.' };
  if (!R.anchoredNumber(from, b.typed) || !R.anchoredNumber(to, b.typed)) return { error: 'Use the user\'s own years: both must be in what they typed.' };
  const plan = await copyPlan(b.ctx, from, to);
  if (plan.error) return { error: plan.error };
  if (!plan.get.length) return { error: `No login has hours for ${from} without hours for ${to}, so there is nothing to copy. Nothing was prepared.` };
  const names = plan.get.map(l => `${l.username}: ${hoursText(l.hours)}`);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Copy vacation hours · ${from} \u2192 ${to}`, record: `${from} \u2192 ${to}`,
    summary: `${C.plural(plan.get.length, 'login', 'logins')} get ${to} hours` });
  card.blocks.push({ heading: 'Vacation', rows: [P.row('from', 'Copy from', String(from)), P.row('to', 'Into', String(to)),
    P.row('count', 'Logins that get a figure', String(plan.get.length))] });
  P.section(card, 'logins', `Get their ${from} hours for ${to}`, names.slice(0, LIST_MAX).concat(names.length > LIST_MAX ? [`and ${names.length - LIST_MAX} more`] : []));
  P.section(card, 'afterwards', 'Afterwards', [
    `A login that already has hours for ${to} keeps them`,
    plan.get.length > COPY_UNDO_MAX
      ? `No Undo from chat for a copy into more than ${COPY_UNDO_MAX} logins (one card takes back at most ${COPY_UNDO_MAX} figures): each figure can be changed or cleared on the Vacation tab`
      : `Undo (company admins, for 24 hours while no one changes the copied figures) clears the ${to} figures this copy made`,
  ]);
  return {
    kind, verb: 'create', division: DIVISION, record: card.record, card,
    items: [{ kind, division: DIVISION, recordId: `${from}:${to}`, basePrint: copyPrint(plan), before: { from, to, have: plan.have },
      after: { from, to, users: plan.get.map(l => l.user_id) },
      request: { call: { handler: 'vacation', method: 'POST', query: { action: 'copy', from: String(from), to: String(to) }, body: {} } } }],
  };
}

/**
 * The rows a copy made (G6): for its logins, in the year it copied into, set
 * by the user who asked, since the card was made. Read straight from the
 * table (the confirm, and landed() which holds no sign-in), so its Undo
 * clears only figures the copy itself wrote.
 */
async function copiedRows(sql, co, item, since, actorId) {
  const ids = (item.after.users || []).map(Number);
  if (!ids.length || actorId == null) return [];
  const r = await sql`
    SELECT v.user_id, v.hours::float8 AS hours, v.set_by_user_id, v.updated_at, u.username
    FROM vacation_allowances v LEFT JOIN users u ON u.id = v.user_id AND u.company_code = v.company_code
    WHERE v.company_code = ${co} AND v.year = ${item.after.to} AND v.user_id = ANY(${ids}::int[])
      AND v.set_by_user_id = ${Number(actorId)} AND v.created_at >= ${since}::timestamptz
    ORDER BY v.user_id
  `;
  return rowsOf(r).map(x => ({ user_id: Number(x.user_id), username: clean(x.username), hours: Number(x.hours), set_by: Number(x.set_by_user_id),
    updated_at: x.updated_at ? new Date(x.updated_at).toISOString() : null }));
}
const isoOf = v => (v ? new Date(v).toISOString() : new Date(0).toISOString());
// A copy's Undo is one card that clears each figure it made, all or nothing:
// at most a card's records (store.LIMITS.recordsPerCard), so it can finish in
// one confirm. A larger copy has no Undo from chat.
const COPY_UNDO_MAX = LIST_MAX;

const copyRun = {
  async preflight(ctx, row, item) {
    const plan = await copyPlan(ctx, item.before.from, item.before.to);
    if (plan.error) return plan;
    if (copyPrint(plan) !== item.base_print) return { stale: true, why: `The vacation hours for ${item.before.from} or ${item.before.to} changed since this card was made. Nothing was copied.` };
    return { ok: true, current: plan };
  },
  async run(ctx, row, item) {
    const a = await C.runCall(ctx, item.request.call);
    if (!(a.status === 200 && a.body && a.body.ok)) return C.failure(a);
    const n = Number(a.body.copied) || 0;
    // What its Undo may clear (G6): the rows this copy wrote, as it wrote them.
    const rows = await copiedRows(ctx.sql, ctx.authz.companyCode, item, isoOf(row.created_at), ctx.authz.userId).catch(() => null);
    return { outcome: 'landed', answer: a, after: Object.assign({}, item.after, { copied: n }, rows ? { rows } : {}), afterPrint: null,
      message: `Copied ${item.after.from} vacation hours into ${item.after.to} for ${C.plural(n, 'login', 'logins')}.` };
  },
  async landed(sql, row, item) {
    const ids = (item.after.users || []).map(Number);
    const r = await sql`SELECT COUNT(*)::int AS n FROM vacation_allowances WHERE company_code = ${row.company_code} AND year = ${item.after.to} AND user_id = ANY(${ids}::int[])`;
    if ((rowsOf(r)[0] || {}).n !== ids.length) return { landed: false };
    const rows = await copiedRows(sql, row.company_code, item, isoOf(row.created_at), row.user_id).catch(() => null);
    return { landed: true, after: Object.assign({}, item.after, rows ? { rows } : {}), afterPrint: null,
      message: `Copied ${item.after.from} vacation hours into ${item.after.to} for ${C.plural(ids.length, 'login', 'logins')}.` };
  },
};

// ── vacation.copy-year.undo (G6) ────────────────────────────────────────────
// A copy's Undo: each figure the copy wrote cleared (PUT hours: null, the tab's
// own "clear"), only while it still holds the copied hours, set by the user
// who copied, untouched since; one changed figure refuses the whole Undo. One
// card of several records (one per login), all or nothing: a clear that fails
// part way sets back those already cleared (vacation.set-hours). Red: the
// figures go; the year copied into is typed to confirm.

async function storedFor(sql, co, year, ids) {
  const r = await sql`SELECT user_id, hours::float8 AS hours, set_by_user_id, updated_at FROM vacation_allowances
    WHERE company_code = ${co} AND year = ${year} AND user_id = ANY(${ids.map(Number)}::int[])`;
  return new Map(rowsOf(r).map(x => [Number(x.user_id), { hours: Number(x.hours), set_by: x.set_by_user_id == null ? null : Number(x.set_by_user_id),
    updated_at: x.updated_at ? new Date(x.updated_at).toISOString() : null }]));
}

async function copyUndoCheck(ctx, row, item) {
  const rows = item.after && Array.isArray(item.after.rows) ? item.after.rows : [];
  const to = item.after && item.after.to;
  if (!rows.length) return { reason: 'There is nothing to undo on this card.' };
  const tab = await readTab(ctx, to);
  if (tab.error) return { reason: tab.error, status: 503 };
  const now = await storedFor(ctx.sql, ctx.authz.companyCode, to, rows.map(r => r.user_id));
  const logins = [];
  for (const r of rows) {
    const s = now.get(Number(r.user_id));
    const l = tab.list.find(x => x.user_id === Number(r.user_id));
    if (!s || !l || s.hours !== Number(r.hours) || s.set_by !== Number(r.set_by) || s.updated_at !== r.updated_at || l.hours !== s.hours) {
      return { reason: `${(l && l.username) || r.username || 'A login'}'s ${to} vacation hours changed since the copy, so Undo is no longer offered. Change them on the Vacation tab.` };
    }
    logins.push(Object.assign({}, l, { set_by: s.set_by }));
  }
  return { ok: true, current: { from: item.after.from, to, logins } };
}

function buildCopyBack(b, { from, to, logins }) {
  const kind = 'vacation.copy-year.undo';
  const P = C.preview();
  const pol = vacationPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  const typed = String(to);
  const card = P.baseCard(b, { kind, division: DIVISION, title: `Take back copied vacation hours \u00b7 ${from} \u2192 ${to}`, record: `${from} \u2192 ${to}`,
    summary: `${C.plural(logins.length, 'login', 'logins')} lose the ${to} hours the copy gave them` });
  card.blocks.push({ heading: 'Vacation', rows: [P.row('from', 'Copied from', String(from)), P.row('to', 'Into', String(to)),
    P.row('count', 'Figures cleared', String(logins.length))] });
  if (logins.length > COPY_UNDO_MAX) return { error: `This copy gave ${logins.length} logins a figure: one card takes back at most ${COPY_UNDO_MAX}. Change them on the Vacation tab.` };
  // Every figure it clears is named (a red card never says "and N more").
  P.section(card, 'logins', `Cleared for ${to}`, logins.map(l => `${l.username}: ${hoursText(l.hours)} \u2192 not tracked`));
  P.section(card, 'afterwards', 'Afterwards', [
    `All or nothing: the figures are cleared one at a time. If one cannot be, those already cleared are set again, and the card says which`,
    `If anyone changed one of these ${to} figures since the copy, nothing is cleared`,
    'Their vacation days filed stay as they are',
    'Undo (company admins, for 24 hours while no one changes them) sets the copied figures again',
  ]);
  card.confirm = { label: 'Take back', typed, prompt: `Type ${typed} to take the copied hours back` };
  return {
    kind, verb: 'delete', division: DIVISION, record: card.record, card,
    items: logins.map(l => ({ kind, division: DIVISION, recordId: `${l.user_id}:${to}`, basePrint: vacPrint(l, to),
      before: { user_id: l.user_id, username: l.username, year: to, hours: l.hours, set_by: l.set_by },
      after: { user_id: l.user_id, username: l.username, year: to, hours: null },
      request: { call: { handler: 'vacation', method: 'PUT', query: { user_id: String(l.user_id), year: String(to) }, body: { hours: null } }, confirmText: typed } })),
  };
}

const setByCopier = (s, item) => Boolean(s) && s.set_by === Number(item.before.set_by);
const notCopierWhy = item => `${item.before.username}'s vacation hours for ${item.before.year} changed since this card was made. Nothing was changed.`;
const copyBackRun = Object.assign({}, vacRun, {
  async preflight(ctx, row, item) {
    const pre = await vacRun.preflight(ctx, row, item);
    if (!pre.ok) return pre;
    // Set by the user who copied, as the copy left it (the tab does not show who set it).
    const s = (await storedFor(ctx.sql, ctx.authz.companyCode, item.before.year, [item.before.user_id])).get(Number(item.before.user_id));
    if (!setByCopier(s, item)) return { stale: true, why: notCopierWhy(item) };
    return pre;
  },
  // The same, every figure at once: the tab once, the table once per year.
  async preflightMany(ctx, row, items) {
    const out = await vacRun.preflightMany(ctx, row, items);
    for (const year of [...new Set(items.map(i => i.before && i.before.year))]) {
      const mine = items.filter(i => i.before && i.before.year === year && out.get(i.seq) && out.get(i.seq).ok);
      if (!mine.length) continue;
      const stored = await storedFor(ctx.sql, ctx.authz.companyCode, year, mine.map(i => i.before.user_id));
      for (const item of mine) {
        if (!setByCopier(stored.get(Number(item.before.user_id)), item)) out.set(item.seq, { stale: true, why: notCopierWhy(item) });
      }
    }
    return out;
  },
});

// ── The registry entries ────────────────────────────────────────────────────

const noUndo = () => ({ reason: 'No Undo for this change.' });
const company = (rows, sections) => C.cardFields({ admin: { rows, sections }, platform: { rows, sections } });
const PERSON_FIELDS = company(['person', 'phone', 'email', 'supervisor', 'logins', 'scheduler'], ['afterwards']);
const VAC_FIELDS = company(['login', 'person', 'year', 'hours', 'approved', 'pending', 'left', 'from', 'to', 'count'], ['afterwards', 'logins']);

function spec(key, o) {
  return Object.assign({
    key, family: o.family, records: o.records, verb: o.verb, danger: Boolean(o.danger), tool: o.tool || null,
    policy: o.policy, cardFields: o.fields,
    inverse: o.inverse,
    noUndoAtLevel: () => 'Undo is not available at your level. A company admin can change it in Manage System.',
    confirmText: o.danger ? o.confirmText : null,
    touched: o.touched,
    undoCheck: o.undoCheck || noUndo, buildUndo: o.buildUndo || (() => ({ error: 'No Undo for this change.' })),
  }, o.run);
}

const peopleTouched = (row, item) => ({ kind: 'people', divisions: [DIVISION], ids: [String(item.record_id)] });
const vacTouched = (row, item) => ({ kind: 'vacation', divisions: [DIVISION],
  ids: (item.after && Array.isArray(item.after.users) ? item.after.users : [item.after && item.after.user_id]).filter(x => x != null).map(String) });

const KINDS = {
  'employees.patch.person': spec('employees.patch.person', { family: 'people', records: 'people', verb: 'edit', tool: 'propose_person_contact_change',
    policy: directoryPolicy, fields: PERSON_FIELDS, inverse: () => 'employees.patch.person', touched: peopleTouched,
    undoCheck: personUndoCheck, buildUndo: personUndo, run: personRun }),
  'employees.patch.scheduler': spec('employees.patch.scheduler', { family: 'people', records: 'people', verb: 'edit', tool: 'propose_scheduler_crew_change',
    policy: schedulerPolicy, fields: PERSON_FIELDS, inverse: () => 'employees.patch.scheduler', touched: peopleTouched,
    undoCheck: schedUndoCheck, buildUndo: schedUndo, run: schedRun }),
  'vacation.set-hours': spec('vacation.set-hours', { family: 'vacation', records: 'vacation', verb: 'edit', tool: 'propose_vacation_hours',
    policy: vacationPolicy, fields: VAC_FIELDS,
    inverse: item => (item && item.before && item.before.hours == null && item.before.user_id != null ? 'vacation.clear-hours' : 'vacation.set-hours'),
    touched: vacTouched, undoCheck: vacUndoCheck, buildUndo: vacUndo, run: vacRun }),
  'vacation.clear-hours': spec('vacation.clear-hours', { family: 'vacation', records: 'vacation', verb: 'delete', danger: true, tool: 'propose_vacation_clear',
    policy: vacationPolicy, fields: VAC_FIELDS, inverse: () => 'vacation.set-hours', confirmText: rec => txt(rec && (rec.username || rec)),
    touched: vacTouched, undoCheck: vacUndoCheck, buildUndo: vacUndo, run: vacRun }),
  'vacation.copy-year': spec('vacation.copy-year', { family: 'vacation', records: 'vacation', verb: 'create', tool: 'propose_vacation_copy_year',
    policy: vacationPolicy, fields: VAC_FIELDS,
    // G6: Undo clears what the copy wrote; a copy done before kept no list of it.
    // More figures than one card takes back: no Undo from chat (noUndoNote).
    inverse: item => (item && item.after && Array.isArray(item.after.rows) && item.after.rows.length && item.after.rows.length <= COPY_UNDO_MAX
      ? 'vacation.copy-year.undo' : null),
    touched: vacTouched, undoCheck: copyUndoCheck, buildUndo: (b, row, item, check) => buildCopyBack(b, check.current), run: copyRun }),
  'vacation.copy-year.undo': spec('vacation.copy-year.undo', { family: 'vacation', records: 'vacation', verb: 'delete', danger: true,
    policy: vacationPolicy, fields: VAC_FIELDS, inverse: () => 'vacation.set-hours', confirmText: rec => txt(rec && (rec.to || rec)),
    touched: vacTouched, undoCheck: vacUndoCheck, buildUndo: vacUndo, run: copyBackRun }),
};
KINDS['vacation.copy-year'].noUndoNote = item => (item && item.after && Array.isArray(item.after.rows) && item.after.rows.length > COPY_UNDO_MAX
  ? `No Undo from chat for a copy into more than ${COPY_UNDO_MAX} logins: each figure can be changed or cleared on the Vacation tab.`
  : 'No Undo from chat: each figure can be changed or cleared on the Vacation tab.');
/**
 * G6: when its Undo card, failing part way, sets a figure back (the put-back,
 * vacation.set-hours), the figure is as the copy left it but saved again: its
 * saved time is re-stamped on the copy, so the copy's own Undo stays offered.
 * Only while it holds the copied hours and was set by the user who copied.
 */
KINDS['vacation.copy-year'].restamp = async (sql, parent, pItems, item, res) => {
  const p = pItems[0];
  if (!p || p.status !== 'done' || !p.after || !Array.isArray(p.after.rows)) return [];
  const uid = Number(item && item.before && item.before.user_id);
  if (!uid || Number(item.before.year) !== Number(p.after.to)) return [];
  const rows = p.after.rows.map(r => Object.assign({}, r));
  const r = rows.find(x => Number(x.user_id) === uid);
  if (!r) return [];
  const s = (await storedFor(sql, parent.company_code, p.after.to, [uid])).get(uid);
  if (!s || s.hours !== Number(r.hours) || s.set_by !== Number(r.set_by)) return [];
  r.updated_at = s.updated_at;
  return [{ seq: p.seq, status: p.status, after: Object.assign({}, p.after, { rows }) }];
};
// G6: several records on one card. A person's card and their logins; the
// figures a copy wrote, cleared by its Undo (red: that one copy's take-back,
// the year typed once) and set again by that card's own Undo.
const vacLabel = item => txt((item && ((item.before && item.before.username) || (item.after && item.after.username))) || 'a login');
// Under each record's name, who it is and what changes; the lines every
// record's card carries said once, of them all.
const MANY_LINES = [
  [/^The Team Directory shows it, and Custom Reporting's people with it$/, 'The Team Directory shows them, and Custom Reporting\'s people with them'],
  [/^Undo \(company admins, for 24 hours while no one changes the card\) saves it again as it is now$/,
    'Undo (company admins, for 24 hours while no one changes the cards) saves them again as they are now'],
  [/^Undo \(company admins, for 24 hours while no one changes it\) clears it again$/, 'Undo (company admins, for 24 hours while no one changes them) clears them again'],
  [/^Undo \(company admins, for 24 hours while no one changes it\) sets it back to /, 'Undo (company admins, for 24 hours while no one changes them) sets them back to '],
];
const manyLines = t => MANY_LINES.reduce((s, [re, to]) => s.replace(re, to), String(t));
Object.assign(KINDS['employees.patch.person'], { multi: { max: LIST_MAX, noun: 'records', one: 'record', identity: ['person', 'unchanged'], plural: manyLines }, label: partLabel });
Object.assign(KINDS['vacation.copy-year.undo'], { multi: { max: COPY_UNDO_MAX, noun: 'figures', one: 'figure', red: true }, label: vacLabel });
Object.assign(KINDS['vacation.set-hours'], { multi: { max: COPY_UNDO_MAX, noun: 'figures', one: 'figure', identity: ['login', 'person', 'year', 'left'], plural: manyLines },
  label: vacLabel });

const BUILDERS = {
  propose_person_contact_change: buildPerson,
  propose_scheduler_crew_change: buildScheduler,
  propose_vacation_hours: buildSetHours,
  propose_vacation_clear: buildClearHours,
  propose_vacation_copy_year: buildCopy,
};

module.exports = { DIVISION, TOOLS, KINDS, BUILDERS, directoryPolicy, schedulerPolicy, vacationPolicy,
  _test: { cardOf, personPrint, supervisorsOf, loginLabel, vacPrint, yearOf, copyPrint } };
