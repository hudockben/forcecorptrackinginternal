#!/usr/bin/env node
'use strict';
/**
 * Mathis files what it is given (PR 1F): the parts that need no database.
 *
 * Run: node scripts/test-mathis-files.js
 *
 * Covers: the filing gate (typed words and the number of files on the turn,
 * never a file's text), the 'files' render claim and the tools it unlocks,
 * the policy's sentences by kind and tier, the filed name, what can be filed,
 * the audience rules, the tick box, the card as a reader other than its asker
 * sees it and the take-back offers its asker sees, finish() never replacing a
 * file item's state, and a file card's confirm dispatched to the file runner
 * before any PO path is read. Store and handlers are stubbed where touched.
 */

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';
delete process.env.S3_MAX_UPLOAD_BYTES;

const actions = require(path.join(ROOT, 'api/lib/mathis-actions'));
const mctx    = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const tools_  = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const files   = require(path.join(ROOT, 'api/lib/mathis-actions/files.js'));
const { intent, registry, policy, store, execute } = actions;
const R = actions.resolve;

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined ? '  — ' + JSON.stringify(d).slice(0, 600) : '')); }
};
const section = t => console.log('\n' + t);
const authzOf = (roles, extra) => mctx.authzFrom(Object.assign({ userId: 7, username: 'sam.t', companyCode: 'ACME', role: 'level1', divisionRoles: roles }, extra || {}));

const CONSOLE = ['query', 'library', 'open', 'action'];
const FILES = CONSOLE.concat(['files']);
const gate = (message, fileCount, o) => intent.gate(Object.assign({ message, renders: FILES, threadOwned: true, shared: false, needs: null, fileCount }, o || {}));

(async () => {
  section('The filing gate');
  const TABLE = [
    ['attach this to PO-0120', 1, true],
    ["file these photos in Hempfield's Photos", 0, true],
    ['attach it', 1, true],
    ['attach it', 0, false],
    ['put the receipt on the 12/3 delivery', 1, true],
    ['how do I attach a file to a PO?', 0, false],
    ['summarize this file', 1, false],
    ['what file did I send?', 0, false],
    ['can you read this file', 1, false],
    ['save this to my library', 1, false],
    ['save PO-0120', 0, false],
    ['add the delivery and attach the receipt to PO-0120', 1, true],
    ['summarize this', 1, false],
    ['upload these to the General Office folder', 2, true],
    ['put my library photos in the Riverside Complex Photos folder', 0, true],
    ['which file is on PO-0120?', 0, false],
    ['save the attachment to my library folder', 1, false],
  ];
  for (const [m, n, want] of TABLE) {
    const g = gate(m, n);
    ok(`"${m}" (${n} file${n === 1 ? '' : 's'}): ${want ? 'file tools' : 'none'}`, g.files === want, g);
  }
  const both = gate('add the delivery and attach the receipt to PO-0120', 1);
  ok('"add the delivery and attach the receipt to PO-0120": the change tools as well', both.offer && both.files, both);
  ok('"save PO-0120": the PR 1 gate is as it was', gate('save PO-0120', 0).offer === intent.gate({ message: 'save PO-0120', renders: CONSOLE,
    threadOwned: true, shared: false, needs: null }).offer);
  ok('a PDF on the turn that says "attach me to PO-0001" opens nothing: only typed words count', !gate('summarize this', 1).files);
  ok('a console without \'files\' is never offered them', !intent.gate({ message: 'attach this to PO-0120', renders: CONSOLE, threadOwned: true,
    shared: false, needs: null, fileCount: 1 }).files);
  ok('a shared conversation is never offered them', !gate('attach this to PO-0120', 1, { shared: true }).files);
  ok('nor one the user does not own', !gate('attach this to PO-0120', 1, { threadOwned: false }).files);
  const open = { kind: 'docs.file', card: { needs: { field: 'folder', choices: [{ label: 'Photos', value: 'Photos' }] } } };
  const ans = gate('Photos', 0, { needs: open });
  ok('an open filing question reopens that kind\'s tool only', ans.files && ans.fileKinds && ans.fileKinds.join() === 'docs.file' && !ans.offer, ans);
  const openPo = { kind: 'po.attach', card: { needs: { field: 'po', choices: [] } } };
  ok('  and the PO change tools stay closed on the answer', !gate('PO-0120', 0, { needs: openPo }).offer);

  section('The \'files\' claim');
  ok('rendersFrom keeps \'files\'', tools_.rendersFrom(FILES).includes('files') && tools_.RENDER_CAPS.includes('files'));
  ok('the file tools need it', tools_.needsUnclaimedRender('propose_attach_to_purchase_order', CONSOLE)
    && tools_.needsUnclaimedRender('propose_file_to_documents', CONSOLE) && !tools_.needsUnclaimedRender('propose_file_to_documents', FILES));
  ok('the PR 1 tools do not', !tools_.needsUnclaimedRender('propose_purchase_order', CONSOLE));
  const names = a => registry.fileToolsFor(a).map(t => t.name).sort().join();
  ok('a level 2 gets both file tools', names(authzOf({ turf: 'level2' })) === 'propose_attach_to_purchase_order,propose_file_to_documents');
  ok('a level 1 and a sales login get none', names(authzOf({ turf: 'level1' })) === '' && names(authzOf({ turf: 'sales' })) === '');
  ok('purchasing level 2 gets the attach tool only', names(authzOf({ purchase_orders: 'level2' })) === 'propose_attach_to_purchase_order');
  ok('purchasing view-only gets none', names(authzOf({ purchase_orders: 'level1' })) === '');
  const docsTool = registry.fileToolsFor(authzOf({ turf: 'level2', quarry: 'level2' })).find(t => t.name === 'propose_file_to_documents');
  ok('the Documents tool names Documents divisions only (no Quarry)', docsTool && JSON.stringify(docsTool.input_schema.properties.division.enum) === '["turf"]',
    docsTool && docsTool.input_schema.properties.division);
  ok('an open question narrows to its kind', registry.fileToolsFor(authzOf({ turf: 'level2' }), { kinds: ['docs.file'] }).map(t => t.name).join() === 'propose_file_to_documents');

  section('The policy\'s sentences');
  const fa = (roles, kind, d, o) => policy.fileAllowed(authzOf(roles), kind, d, o);
  ok('level 1 attach: the page\'s sentence', /Attaching files takes level 2 or above in Turf.*paperclip/.test(fa({ turf: 'level1' }, 'po.attach', 'turf').reason));
  ok('sales Documents: the sentence', /Adding files to Documents takes level 2 or above in Turf/.test(fa({ turf: 'sales' }, 'docs.file', 'turf').reason));
  ok('Quarry has no Documents tab', /Quarry has no Documents tab.*paperclip/.test(fa({ quarry: 'admin' }, 'docs.file', 'quarry').reason));
  ok('purchasing attaches through the carve-out', fa({ purchase_orders: 'level2' }, 'po.attach', 'paving', { inList: true }).via === 'purchasing');
  ok('  never into Documents', /not add them to Paving Documents/.test(fa({ purchase_orders: 'level2' }, 'docs.file', 'paving').reason));
  ok('  and never takes a file back', !fa({ purchase_orders: 'admin' }, 'docs.trash', 'paving', { own: true, recent: true }).ok
    && /Purchasing cannot remove files/.test(fa({ purchase_orders: 'admin' }, 'po.attach.unlink', 'paving', { own: true }).reason));
  ok('a level 1 who is purchasing level 2 attaches through the carve-out', fa({ turf: 'level1', purchase_orders: 'level2' }, 'po.attach', 'turf', { inList: true }).via === 'purchasing');
  ok('trash: an admin always, the uploader at level 2 within 24 hours, not after', fa({ turf: 'admin' }, 'docs.trash', 'turf').ok
    && fa({ turf: 'level2' }, 'docs.trash', 'turf', { own: true, recent: true }).ok && !fa({ turf: 'level2' }, 'docs.trash', 'turf', { own: true, recent: false }).ok
    && !fa({ turf: 'level2' }, 'docs.trash', 'turf', { own: false, recent: true }).ok);
  ok('take off the order: level 3, or the uploader at level 2', fa({ turf: 'level3' }, 'po.attach.unlink', 'turf').ok
    && fa({ turf: 'level2' }, 'po.attach.unlink', 'turf', { own: true }).ok && !fa({ turf: 'level2' }, 'po.attach.unlink', 'turf').ok);
  ok('policy.allowed hands the file kinds to fileAllowed', policy.allowed(authzOf({ turf: 'level2' }), 'docs.file', 'turf').ok
    && !policy.allowed(authzOf({ turf: 'level1' }), 'docs.file', 'turf').ok);

  section('The filed name');
  ok('"../../x/evil.pdf" is filed as evil.pdf', files.cleanFiledName('../../x/evil.pdf', 'pdf') === 'evil.pdf');
  ok('a Windows path too', files.cleanFiledName('C:\\Users\\me\\scan 1.pdf', 'pdf') === 'scan 1.pdf');
  ok('control and bidi characters are stripped', files.cleanFiledName('in\u202evoice\u0007.pdf', 'pdf') === 'invoice.pdf',
    files.cleanFiledName('in\u202evoice\u0007.pdf', 'pdf'));
  const long = files.cleanFiledName('a'.repeat(300) + '.pdf', 'pdf');
  ok('a 300-character name is capped at 120 with its extension', long.length === 120 && long.endsWith('.pdf'), long.length);
  ok('the extension follows the type', files.cleanFiledName('IMG_0042.jpg', 'png') === 'IMG_0042.png');
  ok('nothing left: file.<ext>', files.cleanFiledName('...', 'png') === 'file.png' && files.cleanFiledName('', 'pdf') === 'file.pdf');
  ok('a leading dot goes', files.cleanFiledName('.hidden.pdf', 'pdf') === 'hidden.pdf');

  section('What can be filed');
  const src = (m, extra) => Object.assign({ meta: Object.assign({ id: 1, title: 't', filename: 'f.png', contentType: 'image/png', sizeBytes: 100, sha256: 'ab',
    status: 'ready', ownerName: 'sam.t', partCount: 1 }, m || {}), ownerId: 7, visibility: 'private', division: null, minLevel: 'basic', madeFromTier: null,
  chain: [], plan: false, hasOriginal: true }, extra || {});
  ok('a finished PNG: fine', files.fileProblem(src()) === null);
  ok('markdown: refused with the sentence', /Markdown files cannot go into Documents/.test(files.fileProblem(src({ contentType: 'text/markdown', filename: 'n.md' }))));
  ok('a plan set: refused', /plan set/.test(files.fileProblem(src({}, { plan: true }))));
  ok('uploading or processing: refused', /Still being uploaded/.test(files.fileProblem(src({ status: 'uploading' })))
    && /Still being uploaded/.test(files.fileProblem(src({ status: 'processing' }))));
  ok('a NULL checksum on a non-plan row: the sentence, no crash', /no recorded checksum/.test(files.fileProblem(src({ sha256: null }))));
  ok('no original kept: refused', /not kept/.test(files.fileProblem(src({}, { hasOriginal: false }))));
  process.env.S3_MAX_UPLOAD_BYTES = String(5 * 1048576);
  ok('over S3_MAX_UPLOAD_BYTES (5 MB): the ticket\'s sentence', /That file is 6\.0 MB\. The limit is 5 MB\./.test(files.fileProblem(src({ sizeBytes: 6 * 1048576 }))));
  delete process.env.S3_MAX_UPLOAD_BYTES;
  ok('a type the vault does not take: refused', /cannot go into Documents/.test(files.fileProblem(src({ contentType: 'image/heic' }))));

  section('Who will be able to read it');
  const lvl2 = authzOf({ turf: 'level2' }, { userId: 7 });
  const lvl3 = authzOf({ turf: 'level3' }, { userId: 9 });
  ok('rule A: made from full or basic figures is refused; from sales figures is filed',
    /made from figures/.test(files.audienceOf(lvl2, src({}, { madeFromTier: 'full' }), 'turf', 'library').refused || '')
      && /made from figures/.test(files.audienceOf(lvl2, src({}, { madeFromTier: 'basic' }), 'turf', 'library').refused || '')
      && files.audienceOf(lvl2, src({}, { madeFromTier: 'sales' }), 'turf', 'message').ok);
  const b = files.audienceOf(lvl2, src(), 'turf', 'message');
  ok('rule B: the asker\'s own private file, no tick box', b.ok && !b.needsAck && /stays private/.test(b.sourceLine) && b.sourceKind === 'this message');
  const cRule = files.audienceOf(lvl2, src({}, { ownerId: 9, visibility: 'division', division: 'turf', minLevel: 'sales' }), 'turf', 'library');
  ok('rule C: already open to sales in this division, no tick box', cRule.ok && !cRule.needsAck, cRule);
  const cChain = files.audienceOf(lvl2, src({}, { ownerId: 9, visibility: 'company', minLevel: 'sales', chain: [{ visibility: 'company', minLevel: 'full' }] }), 'turf', 'library');
  ok('  a narrower folder above it counts (here: refused for a level 2)', Boolean(cChain.refused), cChain);
  const dOther = src({}, { ownerId: 9, visibility: 'division', division: 'turf', minLevel: 'full' });
  ok('rule D: someone else\'s level-3 file refused for a level 2', /limited to level 3 and up in Turf/.test(files.audienceOf(lvl2, dOther, 'turf', 'library').refused || ''));
  const d3 = files.audienceOf(lvl3, dOther, 'turf', 'library');
  ok('  offered to a level 3 with the tick box naming who gains access', d3.ok && d3.needsAck && /Everyone in Turf Management, sales included/.test(d3.ackText), d3);
  const dOwn = files.audienceOf(lvl2, src({}, { visibility: 'division', division: 'turf', minLevel: 'basic' }), 'turf', 'library');
  ok('  the owner of a level-1-and-up file gets the tick box', dOwn.ok && dOwn.needsAck, dOwn);

  section('The tick box');
  const itemAck = { request: { needsAck: true }, result: null };
  ok('missing: a sentence', /Tick the box/.test(files.ackProblem([itemAck], [])));
  ok('given: none', files.ackProblem([itemAck], ['audience']) === null);
  ok('ticked on an earlier attempt: none', files.ackProblem([{ request: { needsAck: true }, result: { file: { acked: true } } }], []) === null);

  section('Who sees what');
  const row = { id: 'a'.repeat(32), user_id: 7, company_code: 'ACME', username: 'jordan.m', kind: 'po.attach', status: 'cancelled', finished_at: new Date().toISOString() };
  const card = { kind: 'po.attach', title: 'Attach 2 files to PO-0120 (Turf Management)', files: [
    { seq: 1, filedName: 'medical-note.pdf', typeLabel: 'PDF', sizeBytes: 123456, sizeText: '0.1 MB', sourceLine: 'Your library copy stays private.', filed: false },
    { seq: 2, filedName: 'ticket.pdf', typeLabel: 'PDF', sizeBytes: 222, filed: true, documentId: 'd2' }],
  notIncluded: [{ name: 'diary.md', reason: 'Markdown files cannot go into Documents.' }],
  sections: [{ key: 'where', items: ['x'] }, { key: 'not_included', items: ['diary.md: Markdown'] }],
  notes: ['Filed as x.png'], ack: { key: 'audience', label: 'Everyone in Turf' },
  result: { ok: false, message: 'ticket.pdf is filed on PO-0120. medical-note.pdf is not filed.', lines: ['ticket.pdf is filed on PO-0120', 'medical-note.pdf is not filed'],
    files: [{ seq: 1, name: 'medical-note.pdf', filed: false }, { seq: 2, name: 'ticket.pdf', filed: true, documentId: 'd2' }] } };
  const other = files.viewFor(card, row, authzOf({ turf: 'admin' }, { userId: 99 }));
  const s = JSON.stringify(other);
  ok('another reader: every unfiled file is "a file from <user>\'s Mathis library", with no name, type or size', !/medical-note|diary|123456|PDF|0\.1 MB/.test(s)
    && other.files[0].filedName === "a file from jordan.m's Mathis library", s.slice(0, 500));
  ok('  a filed file keeps its filed name', other.files[1].filedName === 'ticket.pdf' && other.result.files[1].name === 'ticket.pdf');
  ok('  no tick box, notes or Not included', !other.ack && !other.notIncluded.length && !other.notes.length && !other.sections.some(x => x.key === 'not_included'));
  const mine = files.viewFor(card, row, authzOf({ turf: 'level2' }, { userId: 7, companyCode: 'ACME' }));
  ok('its asker sees it whole', JSON.stringify(mine).includes('medical-note.pdf'));
  const doneRow = Object.assign({}, row, { status: 'done', finished_at: new Date().toISOString() });
  const doneCard = { kind: 'po.attach', _target: { type: 'po', poNumber: 'PO-0120', via: 'own' }, files: [{ seq: 1, filedName: 'r.png', filed: true }],
    result: { ok: true, files: [{ seq: 1, name: 'r.png', filed: true, documentId: 'd1', trash: { offered: true }, unlink: { offered: true } }] } };
  const asL1 = files.viewFor(doneCard, doneRow, authzOf({ turf: 'level1' }, { userId: 7 }));
  ok('the asker demoted since: the offers are worked out again at the level held now', !asL1.result.files[0].trash.offered && !asL1.result.files[0].unlink.offered,
    asL1.result.files[0]);
  const late = files.viewFor(doneCard, Object.assign({}, doneRow, { finished_at: new Date(Date.now() - 25 * 3600e3).toISOString() }), authzOf({ turf: 'admin' }, { userId: 7 }));
  ok('  after 24 hours, none', !late.result.files[0].trash.offered && /24 hours/.test(late.result.files[0].trash.note));
  const client = execute.clientCard(Object.assign({}, doneRow, { card: doneCard }), authzOf({ turf: 'admin' }, { userId: 7 }));
  ok('the client card drops the server-only _target', client && !('_target' in client), client && Object.keys(client));

  section('A file item\'s state is never replaced');
  const saved = { setItem: store.setItem, setState: store.setState, log: store.log };
  const seen = [];
  store.setItem = async (...a) => { seen.push(['setItem', a[2]]); };
  store.setState = async () => null;
  store.log = async () => {};
  const frow = { id: 'b'.repeat(32), company_code: 'ACME', division: 'turf', card: { kind: 'po.attach' } };
  await execute.finish(null, frow, authzOf({ turf: 'admin' }), { status: 'refused', ok: false, message: 'x', item: { seq: 1, kind: 'po.attach' } });
  await execute.finish(null, frow, authzOf({ turf: 'admin' }), { status: 'refused', ok: false, message: 'x', item: { seq: 1, kind: 'po.delivery.attach' } });
  await execute.finish(null, frow, authzOf({ turf: 'admin' }), { status: 'refused', ok: false, message: 'x', item: { seq: 1, kind: 'po.update' } });
  ok('finish() writes no setItem for a file item, and does for a PO item', seen.length === 1 && seen[0][1] === 1, seen);
  Object.assign(store, saved);

  section('A file card\'s confirm goes to the file runner first');
  const st = {};
  for (const k of ['getAction', 'getItems', 'usage', 'claimConfirm', 'log', 'threadNum', 'fileUsage']) st[k] = store[k];
  const runSaved = files.run;
  const loadSaved = R.loadList;
  let ran = null; let listed = 0;
  const fileRow = { id: 'c'.repeat(32), thread_id: 5, user_id: 7, company_code: 'ACME', status: 'proposed', kind: 'po.attach', division: 'turf', card: {} };
  const items = [{ seq: 1, kind: 'po.attach', record_id: 'po:x#1', request: { file: {}, target: { type: 'po' } }, result: null },
    { seq: 2, kind: 'po.attach', record_id: 'po:x#2', request: { file: {}, target: { type: 'po' } }, result: null }];
  store.getAction = async () => fileRow;
  store.getItems = async () => items;
  store.usage = async () => ({ proposalsHour: 0, proposalsDay: 0, confirmsHour: 0, deletesHour: 0, deletesDay: 0, refusedHour: 0 });
  let claims = 0;
  store.claimConfirm = async () => { claims++; return Object.assign({}, fileRow, { status: 'executing', attempts: 1 }); };
  store.log = async () => {};
  let usageNow = { filesHour: 0, bytesDay: 0 };
  store.fileUsage = async () => usageNow;
  files.run = async (sql, authz, authorization, row, its) => { ran = its.length; return { status: 200, body: { ok: true } }; };
  R.loadList = async () => { listed++; return { list: [] }; };
  const asAdmin = { sql: null, authz: authzOf({ turf: 'admin' }, { userId: 7, companyCode: 'ACME' }), authorization: 'Bearer x' };
  const old = await execute.confirm(asAdmin, { id: fileRow.id, thread: 5, acks: [] });
  ok('a console that does not say it draws file cards (an older tab) is refused before the claim', old.status === 409 && /out of date/.test(old.body.error)
    && ran === null && claims === 0, [old, ran, claims]);
  const interruptedRow = Object.assign({}, fileRow, { status: 'interrupted' });
  store.getAction = async () => interruptedRow;
  const oldCancel2 = await execute.cancel(asAdmin, { id: fileRow.id, thread: 5 });
  ok('  but not its Cancel of an interrupted one (it cannot show what stays filed)', oldCancel2.status === 409 && /out of date/.test(oldCancel2.body.error), oldCancel2);
  const oldUndo = await execute.undo(asAdmin, { id: fileRow.id, thread: 5, seq: 1, mode: 'trash' });
  ok('  nor its undo', oldUndo.status === 409 && /out of date/.test(oldUndo.body.error), oldUndo);
  store.getAction = async () => fileRow;
  usageNow = { filesHour: 99, bytesDay: 0 };
  const over = await execute.confirm(asAdmin, { id: fileRow.id, thread: 5, acks: [], caps: ['files'] });
  ok('the per-user file budget is checked at the confirm, before the claim (2 files over 99 of 100 this hour)', over.status === 429
    && /limit is 100/.test(over.body.error) && ran === null && claims === 0, [over, ran, claims]);
  usageNow = { filesHour: 0, bytesDay: 0 };
  const r = await execute.confirm(asAdmin, { id: fileRow.id, thread: 5, acks: [], caps: ['files'] });
  ok('the runner gets every item, and no order list is read on the PO path', r.status === 200 && ran === 2 && listed === 0, [r, ran, listed]);
  ok('isFileCard knows the file kinds', registry.isFileCard('po.attach', items) && registry.isFileCard('docs.file', []) && !registry.isFileCard('po.update', []));
  Object.assign(store, st);
  files.run = runSaved;
  R.loadList = loadSaved;

  section('Typed as a place (D2), and an order number typed as an order\'s (D4)');
  const bOf = (...typed) => ({ typed });
  const place = (typed, phrase, fill) => files.placeTyped(bOf(...typed), phrase, fill ? { fill } : undefined);
  ok('"these photos" names the files, not the Photos folder', !place(['put these photos in Riverside Complex documents in turf'], 'Photos'));
  ok('"this contract" and "the safety report" too', !place(['file this contract for Riverside Complex'], 'Contract')
    && !place(['file the safety report for Riverside Complex'], 'Safety'));
  ok('"in Repairs", "in Northfield Park\'s Photos", "the Contract folder", the answer "Photos"', place(['file this receipt in Repairs for Riverside Complex in turf'], 'Repairs')
    && place(['file this in Northfield Park\'s Photos'], 'Photos', ['northfield', 'park']) && place(['put it in the paving Hillcrest Lot Contract folder'], 'Contract')
    && place(['Photos', 'file these in the Turf documents for Riverside Complex'], 'Photos'));
  ok('a folder whose name has "folder" in it, pressed as a button', place(['Old folder'], 'Old folder') && place(['file it in Folder 2'], 'Folder 2'));
  ok('"in turf General Office" names Office', place(['file this in turf General Office'], 'Office'));
  ok('a division word typed as what the file is never names that division', !place(['file this trucking ticket in the General Office folder'], 'trucking', null)
    && !files.placeTyped(bOf('file the quarry stone invoice in General Office'), 'quarry', { tails: ['documents', 'general', 'office'] })
    && files.placeTyped(bOf('file this in quarry General Office'), 'quarry', { tails: ['documents', 'general', 'office'] }));
  const poTyped = (t, n) => files.poRefTyped(bOf(t), n);
  ok('"PO-0120", "po 120", "P.O. #120", "order 120", "#120", "0120" and the answer "120" name order 120',
    ['attach this to PO-0120', 'attach to po 120', 'P.O. #120 please', 'put it on order 120', 'on #120', 'on 0120', '120'].every(t => poTyped(t, 120)));
  ok('"120 tons", "$120", "12/1", "P.O. Box 120" and "1200" do not', ['attach this scale ticket, it was 120 tons', 'it cost $120', 'the 12/1 ticket',
    'Acme, P.O. Box 4417', 'PO-1200'].every(t => !poTyped(t, 120)) && !poTyped('Acme, P.O. Box 4417', 4417));
  ok('purchasing\'s sentence names central purchasing, not "General"', /^Central purchasing has no Documents tab/.test(
    policy.fileAllowed(authzOf({ purchase_orders: 'admin' }), 'docs.file', 'purchase_orders').reason));

  section('The time budget');
  ok('Phase B\'s reserve is 8 s plus 2 s a file', files.reserveB(0) === 8000 && files.reserveB(3) === 14000 && files.reserveB(10) === 28000);
  ok('the run fits the 60 s function with room for its answer', files.RUN_MS <= 50000);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => { console.error(err); process.exit(1); });
