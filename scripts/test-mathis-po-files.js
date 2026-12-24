#!/usr/bin/env node
'use strict';
/**
 * Lane G: one Confirm makes a purchase order (or a delivery on a named order)
 * and attaches the document it was read from. The parts that need no database.
 *
 * Run: node scripts/test-mathis-po-files.js
 *
 * Covers: the PO tools' `document`, `attach` and `invoice_total` properties
 * offered only to a console that claims 'po-file' (an older tab's strict
 * schema refuses them); the routing of a card to the file runner by its kind
 * alone; the composite kinds in every list that reads them (registry, store,
 * intent, the widget); their card fields by tier; the endpoint keeping the
 * 'po-file' claim, the 'again' tick and the order's Undo; the policy (the
 * order's rule and the file's, both); "enter" / "attach" / neither read from
 * the typed words; the owner's invoice rule (Q8) and the already-booked
 * check; a picture's stored read never reaching any other card; a file's
 * name masked for every reader but the asker; the widget's Undo words and
 * its news to the open pages when the order stands without its file.
 *
 * Invented data only: jobs "Job 1001 Maple Park Fields", suppliers "Acme
 * Stone Co." and "Sample Aggregates", 12 tons at $40.00 (total $480.00).
 */

const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';

const actions = require(path.join(ROOT, 'api/lib/mathis-actions'));
const mctx = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const tools_ = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const preview = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));
const { intent, registry, policy, store } = actions;

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  \u2713 ' + l); }
  else { failed++; console.log('  \u2717 ' + l + (d !== undefined ? '  \u2014 ' + JSON.stringify(d).slice(0, 600) : '')); }
};
const section = t => console.log('\n' + t);
const authzOf = (roles, extra) => mctx.authzFrom(Object.assign({ userId: 7, username: 'demo.l2', companyCode: 'POFILETEST', role: 'level1', divisionRoles: roles }, extra || {}));

let composite = null;
try { composite = require(path.join(ROOT, 'api/lib/mathis-actions/composite.js')); } catch { composite = null; }

(async () => {
  section('The tools: `document` and `attach` only for a console that claims \'po-file\'');
  const l2 = authzOf({ turf: 'level2' });
  const input = { division: 'turf', job: 'Job 1001', cost_code: '200', document: { attached: 1 } };
  const plain = registry.checkInput('propose_purchase_order', input, l2);
  ok('an older console\'s schema refuses `document` (as at the base: two cards)', typeof plain === 'string' && plain.length > 0, plain);
  const withCap = registry.checkInput('propose_purchase_order', input, l2, ['files', 'multi', 'po-file']);
  ok('a \'po-file\' console\'s schema takes it', withCap === null || withCap === undefined || withCap === '', withCap);
  ok('  and `attach` (up to 3) and `invoice_total`',
    !registry.checkInput('propose_purchase_order', Object.assign({}, input, { attach: [{ attached: 1 }, { attached: 2 }], invoice_total: 480 }), l2, ['po-file']));
  ok('  four files to attach are refused (ATTACH_MAX 3)',
    Boolean(registry.checkInput('propose_purchase_order', Object.assign({}, input, { attach: [1, 2, 3, 4].map(n => ({ attached: n })) }), l2, ['po-file'])));
  ok('  a library folder is never a document',
    Boolean(registry.checkInput('propose_purchase_order', Object.assign({}, input, { document: { library_folder: 'Receipts' } }), l2, ['po-file'])));
  ok('the change tool takes them too', !registry.checkInput('propose_purchase_order_change',
    { division: 'turf', po: 'PO-0120', document: { attached: 1 }, deliveries: { add: [{ date: '12/01', qty: 12, unit_cost: 40 }] } }, l2, ['po-file']));
  const props = (renders) => {
    const t = registry.toolsFor(l2, { po: true, renders }).find(x => x.name === 'propose_purchase_order');
    return t ? Object.keys(t.input_schema.properties || {}) : [];
  };
  ok('toolsFor offers them with the claim', props(['action', 'files', 'po-file']).includes('document') && props(['action', 'files', 'po-file']).includes('attach'));
  ok('  and never without it', !props(['action', 'files']).includes('document') && !props(['action', 'files']).includes('attach') && !props(undefined).includes('attach'));
  ok('\'po-file\' is a render claim the server keeps', tools_.RENDER_CAPS.includes('po-file') && tools_.rendersFrom(['po-file']).includes('po-file'));

  section('Routing by kind');
  ok('a PO card whose item carries request.attach is never a file card (break: the base\'s items-based check)',
    registry.isFileCard('po.create', [{ request: { attach: [{ attached: 1 }] } }]) === false);
  ok('the composite kinds are file kinds (routing, redaction) and filing kinds',
    ['po.create.files', 'po.delivery.files'].every(k => registry.FILE_KINDS.has(k) && registry.FILING_KINDS.includes(k)));
  ok('  each made by its PO tool', registry.FILE_TOOL_FOR_KIND['po.create.files'] === 'propose_purchase_order'
    && registry.FILE_TOOL_FOR_KIND['po.delivery.files'] === 'propose_purchase_order_change');
  ok('  verbs', registry.VERB['po.create.files'] === 'create' && registry.VERB['po.delivery.files'] === 'edit');
  ok('  never take-back kinds', !registry.TAKEBACK_KINDS.includes('po.create.files') && !registry.TAKEBACK_KINDS.includes('po.delivery.files'));
  ok('store releases them (cost rows and stored copies)',
    ['po.create.files', 'po.delivery.files'].every(k => store.RELEASE_KINDS.includes(k)));
  ok('intent reads an open composite question as filing', ['po.create.files', 'po.delivery.files'].every(k => intent.FILE_KINDS.includes(k)));
  ok('policy.js FILE_KINDS keeps them out (they need the order\'s rule too)', !policy.FILE_KINDS.includes('po.create.files'));
  const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  const filing = /var FILING = \{([^}]*)\}/.exec(widget);
  ok('the widget draws them as file cards', Boolean(filing) && /'po\.create\.files': true/.test(filing[1]) && /'po\.delivery\.files': true/.test(filing[1]));
  ok('the console claims \'po-file\' in its question and in payload.caps',
    /if \(inConsole\(\)\) return RENDERS\.concat\(\[[^\]]*'compare'(?:, '[a-z-]+')*, 'po-file'(?:, '[a-z-]+')*\]\)/.test(widget)
      && /payload\.caps = inConsole\(\) \? \['files', 'multi'(?:, '[a-z-]+')*, 'po-file'(?:, '[a-z-]+')*\] : \['multi'\]/.test(widget));
  ok('the floating panel does not', /: \['multi'\];/.test(widget));

  section('Card fields by tier');
  for (const k of ['po.create.files', 'po.delivery.files']) {
    const f = registry.CARD_FIELDS[k] || {};
    const po = registry.CARD_FIELDS['po.create'] || {};
    const bad = Object.keys(po).filter(t => {
      const a = f[t]; const b = po[t];
      if (!a || !b) return true;
      const rowsOk = b.rows.every(r => a.rows.includes(r)) && ['file', 'invoice_total', 'already'].every(r => a.rows.includes(r));
      const secsOk = b.sections.every(s => a.sections.includes(s)) && ['where', 'audience', 'afterwards'].every(s => a.sections.includes(s));
      const tagsOk = JSON.stringify(a.tags) === JSON.stringify(b.tags);
      return !(rowsOk && secsOk && tagsOk);
    });
    ok(`${k}: the order's rows, sections and tags at each tier, plus the file's (break: the file allow-list)`, bad.length === 0, bad);
  }

  section('The endpoint keeps the claim, the tick and the order\'s Undo');
  const src = fs.readFileSync(path.join(ROOT, 'api/ai/mathis-actions.js'), 'utf8');
  const fnOf = name => {
    const m = new RegExp(`function ${name}\\(v\\) \\{[\\s\\S]*?\\n\\}`).exec(src);
    return m ? new Function(`${m[0]}; return ${name};`)() : null;
  };
  const capsFrom = fnOf('capsFrom'); const acksFrom = fnOf('acksFrom');
  ok('capsFrom keeps \'po-file\'', Boolean(capsFrom) && capsFrom(['files', 'po-file', 'x']).includes('po-file'));
  ok('acksFrom keeps \'again\'', Boolean(acksFrom) && acksFrom(['again', 'audience', 'x']).join() === 'again,audience');
  ok('the undo mode keeps \'order\'', /\['trash', 'unlink', 'order'\]\.includes\(body\.mode\)/.test(src));

  section('The policy: the order\'s rule and the file\'s, both');
  const al = (roles, d, k) => policy.allowed(authzOf(roles), k || 'po.create.files', d);
  ok('a level 2 in Turf: allowed, its own role', al({ turf: 'level2' }, 'turf').ok && al({ turf: 'level2' }, 'turf').via === 'own');
  ok('a level 1: the order\'s sentence', al({ turf: 'level1' }, 'turf').reason === 'Your level does not allow changing purchase orders in that division.');
  ok('a sales login: the same sentence', al({ turf: 'sales' }, 'turf').reason === 'Your level does not allow changing purchase orders in that division.');
  ok('a login without the division is refused', !al({ paving: 'level3' }, 'turf').ok);
  const carve = al({ purchase_orders: 'level2' }, 'turf');
  ok('central purchasing on a Turf order: the carve-out', carve.ok && carve.via === 'purchasing', carve);
  const gen = al({ purchase_orders: 'level2' }, 'purchase_orders');
  ok('central purchasing on a General order: its own role', gen.ok && gen.via === 'own', gen);
  ok('a delivery card needs the same', al({ quarry: 'level2' }, 'quarry', 'po.delivery.files').ok && !al({ quarry: 'level1' }, 'quarry', 'po.delivery.files').ok);

  section('Enter, attach, or neither: the typed words');
  ok('readPoFile exists', typeof intent.readPoFile === 'function');
  if (typeof intent.readPoFile === 'function') {
    ok('"enter this invoice on PO-0120" books a delivery', intent.readPoFile('enter this invoice on PO-0120') === 'delivery');
    ok('"attach this to PO-0120" only attaches', intent.readPoFile('attach this to PO-0120') === 'attach');
    ok('"add this invoice to PO-0120" is asked', intent.readPoFile('add this invoice to PO-0120') === 'unclear');
    ok('"we received 12 tons, add it to PO-0120" books a delivery', intent.readPoFile('we received 12 tons, add it to PO-0120') === 'delivery');
    ok('the two buttons read back as their choice', intent.readPoFile('Enter it as a delivery on PO-0120, with the file') === 'delivery'
      && intent.readPoFile('Just attach the file to PO-0120') === 'attach');
  }

  section('Q8: an invoice\'s lines, its total, and one booked already');
  ok('the composite module exists', Boolean(composite));
  if (composite) {
    const fakeB = (text, typed) => ({ docs: [{ id: 1, title: 'invoice-4471.pdf', text }], typed: typed || ['make a PO for this on Turf Job 1001, code 200'] });
    const L = (qty, uc, extra) => Object.assign({ id: String(Math.random()), qty: String(qty), unit_cost: String(uc), tax: '', tax_pct: '' }, extra || {});
    const one = composite.invoiceCheck(fakeB('Acme Stone Co. Invoice 4471. 12 tons at $40.00. Amount 480.00. Total $480.00'), { invoice_total: 480 }, [L(12, 40)]);
    ok('12 tons at $40.00 with $480.00 printed: no question, the total row', !one.question && !one.error
      && one.rows.some(r => r.key === 'invoice_total' && r.after === 'Invoice total read: $480.00 \u00b7 this card: $480.00'), one);
    const three = composite.invoiceCheck(fakeB('Ticket 1 4 tons 40.00 160.00\nTicket 2 4 tons 40.00 160.00\nTicket 3 4 tons 40.00 160.00\nTotal 480.00'),
      { invoice_total: 480 }, [L(4, 40), L(4, 40), L(4, 40)]);
    ok('three same-item tickets: three deliveries, no question', !three.question && !three.error, three);
    const paired = composite.invoiceCheck(fakeB('Line 1 3 tons 25.00 75.00\nLine 2 5 tons 30.00 150.00\nLine 3 2 tons 60.00 120.00\nTotal 345.00'),
      {}, [L(3, 60)]);
    ok('line 1\'s quantity with line 3\'s unit cost is asked about', Boolean(paired.question) && /These lines come to \$180\.00; the invoice says \$345\.00\./.test(paired.question)
      && paired.choices[0].label === 'Book at the invoice total', paired);
    const mixed = composite.invoiceCheck(fakeB('Gravel 10.00\nGrass seed 200.00\nSubtotal 210.00\nTax 12.60\nTotal 222.60', ['make a PO for this on Turf Job 1001, code 200', 'Book it as one delivery: 1 at $222.60, tax included']),
      { invoice_total: 222.6 }, [L(1, 222.6)]);
    ok('a mixed invoice: one line at the total, tax blank, said', !mixed.question && mixed.notes.includes('Booked as one line at the invoice total ($222.60, tax included).'), mixed);
    const off = composite.invoiceCheck(fakeB('12 tons 40.00 480.00 Total 500.00'), { invoice_total: 500 }, [L(12, 40)]);
    ok('a total that differs is asked about', Boolean(off.question) && /these lines come to \$480\.00; the invoice says \$500\.00\./i.test(off.question), off);
    const notPrinted = composite.invoiceCheck(fakeB('12 tons 40.00 480.00'), { invoice_total: 999 }, [L(12, 40)]);
    ok('an invoice total not printed is refused', Boolean(notPrinted.error), notPrinted);
    // With no total given, only a figure labelled as the total is quoted:
    // never the invoice number (the largest number on the page).
    const noTotal = composite.invoiceCheck(fakeB('Acme Stone Co.\nInvoice 4471\nDate 12/01/2026\nCrushed stone 12 tons @ 40.00 = 480.00\nTotal $480.00'), {}, [L(10, 40)]);
    ok('no invoice_total: the question quotes the printed Total, never the invoice number', Boolean(noTotal.question)
      && noTotal.question === 'These lines come to $400.00; the invoice says $480.00.' && /\$480\.00/.test(noTotal.choices[0].value), noTotal);
    const surcharge = composite.invoiceCheck(fakeB('Acme Stone Co.\nInvoice 4471\nCrushed stone 12 tons @ 40.00\nFuel surcharge 14.40\nTotal $494.40'), {}, [L(12, 40)]);
    ok('  a surcharge line: "the invoice says $494.40", not $4,471.00', Boolean(surcharge.question)
      && surcharge.question === 'These lines come to $480.00; the invoice says $494.40.' && !/4,471/.test(JSON.stringify(surcharge)), surcharge);
    const subtotalOnly = composite.invoiceCheck(fakeB('Invoice 4471 PO-2026 12 tons @ 40.00 Subtotal 470.00 Ticket 99812'), {}, [L(12, 40)]);
    ok('  no Total printed: asked without quoting a figure, no "Book at" button', Boolean(subtotalOnly.question)
      && subtotalOnly.question === 'These lines come to $480.00, and that is not printed on the invoice. What is the invoice total?'
      && subtotalOnly.choices.length === 0, subtotalOnly);
    ok('  printedTotal reads only a labelled total in money', composite.printedTotal({ docs: [{ text: 'Invoice 9000 Total 2026 Total tons 12 Amount due $1,250.50' }] }) === 1250.5
      && composite.printedTotal({ docs: [{ text: 'Invoice 9000 dated 2026, ticket 4471' }] }) === null);
    const cent = composite.invoiceCheck(fakeB('12 tons 40.00 480.00 Total $480.50'), { invoice_total: 480.5 }, [L(12, 40)]);
    ok('  a total 50 cents off the lines is asked about (within a cent only)', Boolean(cent.question)
      && cent.question === 'These lines come to $480.00; the invoice says $480.50.', cent);
    const sumOnly = composite.invoiceCheck(fakeB('Stone 12 tons @ 40.00\nSand 5 tons @ 10.00\nTotal $530.00'), { invoice_total: 530 }, [L(12, 40), L(5, 10)]);
    ok('  lines whose sum is printed, though no line\'s amount is: no question', !sumOnly.question && !sumOnly.error, sumOnly);
    const typed = composite.invoiceCheck(fakeB('nothing here'), {}, [L(3, 15)].map(x => x));
    ok('  figures the user typed are not checked against the document', !composite.invoiceCheck({ docs: [], typed: ['12 tons at 40'] }, {}, [L(12, 40)]).question && Boolean(typed));
    const list = [{ po_number: 'PO-0118', supplier: 'Acme Stone Co.', lines: [{ id: 'a', invoice_num: 'INV 4471', date: '2026-12-01' }] },
      { po_number: 'PO-0119', supplier: 'Sample Aggregates', lines: [{ id: 'b', invoice_num: '5000', date: '2026-12-02' }] }];
    const a = composite.alreadyBooked(list, { supplier: 'acme stone co.', lines: [{ id: 'n', invoice_num: 'inv4471' }] });
    ok('the same invoice from the same supplier (case and spaces ignored) is already booked', a && a.po === 'PO-0118' && a.invoice === 'inv4471', a);
    ok('  another supplier\'s is not', !composite.alreadyBooked(list, { supplier: 'Sample Aggregates', lines: [{ id: 'n', invoice_num: '4471' }] }));
    ok('  the same invoice number from another supplier is not', !composite.alreadyBooked(list, { supplier: 'Acme Stone Co.', lines: [{ id: 'n', invoice_num: '5000' }] })
      && Boolean(composite.alreadyBooked(list, { supplier: 'Sample Aggregates', lines: [{ id: 'n', invoice_num: '5000' }] })));
  }

  section('A file\'s name, for a reader other than the asker');
  if (composite) {
    const card = { title: 'Create purchase order \u00b7 Turf Management, with private-memo-7.pdf', where: 'private-memo-7.pdf: on the order\'s paperclip.',
      blocks: [{ heading: 'PO-0131', rows: [{ key: 'file', label: 'File', after: 'private-memo-7.pdf' },
        { key: 'delivery', label: 'Delivery', after: '12 \u00d7 $40.00', source: 'read from private-memo-7.pdf (earlier message)' }] }],
      sections: [{ key: 'where', heading: 'Attach', items: ['private-memo-7.pdf: on the order\'s paperclip.'] }],
      notes: ['private-memo-7.pdf is limited to level 3 in Paving in the library, so it was left off.', 'Booked as one line at the invoice total ($480.00, tax included).'],
      _fileNames: ['private-memo-7.pdf'], _keep: 'private-memo-7.pdf' };
    const m = composite.maskNames(card, ['private-memo-7.pdf'], 'a file from demo.l2\'s Mathis library', { dropNotes: true });
    const shown = JSON.stringify(Object.assign({}, m, { _fileNames: null, _keep: null }));
    ok('masked in the title, the file row, the "read from" label, where it goes', !/private-memo-7/.test(shown)
      && m.title === 'Create purchase order \u00b7 Turf Management, with a file from demo.l2\'s Mathis library'
      && m.blocks[0].rows[1].source === 'read from a file from demo.l2\'s Mathis library (earlier message)', shown);
    ok('  a note naming it is left out, the others kept', m.notes.length === 1 && /invoice total/.test(m.notes[0]), m.notes);
    ok('  a name inside another word is not touched', composite.maskNames({ t: 'memo.pdfx and memo.pdf' }, ['memo.pdf'], 'X').t === 'memo.pdfx and X');
    const plainRow = { user_id: 7, company_code: 'POFILETEST', username: 'demo.l2', kind: 'po.create', status: 'proposed' };
    ok('privateView: the asker sees the card as it is', composite.privateView(card, plainRow, authzOf({ turf: 'level2' })) === card);
    ok('  another reader does not see the name', !/private-memo-7/.test(JSON.stringify(Object.assign({},
      composite.privateView(card, plainRow, authzOf({ turf: 'admin' }, { userId: 8, username: 'demo.admin' })), { _fileNames: null, _keep: null }))));
  }

  section('The widget: its Undo says what it takes back; a saved order is news without its file');
  ok('a delivery card\'s Undo reads "Undo delivery", a new order\'s "Undo order"',
    /function poUndoLabel\(c\) \{ return c && c\.kind === 'po\.delivery\.files' \? 'Undo delivery' : 'Undo order'; \}/.test(widget)
    && !/'Undo order', '', 'undo'/.test(widget));
  ok('  an order saved on a card left part done tells the open pages once', /var orderNews = isPoFile\(card\) && card\.result && card\.result\.orderLanded && !e\.announcedOrder;/.test(widget));

  section('A picture\'s stored read never reaches another card');
  const b = new preview.Build({ sql: () => [], authz: l2, authorization: 'Bearer x', threadId: 1, turnId: 't', actionId: 'a', message: 'add a contact for Acme',
    chain: [], today: '2026-12-20', attachments: [{ id: 9, title: 'receipt.jpg', image: { mediaType: 'image/jpeg', data: '' }, anchorText: 'Qty 12 Unit 40.00 Invoice 4471' }] });
  ok('the builder\'s documents do not hold it (CRM and Manage Lists cards read only those)', !b.numTypedOrDocs(4471) && !b.inTypedOrDocs('4471'));
  ok('  attachmentContent never sends it to the model', !JSON.stringify(tools_.attachmentContent([{ id: 9, title: 'receipt.jpg', image: { mediaType: 'image/jpeg', data: 'AA' }, anchorText: 'Qty 12 secret-read' }], 'X')).includes('secret-read'));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
