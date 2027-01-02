#!/usr/bin/env node
'use strict';
/**
 * Mathis never says it cannot upload (docs8 A): the gate, the cached words
 * and the line that says where this login can file. No database, no model.
 *
 * Run: node scripts/test-mathis-files-help.js
 *
 * The turn itself (the model request, files from earlier messages, the turn
 * ledger) is scripts/test-mathis-files-help-sql.js.
 *
 * Covers:
 *   - files help: a question to Mathis about uploading, with no file in the
 *     conversation and none named, offers no tool ("can you create a
 *     document and upload a file?", "can you create documents or upload
 *     files?"); a question that names a file keeps the filing tools;
 *   - make help: a file asked to be made opens no PO or family tool ("make
 *     me a spreadsheet of the open POs"), while "make a PO ..." keeps the PO
 *     tools and every other family keeps its own make words;
 *   - files from earlier messages read as filing ("upload this to
 *     documents"), but never for "it" beside a file asked to be made
 *     ("make a PDF of the open POs and attach it to PO-0118"), unless the
 *     filing words name a file of their own (docs9 F1);
 *   - the doc family's own words, the help questions and the reading
 *     questions as before;
 *   - the line by login: places from the login's own policies only;
 *   - the cached CHANGES words, the same for every login, naming no division;
 *   - the filing tools' descriptions;
 *   - each guard against a deliberate break of the code it guards.
 *
 * Every name here is invented.
 */

const path = require('path');
const fs = require('fs');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'files-help-secret';

const intent = require(root('api/lib/mathis-actions/intent.js'));
const registry = require(root('api/lib/mathis-actions/registry.js'));
const askApi = require(root('api/ai/mathis.js'));

let passed = 0, failed = 0;
const ok = (label, cond, detail) => {
  if (cond) { passed++; console.log('  \u2713 ' + label); }
  else { failed++; console.log('  \u2717 ' + label + (detail !== undefined ? '  \u2014 ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : '')); }
};
const section = t => console.log('\n' + t);

// The console's claims (mathis.js rendersNow), an older console's, the panel's.
const CONSOLE = ['query', 'library', 'open', 'preview', 'action', 'files', 'multi', 'browse', 'plans', 'compare'];
const OLD = ['query', 'library', 'open', 'preview'];
const gateWith = mod => (message, o = {}) => mod.gate(Object.assign({
  message, renders: CONSOLE, threadOwned: true, shared: false, needs: null, fileCount: 0, records: null, hadFiles: false,
}, o));
const g = gateWith(intent);
const brief = r => ({ offer: r.offer, families: r.families, delFamilies: r.delFamilies, po: r.po, files: r.files, filesHelp: r.filesHelp, makeHelp: r.makeHelp });

// ── The checks, each a function of a gate, so a broken gate can be run through the same ones ──
const T1 = 'can you create a document and upload a file?';
const T2 = ['can you create documents or upload files?', 'can you create documents and upload files?', 'Are you able to create documents and upload files?'];
const MAKE = ['make me a spreadsheet of the open POs', 'Could you make me a spreadsheet of the open POs?'];
const PO_MAKE = ['make a PO for this on Turf Job 1001, code 200', 'make a PO from this quote PDF'];
const MUST_STAY = [
  ['make Casey Lin report to Robin Hale in the team directory', 'people'],
  ['make a copy of the Weekly Owner Update report called Owner Update B', 'report'],
  ['make a copy of the Weekly Owner custom report', 'report'],
  ['create a task list template from the HV-101 schedule', 'schedule-template'],
  ['make a new list value Gold in the CRM', 'crm'],
  ['make a materials list row for Sod', 'procurement'],
  ['build a list of field types: add Hybrid', 'pick-list'],
  ['create a new value on the Stage pick list', 'pick-list'],
  ['create a report template for paving', 'report'],
  ['create a new auto report for the owner', 'report'],
  ['make a document folder called Permits', 'doc'],
  // A file format with another family's own nouns: that family's, never make help.
  ['make a PDF of the Weekly Owner custom report', 'report'],
];
// Bare "list" and "report" are not file formats: as before, the PO tools.
const BARE = ['make me a list of the open POs'];
// A format with another family's nouns and no change of that family: nothing, as before.
const OTHER_FAMILY_FORMAT = ['export the crew list to Excel'];

const checks = {
  'T(A)-6 a question that names a file keeps the filing tools': gate => {
    const r = gate('can you attach the Acme quote to PO-0120');
    return r.files === true && !r.filesHelp ? null : brief(r);
  },
  'T(A)-9 the doc family keeps its own words': gate => {
    const a = gate('create a folder called Permits in Job 1001 documents');
    const b = gate('delete the old permit file from Job 1001 documents');
    const b1 = gate('delete the old permit file from Job 1001 documents', { fileCount: 1 });
    return a.offer && a.families.includes('doc') && !a.makeHelp
      && b.offer && b.families.includes('doc') && b.delFamilies.includes('doc')
      && b1.families.includes('doc') && b1.delFamilies.includes('doc') && b1.files === true
      ? null : [brief(a), brief(b), brief(b1)];
  },
  'T(A)-11 every other family keeps its make words, and "make a document folder" keeps the doc family': gate => {
    const bad = MUST_STAY.map(([m, fam]) => [m, gate(m)]).filter(([m, r]) => {
      const fam = MUST_STAY.find(x => x[0] === m)[1];
      return !(r.offer && r.families.includes(fam) && !r.makeHelp);
    });
    return bad.length ? bad.map(([m, r]) => [m, brief(r)]) : null;
  },
  'T(A)-11 bare "list" or "report" is not a file format: the PO tools, as before': gate => {
    const bad = BARE.map(m => [m, gate(m)]).filter(([, r]) => !(r.po && r.offer && !r.makeHelp));
    return bad.length ? bad.map(([m, r]) => [m, brief(r)]) : null;
  },
  'T(A)-11 a format beside another family\'s nouns is not make help': gate => {
    const bad = OTHER_FAMILY_FORMAT.map(m => [m, gate(m)]).filter(([, r]) => r.makeHelp);
    return bad.length ? bad.map(([m, r]) => [m, brief(r)]) : null;
  },
  '"do you ..." is a capability question too': gate => {
    const r = gate('do you upload files to documents?');
    return r.filesHelp === true && !r.files ? null : brief(r);
  },
  '"the attached PDF" names no file': gate => {
    const r = gate('can you upload the attached PDF to PO-0120?');
    return r.filesHelp === true && !r.files ? null : brief(r);
  },
  // docs9 F1: a file asked to be made, then filed, with a file attached
  // earlier: "it" is the file asked for, so no filing tool, and the make
  // line is said even beside another family's nouns. Filing words that name
  // a file of their own, in a clause of their own, still file it.
  'docs9 F1: a file asked to be made and filed, with a file earlier, is filed only when the filing words name one': gate => {
    const bad = [];
    for (const m of ["make a PDF of last week's tickets and file it in General / Non-Job documents, Office folder",
      'make a PDF of the open POs and attach it to PO-0118', 'make a spreadsheet of the open POs and put it in Permits',
      'can you create a document and upload a file?', 'make a PDF of the Acme quote and attach it to PO-0118',
      'export the open POs to Excel, then attach that to PO-0118', 'make a PDF of the tickets and file it in the Riverside Complex photos folder',
      'make a PDF of the tickets and file it in my Specs folder']) {
      const r = gate(m, { hadFiles: true });
      if (r.files || !r.makeHelp) bad.push([m, brief(r)]);
    }
    const fam = gate('make a PDF of the Weekly Owner custom report and attach it to PO-0120', { hadFiles: true });
    if (fam.files || !fam.makeHelp || !fam.families.includes('report')) bad.push(['family', brief(fam)]);
    for (const m of ['make a PDF of the open POs and attach gate-photo.png to PO-0118', 'make a PDF of the tickets, then attach "Gate, North and South" to PO-0118',
      'attach the Gravel Spec document to PO-0118 and make a PDF of the open POs', 'make a PDF of the tickets and attach "Notes to file" to PO-0118']) {
      const r = gate(m, { hadFiles: true });
      if (!r.files) bad.push(['named', m, brief(r)]);
    }
    for (const [m, o] of [['upload this to documents', { hadFiles: true }], ['make a PDF of the open POs and attach it to PO-0118', { fileCount: 1 }]]) {
      const r = gate(m, o);
      if (!r.files) bad.push(['still files', m, o, brief(r)]);
    }
    return bad.length ? bad : null;
  },
  'T(A)-make "make a PO ..." keeps the PO tools': gate => {
    const bad = [];
    for (const m of PO_MAKE) for (const fc of [0, 1]) {
      const r = gate(m, { fileCount: fc });
      if (!(r.offer && r.po && !r.makeHelp)) bad.push([m, fc, brief(r)]);
    }
    return bad.length ? bad : null;
  },
};

// ── 1. The screenshot's questions ───────────────────────────────────────────
section('1. The screenshot\'s questions: files help, no tool');
{
  const r = g(T1);
  ok(`T(A)-1 "${T1}", no file: files help, no doc family, nothing offered`,
    r.filesHelp === true && !r.families.includes('doc') && !r.offer && !r.files, brief(r));
  ok('  …and the "create a document" half is make help (no family named)', r.makeHelp === true, brief(r));
  const r1 = g(T1, { fileCount: 1 });
  ok('  with a file on the turn: the filing tools, as before, and still no doc family', r1.files === true && !r1.families.includes('doc') && !r1.filesHelp, brief(r1));
  for (const m of T2) {
    const x = g(m);
    ok(`T(A)-2 "${m}", no file: files help and no filing tool`, x.filesHelp === true && x.files === false && !x.offer, brief(x));
  }
  for (const m of ['can you upload files', 'could you upload files for me?']) {
    const x = g(m);
    ok(`"${m}", no file: files help, no tool`, x.filesHelp === true && !x.files && !x.offer, brief(x));
    const y = g(m, { hadFiles: true });
    ok('  …but with a file attached earlier in the thread: the filing tools', y.files === true && !y.filesHelp, brief(y));
  }
  const s = g('save this file');
  ok('"save this file", no file: no tool, and filing words asked about (the line is said)', !s.files && !s.offer && s.filesAsked === true && !s.filesHelp, brief(s));
  for (const [m, o] of [['can you create a document and upload a file?', { renders: OLD }], ['can you upload files', { threadOwned: false }]]) {
    const x = g(m, o);
    ok(`  an older widget or someone else's thread: still no tool (${JSON.stringify(o)})`, !x.offer && !x.files, brief(x));
  }
}

// ── 2. Make help ────────────────────────────────────────────────────────────
section('2. Make help: no PO or family tool for a file asked to be made');
for (const m of MAKE) {
  for (const fc of [0, 1]) {
    const r = g(m, { fileCount: fc });
    ok(`T(A)-make "${m}" (${fc} file): make help, no PO tool, no family`, r.makeHelp === true && !r.po && !r.offer && !r.families.length, brief(r));
  }
}
for (const m of ['Can you create a document?', 'create a new document for Job 1001', 'create an RFQ from this file',
  'export last week\'s truck tickets to Excel', 'make a PDF of last week\'s production', 'make a PDF report of the open POs']) {
  const r = g(m);
  ok(`"${m}": make help, nothing offered`, r.makeHelp === true && !r.offer, brief(r));
}
{
  const help = g('how do I make a PDF?');
  ok('a help question about making a file is make help too (a line, no tool)', help.makeHelp === true && !help.offer, brief(help));
  const choice = { kind: 'po.edit', card: { needs: { choices: [{ label: 'Make a PDF report', value: 'Make a PDF report' }] } } };
  const r = g('Make a PDF report', { needs: choice });
  ok('a choice button\'s own text sent back is never make help', r.makeHelp === false, brief(r));
}
// A file asked to be made and then filed, with nothing attached now or
// earlier: there is nothing to file, so no filing tool beside the line.
// With a file earlier in the thread "it" is still the file asked for, never
// the earlier one: no filing tool either (docs9 F1).
for (const m of ['create a document and upload it to documents', 'make a PDF and attach it to PO-0120', 'create a spreadsheet and file it in Permits']) {
  const r = g(m);
  ok(`"${m}" with no file: make help, no filing tool`, r.makeHelp === true && !r.files && !r.offer, brief(r));
  const e = g(m, { hadFiles: true });
  ok('  with a file earlier in the conversation: still make help, and still no filing tool ("it" is the file asked for)', e.makeHelp === true && !e.files && !e.offer, brief(e));
}

// ── 3. Files from earlier messages ──────────────────────────────────────────
section('3. Files from earlier messages');
{
  const m = 'upload this to documents';
  ok(`T(A)-4 readFiling("${m}") with no file now and none earlier: not filing`, intent.readFiling(m, 0).filing === false && intent.readFiling(m, 0, false).filing === false);
  ok('  …with a file attached earlier in the thread: filing', intent.readFiling(m, 0, true).filing === true);
  const r = g(m, { hadFiles: true });
  ok('  …and the gate offers the filing tools', r.files === true && !r.filesHelp, brief(r));
  ok('  …only to a console that claims \'files\', in the user\'s own thread', !g(m, { hadFiles: true, renders: CONSOLE.filter(x => x !== 'files') }).files
    && !g(m, { hadFiles: true, threadOwned: false }).files && !g(m, { hadFiles: true, shared: true }).files);
  ok('"put it in the Office folder" with a file earlier: filing; with none: not', intent.readFiling('put it in the Office folder', 0, true).filing
    && !intent.readFiling('put it in the Office folder', 0, false).filing);
  ok('"attach it" with a file earlier: filing (attach needs no place); with none: not', intent.readFiling('attach it', 0, true).filing && !intent.readFiling('attach it', 0).filing);
  ok('a help question stays reading with files earlier ("what did I attach earlier?")', !intent.readFiling('what did I attach earlier?', 0, true).filing);
  ok('the library as the place stays not filing with files earlier ("save this to my library")', !intent.readFiling('save this to my library', 0, true).filing);
  // Review (docs8 A): a file attached earlier makes a request to file it
  // count, never a question about uploads or "upload" used as a noun.
  for (const m of ['Where did I upload it?', 'I want to know which files I upload most', 'Mathis, did you file it in Permits already?',
    'Remember I attach receipts every week, right?', 'Before you answer, who do I usually attach these to?',
    'put it in context: how much did we spend on the order?', 'read my upload and tell me the total tons', 'where did my upload go?',
    'thanks for reading the upload', 'the upload has the wrong date']) {
    const x = g(m, { hadFiles: true });
    ok(`"${m}" with a file earlier: not filing, no filing tool`, !x.files && !intent.readFiling(m, 0, true).filing, brief(x));
  }
  for (const m of ['ok, attach it to PO-0120', 'Mathis, file it in Permits', 'can you please put that in Permits?', 'read this and upload it to documents',
    'could you attach it to PO-0120 for me?']) {
    const x = g(m, { hadFiles: true });
    ok(`"${m}" with a file earlier: a request to file it, the filing tools`, x.files === true && !x.filesHelp, brief(x));
  }
}

// ── 4. As before ────────────────────────────────────────────────────────────
section('4. What stays as it was');
for (const [label, fn] of Object.entries(checks)) {
  const bad = fn(g);
  ok(label, bad === null, bad);
}
{
  const h = g('how do I upload a file to documents?');
  ok('T(A)-7 "how do I upload a file to documents?": help, no tool, and filing words asked about (the line is said)',
    h.intent.help === true && !h.offer && !h.files && h.filesAsked === true && !h.filesHelp, brief(h));
  for (const m of ['what documents does Job 1001 have?', 'show me the files on PO-0120']) {
    for (const fc of [0, 1]) {
      const r = g(m, { fileCount: fc });
      ok(`T(A)-8 "${m}" (${fc} file): no card tool`, !r.offer && !r.files && !r.filesHelp && !r.makeHelp, brief(r));
    }
  }
  for (const m of ['add this invoice to PO-0120', 'enter this invoice on PO-0120']) {
    const r = g(m);
    ok(`"${m}", no file: the PO tools, no files help (an invoice is a record)`, r.po && r.offer && !r.filesHelp && !r.makeHelp, brief(r));
  }
  const dl = g('can you add a deadline for the file review on Job 1001');
  ok('files help never takes a family\'s tools away ("can you add a deadline for the file review")', dl.offer && dl.families.includes('deadline'), brief(dl));
  const lib = g('can you attach everything in my Receipts folder to PO-0120');
  ok('a library folder named as the source is a named file: no files help', !lib.filesHelp, brief(lib));
  const fname = g('can you attach invoice-1001.pdf to PO-0120');
  ok('a file name with its type is a named file: no files help (as at ref, no tool with nothing attached)', !fname.filesHelp && !fname.offer, brief(fname));
  ok('  …and with the file on the turn: the filing tools', g('can you attach invoice-1001.pdf to PO-0120', { fileCount: 1 }).files === true);
  const quoted = g('can you attach "Maple Park quote" to PO-0120');
  ok('a quoted title is a named file: no files help', !quoted.filesHelp, brief(quoted));
  const generic = g('can you attach the new file to PO-0120');
  ok('"the new file" names no file: files help', generic.filesHelp === true && !generic.files, brief(generic));
  // Review (docs8 A): more ways of naming a library file keep the filing
  // tools they had at ref (the tools find a library file by its title).
  for (const m of ['can you attach the Gravel Spec document to PO-0120?', 'can you attach Acme\'s quote to PO-0120?', 'can you attach Acme\u2019s quote to PO-0120?',
    'can you attach the quote from Acme to PO-0120?', 'could you put the Maple Park site photos in Permits?']) {
    const x = g(m);
    ok(`"${m}", no file: a named file, the filing tools as at ref`, x.files === true && !x.filesHelp, brief(x));
  }
  for (const m of ['can you attach the quote from the supplier to PO-0120?', 'can you attach yesterday\'s quote to PO-0120?', 'can you attach the photo from earlier to PO-0120?']) {
    const x = g(m);
    ok(`"${m}", no file: names no file, files help`, x.filesHelp === true && !x.files, brief(x));
  }
  // A PO change typed beside a file asked to be made keeps the PO gate (the
  // line still says the file cannot be made).
  for (const m of ['approve PO-0120 and save it as a PDF', 'change PO-0120 status to approved and export it to Excel']) {
    for (const fc of [0, 1]) {
      const x = g(m, { fileCount: fc });
      ok(`"${m}" (${fc} file): the PO tools, and make help for the line`, x.offer && x.po && x.makeHelp === true, brief(x));
    }
  }
}

// ── 5. The line by login ────────────────────────────────────────────────────
section('5. Where this login can file, from its own policies');
const A = (roles, extra) => Object.assign({ userId: 42, username: 'demo', companyCode: 'DEMOCO', role: 'level1', divisionRoles: roles,
  allowedDivisions: [], isPlatformAdmin: false }, extra || {});
const OTHERS = /Paving|Quarry|Kiewit|Pinetree|Mansio|Dust|Trucking|Intercompany|General list/;
const lineOf = (authz, o) => (typeof askApi.filesLine === 'function' ? askApi.filesLine(authz, Object.assign({ files: true }, o || {})) : null);
{
  const l2 = lineOf(A({ turf: 'level2' }));
  const t = (l2 || []).join('\n');
  ok('T(A)-5 L2 Turf: "FILES THIS LOGIN CAN FILE" with Turf orders and deliveries, and Turf Documents', Boolean(l2)
    && /FILES THIS LOGIN CAN FILE: onto purchase orders and their deliveries \(the order's paperclip\) in Turf Management; into a job's Documents \(its folders, or General \/ Non-Job\) in Turf Management\./.test(t), t);
  ok('  …the library\'s own words for who it can share with, up to level 1 and up', /their Mathis library as Only me, and they can share it from the library with Turf Management \(everyone there, sales included \/ level 1 and up\)\./.test(t), t);
  ok('  …and names no division it does not hold', Boolean(l2) && !OTHERS.test(t), t);
  ok('  no earlier-files line without files earlier, and no make line without make words', Boolean(l2) && !/earlier in this conversation/.test(t) && !/make a file|could make files|Files are made/.test(t), t);
  const q = (lineOf(A({ quarry: 'level2' })) || []).join('\n');
  ok('T(A)-5 L2 Quarry: Quarry orders and deliveries, and no Documents', /onto purchase orders and their deliveries \(the order's paperclip\) in Quarry\. No Documents for Quarry: orders and deliveries only\./.test(q)
    && !/into a job's Documents/.test(q) && !/Turf/.test(q), q);
  for (const [who, roles] of [['L1 Turf', { turf: 'level1' }], ['Turf sales', { turf: 'sales' }]]) {
    const x = (lineOf(A(roles)) || []).join('\n');
    ok(`T(A)-5 ${who}: the "cannot add files" line, and no place to file`, /This login cannot put files on purchase orders or in Documents/.test(x)
      && !/FILES THIS LOGIN CAN FILE/.test(x) && !/earlier in this conversation/.test(lineOf(A(roles), { hadFiles: true }).join('\n')), x);
  }
  const sales = (lineOf(A({ turf: 'sales' })) || []).join('\n');
  ok('  …a sales login shares only with everyone there, sales included', /Turf Management \(everyone there, sales included\)\./.test(sales) && !/level 1 and up/.test(sales), sales);
  const field = lineOf(A({ timesheet: 'level1', fuel: 'level1' }));
  const ft = (field || []).join('\n');
  ok('T(A)-5 a field-only login: "no Mathis library", and never a line saying it can attach or file', ft === 'This login has no Mathis library, so files cannot be attached here.', ft);
  const panel = (lineOf(A({ turf: 'level2' }), { panel: true }) || []).join('\n');
  ok('T(A)-5 the panel: files are filed from the Mathis console, with where this login can file there', /^This is the Mathis panel, which files nothing: files are put on orders and deliveries or in a job's Documents from the Mathis console \(the Mathis page\)/.test(panel)
    && /From the console this login can file onto purchase orders/.test(panel) && !/FILES THIS LOGIN CAN FILE/.test(panel), panel);
  const old = (lineOf(A({ turf: 'level2' }), { files: false }) || []).join('\n');
  ok('a console from before filing (claims \'action\', not \'files\'): told this copy cannot file, never the places', /This copy of the Mathis page is from before files could be filed here/.test(old) && !/FILES THIS LOGIN/.test(old), old);
  const earlier = (lineOf(A({ turf: 'level2' }), { hadFiles: true, attached: 0 }) || []).join('\n');
  ok('files attached earlier and none now: "can still be filed (name them as earlier)"', /Files attached earlier in this conversation can still be filed \(name them as earlier\)\./.test(earlier), earlier);
  ok('  …not when a file is on this question', !/earlier in this conversation/.test((lineOf(A({ turf: 'level2' }), { hadFiles: true, attached: 1 }) || []).join('\n')));
  // docs8 F1: make words where no file can be made, by widget and login.
  const MK_OLD = 'This copy of the Mathis page is from before Mathis could make files here, so it cannot make one. Reloading the page lets them ask for a PDF, Excel, Word or CSV file. Until then you can write the text in your answer, and a table drawn under your answer (when they ask to see the rows) can be copied as CSV.';
  const MK_PANEL = 'Files are made in the Mathis console (the Mathis page), where the file comes as a card to preview, download or save. Here you can write the text in your answer.';
  const MK_NOLIB = 'This login has no Mathis library, so you cannot make a file (a PDF, Excel, Word or CSV file) here. You can write the text in your answer.';
  const mk = lineOf(A({ turf: 'level2' }), { makeHelp: true }) || [];
  ok('T(F)-help an old console (no \'make\' claim), make words: told a reload lets them ask for a PDF, Excel, Word or CSV file', mk.includes(MK_OLD)
    && !mk.includes(MK_PANEL) && !mk.some(l => /in this build/.test(l)), mk);
  const mkPanel = lineOf(A({ turf: 'level2' }), { panel: true, makeHelp: true }) || [];
  ok('T(F)-help the panel, make words: files are made in the Mathis console, as a card to preview, download or save', mkPanel.includes(MK_PANEL)
    && !mkPanel.includes(MK_OLD), mkPanel);
  const mkCan = lineOf(A({ turf: 'level2' }), { make: true, places: true }) || [];
  ok('T(F)-help a console that claims \'make\', make words, a login with a library: no make line at all', mkCan.length > 0
    && !mkCan.some(l => /make a file|could make files|Files are made|make one/.test(l)), mkCan);
  const fieldMake = A({ timesheet: 'level1', fuel: 'level1' });
  const mkNoLib = lineOf(fieldMake, { make: true, places: true }) || [];
  ok('T(F)-help a console that claims \'make\', a login with no library: told it cannot make a file here', mkNoLib.includes(MK_NOLIB)
    && !mkNoLib.includes(MK_OLD) && !mkNoLib.includes(MK_PANEL), mkNoLib);
  ok('  …and the same login on an old console or the panel: no library, never a reload or the console',
    [lineOf(fieldMake, { makeHelp: true }), lineOf(fieldMake, { panel: true, makeHelp: true })].every(x => (x || []).includes(MK_NOLIB)
      && !(x || []).includes(MK_OLD) && !(x || []).includes(MK_PANEL)));
  ok('  the old line ("in this build") is gone', !/in this build/.test(fs.readFileSync(root('api/ai/mathis.js'), 'utf8')));
  const buyer = (lineOf(A({ purchase_orders: 'level2' })) || []).join('\n');
  ok('central purchasing: orders and deliveries on the lists purchasing reaches, the General list included, and no Documents',
    /onto purchase orders and their deliveries \(the order's paperclip\) in Turf Management, Paving, Kiewit Pinetree, Kiewit Mansio, Quarry and the General list\./.test(buyer)
      && /No Documents for .*the General list: orders and deliveries only\./.test(buyer) && !/into a job's Documents/.test(buyer), buyer);
  const adm = (lineOf(A({ turf: 'admin', paving: 'level1' }, { role: 'admin' })) || []).join('\n');
  ok('a company admin: Turf Documents, no Paving filing at level 1, and the company as a library target', /in Turf Management; into a job's Documents \(its folders, or General \/ Non-Job\) in Turf Management\./.test(adm)
    && /everyone in the company \(everyone there, sales included \/ level 1 and up \/ level 3 and admins only\)/.test(adm) && /Paving \(everyone there, sales included \/ level 1 and up\)/.test(adm), adm);
  const none = lineOf(A({}), {});
  ok('a login with no division: no library', (none || []).join('\n') === 'This login has no Mathis library, so files cannot be attached here.', none);
}

// ── 6. The cached words ─────────────────────────────────────────────────────
section('6. The cached CHANGES words');
{
  const S = askApi.SYSTEM;
  const changes = (S.match(/\nCHANGES\n[\s\S]*?\n\nHOW TO ANSWER\n/) || [''])[0];
  ok('CHANGES says how a file is attached: the paperclip, a paste or a drop uploads it to the user\'s own library, private, and attaches it',
    changes.includes('Files: the paperclip, a paste or a drop on the question box uploads a file to the user\'s own library, private to them, and attaches it to the question.'), changes.slice(-1600));
  ok('  …never to say it cannot upload, unless a line from this server says this login cannot',
    changes.includes('Never say you cannot upload or attach files, unless a line from this server says this login cannot: say how to attach a file and where it can go.'));
  ok('  …and the closing sentence keeps "never describe a change as made", then the files clause',
    changes.includes('Where none is offered you cannot change anything on this turn: say so plainly, and never describe a change as made. For files, say how to attach one and where it can go instead.'));
  ok('  plain text: no backtick, no ${', changes.length > 0 && !/`|\$\{/.test(changes));
  const NAMES = [/\bTurf\b/i, /\bPaving\b/i, /Pinetree|Kiewit/i, /Mansio/i, /\bQuarry\b/i, /Dust Control/i, /Intercompany/i, /\btrucking\b/i];
  ok('  the cached prompt still names no division', !NAMES.some(re => re.test(S)), NAMES.filter(re => re.test(S)).map(String));
}

// ── 7. The filing tools' words ──────────────────────────────────────────────
section('7. The filing tools\' descriptions');
for (const name of ['propose_attach_to_purchase_order', 'propose_file_to_documents']) {
  const t = registry.BY_NAME.get(name);
  const d = t ? t.description : '';
  ok(`${name}: files the user attached (now or earlier in this conversation) or library files they can read`,
    d.includes('files the user attached (now or earlier in this conversation) or library files they can read') && !/files the user gave you/.test(d), d);
  ok('  …and not called with no file: say how to attach one', d.includes('If no file is attached or named, do not call this: say how to attach one (paperclip, paste or drop).'), d);
}

// ── 8. Deliberate breaks ────────────────────────────────────────────────────
// Each guard above is run against a copy of intent.js with one rule broken;
// the guard must fail on it.
section('8. Each guard fails on a deliberate break');
function compiled(file, source) {
  const m = new Module(file, null);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(source, file);
  return m.exports;
}
const INTENT = root('api/lib/mathis-actions/intent.js');
const intentSrc = fs.readFileSync(INTENT, 'utf8');
const breakIntent = (from, to) => {
  if (intentSrc.split(from).length !== 2) return null;
  return compiled(INTENT.replace(/\.js$/, '.broken.js'), intentSrc.replace(from, () => to));
};
const BREAKS = [
  ['files help on every capability question', 'T(A)-6 a question that names a file keeps the filing tools',
    'if (!t || !CAPABILITY_RE.test(t) || fileNamed(t)) return false;', 'if (!t || !CAPABILITY_RE.test(t)) return false; return true;'],
  ['the doc family narrowed by every verb (make help on any change verb)', 'T(A)-9 the doc family keeps its own words',
    '&& (MAKE_FILE_RE.test(t) || MAKE_AS_RE.test(t));', '&& (VERB_RE.test(t) || MAKE_AS_RE.test(t));'],
  ['a file asked to be made and filed: an earlier file filed for "it"', 'docs9 F1: a file asked to be made and filed, with a file earlier, is filed only when the filing words name one',
    ' && !madeNotNamed;', ';'],
  ['a file asked to be made and filed: a named file never filed', 'docs9 F1: a file asked to be made and filed, with a file earlier, is filed only when the filing words name one',
    'return Boolean(v) && fileNamed(', 'return false && fileNamed('],
  ['make help on a bare "list" or "report" object', 'T(A)-11 bare "list" or "report" is not a file format: the PO tools, as before',
    '(?:documents?|docs?|files?|pdfs?|spreadsheets?|excel|csv|letters?|rfqs?|memos?|word', '(?:lists?|reports?|documents?|docs?|files?|pdfs?|spreadsheets?|excel|csv|letters?|rfqs?|memos?|word'],
  ['make help whatever other family is named', 'T(A)-11 every other family keeps its make words, and "make a document folder" keeps the doc family',
    "return !Object.keys(FAMILY_NOUNS).some(f => f !== 'doc' && familyNamed(f, g0, records));", 'return true;'],
  ['make help whatever other family is named (a format beside its nouns)', 'T(A)-11 a format beside another family\'s nouns is not make help',
    "return !Object.keys(FAMILY_NOUNS).some(f => f !== 'doc' && familyNamed(f, g0, records));", 'return true;'],
  ['"PO" read as a file format', 'T(A)-make "make a PO ..." keeps the PO tools',
    '(?:documents?|docs?|files?|pdfs?|spreadsheets?|excel|csv|letters?|rfqs?|memos?|word', '(?:po|documents?|docs?|files?|pdfs?|spreadsheets?|excel|csv|letters?|rfqs?|memos?|word'],
  ['"do you" dropped from the capability words', '"do you ..." is a capability question too',
    '|\\bis\\s+it\\s+possible\\b|\\bdo\\s+you\\b/i;', '|\\bis\\s+it\\s+possible\\b/i;'],
  ['"attached" read as a name', '"the attached PDF" names no file',
    "'same', 'other', 'attached', 'uploaded',", "'same', 'other', 'uploaded',"],
  ['the folder exception dropped ("make a document folder")', 'T(A)-11 every other family keeps its make words, and "make a document folder" keeps the doc family',
    '\\b(?!\\s+folders?\\b)/i;', '\\b/i;'],
];
for (const [what, guard, from, to] of BREAKS) {
  const broken = breakIntent(from, to);
  ok(`break "${what}": the guard "${guard}" fails on it`, Boolean(broken) && checks[guard](gateWith(broken)) !== null,
    broken ? 'the guard still passed' : 'the code to break was not found once');
}
{
  // The field-only line: with the library check gone, a field login would be told it can attach.
  const src = fs.readFileSync(root('api/ai/mathis.js'), 'utf8');
  const from = "if (!library_.hasLibrary(authz)) out.push(FILES_NO_LIBRARY);";
  let broken = null;
  if (src.split(from).length === 2) {
    try { broken = compiled(root('api/ai/mathis.broken.js'), src.replace(from, () => 'if (false) out.push(FILES_NO_LIBRARY);')); } catch (e) { broken = null; }
  }
  const ft = broken && broken.filesLine ? broken.filesLine(A({ timesheet: 'level1', fuel: 'level1' }), { files: true }).join('\n') : null;
  ok('break "the library check skipped": the field-only guard fails on it', ft !== null && ft !== 'This login has no Mathis library, so files cannot be attached here.', ft);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
