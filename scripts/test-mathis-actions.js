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
 *   - anchoring: numbers, dates and names must be in what the user typed.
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
  ok(`${who}: order delete and restore follow canManage (server ${sv.canManage}, page ${pg.canDelete})`,
    del === sv.canManage && restore === sv.canManage && sv.canManage === pg.canDelete, { del, restore, sv, pg });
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
