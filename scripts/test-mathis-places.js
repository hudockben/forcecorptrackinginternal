#!/usr/bin/env node
'use strict';
/**
 * docs8 B: more places for a chat file (the library's folders, the Safety
 * Center, the report logo): the parts that need no database.
 *
 * Run: node scripts/test-mathis-places.js
 *
 * Covers: the gate's place words, only for a console that claims 'places'
 * (the filing TABLE again with the claim; "post", "Safety Center", "logo"
 * and "library" as a destination, never as a source); the claim itself and
 * the tools it unlocks, each by its own page's gate; the two row tools never
 * offered by family words or an open question; the library's levels (a level
 * that is not a library level is asked, never mapped); the week of a Safety
 * Center post; the old-console cap of each kind; the policy sentences; the
 * card allow-lists by tier; and the widget and chat handler sides of the
 * claim, read from their source. The review (FI) parts: "post" as a noun,
 * the logo only as the place, keep/drop/move with a place, questions about
 * the places getting the files line, make help with nothing to file, the
 * reload line for a console without the claim, the week named by "week
 * of", a name never a level, the level question's words, and the Safety
 * Center's announce. docs9: a file asked to be made and put in a place,
 * with a file earlier in the thread, opens no place tool for "it" (F1);
 * "make the file our report logo" is the logo, never make help (F2).
 */

const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-secret';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://stub/neondb';

const actions = require(path.join(ROOT, 'api/lib/mathis-actions'));
const mctx    = require(path.join(ROOT, 'api/lib/mathis-context.js'));
const tools_  = require(path.join(ROOT, 'api/lib/mathis-tools.js'));
const share   = require(path.join(ROOT, 'api/lib/mathis-share.js'));
const { intent, registry, policy, execute } = actions;
const preview = require(path.join(ROOT, 'api/lib/mathis-actions/preview.js'));

let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined ? '  — ' + JSON.stringify(d).slice(0, 600) : '')); }
};
const section = t => console.log('\n' + t);
// A part that is not there yet (the code before this change) fails its check rather than stopping the run.
const T = (f, d) => { try { return f(); } catch (e) { return d === undefined ? `threw: ${e.message}` : d; } };
const authzOf = (roles, extra) => mctx.authzFrom(Object.assign({ userId: 7, username: 'sam.t', companyCode: 'PLACESCO', role: 'level1', divisionRoles: roles }, extra || {}));
const lib = () => require(path.join(ROOT, 'api/lib/mathis-actions/kinds/library.js'));
const files = () => require(path.join(ROOT, 'api/lib/mathis-actions/files.js'));

const CONSOLE = ['query', 'library', 'open', 'action'];
const FILES = CONSOLE.concat(['files']);
const PLACES = FILES.concat(['multi', 'places']);
const gate = (message, fileCount, o) => intent.gate(Object.assign({ message, renders: PLACES, threadOwned: true, shared: false, needs: null, fileCount }, o || {}));
const oldGate = (message, fileCount, o) => gate(message, fileCount, Object.assign({ renders: FILES }, o || {}));
const kindsOf = g => (Array.isArray(g.placeKinds) ? g.placeKinds : []);

(() => {
  section('T(B)-places-table: the filing TABLE again, for a console that claims \'places\'');
  // [message, files on the turn, filing at ref, with 'places': filing, and the library tool?]
  const TABLE = [
    ['attach this to PO-0120', 1, true, true, false],
    ["file these photos in Riverside Complex's Photos", 0, true, true, false],
    ['attach it', 1, true, true, false],
    ['attach it', 0, false, false, false],
    ['put the receipt on the 12/3 delivery', 1, true, true, false],
    ['how do I attach a file to a PO?', 0, false, false, false],
    ['summarize this file', 1, false, false, false],
    ['what file did I send?', 0, false, false, false],
    ['can you read this file', 1, false, false, false],
    ['save this to my library', 1, false, true, true],
    ['save PO-0120', 0, false, false, false],
    ['add the delivery and attach the receipt to PO-0120', 1, true, true, false],
    ['summarize this', 1, false, false, false],
    ['upload these to the General Office folder', 2, true, true, false],
    // "my library" before the destination is the source: still a job's Documents.
    ['put my library photos in the Riverside Complex Photos folder', 0, true, true, false],
    ['which file is on PO-0120?', 0, false, false, false],
    ['save the attachment to my library folder', 1, false, true, true],
  ];
  for (const [m, n, atRef, withPlaces, libTool] of TABLE) {
    const g0 = oldGate(m, n);
    ok(`without 'places' as at ref: "${m}" (${n}): ${atRef ? 'file tools' : 'none'}`, g0.files === atRef && !g0.places, g0);
    const g = gate(m, n);
    ok(`with 'places': "${m}" (${n}): ${withPlaces ? 'filing' : 'none'}${libTool ? ', the library tool' : ''}`,
      Boolean(g.files) === withPlaces && kindsOf(g).includes('library.file') === libTool, g);
  }

  section('T(B)-old-words: every B word counts only with the claim');
  ok('"post this to PO-0120" with a file is not filing without \'places\' (as at ref)', !oldGate('post this to PO-0120', 1).files, oldGate('post this to PO-0120', 1));
  ok('  and is with it ("post" a filing verb)', gate('post this to PO-0120', 1).files, gate('post this to PO-0120', 1));
  for (const m of ['use this as our report logo', 'post this PDF to the Safety Center', 'put this in my library, in the Specs folder, shared with Paving level 2']) {
    const g0 = oldGate(m, 1);
    ok(`"${m}" without 'places': nothing offered`, !g0.files && !g0.places && !kindsOf(g0).length, g0);
  }
  ok('"use this as our report logo" with \'places\': the logo only', JSON.stringify(kindsOf(gate('use this as our report logo', 1))) === '["branding.logo"]',
    gate('use this as our report logo', 1));
  ok('"post this PDF to the Safety Center for the week of 1/4": the Safety Center only',
    JSON.stringify(kindsOf(gate('post this PDF to the Safety Center for the week of 1/4', 1))) === '["safety.document.post"]',
    gate('post this PDF to the Safety Center for the week of 1/4', 1));
  ok('"put this in my library, in the Specs folder, shared with Paving level 2": the library',
    kindsOf(gate('put this in my library, in the Specs folder, shared with Paving level 2', 1)).includes('library.file'));
  ok('"put this in my Specs folder": a job\'s Documents and the library both (the builder asks or picks by the words)',
    gate('put this in my Specs folder', 1).files && kindsOf(gate('put this in my Specs folder', 1)).includes('library.file'));
  ok('a logo or library word with no file and no file word is not filing', !gate('what is our report logo?', 0).places && !gate('what is in my library?', 0).places,
    [gate('what is our report logo?', 0), gate('what is in my library?', 0)]);
  ok('a shared conversation is never offered a place', !gate('use this as our report logo', 1, { shared: true }).places);

  section('An open question of a place reopens its tool only for a console that claims \'places\' (B-16)');
  const openLib = { kind: 'library.file', card: { needs: { field: 'level', choices: [{ label: 'level 1 and up', value: 'level 1 and up' }] } } };
  const a1 = gate('level 1 and up', 0, { needs: openLib });
  ok('with \'places\': the library tool, and no change tools', a1.places && JSON.stringify(kindsOf(a1)) === '["library.file"]' && !a1.offer, a1);
  const a0 = oldGate('level 1 and up', 0, { needs: openLib });
  ok('without: nothing reopens', !a0.places && !a0.offer && !a0.files, a0);
  const openLogo = { kind: 'branding.logo', card: { needs: { field: 'file', choices: [] } } };
  ok('the logo\'s question likewise', JSON.stringify(kindsOf(gate('the first one', 0, { needs: openLogo }))) === '["branding.logo"]'
    && !oldGate('the first one', 0, { needs: openLogo }).offer && !oldGate('the first one', 0, { needs: openLogo }).places);
  const openSafety = { kind: 'safety.document.post', card: { needs: { field: 'week', choices: [] } } };
  const s1 = gate('Week of Dec 21, 2026', 0, { needs: openSafety });
  ok('the Safety Center\'s question reopens its tool with \'places\'', s1.places && kindsOf(s1).includes('safety.document.post'), s1);

  section('The \'places\' claim and the tools it unlocks');
  ok('RENDER_CAPS holds it, and rendersFrom keeps it', tools_.RENDER_CAPS.includes('places') && tools_.rendersFrom(PLACES).includes('places'));
  for (const n of ['propose_library_filing', 'propose_safety_document', 'propose_branding_logo']) {
    ok(`${n}: needs the claim (not 'action' or 'files')`, T(() => tools_.needsUnclaimedRender(n, FILES.concat(['multi'])) && !tools_.needsUnclaimedRender(n, PLACES), false));
    ok(`  in BY_NAME (an action tool that declares its keys), never in TOOL_KEYS`, registry.BY_NAME.has(n) && T(() => registry.isActionTool(n) && share.declares(n), false)
      && !Object.prototype.hasOwnProperty.call(share.TOOL_KEYS, n));
  }
  ok('the older tools keep their claims', !tools_.needsUnclaimedRender('propose_file_to_documents', FILES) && !tools_.needsUnclaimedRender('propose_branding_change', CONSOLE));
  const names = (a, o) => T(() => registry.placeToolsFor(a, o).map(t => t.name).sort().join());
  ok('a Paving level 3: the library only', names(authzOf({ paving: 'level3' })) === 'propose_library_filing', names(authzOf({ paving: 'level3' })));
  ok('a safety supervisor: the library and the Safety Center', names(authzOf({ turf: 'level2', safety: 'level3' })) === 'propose_library_filing,propose_safety_document',
    names(authzOf({ turf: 'level2', safety: 'level3' })));
  ok('a Turf level 3 with no safety grant: no Safety Center', !names(authzOf({ turf: 'level3' })).includes('safety'), names(authzOf({ turf: 'level3' })));
  ok('the Safety Center\'s "Read & sign" level: no Safety Center', !names(authzOf({ turf: 'level2', safety: 'level1' })).includes('safety'));
  ok('a company admin: the library and the logo', names(authzOf({ turf: 'admin' }, { role: 'admin' })).split(',').includes('propose_branding_logo'),
    names(authzOf({ turf: 'admin' }, { role: 'admin' })));
  ok('a division admin who is not a company admin: no logo', !names(authzOf({ turf: 'admin', paving: 'admin' })).includes('logo'), names(authzOf({ turf: 'admin', paving: 'admin' })));
  ok('a field-only login (no library): none', names(authzOf({ timesheet: 'level1' })) === '', names(authzOf({ timesheet: 'level1' })));
  ok('the place words narrow them', names(authzOf({ turf: 'admin' }, { role: 'admin' }), { kinds: ['branding.logo'] }) === 'propose_branding_logo');
  const allFam = { families: ['places', 'report', 'safety'], kinds: ['library.file', 'branding.logo', 'branding.edit'], del: true, multi: true };
  const byFamily = T(() => registry.toolsFor(authzOf({ turf: 'admin' }, { role: 'admin' }), allFam).map(t => t.name), []);
  ok('the two row tools are never offered by family words or an open question (rowToolsFor)', !byFamily.includes('propose_library_filing')
    && !byFamily.includes('propose_branding_logo') && byFamily.includes('propose_branding_change'), byFamily);
  ok('nor among the file tools', !registry.fileToolsFor(authzOf({ turf: 'admin', safety: 'admin' }, { role: 'admin' })).some(t => /library_filing|safety_document|branding_logo/.test(t.name)));
  const libTool = T(() => registry.placeToolsFor(authzOf({ paving: 'level3' }))[0], null);
  ok('the library tool takes one file (no library folder of files), a folder, who and a level', libTool
    && JSON.stringify(Object.keys(libTool.input_schema.properties)) === '["file","folder","who","division","level"]'
    && !libTool.input_schema.properties.file.properties.library_folder, libTool && libTool.input_schema);

  section('The library\'s levels (B-12): three tiers; any other level is asked');
  const L = m => T(() => lib().levelOf(m));
  ok('"level 1" and "level 1 and up": basic', L('level 1') === 'basic' && L('level 1 and up') === 'basic');
  ok('"level 3", "level 3 and admins only", "admins": full', L('level 3') === 'full' && L('level 3 and admins only') === 'full' && L('admins') === 'full');
  ok('"everyone", "sales", "everyone there, sales included": sales', L('everyone') === 'sales' && L('sales') === 'sales' && L('everyone there, sales included') === 'sales');
  ok('"level 2" (and "Paving level 2"): asked, never mapped', L('level 2') === 'ask' && L('shared with Paving level 2') === 'ask');
  ok('no level said: none', L('') === null && L('my Specs folder') === null);
  ok('"everyone at level 2" is asked, never read as everyone; mixed words take the narrower level', L('everyone at level 2') === 'ask'
    && L('everyone at level 3') === 'full' && L('Everyone in Paving, level 1 and up') === 'basic', [L('everyone at level 2'), L('everyone at level 3')]);

  section('The week of a Safety Center post');
  const W = (m, today) => T(() => files().weekFrom(m, today));
  ok('"the week of 1/4" in late December: the Monday of the nearest 1/4 (2027-01-04)', W('for the week of 1/4', '2026-12-23') === '2027-01-04', W('for the week of 1/4', '2026-12-23'));
  ok('"this week" and "next week"', W('this week', '2026-12-23') === '2026-12-21' && W('next week', '2026-12-23') === '2026-12-28');
  ok('a pressed button: "Week of Dec 21, 2026"', W('Week of Dec 21, 2026', '2026-12-23') === '2026-12-21');
  ok('a date mid-week is its Monday; a date that is not one is nothing', W('12/24/2026', '2026-12-23') === '2026-12-21' && W('2/30', '2026-12-23') === null && W('soon', '2026-12-23') === null);

  section('The old console (T8): a card of each kind needs the claim that draws it');
  const NC = execute.NEEDS_CAP;
  ok('library.file, safety.document.post and branding.logo need \'places\'', Boolean(NC) && ['library.file', 'safety.document.post', 'branding.logo'].every(k => NC[k] === 'places'), NC);
  ok('the file cards and their take-backs still need \'files\'', Boolean(NC) && ['po.attach', 'po.delivery.attach', 'docs.file', 'po.attach.unlink', 'docs.trash'].every(k => NC[k] === 'files'));
  ok('every other kind needs nothing new', Boolean(NC) && !NC['branding.edit'] && !NC['safety.document.archive'] && !NC['po.create']);
  ok('the out-of-date sentence for a place says to reload', /out of date: reload the page, then try again/.test(execute.OLD_PLACES), execute.OLD_PLACES);

  section('The policy (T1): the pages\' own sentences');
  const sup = authzOf({ turf: 'level2', safety: 'level3' });
  const FA = (a, k, d) => T(() => policy.fileAllowed(a, k, d), {});
  ok('a safety supervisor may post', FA(sup, 'safety.document.post', 'safety').ok === true);
  ok('a Turf level 3 with no safety grant: the handler\'s sentence', FA(authzOf({ turf: 'level3' }), 'safety.document.post', 'safety').reason
    === 'Only a safety supervisor can post a document', FA(authzOf({ turf: 'level3' }), 'safety.document.post', 'safety'));
  ok('the post is the Safety Center\'s only', FA(sup, 'safety.document.post', 'turf').ok === false);
  const reports = require(path.join(ROOT, 'api/lib/mathis-actions/kinds/reports.js'));
  const BP = (a) => T(() => reports.brandingPolicy(a, 'company'), {});
  ok('the logo: a division admin is refused in the page\'s words', BP(authzOf({ turf: 'admin' })).reason
    === 'Only a company admin can change the report branding.');
  ok('  a company admin (role admin) and a platform admin may', BP(authzOf({ turf: 'admin' }, { role: 'admin' })).ok === true
    && BP(authzOf(null, { isPlatformAdmin: true })).ok === true);
  ok('library.file: any login with a library may ask; none without', T(() => lib().libraryPolicy(authzOf({ turf: 'sales' }), 'library').ok
    && !lib().libraryPolicy(authzOf({ timesheet: 'level1' }), 'library').ok, false));

  section('The cards by tier (T2): no money anywhere, and only these fields');
  const F = registry.CARD_FIELDS;
  const sameEvery = T(() => ['sales', 'level1', 'level2', 'level3', 'admin', 'platform'].every(t => JSON.stringify(F['library.file'][t]) === JSON.stringify(F['library.file'].sales)), false);
  ok('library.file: every tier the same (file, folder, who; afterwards)', sameEvery && T(() => JSON.stringify(F['library.file'].sales.rows), '') === '["file","folder","who"]', F['library.file']);
  ok('safety.document.post: the file rows and its week, to level 3, admin and platform only', T(() => ['level3', 'admin', 'platform'].every(t => F['safety.document.post'][t].rows.includes('week'))
    && ['sales', 'level1', 'level2'].every(t => !F['safety.document.post'][t].rows.length), false), F['safety.document.post']);
  ok('branding.logo: company admin and platform only', T(() => ['admin', 'platform'].every(t => F['branding.logo'][t].rows.includes('logo'))
    && ['sales', 'level1', 'level2', 'level3'].every(t => !F['branding.logo'][t].rows.length), false), F['branding.logo']);
  ok('a Safety Center post is read at the Safety Center\'s level (a supervisor), not a division\'s', T(() => preview.cardAllow({ kind: 'safety.document.post', division: 'safety' }, sup).tier === 'level3'
    && preview.cardAllow({ kind: 'safety.document.post', division: 'safety' }, authzOf({ turf: 'admin' })).tier === 'none', false));
  ok('no field of the three is a money field', Boolean(F['library.file'] && F['safety.document.post'] && F['branding.logo'])
    && !/cost|price|amount|rate|total|budget|dollar/i.test(JSON.stringify([F['library.file'], F['safety.document.post'], F['branding.logo']])));

  section('The two sides of the claim, read from their source');
  const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
  // Lane G's 'po-file' may follow it in both lists.
  ok('the console claims \'places\' in its renders', /if \(inConsole\(\)\) return RENDERS\.concat\(\[[^\]]*'places'(?:, '[a-z-]+')*\]\)/.test(widget));
  ok('  and in the caps it sends with Confirm, Cancel and Undo', /payload\.caps = inConsole\(\) \? \['files', 'multi', 'places'(?:, '[a-z-]+')*\] : \['multi'\]/.test(widget));
  ok('  and draws a Safety Center post as a file card', /var FILING = \{[^}]*'safety\.document\.post': true/.test(widget));
  ok('the floating panel claims neither', !/canAct\(\) \? RENDERS\.concat\(\[[^\]]*'places'/.test(widget));
  const api = fs.readFileSync(path.join(ROOT, 'api/ai/mathis.js'), 'utf8');
  ok('the chat handler offers the place tools only on the gate\'s place words, outside the panel', /actionGate\.places && turnId && !panelTurn\s*\? actions_\.registry\.placeToolsFor\(authz, \{ kinds: actionGate\.placeKinds \}\)/.test(api));
  ok('  and tells the builders the console draws their cards', /places: renders\.includes\('places'\)/.test(api));
  const changes = (api.match(/\nCHANGES\n[\s\S]*?\n\nHOW TO ANSWER\n/) || [''])[0];
  // The only things put into the paragraph are the job-kind clauses
  // (PR4_CHANGES: fixed words for each registered family), 7B-0's line on the
  // tracking lines no card changes yet (PAGE_ONLY_LINES: fixed words) and
  // 7B-3's Sales Tracking clause (SALES_LINES_CHANGE: fixed words, once its
  // kind is registered), so no division can be; the paragraph the model is
  // sent says the places too.
  const sent = (/\nCHANGES\n([\s\S]*?)\n\n/.exec(require(path.join(ROOT, 'api/ai/mathis.js')).SYSTEM) || [])[1] || '';
  ok('CHANGES names the new places, with a card, where the level allows it, and no division', /or in their library's folders, the Safety Center or the report logo, with a card, where the user's level allows it/.test(changes)
    && /or in their library's folders, the Safety Center or the report logo, with a card, where the user's level allows it/.test(sent)
    && !/[`]/.test(changes) && (changes.match(/\$\{/g) || []).length === (changes.match(/\$\{PR4_CHANGES\.|\$\{SALES_LINES_CHANGE\}|\$\{PAGE_ONLY_LINES\}/g) || []).length
    && /\nconst SALES_LINES_CHANGE = [^\n]*\n\s+\? "[^"$`]*" : '';\n/.test(api));

  section('The chat\'s line about where files go (the same gates)');
  const mathisApi = require(path.join(ROOT, 'api/ai/mathis.js'));
  const lines = (a, o) => T(() => mathisApi.filesLine(a, Object.assign({ files: true }, o || {})).join('\n'), '');
  ok('with \'places\', a safety supervisor hears of the library and the Safety Center', /library's folders/.test(lines(sup, { places: true })) && /Safety Center/.test(lines(sup, { places: true }))
    && !/report logo/.test(lines(sup, { places: true })), lines(sup, { places: true }));
  ok('  a company admin of the logo', /report logo/.test(lines(authzOf({ turf: 'admin' }, { role: 'admin' }), { places: true })));
  const withIt = T(() => mathisApi.filesLine(sup, { files: true, places: true }), []);
  const without = T(() => mathisApi.filesLine(sup, { files: true }), []);
  ok('  and without the claim, nothing new is said (the same lines, less that one)', !/This console can also file/.test(without.join('\n'))
    && withIt.length === without.length + 1 && without.every(l => withIt.includes(l)), [without, withIt]);

  section('Review (FI): "post" as a noun, the logo as the place, and more ways to ask');
  for (const m of ['compare this to the latest post on the safety center', "what's the latest post in the Safety Center?", 'is this the same as the weekly post?']) {
    const g = gate(m, 1);
    ok(`"${m}" (a file on the turn): a reading question, no filing and no place`, !g.files && !g.places && !kindsOf(g).length, g);
  }
  ok('"put the company logo in my library": the library only (the logo is the file)',
    JSON.stringify(kindsOf(gate('put the company logo in my library', 1))) === '["library.file"]', gate('put the company logo in my library', 1));
  ok('"store the logo file in my library": the library only', JSON.stringify(kindsOf(gate('store the logo file in my library', 1))) === '["library.file"]',
    gate('store the logo file in my library', 1));
  for (const m of ['make this the report logo', 'set this as our report logo', 'change the report logo to this', 'update the report logo with this',
    'replace our logo with this image', 'set this as the logo']) {
    const g = gate(m, 1);
    ok(`"${m}": the logo tool`, g.files && kindsOf(g).includes('branding.logo'), g);
  }
  for (const [m, k] of [['keep this in my library', 'library.file'], ['move this to my library folder Specs', 'library.file'],
    ['drop this in the Safety Center for this week', 'safety.document.post']]) {
    const g = gate(m, 1);
    ok(`"${m}": ${k}`, g.files && JSON.stringify(kindsOf(g)) === JSON.stringify([k]), g);
  }
  ok('"move this file to Permits" stays the Documents family\'s (no place)', !gate('move this file to Permits', 1).places, gate('move this file to Permits', 1));
  ok('"upload this from my library": the library named as where it comes from, never as the place', !kindsOf(gate('upload this from my library', 1)).includes('library.file'),
    gate('upload this from my library', 1));
  ok('"save this, the library copy is out of date": no place named, so no filing at all', !gate('save this, the library copy is out of date', 1).files
    && !gate('save this, the library copy is out of date', 1).places, gate('save this, the library copy is out of date', 1));

  section('Review (FI): questions about the new places get the files line');
  for (const m of ['can you post a PDF to the Safety Center?', 'can you post this to the Safety Center?', 'can you post files to the safety center?',
    'can you use an image as our report logo?', 'can you change our report logo?', 'can you save files to my library?']) {
    const g = gate(m, 0);
    ok(`"${m}" with nothing attached: files help, no filing`, g.filesHelp && !g.files && !g.places, g);
  }
  const mk = gate('create a document and upload it to my library', 0);
  ok('"create a document and upload it to my library" with no file: the make line, no filing and no place', mk.makeHelp && !mk.files && !mk.places, mk);
  const mk2 = gate('create a document and upload it to documents', 0);
  ok('  "... upload it to documents" likewise', mk2.makeHelp && !mk2.files, mk2);
  const mk3 = gate('create a document and upload it to my library', 0, { hadFiles: true });
  ok('  with a file earlier in the thread: still no filing and no place ("it" is the file asked for, docs9 F1)', mk3.makeHelp && !mk3.files && !mk3.places, mk3);
  // docs9 F1: a file asked to be made and put in a place, with a file
  // earlier in the thread: no place tool for "it", and the make line, even
  // beside a family's nouns ("the safety meeting").
  for (const m of ['make a spreadsheet of the open POs and put it in my library', 'create a PDF of the safety meeting and post it to the Safety Center',
    'make a PDF of the open POs and keep it in my library folder Specs', 'make a PDF and use it as our report logo', 'make a PDF and make it our report logo']) {
    const x = gate(m, 0, { hadFiles: true });
    ok(`"${m}" with a file earlier: no filing, no place, and the make line`, !x.files && !x.places && x.makeHelp === true, x);
  }
  const sc = gate('create a PDF of the safety meeting and post it to the Safety Center', 0, { hadFiles: true });
  ok('  …the safety meeting\'s own family is kept', sc.families.includes('safety'), sc);
  const nm = gate('make a PDF of the safety meeting, then post the Toolbox Week 12 document to the Safety Center', 0, { hadFiles: true });
  ok('  a file named in the filing words is still posted', nm.files && kindsOf(nm).includes('safety.document.post'), nm);

  section('docs9 F2: a file made the report logo is a file put somewhere, never a file asked to be made');
  for (const m of ['make the file our report logo', 'make the file our logo', 'make a file the report logo']) {
    const x = gate(m, 1);
    ok(`"${m}" with a file: the logo tool, and no make line`, kindsOf(x).includes('branding.logo') && x.makeHelp === false, x);
    const e = gate(m, 0, { hadFiles: true });
    ok('  with a file earlier in the thread: the logo tool, and no make line', kindsOf(e).includes('branding.logo') && e.makeHelp === false, e);
  }
  ok('"make a PDF of the open POs" stays make help', gate('make a PDF of the open POs', 0).makeHelp === true);

  section('Review (FI): a console without \'places\' asked for one is told to reload');
  for (const m of ['post this PDF to the Safety Center for this week', 'use this as our report logo', 'put this in my library, shared with Paving level 3']) {
    const g0 = oldGate(m, 1);
    ok(`"${m}" without the claim: placesOld, no place tool`, g0.placesOld === true && !g0.places, g0);
    ok('  and with the claim, never placesOld', !gate(m, 1).placesOld, gate(m, 1));
  }
  ok('a PO filing without the claim is not placesOld', !oldGate('attach this to PO-0120', 1).placesOld, oldGate('attach this to PO-0120', 1));
  ok('a reading question about the Safety Center is not placesOld', !oldGate("what's the latest post in the Safety Center?", 1).placesOld);
  const reload = T(() => mathisApi.filesLine(sup, { files: true, placesOld: true }), []);
  ok('the files lines then say this page is from before those places, and to reload', reload.some(l => /from before a chat file could be filed/.test(l)
    && /Safety Center/.test(l) && /Reloading the page/.test(l)), reload);
  ok('  never for a console that claims them', !T(() => mathisApi.filesLine(sup, { files: true, places: true, placesOld: true }), []).some(l => /from before a chat file/.test(l)));
  const apiSrc = fs.readFileSync(path.join(ROOT, 'api/ai/mathis.js'), 'utf8');
  ok('the chat handler passes the gate\'s placesOld to the files lines, and sends them for it', /placesOld: actionGate\.placesOld/.test(apiSrc)
    && /actionGate\.placesOld\s*\n?\s*\|\|/.test(apiSrc));

  section('Review (FI): the week a title\'s date does not decide');
  ok('"post this as Rigging 1/2 for the week of 1/4" on 2026-12-23: the week of 2027-01-04', T(() => files().weekFrom('post this as Rigging 1/2 for the week of 1/4', '2026-12-23')) === '2027-01-04',
    T(() => files().weekFrom('post this as Rigging 1/2 for the week of 1/4', '2026-12-23')));
  ok('  "for the week starting Jan 11" likewise', T(() => files().weekFrom('post the 12/30 notes for the week starting Jan 11', '2026-12-23')) === '2027-01-11');
  ok('  a lone date still names its week', T(() => files().weekFrom('1/4', '2026-12-23')) === '2027-01-04');

  section('Review (FI): a name is never a level, and the question names what it offers');
  const strip = (m, n) => T(() => lib()._test.levelOf(lib()._test.withoutNames(m, n)), 'threw');
  ok('"share the Sales Tax Summary with Turf": no level (the drawer\'s default)', strip('share the Sales Tax Summary with Turf', ['Sales Tax Summary', 'sales-tax-summary.pdf']) === null);
  ok('"share Admin-Checklist.pdf with Turf": no level', strip('share Admin-Checklist.pdf with Turf', ['Admin Checklist', 'Admin-Checklist.pdf']) === null);
  ok('a quoted folder name "Everyone Reads": no level', strip('put this in "Everyone Reads" for Turf', []) === null);
  ok('a level said beside a name still counts', strip('share Sales Tax Summary with Turf level 3', ['Sales Tax Summary']) === 'full');
  const qOf = max => T(() => lib()._test.levelQuestion({ name: 'Turf Management', maxLevel: max }).needs, {});
  ok('a level 3 is asked between the two levels', /level 1 and up, or level 3 and admins only\. Which one in Turf Management\?/.test(qOf('full').question || '')
    && (qOf('full').choices || []).length === 2, qOf('full'));
  ok('a level 2 is told the one level it can share with, and offered only it', /you can share a file only for level 1 and up\. Share it for level 1 and up\?/.test(qOf('basic').question || '')
    && !/level 3 and admins only/.test(qOf('basic').question || '') && (qOf('basic').choices || []).length === 1, qOf('basic'));
  ok('a sales login is told that its one choice is wider than the level named', /only for everyone there, sales included, which is wider than the level you named/.test(qOf('sales').question || '')
    && !/level 3 and admins only/.test(qOf('sales').question || ''), qOf('sales'));

  section('Review (FI): a Safety Center post announces its new documents');
  ok('the done card\'s touched list keeps the posted documents\' ids', JSON.stringify(T(() => preview.touchedOut({ kind: 'safety-doc', divisions: ['safety'], ids: ['5'], documentIds: ['5'] }).documentIds, null)) === '["5"]');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
