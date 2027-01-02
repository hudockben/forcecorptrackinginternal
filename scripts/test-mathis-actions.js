#!/usr/bin/env node
'use strict';
/**
 * Mathis change cards, the parts that need no database (PLAN-actions 4):
 *
 *   - the intent gate: which messages may be offered change tools, delete
 *     tools only with a delete word, help questions never, "change order"
 *     not mistaken for a change to an order, an open question's follow-up;
 *   - old widgets: no 'action' claimed, no tools — and the tools are an
 *     'action' render, so a widget that did not claim it is refused them;
 *   - the registry: strict schemas (additionalProperties false, capped
 *     strings), the sharing ledger key on every tool and never sent to the
 *     API, the division enum limited to what the login may write;
 *   - the policy against the server's poCapabilities and the page's own
 *     capsFor (lifted from purchase-orders.html), for every level;
 *   - the card filter: rows and sections off the allow-list dropped, tagged
 *     items by tier, underscore keys never out, the model's copy carrying no
 *     action id;
 *   - anchoring: numbers, dates and names must be in what the user typed;
 *   - the row kinds (PR 3, G1: Turf Procurement rows, "Create PO from
 *     selected", Turf supplier contacts): each kind complete in kinds/, its
 *     tools offered only by its own intent family (delete only with a delete
 *     word, never to a question or an older widget), the PO tools exactly as
 *     before for every PO phrase, the policy at every level (levelFor read
 *     only behind hasDivisionAccess), and the card filter's row-kind tier;
 *   - G2 (a job's Documents, Home tab deadlines, the hours a work day) and G3
 *     (the Team Directory, the Scheduler's crew list, vacation hours, custom
 *     reports and their schedules, Auto Reports, report contacts, the report
 *     branding, Safety Center documents, the Scheduler board's rows): which
 *     messages open them, who may at every level (never looser than the
 *     handler or the page), what each tool can never carry, and which pages
 *     read each kind again;
 *   - G4 (one's own timesheet entries; payroll's edit, lunch break, rate
 *     refresh and coding): the same, with the policy checked against the
 *     handler's own grants (canSubmit, payrollAccess), and no rate or labor
 *     dollar on any tool or on a coder's card.
 *   - G7 (the floating panel claims 'action'): the widget's claim, lifted
 *     from mathis.js (the panel claims 'action' and 'multi', never 'files',
 *     and only on a page that lists what it reads again); the request's
 *     `listens` (known kinds only, at most 30 read); every kind a page lists
 *     known to the server; and a panel's turn offered only the tools whose
 *     card announces a kind its page listens for, change requests only,
 *     deletes only for a delete, the console's offer unchanged.
 *
 * Run: node scripts/test-mathis-actions.js
 */

const path = require('path');
const fs   = require('fs');
const vm   = require('vm');
const ROOT = path.resolve(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';

const { requireFn } = require('./lib/fn-source');
const actions = require(path.join(ROOT, 'api/lib/mathis-actions'));
const auth    = require(path.join(ROOT, 'api/lib/auth.js'));
const mctx    = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const tools_  = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const { intent, registry, policy, preview } = actions;
const R = actions.resolve;

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined ? '  — ' + JSON.stringify(d).slice(0, 600) : '')); }
};
const section = t => console.log('\n' + t);

const authzOf = (roles, extra) => mctx.authzFrom(Object.assign({ userId: 7, username: 'sam.t', companyCode: 'ACME', role: 'level1', divisionRoles: roles }, extra || {}));

// ── Intent ──────────────────────────────────────────────────────────────────
section('Which messages are asking for a change');
const CHANGE = [
  'make a PO to Acme Aggregates for 100 tons of #57 stone',
  'create a purchase order for Northfield Park – Field 2',
  'add a delivery to PO-0043: 40 tons on 12/21',
  'mark PO-0043 approved',
  'change the vendor on po 43 to Acme Aggregates',
  'record the invoice for PO-0043',
  'move PO-0043 to paving',
  'set the status of the order for sand to closed',
  'get rid of po 43',
];
const NOT = [
  "what's new on Northfield?",
  'how do I record a delivery?',
  'how can I add a PO?',
  'where do I change the vendor on an order?',
  'what is PO-0043?',
  'show me the open POs',
  'who can delete purchase orders?',
  'why did PO-0043 change?',
  'can I make a PO?',
  'add the change order for Field 2 to my report',
  'we used #57 stone today',
];
for (const m of CHANGE) ok(`"${m}" is a change`, intent.readIntent(m).change, intent.readIntent(m));
for (const m of NOT) ok(`"${m}" is not`, !intent.readIntent(m).change, intent.readIntent(m));
ok('"delete PO-0043" opens the delete tools', intent.readIntent('delete PO-0043').del);
ok('"remove the 12/21 delivery from PO-0043" opens them too', intent.readIntent('remove the 12/21 delivery from PO-0043').del);
ok('"change the qty on PO-0043" does not', !intent.readIntent('change the qty on PO-0043').del);
ok('"cancel PO-0043" is a change with no delete, and asks which was meant', (() => {
  const r = intent.readIntent('cancel PO-0043'); return r.change && !r.del && r.cancelOnly;
})());
ok('"how do I delete a PO?" is help, no delete', (() => {
  const r = intent.readIntent('how do I delete a PO?'); return r.help && !r.change && !r.del;
})());

section('The gate');
const CONSOLE = ['query', 'library', 'open', 'action'];
const OLD = ['query', 'library', 'open'];
const g = (message, o) => intent.gate(Object.assign({ message, renders: CONSOLE, threadOwned: true, shared: false, needs: null }, o || {}));
ok('a change in the console: tools, no delete', g('make a PO for sand on Riverside Complex').offer && !g('make a PO for sand on Riverside Complex').del);
ok('an older widget (no "action"): no tools', !g('make a PO for sand on Riverside Complex', { renders: OLD }).offer);
ok('no renders sent at all (the oldest pages): no tools', !g('make a PO for sand on Riverside Complex', { renders: undefined }).offer);
ok('someone else\'s thread: no tools', !g('make a PO for sand', { threadOwned: false }).offer);
ok('a shared or seeded conversation: no tools', !g('make a PO for sand', { shared: true }).offer);
ok('"what\'s new on Northfield?": no tools', !g("what's new on Northfield?").offer);
ok('"how do I record a delivery?": no tools', !g('how do I record a delivery?').offer);
const needsCreate = { kind: 'po.create', card: { needs: { field: 'job' } } };
const needsCancel = { kind: 'po.edit', card: { needs: { field: 'cancel', allowDelete: true } } };
const needsDelete = { kind: 'po.delete', card: { needs: { field: 'division' } } };
ok('an answer to an open question ("Northfield Park – Field 2"): that kind only', (() => {
  const r = g('Northfield Park – Field 2', { needs: needsCreate }); return r.offer && !r.del && r.kinds.join() === 'po.create';
})());
ok('...and only in the console', !g('Northfield Park – Field 2', { needs: needsCreate, renders: OLD }).offer);
ok('an answer to "Delete it, or mark it Closed?": the delete tool too', (() => {
  const r = g('the first one', { needs: needsCancel }); return r.offer && r.del && r.kinds.includes('po.delete');
})());
ok('an answer to a delete card\'s question: delete', g('Paving', { needs: needsDelete }).del);
ok('a create question never opens delete, even if the answer says "remove"', !g('remove the tax', { needs: needsCreate }).del,
  g('remove the tax', { needs: needsCreate }));

// Questions about the records ask for nothing to change: no tools, and
// never the delete tools. Past forms ("closed", "deleted") describe a record.
section('Questions about the records get no change tools');
const READS = [
  'Which orders were closed last week?',
  'Who deleted PO-0043?',
  'Did anyone delete PO-0043 yesterday?',
  'Show me the deleted purchase orders in Turf',
  'List the POs approved this month',
  'When was PO-0118 updated?',
  'Was the Acme order approved?',
  'Were any deliveries removed from PO-0043?',
  'Has PO-0043 been closed?',
  'Have the Acme orders been approved?',
  'how many deliveries were recorded on Northfield this week',
  'How much was invoiced on PO-0043?',
  'Does PO-0043 have a delivery on 12/21?',
  'Summarize the deliveries added this week',
  'PO-0043 was deleted by mistake',
  'the orders we closed yesterday',
];
for (const m of READS) {
  const r = g(m);
  ok(`"${m}": no tools, no delete`, !r.offer && !r.del, { offer: r.offer, del: r.del, intent: r.intent });
}
// Asked as a question to Mathis, a request still counts.
const ASKS = [
  ['can you close PO-0043?', false], ['could you add a delivery to PO-0043: 40 tons on 12/21', false],
  ['would you mark PO-0043 approved', false], ['please delete PO-0043', true],
  ['Will you remove the 12/21 delivery from PO-0043?', true], ['create a purchase order for Northfield Park – Field 2', false],
];
for (const [m, del] of ASKS) {
  const r = g(m);
  ok(`"${m}": still a change${del ? ', with the delete tools' : ''}`, r.offer && r.del === del, { offer: r.offer, del: r.del });
}

// A choice button sends its text as if typed, and that text is a record's
// (a job's name, an order's title): it answers the open question and is never
// read for change or delete words of its own.
section('A choice sent back opens only its own question\'s kind');
const jobQuestion = { kind: 'po.create', card: { needs: { field: 'job', question: 'Which job?', choices: [
  { label: 'Northfield Park – remove PO-0007', value: 'Northfield Park – remove PO-0007' },
  { label: 'Riverside Complex', value: 'Riverside Complex' }] } } };
const orderQuestion = { kind: 'po.edit', card: { needs: { field: 'po', question: 'Which purchase order did you mean?', choices: [
  { label: 'PO-0012 · delete the old order and make a new PO · Turf', value: 'delete the old order and make a new PO' }] } } };
for (const [m, q, what] of [
  ['Northfield Park – remove PO-0007', jobQuestion, 'a job\'s name'],
  ['northfield park – remove po-0007.', jobQuestion, 'the same, in other case and with a stop'],
  ['delete the old order and make a new PO', orderQuestion, 'an untitled order\'s description'],
]) {
  const r = g(m, { needs: q });
  ok(`${what} sent back as a choice: only ${q.kind}, no delete`, r.offer && !r.del && Array.isArray(r.kinds) && r.kinds.join() === q.kind,
    { offer: r.offer, del: r.del, kinds: r.kinds });
}
ok('a server-written choice of a delete question still opens the delete tool', (() => {
  const q = { kind: 'po.edit', card: { needs: { field: 'cancel', allowDelete: true, choices: [
    { label: 'Mark PO-0043 Closed', value: 'Mark PO-0043 closed' }, { label: 'Delete PO-0043', value: 'Delete PO-0043' }] } } };
  const r = g('Delete PO-0043', { needs: q });
  return r.offer && r.del && (r.kinds === null || (r.kinds.includes('po.delete') && r.kinds.includes('po.edit')));
})());
ok('words the user typed beside a choice are their own request', (() => {
  const r = g('Riverside Complex, and delete PO-0008', { needs: jobQuestion }); return r.offer && r.del && r.kinds === null;
})());

section('Tools are an "action" render');
ok('RENDER_CAPS includes "action"', tools_.RENDER_CAPS.includes('action'));
for (const t of registry.TOOLS) {
  ok(`${t.name}: refused to a widget without "action"`, tools_.needsUnclaimedRender(t.name, OLD) === true);
  ok(`${t.name}: allowed to one with it`, tools_.needsUnclaimedRender(t.name, CONSOLE) === false);
}

// ── Registry ────────────────────────────────────────────────────────────────
section('The registry');
const ALL_KINDS = ['po.create', 'po.create.from_daily', 'po.edit', 'po.move', 'po.delivery', 'po.delete', 'po.delivery.delete', 'po.restore', 'po.delivery.restore'];
ok('every purchase-order kind but the receipt scans is registered', ALL_KINDS.every(k => registry.KINDS.includes(k))
  && !registry.KINDS.some(k => /^po\.scan/.test(k)), registry.KINDS);
for (const t of registry.TOOLS) {
  ok(`${t.name}: ledger 'only:owner'`, t.ledger === 'only:owner');
  const s = t.schema(['turf']);
  const strict = (function walk(x) {
    if (!x || typeof x !== 'object') return true;
    if ((x.type === 'object' || (Array.isArray(x.type) && x.type.includes('object'))) && x.properties && x.additionalProperties !== false) return false;
    if (x.type === 'string' && !x.maxLength && !x.enum) return false;
    return Object.values(x.properties || {}).every(walk) && walk(x.items) && (typeof x.additionalProperties !== 'object' || walk(x.additionalProperties));
  })(s);
  ok(`${t.name}: strict schema, every string capped`, strict);
}
const lvl2 = authzOf({ turf: 'level2', paving: 'level1' });
const lvl3 = authzOf({ turf: 'level3', paving: 'level3' });
const defs2 = registry.toolsFor(lvl2, { del: true });
ok('the API copy carries no ledger key', defs2.every(d => !('ledger' in d)) && defs2.every(d => Object.keys(d).sort().join() === 'description,input_schema,name'));
ok('the division enum is only what the login may write', JSON.stringify(defs2[0].input_schema.properties.division.enum) === '["turf"]',
  defs2[0].input_schema.properties.division);
ok('delete tools only when the gate allows', !registry.toolsFor(lvl3, { del: false }).some(d => /delete/.test(d.name))
  && registry.toolsFor(lvl3, { del: true }).some(d => d.name === 'propose_purchase_order_delete'));
ok('an open question narrows the kinds', registry.toolsFor(lvl3, { kinds: ['po.create'] }).map(d => d.name).join() === 'propose_purchase_order');
ok('a login that may write nowhere gets no tools', registry.toolsFor(authzOf({ turf: 'level1' }), { del: true }).length === 0);
ok('checkInput refuses an unknown field', /unknown field "project_id"/.test(registry.checkInput('propose_purchase_order', { division: 'turf', project_id: 'nf2' }) || ''));
ok('checkInput refuses an id smuggled into a delivery', /unknown field "po_row_id"/.test(registry.checkInput('propose_purchase_order',
  { division: 'turf', deliveries: [{ qty: 1, po_row_id: 'x' }] }) || ''));
ok('checkInput refuses an over-long title', /longer than 200/.test(registry.checkInput('propose_purchase_order', { division: 'turf', title: 'x'.repeat(201) }) || ''));
ok('checkInput passes a good create', registry.checkInput('propose_purchase_order',
  { division: 'turf', job: 'Northfield Park – Field 2', title: '#57 stone', deliveries: [{ date: '12/21', qty: 100, unit_cost: 20 }] }) === null);

// ── Policy against the server and the page ─────────────────────────────────
section('Who may do what: the server\'s rule and the page\'s');
const pageSrc = fs.readFileSync(path.join(ROOT, 'purchase-orders.html'), 'utf8');
function pageCaps(payload, division) {
  const ctx = { fctUser: payload, GENERAL: 'purchase_orders', DIVISION: 'purchase_orders', PO_SOURCE: ['turf', 'paving', 'kiewit', 'mansio', 'quarry'] };
  vm.createContext(ctx);
  vm.runInContext(requireFn(pageSrc, '_levelIn', 'purchase-orders.html') + '\n' + requireFn(pageSrc, 'capsFor', 'purchase-orders.html')
    + '\nthis.__out = capsFor(' + JSON.stringify(division) + ');', ctx);
  return ctx.__out;
}
const LOGINS = {
  admin:   { turf: 'admin' },
  level3:  { turf: 'level3' },
  level2:  { turf: 'level2' },
  level1:  { turf: 'level1' },
  sales:   { turf: 'sales' },
  none:    { paving: 'level3' },
  buyer2:  { purchase_orders: 'level2' },
  buyer3:  { purchase_orders: 'level3' },
};
for (const [who, roles] of Object.entries(LOGINS)) {
  const payload = { userId: 1, username: 'u', companyCode: 'ACME', role: 'level1', divisionRoles: roles };
  const authz = mctx.authzFrom(payload);
  const sv = auth.poCapabilities(payload, 'turf');
  const pg = pageCaps(payload, 'turf');
  const create = policy.allowed(authz, 'po.create', 'turf').ok;
  const edit = policy.allowed(authz, 'po.edit', 'turf').ok;
  const del = policy.allowed(authz, 'po.delete', 'turf').ok;
  const restore = policy.allowed(authz, 'po.restore', 'turf').ok;
  const dDel = policy.allowed(authz, 'po.delivery.delete', 'turf').ok;
  const dRes = policy.allowed(authz, 'po.delivery.restore', 'turf').ok;
  ok(`${who}: create/edit/delivery changes follow canUpload (server ${sv.canUpload}, page ${pg.canEdit})`,
    create === sv.canUpload && edit === sv.canUpload && dDel === sv.canUpload && dRes === sv.canUpload && sv.canUpload === pg.canEdit,
    { create, edit, dDel, dRes, sv, pg });
  // canDeleteOrder: level 3 or admin in the order's own division, never
  // through Purchasing (the owner's call, 2026-12-30). buyer3 still has
  // canManage on a Turf order (it approves and edits) but deletes none.
  ok(`${who}: order delete and restore follow canDeleteOrder (server ${sv.canDeleteOrder}, page ${pg.canDelete})`,
    del === sv.canDeleteOrder && restore === sv.canDeleteOrder && sv.canDeleteOrder === pg.canDelete
      && sv.canDeleteOrder === (['admin', 'level3'].includes(roles.turf)), { del, restore, sv, pg });
}
const buyer3 = mctx.authzFrom({ userId: 1, username: 'u', companyCode: 'ACME', divisionRoles: { purchase_orders: 'level3' } });
ok('purchasing alone cannot start an order from a job\'s Daily Tracking rows', !policy.allowed(buyer3, 'po.create.from_daily', 'turf').ok);
ok('a division level 2 can', policy.allowed(authzOf({ turf: 'level2' }), 'po.create.from_daily', 'turf').ok);
ok('a move needs the right to add orders where it goes', !policy.allowed(authzOf({ turf: 'level3', paving: 'level1' }), 'po.move', 'turf', { target: 'paving' }).ok
  && policy.allowed(authzOf({ turf: 'level3', paving: 'level2' }), 'po.move', 'turf', { target: 'paving' }).ok);
ok('no move to a division orders are not kept in', !policy.allowed(authzOf({ turf: 'admin' }), 'po.move', 'turf', { target: 'payroll' }).ok);
ok('only Approved, Pending and Closed are statuses', policy.statusValue('Approved') === 'approved' && policy.statusValue('cancelled') === null);

// ── The card filter ─────────────────────────────────────────────────────────
section('What a card may carry');
const raw = {
  v: 1, id: 'a'.repeat(32), kind: 'po.delete', division: 'paving', status: 'proposed', title: 'Delete purchase order PO-0001', record: 'PO-0001',
  _chain: ['secret'], _tool: 'x',
  blocks: [{ heading: 'PO-0001', rows: [
    { key: 'status', label: 'Status', after: 'Pending' },
    { key: 'projected_profit', label: 'Projected profit', after: '$9,000.00' },
    { key: 'supplier', label: 'Vendor', after: 'Acme Aggregates' },
  ] }],
  sections: [
    { key: 'deleted', heading: 'Deleted with it', items: ['Delivery 12/3: 5 × $100.00 = $500.00'] },
    { key: 'stays', heading: 'Stays', items: [{ text: '1 Procurement row linked to this order will show "removed"', need: 'procurement' }] },
    { key: 'bid_budget', heading: 'Budget', items: ['$40,000.00 left'] },
  ],
  warnings: [{ text: 'Did you mean Acme Aggregates (on the supplier list)?', need: 'vendors' }],
  notes: [],
};
const asL2 = preview.filterCard(raw, authzOf({ paving: 'level2' }));
const asL3 = preview.filterCard(raw, authzOf({ paving: 'level3' }));
ok('underscore keys never leave', !('_chain' in asL2) && !('_tool' in asL2) && !JSON.stringify(asL2).includes('secret'));
ok('a row not on the allow-list is dropped at every tier', !JSON.stringify(asL3).includes('Projected profit') && !JSON.stringify(asL2).includes('Projected profit'));
ok('a section not on the allow-list is dropped', !JSON.stringify(asL3).includes('Budget'));
ok('Paving level 2: no Procurement statement, no supplier-list hint', !/Procurement|supplier list/.test(JSON.stringify(asL2)), asL2);
ok('Paving level 3: both', /Procurement/.test(JSON.stringify(asL3)) && /supplier list/.test(JSON.stringify(asL3)));
const turfL1 = preview.filterCard(Object.assign({}, raw, { division: 'turf' }), authzOf({ turf: 'level1' }));
ok('Turf level 1 sees the Procurement statement (the Procurement tab is open to it)', /Procurement/.test(JSON.stringify(turfL1)));
const mv = preview.modelView(asL3);
ok('the model\'s copy says it awaits the confirm and carries no action id', /Awaiting the user/.test(mv) && !mv.includes(raw.id), mv);

// ── Anchoring ───────────────────────────────────────────────────────────────
section('Numbers, dates and names must be in what the user typed');
const typed = ['make a PO for 100 tons at $20.50 on 12/21, invoice 4471'];
ok('100 is anchored', R.anchoredNumber(100, typed));
ok('20.5 is anchored as $20.50', R.anchoredNumber(20.5, typed));
ok('150 is not', !R.anchoredNumber(150, typed));
ok('12/21 is anchored', R.anchoredDate('2026-12-21', typed, '2026-12-17'));
ok('12/22 is not', !R.anchoredDate('2026-12-22', typed, '2026-12-17'));
ok('"today" is anchored to the office day', R.anchoredDate('2026-12-17', ['delivered today'], '2026-12-17'));
ok('a job name is anchored by its words', R.anchoredWords('Northfield Park Field 2', ['on northfield park - field 2 please']));
ok('...and not by a different one', !R.anchoredWords('Riverside Complex', ['on northfield park - field 2 please']));
ok('the next number skips retired ones', R.mintNumber([{ po_number: 'PO-0118' }], ['PO-0119', 'PO-0120']) === 'PO-0121');

// ── PR 1F: the filing tools sit beside these, behind their own claim ───────
section('The filing tools (PR 1F) beside the change tools');
const FILES_R = CONSOLE.concat(['files']);
ok('RENDER_CAPS includes "files"', tools_.RENDER_CAPS.includes('files'));
const fg = (message, n, renders) => intent.gate({ message, renders: renders || FILES_R, threadOwned: true, shared: false, needs: null, fileCount: n });
ok('"attach this to PO-0043" with a file: file tools, and no change tools', fg('attach this to PO-0043', 1).files && !fg('attach this to PO-0043', 1).offer);
ok('…from a console that does not claim "files": neither', !fg('attach this to PO-0043', 1, CONSOLE).files && !fg('attach this to PO-0043', 1, CONSOLE).offer);
ok('"make a PO for sand on Riverside Complex": change tools as before, no file tools', fg('make a PO for sand on Riverside Complex', 0).offer
  && !fg('make a PO for sand on Riverside Complex', 0).files);
ok('the file tools are not PR 1 change tools: registry.toolsFor never lists them',
  !registry.toolsFor(authzOf({ turf: 'admin' }), { del: true }).some(t => /attach_to_purchase_order|file_to_documents/.test(t.name)));
ok('…and a file card is told apart from a PO card', registry.isFileCard('po.attach', []) && !registry.isFileCard('po.create', []));

// ── PR 3, G1: the row kinds ─────────────────────────────────────────────────
section('The row kinds (G1): each one complete');
const rowKinds = require(path.join(ROOT, 'api/lib/mathis-actions/kinds'));
const common = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/common.js'));
const G1_KINDS = ['procurement.row.create', 'procurement.row.edit', 'procurement.delete', 'procurement.restore',
  'po.create.from-procurement', 'po.from-procurement.undo',
  'supplier-contacts.create', 'supplier-contacts.edit', 'supplier-contacts.delete', 'supplier-contacts.restore'];
// G2: a job's Documents, the Home tab's deadlines, the company's hours a work day.
const G2_KINDS = ['docs.edit', 'docs.delete', 'docs.restore', 'docs.folder.create', 'docs.folder.delete',
  'deadline.create', 'deadline.delete', 'deadline.restore', 'equipment.hours-per-day'];
// G3: the office records (people and vacation, reports, safety documents, the Scheduler board).
const G3_KINDS = ['employees.patch.person', 'employees.patch.scheduler', 'vacation.set-hours', 'vacation.clear-hours', 'vacation.copy-year',
  'custom-report.create', 'custom-report.edit', 'custom-report.delete', 'custom-report.restore', 'custom-schedule.delete',
  'autoreport.schedule.toggle', 'autoreport.schedule.delete', 'report-contact.delete',
  'branding.edit', 'safety.document.exclude-rate', 'safety.document.archive', 'safety.document.restore', 'sched.board-rows'];
// Not from chat until the owner decides on email (F5): a saved report
// contact is someone the reports are emailed to.
const NOT_FROM_CHAT = ['report-contact.create', 'report-contact.edit', 'report-contact.restore'];
// G4: one's own timesheet entries, and payroll's paths on everyone's.
const G4_KINDS = ['timesheet.create', 'timesheet.edit-own-draft', 'timesheet.submit', 'timesheet.delete-own-draft',
  'payroll.edit-entry', 'payroll.lunch-holder', 'payroll.refresh-rates', 'coding.precode', 'coding.send'];
// G5: one's own fuel entries, Fuel Admin's paths, its vehicles and statement
// matches, a driver's haul report, one's own Quarry Sales drafts.
const G5_KINDS = ['fuel.create-draft', 'fuel.edit-draft', 'fuel.submit', 'fuel.delete-draft', 'fueladmin.approve-unapprove', 'fueladmin.balance',
  'fueladmin.edit', 'fueladmin.delete', 'fuel.vehicle.create-edit', 'fuel.vehicle.delete', 'fuel.match.tick', 'fuel.match.delete', 'driver.report',
  'qsales.draft.create', 'qsales.draft.edit', 'qsales.delete'];
// G6: a copy of vacation hours' Undo (several records on one card).
const G6_KINDS = ['vacation.copy-year.undo'];
// PR 5 G6: Manage Lists' pick lists and the supplier list (kinds/lists.js).
const PR5_G6_KINDS = ['list.entry.add', 'list.entry.edit', 'list.entry.delete', 'list.entry.restore',
  'supplier.add', 'supplier.edit', 'supplier.delete', 'supplier.restore', 'supplier.rename'];
// PR 5 G8: the Construction Schedule's templates and the Scale of Economy's entries (kinds/templates.js).
const PR5_G8_KINDS = ['cs.template.add', 'cs.template.delete', 'cs.template.restore', 'soe.manual.delete', 'soe.manual.restore'];
const ROW_ALL = G1_KINDS.concat(G2_KINDS, G3_KINDS, G4_KINDS, G5_KINDS, G6_KINDS, PR5_G6_KINDS, PR5_G8_KINDS);
// PR 5 G7: the CRM (kinds/crm.js).
ROW_ALL.push(...['person', 'company', 'opportunity', 'field'].flatMap(t => ['add', 'edit', 'delete', 'restore'].map(v => `crm.${t}.${v}`)),
  'crm.list.add', 'crm.list.delete', 'crm.list.restore');
// PR 7E G3: the crew Scheduler's bookings, site times, notes and crews (kinds/sched-bookings.js).
const PR7E_G3_KINDS = ['sched.booking.create-edit', 'sched.booking.delete', 'sched.booking.restore', 'sched.sitetimes.notes',
  'sched.crews.create-edit', 'sched.crews.delete', 'sched.crews.restore'];
ROW_ALL.push(...PR7E_G3_KINDS);
// PR 4 G2: a job's own record (kinds/jobs.js).
const PR4_G2_KINDS = ['job.fields', 'job.homeYear', 'job.planner'];
ROW_ALL.push(...PR4_G2_KINDS);
// PR 4 G4: a job's bid lines (kinds/bid-lines.js).
const PR4_G4_KINDS = ['bid.line', 'bid.line.add', 'bid.line.remove', 'bid.co.add', 'bid.co.delete', 'bid.complete'];
ROW_ALL.push(...PR4_G4_KINDS);
// PR 4 G3: a job's invoices, Turf's combined invoices and contract by year (kinds/invoices.js).
const PR4_G3_KINDS = ['job.invoice', 'job.invoice.add', 'job.invoice.delete', 'job.combo', 'job.combo.delete', 'job.contractYears'];
ROW_ALL.push(...PR4_G3_KINDS);
// PR 4 G6: a job's Construction Schedule (kinds/conschedule.js).
const PR4_G6_KINDS = ['conschedule.row', 'conschedule.row.add', 'conschedule.row.delete', 'conschedule.header'];
ROW_ALL.push(...PR4_G6_KINDS);
// PR 4 G5: a new job, a Turf job archived or brought back (kinds/jobs.js), a division's bonus figures (kinds/fin-settings.js).
const PR4_G5_KINDS = ['job.create', 'job.archive', 'job.restore', 'fin.bonus'];
ROW_ALL.push(...PR4_G5_KINDS);
// docs8 B: a file filed in one's own library (kinds/library.js) and the report
// logo (kinds/reports.js), the two places' row kinds.
const DOCS8B_KINDS = ['library.file', 'branding.logo'];
ROW_ALL.push(...DOCS8B_KINDS);
// docs8 D: a file Mathis made, saved in its maker's library, and that save's Undo (kinds/library-save.js).
const DOCS8D_KINDS = ['library.save', 'library.trash'];
ROW_ALL.push(...DOCS8D_KINDS);
// docs8 E: people tagged on a library file, and tags taken off (kinds/tags.js).
const DOCS8E_KINDS = ['tag.add', 'tag.remove'];
ROW_ALL.push(...DOCS8E_KINDS);
// 7B-3: the quarry office's Sales Tracking lines (kinds/quarry-lines.js).
const Q7B3_KINDS = ['quarry.sale.create', 'quarry.sale.edit', 'quarry.sale.delete', 'quarry.sale.restore'];
ROW_ALL.push(...Q7B3_KINDS);
ok('kinds/index.js holds the G1 to G6 kinds, and no other', ROW_ALL.every(k => rowKinds.isRowKind(k)) && Object.keys(rowKinds.KINDS).length === ROW_ALL.length,
  Object.keys(rowKinds.KINDS));
ok('the registry lists them as row kinds, and its PO kinds stay purchase-order kinds',
  JSON.stringify(registry.ROW_KINDS.slice().sort()) === JSON.stringify(ROW_ALL.slice().sort()) && registry.KINDS.every(k => !rowKinds.isRowKind(k)),
  { ROW_KINDS: registry.ROW_KINDS, KINDS: registry.KINDS });
ok('no G2 kind is a filing kind (docs.file and docs.trash stay PR 1F\'s)', G2_KINDS.every(k => !registry.FILE_KINDS.has(k) && !policy.FILE_KINDS.includes(k)));
for (const k of ROW_ALL) {
  const K = rowKinds.spec(k);
  if (!K) { ok(`${k}: the kind exists`, false); continue; }
  ok(`${k}: a policy, and a cardFields entry for every tier (${common.TIERS.join(', ')})`, typeof K.policy === 'function'
    && common.TIERS.every(t => K.cardFields[t] && Array.isArray(K.cardFields[t].rows) && Array.isArray(K.cardFields[t].sections))
    && registry.CARD_FIELDS[k] === K.cardFields, Object.keys(K.cardFields || {}));
  ok(`${k}: confirmText when danger, none otherwise`, K.danger ? typeof K.confirmText === 'function' : K.confirmText === null);
  ok(`${k}: an inverse (null allowed) naming a row kind`, typeof K.inverse === 'function'
    && (K.inverse({ request: {}, after: {} }) === null || rowKinds.isRowKind(K.inverse({ request: {}, after: {} }))));
  ok(`${k}: preflight, run, landed, touched, undoCheck and buildUndo`, ['preflight', 'run', 'landed', 'touched', 'undoCheck', 'buildUndo', 'noUndoAtLevel']
    .every(f => typeof K[f] === 'function'));
  ok(`${k}: the registry knows its verb and danger`, registry.VERB[k] === K.verb && registry.DANGER.has(k) === K.danger, [registry.VERB[k], registry.DANGER.has(k)]);
  // The CRM's cards (PR 5 G7) are sales's own records: sales sees them as level 3 does (D4).
  // A library filing (docs8 B) is one's own file in one's own library: the same card at every tier, sales included.
  if (k === 'library.file') ok(`${k}: the same card at every tier (the file, its folder, who can read it)`, common.TIERS.every(t => JSON.stringify(K.cardFields[t]) === JSON.stringify(K.cardFields.sales))
    && JSON.stringify(K.cardFields.sales.rows) === '["file","folder","who"]', K.cardFields.sales);
  // A saved made file (docs8 D) is one's own file in one's own library: the same card at every tier, and never a figure.
  else if (DOCS8D_KINDS.includes(k)) ok(`${k}: the same card at every tier (the file, where, who can read it)`, common.TIERS.every(t => JSON.stringify(K.cardFields[t]) === JSON.stringify(K.cardFields.sales))
    && JSON.stringify(K.cardFields.sales.rows.slice(0, 3)) === '["file","where","who"]', K.cardFields.sales);
  // A tag (docs8 E) points at a file in one's own library: the same card at every tier, sales included, and never a figure.
  else if (DOCS8E_KINDS.includes(k)) ok(`${k}: the same card at every tier (the file, the people)`, common.TIERS.every(t => JSON.stringify(K.cardFields[t]) === JSON.stringify(K.cardFields.sales))
    && JSON.stringify(K.cardFields.sales.rows.slice(0, 2)) === '["file","people"]' && !K.danger, K.cardFields.sales);
  else if (/^crm\./.test(k)) ok(`${k}: sales sees what level 3 sees, and level 1 and 2 nothing`, JSON.stringify(K.cardFields.sales) === JSON.stringify(K.cardFields.level3)
    && ['level1', 'level2'].every(t => !K.cardFields[t].rows.length && !K.cardFields[t].sections.length), K.cardFields.sales);
  // A job's invoices, shares and split (PR 4 G3): not sent to sales, so not shown to it at all (the hidden card).
  else if (PR4_G3_KINDS.includes(k)) ok(`${k}: sales sees nothing of it (the hidden card)`, K.cardFields.sales.sections.length === 0
    && K.cardFields.sales.rows.length === 0, K.cardFields.sales);
  // A job's own record (PR 4): sales sees its identity only, the Job and Division rows (R13).
  else if (/^job\./.test(k)) ok(`${k}: sales sees the job's identity only (Job and Division)`, K.cardFields.sales.sections.length === 0
    && JSON.stringify(K.cardFields.sales.rows) === JSON.stringify(['job', 'division']), K.cardFields.sales);
  // A job's bid lines (PR 4 G4): the same, and nothing of a change order (sales is never sent them).
  else if (/^bid\./.test(k)) ok(`${k}: sales sees the job's identity only, or nothing of a change order`, K.cardFields.sales.sections.length === 0
    && JSON.stringify(K.cardFields.sales.rows) === JSON.stringify(/^bid\.co\./.test(k) ? [] : ['job', 'division']), K.cardFields.sales);
  // A job's Construction Schedule (PR 4 G6): Turf's sales tab shows the schedule; its card, the job's identity only.
  else if (/^conschedule\./.test(k)) ok(`${k}: sales sees the job's identity only (Job and Division)`, K.cardFields.sales.sections.length === 0
    && JSON.stringify(K.cardFields.sales.rows) === JSON.stringify(['job', 'division']), K.cardFields.sales);
  else ok(`${k}: sales sees nothing of it`, K.cardFields.sales.sections.length === 0
    && K.cardFields.sales.rows.every(r => ['po_number', 'job'].includes(r)), K.cardFields.sales);
}
for (const t of registry.ROW_TOOLS) {
  ok(`${t.name}: ledger 'only:owner', a kind that names it`, t.ledger === 'only:owner' && rowKinds.spec(t.kind) && rowKinds.spec(t.kind).tool === t.name);
  // A place's tool (docs8 B) is the 'places' claim's, not 'action''s.
  if (t.places) ok(`${t.name}: refused to a console without "places", allowed with it`,
    tools_.needsUnclaimedRender(t.name, CONSOLE.concat(['files', 'multi'])) === true && tools_.needsUnclaimedRender(t.name, CONSOLE.concat(['files', 'multi', 'places'])) === false);
  // A tool a console claims on its own (docs8 D: 'make'), not 'action''s.
  else if (t.own) ok(`${t.name}: refused to a console without "${t.own}", allowed with it`,
    tools_.needsUnclaimedRender(t.name, CONSOLE.concat(['files', 'multi', 'places'])) === true && tools_.needsUnclaimedRender(t.name, CONSOLE.concat([t.own])) === false);
  else ok(`${t.name}: refused to a widget without "action", allowed with it`,
    tools_.needsUnclaimedRender(t.name, OLD) === true && tools_.needsUnclaimedRender(t.name, CONSOLE) === false);
  const s = t.schema();
  const strict = (function walk(x) {
    if (!x || typeof x !== 'object') return true;
    if ((x.type === 'object' || (Array.isArray(x.type) && x.type.includes('object'))) && x.properties && x.additionalProperties !== false) return false;
    if (x.type === 'string' && !x.maxLength && !x.enum) return false;
    return Object.values(x.properties || {}).every(walk) && walk(x.items) && (typeof x.additionalProperties !== 'object' || walk(x.additionalProperties));
  })(s);
  ok(`${t.name}: strict schema, every string capped`, strict);
  ok(`${t.name}: is a delete tool exactly when its kind is red`, registry.DELETE_TOOLS.includes(t.name) === Boolean(t.danger));
}
ok('checkInput refuses the PO link smuggled into a Procurement row', /unknown field "po_id"/.test(registry.checkInput('propose_procurement_row_change',
  { job: 'Northfield', row: 'Rebar', set: { po_id: 'o42' } }) || ''));

section('The row kinds (G1): which messages open them');
const FAMILY_OPENS = [
  ['add a procurement row for 40 EA sand bags on Northfield Park – Field 1', 'procurement'],
  ['set the SCA status on the rebar line to Executed', 'procurement'],
  ['change the lead time on the rebar row to 21 days', 'procurement'],
  ['update the date needed on the materials list for the drain pipe to 1/15', 'procurement'],
  ['add Dana Lee as a contact for Northwind Rebar', 'supplier-contact'],
  ['change the email of the Dana Lee contact to dlee@northwind.example', 'supplier-contact'],
  ['update the supplier contact for Copperline Supply: phone 555-0100', 'supplier-contact'],
  ['create a PO from the selected procurement rows on Riverside Complex', 'po-from-procurement'],
  ['make a PO for these rows', 'po-from-procurement'],
  // Asked about named rows, not only "from selected" (review G1-card-9).
  ['make a PO for the Rebar #4 row on the procurement sheet', 'po-from-procurement'],
  ['raise one PO for the rebar rows on Riverside procurement', 'po-from-procurement'],
];
for (const [m, fam] of FAMILY_OPENS) {
  const r = g(m);
  ok(`"${m}": opens ${fam}, with no delete`, r.offer && r.families.includes(fam) && !r.delFamilies.length, { offer: r.offer, families: r.families, delFamilies: r.delFamilies });
}
const FAMILY_SHUT = [
  'how does procurement work?',
  'what is on the procurement sheet for Northfield?',
  'when is the rebar needed?',
  'show me the materials list',
  'who is the contact for Northwind Rebar?',
  'how do I add a contact?',
  'can I create a PO from procurement?',
  'what deadlines are coming up?',
  'which supplier contacts were deleted last week?',
  'was the Dana Lee contact deleted?',
  // Questions with other openers, and nouns that read like verbs (review G1-card-8).
  'Do we have a lead time set for the rebar?',
  'Any updates on the lead times for Riverside?',
  'Is the rebar row on procurement ordered?',
  'tell me the lead time for the rebar on procurement',
  'What lead time did we set for the turf nails?',
];
for (const m of FAMILY_SHUT) {
  const r = g(m);
  ok(`"${m}": no tools`, !r.offer && !(r.families || []).length && !(r.delFamilies || []).length, { offer: r.offer, families: r.families });
}
ok('an older widget: none, even for a change', !g('add Dana Lee as a contact for Northwind Rebar', { renders: OLD }).offer);
ok('"delete the Dana Lee contact": the contact delete opens', (() => {
  const r = g('delete the Dana Lee contact'); return r.offer && r.delFamilies.includes('supplier-contact');
})());
ok('"remove the rebar row from procurement": the row delete opens', g('remove the rebar row from procurement').delFamilies.includes('procurement'));
ok('"change the rebar row on procurement": no delete', !g('change the rebar row on procurement').delFamilies.length);
ok('"how do I delete a contact?": nothing', !g('how do I delete a contact?').offer && !g('how do I delete a contact?').delFamilies.length);
// A delete word opens the delete tool of the family whose record it deletes, never a field's clearing (review G1-card-7).
for (const [m, fams, dels] of [
  ['delete the Rebar #4 row from procurement and add Dana Lee as a contact for Northwind Rebar', ['procurement', 'supplier-contact'], ['procurement']],
  ['remove the lead time from the Rebar #4 row on procurement', ['procurement'], []],
  ['remove the phone number from the Dana Lee contact', ['supplier-contact'], []],
  ['remove the contact from the Rebar #4 row on procurement', null, []],
  ['delete Rebar #4 from the materials list', ['procurement'], ['procurement']],
  ['remove Chris Park from the supplier contacts', ['supplier-contact'], ['supplier-contact']],
  // A contact by name alone may be a supplier's or a report's (G3): both
  // delete tools, each behind its own level.
  ['get rid of the Dana Lee contact', ['supplier-contact', 'report-contact'], ['supplier-contact', 'report-contact']],
  ['delete the contact Dana Lee at Northwind Rebar', ['supplier-contact', 'report-contact'], ['supplier-contact', 'report-contact']],
]) {
  const r = g(m);
  ok(`"${m}": delete tools for ${dels.join(', ') || 'no family'}`, r.offer && (!fams || fams.every(f => r.families.includes(f)))
    && JSON.stringify(r.delFamilies) === JSON.stringify(dels), { families: r.families, delFamilies: r.delFamilies });
}
// A row's name is one name, quoted or not: a preposition in it never makes
// the row a field's place, and an order's word in it is no order (P1, P2).
for (const [m, dels, po, poDel] of [
  ['delete the Order nets for the backstop row from procurement', ['procurement'], false, false],
  ['delete the "Order nets for the backstop" row from procurement', ['procurement'], false, false],
  ['remove the \u201cSend RFI 12 to the architect\u201d line from procurement', ['procurement'], false, false],
  ['remove the Send RFI 12 to the architect line from procurement', ['procurement'], false, false],
  ["delete the 'Submit pay app to owner' row from procurement", ['procurement'], false, false],
  // A field stays a field, an order stays an order, another family's record stays its own.
  ['remove the lead time for the Rebar #4 row on procurement', [], false, false],
  ['delete the order for the Rebar #4 row on procurement', [], true, true],
  ['delete the contact for the Rebar #4 row in procurement', [], false, false],
  ['delete the Rebar #4 row from procurement and PO-0043', ['procurement'], true, true],
  // A quoted order number is the order; a delete word inside a quoted title deletes nothing.
  ['delete "PO-0043"', [], true, true],
  ['"delete PO-0043"', [], true, true],
  ['change the title of PO-0118 to "Delete me later"', [], true, false],
]) {
  const r = g(m);
  ok(`"${m}": ${dels.join(', ') || 'no row'} delete, ${po ? (poDel ? 'the order tools with their delete' : 'the order tools, no delete') : 'no order tool'}`,
    r.offer && JSON.stringify(r.delFamilies) === JSON.stringify(dels) && r.po === po && r.del === poDel, { po: r.po, del: r.del, families: r.families, delFamilies: r.delFamilies });
}
// …and such a name followed by the family's own words before its record
// noun ("…backstop procurement row", "…mower supplier contact"): the name ends
// before them, so the family asked for stays asked for (F1-P1).
for (const [m, fam, tool] of [
  ['delete the Nets for the backstop procurement row', 'procurement', 'propose_procurement_row_delete'],
  ['now delete the Order nets for the backstop procurement row', 'procurement', 'propose_procurement_row_delete'],
  ['delete the Order nets procurement row', 'procurement', 'propose_procurement_row_delete'],
  ['delete the Parts for the mower supplier contact', 'supplier-contact', 'propose_supplier_contact_delete'],
]) {
  const r = g(m);
  const tools = r.offer ? registry.toolsFor(authzOf({ turf: 'admin' }), { del: r.del, kinds: r.kinds, families: r.families, delFamilies: r.delFamilies, delKinds: r.delKinds, po: r.po })
    .map(t => t.name) : [];
  ok(`"${m}": the ${fam} delete, no other`, JSON.stringify(r.families) === JSON.stringify([fam]) && JSON.stringify(r.delFamilies) === JSON.stringify([fam]) && !r.po
    && tools.includes(tool) && !tools.some(t => /_delete$/.test(t) && t !== tool), { families: r.families, delFamilies: r.delFamilies, po: r.po, tools });
}
ok('"Any chance you could add Dana Lee as a contact for Northwind Rebar?" is still a request', g('Any chance you could add Dana Lee as a contact for Northwind Rebar?').families.includes('supplier-contact'));
ok('"Do you mind adding…" is still a request', g('Do you mind adding Dana Lee as a contact for Northwind Rebar?').families.includes('supplier-contact'));
ok('"Is it possible to add…" is still a request', g('Is it possible to add a Rebar #5 row to procurement on Riverside?').families.includes('procurement'));
ok('the plain PO tool steers rows of a Procurement sheet to "Create PO from selected"',
  /propose_purchase_order_from_procurement/.test(registry.TOOLS.find(t => t.name === 'propose_purchase_order').description));
ok('a family-only change opens no PO tool', (() => {
  const r = g('add Dana Lee as a contact for Northwind Rebar'); return r.offer && r.po === false && Array.isArray(r.kinds) && !r.kinds.length;
})());

const admin = authzOf({ turf: 'admin', paving: 'admin' });
const names = (authz, o) => registry.toolsFor(authz, o).map(t => t.name);
const ROWT = registry.ROW_TOOLS.map(t => t.name);
ok('no family matched: no row tool, even with delete', !names(admin, { del: true }).some(n => ROWT.includes(n)));
ok('procurement matched: add and change only', (() => {
  const n = names(admin, { families: ['procurement'], delFamilies: [], po: false });
  return n.includes('propose_procurement_row') && n.includes('propose_procurement_row_change') && !n.includes('propose_procurement_row_delete')
    && !n.some(x => /supplier_contact|from_procurement|^propose_purchase_order$/.test(x));
})(), names(admin, { families: ['procurement'], delFamilies: [], po: false }));
ok('  and the delete only with a delete word', names(admin, { families: ['procurement'], delFamilies: ['procurement'], po: false }).includes('propose_procurement_row_delete'));
for (const [who, roles, want] of [
  ['Turf level 1', { turf: 'level1' }, []],
  ['Turf sales', { turf: 'sales' }, []],
  ['a Paving admin', { paving: 'admin', kiewit: 'admin' }, []],
  ['Turf level 2', { turf: 'level2' }, ['propose_supplier_contact']],
  ['Turf level 3', { turf: 'level3' }, ['propose_supplier_contact', 'propose_supplier_contact_change', 'propose_supplier_contact_delete']],
]) {
  const n = names(authzOf(roles), { families: ['supplier-contact'], delFamilies: ['supplier-contact'], po: false }).filter(x => ROWT.includes(x));
  ok(`${who}: supplier-contact tools ${want.join(', ') || 'none'}`, n.join() === want.join(), n);
}
ok('a paving admin is offered no Procurement tool', !names(authzOf({ paving: 'admin' }), { families: ['procurement', 'po-from-procurement'], delFamilies: ['procurement'] }).some(n => ROWT.includes(n)));

section('The row kinds (G1): the PO tools exactly as before, for every PO phrase');
// Taken from the code before G1 (scripts/test-mathis-actions.js run there with
// the same phrases, logins and open questions): the purchase-order tool names
// each gets. The legend's index per phrase, in PO_PHRASES order.
const PO_PHRASES = ['make a PO to Acme Aggregates for 100 tons of #57 stone', 'create a purchase order for Northfield Park – Field 2',
  'add a delivery to PO-0043: 40 tons on 12/21', 'mark PO-0043 approved', 'change the vendor on po 43 to Acme Aggregates',
  'record the invoice for PO-0043', 'move PO-0043 to paving', 'set the status of the order for sand to closed', 'get rid of po 43',
  'delete PO-0043', 'remove the 12/21 delivery from PO-0043', 'cancel PO-0043', 'please delete PO-0043', 'can you close PO-0043?',
  'how do I delete a PO?', 'what is PO-0043?', 'show me the open POs', 'Northfield Park – Field 2', 'the first one',
  'make PO-0120 from the rows on Riverside Complex', 'create a PO from the selected procurement rows on Riverside Complex',
  'make a PO for the rebar on the procurement sheet', 'delete the rebar row from procurement and PO-0043',
  'add Dana Lee as a contact for Acme Aggregates and make a PO to Acme for sand'];
const PO_LEGEND = [
  'propose_purchase_order,propose_purchase_order_from_daily,propose_purchase_order_change,propose_purchase_order_restore,propose_delivery_restore',
  'propose_purchase_order,propose_purchase_order_from_daily,propose_purchase_order_change,propose_purchase_order_delete,propose_delivery_delete,propose_purchase_order_restore,propose_delivery_restore',
  '',
  'propose_purchase_order',
  'propose_purchase_order_change,propose_purchase_order_delete',
];
const PO_AT_BASE = { none: '000000001110102222200010', create: '000000001110103333300010', cancel: '111111111111114444411111' };
const PO_NEEDS = { none: null, create: { kind: 'po.create', card: { needs: { field: 'job' } } },
  cancel: { kind: 'po.edit', card: { needs: { field: 'cancel', allowDelete: true } } } };
const PO_LOGINS = { 'Turf admin': { turf: 'admin', paving: 'admin' }, 'Turf level 2': { turf: 'level2' },
  'Turf level 3': { turf: 'level3', paving: 'level1' }, 'purchasing level 3': { purchase_orders: 'level3' } };
const PO_NAMES = new Set(registry.TOOLS.map(t => t.name));
for (const [need, open] of Object.entries(PO_NEEDS)) {
  for (const [who, roles] of Object.entries(PO_LOGINS)) {
    const authz = authzOf(roles);
    const off = [];
    PO_PHRASES.forEach((m, i) => {
      const r = g(m, { needs: open });
      const got = (r.offer ? registry.toolsFor(authz, { del: r.del, kinds: r.kinds, families: r.families, delFamilies: r.delFamilies, po: r.po }) : [])
        .map(t => t.name).filter(n => PO_NAMES.has(n)).join(',');
      if (got !== PO_LEGEND[Number(PO_AT_BASE[need][i])]) off.push({ m, got, was: PO_LEGEND[Number(PO_AT_BASE[need][i])] });
    });
    ok(`${who}, ${need === 'none' ? 'no open question' : `an open ${need} question`}: the PO tools of all ${PO_PHRASES.length} phrases as before`, !off.length, off);
  }
}

section('The row kinds (G1): who may, at every level');
const procK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/procurement.js'));
const scK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/supplier-contacts.js'));
const LEVELS = [
  // who, roles, extra, procurement edit, raise a PO, its Undo, contact add, contact change/delete
  ['admin', { turf: 'admin' }, null, true, true, true, true, true],
  ['level 3', { turf: 'level3' }, null, true, true, true, true, true],
  ['level 2', { turf: 'level2' }, null, true, true, false, true, false],
  ['level 1', { turf: 'level1' }, null, false, false, false, false, false],
  ['sales', { turf: 'sales' }, null, false, false, false, false, false],
  ['no Turf', { paving: 'level3' }, null, false, false, false, false, false],
  ['no Turf, users.role admin (levelFor would say admin)', { paving: 'admin' }, { role: 'admin' }, false, false, false, false, false],
  ['platform admin', null, { isPlatformAdmin: true, role: 'admin' }, true, true, true, true, true],
];
for (const [who, roles, extra, edit, raise, raiseUndo, add, manage] of LEVELS) {
  const a = authzOf(roles, extra);
  const got = [procK.editPolicy(a, 'turf').ok, procK.fromProcurementPolicy(a, 'turf').ok, procK.fromProcurementUndoPolicy(a, 'turf').ok,
    scK.createPolicy(a, 'turf').ok, scK.managePolicy(a, 'turf').ok];
  ok(`Turf ${who}: Procurement ${edit}, raise a PO ${raise}, its Undo ${raiseUndo}, add a contact ${add}, change one ${manage}`,
    JSON.stringify(got) === JSON.stringify([edit, raise, raiseUndo, add, manage]), got);
}
const pAdmin = authzOf({ turf: 'admin', paving: 'admin', kiewit: 'admin' });
for (const d of ['paving', 'kiewit', 'mansio']) {
  const r = procK.editPolicy(pAdmin, d);
  ok(`an admin in ${d}: refused, Procurement is on the Turf page only`, !r.ok && /Turf job page only/.test(r.reason), r);
  ok(`  and supplier contacts too`, !scK.createPolicy(pAdmin, d).ok && !scK.managePolicy(pAdmin, d).ok);
}
ok('policy.levelIn never reads a level where the login has no access', policy.levelIn(authzOf({ paving: 'admin' }, { role: 'admin' }), 'turf') === null
  && policy.levelIn(authzOf({ turf: 'level2' }), 'turf') === 'level2');
ok('the card tier of a row kind is the level in its division', rowKinds.tierFor('procurement.row.edit', authzOf({ turf: 'level1' }), 'turf') === 'level1'
  && rowKinds.tierFor('procurement.row.edit', authzOf({ paving: 'admin' }, { role: 'admin' }), 'turf') === 'none'
  && rowKinds.tierFor('procurement.row.edit', authzOf(null, { isPlatformAdmin: true }), 'turf') === 'platform');

section('The row kinds (G1): "already on an order", the sheet\'s way (review G1-card-2, G1-card-6)');
{
  const lines = [{ id: 'b-curb', cost_code: '04-300', sub_code: '' }, { id: 'b-tile', cost_code: '06-100', sub_code: '30' }];
  const po = (id, o) => Object.assign({ id, po_number: id.toUpperCase(), supplier: 'Valley Sand Co', project_id: 'nf1', cost_code: '', sub_code: '' }, o);
  const curb = { id: 'r1', project_id: 'nf1', bid_item_id: 'b-curb', cost_code: '04-300', sub_code: '', vendor: 'Valley Sand Co', po_auto: true };
  const o50 = po('po-0050', { cost_code: '04-300', sub_code: '' });
  ok('a row tied to a bid line with a cost code and no sub code is on the order under that code', procK._test.onOrder(curb, [o50], { lines, rows: [curb] }).kind === 'auto');
  ok('  matched with the sheet\'s code key (an en dash is a dash)', procK._test.onOrder(curb, [po('po-0051', { cost_code: '04\u2013300 ' })], { lines, rows: [curb] }).kind === 'auto');
  const hand = { id: 'r2', project_id: 'nf1', bid_item_id: null, cost_code: '04-300', sub_code: '', vendor: '', po_auto: true };
  ok('  a hand-added row with a cost code alone matches no order', procK._test.onOrder(hand, [o50], { lines, rows: [hand] }).kind === 'none');
  const tile = { id: 'r3', project_id: 'nf1', bid_item_id: 'b-tile', cost_code: '06-100', sub_code: '25', vendor: '', po_auto: true };
  ok('a row\'s codes are its bid line\'s now, not its stored copy', JSON.stringify(procK._test.liveCodes(tile, lines)) === JSON.stringify({ cost_code: '06-100', sub_code: '30', line: lines[1] })
    && procK._test.onOrder(tile, [po('p30', { cost_code: '06-100', sub_code: '30' })], { lines, rows: [tile] }).kind === 'auto'
    && procK._test.onOrder(tile, [po('p25', { cost_code: '06-100', sub_code: '25' })], { lines, rows: [tile] }).kind === 'none');
  const moved = { id: 'r4', project_id: 'nf1', po_id: 'p-rv', po_auto: true };
  ok('a row linked to an order now on another job is not on an order (the sheet shows it red)',
    procK._test.onOrder(moved, [po('p-rv', { project_id: 'rv' })], { lines, rows: [moved] }).kind === 'moved');
  // One order booking the job under two sub codes: a row of one code linking it leaves it matching the other code's rows.
  const two = po('p-two', { cost_code: '05-100', sub_code: '10', splits: [{ id: 's1', project_id: 'nf1', cost_code: '05-100', sub_code: '20' }] });
  const a = { id: 'ra', project_id: 'nf1', cost_code: '05-100', sub_code: '10', po_id: 'p-two', po_auto: true, vendor: '' };
  const b2 = { id: 'rb', project_id: 'nf1', cost_code: '05-100', sub_code: '20', po_auto: true, vendor: '' };
  const c2 = { id: 'rc', project_id: 'nf1', cost_code: '05-100', sub_code: '10', po_auto: true, vendor: '' };
  ok('an order on several sub codes is each code\'s: linked under one, it still matches the other code\'s rows',
    procK._test.onOrder(b2, [two], { lines: [], rows: [a, b2, c2] }).kind === 'auto' && procK._test.onOrder(c2, [two], { lines: [], rows: [a, b2, c2] }).kind === 'none');
}

section('The row kinds (G1): a contact saved again meanwhile (review G1-S1)');
ok('a new contact that landed on one saved meanwhile has no Undo', scK._test.inverse('supplier-contacts.create', { request: { existed: false }, after: { existed: true } }) === null);
ok('  nor does a deleted contact saved again that did', scK._test.inverse('supplier-contacts.restore', { request: { existed: false }, after: { existed: true } }) === null);
ok('  a fill-in card that filled is undone by a change back, a new contact by a delete',
  scK._test.inverse('supplier-contacts.create', { request: { existed: true, fills: ['phone'] }, after: { existed: true } }) === 'supplier-contacts.edit'
  && scK._test.inverse('supplier-contacts.create', { request: { existed: false }, after: { existed: false } }) === 'supplier-contacts.delete');

section('The row kinds (G1): what their cards may carry');
const procCard = {
  v: 1, id: 'b'.repeat(32), kind: 'procurement.row.edit', division: 'turf', status: 'proposed', title: 'Edit a Procurement row', record: 'Rebar #4',
  blocks: [{ heading: 'Rebar #4', rows: [
    { key: 'job', label: 'Job', after: 'Northfield Park – Field 1 (24-101)' },
    { key: 'quantity', label: 'Quantity', after: '250 EA', before: '200 EA' },
    { key: 'bid_unit_cost', label: 'Bid unit cost', after: '$31.25' },
  ] }],
  sections: [{ key: 'afterwards', heading: 'Afterwards', items: ['Undo for 24 hours'] }, { key: 'bid_budget', heading: 'Budget', items: ['$28,125.00'] }],
  warnings: [], notes: [],
};
const asT1 = preview.filterCard(procCard, authzOf({ turf: 'level1' }));
const asT2 = preview.filterCard(procCard, authzOf({ turf: 'level2' }));
const asTA = preview.filterCard(procCard, authzOf({ turf: 'admin' }));
const asTS = preview.filterCard(procCard, authzOf({ turf: 'sales' }));
const asPA = preview.filterCard(procCard, authzOf({ paving: 'admin' }, { role: 'admin' }));
ok('Turf level 1 and level 2 see what an admin sees', JSON.stringify(asT1) === JSON.stringify(asTA) && JSON.stringify(asT2) === JSON.stringify(asTA)
  && /250 EA/.test(JSON.stringify(asT2)), asT2);
ok('  and no tier sees a row or section off the list (bid money)', [asT1, asT2, asTA, asTS, asPA].every(c => !/31\.25|28,125|Budget|Bid unit cost/.test(JSON.stringify(c))));
ok('a sales login or a login without Turf sees none of it', [asTS, asPA].every(c => !c.blocks.length && !c.sections.length), [asTS.blocks, asPA.blocks]);
{
  // Review G1-S2: nor its title, summary, record, typed name, notes, question or result.
  const full = Object.assign({}, procCard, { title: 'Delete a Procurement row · Northfield Park – Field 1 (24-101)', summary: 'Northfield Park – Field 1 (24-101) · Rebar #4',
    request: 'delete the Rebar #4 row', danger: true, confirm: { label: 'Delete', typed: 'Rebar #4', prompt: 'Type Rebar #4 to delete' },
    notes: ['Rebar #4 goes'], warnings: ['Rebar #4'], status: 'done',
    result: { ok: true, message: 'Deleted Rebar #4 from the sheet.', lines: ['Rebar #4'], undo: { offered: true, note: 'while no one changes Rebar #4' },
      touched: { kind: 'procurement', divisions: ['turf'], ids: ['pi-1'] } } });
  const needsCard = Object.assign({}, procCard, { status: 'needs', needs: { question: 'Which row: Rebar #4 · Northwind Rebar?', field: 'row',
    choices: [{ label: 'Rebar #4 · Northwind Rebar', value: 'Rebar #4 · Northwind Rebar' }] } });
  const contactCard = { v: 1, id: 'c'.repeat(32), kind: 'supplier-contacts.create', division: 'turf', status: 'proposed', title: 'Add a supplier contact · Northwind Rebar',
    record: 'Dana Lee', summary: 'Northwind Rebar · Dana Lee · dana@northwind.example', blocks: [], sections: [], notes: [], warnings: [] };
  for (const [who, a] of [['Turf sales', authzOf({ turf: 'sales' })], ['a login without Turf', authzOf({ paving: 'admin' }, { role: 'admin' })]]) {
    const seen = [full, needsCard, contactCard].map(c => preview.filterCard(c, a));
    ok(`${who}: no material, vendor or contact text anywhere on the card`, seen.every(c => !/Rebar|Northwind|Dana|dana@/.test(JSON.stringify(c))), seen);
    ok('  only its state, kind and division, a generic title and result', seen[0].status === 'done' && seen[0].kind === 'procurement.row.edit'
      && /^A change card you made in Turf Management$/.test(seen[0].title) && seen[0].result.message === 'Done.' && !seen[0].result.undo.offered
      && !seen[0].confirm.typed && !seen[1].needs.choices.length, seen[0]);
  }
  ok('a level 1 reader still sees the whole card', /Rebar #4/.test(JSON.stringify(preview.filterCard(full, authzOf({ turf: 'level1' })))));
  // P4: the text to type set apart from the words around it, on the card
  // every console and panel draws; the stored card and the match unchanged.
  const seenFull = preview.filterCard(full, authzOf({ turf: 'level1' }));
  ok('the card shows the text to type set apart: Type \u201cRebar #4\u201d to delete', seenFull.confirm.prompt === 'Type \u201cRebar #4\u201d to delete'
    && seenFull.confirm.typed === 'Rebar #4' && full.confirm.prompt === 'Type Rebar #4 to delete'
    && preview.filterCard(seenFull, authzOf({ turf: 'level1' })).confirm.prompt === seenFull.confirm.prompt, seenFull.confirm);
  // …which every typed confirm's prompt allows: it starts with the text to type.
  const fs = require('fs');
  const dir = path.join(ROOT, 'api/lib/mathis-actions');
  const srcs = ['preview.js', 'files.js'].map(f => path.join(dir, f)).concat(fs.readdirSync(path.join(dir, 'kinds')).filter(f => /\.js$/.test(f)).map(f => path.join(dir, 'kinds', f)));
  const bad = [];
  let n = 0;
  for (const f of srcs) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/confirm = \{ label: '[^']+', typed(?:: (\w+))?, prompt: `([^`]*)`/g)) {
      n++;
      if (!m[2].startsWith(`Type \${${m[1] || 'typed'}} `)) bad.push(`${path.basename(f)}: ${m[0]}`);
    }
  }
  ok(`every typed confirm's prompt starts with its text to type (${n} prompts)`, n > 0 && !bad.length, bad);
  ok('a "Create PO from selected" card is hidden from sales too (no Procurement)', preview.cardHidden({ kind: 'po.create.from-procurement', division: 'turf' }, authzOf({ turf: 'sales' }))
    && !preview.cardHidden({ kind: 'po.create.from-procurement', division: 'turf' }, authzOf({ turf: 'level1' })));
  ok('  and a purchase-order card is filtered as before (never hidden)', !preview.cardHidden({ kind: 'po.create', division: 'turf' }, authzOf({ turf: 'sales' })));
}
ok('a done card\'s records message keeps a row kind\'s own kind', JSON.stringify(preview.touchedOut({ kind: 'procurement', divisions: ['turf'], ids: ['pi-1'] }))
  === JSON.stringify({ kind: 'procurement', divisions: ['turf'], ids: ['pi-1'] })
  && preview.touchedOut({ kind: 'supplier-contact', divisions: ['turf'], ids: ['sc1'] }).kind === 'supplier-contact'
  && preview.touchedOut({ kind: 'po', divisions: ['turf'], ids: ['o1'] }).kind === 'po'
  && preview.touchedOut({ kind: 'nonsense', divisions: ['turf'], ids: ['x'] }).kind === 'po');
ok('every row kind\'s records kind is one a page listens for', Object.values(rowKinds.KINDS).every(K => ['procurement', 'supplier-contact', 'po', 'doc', 'deadline', 'equipment-hours',
  'people', 'vacation', 'custom-report', 'report-contact', 'auto-report', 'branding', 'safety-doc', 'sched-rows', 'timesheet',
  'fuel', 'fuel-vehicle', 'fuel-match', 'driver', 'qsales', 'lists', 'crm', 'cs-template', 'scale', 'sched-booking', 'crew', 'job', 'conschedule',
  'fin-settings',
  // docs8 B: the library's own message; its drawer reads it once docs8 F3 lands.
  'lib',
  // 7B-3: the Quarry page's Sales Tracking tab.
  'quarry-sales-lines'].includes(K.records)),
  Object.values(rowKinds.KINDS).map(K => K.records));

// ── PR 3, G2: a job's Documents, the Home tab's deadlines, the hours a work day ─
section('The row kinds (G2): which messages open them');
const docK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/documents.js'));
const dlK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/deadlines.js'));
const eqK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/equipment.js'));
const G2_OPENS = [
  // The spec's phrases (1.8) first.
  ['rename the file Geotech Report to Geotech Report Rev B', 'doc'],
  ['add a deadline for the Oak Street submittals on 1/15', 'deadline'],
  ['set hours a work day to 9', 'equipment-hours'],
  ['link the Geotech Report file to PO-0012', 'doc'],
  ['take the Geotech Report file off PO-0012', 'doc'],
  ['unlink the survey photo from PO-0012', 'doc'],
  ['make a folder called Permits on the Oak Street job', 'doc'],
  ['post a deadline on the Oak Street job: submittals due 1/15, please add it', 'deadline'],
  ['change the hours per day to 8.5', 'equipment-hours'],
  ['set the company hours per day to 9', 'equipment-hours'],
  ['change the hours a working day to 10', 'equipment-hours'],
];
for (const [m, fam] of G2_OPENS) {
  const r = g(m);
  ok(`"${m}": opens ${fam}, with no delete`, r.offer && r.families.includes(fam) && !r.delFamilies.length, { offer: r.offer, families: r.families, delFamilies: r.delFamilies });
  ok('  …and nothing from an older widget (no "action")', !g(m, { renders: OLD }).offer && !(g(m, { renders: OLD }).families || []).length);
}
const G2_SHUT = [
  'which documents are on the Oak Street job?',
  'what deadlines are coming up?',
  'what is the hours per day setting?',
  'how do I add a deadline?',
  'show me the files on PO-0012',
  'where is the Geotech Report file?',
  'who deleted the Permits folder?',
  'how many hours a day does the excavator work?',
  'Is the Geotech Report in the Permits folder?',
  // "link" as a noun, "take ... off" with no order after it: a read asked for.
  'send me the link to the Geotech Report.pdf',
  'give me a link to the site plan drawings',
  'share the link to the drawings with Sam',
  'take a look at the drawings for Riverside, something seems off',
  'take a look at the Geotech Report.pdf and tell me if the soil numbers are off',
  // A machine's hours logged, never the company's hours a work day.
  'log 8 hours a day on the Cat 315 excavator this week',
  'record 10 hours per day for the loader on Riverside',
];
for (const m of G2_SHUT) {
  const r = g(m);
  ok(`"${m}": no tools`, !r.offer && !(r.families || []).length && !(r.delFamilies || []).length, { offer: r.offer, families: r.families });
}
for (const [m, fams, dels] of [
  ['delete the Geotech Report file from the Oak Street job', ['doc'], ['doc']],
  ['delete Geotech Report.pdf', ['doc'], ['doc']],
  ['get rid of the survey photo on the Oak Street job', ['doc'], ['doc']],
  ['delete the photo from the Permits folder', ['doc'], ['doc']],
  // Off an order is a change to the file, never its delete.
  ['remove the Geotech Report file from PO-0012', ['doc'], []],
  ['remove the PO from the Geotech Report file', ['doc'], []],
  ['delete the submittals deadline on the Home tab', ['deadline'], ['deadline']],
  ['remove the Oak Street submittals deadline', ['deadline'], ['deadline']],
  ['remove the date from the submittals deadline', ['deadline'], []],
  ['add a deadline for the Oak Street submittals and delete the Geotech Report file', ['deadline', 'doc'], ['doc']],
  // The link deleted, not the file; out of a folder (the tab has no such move), not to the trash.
  ['delete the link between the Geotech Report.pdf and PO-0042', ['doc'], []],
  ['delete the Geotech Report.pdf link to PO-0042', ['doc'], []],
  ['remove the Geotech Report.pdf from the Submittals folder', ['doc'], []],
  ['delete the Geotech Report.pdf from the Submittals folder', ['doc'], ['doc']],
]) {
  const r = g(m);
  ok(`"${m}": delete tools for ${dels.join(', ') || 'no family'}`, r.offer && fams.every(f => r.families.includes(f))
    && JSON.stringify(r.delFamilies) === JSON.stringify(dels), { families: r.families, delFamilies: r.delFamilies });
}
// A deadline's name is one name, quoted or not (P1): its delete, and neither
// a file's nor an order's for a word inside the name (P2).
for (const name of ['Shop drawings to the architect', 'Submit pay app to owner', 'Order nets for the backstop', 'Send RFI 12 to the architect']) {
  for (const typed of [name, `"${name}"`, `\u201c${name}\u201d`]) {
    const m = `delete the ${typed} deadline on Maple Grove Park`;
    const r = g(m);
    const tools = r.offer ? registry.toolsFor(authzOf({ paving: 'admin' }), { del: r.del, kinds: r.kinds, families: r.families, delFamilies: r.delFamilies, po: r.po }).map(t => t.name) : [];
    ok(`"${m}": the deadline delete alone`, JSON.stringify(r.families) === JSON.stringify(['deadline']) && JSON.stringify(r.delFamilies) === JSON.stringify(['deadline'])
      && !r.po && !r.del && tools.includes('propose_deadline_delete') && !tools.some(t => /purchase_order|document/.test(t)), { families: r.families, delFamilies: r.delFamilies, po: r.po, tools });
  }
}
for (const [m, dels, po] of [
  ['delete the Order nets deadline on Maple Grove Park', ['deadline'], false],
  ['delete the note on the Oak Street submittals deadline', [], false],
  ['remove the date for the Oak Street submittals deadline', [], false],
  ['delete the Shop drawings to the architect deadline and PO-0043', ['deadline'], true],
]) {
  const r = g(m);
  ok(`"${m}": ${dels.join(', ') || 'no'} delete${po ? ', and the order tools' : ', no order tool'}`, JSON.stringify(r.delFamilies) === JSON.stringify(dels) && r.po === po && r.del === po,
    { po: r.po, del: r.del, delFamilies: r.delFamilies });
}
ok('a filing request is the filing tools\', never the Documents family\'s', (() => {
  const a = g('file this photo in the Permits folder on the Oak Street job', { fileCount: 1 });
  const b = g('attach the receipt file to PO-0043', { fileCount: 1 });
  return !(a.families || []).includes('doc') && !(b.families || []).includes('doc');
})());
ok('with a file on the turn, "link this file to PO-0042" files it (the filing tools), never the Documents family\'s', (() => {
  const files = ['query', 'library', 'open', 'action', 'files'];
  const a = g('link this file to PO-0042', { fileCount: 1, renders: files });
  const b = g('link the attached receipt to PO-0042', { fileCount: 1, renders: files });
  const c = g('link the Geotech Report file to PO-0012', { fileCount: 0, renders: files });
  return !(a.families || []).includes('doc') && a.files === true && !a.offer && !(b.families || []).includes('doc') && b.files === true
    && (c.families || []).includes('doc') && !c.files;
})());
ok('a due date with no job word is an order\'s, not a deadline', !g('set the due date on PO-0012 to 1/15').families.includes('deadline')
  && g('add a deadline on the job for the due date 1/15').families.includes('deadline'));
ok('the delete kinds of the G2 families need a delete word (intent.DELETE_KINDS)', ['docs.delete', 'docs.folder.delete', 'deadline.delete'].every(k => intent.DELETE_KINDS.includes(k))
  && !['docs.edit', 'docs.folder.create', 'deadline.create', 'equipment.hours-per-day'].some(k => intent.DELETE_KINDS.includes(k)));

section('The row kinds (G2): who may, at every level');
const DOC_LEVELS = [
  // who, roles, extra, link/folder (canUpload), folder delete (canManage), restore (canDelete)
  ['admin', { paving: 'admin' }, null, true, true, true],
  ['level 3', { paving: 'level3' }, null, true, true, false],
  ['level 2', { paving: 'level2' }, null, true, false, false],
  ['level 1', { paving: 'level1' }, null, false, false, false],
  ['sales', { paving: 'sales' }, null, false, false, false],
  ['no Paving, users.role admin (levelFor would say admin)', { turf: 'admin' }, { role: 'admin' }, false, false, false],
  ['purchasing level 3 only (the carve-out is never a way in)', { purchase_orders: 'level3' }, { role: 'level3' }, false, false, false],
  ['platform admin', null, { isPlatformAdmin: true, role: 'admin' }, true, true, true],
];
for (const [who, roles, extra, upload, manage, restore] of DOC_LEVELS) {
  const a = authzOf(roles, extra);
  const got = [docK.uploadPolicy(a, 'paving').ok, docK.managePolicy(a, 'paving').ok, docK.adminPolicy(a, 'paving').ok];
  ok(`Paving Documents, ${who}: link and new folder ${upload}, folder delete ${manage}, restore ${restore}`,
    JSON.stringify(got) === JSON.stringify([upload, manage, restore]), got);
}
ok('Documents outside Turf, Paving, Kiewit Pinetree and Kiewit Mansio: refused', !docK.uploadPolicy(authzOf({ quarry: 'admin' }), 'quarry').ok
  && /Documents are kept for/.test(docK.uploadPolicy(authzOf({ quarry: 'admin' }), 'quarry').reason));
const DL_LEVELS = [
  // division, roles, post, delete
  ['turf', { turf: 'level2' }, false, false],
  ['turf', { turf: 'level3' }, true, false],
  ['turf', { turf: 'admin' }, true, true],
  ['turf', { turf: 'sales' }, false, false],
  ['paving', { paving: 'level1' }, false, false],
  ['paving', { paving: 'level2' }, true, false],
  ['paving', { paving: 'level3' }, true, false],
  ['paving', { paving: 'sales' }, false, false],
  ['kiewit', { kiewit: 'level1' }, false, false],
  ['kiewit', { kiewit: 'level2' }, true, false],
  ['mansio', { mansio: 'level2' }, true, false],
  ['mansio', { mansio: 'admin' }, true, true],
  // A Turf admin who is not a Paving admin, and one with no Paving role whose users.role is admin.
  ['paving', { turf: 'admin', paving: 'level3' }, true, false],
  ['paving', { turf: 'admin' }, false, false],
];
for (const [d, roles, post, del] of DL_LEVELS) {
  const a = authzOf(roles, roles.turf === 'admin' ? { role: 'admin' } : null);
  const got = [dlK.createPolicy(a, d).ok, dlK.adminPolicy(a, d).ok];
  ok(`deadlines in ${d}, ${JSON.stringify(roles)}: post ${post}, delete ${del}`, JSON.stringify(got) === JSON.stringify([post, del]), got);
}
ok('deadlines elsewhere (quarry): refused', !dlK.createPolicy(authzOf({ quarry: 'admin' }), 'quarry').ok);
ok('the deadline policy is the handler\'s MAY_POST, level for level', (() => {
  const src = fs.readFileSync(path.join(ROOT, 'api/deadlines.js'), 'utf8');
  return ['turf', 'paving', 'kiewit', 'mansio'].every(d => ['sales', 'level1', 'level2', 'level3', 'admin'].every(l => {
    const m = new Function(`${/const MAY_POST = \{[\s\S]*?\n\};/.exec(src)[0]} return MAY_POST;`)();
    return m[d](l) === dlK.createPolicy(authzOf({ [d]: l }), d).ok;
  }));
})());
const EQ_LEVELS = [
  ['a Paving admin whose users.role (Turf) is level 3', { paving: 'admin', turf: 'level3', executive: 'level3' }, { role: 'level3' }, false],
  ['a division admin of every job division, role level 2', { turf: 'admin', paving: 'admin', executive: 'admin' }, { role: 'level2' }, false],
  ['role admin with the Executive division', { turf: 'admin', executive: 'level3' }, { role: 'admin' }, true],
  ['role admin without the Executive division (the page\'s editor is there)', { turf: 'admin' }, { role: 'admin' }, false],
  ['platform admin', null, { isPlatformAdmin: true, role: 'admin' }, true],
];
for (const [who, roles, extra, want] of EQ_LEVELS) {
  ok(`hours a work day, ${who}: ${want ? 'allowed' : 'refused'}`, eqK.hoursPolicy(authzOf(roles, extra), 'company').ok === want);
}
ok('  and only as a company setting', !eqK.hoursPolicy(authzOf({ executive: 'admin' }, { role: 'admin' }), 'turf').ok);

section('The row kinds (G2): which tools each login is offered');
const ofG2 = (roles, extra, fams, dels) => registry.toolsFor(authzOf(roles, extra), { families: fams, delFamilies: dels || [], po: false })
  .map(t => t.name).filter(n => registry.ROW_TOOLS.some(t => t.name === n));
for (const [who, roles, extra, fams, dels, want] of [
  ['Paving level 1', { paving: 'level1' }, null, ['doc', 'deadline'], ['doc', 'deadline'], []],
  ['Paving level 2', { paving: 'level2' }, null, ['doc', 'deadline'], [], ['propose_document_po_link', 'propose_document_folder', 'propose_deadline']],
  ['Paving level 2, a delete word', { paving: 'level2' }, null, ['doc', 'deadline'], ['doc', 'deadline'],
    ['propose_document_po_link', 'propose_document_delete', 'propose_document_folder', 'propose_deadline']],
  ['Turf level 2 (no Home tab)', { turf: 'level2' }, null, ['deadline'], ['deadline'], []],
  ['Turf admin', { turf: 'admin' }, null, ['deadline'], ['deadline'], ['propose_deadline', 'propose_deadline_delete']],
  ['Turf sales', { turf: 'sales' }, null, ['doc', 'deadline'], ['doc', 'deadline'], []],
  ['role admin without Executive', { turf: 'admin' }, { role: 'admin' }, ['equipment-hours'], [], []],
  ['role admin with Executive', { turf: 'admin', executive: 'level3' }, { role: 'admin' }, ['equipment-hours'], [], ['propose_hours_per_work_day']],
  ['a Paving admin, role level 3', { paving: 'admin', executive: 'admin' }, { role: 'level3' }, ['equipment-hours'], [], []],
]) {
  const got = ofG2(roles, extra, fams, dels);
  ok(`${who}: ${want.join(', ') || 'no tool'}`, got.join() === want.join(), got);
}
ok('a family not typed offers none of its tools', !ofG2({ paving: 'admin' }, null, ['procurement'], []).some(n => /document|deadline|hours_per/.test(n)));
ok('an open question about a docs delete reopens that tool, its delete only for a delete', (() => {
  const open = { kind: 'docs.delete', card: { needs: { field: 'file', choices: [{ label: 'Geotech Report.pdf · Oak Street', value: 'Geotech Report.pdf · Oak Street' }] } } };
  const r = g('Geotech Report.pdf · Oak Street', { needs: open });
  const n = registry.toolsFor(authzOf({ paving: 'admin' }), { del: r.del, kinds: r.kinds, families: r.families, delFamilies: r.delFamilies, po: r.po }).map(t => t.name);
  return r.offer && n.includes('propose_document_delete');
})());

section('The row kinds (G2): what their cards may carry');
const docCard = { v: 1, id: 'd'.repeat(32), kind: 'docs.delete', division: 'paving', status: 'proposed', title: 'Delete a file · Paving', record: 'Geotech Report.pdf',
  summary: 'Geotech Report.pdf · Oak Street', blocks: [{ heading: 'Geotech Report.pdf', rows: [
    { key: 'file', label: 'File', after: 'Geotech Report.pdf' }, { key: 'orders', label: 'Purchase orders', after: 'PO-0012' },
    { key: 'unit_cost', label: 'Unit cost', after: '$41.00' }] }],
  sections: [{ key: 'deleted', heading: 'Deleted', items: ['Moves to the trash. An admin can restore it for 30 days, then it is purged.'] },
    { key: 'budget', heading: 'Budget', items: ['$9,900.00'] }], warnings: [], notes: [], danger: true };
const d1 = preview.filterCard(docCard, authzOf({ paving: 'level1' }));
const d2 = preview.filterCard(docCard, authzOf({ paving: 'level2' }));
const dA = preview.filterCard(docCard, authzOf({ paving: 'admin' }));
const dS = preview.filterCard(docCard, authzOf({ paving: 'sales' }));
ok('a Documents card: level 1 and level 2 see what an admin sees', JSON.stringify(d1) === JSON.stringify(dA) && JSON.stringify(d2) === JSON.stringify(dA)
  && /PO-0012/.test(JSON.stringify(d2)) && /purged/.test(JSON.stringify(d2)));
ok('  no tier sees a row or section off the list', [d1, d2, dA, dS].every(c => !/41\.00|9,900|Budget|Unit cost/.test(JSON.stringify(c))));
ok('  sales sees nothing of it', !dS.blocks.length && !dS.sections.length && !/Geotech/.test(JSON.stringify(dS)));
const dlCard = { v: 1, id: 'e'.repeat(32), kind: 'deadline.create', division: 'turf', status: 'proposed', title: 'Add a deadline · Turf Management',
  record: 'Oak Street submittals', summary: 'Oak Street submittals · Jan 15, 2027', blocks: [{ heading: 'New deadline', rows: [
    { key: 'message', label: 'Deadline', after: 'Oak Street submittals' }, { key: 'date', label: 'Date', after: 'Jan 15, 2027' }] }],
  sections: [], warnings: [], notes: [] };
ok('a Turf deadline card: hidden from Turf level 2 and level 1 (no Home tab), whole for level 3',
  preview.cardHidden(dlCard, authzOf({ turf: 'level2' })) && preview.cardHidden(dlCard, authzOf({ turf: 'level1' }))
  && !/Oak Street/.test(JSON.stringify(preview.filterCard(dlCard, authzOf({ turf: 'level2' }))))
  && /Oak Street/.test(JSON.stringify(preview.filterCard(dlCard, authzOf({ turf: 'level3' })))));
ok('  a Paving deadline card is whole for Paving level 2, hidden from Paving level 1 and sales', (() => {
  const c = Object.assign({}, dlCard, { division: 'paving' });
  return !preview.cardHidden(c, authzOf({ paving: 'level2' })) && preview.cardHidden(c, authzOf({ paving: 'level1' })) && preview.cardHidden(c, authzOf({ paving: 'sales' }));
})());
ok('  its question before a division is known is shown to who may post one', !preview.cardHidden(Object.assign({}, dlCard, { division: '' }), authzOf({ paving: 'level2' }))
  && preview.cardHidden(Object.assign({}, dlCard, { division: '' }), authzOf({ paving: 'level1' })));
const hpdCard = { v: 1, id: 'f'.repeat(32), kind: 'equipment.hours-per-day', division: 'company', status: 'proposed', title: 'Change the hours a work day',
  record: 'Hours a work day', blocks: [{ heading: 'Hours a work day', rows: [{ key: 'hours', label: 'Hours a work day', after: '9 hours', before: '8 hours' },
    { key: 'rate', label: 'Rate', after: '$95.00' }] }], sections: [], warnings: [], notes: [] };
ok('an hours-a-day card: a company admin sees the hours and nothing else; anyone else sees none of it',
  /9 hours/.test(JSON.stringify(preview.filterCard(hpdCard, authzOf({ executive: 'admin' }, { role: 'admin' }))))
  && !/95\.00/.test(JSON.stringify(preview.filterCard(hpdCard, authzOf({ executive: 'admin' }, { role: 'admin' }))))
  && preview.cardHidden(hpdCard, authzOf({ paving: 'admin', executive: 'admin' }, { role: 'level3' })));
ok('the records messages keep the G2 kinds', preview.touchedOut({ kind: 'deadline', divisions: ['paving'], ids: ['12'] }).kind === 'deadline'
  && JSON.stringify(preview.touchedOut({ kind: 'equipment-hours', divisions: ['company'], ids: [] })) === JSON.stringify({ kind: 'equipment-hours', divisions: ['company'], ids: [] })
  && preview.touchedOut({ kind: 'doc', divisions: ['paving'], ids: ['o1'], poIds: ['o1'], projectIds: ['p1'], documentIds: ['d1'] }).documentIds[0] === 'd1');
ok('a G2 delete card asks for the record\'s name: a file\'s, a deadline\'s first 60 characters', (() => {
  const long = 'Submit the Oak Street geotech, drainage and base course submittals to the engineer of record';
  return rowKinds.spec('docs.delete').confirmText({ filename: 'Geotech Report.pdf' }) === 'Geotech Report.pdf'
    && rowKinds.spec('deadline.delete').confirmText({ message: long }) === long.slice(0, 60).trim();
})());
ok('a file is found by its name with or without its type', docK._test.stem('Geotech Report.pdf') === 'Geotech Report' && docK._test.stem('notes') === 'notes'
  && docK._test.fileMatches([{ id: 'a', filename: 'Geotech Report.pdf' }], 'geotech report').length === 1);
ok('a file named nowhere offers only files sharing a word of their own with it (never "photo" or "pdf" alone)', (() => {
  const pool = [{ id: 'a', filename: 'Survey Photo.jpg' }, { id: 'b', filename: 'Receipt 1186.pdf' }, { id: 'c', filename: 'Site Plan.pdf' }];
  return JSON.stringify(docK._test.nearFiles(pool, 'Receipt 1187.pdf').map(d => d.id)) === '["b"]'
    && !docK._test.nearFiles(pool, 'Warranty photo.pdf').length && !docK._test.nearFiles(pool, 'image.jpg').length;
})());
ok('a choice names one record by its id where two read alike, and the id is read back off it', docK._test.idOf('image.jpg \u00b7 Oak Street #d-img2') === 'd-img2'
  && docK._test.withoutId('image.jpg \u00b7 Oak Street #d-img2') === 'image.jpg \u00b7 Oak Street' && docK._test.idOf('Receipt #4.pdf') === null
  && dlK._test.idOf('Sod delivery \u00b7 Jan 20, 2027 #17') === '17' && (() => {
    const two = [{ id: 1, message: 'Sod delivery', deadline_date: '2027-01-20', project_name: 'Oak Street', author_user: 'sam', created_at: '2026-12-01T15:00:00Z' },
      { id: 2, message: 'Sod delivery', deadline_date: '2027-01-20', project_name: 'Oak Street', author_user: 'sam', created_at: '2026-12-01T15:00:00Z' },
      { id: 3, message: 'Seed order', deadline_date: null, project_name: '', author_user: 'sam', created_at: '2026-12-01T15:00:00Z' }];
    const l = dlK._test.choiceLabels(two);
    return new Set([...l.values()]).size === 3 && /#1$/.test(l.get(1)) && /#2$/.test(l.get(2)) && l.get(3) === 'Seed order';
  })());
ok('no Undo for taking a file off an order that also takes it off deliveries', docK._test.inverse('docs.edit', { request: { lineLinks: 2 } }) === null
  && docK._test.inverse('docs.edit', { request: { lineLinks: 0 } }) === 'docs.edit' && docK._test.inverse('docs.delete', {}) === 'docs.restore'
  && docK._test.inverse('docs.folder.create', {}) === 'docs.folder.delete');
ok('a deadline\'s date reads the same from the driver as a Date or text', dlK._test.isoDate(new Date(2027, 0, 15)) === '2027-01-15' && dlK._test.isoDate('2027-01-15') === '2027-01-15'
  && dlK._test.isoDate(null) === null);
ok('Documents offers no rename, note or folder move, so no tool takes one', (() => {
  const t = registry.ROW_TOOLS.find(x => x.name === 'propose_document_po_link');
  const props = Object.keys(t.schema().properties);
  return !props.some(p => /name|note|folder|move/.test(p)) && props.includes('link_po') && props.includes('unlink_po');
})());
ok('a red card asks for a name as a keyboard types it (dashes and curly quotes folded), and the confirm folds what is typed the same way',
  common.typeable('Survey \u2013 Rev B.pdf') === 'Survey - Rev B.pdf' && common.typeable('Owner\u2019s \u201cfinal\u201d copy') === 'Owner\'s "final" copy'
  && common.typeable('Plain name.pdf') === 'Plain name.pdf'
  && /return typeable\(/.test(/function normTyped\(s\) \{[^}]*\}/.exec(fs.readFileSync(path.join(ROOT, 'api/lib/mathis-actions/execute.js'), 'utf8'))[0]));
ok('  no other form is taken: a file\'s delete card holds no confirmAlso', !/confirmAlso/.test(fs.readFileSync(path.join(ROOT, 'api/lib/mathis-actions/execute.js'), 'utf8'))
  && !/confirmAlso/.test(fs.readFileSync(path.join(ROOT, 'api/lib/mathis-actions/kinds/documents.js'), 'utf8')));

// ── PR 3, G3: the office records ────────────────────────────────────────────
section('The row kinds (G3): which messages open them');
const peopleK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/people.js'));
const reportsK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/reports.js'));
const safetyK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/safety.js'));
const boardK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/scheduler.js'));
const G3_OPENS = [
  // The spec's phrases (1.8) first.
  ['change Sam Ortiz\'s phone to 555-0142', 'people'],
  ['set Jordan\'s vacation for 2027 to 80 hours', 'vacation'],
  ['rename the Weekly Owner Update report to Weekly Owner Report', 'report'],
  ['archive the Ladder Safety toolbox talk', 'safety'],
  ['take Pine Ridge Paving off the board', 'scheduler-board'],
  ['update Robin Hale\'s email address to robin@example.com', 'people'],
  ['make Casey Lin report to Robin Hale in the team directory', 'people'],
  ['take Sam Ortiz off the scheduler', 'people'],
  ['put Sam Ortiz back on the scheduler', 'people'],
  ['copy the 2026 vacation hours into 2027', 'vacation'],
  ['clear Jordan\'s PTO for 2027', 'vacation'],
  ['make a copy of the Weekly Owner Update report called Owner Update B', 'report'],
  ['share the Weekly Owner Update custom report with the division and rename it', 'report'],
  ['restore the Weekly Owner Update report', 'report'],
  ['turn off the weekly paving auto report', 'report'],
  ['stop the scheduled report for Pine Ridge', 'report'],
  ['change the report footer to Thanks for choosing us', 'report'],
  ['update the branding phone to 555-0100', 'report'],
  ['add Pat Kim pat@example.com as a report contact on the Oak Street job', 'report-contact'],
  ['change the email of the Pat Kim job contact to pk@example.com', 'report-contact'],
  ['exclude the Ladder Safety toolbox talk from the injury rate', 'safety'],
  ['unarchive the Ladder Safety toolbox talk', 'safety'],
  ['put Oak Street on the board for paving', 'scheduler-board'],
  ['hide the Pine Ridge job from the board', 'scheduler-board'],
];
for (const [m, fam] of G3_OPENS) {
  const r = g(m);
  ok(`"${m}": opens ${fam}`, r.offer && r.families.includes(fam), { offer: r.offer, families: r.families, delFamilies: r.delFamilies });
  ok('  …and nothing from an older widget (no "action")', !g(m, { renders: OLD }).offer && !(g(m, { renders: OLD }).families || []).length);
}
const G3_SHUT = [
  // The spec's phrases (1.8) first.
  'what is Sam\'s phone number?',
  'how much vacation does Jordan have left?',
  'show me the scheduled reports',
  'which safety documents need signing?',
  'who is on the board tomorrow?',
  'how do I add a report contact?',
  'who is the contact for the Oak Street job?',
  'what does the report footer say?',
  'is Sam Ortiz on the scheduler?',
  'when does the Weekly Owner Update report send?',
  'how do I archive a toolbox talk?',
  'which jobs are off the board this week?',
  'tell me the PTO balance for Jordan',
  // A daily, haul or incident report is another record, and a file named
  // "… Report" is a file.
  'add a daily report for today on Oak Street',
  'rename the file Geotech Report to Geotech Report Rev B',
];
for (const m of G3_SHUT) {
  const r = g(m);
  const g3 = ['people', 'vacation', 'report', 'report-contact', 'safety', 'scheduler-board'];
  ok(`"${m}": no office-record tools`, !(r.families || []).some(f => g3.includes(f)) && !(r.delFamilies || []).some(f => g3.includes(f)),
    { offer: r.offer, families: r.families });
}
for (const [m, fams, dels] of [
  ['clear Jordan\'s vacation for 2027', ['vacation'], ['vacation']],
  ['delete Jordan\'s 2027 vacation hours', ['vacation'], ['vacation']],
  ['set Jordan\'s vacation for 2027 to 80 hours', ['vacation'], []],
  ['archive the Ladder Safety toolbox talk', ['safety'], ['safety']],
  ['delete the Ladder Safety toolbox talk', ['safety'], ['safety']],
  ['remove the Ladder Safety talk from the injury rate', ['safety'], []],
  ['delete the Weekly Owner Update report', ['report'], ['report']],
  ['delete the schedule for the Weekly Owner Update report', ['report'], ['report']],
  ['delete the weekly paving auto report', ['report'], ['report']],
  ['remove the logo from the Weekly Owner Update report', ['report'], []],
  ['turn off the weekly paving auto report', ['report'], []],
  ['delete the Pat Kim report contact', ['report-contact'], ['report-contact']],
  ['remove the phone from the Pat Kim report contact', ['report-contact'], []],
  ['delete the Dana Lee contact', ['supplier-contact', 'report-contact'], ['supplier-contact', 'report-contact']],
  // A family's own delete word is that family's alone: a field cleared is a change.
  ['clear the report footer', ['report'], []],
  ['clear the phone on the Pat Kim report contact', ['report-contact'], []],
  ['clear Sam Ortiz\'s phone number', ['people'], []],
  ['take Pine Ridge Paving off the board', ['scheduler-board'], []],
]) {
  const r = g(m);
  ok(`"${m}": delete tools for ${dels.join(', ') || 'no family'}`, r.offer && fams.every(f => r.families.includes(f))
    && JSON.stringify(r.delFamilies) === JSON.stringify(dels), { families: r.families, delFamilies: r.delFamilies });
}
// Review G3-CARD-1: a family's own verb opens it only tied to its object; a
// read request that uses one of those words is offered nothing. And a saved
// report's name ("Weekly Owner Update") is not a change word.
const G3_NAMES = { names: ['Weekly Owner Update', 'Crew Day Recap'], ownsReport: true };
const G3_READS = [
  'Count how many safety documents were signed this week',
  'Include the toolbox talks in the weekly summary you write me',
  'Leave the safety docs alone and tell me the sign rate',
  'Take a look at the scheduler board for next week',
  'Keep me posted on the scheduler board',
  'Put together a summary of what is on the scheduler board',
  'Bring up the scheduler board rows for paving',
  'Copy the totals from the Pine Ridge custom report into your answer',
  'Stop me if I am wrong, but the custom report for Pine Ridge looks short',
  'Clear up which custom report I should send the owner',
  'Give me the vacation balances for 2026',
  'Update me on the custom reports',
  'Send the Weekly Owner Update report to pat.kim@ridge.example',
  // G3-CARD-2: "clear" idioms are not a vacation delete.
  'Clear up the vacation questions for me',
  'I need to clear my head about the vacation hours',
  'Clear the air with me: are vacation hours tracked for 2027?',
  'Clear out my vacation questions',
];
for (const m of G3_READS) {
  const r = g(m, { records: G3_NAMES });
  const g3 = ['people', 'vacation', 'report', 'report-contact', 'safety', 'scheduler-board'];
  ok(`"${m}": a read, so no office-record tools`, !(r.families || []).some(f => g3.includes(f)) && !(r.delFamilies || []).some(f => g3.includes(f)),
    { offer: r.offer, families: r.families, delFamilies: r.delFamilies });
}
ok('a saved report\'s name is a change word only when the reader has no such report: the name alone opens tools without it',
  g('Send the Weekly Owner Update report to pat.kim@ridge.example').families.includes('report')
  && !g('Send the Weekly Owner Update report to pat.kim@ridge.example', { records: G3_NAMES }).offer
  && g('Rename the Weekly Owner Update report to Owner Update B', { records: G3_NAMES }).families.includes('report'));
for (const [m, fam, del] of [
  ['Take Hillview Lot off the scheduler board', 'scheduler-board', false],
  ['Put Hillview Lot on the scheduler board', 'scheduler-board', false],
  ['Show Hillview Lot on the scheduler board', 'scheduler-board', false],
  ['Leave the Ladder Safety talk out of the sign rate', 'safety', false],
  ['Count the Ladder Safety talk in the sign rate again', 'safety', false],
  ['Turn off the paving daily summary auto report', 'report', false],
  ['Copy the Crew Cost Detail report as Crew Cost Copy', 'report', false],
  ['Give jordan.m 120 hours of vacation for 2027', 'vacation', false],
  ['Copy the 2026 vacation hours into 2027', 'vacation', false],
  ['Clear jordan.m\'s vacation for 2026', 'vacation', true],
  ['Clear the 2026 vacation hours of jordan.m', 'vacation', true],
]) {
  const r = g(m, { records: G3_NAMES });
  ok(`"${m}": opens ${fam}${del ? ' with its delete' : ''}`, r.offer && r.families.includes(fam) && r.delFamilies.includes(fam) === del,
    { families: r.families, delFamilies: r.delFamilies });
}
// A Safety Center document named as one is the Safety Center's: never a job
// Documents delete, nor another family's for a word in its name (F4); and a
// name with a preposition in it keeps the safety words after it (F1-P1).
for (const m of ['delete the Rain gear safety document', 'delete the Timesheet policy safety document', 'delete the "Timesheet policy" safety document',
  'delete the Fuel policy safety document', 'archive the Rain gear for crews safety document']) {
  const r = g(m);
  const tools = r.offer ? registry.toolsFor(authzOf(null, { isPlatformAdmin: true, role: 'admin' }), { del: r.del, kinds: r.kinds, families: r.families,
    delFamilies: r.delFamilies, delKinds: r.delKinds, po: r.po }).map(t => t.name) : [];
  ok(`"${m}": the Safety Center document's archive, no other delete`, JSON.stringify(r.delFamilies) === JSON.stringify(['safety']) && !r.families.includes('doc')
    && tools.includes('propose_safety_document_archive') && !tools.some(t => /_delete$/.test(t)), { families: r.families, delFamilies: r.delFamilies, tools });
}
// The record the object's head names is the one deleted: a word of another
// family's in its name ("Timesheet binder", "Fuel cans") offers no delete of
// that family's, typed in quotes or not; and a noun two families keep is the
// one whose word comes before it ("fuel entry", "sale draft").
{
  const admin = authzOf(null, { isPlatformAdmin: true, role: 'admin' });
  const delOf = m => {
    const r = g(m);
    return { del: r.delFamilies, tools: (r.offer ? registry.toolsFor(admin, { del: r.del, kinds: r.kinds, families: r.families,
      delFamilies: r.delFamilies, delKinds: r.delKinds, po: r.po }).map(t => t.name) : []).filter(t => /_delete$/.test(t)).sort() };
  };
  for (const [m, fam, tool] of [
    ['delete the Timesheet binder procurement row', 'procurement', 'propose_procurement_row_delete'],
    ['delete the "Timesheet binder" procurement row', 'procurement', 'propose_procurement_row_delete'],
    ['delete the Fuel cans procurement row', 'procurement', 'propose_procurement_row_delete'],
    ['delete the \u201cFuel cans\u201d procurement row', 'procurement', 'propose_procurement_row_delete'],
    ['delete the Sale signs procurement row', 'procurement', 'propose_procurement_row_delete'],
    ['delete the File cabinet procurement row', 'procurement', 'propose_procurement_row_delete'],
    ['delete the Deadline board procurement row', 'procurement', 'propose_procurement_row_delete'],
    ['delete the Report covers procurement row', 'procurement', 'propose_procurement_row_delete'],
    ['delete the Fuel cans row on procurement', 'procurement', 'propose_procurement_row_delete'],
    ['delete the Timesheet binder file', 'doc', 'propose_document_delete'],
    ['delete the Fuel log file', 'doc', 'propose_document_delete'],
    ['delete the "Fuel log" file', 'doc', 'propose_document_delete'],
    ['delete the Timesheet deadline', 'deadline', 'propose_deadline_delete'],
    ['delete the Fuel cans deadline', 'deadline', 'propose_deadline_delete'],
    ['delete the Fuel Desk supplier contact', 'supplier-contact', 'propose_supplier_contact_delete'],
    ['delete the "Fuel Desk" supplier contact', 'supplier-contact', 'propose_supplier_contact_delete'],
    ['delete the Fuel cans quarry sale draft', 'quarry-sales', 'propose_sale_draft_delete'],
    ['delete the "Fuel cans" quarry sale draft', 'quarry-sales', 'propose_sale_draft_delete'],
    ['delete the Timesheet sale draft', 'quarry-sales', 'propose_sale_draft_delete'],
  ]) {
    const r = delOf(m);
    ok(`"${m}": the ${fam} delete only`, JSON.stringify(r.del) === JSON.stringify([fam]) && JSON.stringify(r.tools) === JSON.stringify([tool]), r);
  }
  for (const [m, fams] of [
    ['delete the Timesheet binder fuel entry', ['fuel', 'fuel-admin']],
    ['delete the "Timesheet binder" fuel entry', ['fuel', 'fuel-admin']],
    ['delete the Sale signs fuel entry', ['fuel', 'fuel-admin']],
  ]) {
    const r = delOf(m);
    ok(`"${m}": a fuel entry's delete, no timesheet's or sale's`, JSON.stringify(r.del) === JSON.stringify(fams)
      && !r.tools.includes('propose_timesheet_entry_delete') && !r.tools.includes('propose_sale_draft_delete') && r.tools.includes('propose_fuel_entry_delete'), r);
  }
  // Still offered as before: the family's own record, named by its own words.
  for (const [m, fams] of [
    ['delete my Tuesday timesheet entry', ['timesheet']],
    ['delete my Tuesday draft', ['timesheet']],
    ['delete my Tuesday fuel draft', ['fuel', 'fuel-admin']],
    ['delete the Wire Mesh row from procurement', ['procurement']],
    ['delete truck 412 from the vehicle list', ['fuel-admin']],
  ]) {
    const r = delOf(m);
    ok(`"${m}": still its own delete`, JSON.stringify(r.del) === JSON.stringify(fams), r);
  }
  // A record taken off Procurement's own list by name keeps Procurement's
  // delete, whatever family's word its name ends on: the list the user named
  // is never dropped.
  for (const m of [
    'delete the Diesel Fuel entry from procurement',
    'remove the Diesel Fuel from the procurement sheet',
    'delete the Shop Drawings from procurement',
    'delete the fuel entries from procurement',
    'delete the Diesel Fuel from the materials list',
    'delete the Hydroseed Photos from procurement',
    'delete the Seeding Schedule from the procurement sheet',
    'delete the Time entry from procurement',
    'delete the sales entry from the procurement sheet',
    'delete the Diesel Fuel entry on the procurement sheet',
  ]) {
    const r = delOf(m);
    ok(`"${m}": Procurement's delete is still offered`, r.del.includes('procurement') && r.tools.includes('propose_procurement_row_delete'), r);
  }
}
// Review G3-CARD-6: a report's delete, its schedule's delete and an Auto
// Report's delete are offered by the record named, never all three.
section('The row kinds (G3): which delete a report request offers');
const pavingAdmin = authzOf({ paving: 'admin' }, { role: 'admin' });
const delTools = (m, o) => {
  const r = g(m, Object.assign({ records: G3_NAMES }, o || {}));
  return (r.offer ? registry.toolsFor(pavingAdmin, { del: r.del, kinds: r.kinds, families: r.families, delFamilies: r.delFamilies, delKinds: r.delKinds, po: r.po }) : [])
    .map(t => t.name).filter(n => /^propose_(custom_report_delete|custom_schedule_delete|auto_report_delete)$/.test(n)).sort();
};
for (const [m, want] of [
  ['Delete the Weekly Owner Update report', ['propose_custom_report_delete']],
  ['Delete the paving Weekly Owner Update custom report', ['propose_custom_report_delete']],
  ['Delete the Weekly Owner Update schedule', ['propose_auto_report_delete', 'propose_custom_schedule_delete']],
  ['delete the schedule for the Weekly Owner Update report', ['propose_auto_report_delete', 'propose_custom_schedule_delete']],
  ['Delete the paving daily summary auto report', ['propose_auto_report_delete']],
  ['Delete my report', ['propose_custom_report_delete']],
]) {
  const got = delTools(m);
  ok(`"${m}": ${want.join(', ')}`, JSON.stringify(got) === JSON.stringify(want), got);
}
ok('a G3 delete asked not to be done offers no delete ("Please do not archive …", "Don\'t delete …"); a purchase order\'s gate is as before',
  !g('Please do not archive the Ladder Safety document').delFamilies.length && !g('Don\'t delete the Weekly Owner Update report', { records: G3_NAMES }).delFamilies.length
  && !g('Never clear lee.k\'s vacation hours').delFamilies.length && g('archive the Ladder Safety document').delFamilies.includes('safety')
  && g('Do not delete the Rebar #4 row from procurement').delFamilies.includes('procurement'));
ok('"my report" is a saved report only for a reader who owns one', !g('Delete my report').offer && !g('Delete my report', { records: { names: [], ownsReport: false } }).offer);
ok('"show <a job> on the board" is a change, not a help question; "show me the board" is still a question',
  g('Show Hillview Lot on the scheduler board').families.includes('scheduler-board') && !g('Show me the scheduler board').offer
  && !g('Show me which jobs are on the scheduler board').offer);
ok('an older widget gets nothing for any of these', ['Delete the Weekly Owner Update schedule', 'Show Hillview Lot on the scheduler board', 'Delete my report']
  .every(m => !g(m, { renders: OLD, records: G3_NAMES }).offer));
ok('the chat handler hands the gate the reader\'s report names and its delete kinds to the registry',
  /records: gateRecords/.test(fs.readFileSync(path.join(ROOT, 'api/ai/mathis.js'), 'utf8'))
  && /delKinds: actionGate\.delKinds/.test(fs.readFileSync(path.join(ROOT, 'api/ai/mathis.js'), 'utf8')));
ok('"archive" is a delete word for a safety document only: "archive the Pat Kim report contact" opens nothing', !g('archive the Pat Kim report contact').offer
  && !g('archive the Weekly Owner Update report').delFamilies.length);
ok('a report contact named as one is never a supplier contact', !g('delete the Pat Kim report contact').families.includes('supplier-contact')
  && g('delete the Pat Kim supplier contact').families.includes('supplier-contact') && !g('delete the Pat Kim supplier contact').families.includes('report-contact'));
ok('the purchase-order gate is as before: "archive", "clear", "stop", "turn off" open no PO tool',
  ['archive PO-0043', 'clear the due date on PO-0043', 'stop the delivery on PO-0043', 'turn off PO-0043', 'copy PO-0043'].every(m => !g(m).po && !g(m).offer));
ok('the delete kinds of the G3 families need a delete word (intent.DELETE_KINDS)',
  ['vacation.clear-hours', 'custom-report.delete', 'custom-schedule.delete', 'autoreport.schedule.delete', 'report-contact.delete', 'safety.document.archive']
    .every(k => intent.DELETE_KINDS.includes(k))
  && !['vacation.set-hours', 'vacation.copy-year', 'custom-report.create', 'custom-report.restore', 'autoreport.schedule.toggle',
    'branding.edit', 'safety.document.restore', 'safety.document.exclude-rate', 'sched.board-rows', 'employees.patch.person']
    .some(k => intent.DELETE_KINDS.includes(k)));
ok('an open question about a G3 kind is never a purchase-order question', G3_KINDS.every(k => !intent.isPOKind(k)));
// F5: a new report contact, a change to one or one saved again is not offered from chat.
ok('a report contact\'s add, change and save-again are no kind of the registry', NOT_FROM_CHAT.every(k => !rowKinds.spec(k) && !registry.ROW_KINDS.includes(k)), NOT_FROM_CHAT.filter(k => rowKinds.spec(k)));
ok('  no tool adds or changes one, for any login, with or without a delete word', [{ paving: 'admin' }, { turf: 'admin' }, { paving: 'level2' }, { paving: 'level3' }]
  .every(roles => [{ role: 'admin' }, null].every(extra => [[], ['report-contact']].every(dels => !registry.toolsFor(authzOf(roles, extra), { families: ['report-contact'], delFamilies: dels, po: false })
    .some(t => /^propose_report_contact(?:_change)?$/.test(t.name))))));
ok('  "add Morgan Price as a report contact on Pine Ridge Paving": no tool at all', (() => {
  const r = g('add Morgan Price morgan@ridge.example as a report contact on the Pine Ridge Paving job');
  return !registry.toolsFor(authzOf({ paving: 'admin' }, { role: 'admin' }), { del: r.del, kinds: r.kinds, families: r.families, delFamilies: r.delFamilies, po: r.po }).length;
})());
ok('  its delete stays, with no Undo (its Undo would save one)', rowKinds.spec('report-contact.delete') && rowKinds.spec('report-contact.delete').inverse({}) === null
  && /^No Undo from chat/.test(rowKinds.spec('report-contact.delete').noUndoNote({})));

section('The row kinds (G3): who may, at every level');
const cmp = (label, got, want) => ok(label, JSON.stringify(got) === JSON.stringify(want), got);
for (const [who, roles, extra, want] of [
  // [who, roles, extra, company admin?]
  ['users.role admin', { turf: 'admin' }, { role: 'admin' }, true],
  ['a division admin whose users.role is level 3', { paving: 'admin', turf: 'admin' }, { role: 'level3' }, false],
  ['level 1', { paving: 'level1' }, null, false],
  ['platform admin', null, { isPlatformAdmin: true, role: 'level1' }, true],
]) {
  const a = authzOf(roles, extra);
  const got = [peopleK.directoryPolicy(a, 'company').ok, peopleK.schedulerPolicy(a, 'company').ok, peopleK.vacationPolicy(a, 'company').ok,
    reportsK.autoPolicy(a, 'company').ok, reportsK.brandingPolicy(a, 'company').ok];
  cmp(`${who}: Team Directory, crew list, vacation, Auto Reports, branding: ${want}`, got, [want, want, want, want, want]);
  // Never looser than the handler (vacation: company admin; branding and
  // report schedules: an admin of any division).
  const vh = require(path.join(ROOT, 'api/vacation.js'))._test.isCompanyAdmin(a);
  const bh = require(path.join(ROOT, 'api/company/branding.js'))._internals.isCompanyAdmin(a);
  const rh = require(path.join(ROOT, 'api/email/report-schedules.js')).isAdmin(a);
  ok('  never looser than the handlers', (!got[2] || vh) && (!got[4] || bh) && (!got[3] || rh), { got, vh, bh, rh });
}
ok('the company records are the company\'s only', !peopleK.vacationPolicy(authzOf({ turf: 'admin' }, { role: 'admin' }), 'turf').ok
  && !reportsK.brandingPolicy(authzOf({ turf: 'admin' }, { role: 'admin' }), 'paving').ok);
const CR_LEVELS = [
  // division, roles, extra, Custom Reporting, share, schedule delete, contacts
  ['turf', { turf: 'level1' }, null, false, false, false, false],
  ['turf', { turf: 'level2' }, null, false, false, false, false],
  ['turf', { turf: 'level3' }, null, true, true, true, true],
  ['turf', { turf: 'admin' }, null, true, true, true, true],
  ['turf', { turf: 'sales' }, null, false, false, false, false],
  ['paving', { paving: 'level1' }, null, true, false, false, false],
  ['paving', { paving: 'level2' }, null, true, false, false, true],
  ['paving', { paving: 'level3' }, null, true, true, true, true],
  ['paving', { paving: 'admin' }, null, true, true, true, true],
  ['paving', { paving: 'sales' }, null, false, false, false, false],
  ['kiewit', { kiewit: 'level1' }, null, true, false, false, false],
  ['mansio', { mansio: 'level2' }, null, true, false, false, true],
  // levelFor falls back to users.role: never without the division itself.
  ['paving', { turf: 'admin' }, { role: 'admin' }, false, false, false, false],
  ['quarry', { quarry: 'admin' }, { role: 'admin' }, false, false, false, false],
  ['paving', null, { isPlatformAdmin: true, role: 'level1' }, true, true, true, true],
];
for (const [d, roles, extra, open, share, sched, contacts] of CR_LEVELS) {
  const a = authzOf(roles, extra);
  cmp(`Custom Reporting in ${d}, ${JSON.stringify(roles)}${extra && extra.isPlatformAdmin ? ' (platform)' : ''}: open ${open}, share ${share}, schedule ${sched}, contacts ${contacts}`,
    [reportsK.analyticsPolicy(a, d).ok, reportsK.canShare(a, d), reportsK.schedulePolicy(a, d).ok, reportsK.contactPolicy(a, d).ok], [open, share, sched, contacts]);
}
const SAFETY_LEVELS = [
  ['safety admin', { safety: 'admin' }, null, true],
  ['safety level 3', { safety: 'level3' }, null, true],
  ['safety level 2', { safety: 'level2' }, null, false],
  ['safety level 1 (crew)', { safety: 'level1' }, null, false],
  ['no Safety Center, users.role admin', { turf: 'admin' }, { role: 'admin' }, false],
  ['platform admin with a crew grant (the grant wins)', { safety: 'level1' }, { isPlatformAdmin: true, role: 'admin' }, false],
  ['platform admin', null, { isPlatformAdmin: true, role: 'admin' }, true],
];
for (const [who, roles, extra, want] of SAFETY_LEVELS) {
  const a = authzOf(roles, extra);
  ok(`safety documents, ${who}: ${want ? 'allowed' : 'refused'}`, safetyK.supervisorPolicy(a, 'safety').ok === want
    && require(path.join(ROOT, 'api/lib/safety.js')).safetyCapabilities(a).canManage === want);
}
const BOARD_LEVELS = [
  ['scheduler level 1', { scheduler: 'level1' }, null, true],
  ['scheduler admin', { scheduler: 'admin' }, null, true],
  ['scheduler sales', { scheduler: 'sales' }, null, false],
  ['no Scheduler, users.role admin', { turf: 'admin', paving: 'admin' }, { role: 'admin' }, false],
  ['platform admin', null, { isPlatformAdmin: true, role: 'admin' }, true],
];
for (const [who, roles, extra, want] of BOARD_LEVELS) {
  ok(`the Scheduler board, ${who}: ${want ? 'allowed' : 'refused'}`, boardK.boardPolicy(authzOf(roles, extra), 'scheduler').ok === want);
}
ok('  never looser than the data handler\'s key rule (hasDivisionAccess scheduler)', BOARD_LEVELS.every(([, roles, extra]) => {
  const a = authzOf(roles, extra);
  return !boardK.boardPolicy(a, 'scheduler').ok || auth.hasDivisionAccess(a, 'scheduler');
}));

section('The row kinds (G3): which tools each login is offered');
const ofG3 = (roles, extra, fams, dels) => registry.toolsFor(authzOf(roles, extra), { families: fams, delFamilies: dels || [], po: false })
  .map(t => t.name).filter(n => registry.ROW_TOOLS.some(t => t.name === n));
for (const [who, roles, extra, fams, dels, want] of [
  ['a company admin, people and vacation', { turf: 'admin' }, { role: 'admin' }, ['people', 'vacation'], [],
    ['propose_person_contact_change', 'propose_scheduler_crew_change', 'propose_vacation_hours', 'propose_vacation_copy_year']],
  ['  …with a delete word', { turf: 'admin' }, { role: 'admin' }, ['people', 'vacation'], ['vacation'],
    ['propose_person_contact_change', 'propose_scheduler_crew_change', 'propose_vacation_hours', 'propose_vacation_clear', 'propose_vacation_copy_year']],
  ['a Paving admin whose users.role is level 3', { paving: 'admin' }, { role: 'level3' }, ['people', 'vacation'], ['vacation'], []],
  ['Paving level 1, reports', { paving: 'level1' }, null, ['report', 'report-contact'], ['report', 'report-contact'],
    ['propose_custom_report_copy', 'propose_custom_report_change', 'propose_custom_report_delete', 'propose_custom_report_restore']],
  // A new report contact or a change to one: not from chat (F5); the delete, with a delete word.
  ['Paving level 2, report contacts', { paving: 'level2' }, null, ['report-contact'], [], []],
  ['  …with a delete word', { paving: 'level2' }, null, ['report-contact'], ['report-contact'], ['propose_report_contact_delete']],
  ['a company admin, report contacts', { paving: 'admin' }, { role: 'admin' }, ['report-contact'], ['report-contact'], ['propose_report_contact_delete']],
  ['Turf level 2, reports', { turf: 'level2' }, null, ['report', 'report-contact'], ['report', 'report-contact'], []],
  ['Paving sales, reports', { paving: 'sales' }, null, ['report', 'report-contact'], ['report', 'report-contact'], []],
  ['Paving level 3, a delete', { paving: 'level3' }, null, ['report'], ['report'],
    ['propose_custom_report_copy', 'propose_custom_report_change', 'propose_custom_report_delete', 'propose_custom_report_restore', 'propose_custom_schedule_delete']],
  ['a company admin, reports (Auto Reports and branding too)', { paving: 'admin' }, { role: 'admin' }, ['report'], [],
    ['propose_custom_report_copy', 'propose_custom_report_change', 'propose_custom_report_restore', 'propose_auto_report_off', 'propose_branding_change']],
  ['safety level 3', { safety: 'level3' }, null, ['safety'], ['safety'],
    ['propose_safety_document_rate', 'propose_safety_document_archive', 'propose_safety_document_restore']],
  ['safety level 3, no delete word', { safety: 'level3' }, null, ['safety'], [], ['propose_safety_document_rate', 'propose_safety_document_restore']],
  ['safety crew', { safety: 'level1' }, null, ['safety'], ['safety'], []],
  ['scheduler level 1', { scheduler: 'level1' }, null, ['scheduler-board'], [], ['propose_board_row']],
  ['scheduler sales', { scheduler: 'sales' }, null, ['scheduler-board'], [], []],
]) {
  const got = ofG3(roles, extra, fams, dels);
  ok(`${who}: ${want.join(', ') || 'no tool'}`, got.join() === want.join(), got);
}
ok('a family not typed offers none of its tools', !ofG3({ turf: 'admin', safety: 'admin', scheduler: 'admin' }, { role: 'admin' }, ['procurement'], [])
  .some(n => /person|scheduler_crew|vacation|custom_report|custom_schedule|auto_report|report_contact|branding|safety|board_row/.test(n)));

section('The row kinds (G3): what a tool can never carry');
const props = n => Object.keys(registry.ROW_TOOLS.find(t => t.name === n).schema().properties);
ok('a person card never carries a login, role, password or the Supervisor and Driver flags',
  !props('propose_person_contact_change').some(p => /login|role|password|grant|supervisor_flag|is_supervisor|is_driver|username/.test(p)));
ok('a report copy never carries a definition of its own (only the source report\'s, read at confirm)',
  !props('propose_custom_report_copy').some(p => /definition|section|include/i.test(p)) && !props('propose_custom_report_change').some(p => /definition|section/i.test(p))
  && /unknown field "definition"/.test(registry.checkInput('propose_custom_report_copy', { source: 'Weekly', definition: { includeInternal: true } }) || ''));
ok('an Auto Report is only ever turned off: no "on", and no recipients anywhere', !props('propose_auto_report_off').some(p => /enabled|on|recipient|email|group/.test(p))
  && !props('propose_auto_report_delete').some(p => /recipient|email|group/.test(p)));
ok('the branding never carries the logo', !props('propose_branding_change').includes('logo')
  && !reportsK.TOOLS.find(t => t.name === 'propose_branding_change').schema().properties.clear.items.enum.includes('logo'));
ok('no tool for a login, a recipient group, an import or sending email', !registry.ROW_TOOLS.some(t => /login|password|recipient_group|group_delete|import|csv|send_email|send_report/.test(t.name)));
ok('a report copy is named "<name> (copy)" within the 120 characters', reportsK._test.copyName('Weekly') === 'Weekly (copy)'
  && reportsK._test.copyName('x'.repeat(200)).length === 120 && /\(copy\)$/.test(reportsK._test.copyName('x'.repeat(200))));
ok('an internal report is told by its definition', reportsK._test.internal({ definition: { includeInternal: true } })
  && !reportsK._test.internal({ definition: { includeInternal: false } }) && !reportsK._test.internal({ definition: {} }));
ok('a schedule\'s recipients are counted, never listed', (() => {
  const t = reportsK._test.recipientsText({ group_ids: [1, 2], emails: ['a@x.example', 'b@x.example'], use_job_contacts: true },
    [{ id: 1, count: 3 }, { id: 2, count: 4 }]);
  return /2 groups \(7 addresses\)/.test(t) && /2 more addresses/.test(t) && !/@/.test(t);
})());

section('The row kinds (G3): confirm, Undo and the board\'s rules');
ok('each G3 delete card asks for the record\'s own name', rowKinds.spec('vacation.clear-hours').confirmText({ username: 'jordan.m' }) === 'jordan.m'
  && rowKinds.spec('custom-report.delete').confirmText({ name: 'Weekly Owner Update' }) === 'Weekly Owner Update'
  && rowKinds.spec('custom-schedule.delete').confirmText({ report_name: 'Weekly Owner Update' }) === 'Weekly Owner Update schedule'
  && rowKinds.spec('autoreport.schedule.delete').confirmText({ name: 'Daily Summary' }) === 'Daily Summary schedule'
  && rowKinds.spec('report-contact.delete').confirmText({ name: 'Pat Kim', email: 'pat@x.example' }) === 'Pat Kim'
  && rowKinds.spec('report-contact.delete').confirmText({ name: '', email: 'pat@x.example' }) === 'pat@x.example'
  && rowKinds.spec('safety.document.archive').confirmText({ title: 'Ladder Safety' }) === 'Ladder Safety');
ok('an Auto Report is named as Manage System lists it, and found and typed by its report type\'s label too (a custom one by its report\'s name)',
  reportsK._test.autoName({ report_type: 'turf_job_summary' }) === 'Job Summary'
  && reportsK._test.autoLabel({ report_type: 'turf_job_summary' }) === 'Job Summary \u2014 Turf'
  && reportsK._test.autoLabel({ report_type: 'paving_custom_report', report_name: 'Weekly Owner Update' }) === 'Weekly Owner Update');
const inv = (k, item) => rowKinds.spec(k).inverse(item || { request: {}, after: {} });
cmp('the inverses: each change backs out by its own opposite, and no Undo where the owner said none',
  ['vacation.set-hours', 'vacation.clear-hours', 'vacation.copy-year', 'custom-report.create', 'custom-report.edit', 'custom-report.delete',
    'custom-report.restore', 'custom-schedule.delete', 'autoreport.schedule.toggle', 'autoreport.schedule.delete',
    'report-contact.delete', 'branding.edit', 'safety.document.exclude-rate', 'safety.document.archive',
    'safety.document.restore', 'sched.board-rows', 'employees.patch.person', 'employees.patch.scheduler'].map(k => inv(k, { before: { user_id: 3, hours: 40 }, request: {}, after: {} })),
  ['vacation.set-hours', 'vacation.set-hours', null, 'custom-report.delete', 'custom-report.edit', 'custom-report.restore', 'custom-report.delete', null, null, null,
    null, 'branding.edit', 'safety.document.exclude-rate', 'safety.document.restore',
    'safety.document.archive', 'sched.board-rows', 'employees.patch.person', 'employees.patch.scheduler']);
ok('  hours set where there were none back out by a clear', inv('vacation.set-hours', { before: { user_id: 3, hours: null }, request: {}, after: {} }) === 'vacation.clear-hours');
ok('a board row with no pick reads as its section\'s default: shown, but Dust Control and Trucking only when picked',
  boardK._test.effective({}, { division: 'paving', id: '1' }) === true && boardK._test.effective({}, { division: 'dust', id: '1' }) === false
  && boardK._test.effective({ 'paving::1': 'hide' }, { division: 'paving', id: '1' }) === false
  && boardK._test.effective({ 'trucking::4': 'show' }, { division: 'trucking', id: '4' }) === true);
ok('crew booked from today on keeps a row on the board (past days do not)', JSON.stringify(boardK._test.bookedFrom('2026-12-18', { division: 'paving', id: '7' },
  [{ '2026-12-17': [{ division: 'paving', jobId: '7' }], '2026-12-21': [{ division: 'paving', jobId: 7 }], '2026-12-22': [{ division: 'turf', jobId: '7' }] }]))
  === '["2026-12-21"]');

section('The row kinds (G3): what their cards may carry');
const vacCard = { v: 1, id: 'a'.repeat(32), kind: 'vacation.set-hours', division: 'company', status: 'proposed', title: 'Set vacation hours · 2027', record: 'jordan.m',
  blocks: [{ heading: 'Vacation', rows: [{ key: 'login', label: 'Login', after: 'jordan.m' }, { key: 'hours', label: 'Vacation hours', after: '80 hours', before: 'Not tracked' },
    { key: 'rate', label: 'Pay rate', after: '$31.00' }] }], sections: [{ key: 'pay', heading: 'Pay', items: ['$2,480.00'] }], warnings: [], notes: [] };
const vA = preview.filterCard(vacCard, authzOf({ turf: 'admin' }, { role: 'admin' }));
ok('a vacation card: a company admin sees the hours, and no pay anywhere', /80 hours/.test(JSON.stringify(vA)) && !/31\.00|2,480|Pay rate/.test(JSON.stringify(vA)));
ok('  anyone else is not shown it', preview.cardHidden(vacCard, authzOf({ paving: 'admin', turf: 'admin' }, { role: 'level3' }))
  && !/jordan/.test(JSON.stringify(preview.filterCard(vacCard, authzOf({ paving: 'admin' }, { role: 'level3' })))));
const crCard = { v: 1, id: 'b'.repeat(32), kind: 'custom-report.create', division: 'paving', status: 'proposed', title: 'Copy a report · Paving', record: 'Owner Update B',
  blocks: [{ heading: 'New report', rows: [{ key: 'name', label: 'Report', after: 'Owner Update B' }, { key: 'safe', label: 'Customer-safe', after: 'Yes' },
    { key: 'budget', label: 'Bid budget', after: '$90,000.00' }] }], sections: [{ key: 'afterwards', heading: 'Afterwards', items: ['It is listed'] }], warnings: [], notes: [] };
const cr1 = preview.filterCard(crCard, authzOf({ paving: 'level1' }));
ok('a report card: Paving level 1 sees it whole, and no budget at any level', /Owner Update B/.test(JSON.stringify(cr1))
  && JSON.stringify(cr1) === JSON.stringify(preview.filterCard(crCard, authzOf({ paving: 'admin' }))) && !/90,000|Bid budget/.test(JSON.stringify(cr1)));
ok('  hidden from Paving sales, and a Turf report card from Turf level 2', preview.cardHidden(crCard, authzOf({ paving: 'sales' }))
  && preview.cardHidden(Object.assign({}, crCard, { division: 'turf' }), authzOf({ turf: 'level2' }))
  && !preview.cardHidden(Object.assign({}, crCard, { division: 'turf' }), authzOf({ turf: 'level3' })));
const sdCard = { v: 1, id: 'c'.repeat(32), kind: 'safety.document.archive', division: 'safety', status: 'proposed', title: 'Archive a safety document', record: 'Ladder Safety',
  blocks: [{ heading: 'Safety document', rows: [{ key: 'title', label: 'Document', after: 'Ladder Safety' }] }], sections: [], warnings: [], notes: [] };
ok('a safety card: shown to a safety supervisor, hidden from the crew', !preview.cardHidden(sdCard, authzOf({ safety: 'level3' }))
  && preview.cardHidden(sdCard, authzOf({ safety: 'level1' })) && preview.cardHidden(sdCard, authzOf({ turf: 'admin' }, { role: 'admin' })));
const bdCard = { v: 1, id: 'd'.repeat(32), kind: 'sched.board-rows', division: 'scheduler', status: 'proposed', title: 'Take a row off the Scheduler board', record: 'Pine Ridge',
  blocks: [{ heading: 'Scheduler board', rows: [{ key: 'job', label: 'Job', after: 'Pine Ridge' }, { key: 'contract', label: 'Contract', after: '$120,000.00' }] }],
  sections: [], warnings: [], notes: [] };
ok('a board card: job identity only, at every scheduler level; hidden from sales', /Pine Ridge/.test(JSON.stringify(preview.filterCard(bdCard, authzOf({ scheduler: 'level1' }))))
  && !/120,000/.test(JSON.stringify(preview.filterCard(bdCard, authzOf({ scheduler: 'admin' })))) && preview.cardHidden(bdCard, authzOf({ scheduler: 'sales' })));
ok('the records messages keep the G3 kinds', ['people', 'vacation', 'custom-report', 'report-contact', 'auto-report', 'branding', 'safety-doc', 'sched-rows']
  .every(k => preview.touchedOut({ kind: k, divisions: ['company'], ids: ['1'] }).kind === k));

section('The row kinds (G3): the pages that read them again');
const src = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const listens = (f, kinds) => kinds.every(k => new RegExp(`FCT_RECORDS_LISTENS[^\\n]*'${k}'|_RECORDS_KINDS = [^;]*'${k}'`).test(src(f)));
for (const [f, kinds] of [
  ['divisions.html', ['people', 'vacation', 'auto-report', 'branding']],
  ['payroll.html', ['vacation']],
  ['timesheet.html', ['vacation']],
  ['safety.html', ['safety-doc']],
  ['scheduler.html', ['sched-rows', 'people']],
  ['tracker.html', ['custom-report', 'report-contact', 'branding']],
  ['paving.html', ['custom-report', 'report-contact', 'branding']],
  ['kiewit-pinetree.html', ['custom-report', 'report-contact', 'branding']],
  ['kiewit-mansio.html', ['custom-report', 'report-contact', 'branding']],
]) ok(`${f} listens for ${kinds.join(', ')}`, listens(f, kinds));
ok('custom-reports.js offers recordsChanged, and the job pages call it', /recordsChanged,/.test(src('custom-reports.js'))
  && ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'].every(f => /FCTCustomReports\.recordsChanged\(kind\)/.test(src(f))));

// ── G4: own timesheet entries and payroll's paths ───────────────────────────
const tsK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/timesheet.js'));
const payK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/payroll.js'));
const tsHandler = require(path.join(ROOT, 'api/timesheet-entries.js'));

section('The row kinds (G4): which messages open them');
for (const [m, fam] of [
  // The phrases of the build spec's table (1.8), then the other ways people ask.
  ['add 8 hours on Oak Street for today to my timesheet', 'timesheet'],
  ['pre-code Alex\'s Tuesday to Oak Street 6 hours and Pine Ridge 2', 'payroll'],
  ['submit my timesheet for today', 'timesheet'],
  ['turn in my timesheet', 'timesheet'],
  ['change the end time on my Tuesday entry to 4:30', 'timesheet'],
  ['take the lunch break off my Tuesday entry', 'timesheet'],
  ['move the lunch break to the Pine Ridge job on Tuesday', 'timesheet'],
  ['put 8 hours on Oak Street on my timesheet', 'timesheet'],
  ['add a sick day for Monday to my timesheet', 'timesheet'],
  ['send alex.r\'s Tuesday to Pat for approval', 'payroll'],
  ['refresh the rates for approved days from 12/1 to 12/12', 'payroll'],
  ['change alex.r\'s Tuesday entry to end at 4:30', 'payroll'],
  // A field of an entry cleared or taken off: the change tool, never the entry's delete.
  ['remove the travel hours from my Tuesday draft', 'timesheet'],
  ['erase the drive hours on my 12/16 timesheet', 'timesheet'],
  ['remove the overtime hours from my timesheet', 'timesheet'],
  ['remove the drive from my timesheet for Tuesday', 'timesheet'],
  ['remove the equipment from my timesheet on Tuesday', 'timesheet'],
  ['remove the excavator from my Tuesday timesheet', 'timesheet'],
  ['delete the supervisor on my timesheet', 'timesheet'],
  ['clear the notes on my Tuesday draft', 'timesheet'],
  ['send it on for approval', 'payroll'],
]) {
  const r = g(m);
  ok(`"${m}": opens ${fam}, with no delete`, r.offer && r.families.includes(fam) && !r.delFamilies.length, { offer: r.offer, families: r.families, delFamilies: r.delFamilies });
  ok('  …and nothing from an older widget (no "action")', !g(m, { renders: OLD }).offer && !(g(m, { renders: OLD }).families || []).length);
}
for (const m of [
  'how many hours did I work this week?',
  'what is waiting in payroll?',
  'Take a look at my timesheet',
  'show me my timesheet',
  'did I submit my timesheet?',
  'who has not turned in their timesheet?',
  'how do I pre-code a day?',
  'when is lunch?',
  'which days are coded?',
  'what are the rates on Oak Street?',
  // Questions, reminders and reports asked for: no change tool.
  'Is my timesheet ready to submit?',
  'Am I supposed to submit my timesheet by Friday?',
  'If I submit my timesheet late what happens?',
  'Remind me to submit my timesheet on Friday',
  'Send me drew.p\'s hours for last week',
  'send me casey.r\'s timesheet for this week',
  'I\'m going to take lunch at noon',
]) {
  const r = g(m);
  ok(`"${m}": no tools`, !r.offer && !(r.families || []).length && !(r.delFamilies || []).length, { offer: r.offer, families: r.families });
}
for (const [m, notFam] of [
  // Other families' own phrases open neither of the G4 families.
  ['set the company\'s hours a work day to 9', ['timesheet', 'payroll']],
  ['set jordan.m\'s 2027 vacation hours to 80', ['timesheet', 'payroll']],
  ['Send the Weekly Owner Update report to pat.kim@ridge.example', ['timesheet', 'payroll']],
  ['delete my two Rebar entries from procurement', ['timesheet']],
  ['set Jordan\'s paid time off for 2027 to 80 hours', ['timesheet']],
]) {
  const r = g(m);
  ok(`"${m}": not ${notFam.join(' or ')}`, !notFam.some(f => (r.families || []).includes(f) || (r.delFamilies || []).includes(f)), { families: r.families });
}
for (const [m, fams, dels] of [
  ['delete my Tuesday draft', ['timesheet'], ['timesheet']],
  ['delete my timesheet entry for Tuesday', ['timesheet'], ['timesheet']],
  ['remove the Tuesday entry from my timesheet', ['timesheet'], ['timesheet']],
  ['delete my hours for Tuesday', ['timesheet'], ['timesheet']],
  // A field of the entry, or a delete asked not to be done: no delete.
  ['remove the lunch from my Tuesday entry', ['timesheet'], []],
  ['do not delete my Tuesday draft', ['timesheet'], []],
  ['add 8 hours on Oak Street for today to my timesheet', ['timesheet'], []],
]) {
  const r = g(m);
  ok(`"${m}": delete tools for ${dels.join(', ') || 'no family'}`, r.offer && fams.every(f => r.families.includes(f))
    && JSON.stringify(r.delFamilies) === JSON.stringify(dels), { families: r.families, delFamilies: r.delFamilies });
}
ok('the delete kind of the G4 family needs a delete word (intent.DELETE_KINDS), and none is a purchase-order question',
  intent.DELETE_KINDS.includes('timesheet.delete-own-draft') && G4_KINDS.every(k => !intent.isPOKind(k)));

section('The row kinds (G4): who may, at every level, never looser than the handler');
const G4_LEVELS = [
  // who, roles, extra, [own Timesheet, payroll edit, refresh, coding, a filed day's lunch]
  ['timesheet level 1', { timesheet: 'level1' }, null, [true, false, false, false, false]],
  ['timesheet no_access', { timesheet: 'no_access' }, null, [false, false, false, false, false]],
  ['no timesheet, users.role admin', { turf: 'admin' }, { role: 'admin' }, [false, false, false, false, false]],
  ['a payroll coder (level 2) with a timesheet', { payroll: 'level2', timesheet: 'level1' }, null, [true, false, false, true, false]],
  ['a payroll approver (level 3)', { payroll: 'level3' }, null, [false, true, true, true, true]],
  ['payroll admin', { payroll: 'admin' }, null, [false, true, true, true, true]],
  ['payroll no_access, users.role admin', { payroll: 'no_access', timesheet: 'level1' }, { role: 'admin' }, [true, false, false, false, false]],
  ['platform admin', null, { isPlatformAdmin: true, role: 'level1' }, [true, true, true, true, true]],
];
for (const [who, roles, extra, want] of G4_LEVELS) {
  const a = authzOf(roles, extra);
  const got = [tsK.ownPolicy(a, 'timesheet').ok, payK.editPolicy(a, 'payroll').ok, payK.refreshPolicy(a, 'payroll').ok,
    payK.coderPolicy(a, 'payroll').ok, payK.lunchPolicy(a, 'payroll').ok];
  cmp(`${who}: own ${want[0]}, edit ${want[1]}, refresh ${want[2]}, coding ${want[3]}, a filed day's lunch ${want[4]}`, got, want);
  // The handler's own grants: canSubmit (hasDivisionAccess timesheet), and payrollAccess.
  const pa = auth.payrollAccess(a);
  ok('  never looser than the handler', (!got[0] || auth.hasDivisionAccess(a, 'timesheet')) && (!got[1] || pa.canApprove)
    && (!got[2] || pa.canApprove) && (!got[3] || pa.canCode) && (!got[4] || pa.canApprove), { got, pa });
}
ok('a coder is told the edit and the refresh are an approver\'s', /approver/.test(payK.editPolicy(authzOf({ payroll: 'level2' }), 'payroll').reason)
  && /approver/.test(payK.refreshPolicy(authzOf({ payroll: 'level2' }), 'payroll').reason));
ok('each kind keeps to its own division: an own entry is the Timesheet\'s, payroll\'s paths Payroll\'s',
  !tsK.ownPolicy(authzOf({ timesheet: 'level1', payroll: 'admin' }), 'payroll').ok && !payK.editPolicy(authzOf({ payroll: 'admin' }), 'timesheet').ok
  && !payK.coderPolicy(authzOf({ payroll: 'admin' }), 'timesheet').ok && payK.lunchPolicy(authzOf({ timesheet: 'level1' }), 'timesheet').ok);
ok('the change log of the Timesheet and of Payroll is their admins\' only (levelFor behind hasDivisionAccess)', (() => {
  const may = (roles, extra, d) => actions.execute.mayReadLog(authzOf(roles, extra), d);
  return may({ payroll: 'admin' }, null, 'payroll') && !may({ payroll: 'level3' }, null, 'payroll') && !may({ turf: 'admin' }, { role: 'admin' }, 'payroll')
    && may({ timesheet: 'admin' }, null, 'timesheet') && !may({ timesheet: 'level1' }, null, 'timesheet') && may(null, { isPlatformAdmin: true }, 'payroll');
})());
ok('the divisions are named as the pages are', policy.divisionLabel('timesheet') === 'the Timesheet' && policy.divisionLabel('payroll') === 'Payroll');

section('The row kinds (G4): which tools each login is offered');
const ofG4 = (roles, extra, fams, dels) => registry.toolsFor(authzOf(roles, extra), { families: fams, delFamilies: dels || [], po: false })
  .map(t => t.name).filter(n => registry.ROW_TOOLS.some(t => t.name === n));
const OWN_T = ['propose_timesheet_entry', 'propose_timesheet_entry_change', 'propose_timesheet_submit'];
for (const [who, roles, extra, fams, dels, want] of [
  ['timesheet level 1, own words', { timesheet: 'level1' }, null, ['timesheet'], [], OWN_T.concat('propose_lunch_break_move')],
  ['  …with a delete word', { timesheet: 'level1' }, null, ['timesheet'], ['timesheet'], OWN_T.concat('propose_timesheet_entry_delete', 'propose_lunch_break_move')],
  ['timesheet level 1, payroll words', { timesheet: 'level1' }, null, ['payroll'], [], []],
  ['a payroll coder, payroll words', { payroll: 'level2' }, null, ['payroll'], [], ['propose_precode', 'propose_send_for_approval']],
  ['a payroll approver, payroll and timesheet words', { payroll: 'level3' }, null, ['timesheet', 'payroll'], ['timesheet'],
    ['propose_payroll_entry_change', 'propose_lunch_break_move', 'propose_rate_refresh', 'propose_precode', 'propose_send_for_approval']],
  ['no timesheet, users.role admin', { turf: 'admin' }, { role: 'admin' }, ['timesheet', 'payroll'], ['timesheet'], []],
]) {
  const got = ofG4(roles, extra, fams, dels);
  ok(`${who}: ${want.join(', ') || 'no tool'}`, got.join() === want.join(), got);
}
ok('a family not typed offers none of its tools', !ofG4({ timesheet: 'admin', payroll: 'admin' }, null, ['procurement'], [])
  .some(n => /timesheet|payroll|lunch|rate_refresh|precode|send_for/.test(n)));

section('The model\'s CHANGES paragraph names every row family with a tool (F3)');
{
  // The prompt as the model is sent it (PR 4's clauses are built from the
  // kinds registered), the paragraph and the lines under it (PR 5 G7's CRM is
  // told in its own line).
  const para = (/\nCHANGES\n([\s\S]*?)\n\n/.exec(require(path.join(ROOT, 'api/ai/mathis.js')).SYSTEM) || [])[1] || '';
  // Each family as the paragraph names it.
  const NAMED = {
    procurement: /a row of a job's Procurement sheet/, 'po-from-procurement': /raise one purchase order for some of its rows/,
    'supplier-contact': /a supplier contact/, doc: /a file in a job's Documents/, deadline: /a deadline on a job division's Home tab/,
    'equipment-hours': /hours a work day for equipment utilization/, people: /a person's card in the Team Directory/, vacation: /a login's vacation hours/,
    report: /a saved custom report/, 'report-contact': /a saved report contact/, safety: /a Safety Center document/, 'scheduler-board': /the crew scheduling board/,
    timesheet: /your own timesheet entries/, payroll: /the crew's timesheet entries \(a change to an entry, its lunch, a refresh of the pay rates, a pre-code, or sending entries for approval\)/,
    fuel: /your own fuel entries/, 'fuel-admin': /Fuel Admin's work \(approve or un-approve an entry, mark its balance, change or delete one, its vehicles, and the statement matches\)/,
    driver: /a driver's haul report/, 'quarry-sales': /your own sale drafts/,
    'pick-list': /a division's Manage Lists \(add, change or delete an employee, machine, cost code, field type, job class or infill type/,
    supplier: /a division's supplier list \(add, change, rename, merge or delete a supplier\)/,
    crm: /The CRM: a contact, a company or school, an opportunity, or a field on the Fields list is a record/,
    'schedule-template': /a division's construction schedule templates \(save a job's saved Construction Schedule as a new template, or delete one\)/,
    scale: /a division's Scale of Economy entries \(delete one\)/,
    'scheduler-booking': /Crew bookings: a person or machine booked on a job and day, a change to a booking .*a saved crew made, changed or deleted/,
    // PR 4 (G2-G6): each clause named once its family's kind is registered.
    job: /a job's own record \(its Info fields, the year it counts in on the Home tab(?:, a new job)?(?:, archiving one or bringing one back)?\)/,
    planner: /a day of a job's Projection Planner \(the Daily Production Rate view/,
    invoice: /a job's invoices or combined invoices/, 'contract-split': /a job's contract by year \(its split\)/,
    'bid-line': /a job's bid lines and their change orders/, bonus: /the Financials bonus figures/,
    conschedule: /a job's Construction Schedule \(its rows and its header; applying a template is done on the Construction Schedule tab\)/,
    // docs8 B: the library's folders and the report logo, with the Safety Center (a file kind).
    places: /or in their library's folders, the Safety Center or the report logo, with a card/,
    // docs8 D: a file Mathis made, saved to the library.
    make: /A file you made in this conversation is saved to the user's library only with a card/,
    // docs8 E: people tagged on a library file.
    tags: /People are tagged on a file in the user's library only with a card \(propose_tag_people, propose_untag\)/,
  };
  const families = [...new Set(registry.ROW_TOOLS.map(t => t.family))];
  const missing = families.filter(f => !NAMED[f] || !NAMED[f].test(para));
  ok(`every row family with a tool is named (${families.length} families)`, para && !missing.length, missing);
  // PR 4's clauses are on the first line, each only once its family has a
  // tool: a build never tells the model of a change it cannot make (before:
  // G2 alone named G3 to G6's invoices, contract split, bid lines, bonus and
  // Construction Schedule, and a new job, archiving and bringing one back).
  const first = para.split('\n')[0];
  const PR4 = ['job', 'planner', 'invoice', 'contract-split', 'bid-line', 'bonus', 'conschedule'];
  const PR4_ANY = { job: /a job's own record/, planner: /Projection Planner/, invoice: /a job's invoices/, 'contract-split': /a job's contract by year/,
    'bid-line': /a job's bid lines/, bonus: /bonus figures/, conschedule: /a job's Construction Schedule/ };
  ok('the first line names each PR 4 family with a tool', PR4.filter(f => families.includes(f)).every(f => NAMED[f].test(first)), PR4.filter(f => families.includes(f) && !NAMED[f].test(first)));
  ok('…and none without one (no change promised before its tool)', PR4.filter(f => !families.includes(f)).every(f => !PR4_ANY[f].test(first)),
    PR4.filter(f => !families.includes(f) && PR4_ANY[f].test(first)));
  const kindHere = k => registry.ROW_TOOLS.some(t => t.kind === k);
  const own = (/a job's own record \(([^)]*)\)/.exec(first) || [])[1] || '';
  ok('…the job\'s own record names a new job, archiving and bringing one back only with their kinds', [['job.create', /a new job/], ['job.archive', /archiving one/], ['job.restore', /bringing one back/]]
    .every(([k, re]) => kindHere(k) === re.test(own)), own);
  ok('…and the Scale of Economy clause is the last before them, its "or" moved to the last clause', /Scale of Economy entries \(delete one\)/.test(first)
    && (first.match(/, or to /g) || []).length === 1 && !/, or to a division's Scale of Economy/.test(first) === PR4.some(f => families.includes(f)), first.slice(-700));
  ok('…and puts no dollar figure on it', !/\$\s?\d/.test(first));
}

section('The row kinds (G4): what a tool can never carry');
const keysOf = function walk(x, out = []) {
  if (!x || typeof x !== 'object') return out;
  for (const [k, v] of Object.entries(x.properties || {})) { out.push(k); walk(v, out); }
  if (x.items) walk(x.items, out);
  return out;
};
const G4_TOOLS = registry.ROW_TOOLS.filter(t => G4_KINDS.includes(t.kind));
ok('no G4 tool carries a pay rate, a labor dollar, a price or an amount', G4_TOOLS.length === 9
  && G4_TOOLS.every(t => !keysOf(t.schema()).some(k => /(?:^|_)(?:rates?|pay|dollars?|wages?|amounts?|prices?|cost(?!_code)|labor_cost|prevailing)(?:_|$)/.test(k))), G4_TOOLS.map(t => [t.name, keysOf(t.schema())]));
ok('no G4 tool carries a status, an approval, a login or a user id (the entry\'s owner is the token\'s)',
  G4_TOOLS.every(t => !keysOf(t.schema()).some(k => /^(?:status|approved?|user_id|userid|login|password|role)$/.test(k))));
ok('the own entry\'s tools never name another employee', ['propose_timesheet_entry', 'propose_timesheet_entry_change', 'propose_timesheet_submit',
  'propose_timesheet_entry_delete'].every(n => !keysOf(registry.ROW_TOOLS.find(t => t.name === n).schema()).includes('employee')));
ok('an approval is never a chat tool, nor an un-submit, a re-split or a bulk change', !registry.ROW_TOOLS.some(t => /_approve|unapprove|unsubmit|resplit|bulk/.test(t.name)));
ok('checkInput refuses a rate smuggled into a pre-code row', /unknown field "rate"/.test(registry.checkInput('propose_precode',
  { employee: 'alex.r', rows: [{ cost_code: '01-100', sub_code: '10', hours: '8', rate: '42' }] }) || ''));

section('The row kinds (G4): confirm, Undo and the handler\'s own words');
ok('the delete card asks for the entry\'s day and job as shown (an entry has no number)',
  rowKinds.spec('timesheet.delete-own-draft').confirmText({ work_date: '2026-12-16', entry_type: 'daily', job_label: 'Oak Street \u00b7 26045' }) === '12/16 Oak Street'
  && tsK._test.deleteTyped({ work_date: '2026-12-14', entry_type: 'time_off', time_off_type: 'sick' }) === '12/14 Sick',
  [rowKinds.spec('timesheet.delete-own-draft').confirmText({ work_date: '2026-12-16', entry_type: 'daily', job_label: 'Oak Street \u00b7 26045' }),
    tsK._test.deleteTyped({ work_date: '2026-12-14', entry_type: 'time_off', time_off_type: 'sick' })]);
const inv4 = (k, item) => rowKinds.spec(k).inverse(item || { request: {}, after: {} });
cmp('the inverses: a create backs out by a delete, a delete by a re-create, an edit or a lunch by its own kind; no Undo for a submit, a refresh or a send',
  G4_KINDS.map(k => inv4(k, { before: { split: [{ cost_code: '01-100' }] }, request: {}, after: {} })),
  ['timesheet.delete-own-draft', 'timesheet.edit-own-draft', null, 'timesheet.create', 'payroll.edit-entry', 'payroll.lunch-holder', null, 'coding.precode', null]);
ok('  a pre-code with no codes before has no Undo, and each no-Undo card says so', inv4('coding.precode', { before: { split: null }, request: {}, after: {} }) === null
  && /No Undo/.test(rowKinds.spec('coding.precode').noUndoNote({})) && /un-submit/.test(rowKinds.spec('timesheet.submit').noUndoNote({}))
  && /No Undo/.test(rowKinds.spec('payroll.refresh-rates').noUndoNote({})) && /No Undo/.test(rowKinds.spec('coding.send').noUndoNote({})));
ok('the handler exports what the kinds read: normalizeEntryBody, validateSplit, injectedRowCount',
  typeof tsHandler._test.normalizeEntryBody === 'function' && typeof tsHandler._test.validateSplit === 'function' && typeof tsHandler.injectedRowCount === 'function');
ok('a day named by a weekday must be typed (the most recent one, today included)', (() => {
  const b = { today: '2026-12-18', typed: ['add 8 hours for tuesday'], inTyped: x => /tuesday/i.test(x) };
  return tsK._test.dayOf(b, 'Tuesday').iso === '2026-12-15' && Boolean(tsK._test.dayOf(b, 'Wednesday').error);
})(), [tsK._test.dayOf({ today: '2026-12-18', typed: ['add 8 hours for tuesday'], inTyped: x => /tuesday/i.test(x) }, 'Tuesday')]);
ok('clock times read as the form does: "7" then "3:30" is 07:00 to 15:30', (() => {
  const b = { today: '2026-12-18', typed: ['7 to 3:30'], inTyped: () => true };
  const s = tsK._test.timeOf(b, '7', 'start'), e = tsK._test.timeOf(b, '3:30', 'end', s.value);
  return s.value === '07:00' && e.value === '15:30';
})());
ok('a lunch moved works out each job\'s hours as the handler does', (() => {
  const plan = payK._test.planOf([{ id: '1', start_time: '07:00', end_time: '11:00', lunch_break: true, computed_hours: 3.5 },
    { id: '2', start_time: '11:00', end_time: '15:30', lunch_break: false, computed_hours: 4.5 }], '2');
  return plan[0].hours === 4 && plan[0].moves && plan[1].hours === 4 && plan[1].holds && plan[1].moves;
})());
ok('the refresh card\'s fingerprint is its counts and the cost rows it would re-price, never a rate',
  payK._test.refreshPrint({ updated: 2, reclassified: [5, 3], rowIds: ['9', '4'], rates: { a: 1 } }) === payK._test.refreshPrint({ updated: 2, reclassified: [3, 5], rowIds: ['4', '9'] })
  && payK._test.refreshPrint({ updated: 2, reclassified: [], rowIds: ['4'] }) !== payK._test.refreshPrint({ updated: 2, reclassified: [], rowIds: ['5'] }));

section('The row kinds (G4): what their cards may carry');
const codeCard = { v: 1, id: 'e'.repeat(32), kind: 'coding.precode', division: 'payroll', status: 'proposed', title: 'Pre-code alex.r\'s day', record: 'alex.r 12/15 Oak Street 07:00-15:30',
  blocks: [{ heading: 'The day', rows: [{ key: 'employee', label: 'Employee', after: 'alex.r' }, { key: 'hours', label: 'Hours to code', after: '8.00 h' },
    { key: 'rate', label: 'Pay rate', after: '$34.00' }, { key: 'labor_cost', label: 'Labor dollars', after: '$272.00' }, { key: 'prevailing', label: 'Prevailing rate', after: '$51.00' }] }],
  sections: [{ key: 'codes', heading: 'Codes', items: ['01-100 / 10 \u00b7 8.00 h'] }, { key: 'pay', heading: 'Pay', items: ['$272.00'] },
    { key: 'labor', heading: 'Labor dollars', items: ['$272.00'] }], warnings: [], notes: [] };
const coderSees = preview.filterCard(codeCard, authzOf({ payroll: 'level2' }));
const keysIn = c => [].concat(...(c.blocks || []).map(b => (b.rows || []).map(r => r.key)), (c.sections || []).map(x => x.key));
ok('T2: the coder\'s pre-code card has no rate or labor-dollar key, and no dollar figure', !keysIn(coderSees).some(k => /rate|pay|labor|cost|dollar|wage|prevailing/.test(k))
  && !/\$/.test(JSON.stringify(coderSees)) && /01-100/.test(JSON.stringify(coderSees)) && /8\.00 h/.test(JSON.stringify(coderSees)), keysIn(coderSees));
ok('  nor the approver\'s or the platform admin\'s: the codes and the hours only', [authzOf({ payroll: 'level3' }), authzOf(null, { isPlatformAdmin: true })]
  .every(a => !/\$|Pay rate|Labor dollars/.test(JSON.stringify(preview.filterCard(codeCard, a))) && /01-100/.test(JSON.stringify(preview.filterCard(codeCard, a)))));
ok('  and none of it to a login without payroll', preview.cardHidden(codeCard, authzOf({ timesheet: 'level1' })) && preview.cardHidden(codeCard, authzOf({ turf: 'admin' }, { role: 'admin' })));
const ownCard = { v: 1, id: 'f'.repeat(32), kind: 'timesheet.create', division: 'timesheet', status: 'proposed', title: 'Add a timesheet entry', record: '12/18 Oak Street 07:00-15:30',
  blocks: [{ heading: 'Timesheet entry', rows: [{ key: 'date', label: 'Date', after: 'Fri 12/18' }, { key: 'job', label: 'Job', after: 'Oak Street' },
    { key: 'hours', label: 'Hours', after: '8.00 h' }, { key: 'rate', label: 'Rate', after: '$34.00' }] }],
  sections: [{ key: 'afterwards', heading: 'Afterwards', items: ['Saved as a draft'] }, { key: 'pay', heading: 'Pay', items: ['$272.00'] }], warnings: [], notes: [] };
const selfSees = preview.filterCard(ownCard, authzOf({ timesheet: 'level1' }));
ok('an own entry\'s card: the entry, and no rate or pay', /Oak Street/.test(JSON.stringify(selfSees)) && /8\.00 h/.test(JSON.stringify(selfSees))
  && !/\$|"Rate"|"Pay"/.test(JSON.stringify(selfSees)), selfSees);
ok('  hidden from a login without the Timesheet', preview.cardHidden(ownCard, authzOf({ turf: 'admin' }, { role: 'admin' })));
const refreshCard = { v: 1, id: '1'.repeat(32), kind: 'payroll.refresh-rates', division: 'payroll', status: 'proposed', title: 'Refresh rates', record: '12/1 - 12/12',
  blocks: [{ heading: 'Refresh rates', rows: [{ key: 'scanned', label: 'Cost rows read', after: '40' }, { key: 'to_update', label: 'Cost rows re-priced', after: '6' },
    { key: 'rates', label: 'Rates', after: '$51.00' }] }], sections: [], warnings: [], notes: [] };
ok('a refresh card shows counts only, and only to an approver', !/\$/.test(JSON.stringify(preview.filterCard(refreshCard, authzOf({ payroll: 'level3' }))))
  && /40/.test(JSON.stringify(preview.filterCard(refreshCard, authzOf({ payroll: 'level3' })))) && preview.cardHidden(refreshCard, authzOf({ payroll: 'level2' })));
ok('the records messages keep the timesheet kind', preview.touchedOut({ kind: 'timesheet', divisions: ['payroll'], ids: ['4'] }).kind === 'timesheet');
ok('a card in the change log: its owner, or a payroll approver, never another field login', (() => {
  const row = { kind: 'timesheet.create', user_id: 7 };
  return rowKinds.readerSees(row, authzOf({ timesheet: 'level1' })) && !rowKinds.readerSees(row, authzOf({ timesheet: 'admin' }, { userId: 9 }))
    && rowKinds.readerSees(row, authzOf({ payroll: 'level3' }, { userId: 9 })) && !rowKinds.readerSees(row, authzOf({ payroll: 'level2' }, { userId: 9 }));
})());

section('The row kinds (G4): the pages that read them again');
for (const [f, kinds] of [
  ['payroll.html', ['vacation', 'timesheet']],
  ['timesheet.html', ['vacation', 'timesheet']],
]) ok(`${f} listens for ${kinds.join(', ')}`, listens(f, kinds));
ok('timesheet.html reads its list again through loadEntries (not while the form saves); payroll.html its grid through applyFilters (not under an open window)',
  /function _tsRecordsGo\(\)[\s\S]{0,900}?formWriting[\s\S]{0,200}?loadEntries\(\)/.test(src('timesheet.html'))
  && /function _tsRecordsGo\(\)[\s\S]{0,500}?modal-backdrop\.open[\s\S]{0,600}?applyFilters\(\)/.test(src('payroll.html')));

section('The row kinds (G5): which messages open them');
for (const [m, fam] of [
  // The phrases of the build spec, then the other ways people ask.
  ['add a fuel entry: truck 412, 38 gallons, today', 'fuel'],
  ['mark these three fill-ups balanced', 'fuel-admin'],
  ['report 12 loads, 260 tons on my 7am haul', 'driver'],
  ['save a sale draft: Ridge Builders, 22 tons of #57, cash', 'quarry-sales'],
  ['submit my fuel entry for today', 'fuel'],
  ['change the gallons on my Wednesday fuel draft to 44', 'fuel'],
  ['unapprove the 12/16 fill-up for truck 412', 'fuel-admin'],
  ['approve the 12/16 fuel entry for truck 412', 'fuel-admin'],
  ['flag the 12/16 fill-up for truck 412 as an issue: card swiped twice', 'fuel-admin'],
  ['add truck 415 to the vehicle list, VIN 1FTFW1E50NFA00001', 'fuel-admin'],
  ['retire truck 415 on the vehicle list', 'fuel-admin'],
  ['tick truck 412 on the December statement match as resolved', 'fuel-admin'],
  ['put 260 tons and 12 loads on my 7am haul', 'driver'],
  ['change the tons on my 12/18 sale to 24', 'quarry-sales'],
  ['record a sale: Ridge Builders, 22 tons, cash', 'quarry-sales'],
  // A field of a record cleared or taken off: the change tool, never the record's delete.
  ['remove the gallons from my Tuesday fuel draft', 'fuel'],
  ['clear the tank on my Tuesday fuel draft', 'fuel'],
  ['remove the payment from my sale draft', 'quarry-sales'],
  ['remove the VIN from truck 412 on the vehicle list', 'fuel-admin'],
  ['remove the note from truck 412 on the December statement match', 'fuel-admin'],
  ['do not delete my fuel draft, just change the gallons to 40', 'fuel'],
]) {
  const r = g(m);
  ok(`"${m}": opens ${fam}, with no delete`, r.offer && r.families.includes(fam) && !r.delFamilies.length, { offer: r.offer, families: r.families, delFamilies: r.delFamilies });
  ok('  …and nothing from an older widget (no "action")', !g(m, { renders: OLD }).offer && !(g(m, { renders: OLD }).families || []).length);
}
for (const m of [
  'how much fuel did truck 412 use?',
  'what\'s the fuel variance this month?',
  'what are my hauls today?',
  'what did we sell yesterday?',
  'did I submit my fuel entry?',
  'which fill-ups are not balanced?',
  'show me the vehicle list',
  'how do I report a haul?',
  'is my sale draft saved?',
  // The bare words of a family verb, with no record after them, ask for nothing.
  'send me my hauls for tomorrow',
  'Report my hauls for the week',
  'put together a list of my hauls',
  'I\'m reporting late because the truck broke down on my haul',
  'Balancing fill-ups is taking forever',
  'Explain the balancing process for fill-ups',
  'We could save fuel by idling less',
  'save me a list of the fill-ups',
  // What a change would do, asked, opens no tools, nor any delete.
  'Would deleting PO-0043 remove its deliveries?',
  'Would deleting the Rebar #4 row on the procurement sheet break its order?',
  'Would deleting the Dana Lee contact for Northwind Supply lose her email?',
  'Would deleting the Geotech Report.pdf file take it off PO-0042?',
  'Would deleting the Hillview Lot deadline clear the Home tab?',
  'Would removing Pat from the crew list on the scheduler lose their phone number?',
  'Would deleting jordan.m\'s 2027 vacation hours lose the carry-over?',
  'Would deleting the Weekly Owner Update custom report stop its schedule?',
  'Would deleting the Hillview Lot report contacts stop their emails?',
  'Would archiving the March toolbox talk change the signature rate?',
  'Would taking Hillview Lot off the scheduler board lose its crew?',
  'Would deleting my Tuesday timesheet entry lose my hours?',
  'Would deleting drew.p\'s Tuesday payroll entry change the coding?',
  'Would deleting my Tuesday fuel draft lose anything?',
  'Would deleting truck 412 from the vehicle list affect its fill-ups?',
  'Would deleting the Ridgeline October statement match remove the ticks?',
  'Would deleting my Tuesday sale draft lose the price?',
  'Would that delete my haul report for the 7am haul?',
  'Would it remove the gallons from my Tuesday fuel draft?',
  'Explain how deleting a fuel draft works',
  'Summarize the fill-ups I need to approve',
]) {
  const r = g(m);
  ok(`"${m}": a question, no tools`, !r.offer && !r.del && !(r.families || []).length && !(r.delFamilies || []).length,
    { offer: r.offer, del: r.del, families: r.families, delFamilies: r.delFamilies });
}
// "Would you…" and "Would it be possible to…" still ask for the change.
ok('"would you mark PO-0043 approved" is still a request', g('would you mark PO-0043 approved').offer);
ok('"would you delete my Tuesday fuel draft" is still a request, with its delete', (r => r.offer && r.delFamilies.includes('fuel'))(g('would you delete my Tuesday fuel draft')));
ok('"Would it be possible to delete my Tuesday sale draft?" is still a request', (r => r.offer && r.delFamilies.includes('quarry-sales'))(g('Would it be possible to delete my Tuesday sale draft?')));
// The family verbs with their record still open the family.
for (const [m, fam] of [
  ['send in my fuel entry for today', 'fuel'],
  ['save my Tuesday fuel draft', 'fuel'],
  ['save the 38 gallons for truck 412 as a draft', 'fuel'],
  ['balance these three fill-ups', 'fuel-admin'],
  ['please balance the fill-ups for truck 412', 'fuel-admin'],
  ['save the December statement match', 'fuel-admin'],
  ['send my haul report for the 7am: 12 loads, 260 tons', 'driver'],
  ['report on my 7am haul: 12 loads, 260 tons', 'driver'],
  ['send in my report for the 7am haul', 'driver'],
  ['fill in my 7am haul report: 12 loads', 'driver'],
  ['save my haul report for the 7am haul', 'driver'],
  ['save it as a draft: a sale to Ridge Builders, 22 tons of #57, cash', 'quarry-sales'],
  ['save my Tuesday sale draft', 'quarry-sales'],
]) {
  const r = g(m);
  ok(`"${m}": opens ${fam}`, r.offer && r.families.includes(fam), { offer: r.offer, families: r.families });
}
for (const [m, fam, kinds] of [
  ['delete my Tuesday fuel draft', 'fuel', null],
  ['delete truck 412\'s fill-up from 12/16', 'fuel-admin', ['fueladmin.delete']],
  ['delete truck 615 from the vehicle list', 'fuel-admin', ['fuel.vehicle.delete']],
  ['delete the December statement match', 'fuel-admin', ['fuel.match.delete']],
  ['delete my Tuesday sale draft', 'quarry-sales', null],
]) {
  const r = g(m);
  ok(`"${m}": opens ${fam} with its delete${kinds ? ` (${kinds.join(', ')} only)` : ''}`, r.offer && r.families.includes(fam) && r.delFamilies.includes(fam)
    && (!kinds || JSON.stringify(r.delKinds[fam]) === JSON.stringify(kinds)), r);
}
ok('"delete my Tuesday sale draft" is never a timesheet\'s delete', !g('delete my Tuesday sale draft').families.includes('timesheet'));
// A name with a preposition in it keeps the family's words after it ("…Larkspur
// fuel entry", "…lot quarry sale draft"): that family's delete (F1-P1).
for (const [m, fams, tool] of [
  ['delete the Haul to Larkspur fuel entry', ['fuel', 'fuel-admin'], 'propose_fuel_entry_delete'],
  ['delete the Gravel for the lot quarry sale draft', ['quarry-sales'], 'propose_sale_draft_delete'],
]) {
  const r = g(m);
  const tools = r.offer ? registry.toolsFor(authzOf({ fuel: 'level1', quarry_sales: 'level1' }), { del: r.del, kinds: r.kinds, families: r.families,
    delFamilies: r.delFamilies, delKinds: r.delKinds, po: r.po }).map(t => t.name) : [];
  ok(`"${m}": opens ${fams.join(', ')} with its delete`, JSON.stringify(r.delFamilies) === JSON.stringify(fams) && fams.every(f => r.families.includes(f))
    && tools.includes(tool), { families: r.families, delFamilies: r.delFamilies, tools });
}
ok('"approve jordan\'s fuel entry from Tuesday" is never payroll\'s', !g('approve jordan\'s fuel entry from Tuesday').families.includes('payroll'));
ok('"report 12 loads on my 7am haul" is never a saved report\'s', !g('report 12 loads, 260 tons on my 7am haul').families.includes('report'));
ok('a haul has no delete from chat', !g('delete my 7am haul report').delFamilies.includes('driver'));
ok('fuel on a purchase order is the order\'s', !g('add 38 gallons of diesel to PO-0042').families.some(f => /^fuel/.test(f)));
ok('the G5 deletes are delete kinds, never purchase-order kinds', ['fuel.delete-draft', 'fueladmin.delete', 'fuel.vehicle.delete', 'fuel.match.delete', 'qsales.delete']
  .every(k => intent.DELETE_KINDS.includes(k)) && G5_KINDS.every(k => !intent.isPOKind(k)));

section('The row kinds (G5): who may, at every level, never looser than the handler');
const fuelK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/fuel.js'));
const fadK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/fuel-admin.js'));
const drvK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/driver.js'));
const qsK = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/quarry-sales.js'));
const G5_LEVELS = [
  // who, roles, extra, [own fuel, Fuel Admin, haul report, own sale drafts]
  ['fuel level 1', { fuel: 'level1' }, null, [true, false, false, false]],
  ['fuel no_access', { fuel: 'no_access' }, null, [false, false, false, false]],
  ['Fuel Admin level 1', { fuel_admin: 'level1' }, null, [false, true, false, false]],
  ['Fuel Admin admin, no fuel', { fuel_admin: 'admin' }, null, [false, true, false, false]],
  ['a driver', { driver: 'level1' }, null, [false, false, true, false]],
  ['the trucking office', { trucking: 'admin' }, null, [false, false, true, false]],
  ['Quarry Sales level 1', { quarry_sales: 'level1' }, null, [false, false, false, true]],
  ['the quarry office (no Quarry Sales)', { quarry: 'admin' }, null, [false, false, false, false]],
  ['Quarry Sales sales', { quarry_sales: 'sales' }, null, [false, false, false, true]],
  ['none of these, users.role admin', { turf: 'admin' }, { role: 'admin' }, [false, false, false, false]],
  ['platform admin', null, { isPlatformAdmin: true, role: 'level1' }, [true, true, true, true]],
];
for (const [who, roles, extra, want] of G5_LEVELS) {
  const a = authzOf(roles, extra);
  const got = [fuelK.ownPolicy(a, 'fuel').ok, fadK.adminPolicy(a, 'fuel_admin').ok, drvK.driverPolicy(a, 'driver').ok, qsK.ownPolicy(a, 'quarry_sales').ok];
  cmp(`${who}: own fuel ${want[0]}, Fuel Admin ${want[1]}, haul report ${want[2]}, own sale drafts ${want[3]}`, got, want);
  // The handlers' own grants: canSubmit (fuel), canAdmin (fuel_admin or platform), driver or trucking, quarry_sales.
  ok('  never looser than the handler', (!got[0] || auth.hasDivisionAccess(a, 'fuel')) && (!got[1] || auth.hasDivisionAccess(a, 'fuel_admin') || a.isPlatformAdmin)
    && (!got[2] || auth.hasDivisionAccess(a, 'driver') || auth.hasDivisionAccess(a, 'trucking')) && (!got[3] || auth.hasDivisionAccess(a, 'quarry_sales')), got);
}
ok('each kind keeps to its own division', !fuelK.ownPolicy(authzOf({ fuel: 'level1', fuel_admin: 'admin' }), 'fuel_admin').ok
  && !fadK.adminPolicy(authzOf({ fuel_admin: 'admin' }), 'fuel').ok && !drvK.driverPolicy(authzOf({ driver: 'level1' }), 'trucking').ok
  && !qsK.ownPolicy(authzOf({ quarry_sales: 'level1' }), 'quarry').ok);
ok('the change logs are each page\'s admins\' only (levelFor behind hasDivisionAccess)', (() => {
  const may = (roles, extra, d) => actions.execute.mayReadLog(authzOf(roles, extra), d);
  return may({ fuel_admin: 'admin' }, null, 'fuel_admin') && !may({ fuel_admin: 'level2' }, null, 'fuel_admin') && !may({ turf: 'admin' }, { role: 'admin' }, 'fuel_admin')
    && may({ fuel: 'admin' }, null, 'fuel') && !may({ fuel: 'level1' }, null, 'fuel') && may({ driver: 'admin' }, null, 'driver') && !may({ driver: 'level1' }, null, 'driver')
    && may({ quarry_sales: 'admin' }, null, 'quarry_sales') && !may({ quarry: 'admin' }, { role: 'admin' }, 'quarry_sales') && may(null, { isPlatformAdmin: true }, 'fuel');
})());
ok('the divisions are named as the pages are', policy.divisionLabel('fuel') === 'Fuel Submissions' && policy.divisionLabel('fuel_admin') === 'Fuel Admin'
  && policy.divisionLabel('quarry_sales') === 'Quarry Sales' && policy.divisionLabel('driver') === 'the driver page');

section('The row kinds (G5): which tools each login is offered');
const ofG5 = (roles, extra, fams, dels, delKinds) => registry.toolsFor(authzOf(roles, extra), { families: fams, delFamilies: dels || [], delKinds: delKinds || {}, po: false })
  .map(t => t.name).filter(n => registry.ROW_TOOLS.some(t => t.name === n));
const FUEL_T = ['propose_fuel_entry', 'propose_fuel_entry_change', 'propose_fuel_submit'];
const FAD_T = ['propose_fuel_approval', 'propose_fuel_balance', 'propose_fuel_office_edit', 'propose_fuel_vehicle', 'propose_fuel_match_line'];
for (const [who, roles, extra, fams, dels, delKinds, want] of [
  ['fuel level 1, fuel words', { fuel: 'level1' }, null, ['fuel', 'fuel-admin'], [], null, FUEL_T],
  ['  …with a delete word', { fuel: 'level1' }, null, ['fuel', 'fuel-admin'], ['fuel', 'fuel-admin'], null, FUEL_T.concat('propose_fuel_entry_delete')],
  ['Fuel Admin, fuel words', { fuel_admin: 'admin' }, null, ['fuel', 'fuel-admin'], [], null, FAD_T],
  ['Fuel Admin, a vehicle\'s delete', { fuel_admin: 'admin' }, null, ['fuel-admin'], ['fuel-admin'], { 'fuel-admin': ['fuel.vehicle.delete'] },
    ['propose_fuel_approval', 'propose_fuel_balance', 'propose_fuel_office_edit', 'propose_fuel_vehicle', 'propose_fuel_vehicle_delete', 'propose_fuel_match_line']],
  ['Fuel Admin, a match\'s delete', { fuel_admin: 'admin' }, null, ['fuel-admin'], ['fuel-admin'], { 'fuel-admin': ['fuel.match.delete'] }, FAD_T.concat('propose_fuel_match_delete')],
  ['a driver, haul words', { driver: 'level1' }, null, ['driver'], [], null, ['propose_haul_report']],
  ['a fuel login, haul words', { fuel: 'level1' }, null, ['driver'], [], null, []],
  ['Quarry Sales, sale words and a delete', { quarry_sales: 'level1' }, null, ['quarry-sales'], ['quarry-sales'], null,
    ['propose_sale_draft', 'propose_sale_draft_change', 'propose_sale_draft_delete']],
  // 7B-3: the quarry office's sale words are its Sales Tracking lines' cards (its own drafts stay Quarry Sales').
  ['the quarry office, sale words', { quarry: 'admin' }, null, ['quarry-sales'], ['quarry-sales'], null,
    ['propose_quarry_sale_line', 'propose_quarry_sale_line_change', 'propose_quarry_sale_line_delete']],
  ['  …a draft\'s delete named: no line delete', { quarry: 'admin', quarry_sales: 'level1' }, null, ['quarry-sales'], ['quarry-sales'], { 'quarry-sales': ['qsales.delete'] },
    ['propose_sale_draft', 'propose_sale_draft_change', 'propose_sale_draft_delete', 'propose_quarry_sale_line', 'propose_quarry_sale_line_change']],
  ['none of these, users.role admin', { turf: 'admin' }, { role: 'admin' }, ['fuel', 'fuel-admin', 'driver', 'quarry-sales'], ['fuel', 'fuel-admin', 'quarry-sales'], null, []],
]) {
  const got = ofG5(roles, extra, fams, dels, delKinds);
  ok(`${who}: ${want.join(', ') || 'no tool'}`, got.join() === want.join(), got);
}
ok('a family not typed offers none of its tools', !ofG5({ fuel: 'admin', fuel_admin: 'admin', driver: 'admin', quarry_sales: 'admin' }, null, ['procurement'], [])
  .some(n => /fuel|haul|sale_draft/.test(n)));

section('The row kinds (G5): what a tool can never carry');
const G5_TOOLS = registry.ROW_TOOLS.filter(t => G5_KINDS.includes(t.kind));
ok('every G5 kind has its tool', G5_TOOLS.length === 16, G5_TOOLS.map(t => t.name));
ok('no fuel or haul tool carries a price, a rate, a total or an amount', G5_TOOLS.filter(t => !/sale_draft/.test(t.name))
  .every(t => !keysOf(t.schema()).some(k => /(?:^|_)(?:rates?|prices?|totals?|amounts?|dollars?|cost|pay)(?:_|$)/.test(k))), G5_TOOLS.map(t => [t.name, keysOf(t.schema())]));
ok('a sale draft\'s tool takes the price a ton the form asks for, never the amount (the handler works it out)', G5_TOOLS.filter(t => /sale_draft/.test(t.name))
  .every(t => !keysOf(t.schema()).some(k => /amount|total|charged/.test(k))) && keysOf(registry.ROW_TOOLS.find(t => t.name === 'propose_sale_draft').schema()).includes('price_per_ton'));
ok('no G5 tool carries a status, a login, a user id or a balance-by', G5_TOOLS.every(t => !keysOf(t.schema()).some(k => /^(?:status|user_id|userid|login|password|role|balanced_by.*|username)$/.test(k))));
ok('nothing excluded is a tool: no import, no import undo, no statement save, no sale submit, no bulk', !registry.ROW_TOOLS.some(t => /import|statement_save|match_save|sale_submit|submit_sale|bulk/.test(t.name)));
ok('checkInput refuses an amount smuggled into a sale draft', /unknown field "amount_charged"/.test(registry.checkInput('propose_sale_draft',
  { customer: 'Ridge Builders', amount_charged: 400 }) || ''));
ok('checkInput refuses a status smuggled into a fuel entry\'s change', /unknown field "status"/.test(registry.checkInput('propose_fuel_entry_change',
  { date: 'today', set: { status: 'approved' } }) || ''));

section('The row kinds (G5): confirm, Undo and the typed text');
const inv5 = (k, item) => rowKinds.spec(k).inverse(item || { request: {}, after: {} });
cmp('the inverses: a create backs out by a delete, a delete by a re-create, an edit by its own kind; none for a submit or an office delete or a match delete',
  ['fuel.create-draft', 'fuel.edit-draft', 'fuel.submit', 'fuel.delete-draft', 'fueladmin.approve-unapprove', 'fueladmin.balance', 'fueladmin.edit', 'fueladmin.delete',
    'fuel.match.tick', 'fuel.match.delete', 'qsales.draft.create', 'qsales.draft.edit', 'qsales.delete'].map(k => inv5(k)),
  ['fuel.delete-draft', 'fuel.edit-draft', null, 'fuel.create-draft', 'fueladmin.approve-unapprove', 'fueladmin.balance', 'fueladmin.edit', null,
    'fuel.match.tick', null, 'qsales.delete', 'qsales.draft.edit', 'qsales.draft.create']);
ok('  an adopted create (found after an interrupted attempt) has no Undo, and says why', inv5('fuel.create-draft', { request: {}, after: { adopted: true } }) === null
  && /interrupted/.test(rowKinds.spec('fuel.create-draft').noUndoNote({ request: {}, after: { adopted: true } }))
  && inv5('qsales.draft.create', { request: {}, after: { adopted: true } }) === null);
ok('  a first haul report has no Undo; an update has one', inv5('driver.report', { request: {}, before: { report: null }, after: {} }) === null
  && inv5('driver.report', { request: {}, before: { report: { tons: 12 } }, after: {} }) === 'driver.report');
ok('every G5 inverse is kept in its kind\'s own division, under the same rule (Undo is offered on the card\'s division)', G5_KINDS.every(k => {
  const i = inv5(k, { request: {}, before: { report: { tons: 1 } }, after: {} });
  const home = n => registry.ROW_TOOLS.find(t => t.kind === n).home;
  return !i || (home(i) === home(k) && rowKinds.spec(i).policy === rowKinds.spec(k).policy);
}));
ok('a fuel entry\'s typed text is its day and truck, else its day', fuelK._test.deleteTyped({ work_date: '2026-12-16', truck_number: 412 }) === '12/16 truck 412'
  && fuelK._test.deleteTyped({ work_date: '2026-12-16', truck_number: null }) === '12/16 fuel entry');
ok('a sale draft\'s typed text is its day and customer, else its day', qsK._test.deleteTyped({ work_date: '2026-12-18', customer_name: 'Ridge Builders' }) === '12/18 Ridge Builders'
  && qsK._test.deleteTyped({ work_date: '2026-12-18', customer_name: '' }) === '12/18 sale draft');
ok('a saved match\'s typed text is its account and month', fadK._test.matchLabel({ account: 'Ridgeline', period_start: '2026-11-01', period_end: '2026-11-30', period_month: '2026-11' })
  === 'Ridgeline November 2026');
ok('the form\'s employee pick: the login\'s own name, or the one name ending in it', qsK._test.preselect({ employees: [{ id: 'a', name: 'Robin qs.a' }, { id: 'b', name: 'Kai Ortiz' }] }, 'qs.a').id === 'a'
  && qsK._test.preselect({ employees: [{ id: 'a', name: 'A x' }, { id: 'b', name: 'B x' }] }, 'x') === null);
ok('the handlers export what the kinds read', ['normalizeBody', 'missingFields', 'dbToEntry'].every(f => typeof require(path.join(ROOT, 'api/fuel-submissions.js'))._test[f] === 'function')
  && ['normalizeBody', 'missingFields', 'amountFrom'].every(f => typeof require(path.join(ROOT, 'api/quarry-sales-submissions.js'))._test[f] === 'function')
  && typeof require(path.join(ROOT, 'api/lib/quarry-sales-injected.js')).salesRowIdPrefix === 'function'
  && ['normalizeVehicle', 'dbToVehicle'].every(f => typeof require(path.join(ROOT, 'api/fuel-vehicles.js'))._test[f] === 'function'));
ok('every G5 handler is one invoke.js may run', ['fuel-submissions', 'fuel-vehicles', 'fuel-statement-matches', 'fuel-employees', 'driver/schedule', 'quarry-sales-submissions',
  'quarry-sales-lists'].every(h => typeof require(path.join(ROOT, 'api/lib/mathis-actions/invoke.js')).HANDLERS[h] === 'function'));

section('The row kinds (G5): what their cards may carry');
const fuelCard = { v: 1, id: '2'.repeat(32), kind: 'fuel.create-draft', division: 'fuel', status: 'proposed', title: 'New fuel entry', record: '12/18 truck 412',
  blocks: [{ heading: 'Fuel entry', rows: [{ key: 'date', label: 'Date', after: 'Fri 12/18/2026' }, { key: 'truck', label: 'Truck Number', after: '412' },
    { key: 'gallons', label: 'Gallons', after: '38' }, { key: 'price', label: 'Price', after: '$4.10' }, { key: 'total', label: 'Total', after: '$155.80' }] }],
  sections: [{ key: 'afterwards', heading: 'Afterwards', items: ['Saved as a draft'] }, { key: 'cost', heading: 'Cost', items: ['$155.80'] }], warnings: [], notes: [] };
const fuelSees = preview.filterCard(fuelCard, authzOf({ fuel: 'level1' }));
ok('an own fuel entry\'s card: the entry, and nothing else', /412/.test(JSON.stringify(fuelSees)) && !/\$|"Price"|"Total"|"Cost"/.test(JSON.stringify(fuelSees)), fuelSees);
ok('  hidden from a login without Fuel Submissions', preview.cardHidden(fuelCard, authzOf({ turf: 'admin' }, { role: 'admin' })) && preview.cardHidden(fuelCard, authzOf({ driver: 'level1' })));
const fadCard = Object.assign({}, fuelCard, { kind: 'fueladmin.edit', division: 'fuel_admin' });
ok('a Fuel Admin card is hidden from a fuel-only login, shown to Fuel Admin', preview.cardHidden(fadCard, authzOf({ fuel: 'level1' }))
  && !preview.cardHidden(fadCard, authzOf({ fuel_admin: 'level1' })));
const haulCard = { v: 1, id: '3'.repeat(32), kind: 'driver.report', division: 'driver', status: 'proposed', title: 'Report a haul', record: '12/18 7:00 AM Oak Street',
  blocks: [{ heading: 'Haul', rows: [{ key: 'job', label: 'Job', after: 'Oak Street' }, { key: 'loads', label: 'Loads', after: '12' }, { key: 'rate', label: 'Rate', after: '$95.00' },
    { key: 'total', label: 'Total', after: '$1,235.00' }] }], sections: [], warnings: [], notes: [] };
const haulSees = preview.filterCard(haulCard, authzOf({ driver: 'level1' }));
ok('a haul report card: the haul and the figures, never a rate or a total', /Oak Street/.test(JSON.stringify(haulSees)) && /12/.test(JSON.stringify(haulSees))
  && !/\$|"Rate"|"Total"/.test(JSON.stringify(haulSees)), haulSees);
const saleCard = { v: 1, id: '4'.repeat(32), kind: 'qsales.draft.create', division: 'quarry_sales', status: 'proposed', title: 'New sale draft', record: '12/18 Ridge Builders',
  blocks: [{ heading: 'Sale', rows: [{ key: 'customer', label: 'Customer', after: 'Ridge Builders' }, { key: 'price', label: 'Price / Ton', after: '$14.50' },
    { key: 'amount', label: 'Amount charged', after: '$319.00' }, { key: 'margin', label: 'Margin', after: '$80.00' }] }], sections: [], warnings: [], notes: [] };
const saleSees = preview.filterCard(saleCard, authzOf({ quarry_sales: 'level1' }));
ok('a sale draft\'s card: the price a ton and the amount the form shows its maker, nothing more', /14\.50/.test(JSON.stringify(saleSees)) && /319\.00/.test(JSON.stringify(saleSees))
  && !/Margin|80\.00/.test(JSON.stringify(saleSees)), saleSees);
ok('  hidden from the quarry office with no Quarry Sales', preview.cardHidden(saleCard, authzOf({ quarry: 'admin' })));
ok('the records messages keep the G5 kinds', ['fuel', 'fuel-vehicle', 'fuel-match', 'driver', 'qsales'].every(k => preview.touchedOut({ kind: k, divisions: ['fuel'], ids: ['1'] }).kind === k));
ok('a card in the change log: its owner, or the office that reviews it, never another field login', (() => {
  const fr = { kind: 'fuel.submit', user_id: 7 };
  const dr = { kind: 'driver.report', user_id: 7 };
  return rowKinds.readerSees(fr, authzOf({ fuel: 'level1' })) && !rowKinds.readerSees(fr, authzOf({ fuel: 'admin' }, { userId: 9 }))
    && rowKinds.readerSees(fr, authzOf({ fuel_admin: 'level1' }, { userId: 9 })) && rowKinds.readerSees(dr, authzOf({ trucking: 'level2' }, { userId: 9 }))
    && !rowKinds.readerSees(dr, authzOf({ driver: 'admin' }, { userId: 9 }));
})());
// A draft is its owner's alone on the pages: Fuel Admin lists only submitted
// and approved entries, and Quarry's Sales Tracking only submitted sales. Its
// cards are the owner's (and a platform admin's) to read in the change log.
for (const kind of ['fuel.create-draft', 'fuel.edit-draft', 'fuel.delete-draft', 'qsales.draft.create', 'qsales.draft.edit', 'qsales.delete']) {
  const row = { kind, user_id: 7 };
  ok(`a ${kind} card in the change log: its owner and a platform admin, never the office that cannot see drafts`,
    rowKinds.readerSees(row, authzOf({ fuel: 'level1', quarry_sales: 'level1' })) && rowKinds.readerSees(row, authzOf({}, { userId: 9, isPlatformAdmin: true }))
    && !rowKinds.readerSees(row, authzOf({ fuel_admin: 'admin', fuel: 'admin' }, { userId: 9 }))
    && !rowKinds.readerSees(row, authzOf({ quarry: 'admin', quarry_sales: 'admin' }, { userId: 9 })));
}

section('The row kinds (G5): the pages that read them again');
for (const [f, kinds] of [
  ['fuel.html', ['fuel']],
  ['fuel-admin.html', ['fuel', 'fuel-vehicle', 'fuel-match']],
  ['driver.html', ['driver']],
  ['quarry-sales.html', ['qsales']],
]) ok(`${f} listens for ${kinds.join(', ')}`, listens(f, kinds));
ok('fuel.html reads its list again through loadEntries (not while the form saves); quarry-sales.html the same',
  /function _fuelRecordsGo\(\)[\s\S]{0,900}?formWriting[\s\S]{0,200}?loadEntries\(\)/.test(src('fuel.html'))
  && /function _qsRecordsGo\(\)[\s\S]{0,900}?formWriting[\s\S]{0,200}?loadEntries\(\)/.test(src('quarry-sales.html')));
ok('fuel-admin.html reads its grid through applyFilters (not under the edit window, a write or ticked rows), its vehicles and its matches',
  /function _faRecordsGo\(\)[\s\S]{0,1500}?writing \|\| selected\.size \|\| el\('editBackdrop'\)\.classList\.contains\('open'\)[\s\S]{0,500}?applyFilters\(\)[\s\S]{0,200}?loadVehicles\(\)[\s\S]{0,400}?loadSavedMatches\(\)/
    .test(src('fuel-admin.html')));
ok('driver.html reads the day again through load (not over figures not sent yet)', /function _drvRecordsGo\(\)[\s\S]{0,900}?_drvUnsent[\s\S]{0,200}?load\(\)/.test(src('driver.html')));
ok('fuel.html and fuel-admin.html send expectUpdatedAt and say when the entry changed', ['fuel.html', 'fuel-admin.html'].every(f => /expectUpdatedAt/.test(src(f))
  && /j\.error === 'changed'/.test(src(f)) && /changed from Mathis since you opened it/.test(src(f))));
// The other G5 forms write only over what they read (an older open copy
// sends nothing and writes as before).
ok('quarry-sales.html sends the draft\'s updated_at with its save and says when it changed', /editingAt\s*=\s*e\.updated_at/.test(src('quarry-sales.html'))
  && /expectUpdatedAt: editingAt/.test(src('quarry-sales.html')) && /res\.status === 409 && j && j\.error === 'changed'/.test(src('quarry-sales.html'))
  && /editingId && !err\.changed/.test(src('quarry-sales.html')));
ok('fuel-admin.html\'s vehicle Save sends the truck\'s updated_at and says when it changed', /editingVehicleAt = v\.updated_at/.test(src('fuel-admin.html'))
  && /if \(editingVehicleId && editingVehicleAt\) body\.expectUpdatedAt = editingVehicleAt/.test(src('fuel-admin.html'))
  && /This truck was changed somewhere else/.test(src('fuel-admin.html')) && /expectUpdatedAt: v\.updated_at/.test(src('fuel-admin.html'))
  && /expectUpdatedAt: existing\.updated_at/.test(src('fuel-admin.html')));
ok('driver.html sends the report\'s updated_at (null for none yet) and says when it changed', /send\.expectUpdatedAt = haul\.report \? haul\.report\.updated_at \|\| null : null/.test(src('driver.html'))
  && /r\.status === 409 && j && j\.error === 'changed'/.test(src('driver.html')) && /Nothing was sent/.test(src('driver.html')));
ok('the fuel office\'s delete tool is for a submitted or approved entry, never a draft (its owner\'s)', (d => /submitted or approved/.test(d) && /draft is its owner's/.test(d) && !/delete a draft/i.test(d))(
  registry.ROW_TOOLS.find(t => t.name === 'propose_fuel_office_delete').description));

section('Several records on one card (G6, PLAN 1.12 rule 2)');
// Each check below reads code G6 adds: on the code before it, each fails on
// its own (safe) rather than stopping the run.
const safe = f => { try { return f(); } catch (err) { return false; } };
let KM = { multiProblem: () => null };
try { KM = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/multi.js')); } catch (err) { /* before G6 */ }
const mProblem = (...a) => (typeof rowKinds.multiProblem === 'function' ? rowKinds.multiProblem(...a) : 'multiProblem is missing');
const MULTI_KINDS = ['procurement.row.edit', 'fueladmin.approve-unapprove', 'fueladmin.balance', 'safety.document.exclude-rate',
  'employees.patch.person', 'vacation.copy-year.undo', 'vacation.set-hours', 'list.entry.edit'];
// PR 5 G7: a CRM record's change, of each type.
MULTI_KINDS.push('crm.person.edit', 'crm.company.edit', 'crm.opportunity.edit', 'crm.field.edit');
// PR 7E G3: one person or machine on up to 25 days, or up to 25 on one job and day.
MULTI_KINDS.push('sched.booking.create-edit');
// PR 4 G2: the same fields, or the same home year, on several jobs.
MULTI_KINDS.push('job.fields', 'job.homeYear');
// PR 4 G4: the fields of bid lines, and Mark Complete, on several lines (of one job, or several jobs by the quick edit).
MULTI_KINDS.push('bid.line', 'bid.complete');
// PR 4 G3: the same change to several invoices of one job.
MULTI_KINDS.push('job.invoice');
// PR 4 G6: the same change on several rows of one Construction Schedule.
MULTI_KINDS.push('conschedule.row');
ok('exactly the G6 kinds may be several records on one card', JSON.stringify(Object.keys(rowKinds.KINDS).filter(k => rowKinds.spec(k).multi).sort())
  === JSON.stringify(MULTI_KINDS.slice().sort()), Object.keys(rowKinds.KINDS).filter(k => rowKinds.spec(k).multi));
for (const k of MULTI_KINDS) {
  ok(`${k}: at most 25 records when the model names them, an inverse, a label for each record`, safe(() => {
    const K = rowKinds.spec(k);
    const listed = K.tool && Object.values(registry.ROW_TOOLS.find(t => t.name === K.tool).schema().properties || {}).some(p => p && p.type === 'array');
    return K.multi.max >= 1 && typeof K.label === 'function' && (listed ? K.multi.max === 25 : true)
      && K.inverse({ request: {}, after: { rows: [{ user_id: 1 }] }, before: { hours: 8, user_id: 1 } }) !== null;
  }));
}
ok('the one red multi kind is a copy\'s Undo (its year typed once), with no tool of its own', safe(() => Object.keys(rowKinds.KINDS)
  .filter(k => rowKinds.spec(k).multi && rowKinds.spec(k).danger).join() === 'vacation.copy-year.undo'
  && rowKinds.spec('vacation.copy-year.undo').multi.red === true && rowKinds.spec('vacation.copy-year.undo').tool === null));
ok('never multi: any delete the model can propose, and the kinds with no inverse (a submit, the rate refresh, a coding send)',
  Object.keys(rowKinds.KINDS).filter(k => rowKinds.spec(k).danger && rowKinds.spec(k).tool).every(k => !rowKinds.spec(k).multi)
  && ['timesheet.submit', 'fuel.submit', 'payroll.refresh-rates', 'coding.send'].every(k => rowKinds.spec(k) && !rowKinds.spec(k).multi
    && rowKinds.spec(k).inverse({ request: {}, after: {} }) === null));
ok('never multi: the supplier contacts (one card per contact)', Object.keys(rowKinds.KINDS).filter(k => k.startsWith('supplier-contacts.')).every(k => !rowKinds.spec(k).multi));
const two = (kind, ids) => (ids || ['r1', 'r2']).map(id => ({ kind, division: 'turf', recordId: id, request: {}, before: {}, after: {} }));
const L2 = authzOf({ turf: 'level2' });
const L1 = authzOf({ turf: 'level1' });
ok('a level 2 asking for several supplier contacts on one card: one card per record', /one record per card/.test(
  mProblem('supplier-contacts.edit', two('supplier-contacts.edit'), L2, 'turf') || '')
  && /one record per card/.test(mProblem('supplier-contacts.create', two('supplier-contacts.create'), L2, 'turf') || ''));
ok('a delete of several rows: one card per row, each with its own typed name', /delete is one card per record/.test(
  mProblem('procurement.delete', two('procurement.delete'), L2, 'turf') || ''));
ok('a submit, the rate refresh, a coding send: never several on one card', ['timesheet.submit', 'fuel.submit', 'payroll.refresh-rates', 'coding.send']
  .every(k => /one record per card/.test(mProblem(k, two(k), authzOf({}, { role: 'admin' }), 'company') || '')));
ok('several Procurement rows at Turf level 2: one card', mProblem('procurement.row.edit', two('procurement.row.edit'), L2, 'turf') === null);
ok('one record is never a multi problem', mProblem('procurement.delete', two('procurement.delete', ['r1']), L2, 'turf') === null);
ok('…at Turf level 1 (no inverse at that level): refused, one card per record', /could not put every one of these back/.test(
  mProblem('procurement.row.edit', two('procurement.row.edit'), L1, 'turf') || ''));
ok('the same record named twice is refused', /named twice/.test(mProblem('procurement.row.edit', two('procurement.row.edit', ['r1', 'r1']), L2, 'turf') || ''));
ok('more than 25 rows is refused', /at most 25 rows/.test(mProblem('procurement.row.edit',
  two('procurement.row.edit', Array.from({ length: 26 }, (_, i) => `r${i}`)), L2, 'turf') || ''));
ok('Undo rights up front: an inverse this level may not run refuses the card', (() => {
  const kinds = { a: { multi: { max: 25, noun: 'things' }, inverse: () => 'b', policy: () => ({ ok: true }) }, b: { policy: () => ({ ok: false, reason: 'no' }) } };
  const items = [{ recordId: 1 }, { recordId: 2 }];
  return /could not put every one of these back/.test(KM.multiProblem(kinds, 'a', items, {}, 'x') || '')
    && KM.multiProblem(Object.assign({}, kinds, { b: { policy: () => ({ ok: true }) } }), 'a', items, {}, 'x') === null
    && /no Undo/.test(KM.multiProblem(Object.assign({}, kinds, { a: Object.assign({}, kinds.a, { inverse: () => null }) }), 'a', items, {}, 'x') || '');
})());
const schemaOf = n => registry.ROW_TOOLS.find(t => t.name === n).schema();
ok('the multi tools take a list of at most 25 (rows, entries, documents)', safe(() => schemaOf('propose_procurement_row_change').properties.rows.maxItems === 25
  && schemaOf('propose_fuel_approval').properties.entries.maxItems === 25 && schemaOf('propose_fuel_balance').properties.entries.maxItems === 25
  && schemaOf('propose_safety_document_rate').properties.documents.maxItems === 25));
ok('no delete tool takes a list', registry.ROW_TOOLS.filter(t => t.danger).every(t => !Object.values(t.schema().properties || {}).some(p => p && p.type === 'array'
  && !(t.name === 'propose_purchase_order_from_procurement'))), registry.ROW_TOOLS.filter(t => t.danger).map(t => t.name));
ok('checkInput refuses rows on the Procurement delete, and 26 rows on the change', /unknown field "rows"/.test(registry.checkInput('propose_procurement_row_delete',
  { job: 'Northfield', rows: ['Rebar', 'Mesh'] }) || '')
  && /more than 25/.test(registry.checkInput('propose_procurement_row_change', { job: 'Northfield', rows: Array.from({ length: 26 }, (_, i) => `Row ${i}`), set: { unit: 'EA' } }) || ''));
ok('checkInput refuses an entry with an unknown field', /unknown field "gallons"/.test(registry.checkInput('propose_fuel_balance',
  { mark: 'balanced', entries: [{ truck: 412, gallons: 30 }] }) || ''));
ok('an older console (no "multi") is offered each tool\'s one-record form only; m18 the list too', safe(() => {
  const admin = { companyCode: 'X', userId: 1, username: 'a', role: 'admin', divisionRoles: { turf: 'admin', safety: 'admin' }, isPlatformAdmin: true };
  const pick = (m, name) => registry.toolsFor(admin, { families: ['procurement', 'fuel-admin', 'safety'], multi: m }).find(t => t.name === name);
  const old = ['propose_procurement_row_change', 'propose_fuel_approval', 'propose_fuel_balance', 'propose_safety_document_rate'].map(n => pick(false, n));
  const now = ['propose_procurement_row_change', 'propose_fuel_approval', 'propose_fuel_balance', 'propose_safety_document_rate'].map(n => pick(true, n));
  return old.every(t => t && !Object.values(t.input_schema.properties).some(p => p && p.type === 'array' && p.maxItems === 25))
    && old[0].input_schema.required.includes('row') && old[3].input_schema.required.includes('document')
    && now[0].input_schema.properties.rows && now[1].input_schema.properties.entries && now[2].input_schema.properties.entries
    && now[3].input_schema.properties.documents && !now[0].input_schema.required.includes('row');
}));
ok('…and its words never name a list it is not given (one record per card); m18\'s do', safe(() => {
  const admin = { companyCode: 'X', userId: 1, username: 'a', role: 'admin', divisionRoles: { turf: 'admin', safety: 'admin', fuel_admin: 'admin' }, isPlatformAdmin: true };
  const listed = m => registry.toolsFor(admin, { families: ['procurement', 'fuel-admin', 'safety'], multi: m })
    .filter(t => { const K = rowKinds.spec(registry.BY_NAME.get(t.name).kind); return K && K.multi && K.multi.list; });
  const named = (t, m) => new RegExp(`\\b${rowKinds.spec(registry.BY_NAME.get(t.name).kind).multi.list}\\b|up to 25`).test(t.description);
  const old = listed(false), now = listed(true);
  return old.length === 4 && now.length === 4 && old.every(t => !named(t) && !t.input_schema.properties[rowKinds.spec(registry.BY_NAME.get(t.name).kind).multi.list])
    && now.every(t => named(t));
}));
ok('RENDER_CAPS includes "multi", and rendersFrom keeps it', tools_.RENDER_CAPS.includes('multi') && tools_.rendersFrom(['action', 'multi']).includes('multi'));
ok('a partial card\'s Retry undo reaches the console (filterCard keeps undo.retry)', (() => {
  const c = preview.filterCard({ kind: 'procurement.row.edit', division: 'turf', status: 'partial', blocks: [], sections: [], notes: [], warnings: [],
    result: { ok: false, message: 'x', lines: [], undo: { offered: true, retry: true, until: '2026-12-20T00:00:00Z', note: 'n' } } }, L2);
  return c.result.undo.retry === true && c.result.undo.offered === true;
})());
ok('the model is told what a partial card is', /partly done: some of it was saved/.test(actions.execute.statusLines([{ status: 'partial', card: { title: 'Edit 3 rows' } }])[0]));

section('Several records on one card (G6): which messages open them');
for (const [m, fam] of [
  ['set the SCA status on the rebar and mesh rows to Executed', 'procurement'],
  ['set the SCA status on the Rebar, Mesh and Drain Pipe rows to Executed', 'procurement'],
  ['approve these three fuel entries', 'fuel-admin'],
  ['approve the 12/16 fill-ups for trucks 412 and 415', 'fuel-admin'],
  ['mark these three fill-ups balanced', 'fuel-admin'],
  ['leave the Ladder Safety and Trench Safety talks out of the sign rate', 'safety'],
  ['count the Ladder Safety and Trench Safety documents in the sign rate again', 'safety'],
  ['change Dana Whitt\'s phone to 555-0199', 'people'],
]) {
  const r = g(m);
  ok(`"${m}": opens ${fam}, with no delete`, r.offer && r.families.includes(fam) && !r.delFamilies.length, { offer: r.offer, families: r.families, delFamilies: r.delFamilies });
}
for (const [m, fam] of [
  ['delete the rebar and mesh rows on the procurement sheet', 'procurement'],
  ['delete the rebar, mesh and drain pipe rows from the Riverside procurement sheet', 'procurement'],
  ['remove the rebar and mesh from the materials list', 'procurement'],
]) {
  const r = g(m);
  ok(`"${m}": the delete tool (one card per row)`, r.offer && r.delFamilies.includes(fam), { families: r.families, delFamilies: r.delFamilies });
}
for (const m of ['set the SCA status on the rebar and mesh rows to Executed', 'remove the Ladder Safety and Trench Safety talks from the sign rate',
  'leave the Ladder Safety and Trench Safety talks out of the sign rate',
  // A list of fields cleared, or documents taken out of the sign rate, deletes nothing.
  'Remove the SCA status and dates ordered from the procurement sheet', 'remove the vendor and contact from the procurement sheet',
  'remove the ladder and trench safety documents from the sign rate', 'delete the dates needed and ordered from the procurement sheet',
  'remove the ladder safety document from the sign rate']) {
  ok(`"${m}": no delete`, !g(m).delFamilies.length, g(m).delFamilies);
}
for (const [m, fam] of [['remove Tuesday and Wednesday fuel entries', 'fuel-admin'], ['delete the Quote Binder and Seam Tape rows from the procurement sheet', 'procurement']]) {
  ok(`"${m}": the delete tool (one card per record)`, g(m).delFamilies.includes(fam), g(m).delFamilies);
}
for (const m of ['which fuel entries are waiting for approval?', 'what deadlines are coming up?', 'which procurement rows are still pending SCA?',
  'which safety documents are left out of the sign rate?', 'how do I approve several fuel entries at once?']) {
  ok(`"${m}": a question, no tools`, !g(m).offer);
}

// ── G7: the floating panel claims 'action' ──────────────────────────────────
section('The floating panel (G7): what the widget claims');
// The widget's own functions, lifted from mathis.js and run against a stand-in
// page. Each case fails on its own (no throw) on a widget from before G7.
const { fnSource } = require('./lib/fn-source');
const widgetSrc = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
function widgetClaims({ embedded = false, host = false, listens, channel = true } = {}, src = widgetSrc) {
  const ctx = { RENDERS: ['query', 'library', 'open'], state: { embedded }, window: {}, Array, Boolean, String };
  if (listens !== undefined) ctx.window.FCT_RECORDS_LISTENS = listens;
  if (channel) ctx.BroadcastChannel = function () {};
  ctx.embedHost = () => (host ? {} : null);
  vm.createContext(ctx);
  const fns = ['inConsole', 'hostListens', 'canAct', 'rendersNow'].map(n => fnSource(src, n)).filter(Boolean);
  vm.runInContext(fns.join('\n') + '\nvar __out = { renders: rendersNow(), canAct: canAct(), listens: typeof hostListens === "function" ? hostListens() : undefined };', ctx);
  return ctx.__out;
}
const claims = o => { try { return widgetClaims(o); } catch (err) { return { error: err.message, renders: [], canAct: null }; } };
const cons = claims({ embedded: true, host: true });
ok('the console claims action, files and multi, as in m18', ['action', 'files', 'multi'].every(k => cons.renders.includes(k)) && cons.canAct === true, cons);
const onTracker = claims({ listens: ['doc', 'po', 'procurement', 'supplier-contact', 'deadline'] });
ok('the panel on a page that lists what it reads again claims action and multi (draws change cards)',
  onTracker.renders.includes('action') && onTracker.renders.includes('multi') && onTracker.canAct === true, onTracker);
ok('  never files (the panel files nothing)', !onTracker.renders.includes('files'), onTracker);
ok('  and hands on the page\'s list', JSON.stringify(onTracker.listens) === '["doc","po","procurement","supplier-contact","deadline"]', onTracker);
for (const [o, what] of [
  [{}, 'a page with no list (a page cached from before its listener)'],
  [{ listens: [] }, 'a page whose list is empty'],
  [{ listens: [3, null, ''] }, 'a list of no names'],
  [{ listens: 'procurement' }, 'a list that is not a list'],
  [{ listens: ['po'], channel: false }, 'a browser with no channel to hear the message on'],
]) {
  const c = claims(o);
  ok(`the panel on ${what}: claims no change cards`, !c.error && !c.renders.includes('action') && !c.renders.includes('files') && c.canAct === false, c);
}
ok('the panel lists each name once, strings only', JSON.stringify(claims({ listens: ['fuel', 'fuel', 7, 'fuel-match'] }).listens) === '["fuel","fuel-match"]');
// The widgets pushed before G7, still cached by pages open for days and by
// division pages for minutes after a deploy: the file preview's m16
// (b5a1c2e) and the site plan's m17 (103ea23). Their panel claims no change
// cards on a page that lists what it reads again, and their console claims
// what it did then (action and files, never multi). Read from git: without
// those commits the checks fail, they never skip.
for (const [sha, name] of [['b5a1c2e', 'm16'], ['103ea23', 'm17']]) {
  let src = null;
  try { src = require('child_process').execFileSync('git', ['show', sha + ':mathis.js'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { src = null; }
  ok(`the ${name} widget (${sha}) to test with`, Boolean(src && /function rendersNow\(\)/.test(src) && !/function hostListens\(\)/.test(src)));
  if (!src) continue;
  let panel, cons2;
  try { panel = widgetClaims({ listens: ['doc', 'po', 'procurement', 'supplier-contact', 'deadline'] }, src); } catch (err) { panel = { error: err.message, renders: [] }; }
  try { cons2 = widgetClaims({ embedded: true, host: true }, src); } catch (err) { cons2 = { error: err.message, renders: [] }; }
  ok(`  its panel on a page that lists what it reads again claims no change cards and sends no list`, !panel.error && !panel.renders.includes('action')
    && !panel.renders.includes('multi') && panel.canAct === false && panel.listens === undefined, panel);
  ok(`  its console claims action and files, never multi`, !cons2.error && cons2.renders.includes('action') && cons2.renders.includes('files')
    && !cons2.renders.includes('multi') && cons2.canAct === true, cons2);
}
ok('the panel sends its list with a question, the console none; a "file only" chip and the change log stay the console\'s',
  /if \(canAct\(\) && !inConsole\(\)\) o\.listens = hostListens\(\);/.test(widgetSrc)
  && /function fileOnly\(doc\) \{\s*return Boolean\(doc\) && inConsole\(\)/.test(widgetSrc)
  && /if \(!inConsole\(\)\) return Promise\.resolve\(\{ status: 403/.test(widgetSrc));

section('The floating panel (G7): the list the panel sends');
const lf = typeof tools_.listensFrom === 'function' ? tools_.listensFrom : () => 'listensFrom is missing';
ok('no list (the console, every older widget): null, nothing narrowed', lf(undefined) === null && lf(null) === null && lf('procurement') === null && lf({ 0: 'po' }) === null);
ok('an empty list stays one (a panel that lists nothing is offered nothing)', JSON.stringify(lf([])) === '[]');
ok('known kinds only, each once, trimmed; anything else dropped', JSON.stringify(lf(['po', ' doc ', 'po', 'payroll-everything', 7, null, { kind: 'po' }, 'x'.repeat(40), 'fuel']))
  === '["po","doc","fuel"]', lf(['po', ' doc ', 'po', 'payroll-everything', 7, null, { kind: 'po' }, 'x'.repeat(40), 'fuel']));
ok('at most 30 read', JSON.stringify(lf(Array(30).fill('junk').concat(['po']))) === '[]' && JSON.stringify(lf(Array(29).fill('junk').concat(['po']))) === '["po"]');
const RK = registry.RECORDS_KINDS || [];
ok('the known kinds are "po" and every row kind\'s records, each once', JSON.stringify(RK.slice().sort())
  === JSON.stringify([...new Set(['po'].concat(Object.values(rowKinds.KINDS).map(k => k.records)))].sort()), RK);
ok('every change tool announces a known kind', registry.TOOLS.concat(registry.ROW_TOOLS).every(t => typeof registry.recordsOfTool === 'function'
  && RK.includes(registry.recordsOfTool(t))));
ok('each known kind has words the model is told', RK.length > 0 && RK.every(k => tools_.LISTEN_LABEL && typeof tools_.LISTEN_LABEL[k] === 'string'));
// Every name a page lists is one the server knows: a name it did not know
// would leave that page's panel without those changes, with no word said.
const pageLists = {};
for (const f of fs.readdirSync(ROOT).filter(n => /\.html$/.test(n))) {
  const text = src(f);
  const sets = [...text.matchAll(/FCT_RECORDS_LISTENS = \(window\.FCT_RECORDS_LISTENS \|\| \[\]\)\.concat\(([^;]*)\);/g)].map(m => m[1]);
  if (!sets.length) continue;
  const names = new Set();
  const stmts = sets.concat([...text.matchAll(/_RECORDS_KINDS = ([\s\S]*?);/g)].map(m => m[1]))
    .map(st => st.replace(/typeof \w+ === '\w+'/g, ''));
  for (const st of stmts) for (const m of st.matchAll(/'([a-z][a-z-]*)'/g)) names.add(m[1]);
  pageLists[f] = [...names];
}
ok('the pages that list what they read again are the ones G1 to G5 gave a listener',
  JSON.stringify(Object.keys(pageLists).sort()) === JSON.stringify(['divisions.html', 'driver.html', 'executive.html', 'fuel-admin.html', 'fuel.html',
    'kiewit-mansio.html', 'kiewit-pinetree.html', 'payroll.html', 'paving.html', 'quarry-sales.html', 'quarry.html', 'safety.html',
    'scheduler.html', 'timesheet.html', 'tracker.html'].sort()), Object.keys(pageLists).sort());
// A kind the job pages read again ahead of the change that announces it:
// 'lists' (their lists, read again from build 6, PR 5 G2), announced by
// Mathis's list changes from PR 5 G6; 'crm' (the CRM's records, read again
// from build 7, PR 5 G3, on the two pages with a CRM tab), announced by
// Mathis's CRM changes from PR 5 G6 to G8; 'cs-template' (the construction
// templates, read again from build 8, PR 5 G4, on the pages with them) and
// 'scale' (the Scale of Economy, read again from build 8), announced by
// Mathis's template and scale changes from PR 5 G8. Until then the server
// drops the name from a panel's list (listensFrom), so it narrows nothing.
// Allowed on those pages only: on any other page it is still an unknown kind.
const AHEAD = { lists: ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'],
                crm: ['tracker.html', 'paving.html'],
                'cs-template': ['tracker.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'],
                scale: ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'],
                // The Scheduler reads its board again from build 1 (PR 7E G2) on 'sched-booking' and 'crew', announced by
                // Mathis's booking and crew changes from 7E G3, and on 'dispatch', announced by the dispatch kinds of 7D G6.
                'sched-booking': ['scheduler.html'], crew: ['scheduler.html'], dispatch: ['scheduler.html'],
                // The job pages read other people's daily entries (the change feed) from build 9 (PR 6 G3) on 'daily',
                // announced by Mathis's daily-entry changes from PR 6 G8: inert until then.
                daily: ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html'],
                // The Trucking tab reads its tickets again from build 10 (PR 6 G5) on 'trucking', announced by
                // Mathis's ticket changes from PR 6 G9: inert until then. On the pages that carry the ticket ops.
                trucking: ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']
                  .filter(f => fs.readFileSync(path.join(ROOT, f), 'utf8').includes('/* ══ TICKET OPS: begin')),
                // The Infill Inventory tab reads its entries again from build 11 (PR 6 G7) on 'inventory', announced by
                // Mathis's inventory changes from PR 6 G10: inert until then. On the page that carries the inventory ops (Turf).
                inventory: ['tracker.html', 'paving.html', 'kiewit-pinetree.html', 'kiewit-mansio.html']
                  .filter(f => fs.readFileSync(path.join(ROOT, f), 'utf8').includes('/* ══ INVENTORY OPS: begin')) };
const aheadOn = (n, f) => Object.prototype.hasOwnProperty.call(AHEAD, n) && AHEAD[n].includes(f);
ok('a kind listed ahead of its sender is dropped from a panel\'s list by the server, so inert until then',
  Object.keys(AHEAD).every(k => RK.includes(k) || JSON.stringify(lf([k, 'po'])) === '["po"]'), Object.keys(AHEAD).map(k => lf([k, 'po'])));
for (const [f, names] of Object.entries(pageLists)) {
  ok(`${f}: every kind it lists is known to the server (${names.join(', ')})`, names.length > 0 && names.every(n => RK.includes(n) || aheadOn(n, f)),
    names.filter(n => !RK.includes(n) && !aheadOn(n, f)));
}

section('The floating panel (G7): a panel\'s turn is offered only what its page reads again');
const PANEL = ['query', 'library', 'open', 'action', 'multi'];
const M15 = ['query', 'library', 'open', 'action', 'files'];
const M18 = ['query', 'library', 'open', 'action', 'files', 'multi'];
const LISTENS = {
  'tracker.html': ['doc', 'po', 'procurement', 'supplier-contact', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding'],
  'paving.html': ['doc', 'po', 'deadline', 'equipment-hours', 'custom-report', 'report-contact', 'branding'],
  'fuel.html': ['fuel'],
  'fuel-admin.html': ['fuel', 'fuel-vehicle', 'fuel-match'],
  'timesheet.html': ['vacation', 'timesheet'],
  'executive.html': ['equipment-hours'],
  'doc only': ['doc'],
};
// The chat handler's own wiring, as api/ai/mathis.js does it.
function offerOn(authz, message, renders, listens) {
  const gt = intent.gate({ message, renders, threadOwned: true, shared: false, needs: null });
  if (!gt.offer) return [];
  const opts = { del: gt.del, kinds: gt.kinds, families: gt.families, delFamilies: gt.delFamilies, delKinds: gt.delKinds, po: gt.po, multi: renders.includes('multi') };
  if (listens) opts.listens = lf(listens);
  return registry.toolsFor(authz, opts).map(t => t.name);
}
const turfAdmin = authzOf({ turf: 'admin', paving: 'admin', timesheet: 'level1', fuel: 'level1' });
const fieldHand = authzOf({ timesheet: 'level1', fuel: 'level1' });
const P = (m, page, who) => offerOn(who || turfAdmin, m, PANEL, LISTENS[page]);
const C = (m, who, renders) => offerOn(who || turfAdmin, m, renders || M18);
ok('tracker.html: "set the SCA status on the rebar line to Executed" offers the Procurement row change (not its delete)',
  P('set the SCA status on the rebar line to Executed', 'tracker.html').includes('propose_procurement_row_change')
  && !P('set the SCA status on the rebar line to Executed', 'tracker.html').includes('propose_procurement_row_delete'),
  P('set the SCA status on the rebar line to Executed', 'tracker.html'));
ok('tracker.html: "add a deadline for the Oak Street submittals on 1/15" offers the deadline tool, no delete',
  P('add a deadline for the Oak Street submittals on 1/15', 'tracker.html').join() === 'propose_deadline', P('add a deadline for the Oak Street submittals on 1/15', 'tracker.html'));
ok('tracker.html: "delete the Dana Lee contact" offers the contact deletes; "add Dana Lee as a contact for Northwind Rebar" no delete',
  P('delete the Dana Lee contact', 'tracker.html').includes('propose_supplier_contact_delete')
  && !P('add Dana Lee as a contact for Northwind Rebar', 'tracker.html').some(n => /_delete$/.test(n))
  && P('add Dana Lee as a contact for Northwind Rebar', 'tracker.html').includes('propose_supplier_contact'),
  [P('delete the Dana Lee contact', 'tracker.html'), P('add Dana Lee as a contact for Northwind Rebar', 'tracker.html')]);
ok('tracker.html: "make a PO for sand on Riverside Complex" offers the PO tools', P('make a PO for sand on Riverside Complex', 'tracker.html').includes('propose_purchase_order'));
for (const m of ['what deadlines are coming up?', 'how do I add a contact?', 'how does procurement work?', 'who is the contact for Northwind Rebar?',
  'which documents are on the Oak Street job?', 'how many hours did I work this week?']) {
  ok(`tracker.html: "${m}" (a question): no tools`, P(m, 'tracker.html').length === 0, P(m, 'tracker.html'));
}
ok('paving.html: a Procurement phrase offers nothing (Procurement is on the Turf page)', P('set the SCA status on the rebar line to Executed', 'paving.html').length === 0);
ok('paving.html: a deadline offers the deadline tool', P('add a deadline for the Oak Street submittals on 1/15', 'paving.html').join() === 'propose_deadline');
ok('fuel.html: "add 8 hours on Oak Street for today to my timesheet" offers nothing (timesheets are not on that page)',
  P('add 8 hours on Oak Street for today to my timesheet', 'fuel.html', fieldHand).length === 0, P('add 8 hours on Oak Street for today to my timesheet', 'fuel.html', fieldHand));
ok('  where the console offers the timesheet tool to the same login', C('add 8 hours on Oak Street for today to my timesheet', fieldHand).includes('propose_timesheet_entry'));
ok('fuel.html: "add a fuel entry: truck 412, 38 gallons, today" offers the fuel entry, and only fuel tools',
  P('add a fuel entry: truck 412, 38 gallons, today', 'fuel.html', fieldHand).includes('propose_fuel_entry')
  && P('add a fuel entry: truck 412, 38 gallons, today', 'fuel.html', fieldHand).every(n => /fuel/.test(n)), P('add a fuel entry: truck 412, 38 gallons, today', 'fuel.html', fieldHand));
ok('timesheet.html: the timesheet phrase offers the timesheet tool', P('add 8 hours on Oak Street for today to my timesheet', 'timesheet.html', fieldHand).includes('propose_timesheet_entry'));
ok('a page listing doc only: "rename the file Geotech Report to Geotech Report Rev B" offers the Documents tools',
  P('rename the file Geotech Report to Geotech Report Rev B', 'doc only').length > 0 && P('rename the file Geotech Report to Geotech Report Rev B', 'doc only').every(n => /document/.test(n)),
  P('rename the file Geotech Report to Geotech Report Rev B', 'doc only'));
ok('  and its deadline phrase, PO phrase and Procurement phrase offer nothing', ['add a deadline for the Oak Street submittals on 1/15',
  'make a PO for sand on Riverside Complex', 'set the SCA status on the rebar line to Executed'].every(m => P(m, 'doc only').length === 0));
const companyAdmin = authzOf({ executive: 'admin', turf: 'admin' }, { role: 'admin' });
ok('executive.html: "set hours a work day to 9" offers the hours tool', P('set hours a work day to 9', 'executive.html', companyAdmin).join() === 'propose_hours_per_work_day',
  P('set hours a work day to 9', 'executive.html', companyAdmin));
ok('  and tracker.html (it reads the hours again) too; fuel.html does not', P('set hours a work day to 9', 'tracker.html', companyAdmin).join() === 'propose_hours_per_work_day'
  && P('set hours a work day to 9', 'fuel.html', companyAdmin).length === 0);
ok('a panel that lists nothing known is offered nothing', offerOn(turfAdmin, 'make a PO for sand on Riverside Complex', PANEL, ['nothing-we-know']).length === 0
  && offerOn(turfAdmin, 'add a deadline for the Oak Street submittals on 1/15', PANEL, []).length === 0);
ok('a panel\'s list never widens: a Turf level 1 on tracker.html is offered no Procurement change', P('set the SCA status on the rebar line to Executed', 'tracker.html',
  authzOf({ turf: 'level1' })).length === 0);
// The console: exactly as before (no list sent).
for (const m of ['set the SCA status on the rebar line to Executed', 'add a deadline for the Oak Street submittals on 1/15', 'delete the Dana Lee contact',
  'make a PO for sand on Riverside Complex', 'add 8 hours on Oak Street for today to my timesheet', 'add a fuel entry: truck 412, 38 gallons, today']) {
  const all = C(m);
  ok(`the console (no list): "${m}" offered as before, every kind`, all.length > 0
    && JSON.stringify(all) === JSON.stringify(registry.toolsFor(turfAdmin, (gt => ({ del: gt.del, kinds: gt.kinds, families: gt.families, delFamilies: gt.delFamilies,
      delKinds: gt.delKinds, po: gt.po, multi: true }))(intent.gate({ message: m, renders: M18, threadOwned: true, shared: false, needs: null }))).map(t => t.name)), all);
  ok(`  an m15 console the same, an m12 console ('action' alone, no list) too, and the m16 and m17 consoles ('preview', no list)`, C(m, turfAdmin, M15).length === all.length
    && C(m, turfAdmin, ['query', 'library', 'open', 'action']).length === all.length
    && C(m, turfAdmin, ['query', 'library', 'open', 'preview', 'action', 'files']).length === all.length);
}
// Tool by tool: with the list naming its kind it is offered as in the console;
// with every other kind listed it is not.
let offeredSomewhere = 0;
for (const t of registry.ROW_TOOLS.concat(registry.TOOLS)) {
  const k = typeof registry.recordsOfTool === 'function' ? registry.recordsOfTool(t) : null;
  const platform = authzOf(null, { isPlatformAdmin: true, role: 'admin' });
  const opts = { del: true, families: [t.family], delFamilies: [t.family], po: registry.TOOLS.includes(t) ? undefined : false, multi: true };
  const asConsole = registry.toolsFor(platform, opts).some(x => x.name === t.name);
  const own = registry.toolsFor(platform, Object.assign({}, opts, { listens: [k] })).some(x => x.name === t.name);
  const others = registry.toolsFor(platform, Object.assign({}, opts, { listens: RK.filter(x => x !== k) })).some(x => x.name === t.name);
  if (asConsole) offeredSomewhere++;
  ok(`${t.name}: on a panel only where its page lists '${k}'`, Boolean(k) && own === asConsole && !others, { k, asConsole, own, others });
}
ok('(that ran over tools a platform admin is offered in the console)', offeredSomewhere >= 30, offeredSomewhere);

section('One card per record (G6, G7): the next record, asked for in the words the model suggests');
// Where a list must be one card per record (every delete, a kind with no list
// form, a level that could not undo them all), the model is told to have the
// user ask for the next record by name, with an example. The user types what
// Mathis suggests, in the panel or the console: each example must open its
// record's tools ("the Wire Mesh row" alone opened none), its delete tool for
// a delete. Every example the model can be told is read from where it is said.
const examplesIn = t => [...String(t || '').matchAll(/for example: "([^"]+)"/g)].map(m => m[1]);
const chatPrompt = src('api/ai/mathis.js');
const changesBlock = (chatPrompt.match(/\nCHANGES\n([\s\S]*?)\n\n[A-Z][A-Z ]+\n/) || [])[1] || '';
const nextSaid = [
  ['the CHANGES block', examplesIn(changesBlock)],
  ['multi.js NEXT_BY_NAME', examplesIn(KM.NEXT_BY_NAME)],
  ['a delete of several rows', examplesIn(mProblem('procurement.delete', two('procurement.delete'), L2, 'turf'))],
  ['several supplier contacts (one per card)', examplesIn(mProblem('supplier-contacts.edit', two('supplier-contacts.edit'), L2, 'turf'))],
  ['several rows at a level that could not undo them all', examplesIn(mProblem('procurement.row.edit', two('procurement.row.edit'), L1, 'turf'))],
];
const nextPhrases = [...new Set(nextSaid.flatMap(([, ps]) => ps))];
ok('(the examples are found: the chat prompt\'s and multi.js\'s, a delete and a change among them)', nextSaid.every(([, ps]) => ps.length > 0)
  && nextPhrases.some(p => /\bdelete\b/.test(p)) && nextPhrases.some(p => /\bchange\b/.test(p)), nextSaid);
for (const p of nextPhrases) {
  const del = /\bdelete\b/.test(p);
  const tool = del ? 'propose_procurement_row_delete' : 'propose_procurement_row_change';
  const gp = intent.gate({ message: p, renders: PANEL, threadOwned: true, shared: false, needs: null });
  ok(`"${p}": opens the Procurement tools${del ? ', its delete too' : ', no delete'}`, gp.offer && gp.families.includes('procurement')
    && (del ? gp.delFamilies.includes('procurement') : !gp.delFamilies.length), { offer: gp.offer, families: gp.families, delFamilies: gp.delFamilies });
  ok(`  …the panel on tracker.html and the console are offered ${tool}`, P(p, 'tracker.html').includes(tool) && C(p).includes(tool), [P(p, 'tracker.html'), C(p)]);
}
// …and the same words for a record whose name holds a preposition (F1-P1).
for (const p of nextPhrases.map(x => x.replace(/\bWire Mesh\b/, 'Order nets for the backstop'))) {
  const del = /\bdelete\b/.test(p);
  const tool = del ? 'propose_procurement_row_delete' : 'propose_procurement_row_change';
  ok(`"${p}": the panel on tracker.html and the console are offered ${tool}`, /backstop/.test(p) && P(p, 'tracker.html').includes(tool) && C(p).includes(tool),
    [P(p, 'tracker.html'), C(p)]);
}

section('PR 4 G5: a new job, an archive or a restore, the bonus figures: which messages open them, and who');
{
  // Each check reads code G5 adds: on the code before it, each fails on its own.
  const g5Tools = (who, m) => safe(() => C(m, who)) || [];
  const L3 = authzOf({ turf: 'level3', paving: 'level3', kiewit: 'level3', mansio: 'level3' });
  const opens = (m, fam) => safe(() => intent.readIntent(m).families.includes(fam));
  for (const m of ['create a new job called Elm Park', 'add a project in Paving named Lot 4', 'make a new job for Turf called North Field',
    'set up a new project in Kiewit Pinetree called Bridge Deck']) {
    ok(`"${m}": opens the job family, and a level 3 is offered propose_job_create`, opens(m, 'job') && g5Tools(L3, m).includes('propose_job_create'), g5Tools(L3, m));
  }
  for (const [m, tool] of [['archive the Elm Park job', 'propose_job_archive'], ['unarchive job 24-118', 'propose_job_restore'],
    ['restore the Maple project', 'propose_job_restore'], ['bring the Maple job back', 'propose_job_restore']]) {
    ok(`"${m}": opens the job family, and a Turf level 3 is offered ${tool}`, opens(m, 'job') && g5Tools(L3, m).includes(tool), g5Tools(L3, m));
  }
  for (const m of ['set the bonus overhead to 8%', 'change the bonus share to 40 percent', 'set overhead to 7 on Financials', 'lower the bonus target to 12']) {
    ok(`"${m}": opens the bonus family, and a level 3 is offered propose_bonus_figures`, opens(m, 'bonus') && g5Tools(L3, m).includes('propose_bonus_figures'), g5Tools(L3, m));
  }
  // Collisions: another record's words, a question, a person's bonus pay.
  // (A turn that opens the job family for a job's field, G2's, is offered
  // every job tool, as G2's fields and home year are offered together: the
  // card takes only what the user typed.)
  for (const m of ['put PO 12 on the Elm job', 'my hours on job 24-118', 'what\'s the status of job 24-118', 'is the Elm job archived?', 'show archived jobs',
    'add a new job class called Infill', 'start the Elm job on Monday', 'make a table of archived jobs',
    'archive the Fall Protection document', 'add a 5% bonus to my timesheet', 'what is the bonus share on Financials?']) {
    const t = g5Tools(L3, m);
    const there = ['propose_job_create', 'propose_job_archive', 'propose_job_restore', 'propose_bonus_figures'].every(n => registry.ROW_TOOLS.some(x => x.name === n));
    ok(`"${m}": offers none of G5's tools (each a tool a level 3 has)`, there && !t.some(n => /^propose_(?:job_create|job_archive|job_restore|bonus_figures)$/.test(n)), t);
  }
  // Who: a new job, level 3 and admin in all four divisions; an archive or a restore, Turf level 3 and admin; the bonus figures, level 3 and admin.
  const pol = (k, roles, d) => safe(() => rowKinds.spec(k).policy(authzOf(roles), d).ok);
  for (const d of ['turf', 'paving', 'kiewit', 'mansio']) {
    ok(`job.create in ${d}: level 3 and admin only`, pol('job.create', { [d]: 'level3' }, d) && pol('job.create', { [d]: 'admin' }, d)
      && !pol('job.create', { [d]: 'level2' }, d) && !pol('job.create', { [d]: 'level1' }, d) && !pol('job.create', { [d]: 'sales' }, d));
    ok(`fin.bonus in ${d}: level 3 and admin only`, pol('fin.bonus', { [d]: 'level3' }, d) && pol('fin.bonus', { [d]: 'admin' }, d)
      && !pol('fin.bonus', { [d]: 'level2' }, d) && !pol('fin.bonus', { [d]: 'level1' }, d) && !pol('fin.bonus', { [d]: 'sales' }, d));
  }
  for (const k of ['job.archive', 'job.restore']) {
    ok(`${k}: Turf level 3 and admin only; never Paving, Kiewit or Mansio`, pol(k, { turf: 'level3' }, 'turf') && pol(k, { turf: 'admin' }, 'turf')
      && !pol(k, { turf: 'level2' }, 'turf') && !pol(k, { turf: 'sales' }, 'turf')
      && ['paving', 'kiewit', 'mansio'].every(d => !pol(k, { [d]: 'admin' }, d)));
  }
  ok('a level 2 is offered none of them (each a tool a level 3 has)', ['create a new job called Elm Park', 'archive the Elm Park job', 'set the bonus overhead to 8%']
    .every(m => g5Tools(L3, m).some(n => /job_create|job_archive|job_restore|bonus_figures/.test(n)))
    && ['create a new job called Elm Park', 'archive the Elm Park job', 'set the bonus overhead to 8%']
    .every(m => !g5Tools(authzOf({ turf: 'level2', paving: 'level2' }), m).some(n => /job_create|job_archive|job_restore|bonus_figures/.test(n))));
  // Cards: sales the job's identity; the bonus figures to level 3 and admin alone.
  const cf = k => safe(() => rowKinds.spec(k).cardFields) || {};
  ok('job.create: level 1 and 2 see every field row, Afterwards only from level 3', ['level1', 'level2'].every(t => (cf('job.create')[t] || {}).rows
    && cf('job.create')[t].rows.includes('contract-value') && cf('job.create')[t].sections.length === 0)
    && ['level3', 'admin'].every(t => (cf('job.create')[t] || { sections: [] }).sections.includes('afterwards')));
  ok('job.archive and job.restore: the State from level 1, Afterwards only from level 3', ['job.archive', 'job.restore'].every(k =>
    ['level1', 'level2'].every(t => (cf(k)[t] || { rows: [] }).rows.includes('state') && !cf(k)[t].sections.length)
    && (cf(k).level3 || { sections: [] }).sections.includes('afterwards')));
  ok('fin.bonus: nothing below level 3 (the hidden card)', ['sales', 'level1', 'level2'].every(t => cf('fin.bonus')[t] && !cf('fin.bonus')[t].rows.length
    && !cf('fin.bonus')[t].sections.length) && (cf('fin.bonus').level3 || { rows: [] }).rows.includes('overhead'));
  ok('…and a bonus card is hidden from a reader below level 3, never from level 3', safe(() =>
    preview.cardHidden({ kind: 'fin.bonus', division: 'turf' }, authzOf({ turf: 'level2' })) && preview.cardHidden({ kind: 'fin.bonus', division: 'turf' }, authzOf({ turf: 'sales' }))
    && !preview.cardHidden({ kind: 'fin.bonus', division: 'turf' }, authzOf({ turf: 'level3' }))));
  // Undo: none for a new job (D8: the card says how to take it off); an archive's is its restore, and back; the bonus figures set back.
  ok('job.create: no Undo, and the note says how to take it off', safe(() => rowKinds.spec('job.create').inverse({}) === null
    && /delete it on the Projects tab/.test(rowKinds.spec('job.create').noUndoNote({}))));
  ok('job.archive <-> job.restore, fin.bonus -> fin.bonus', safe(() => rowKinds.spec('job.archive').inverse({}) === 'job.restore'
    && rowKinds.spec('job.restore').inverse({}) === 'job.archive' && rowKinds.spec('fin.bonus').inverse({}) === 'fin.bonus'));
  ok('none of them red, none multi; their records kinds job and fin-settings', safe(() => PR4_G5_KINDS.every(k => !rowKinds.spec(k).danger && !rowKinds.spec(k).multi)
    && ['job.create', 'job.archive', 'job.restore'].every(k => rowKinds.spec(k).records === 'job') && rowKinds.spec('fin.bonus').records === 'fin-settings'));
  ok('the create tool takes no Field Type, no Scope of Work, no bid line', safe(() => {
    const keys = Object.keys(registry.ROW_TOOLS.find(t => t.name === 'propose_job_create').schema().properties);
    return keys.includes('project_name') && !keys.some(k => /field_type|scope|bid|line|invoice|retention|daily/.test(k));
  }));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
