#!/usr/bin/env node
'use strict';
/**
 * The Trucking tab's ticket ops (build 10, PR 6 G5) are the same on every job
 * page, and each page sends through them.
 *
 * Turf (tracker.html), Paving (paving.html) and Kiewit (kiewit-pinetree.html)
 * each carry the TICKET OPS block word for word, and Kiewit Mansio
 * (kiewit-mansio.html) is built from Kiewit's (scripts/build-kiewit-mansio.js).
 * A rule fixed on one page and not the others (what an answer adopts, which
 * answer falls back to the whole list) is the drift this suite catches: the
 * page suite (test-ticket-ops-page.js) runs the block over the real handlers,
 * the browser suite (test-ticket-ops-browser.js) in Chromium; this one says
 * all four carry the same block and call it from the same places.
 *
 * Spec section 3, G5 (R: a regression, failing on the build 9 pages and
 * passing on build 10):
 *   [1]  R  the TICKET OPS block (begin … end): on all four, word for word
 *   [2]  R  it defines what the pages call; an edit waits 800 ms of quiet
 *   [3]  R  an op's answer moves Daily Tracking only through the feed block
 *           (_drApplyFeed, now; _drLanded; _drMarkDeleted): no row write in
 *           the block outside the fallback (_trOpFallback, _trOpMoveRow)
 *   [4]  R  the pages send through it: + New Entry an add, the ✕ a remove,
 *           a keystroke a set (and no row write of the page's own after it),
 *           a pick a set (the job with the job before it), the whole list
 *           waits for the ops and drops what the server holds back
 *   [5]  R  the level rules where a truck is picked: below level 3 the rate
 *           blanked and the type sent alone; level 3 and admin the list's
 *           rate with it; sales never a rate (and an answer's rate never
 *           adopted at the sales level)
 *   [6]  R  the minute's reads (P-BR-P-4): stamps-only differences taken on
 *           and nothing drawn; a real change drawn keeping the scroll; the
 *           same helpers on all four pages
 *   [7]  R  a ticket or inventory entry deleted on another screen (P-BR-P-7):
 *           the whole save's deleted: [ids] and the set's Gone each end in
 *           a line that says so
 *   [8]  R  'trucking' is a records kind, after 'daily', and its message
 *           reads the list (_pollTrucking)
 *   [9]  R  the leave prompt asks while an op is waiting or out
 *   [10] R  the page's kept copy (_trKeepCopy) is its own list's key
 *   [11] R  FCT_PAGE_REV '11' on all four (T7; PR 6 G7 raised it from 10); Kiewit Mansio up to date with
 *           Kiewit (T7, a guard); the feed block and the purchase-order block
 *           still the same on the pages that carry them (guards)
 *   [12] R  the Infill Inventory reviews' fixes, on the Trucking tab too
 *           (G5b; failing on dc2b4d39's pages): the ✕'s request id taken
 *           when pressed and sent as the page is left (TK-1); a whole save
 *           dated before an op answer built on a read of the list (TK-2);
 *           the ✕ and a job change mark the cost row deleted as drDelete
 *           does (TK-3); an answer's rows the feed took off since are left
 *           out (TK-4); a read carrying a job change gives its new row
 *           (TK-5); a refused change back in its box with the cursor in it
 *           (TK-6); + New Entry and the ✕ keep the table's scroll (TK-8);
 *           no copy on the tab (TK-9, a guard); the ticket whole sent behind
 *           an add out as the page is left (TK-10)
 *  13  R  the G5b reviews' fixes, each where it is made and the same on all
 *           four pages: a ticket a whole save puts back kept as this page has
 *           it until that save is answered, the reads going on (F1; G5c O3,
 *           O4);
 *           that save's read refused sends it (F2); a refused ✕ or job
 *           change sends the Daily Tracking change its mark dropped (F3); a
 *           later read's row not written over (F4); the log's replay writes
 *           tracked (F5); a side answer's deleted rows taken off (F6); a
 *           refused pick back in its picker (browsers F1)
 *
 * No database, no browser. Run: node scripts/test-ticket-ops-identity.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { fnSource } = require('./lib/fn-source');

const ROOT = path.join(__dirname, '..');
const PAGES = [
  { name: 'T', file: 'tracker.html', key: 'fct_trucking' },
  { name: 'P', file: 'paving.html', key: 'fct_paving_trucking' },
  { name: 'K1', file: 'kiewit-pinetree.html', key: 'fct_kiewit_trucking' },
  { name: 'K2', file: 'kiewit-mansio.html', key: 'fct_mansio_trucking' },
];
const src = Object.fromEntries(PAGES.map(p => [p.name, fs.readFileSync(path.join(ROOT, p.file), 'utf8')]));

let passed = 0, failed = 0;
function ok(label, cond, detail) {
  if (cond) { passed++; console.log('  ✓ ' + label); }
  else { failed++; console.log('  ✗ ' + label + (detail === undefined ? '' : '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)))); }
}
const short = s => (s == null ? 'missing' : crypto.createHash('md5').update(s).digest('hex').slice(0, 8));
// The body of a function, '' when the page has none.
const bodyOf = (page, name) => fnSource(src[page], name) || '';
// The region between two markers (the end marker included), or null.
function region(page, from, to) {
  const s = src[page];
  const a = s.indexOf(from);
  if (a < 0) return null;
  const b = s.indexOf(to, a + from.length);
  if (b < 0) return null;
  return s.slice(a, b + to.length);
}
const block = page => region(page, '/* ══ TICKET OPS: begin', '/* ══ TICKET OPS: end');
// The trucking table's own listeners: from their addEventListener to the next one.
const INPUT_AT = "document.getElementById('trucking-root').addEventListener('input'";
const CHANGE_AT = "document.getElementById('trucking-root').addEventListener('change'";
function listener(page, at) {
  const s = src[page];
  const a = s.indexOf(at);
  if (a < 0) return '';
  const b = s.indexOf('\n});', a);
  return b < 0 ? '' : s.slice(a, b + 4);
}
const allSame = by => PAGES.every(p => by[p.name] && by[p.name] === by.T);
const hashes = by => PAGES.map(p => `${p.name} ${short(by[p.name] || null)}`).join(', ');

console.log('\n[1] the TICKET OPS block: on all four pages, word for word');
{
  const by = Object.fromEntries(PAGES.map(p => [p.name, block(p.name)]));
  PAGES.forEach(p => ok(`${p.name} (${p.file}) carries the block`, Boolean(by[p.name])));
  ok('the same on T, P and K1', Boolean(by.T) && by.T === by.P && by.T === by.K1, hashes(by));
  ok('and on K2 (built from K1)', Boolean(by.K1) && by.K2 === by.K1, `K1 ${short(by.K1)}, K2 ${short(by.K2)}`);
}

console.log('\n[2] it defines what the pages call; an edit waits 800 ms of quiet');
{
  const b = block('T') || '';
  ['_trOpOn', '_trOpSet', '_trOpAdd', '_trOpRemove', '_trOpSend', '_trOpAnswer', '_trOpFallback', '_trOpRows', '_trOpDropGone',
    '_trOpGoneWords', '_trOpsOwed', '_trOpHolds', '_trOpWholeList', '_trListAnswer', '_trOpMerge', '_trOpReadSeq', '_trOpFlushAll',
    '_trOpLoaded', '_trOpMirror', '_trOpPutBack', '_trOpLeaveSet', '_trOpBlend']
    .forEach(fn => ok(`it defines ${fn}`, new RegExp(`function ${fn}\\(`).test(b)));
  ok('the pause: _TR_OP_WAIT_MS = 800', /const _TR_OP_WAIT_MS = 800;/.test(b));
  const send = fnSource(b, '_trOpSend') || '';
  // (A ✕'s request id is taken when it is pressed: rid, G5b TK-1.)
  ok('an op is a POST to /api/trucking of its body, which carries a request id (rid)', /method:\s*'POST'/.test(send) && /\/trucking\?division=/.test(send)
    && /body: JSON\.stringify\(out\.body\)/.test(send) && /body: Object\.assign\(\{ rid: rid \|\| _trOpTab \+ '\.' \+ \(\+\+_trOpN\) \}, body\)/.test(b), short(send || null));
}

console.log('\n[3] an op\'s answer moves Daily Tracking only through the feed block');
{
  const b = block('T') || '';
  const rows = fnSource(b, '_trOpRows') || '';
  ok('_trOpRows hands the answer\'s rows to _drApplyFeed, at once ({ now: true })', /_drApplyFeed\(took, gone, _drNextSeq\(\), \{ now: true \}\)/.test(rows), rows.slice(0, 300));
  ok('  marks them landed (_drLanded) and the deleted ones deleted (_drMarkDeleted)', /_drLanded\(/.test(rows) && /_drMarkDeleted\(/.test(rows));
  let rest = b;
  ['_trOpFallback', '_trOpMoveRow', '_trOpRowLetGo'].forEach(fn => { const f = fnSource(rest, fn); if (f) rest = rest.replace(f, ''); });
  const writes = rest.match(/drPost\w*\(|drDelete\(|drPutNow\(|_syncTRRowField\(|dailyRows\s*=[^=]|dailyRows\.(?:push|splice)\(|\/daily-rows/g) || [];
  ok('no daily-row write in the block outside _trOpFallback and _trOpMoveRow', b.length > 0 && writes.length === 0, writes);
  // A refused ✕ or job change: the Daily Tracking change of the row its mark dropped, sent as the row's own save (review F3).
  const letGo = fnSource(b, '_trOpRowLetGo') || '';
  const lw = letGo.match(/drPost\w*\(|drDelete\(|drPutNow\(|_syncTRRowField\(|dailyRows\s*=[^=]|dailyRows\.(?:push|splice)\(|\/daily-rows/g) || [];
  ok('  _trOpRowLetGo writes only the row\'s own save, through drPutNow, once', lw.length === 1 && lw[0] === 'drPutNow(', lw);
  const fb = fnSource(b, '_trOpFallback') || '';
  ok('the fallback (405, or a 404 that is not the endpoint\'s) sends today\'s whole list and row writes',
    /held\.push\(saveTruckingEntries\)/.test(fb) && /_syncTRRowField\(tr, f\)/.test(fb) && /_trOpMoveRow\(tr, q\.jobFrom\)/.test(fb), short(fb || null));
  const ans = fnSource(b, '_trOpAnswer') || '';
  ok('  taken on a 405, and on a 404 that is not the endpoint\'s', /405/.test(ans) && /_trOpFallback\(\)/.test(ans), short(ans || null));
}

console.log('\n[4] the pages send through it');
PAGES.forEach(p => {
  const add = bodyOf(p.name, 'addTR');
  const del = bodyOf(p.name, 'deleteTR');
  const input = listener(p.name, INPUT_AT);
  const change = listener(p.name, CHANGE_AT);
  const save = bodyOf(p.name, 'saveTruckingEntries');
  ok(`${p.name}: + New Entry is one add (addTR → _trOpAdd)`, /_trOpAdd\(truckingEntries\[truckingEntries\.length - 1\]\)/.test(add), short(add || null));
  ok(`${p.name}: the ✕ is one remove (deleteTR → _trOpRemove), no row delete of its own then`,
    /_trOpRemove\(tr\)\)\s*\{[\s\S]*?return;\s*\}/.test(del) && del.indexOf('_trOpRemove') < del.indexOf('drDelete('), short(del || null));
  const viaOp = input.indexOf('const viaOp = typeof _trOpSet === \'function\' && _trOpSet(tr, [field]);');
  const back = input.indexOf('if (viaOp) return;');
  const sync = input.indexOf('_syncTRRowField(tr, field);');
  ok(`${p.name}: a keystroke is a set of that field (_trOpSet), the whole list only without it`,
    viaOp > 0 && /if \(!viaOp\) saveTruckingEntries\(\);/.test(input), short(input || null));
  ok(`${p.name}:   and no row write of the page's own after it (return before _syncTRRowField)`, viaOp > 0 && back > viaOp && sync > back);
  const branch = change.indexOf("if (typeof _trOpOn === 'function' && _trOpOn()) {");
  ok(`${p.name}: a pick is a set at once, a job with the job before it (jobFrom)`,
    branch > 0 && /if \(_trOpSet\(tr, sent, \{ now: true, jobFrom: oldProj \}\)\) return;/.test(change), short(change || null));
  ok(`${p.name}:   a job change clears the codes here and sends the job alone`,
    /if \(field === 'project_id'\) \{\s*tr\.cost_code = '';\s*tr\.sub_code {2}= '';/.test(change.slice(branch)) && /const sent = \[field\];/.test(change));
  ok(`${p.name}: the sub code pick is one set of both codes`, /_trOpSet\(tr, \['cost_code', 'sub_code'\], \{ now: true \}\)/.test(change));
  ok(`${p.name}: the whole list waits for the ops (_trOpHolds) and leaves out what the server holds back (_trOpWholeList)`,
    /_trOpHolds\(saveTruckingEntries\)/.test(save) && /_trOpWholeList\(truckingEntries\)/.test(save) && /body: JSON\.stringify\(\{ truckingEntries: sent \}\)/.test(save),
    short(save || null));
});
{
  const by = Object.fromEntries(PAGES.map(p => [p.name, listener(p.name, INPUT_AT)]));
  ok('the input listener: the same on all four', allSame(by), hashes(by));
  const byc = Object.fromEntries(PAGES.map(p => [p.name, listener(p.name, CHANGE_AT)]));
  ok('the change listener: the same on all four', allSame(byc), hashes(byc));
  const bya = Object.fromEntries(PAGES.map(p => [p.name, bodyOf(p.name, 'addTR')]));
  const byd = Object.fromEntries(PAGES.map(p => [p.name, bodyOf(p.name, 'deleteTR')]));
  ok('addTR and deleteTR: the same on all four', allSame(bya) && allSame(byd), hashes(bya) + ' / ' + hashes(byd));
}

console.log('\n[5] the level rules where a truck is picked');
PAGES.forEach(p => {
  const change = listener(p.name, CHANGE_AT);
  const branch = change.slice(Math.max(0, change.indexOf("if (typeof _trOpOn === 'function' && _trOpOn()) {")));
  const tt = branch.slice(0, Math.max(0, branch.indexOf("if (field === 'project_id')")));
  ok(`${p.name}: below level 3 the rate is blanked and the type sent alone (the server prices it)`,
    /if \(!perm\.canSeeJobCost && !perm\.isSales\) \{\s*tr\.rate = '';/.test(tt) && !/if \(!perm\.canSeeJobCost && !perm\.isSales\) \{[^}]*sent\.push/.test(tt), short(tt || null));
  ok(`${p.name}: level 3 and admin send the list's rate with it; sales never a rate`,
    /\} else if \(!perm\.isSales && eq && eq\.unit_cost\) \{[\s\S]*?sent\.push\('rate'\);/.test(tt));
});
{
  const adopt = fnSource(block('T') || '', '_trOpAdopt') || '';
  const isSales = fnSource(block('T') || '', '_trOpSales') || '';
  ok('an answer\'s rate is never adopted at the sales level (_trOpAdopt)', /perm\.isSales/.test(isSales)
    && /if \(sales && \(k === 'rate' \|\| k === 'rate_was'\)\) return;/.test(adopt), short(adopt || null));
  const takes = Object.fromEntries(PAGES.map(p => [p.name, bodyOf(p.name, 'saveTruckingEntries')]));
  ok('the whole list\'s answer: rates taken only below level 3, never at sales', PAGES.every(p =>
    /if \(j && j\.rates && perm\.canSeeJobCost === false && !perm\.isSales\) _trTakeRates\(j\.rates, sentRates\);/.test(takes[p.name])));
}

console.log('\n[6] the minute\'s reads (P-BR-P-4): stamps taken on, nothing drawn; a real change drawn keeping the scroll');
{
  const poll = Object.fromEntries(PAGES.map(p => [p.name, bodyOf(p.name, '_pollTrucking')]));
  ok('_pollTrucking: the same on all four', allSame(poll), hashes(poll));
  ok('  it merges the read with the ops out (_trOpReadSeq, _trOpMerge)', /_trOpReadSeq\(\)/.test(poll.T) && /_trOpMerge\(read, opSeq\)/.test(poll.T));
  ok('  stamps alone: taken on, nothing drawn', /if \(typeof _sameButStamps === 'function' && _sameButStamps\(incoming, truckingEntries\)\) \{ _takeStamps\(incoming, truckingEntries\); took\(\); return; \}/.test(poll.T),
    short(poll.T || null));
  ok('  a real change drawn keeping the table\'s scroll (_trDrawKept)', /_trDrawKept\(\)/.test(poll.T));
  PAGES.forEach(p => ok(`${p.name}: the list as loaded is what a refused change goes back to (loadTruckingEntries → _trOpLoaded)`,
    /if \(typeof _trOpLoaded === 'function'\) _trOpLoaded\(truckingEntries\);/.test(bodyOf(p.name, 'loadTruckingEntries'))));
  ['_sameButStamps', '_takeStamps', '_drawKeepingScroll', '_trDrawKept'].forEach(fn => {
    const by = Object.fromEntries(PAGES.map(p => [p.name, bodyOf(p.name, fn)]));
    ok(`${fn}: on all four, the same`, allSame(by), hashes(by));
  });
  const keep = bodyOf('T', '_drawKeepingScroll');
  ok('  _drawKeepingScroll puts the sideways scroll back', /scrollLeft/.test(keep), short(keep || null));
  PAGES.forEach(p => {
    const inv = bodyOf(p.name, '_pollInventory');
    ok(`${p.name}: the inventory's read: stamps alone taken on, nothing drawn; a real change kept scrolled`,
      /if \(typeof _sameButStamps === 'function' && _sameButStamps\(incoming, inventoryEntries\)\) \{ _takeStamps\(incoming, inventoryEntries\);/.test(inv)
      && /_drawKeepingScroll\('inventory-root', renderInventoryTab\)/.test(inv), short(inv || null));
  });
}

console.log('\n[7] deleted on another screen (P-BR-P-7): a line that says so');
{
  const b = block('T') || '';
  const words = fnSource(b, '_trOpGoneWords') || '';
  ok('the words: "… was deleted on another screen, so your change to it was not kept." / "… so any change to it here was not kept."',
    /was deleted on another screen, so \$\{how === 'change' \? 'your change to it was not kept' : 'any change to it here was not kept'\}\./.test(words), short(words || null));
  const list = fnSource(b, '_trListAnswer') || '';
  ok('the whole save\'s deleted: [ids] are dropped with that line (_trOpDropGone(…, \'list\'))', /_trOpDropGone\([^)]*'list'\)/.test(list), short(list || null));
  const ans = fnSource(b, '_trOpAnswer') || '';
  ok('a set answered Gone is dropped with that line (_trOpDropGone([id], \'change\'))', /_trOpDropGone\(\[[^\]]*\], 'change'\)/.test(ans) && /Gone/.test(ans), short(ans || null));
  const drop = fnSource(b, '_trOpDropGone') || '';
  ok('  the line is the page\'s red notice (_jobNotice)', /_jobNotice\(/.test(drop));
  PAGES.forEach(p => {
    const save = bodyOf(p.name, 'saveInventoryEntries');
    const ia = bodyOf(p.name, '_invListAnswer');
    const put = bodyOf(p.name, 'apiPut');
    ok(`${p.name}: the inventory's whole save hands its answer to _invListAnswer (apiPut opts.onAnswer)`,
      /onAnswer: _invListAnswer/.test(save) && /opts\.onAnswer\(j\)/.test(put), short(save || null));
    ok(`${p.name}:   which takes the deleted entries off with "Inventory entry … was deleted on another screen"`,
      /deleted/.test(ia) && /_trOpGoneWords\('inventory entry'/.test(ia), short(ia || null));
  });
}

console.log('\n[8] \'trucking\' is a records kind, after \'daily\'; its message reads the list');
PAGES.forEach(p => {
  const m = src[p.name].match(/const _RECORDS_KINDS = [\s\S]*?\]\);/);
  const kinds = m ? m[0] : '';
  ok(`${p.name}: 'trucking' right after 'daily'`, /'daily', 'trucking'/.test(kinds), kinds.slice(-200));
  const read = bodyOf(p.name, '_fctRecordsRead');
  ok(`${p.name}:   _fctRecordsRead('trucking') reads _pollTrucking`, /kind === 'trucking'\) \{[\s\S]*?_pollTrucking\(/.test(read));
});

console.log('\n[9] the leave prompt asks while an op is waiting or out');
{
  const b = block('T') || '';
  ok('beforeunload sends what waits and asks while any is owed', /addEventListener\('beforeunload', e => \{\s*_trOpFlushAll\(true\);\s*if \(_trOpsOwed\(\) > 0\) \{\s*e\.preventDefault\(\);/.test(b));
  ok('  a hidden tab and a page left send what waits (visibilitychange, pagehide)', /visibilitychange/.test(b) && /addEventListener\('pagehide', \(\) => _trOpFlushAll\(true, true\)\)/.test(b));
}

console.log('\n[10] the page\'s kept copy is its own list\'s key');
PAGES.forEach(p => {
  const keep = bodyOf(p.name, '_trKeepCopy');
  ok(`${p.name}: _trKeepCopy keeps ${p.key}, as saveTruckingEntries does`,
    keep.includes(`localStorage.setItem('${p.key}', JSON.stringify(truckingEntries))`) && bodyOf(p.name, 'saveTruckingEntries').includes(`localStorage.setItem('${p.key}'`),
    short(keep || null));
});

console.log('\n[11] FCT_PAGE_REV \'11\'; Kiewit Mansio up to date; the shared blocks unchanged');
PAGES.forEach(p => {
  const m = src[p.name].match(/const FCT_PAGE_REV = '(\d+)'/);
  ok(`${p.name}: FCT_PAGE_REV is '11'`, Boolean(m) && m[1] === '11', m ? m[1] : 'missing');
});
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-kiewit-mansio.js'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  ok('build-kiewit-mansio.js --check passes', r.status === 0, (r.stdout + r.stderr).trim().slice(-300));
  const feed = Object.fromEntries(PAGES.map(p => [p.name, region(p.name, '/* ══ DAILY ROWS FEED: begin', '/* ══ DAILY ROWS FEED: end')]));
  ok('the DAILY ROWS FEED block: the same on all four', allSame(feed), hashes(feed));
  const po = Object.fromEntries(PAGES.slice(0, 3).map(p => {
    const s = src[p.name];
    const a = s.indexOf('/* ── Daily Tracking → Purchase Orders');
    const b = a < 0 ? -1 : s.indexOf('function _subCodeOpts(po) {', a);
    return [p.name, a < 0 || b < 0 ? null : s.slice(a, b)];
  }));
  ok('the purchase-order block: the same on T, P and K1', po.T && po.T === po.P && po.T === po.K1, `T ${short(po.T)}, P ${short(po.P)}, K1 ${short(po.K1)}`);
}

console.log('\n[12] R the Infill Inventory reviews\' fixes, the same way on the Trucking tab (G5b)');
{
  const b = block('T') || '';
  const fn = n => fnSource(b, n) || '';
  const rm = fn('_trOpRemove'), leave = fn('_trOpLeaveSet'), pump = fn('_trOpPump'), ans = fn('_trOpAnswer');
  ok('TK-1: the ✕ takes its request id when it is pressed (q.removeRid), and the remove goes under it',
    /q\.removeRid = _trOpTab \+ '\.' \+ \(\+\+_trOpN\);/.test(rm) && /rid = q\.removeRid;/.test(pump), short(rm || null));
  ok('TK-1:   the page left: a ✕ owed behind an op out goes now, as keepalive, under that request id',
    /if \(q\.remove\) \{/.test(leave) && /rid: q\.removeRid, op: 'remove', id/.test(leave), short(leave || null));
  ok('TK-1:   a set answered Gone with this page\'s ✕ still owed says nothing; the remove goes next',
    /op === 'set' && status === 409 && err === 'Gone' && q\.remove\)/.test(ans), short(ans || null));
  const holds = fn('_trOpHolds'), whole = fn('_trOpWholeList');
  ok('TK-2: a whole save dated before an op answer taken here waits for a read of the list (_trOpStale, _trOpRead)',
    /_trOpStale\(\)/.test(holds) && /_trOpRead\(0\)/.test(holds) && /_trOpStale\(\)/.test(fn('_trOpSettled')), short(holds || null));
  ok('TK-2:   and is built on that read (_trOpOnRead): the read\'s values, with this page\'s own changes on them',
    /_trOpOnRead\(list, read\.list\)/.test(whole) && /function _trOpOnRead\(/.test(b), short(whole || null));
  ok('TK-2:   the op answer\'s _l is still never taken (only a read of the list gives it)', /if \(k === '_l' \|\| k === 'id'/.test(fn('_trOpAdopt')));
  ok('TK-3: the ✕ marks its cost row deleted at once (_trOpRowGoing: _drMarkDeleted, _drDeleting), as drDelete does',
    /_trOpRowGoing\(q, tr\);/.test(rm) && /_drMarkDeleted\(row\)/.test(fn('_trOpRowGoing')) && /_drDeleting\(row\)/.test(fn('_trOpRowGoing')), short(fn('_trOpRowGoing') || null));
  ok('TK-3:   the remove waits once for a Daily Tracking write of its row out; a job change marks its old row as it goes',
    /_trOpRowOut\(id, q, q\.removed\.tr\)/.test(pump) && /if \(fields\.includes\('project_id'\)\) _trOpRowGoing\(q, tr\);/.test(pump), short(pump || null));
  ok('TK-3:   refused (or not deleted by the server), the row is let go again (_trOpRowBack → _trOpRowLetGo)', /_trOpRowBack\(q, false\)/.test(fn('_trOpRefused'))
    && /_trOpRowLetGo\(row, kept\)/.test(fn('_trOpRowBack')) && /_drDeleteDropped\(row\)/.test(fn('_trOpRowLetGo')));
  ok('TK-4: an answer\'s rows the feed took off since the op was first sent are left out (_trOpRows sentSeq, _drLandedSeq)',
    /function _trOpRows\(rows, deleted, sentSeq\)/.test(b) && /_drLandedSeq\[id\] > sentSeq/.test(fn('_trOpRows'))
    && /out\.drSeq = _drNextSeq\(\)/.test(fn('_trOpSend')) && /_trOpRows\([^)]*out\.drSeq\)/.test(fn('_trOpTake')), short(fn('_trOpRows') || null));
  ok('TK-5: a read carrying the job change out gives the new row link (_trOpBlend)', /const made = /.test(fn('_trOpBlend'))
    && /if \(f === 'project_id' && !made\)/.test(fn('_trOpBlend')), short(fn('_trOpBlend') || null));
  ok('TK-5:   an answer over a read that carries it takes its link where the page\'s is a row deleted here (_trOpAdopt)',
    /del\.has\(held\) && !del\.has\(link\)/.test(fn('_trOpAdopt')), short(fn('_trOpAdopt') || null));
  ok('TK-6: a refused change goes back in its box even with the cursor in it', /_trOpShow\(tr, k, true\)/.test(fn('_trOpPutBack'))
    && /if \(el === document\.activeElement && !force\) return false;/.test(fn('_trOpShow')), short(fn('_trOpPutBack') || null));
  ok('TK-10: behind an add out, the page left sends the ticket whole too, in an add of its own',
    /if \(q\.out\.body\.op === 'add'\) \{/.test(leave) && /_trOpAddBody\(id, tr\)/.test(leave), short(leave || null));
}
PAGES.forEach(p => {
  const add = bodyOf(p.name, 'addTR'), del = bodyOf(p.name, 'deleteTR');
  ok(`${p.name}: TK-8: + New Entry and the ✕ draw the tab keeping its sideways scroll (_trDrawKept)`,
    /_trDrawKept\(\)/.test(add) && /_trDrawKept\(\)/.test(del), short(add + del));
  ok(`${p.name}: TK-9 (guard): the Trucking tab has no copy button (nothing for a read to move)`,
    !/copyTR\(/.test(src[p.name]) && !/data-tab="trucking"[^>]*copy|copy-row-btn[^\n]*data-tr-id/.test(src[p.name]));
});

console.log('\n[13] R the G5b reviews\' fixes: where each is made, the same on all four pages');
{
  const b = block('T') || '';
  const fn = n => fnSource(b, n) || '';
  ok('F1: a ticket a whole save puts back (a set answered 404) is kept as this page has it by the reads (_trOpBack in _trOpHeld and _trOpMerge), and one sent before a whole save went is not taken (_trOpSaveEpoch)',
    /_trOpBack\.set\(id, null\);\s*if \(typeof saveTruckingEntries === 'function'\) saveTruckingEntries\(\);/.test(fn('_trOpAnswer'))
    && /\|\| _trOpBack\.has\(id\);/.test(fn('_trOpHeld')) && /if \(mine\.has\(id\) && _trOpBack\.has\(id\)\) \{ out\.push\(mine\.get\(id\)\); return; \}/.test(fn('_trOpMerge'))
    && /_trOpBack\.delete\(id\);/.test(fn('_trOpDropGone')) && /_trOpSaveEpoch\+\+;/.test(fn('_trOpWholeList')) && !/_trOpSaveHeld/.test(b), short(fn('_trOpListOut') || null));
  const save = Object.fromEntries(PAGES.map(p => [p.name, bodyOf(p.name, 'saveTruckingEntries')]));
  ok('F1:   until that save is answered, whatever the answer (_trOpListOut, called as it goes; on all four, the same)',
    PAGES.every(p => /const answered = typeof _trOpListOut === 'function' \? _trOpListOut\(\) : null;/.test(save[p.name])
      && /\}\)\.catch\(\(\) => _showSaveError\(false\)\)\.then\(\(\) => \{ if \(answered\) answered\(\); \}\);\s*\}$/.test(save[p.name])), hashes(save));
  const poll = Object.fromEntries(PAGES.map(p => [p.name, bodyOf(p.name, '_pollTrucking')]));
  ok('F1:   _pollTrucking reads on while a whole save waits, and does not take a read sent before one went (on all four, the same)', allSame(poll)
    && !/held/.test(poll.T) && /if \(typeof _trOpSaveEpoch === 'number' && _trOpSaveEpoch !== saveEpoch\) return;/.test(poll.T), hashes(poll));
  ok('F2: that read refused (a 4xx but 408 or 429): the saves held go as they are (_trOpReadRefused), not asked for again',
    /status >= 400 && status < 500 && status !== 408 && status !== 429/.test(fn('_trOpRead')) && /_trOpReadRefused = true;/.test(fn('_trOpRead'))
    && /if \(_trOpOff \|\| _trOpReadRefused\) return false;/.test(fn('_trOpStale')), short(fn('_trOpRead') || null));
  ok('F3: a ✕ or job change keeps what its mark drops (_trOpRowKeep: owed, or the row\'s copy), and refused sends it then (_trOpRowLetGo → drPutNow)',
    /q\.rowKept = _trOpRowKeep\(row\);/.test(fn('_trOpRowGoing')) && /_trOpRowLetGo\(row, kept\);/.test(fn('_trOpRowBack'))
    && /drPutNow\(r\.id, r\)/.test(fn('_trOpRowLetGo')), short(fn('_trOpRowLetGo') || null));
  ok('F4: an answer\'s row a later read took is not put over it; the rows read again (_pollDailyRows)',
    /if \(held\(id\)\) \{ reread = true; return false; \}/.test(fn('_trOpRows')) && /_pollDailyRows\(\)/.test(fn('_trOpRows')), short(fn('_trOpRows') || null));
  const wal = Object.fromEntries(PAGES.map(p => [p.name, bodyOf(p.name, '_walReplay')]));
  ok('F5: the write-ahead log\'s replay writes are tracked as the row\'s own (_drTrackWrite), on all four the same', allSame(wal)
    && /_drTrackWrite\(entry\.rowId, sent\);\s*r = await sent;/.test(wal.T), hashes(wal));
  ok('F6: an answer to an op sent beside the one out says which rows it deleted: they leave Daily Tracking',
    /if \(r && r\.ok && j && Array\.isArray\(j\.deleted\) && j\.deleted\.length\) _trOpRows\(\[\], j\.deleted\);/.test(fn('_trOpSend')), short(fn('_trOpSend') || null));
  ok('browsers F1: a refused pick goes back in its picker at once (_trOpShow with force → _trOpPickShow: the job and data-cb-value, the sub code, driver, truck, status)',
    /if \(force\) _trOpPickShow\(root, tr, k\);/.test(fn('_trOpShow')) && /el\.dataset\.cbValue = String\(tr\.project_id\)/.test(fn('_trOpPickShow'))
    && /_restoreSubCodeCell\('tr-subcode-cell-' \+ id/.test(fn('_trOpPickShow')), short(fn('_trOpPickShow') || null));
  ok('G5c R1: the sub code list open with the cursor in it is built again from the job put back (_trOpSubListShow → cbOnFocus), after the job and after the codes',
    (fn('_trOpPickShow').match(/_trOpSubListShow\(id\);/g) || []).length === 2
    && /if \(input && input === document\.activeElement && _cbState\.has\(input\)\) cbOnFocus\(input\);/.test(fn('_trOpSubListShow')), short(fn('_trOpSubListShow') || null));
  ok('G5c O1, O2: a job change refused while a ✕ or another job change waits leaves the row marked for that op; what was changed since goes on the row\'s copy (_trOpMirror)',
    /if \(job && !\(q\.remove \|\| q\.ready\.has\('project_id'\) \|\| q\.wait\.has\('project_id'\)\)\) _trOpRowBack\(q, false\);/.test(fn('_trOpRefused'))
    && /if \(job && tr && !q\.removed\) _trOpMirror\(tr, \[\.\.\.q\.wait\.keys\(\), \.\.\.q\.ready\], q\);/.test(fn('_trOpRefused'))
    && /if \(q\.removed && q\.removed\.tr\) _trOpRowGoing\(q, q\.removed\.tr\);/.test(fn('_trOpPump')) && /if \(q\.rowGone\) _trOpRowBack\(q, false\);/.test(fn('_trOpPump')), short(fn('_trOpRefused') || null));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
