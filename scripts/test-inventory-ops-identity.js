#!/usr/bin/env node
'use strict';
/**
 * The Infill Inventory tab's entry ops (build 11, PR 6 G7) are on the Turf
 * page alone, and the tab sends through them.
 *
 * Only tracker.html has the Infill Inventory tab, so only it carries the
 * INVENTORY OPS block; Paving, Kiewit and Kiewit Mansio keep the inventory
 * code they never show as it was. The page suite (test-inventory-ops-page.js)
 * runs the block over the real handlers, the browser suite
 * (test-inventory-ops-browser.js) in Chromium; this one says where the block
 * is, what it is made of and that the tab calls it from the right places, so
 * a change to one of them that leaves the others behind is caught here.
 *
 * Spec section 3, G7 (R: a regression, failing on the build 10 pages,
 * 337f039e, and passing on build 11):
 *   [1]  R  the INVENTORY OPS block (begin … end): on tracker.html, and not
 *           on paving.html, kiewit-pinetree.html or kiewit-mansio.html
 *   [2]  R  it defines what the tab calls; a typed box waits 800 ms of
 *           quiet; an op is a POST to /api/data/fct_inventory carrying a
 *           request id (rid)
 *   [3]  R  an op's answer moves Daily Tracking only through the feed block
 *           (_trOpRows); no row write in the block outside the fallback
 *           (_invOpFallback, _invOpMoveRow); the fallback is taken on a 405
 *           and a 404 that is not the endpoint's own, and sends today's row
 *           writes and whole list; _invOpMoveRow is the change listener's
 *           job change word for word (no drift)
 *   [4]  R  the tab sends through it: + New Entry one add, the copy ONE add
 *           (holding none of its source's stamps), the ✕ one remove (no row
 *           delete of the page's own), a keystroke a set of that field (bags
 *           with the poundage; no row write or whole list after it), a pick a
 *           set at once from the change listener alone (with what it fills in;
 *           a job with the job before it); the whole list waits for the ops
 *           and leaves out an unread add; a list save's deleted ids let go of
 *           their ops; the list as loaded is what a refusal goes back to
 *   [5]  R  the minute's read merges with the ops out (_invOpReadSeq,
 *           _invOpMerge, _invOpTook); a refused change reads it again at once
 *           (window._invReread); 'inventory' is a records kind on the Turf
 *           page, right after 'trucking', and its message reads the list
 *   [6]  R  the leave prompt asks while an op is waiting or out; a page left
 *           sends what waits as keepalive (pagehide), with the fields due
 *           behind an op that is out in a set of their own; a hidden tab, the
 *           cursor leaving the tab's boxes and the network back send too
 *   [7]  R  deleted on another screen: a set answered Gone ends in "… so your
 *           change to it was not kept."; the whole save's deleted: [ids] in
 *           "… so any change to it here was not kept." (P-BR-P-7, a guard
 *           part) and their ops let go of
 *   [8]  R  a change refused: said in the server's words, the entry put back
 *           as last saved ("It is back to what was last saved."), a refused
 *           ✕ back in the list, a refused add off it; the list read again
 *   [9]  R  level 3 and admin only: no op below level 3 (_invOpOn); with the
 *           load, the minute's read and the tab itself as before (guards):
 *           nothing loaded or read below level 3, the tab hidden for level 1,
 *           level 2 and sales, and on tracker.html only
 *   [10] R  FCT_PAGE_REV '11' on all four pages (T7); Kiewit Mansio up to
 *           date with Kiewit, and the DAILY ROWS FEED, TICKET OPS and
 *           purchase-order blocks still the same where they are carried
 *           (guards)
 *   [11] R  the review's fixes (G7 fix pass), where each is made: a set's
 *           fields in the order last changed, rowFields for a pick, the ✕'s
 *           row marked and waited for, a set Gone with the ✕ owed, a whole
 *           save on a read taken first where its copy is stale, a read
 *           carrying a job change made, the copy at the end, the tab drawn
 *           keeping its scroll (each one's behaviour is the page suite's
 *           [21]-[32])
 *   [12] R  the Trucking tab's G5b reviews' fixes, made the same way here:
 *           the minute's read waits for a held whole save, that save's read
 *           refused sends it, a refused ✕ or job change sends what its mark
 *           dropped, a later read's row not written over, a side answer's
 *           deleted rows taken off, a refused pick set in its picker (the
 *           page suite's [33]-[39])
 *   [13] R  SFX-10, the Running Inventory cards and the Totals follow typing
 *           (failing on 32d2e24b): the cards and the Totals cells built by
 *           _invSummaryHTML and _invTotalsCells, their boxes given ids, the
 *           rows drawn kept (_invDrawnIds); _invSummaryRefresh rewrites those
 *           three boxes alone (the Totals added up newest first, as the
 *           draw does), on the Infill Inventory tab at level 3 and admin
 *           only, and draws and sends nothing; it is called by the
 *           input listener, the change listener (a pick but the job's), and
 *           in the block by _invOpCells and _invOpDraw's held-back branch,
 *           one line each; Paving and the Kiewit pages carry none of it (the
 *           browser suite is test-inventory-cards-browser.js)
 *
 * No database, no browser. Run: node scripts/test-inventory-ops-identity.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { fnSource } = require('./lib/fn-source');

const ROOT = path.join(__dirname, '..');
const PAGES = [
  { name: 'T', file: 'tracker.html' },
  { name: 'P', file: 'paving.html' },
  { name: 'K1', file: 'kiewit-pinetree.html' },
  { name: 'K2', file: 'kiewit-mansio.html' },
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
const block = page => region(page, '/* ══ INVENTORY OPS: begin', '/* ══ INVENTORY OPS: end');
const B = block('T') || '';
const inBlock = name => fnSource(B, name) || '';
// The Infill Inventory tab's own listeners: from their addEventListener to the end of it.
const INPUT_AT = "document.getElementById('inventory-root').addEventListener('input'";
const CHANGE_AT = "document.getElementById('inventory-root').addEventListener('change'";
function listener(page, at) {
  const s = src[page];
  const a = s.indexOf(at);
  if (a < 0) return '';
  const b = s.indexOf('\n});', a);
  return b < 0 ? '' : s.slice(a, b + 4);
}
const hashes = by => PAGES.map(p => `${p.name} ${short(by[p.name] || null)}`).join(', ');
const allSame = by => PAGES.every(p => by[p.name] && by[p.name] === by.T);
const squash = s => String(s || '').replace(/\s+/g, ' ').trim();

console.log('\n[1] the INVENTORY OPS block: on tracker.html, and on no other page');
{
  ok('T (tracker.html) carries the block', Boolean(block('T')), short(block('T')));
  PAGES.slice(1).forEach(p => ok(`${p.name} (${p.file}) does not (it has no Infill Inventory tab)`,
    !src[p.name].includes('INVENTORY OPS: begin') && !/function _invOp\w*\(/.test(src[p.name])));
  ok('the block sits before the inventory store (its functions are there when the tab\'s code runs)',
    Boolean(B) && src.T.indexOf('/* ══ INVENTORY OPS: begin') < src.T.indexOf('function saveInventoryEntries('));
}

console.log('\n[2] it defines what the tab calls; a typed box waits 800 ms of quiet; an op is a POST with a request id');
{
  ['_invOpOn', '_invOpSet', '_invOpAdd', '_invOpRemove', '_invOpFresh', '_invOpSend', '_invOpAnswer', '_invOpLost', '_invOpTake',
    '_invOpFallback', '_invOpMoveRow', '_invOpDropGone', '_invOpForget', '_invOpRefused', '_invOpPutBack', '_invOpsOwed', '_invOpHolds',
    '_invOpWholeList', '_invOpMerge', '_invOpReadSeq', '_invOpTook', '_invOpFlushAll', '_invOpLeaveSet', '_invOpLoaded', '_invOpMirror',
    '_invKeepCopy', '_invOpDraw']
    .forEach(fn => ok(`it defines ${fn}`, new RegExp(`function ${fn}\\(`).test(B)));
  ok('the pause: _INV_OP_WAIT_MS = 800', /const _INV_OP_WAIT_MS = 800;/.test(B));
  const send = inBlock('_invOpSend');
  ok('an op is a POST to /api/data/fct_inventory of its body', /method: 'POST'/.test(send) && /fetch\(`\$\{API_BASE\}\/data\/fct_inventory`, init\)/.test(send)
    && /body: JSON\.stringify\(out\.body\)/.test(send), short(send || null));
  ok('  which carries a request id (rid), the same on each resend (a ✕\'s given it when pressed: q.removeRid)',
    /body: Object\.assign\(\{ rid: rid \|\| _invOpTab \+ '\.' \+ \(\+\+_invOpN\) \}, body\)/.test(inBlock('_invOpPump'))
    && /rid = q\.removeRid;/.test(inBlock('_invOpPump')) && /q\.removeRid = _invOpTab \+ '\.' \+ \(\+\+_invOpN\);/.test(inBlock('_invOpRemove'))
    && /_invOpSend\(id, q, out, keepalive\)/.test(inBlock('_invOpResend')), short(inBlock('_invOpPump') || null));
  ok('  an answer lost (none, 5xx, 408, 429, 401, Busy) is asked for again, later and later (up to 30 s)',
    /!r \|\| status >= 500 \|\| status === 408 \|\| status === 429 \|\| status === 401 \|\| \(status === 409 && err === 'Busy'\)/.test(inBlock('_invOpAnswer'))
    && /Math\.min\(30000, 1000 \* Math\.pow\(2/.test(inBlock('_invOpLost')));
}

console.log('\n[3] an op\'s answer moves Daily Tracking only through the feed block; the fallback is today\'s code');
{
  const take = inBlock('_invOpTake');
  ok('_invOpTake hands the answer\'s row and deleted rows to _trOpRows (the feed block\'s _drLanded, _drApplyFeed), through _invOpRows',
    /_invOpRows\(j\.row && typeof j\.row === 'object' \? \[j\.row\] : \[\], j\.deleted, out\.drSeq\)/.test(take)
    && /_trOpRows\(took, deleted(, sentSeq)?\);/.test(inBlock('_invOpRows')), short(take || null));
  ok('  _invOpRows leaves out a row the feed took off this page since the op was first sent (out.drSeq, _drLandedSeq; review O-4)',
    /_drLandedSeq\[id\] > sentSeq/.test(inBlock('_invOpRows')) && /if \(later && !held\(id\)\) \{ dropped\.add\(id\); return false; \}/.test(inBlock('_invOpRows'))
    && /if \(out\.drSeq === undefined && typeof _drNextSeq === 'function'\) out\.drSeq = _drNextSeq\(\);/.test(inBlock('_invOpSend')), short(inBlock('_invOpRows') || null));
  ok('  and the order it moved to _drAdoptPO', /_drAdoptPO\(r\)/.test(take));
  let rest = B;
  ['_invOpFallback', '_invOpMoveRow', '_invOpRowSync'].forEach(fn => { const f = fnSource(rest, fn); if (f) rest = rest.replace(f, ''); });
  const writes = rest.match(/drPost\w*\(|drDelete\(|drPutNow\(|drPutDebounced\(|_syncINVRowField\(|dailyRows\s*=[^=]|dailyRows\.(?:push|splice)\(|\/daily-rows/g) || [];
  ok('no daily-row write in the block outside the fallback\'s (_invOpFallback, _invOpRowSync, _invOpMoveRow)', B.length > 0 && writes.length === 0, writes);
  const ans = inBlock('_invOpAnswer');
  ok('the fallback is taken on a 405, and on a 404 that is not the endpoint\'s ("Not found" with words)',
    /if \(r && \(status === 405 \|\| \(status === 404 && !\(err === 'Not found' && detail\)\)\)\) \{[\s\S]*?_invOpFallback\(\);/.test(ans), short(ans || null));
  const fb = inBlock('_invOpFallback');
  const rs = inBlock('_invOpRowSync');
  ok('  it sends today\'s row writes (_syncINVRowField, a job change\'s _invOpMoveRow, a ✕\'s drDelete) and the whole list',
    /_invOpRowSync\(en, byEdit\);/.test(fb) && /_syncINVRowField\(en, names\[names\.length - 1\]\);/.test(rs) && /_invOpMoveRow\(en, q\.jobFrom\)/.test(fb)
    && /drDelete\(en\.inv_row_id\)/.test(fb) && /held\.push\(saveInventoryEntries\)/.test(fb) && /_invOpOff = true;/.test(fb), short(fb || null));
  ok('  the fields in the order changed, the row\'s copy given each, then one write (_invOpRowSync; review money F1); after a job change, those changed after it, once the new row\'s post has landed (money F4)',
    /const byEdit = _invOpByEdit\(q, \[\.\.\.fields\]\)/.test(fb) && /_invOpMirror\(en, names, null\);/.test(rs)
    && /const after = byEdit\.filter\(f => \(q\.at\.get\(f\) \|\| 0\) > jobAt\);/.test(fb)
    && /_drWaitForWrites\(\[rowId\]\)\.then\(\(\) => _invOpRowSync\(en, after\)\)/.test(fb), short(rs || null));
  const change = listener('T', CHANGE_AT);
  const at = c => { const a = c.indexOf('const matCost = '); const b = c.indexOf('drPost(entry.project_id, row);', a); return a < 0 || b < 0 ? null : squash(c.slice(a, b)); };
  const mine = at(inBlock('_invOpMoveRow')), today = at(change.slice(change.indexOf("if (field === 'project_id') {\n    // Remove old linked daily row")));
  ok('_invOpMoveRow posts the row the change listener\'s job change posts, word for word', Boolean(mine) && mine === today,
    `_invOpMoveRow ${short(mine)}, change listener ${short(today)}`);
  const del = squash((inBlock('_invOpMoveRow').match(/if \(oldProj && entry\.inv_row_id\) \{[\s\S]*?\n {2}\}/) || [''])[0]);
  ok('  and deletes the old row as it does', Boolean(del) && squash(change).includes(del), del.slice(0, 200));
}

console.log('\n[4] the tab sends through it');
{
  const add = bodyOf('T', 'addINV');
  const del = bodyOf('T', 'deleteINV');
  const copy = bodyOf('T', 'copyINV');
  const input = listener('T', INPUT_AT);
  const change = listener('T', CHANGE_AT);
  const save = bodyOf('T', 'saveInventoryEntries');
  ok('+ New Entry is one add (addINV → _invOpAdd), the whole list only without it',
    /if \(!\(typeof _invOpAdd === 'function' && _invOpAdd\(inventoryEntries\[inventoryEntries\.length - 1\]\)\)\) saveInventoryEntries\(\);/.test(add), short(add || null));
  ok('the copy is ONE add (copyINV → _invOpAdd once), the whole list only without it', (copy.match(/_invOpAdd\(/g) || []).length === 1
    && /if \(!\(viaOp && _invOpAdd\(copy, id\)\)\) saveInventoryEntries\(\);/.test(copy), short(copy || null));
  ok('  holding none of its source\'s server stamps (_invOpFresh: only an entry\'s own keys and fields kept)', /if \(viaOp\) _invOpFresh\(copy\);/.test(copy)
    && /if \(!_INV_OP_OWN\.includes\(k\) && !_INV_OP_FIELDS\.includes\(k\)\) delete en\[k\];/.test(inBlock('_invOpFresh')), short(inBlock('_invOpFresh') || null));
  ok('the ✕ is one remove (deleteINV → _invOpRemove), and no row delete of the page\'s own then',
    /if \(entry && typeof _invOpRemove === 'function' && _invOpRemove\(entry\)\) \{[\s\S]*?return;\s*\}/.test(del) && del.indexOf('_invOpRemove') < del.indexOf('drDelete('),
    short(del || null));
  const viaOp = input.indexOf("&& _invOpSet(entry, field === 'bags_produced' ? ['bags_produced', 'total_poundage'] : [field], { sync: [field] })) return;");
  ok('a keystroke is a set of that field, bags with the poundage worked out from them (_invOpSet)', viaOp > 0, short(input || null));
  ok('  with no row write and no whole list of the page\'s own after it (return before _syncINVRowField)',
    viaOp > 0 && input.indexOf('_syncINVRowField(entry, field);') > viaOp && input.indexOf('saveInventoryEntries();') > viaOp);
  ok('  a pick\'s input event sends nothing (a select fires input before change)',
    /if \(el\.tagName === 'SELECT' && typeof _invOpOn === 'function' && _invOpOn\(\)\) return;/.test(input));
  const branch = change.indexOf("if (typeof _invOpOn === 'function' && _invOpOn()) {");
  ok('a pick is a set at once from the change listener, a job with the job it was on (jobFrom)',
    branch > 0 && /if \(_invOpSet\(entry, sent, \{ now: true, jobFrom: oldProj, sync: \[field\] \}\)\) \{/.test(change), short(change || null));
  ok('  with what it fills in: an employee\'s job class and rate, a machine\'s unit cost',
    /if \(emp\) sent\.push\(\.\.\.\(emp\.job_class \? \['job_class', 'rate'\] : \['rate'\]\)\);/.test(change) && /if \(eqp && eqp\.unit_cost\) sent\.push\('equip_unit_cost'\);/.test(change));
  ok('  before today\'s job change and row write (no DELETE or POST of a row of the page\'s own)',
    branch > 0 && branch < change.indexOf('drDelete(entry.inv_row_id);') && branch < change.indexOf('drPost(entry.project_id, row);'));
  ok('the whole list waits for the ops (_invOpHolds) and leaves out the adds no read has carried (_invOpWholeList)',
    /_invOpHolds\(saveInventoryEntries\)\) return;/.test(save) && /_invOpWholeList\(inventoryEntries\)/.test(save), short(save || null));
  ok('a whole save\'s deleted entries: their ops let go of (_invListAnswer → _invOpForget)', /_invOpForget\(\[\.\.\.gone\]\)/.test(bodyOf('T', '_invListAnswer')));
  ok('the list as loaded is what a refused change goes back to (loadInventoryEntries → _invOpLoaded)',
    /if \(typeof _invOpLoaded === 'function'\) _invOpLoaded\(inventoryEntries\);/.test(bodyOf('T', 'loadInventoryEntries')));
}

console.log('\n[5] the minute\'s read merges with the ops out; \'inventory\' is a records kind on the Turf page');
{
  const poll = bodyOf('T', '_pollInventory');
  ok('_pollInventory counts its read (_invOpReadSeq) and merges it with the ops out (_invOpMerge(read, opSeq))',
    /const opSeq = typeof _invOpReadSeq === 'function' \? _invOpReadSeq\(\) : 0;/.test(poll) && /_invOpMerge\(read, opSeq\)/.test(poll), short(poll || null));
  ok('  marks what it carried read (_invOpTook)', /_invOpTook\(read\)/.test(poll));
  ok('  stamps alone: taken on, nothing drawn; a real change drawn keeping the scroll (guard, P-BR-P-4)',
    /_sameButStamps\(incoming, inventoryEntries\)\) \{ _takeStamps\(incoming, inventoryEntries\);/.test(poll) && /_drawKeepingScroll\('inventory-root', renderInventoryTab\)/.test(poll));
  ok('a refused change reads the list again at once (window._invReread → _pollInventory(true))',
    /window\._invReread = \(\) => _pollInventory\(true\)/.test(src.T) && /_invReread\(\)/.test(inBlock('_invOpRefused')));
  const kinds = (src.T.match(/const _RECORDS_KINDS = [\s\S]*?\]\);/) || [''])[0];
  ok('T: \'inventory\' right after \'trucking\' in _RECORDS_KINDS', /'trucking', 'inventory'/.test(kinds), kinds.slice(-160));
  ok('T:   _fctRecordsRead(\'inventory\') reads _pollInventory', /kind === 'inventory'\) \{[\s\S]*?_pollInventory\(\)/.test(bodyOf('T', '_fctRecordsRead')));
  PAGES.slice(1).forEach(p => {
    const k = (src[p.name].match(/const _RECORDS_KINDS = [\s\S]*?\]\);/) || [''])[0];
    ok(`${p.name}: not a kind there (no inventory read) — a guard`, Boolean(k) && !/'inventory'/.test(k), k.slice(-120));
  });
}

console.log('\n[6] the leave prompt asks while an op is waiting or out; a page left sends what waits');
{
  ok('beforeunload sends what waits and asks while any is owed',
    /addEventListener\('beforeunload', e => \{\s*_invOpFlushAll\(true\);\s*if \(_invOpsOwed\(\) > 0\) \{\s*e\.preventDefault\(\);/.test(B));
  ok('pagehide sends what waits as keepalive, with the fields behind an op that is out (_invOpFlushAll(true, true) → _invOpLeaveSet)',
    /addEventListener\('pagehide', \(\) => _invOpFlushAll\(true, true\)\)/.test(B) && /if \(leaving\) _invOpLeaveSet\(id, q\);/.test(inBlock('_invOpFlushAll'))
    && /const body = \{ rid: _invOpTab \+ '\.' \+ \(\+\+_invOpN\), op: 'set', id, fields \};/.test(inBlock('_invOpLeaveSet'))
    && /_invOpSend\(id, q, \{ body, fields: names, tries: 0, timer: null \}, true\);/.test(inBlock('_invOpLeaveSet')));
  const leave = inBlock('_invOpLeaveSet');
  ok('  in the order changed (_invOpByEdit; review money F2); behind an add out, the entry whole in an add of its own (O-7); a ✕ owed behind an op out under its own request id (O-1)',
    /const names = _invOpByEdit\(q, /.test(leave) && /if \(q\.out\.body\.op === 'add'\) \{\s*_invOpSend\(id, q, \{ body: Object\.assign\(\{ rid: _invOpTab \+ '\.' \+ \(\+\+_invOpN\) \}, _invOpAddBody\(id, en\)\)/.test(leave)
    && /_invOpSend\(id, q, \{ body: \{ rid: q\.removeRid, op: 'remove', id \}, fields: \[\], tries: 0, timer: null \}, true\);/.test(leave), short(leave || null));
  ok('  as keepalive only while it fits (_keepaliveTake)', /keepalive && typeof _keepaliveTake === 'function' \? _keepaliveTake\(init\.body\) : null/.test(inBlock('_invOpSend')));
  ok('a hidden tab, the cursor leaving the tab\'s boxes and the network back send too',
    /visibilityState === 'hidden'\) _invOpFlushAll\(\)/.test(B) && /root\.addEventListener\('focusout', \(\) => \{\s*_invOpFlushAll\(\);/.test(B)
    && /addEventListener\('online', \(\) => \{[\s\S]*?_invOpResend\(id, q, q\.out\)/.test(B));
}

console.log('\n[7] deleted on another screen: a line that says so');
{
  const ans = inBlock('_invOpAnswer');
  ok('a set answered Gone (409) is dropped with "… so your change to it was not kept." (_invOpDropGone([id], \'change\'))',
    /op === 'set' && status === 409 && err === 'Gone'\) \{\s*_invOpDropGone\(\[id\], 'change'\);/.test(ans), short(ans || null));
  const drop = inBlock('_invOpDropGone');
  ok('  the line is _trOpGoneWords(\'inventory entry\', …), the page\'s red notice', /_jobNotice\('inv-gone:' \+ \[\.\.\.goneIds\]\.join\(','\), _trOpGoneWords\('inventory entry', 'inventory entries', numbers, how\)\)/.test(drop),
    short(drop || null));
  const words = fnSource(region('T', '/* ══ TICKET OPS: begin', '/* ══ TICKET OPS: end') || '', '_trOpGoneWords') || '';
  ok('  whose words are "… was deleted on another screen, so your change to it was not kept." / "… so any change to it here was not kept."',
    /was deleted on another screen, so \$\{how === 'change' \? 'your change to it was not kept' : 'any change to it here was not kept'\}\./.test(words), short(words || null));
  const ia = bodyOf('T', '_invListAnswer');
  ok('the whole save\'s deleted: [ids] end in that line too (\'list\'; P-BR-P-7) and let go of their ops',
    /_trOpGoneWords\('inventory entry', 'inventory entries', numbers, 'list'\)/.test(ia) && /_invOpForget\(/.test(ia), short(ia || null));
}

console.log('\n[8] a change refused: said in the server\'s words; back to what was last saved');
{
  const ref = inBlock('_invOpRefused');
  ok('a set: "Your change to inventory entry N was not saved: <words> It is back to what was last saved." (_invOpPutBack)',
    /`Your change to \$\{num \? 'inventory entry ' \+ num : 'an inventory entry'\} was not saved: \$\{w\}\$\{back \? ' It is back to what was last saved\.' : ''\}`/.test(ref)
    && /const back = en && !q\.removed \? _invOpPutBack\(en, q, out\) : false;/.test(ref), short(ref || null));
  ok('  a ✕: "Inventory entry N was not deleted: <words> It is back in the list.", the entry put back where it was',
    /was not deleted: \$\{w\} It is back in the list\./.test(ref) && /inventoryEntries\.splice\(Math\.min\(back\.at, inventoryEntries\.length\), 0, back\.en\)/.test(ref));
  ok('  an add: "The new inventory entry N was not added: <words>", the entry off the list', /`The new inventory entry\$\{num \? ' ' \+ num : ''\} was not added: \$\{w\}`/.test(ref));
  const back = inBlock('_invOpPutBack');
  ok('_invOpPutBack: the fields sent, but those changed since, as the server last gave them (_invOpSaved); a job with its row link',
    /_invOpSaved\.get\(String\(en\.id\)\)/.test(back) && /names = names\.concat\(\['inv_row_id'\]\)/.test(back) && /_invOpMirror\(en, onRow, q\)/.test(back), short(back || null));
  ok('  in its box even with the cursor in it (_invOpShow(en, k, true); review browsers F2)', /if \(!_invOpShow\(en, k, true\)\) draw = true;/.test(back)
    && /if \(el === document\.activeElement && !force\) return false;/.test(inBlock('_invOpShow')), short(back || null));
}

console.log('\n[9] level 3 and admin only');
{
  ok('no op below level 3 (_invOpOn: perm.canSeeJobCost)', /perm\.canSeeJobCost === false/.test(inBlock('_invOpOn')), short(inBlock('_invOpOn') || null));
  ok('  nothing loaded below level 3 (loadInventoryEntries) — a guard', /if \(typeof perm !== 'undefined' && Boolean\(perm\) && perm\.canSeeJobCost === false\) return;/.test(bodyOf('T', 'loadInventoryEntries')));
  ok('  nor read by the minute (_pollInventory) — a guard', /perm\.canSeeJobCost === false\) return;/.test(bodyOf('T', '_pollInventory')));
  const vis = (src.T.match(/visibleTabs: \(r === 'level1'\)[\s\S]*?: null,/) || [''])[0];
  const sets = vis.match(/new Set\(\[[^\]]*\]\)/g) || [];
  ok('  the tab hidden for level 1, level 2 and sales (visibleTabs) — a guard', sets.length === 3 && sets.every(s => !/'inventory'/.test(s)), vis);
  ok('  the canSeeJobCost rule: admin and level 3 — a guard', /canSeeJobCost: {4}\['admin', 'level3'\]\.includes\(r\),/.test(src.T));
  ok('the tab\'s button on tracker.html only — a guard', /<button class="tab-btn" +data-tab="inventory">Infill Inventory<\/button>/.test(src.T)
    && PAGES.slice(1).every(p => !/class="tab-btn"[^>]*data-tab="inventory"/.test(src[p.name])));
}

console.log('\n[10] FCT_PAGE_REV \'11\'; Kiewit Mansio up to date; the shared blocks unchanged');
PAGES.forEach(p => {
  const m = src[p.name].match(/const FCT_PAGE_REV = '(\d+)'/);
  ok(`${p.name}: FCT_PAGE_REV is '11'`, Boolean(m) && m[1] === '11', m ? m[1] : 'missing');
});
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-kiewit-mansio.js'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  ok('build-kiewit-mansio.js --check passes', r.status === 0, (r.stdout + r.stderr).trim().slice(-300));
  const feed = Object.fromEntries(PAGES.map(p => [p.name, region(p.name, '/* ══ DAILY ROWS FEED: begin', '/* ══ DAILY ROWS FEED: end')]));
  ok('the DAILY ROWS FEED block: the same on all four', allSame(feed), hashes(feed));
  const tops = Object.fromEntries(PAGES.map(p => [p.name, region(p.name, '/* ══ TICKET OPS: begin', '/* ══ TICKET OPS: end')]));
  ok('the TICKET OPS block: the same on all four', allSame(tops), hashes(tops));
  const po = Object.fromEntries(PAGES.slice(0, 3).map(p => {
    const s = src[p.name];
    const a = s.indexOf('/* ── Daily Tracking → Purchase Orders');
    const b = a < 0 ? -1 : s.indexOf('function _subCodeOpts(po) {', a);
    return [p.name, a < 0 || b < 0 ? null : s.slice(a, b)];
  }));
  ok('the purchase-order block: the same on T, P and K1', po.T && po.T === po.P && po.T === po.K1, `T ${short(po.T)}, P ${short(po.P)}, K1 ${short(po.K1)}`);
}

console.log('\n[11] the review\'s fixes (PR 6 G7 fix pass): where each is made');
{
  const pump = inBlock('_invOpPump');
  ok('a set\'s fields in the order last changed (q.at, _invOpByEdit; money F1)', /fields = _invOpByEdit\(q, \[\.\.\.q\.ready\]\);/.test(pump)
    && /q\.at\.set\(f, \+\+_invOpEditN\);/.test(inBlock('_invOpSet')), short(pump || null));
  ok('  rowFields where a pick\'s fill-ins ride with it (_invOpRowFields: the fields q.sync names; money F3)', /if \(onRow\) body\.rowFields = onRow;/.test(pump)
    && /const onRow = mapped\.filter\(f => q\.sync\.has\(f\)\);/.test(inBlock('_invOpRowFields')), short(inBlock('_invOpRowFields') || null));
  const rm = inBlock('_invOpRemove'), going = inBlock('_invOpRowGoing');
  ok('the ✕ and a job change mark the row the server deletes deleted at once (_invOpRowGoing: _drMarkDeleted, _drDeleting) and a remove waits once for a save of the row out (_invOpRowOut; O-3)',
    /_invOpRowGoing\(q, en\);/.test(rm) && /if \(fields\.includes\('project_id'\)\) _invOpRowGoing\(q, en\);/.test(pump)
    && /_drMarkDeleted\(row\);/.test(going) && /_drDeleting\(row\);/.test(going)
    && /if \(!keepalive && q\.removed && q\.removed\.en && _invOpRowOut\(id, q, q\.removed\.en\)\) return;/.test(pump), short(rm || null));
  ok('  refused: the mark let go of (_invOpRowBack(q, false) in _invOpRefused, for a ✕ and a job change); a job change answered: let go of unless the server deleted the row',
    (inBlock('_invOpRefused').match(/_invOpRowBack\(q, false\);/g) || []).length === 2
    && /_invOpRowBack\(q, Boolean\(q\.rowGone\) && deleted\.includes\(q\.rowGone\)\);/.test(inBlock('_invOpTake')));
  ok('  the fallback puts a copy the server never took after its source, where today\'s code puts it (q.after)',
    /if \(after != null\) q\.after = String\(after\);/.test(inBlock('_invOpAdd')) && /inventoryEntries\.splice\(inventoryEntries\.indexOf\(src\) \+ 1, 0, en\);/.test(inBlock('_invOpFallback')));
  ok('a set answered Gone with the ✕ owed here: the remove goes next, no line (O-1)', /op === 'set' && status === 409 && err === 'Gone' && q\.remove\) \{/.test(inBlock('_invOpAnswer')));
  ok('a whole save held while its copy would date its read before an answer taken here (_invOpStale), the list read first (_invOpRead; O-2)',
    /if \(!owed && !_invOpStale\(\)\) return false;/.test(inBlock('_invOpHolds')) && /if \(!owed\) _invOpRead\(0\);/.test(inBlock('_invOpHolds'))
    && /a\.at && a\.at > marker/.test(inBlock('_invOpStale')) && /apiGetChecked\('fct_inventory'\)/.test(inBlock('_invOpRead')), short(inBlock('_invOpStale') || null));
  ok('  and built on that read with this page\'s own changes (_invOpWholeList → _invOpOnRead)', /if \(read && read\.seq > _invOpTakeSeq\) return _invOpOnRead\(list, read\.list\);/.test(inBlock('_invOpWholeList'))
    && /if \(saved && Object\.prototype\.hasOwnProperty\.call\(saved, k\) && same\(p\[k\], saved\[k\]\)\) return;/.test(inBlock('_invOpOnRead')), short(inBlock('_invOpOnRead') || null));
  ok('a read carrying a job change out made takes its row link (_invOpBlend; O-5)', /if \(f === 'project_id' && !made\) keys\.add\('inv_row_id'\);/.test(inBlock('_invOpBlend')));
  const copy = bodyOf('T', 'copyINV');
  ok('the copy by op at the end of the list, where the server puts it (O-6)', /if \(viaOp\) inventoryEntries\.push\(copy\); else inventoryEntries\.splice\(idx \+ 1, 0, copy\);/.test(copy), short(copy || null));
  const kept = "if (typeof _drawKeepingScroll === 'function') _drawKeepingScroll('inventory-root', renderInventoryTab); else renderInventoryTab();";
  const change = listener('T', CHANGE_AT);
  const n = (s, x) => s.split(x).length - 1;
  const drawn = s => (s.match(/\brenderInventoryTab\(\)/g) || []).length;
  ok('+ New Entry, the copy, the ✕ and a job pick draw the tab keeping its sideways scroll (browsers F3)', n(bodyOf('T', 'addINV'), kept) === 1
    && n(copy, kept) === 1 && n(bodyOf('T', 'deleteINV'), kept) === 2 && change.includes(`if (field === 'project_id') { ${kept} }`)
    && drawn(bodyOf('T', 'addINV') + copy + bodyOf('T', 'deleteINV')) === 4);
}

console.log('\n[12] R the Trucking tab\'s G5b reviews\' fixes, made the same way here');
{
  ok('F1: an entry a whole save puts back is kept as this page has it by the reads until that save is answered (_invOpBack, _invOpListOut), the reads going on; one sent before a save went is not taken (_invOpSaveEpoch)',
    /_invOpBack\.set\(id, null\);\s*if \(typeof saveInventoryEntries === 'function'\) saveInventoryEntries\(\);/.test(inBlock('_invOpAnswer'))
    && /\|\| _invOpBack\.has\(id\);/.test(inBlock('_invOpHeld')) && /if \(mine\.has\(id\) && _invOpBack\.has\(id\)\) \{ out\.push\(mine\.get\(id\)\); return; \}/.test(inBlock('_invOpMerge'))
    && /_invOpBack\.delete\(id\);/.test(inBlock('_invOpDropGone')) && /_invOpSaveEpoch\+\+;/.test(inBlock('_invOpWholeList')) && !/_invOpSaveHeld/.test(B)
    && /const answered = typeof _invOpListOut === 'function' \? _invOpListOut\(\) : null;/.test(bodyOf('T', 'saveInventoryEntries'))
    && /if \(answered && done && typeof done\.then === 'function'\) done\.then\(answered, answered\);/.test(bodyOf('T', 'saveInventoryEntries'))
    && !/held/.test(bodyOf('T', '_pollInventory')) && /if \(typeof _invOpSaveEpoch === 'number' && _invOpSaveEpoch !== saveEpoch\) return;/.test(bodyOf('T', '_pollInventory')));
  ok('G5c O1, O2: a job change refused while a ✕ or another job change waits leaves the row marked for that op; what was changed since goes on the row\'s copy (_invOpMirror)',
    /if \(job && !\(q\.remove \|\| q\.ready\.has\('project_id'\) \|\| q\.wait\.has\('project_id'\)\)\) _invOpRowBack\(q, false\);/.test(inBlock('_invOpRefused'))
    && /_invOpMirror\(en, \[\.\.\.q\.wait\.keys\(\), \.\.\.q\.ready\]\.filter\(f => q\.sync\.has\(f\)\), q\);/.test(inBlock('_invOpRefused'))
    && /if \(q\.removed && q\.removed\.en\) _invOpRowGoing\(q, q\.removed\.en\);/.test(inBlock('_invOpPump')) && /if \(q\.rowGone\) _invOpRowBack\(q, false\);/.test(inBlock('_invOpPump')));
  ok('F2: that read refused (a 4xx but 408 or 429): the saves held go as they are (_invOpReadRefused)',
    /status >= 400 && status < 500 && status !== 408 && status !== 429/.test(inBlock('_invOpRead')) && /_invOpReadRefused = true;/.test(inBlock('_invOpRead'))
    && /if \(_invOpOff \|\| _invOpReadRefused\) return false;/.test(inBlock('_invOpStale')), short(inBlock('_invOpRead') || null));
  ok('F3: a ✕ or job change keeps what its mark drops, and refused sends it then (the ticket ops\' _trOpRowKeep, _trOpRowLetGo)',
    /q\.rowKept = typeof _trOpRowKeep === 'function' \? _trOpRowKeep\(row\) : null;/.test(inBlock('_invOpRowGoing'))
    && /_trOpRowLetGo\(row, kept\); return;/.test(inBlock('_invOpRowBack')));
  ok('F4: the answer\'s rows go to _trOpRows with the op\'s sentSeq (a later read\'s row not written over)', /_trOpRows\(took, deleted, sentSeq\);/.test(inBlock('_invOpRows')));
  ok('F6: an answer to an op sent beside the one out: the rows it deleted leave Daily Tracking',
    /j\.deleted\.length && typeof _trOpRows === 'function'\) _trOpRows\(\[\], j\.deleted\);/.test(inBlock('_invOpSend')));
  ok('browsers F1: a refused pick of what the summary is worked out from is set in its picker as well as drawn (_invOpShow with force)',
    /if \(summary && !force\) return false;/.test(inBlock('_invOpShow')) && /return !summary;/.test(inBlock('_invOpShow')));
}

console.log('\n[13] R the Running Inventory cards and the Totals follow typing, in place (SFX-10)');
{
  const draw = bodyOf('T', 'renderInventoryTab');
  const refresh = bodyOf('T', '_invSummaryRefresh');
  const cards = bodyOf('T', '_invSummaryHTML'), cells = bodyOf('T', '_invTotalsCells');
  ok('T: the cards built by _invSummaryHTML (every entry, by rubber type) and the Totals cells by _invTotalsCells, outside the block',
    /inventoryEntries\.forEach\(e => \{/.test(cards) && /const rt = \(e\.rubber_type \|\| ''\)\.trim\(\) \|\| '\(unspecified\)';/.test(cards)
    && /let totHours = 0, totEE = 0, totBags = 0, totLbs = 0, totEquipH = 0, totEquip = 0, totMat = 0, totJob = 0;/.test(cells)
    && !inBlock('_invSummaryHTML') && !inBlock('_invTotalsCells') && !inBlock('_invSummaryRefresh'), `${short(cards || null)} ${short(cells || null)}`);
  ok('  renderInventoryTab draws them in boxes with ids (inv-summary, inv-totals, inv-breakdown) and keeps the rows it draws (_invDrawnIds)',
    /const summaryHTML = _invSummaryHTML\(\);/.test(draw) && /<div id="inv-summary" style="display:flex;flex-wrap:wrap;gap:0\.75rem">\$\{summaryHTML\}<\/div>/.test(draw)
    && /<tr id="inv-totals" style="background:#0d1a0d;position:sticky;top:0;z-index:4">\s*\$\{_invTotalsCells\(entries\)\}\s*<\/tr>/.test(draw)
    && /<div id="inv-breakdown" style="overflow-x:auto">\$\{_invBreakdownHTML\(_invYear\)\}<\/div>/.test(draw)
    && /_invDrawnIds = new Set\(entries\.map\(e => String\(e\.id\)\)\);/.test(draw) && draw.indexOf('_invDrawnIds = ') < draw.indexOf('_invTotalsCells(entries)'), short(draw || null));
  ok('_invSummaryRefresh: on the Infill Inventory tab only, and not below level 3 (the load\'s and the minute\'s read\'s rule) — a guard',
    /if \(typeof activeTab === 'undefined' \|\| activeTab !== 'inventory'\) return;/.test(refresh)
    && /if \(typeof perm !== 'undefined' && perm && perm\.canSeeJobCost === false\) return;/.test(refresh), short(refresh || null));
  const writesTo = (refresh.match(/(\w+)\.innerHTML = /g) || []).map(x => x.split('.')[0]);
  ok('  it rewrites the three boxes alone: the cards from every entry, the Totals from the rows drawn (newest first, the draw\'s order), the Breakdown only when open',
    JSON.stringify(writesTo) === '["cards","tot","bd"]' && /getElementById\('inv-summary'\)/.test(refresh) && /getElementById\('inv-totals'\)/.test(refresh)
    && /getElementById\('inv-breakdown'\)/.test(refresh) && /cards\.innerHTML = _invSummaryHTML\(\);/.test(refresh)
    && /_invTotalsCells\(inventoryEntries\.filter\(e => e && _invDrawnIds\.has\(String\(e\.id\)\)\)\.reverse\(\)\)/.test(refresh)
    && /const entries = \[\.\.\.applyINVFilters\(\)\]\.reverse\(\);/.test(draw)
    && /if \(bd && _invBreakdownOpen\) bd\.innerHTML = _invBreakdownHTML\(_invYear\);/.test(refresh), writesTo);
  ok('  and draws and sends nothing (no renderInventoryTab, no _drawKeepingScroll, no request, no save, no op)',
    Boolean(refresh) && !/renderInventoryTab|_drawKeepingScroll|fetch\(|api\w*\(|save\w*\(|_invOp\w*\(|_syncINV|drP\w*\(|drDelete/.test(refresh), short(refresh || null));
  const input = listener('T', INPUT_AT), change = listener('T', CHANGE_AT);
  const call = "if (typeof _invSummaryRefresh === 'function') _invSummaryRefresh();";
  ok('the input listener refreshes after the row\'s own cells, before the op is handed the field',
    input.split(call).length === 2 && input.indexOf(call) > input.indexOf("if (jobEl) jobEl.textContent = '$' + fmt(jobCost);")
    && input.indexOf(call) < input.indexOf('_invOpSet('), short(input || null));
  const pickCall = "if (field !== 'project_id' && typeof _invSummaryRefresh === 'function') _invSummaryRefresh();";
  ok('the change listener refreshes for a pick but the job\'s (a job pick draws the tab), after the fill-ins, before the op branch',
    change.split(pickCall).length === 2 && change.indexOf(pickCall) > change.indexOf("if (field === 'equipment') {")
    && change.indexOf(pickCall) < change.indexOf("if (typeof _invOpOn === 'function' && _invOpOn()) {"), short(change || null));
  const cellsFn = inBlock('_invOpCells'), drawFn = inBlock('_invOpDraw');
  ok('in the block, one line each: the end of _invOpCells (an answer or a put back moving a money cell) and _invOpDraw\'s held-back branch (a draw waiting for the cursor)',
    (B.match(/_invSummaryRefresh/g) || []).length === 4
    && cellsFn.endsWith("set('inv-lbs-', lbs ? fmt(lbs, 0) : '—');\n  " + call + '\n}')
    && drawFn.includes('if (_invOpEditing()) { _invOpUndrawn = true; ' + call + ' return; }')
    && drawFn.includes("_invOpUndrawn = false;\n  if (typeof _drawKeepingScroll === 'function') _drawKeepingScroll('inventory-root', renderInventoryTab); else renderInventoryTab();"),
    `${short(cellsFn || null)} ${short(drawFn || null)}`);
  PAGES.slice(1).forEach(p => ok(`${p.name} (${p.file}): none of it (its renderInventoryTab, with no tab, left as it was)`,
    !/_invSummaryRefresh|_invSummaryHTML|_invTotalsCells|_invDrawnIds|id="inv-summary"|id="inv-totals"|id="inv-breakdown"/.test(src[p.name])
    && Boolean(bodyOf(p.name, 'renderInventoryTab'))));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
