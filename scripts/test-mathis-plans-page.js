#!/usr/bin/env node
'use strict';
/**
 * Plan sets in the Mathis page's Library drawer (mathis.html over mathis.js,
 * widget m8), in a real browser.
 *
 * Run: node scripts/test-mathis-plans-page.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *      SHOTS=<folder> also saves preview pictures there (stand-in data, a
 *      banner says so).
 *
 * The owner's words (2026-12-16): "it would be awesome if we can drop our
 * project plans in there and itll give info based on mathis review". This
 * first step files plan sets and lists their sheets; nothing reads the
 * drawings yet, and the drawer says so.
 *
 * What it holds the drawer to:
 *   - "Add a plan set" beside "Upload a file…", only where the listing says
 *     this login may (limits.plans.canAdd) and the widget has uploadPlanSet:
 *     not for a login that may not, not under an older server (no
 *     limits.plans), not under the m7 widget a browser may still hold;
 *   - its panel: a drop zone taking a zip or PDFs (a drop, or "Choose
 *     files…"), the limits, "For one big PDF, use a desktop or laptop.";
 *     filed with the drawer's own who-can-read choice, into the folder open;
 *     never for sales (the choice is refused before anything is sent);
 *   - progress while it goes ("Uploading sheet N of M", a progress bar,
 *     Stop), then "Filed as 3 plan sets · Merge back" and the sets' titles;
 *     Merge back merges them (and on a set's own row too, with the server's
 *     refusal in its words); a failure says what to do, and the half-sent set
 *     says how to carry on;
 *   - plan-set rows: "Plan set · 68 sheets · text only · 2 scans · 3 not read",
 *     no Download, a "Sheets" list (number, title, revision; "text only",
 *     "scan, not read yet" or "not read"; a sheet's problem); sheets the
 *     server could not read counted after filing too;
 *   - Stop goes away once the sheets are being filed (the server files them
 *     whatever the page does); Merge back refused keeps the focus;
 *   - a set left half sent: the row names how it was filed; "Add a plan set"
 *     never changes the choice above by itself (what is added next, a
 *     different set or an ordinary file, goes as the person chose), but
 *     lists each set left half sent here (sheets, size, when started, how
 *     filed) with "Use this filing", so the same files carry it on after a
 *     reload;
 *   - while a part waits on the server's check, the step says so; a set
 *     going into another folder than the one open says where, and offers
 *     the way there once filed; the line above the list never describes an
 *     earlier action meanwhile; leaving the page mid-upload asks first;
 *   - a sheet not read names its file and says what to do in a set's terms;
 *     a set none of whose text was read is never "text only";
 *   - a zip inside the zip, and a name a zip held twice, said after filing;
 *   - a division where the login is sales says to choose another;
 *   - the warning under a document uploaded the ordinary way that looks like
 *     a drawing;
 *   - names (set titles, sheet titles, file names) as text, never markup;
 *     the keyboard reaches and works all of it, with a visible green focus,
 *     Escape closes a panel before the drawer and gives the focus back;
 *     nothing runs past the drawer at 390 px;
 *   - a tab left open on the page before plan sets (3bb7e5d, m7) keeps
 *     working with plan sets in the list: no Download, Re-file to sales
 *     refused in the server's words, Delete works.
 *
 * Harness: the stub in test-plan-upload-browser.js (the plan-set contract),
 * invented names only. The test runs against whatever files sit beside it:
 * copied into a worktree of an older commit, it runs against that commit's
 * page and widget (and fails there).
 */
const path = require('path');
const fs = require('fs');
const T = require('./test-plan-upload-browser.js');

const HOSTILE = '<img src=x onerror="window.__pwned=1">Sample <b>bold</b> fields';
const PLAN_SALES = 'A plan set can’t be filed for sales. Choose “level 1 and up” or “level 3 and admins only” above.';
const DRAWING = 'This looks like a drawing. Text drawn as lines on it was not read. Add it as a plan set to have every sheet read.';
const GREEN = 'rgb(21, 128, 61)';

if (require.main === module) {
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
  main(chromium).catch(e => { console.error(e); process.exit(1); });
}

async function main(chromium) {
  let passed = 0, failed = 0;
  const ok = (l, c, d) => {
    if (c) { passed++; console.log('  ✓ ' + l); }
    else { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
  };
  const { server, S, base } = await T.startStub();
  const launch = { headless: true };
  if (process.env.PW_CHROMIUM) launch.executablePath = process.env.PW_CHROMIUM;
  const browser = await chromium.launch(launch);
  const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null;
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const EXPECTED = /Failed to load resource: (the server responded with a status of (400|403|404|409|413|422|429|500|502|503)|net::ERR_EMPTY_RESPONSE|net::ERR_CONNECTION)/;

  // Fixtures: a zip of three projects (two, three and one sheets).
  const TAGS = ['ALPHA', 'ALPHA', 'BRAVO', 'BRAVO', 'BRAVO', 'CHARLIE'];
  const entries = [];
  for (let i = 0; i < TAGS.length; i++) {
    entries.push({ name: 'Sample ' + TAGS[i] + ' - Page_' + (i + 1) + '.pdf', data: await T.sheetPdf({ number: 'C' + (i + 1) + '.0', title: 'SAMPLE SHEET ' + (i + 1) }) });
  }
  entries.push({ name: 'Sample readme.txt', data: Buffer.from('stand-in, not a sheet') });
  const ZIP3 = T.makeZip(entries);
  const ONE = await T.sheetPdf({ number: 'C1.0' });
  const SHEET_INFO = [
    { seq: 1, page: 1, number: 'C0.0', title: 'SAMPLE COVER SHEET', revision: '3', revisionDate: '2026-10-02', project: 'Sample Ballfield', words: 410, sizeBytes: 900000, scan: false, textOnly: true, problem: null, name: 'Sample Ballfield - Page_1.pdf' },
    { seq: 2, page: 2, number: 'C2.1', title: HOSTILE, revision: 'Rev B', revisionDate: '', project: 'Sample Ballfield', words: 980, sizeBytes: 1200000, scan: false, textOnly: true, problem: null, name: 'Sample Ballfield - Page_2.pdf' },
    { seq: 3, page: 3, number: null, title: null, revision: null, revisionDate: null, project: null, words: 0, sizeBytes: 2400000, scan: true, textOnly: true, problem: null, name: HOSTILE + '.pdf' },
    { seq: 4, page: 4, number: 'C4.3', title: 'SAMPLE DETAILS', revision: '1', revisionDate: '2026-09-14', project: 'Sample Ballfield', words: 0, sizeBytes: 800000, scan: false, textOnly: true, problem: 'This file can’t be read as a PDF — it may be damaged or only partly downloaded. Open it on your computer, save a fresh copy, and upload that.', name: 'Sample Ballfield - Page_4.pdf' },
  ];

  async function open(o = {}) {
    T.resetStub(S);
    if (o.setup) o.setup(S);
    S.widget = o.widget || 'current';
    const ctx = await browser.newContext(Object.assign({ viewport: o.viewport || { width: 1280, height: 900 }, deviceScaleFactor: o.shot ? 2 : 1 },
      o.phone ? { isMobile: true, hasTouch: true } : {}));
    const p = await ctx.newPage();
    p.setDefaultTimeout(8000);
    p.errors = [];
    p.dialogs = [];
    p.on('pageerror', e => p.errors.push('pageerror: ' + e.message));
    p.on('console', m => { if (m.type() === 'error' && !EXPECTED.test(m.text())) p.errors.push('console: ' + m.text()); });
    p.dialogTypes = [];
    p.on('dialog', d => { p.dialogs.push(d.message()); p.dialogTypes.push(d.type()); d.accept().catch(() => {}); });
    await p.addInitScript(() => {
      localStorage.setItem('fct_token', 't');
      localStorage.setItem('fct_user', JSON.stringify({ username: 'sample.user' }));
      localStorage.setItem('fct_mathis_scope_hint', 'done');
    });
    await p.addInitScript(T.FILE_HELPER);
    await p.goto(base + (o.page === 'old' ? '/old/mathis.html' : '/mathis.html'));
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function', null, { timeout: 8000 });
    if (o.drawer !== false) {
      await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
      await p.waitForFunction(() => document.querySelectorAll('#libList > li').length > 0);
    }
    return p;
  }
  const done = async p => { await p.context().close(); };
  const text = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return el ? el.textContent : null; }, sel);
  const visible = (p, sel) => p.evaluate(s => { const el = document.querySelector(s); return Boolean(el) && !el.hidden && el.getClientRects().length > 0; }, sel);
  const row = id => '#libList > li[data-key="d:' + id + '"]';
  async function shot(p, name) {
    if (!SHOTS) return;
    await p.evaluate(() => {
      if (document.getElementById('__shotBanner')) return;
      const b = document.createElement('div');
      b.id = '__shotBanner';
      b.textContent = 'PREVIEW — STAND-IN DATA, NOT DATAWATCH';
      b.style.cssText = 'position:fixed;left:50%;bottom:10px;transform:translateX(-50%);z-index:9999;background:#7c2d12;color:#fff;' +
        'font:600 12px/1 system-ui,sans-serif;letter-spacing:.04em;padding:7px 12px;border-radius:6px;pointer-events:none;white-space:nowrap';
      document.body.appendChild(b);
    });
    await p.waitForTimeout(250);
    await p.screenshot({ path: path.join(SHOTS, name) });
  }
  async function section(name, fn) {
    console.log('\n' + name);
    try { await fn(); } catch (e) { ok('(section ran to the end)', false, e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e)); }
  }
  async function openFolder7(p) {
    await p.click('#libList > li[data-key="f:7"] .lib-main');
    await p.waitForFunction(() => document.querySelector('#libCrumbs:not([hidden]) .lib-here'));
  }
  const releaseHeld = () => { S.holdPuts = false; S.holdAfter = null; S.held.splice(0).forEach(f => f()); };

  await section('"Add a plan set", where this login may and the widget can', async () => {
    const p = await open({ shot: true });
    ok('beside "Upload a file…", before "New folder"', await p.evaluate(() => {
      const b = document.getElementById('libPlanAdd');
      return !b.hidden && b.previousElementSibling === document.getElementById('libPick') && b.nextElementSibling === document.getElementById('libNewFolder')
        && b.textContent === 'Add a plan set' && b.getAttribute('aria-controls') === 'libPlanF' && b.getAttribute('aria-expanded') === 'false';
    }));
    ok('its panel is closed at first', !(await visible(p, '#libPlanF')));
    await p.click('#libPlanAdd');
    ok('opened: the drop zone, "Choose files…", the limits, the desktop note', await visible(p, '#libPlanDrop')
      && (await text(p, '#libPlanPick')) === 'Choose files…'
      && (await text(p, '#libPlanLimits')) === 'Up to 200 sheets, 20 MB a sheet, 300 MB a set.'
      && (await p.evaluate(() => document.getElementById('libPlanF').textContent.includes('For one big PDF, use a desktop or laptop.')))
      && (await text(p, '#libPlanDrop strong')) === 'Drop a zip of sheets or the PDFs here');
    ok('  aria-expanded is true, the focus on "Choose files…"', await p.evaluate(() => document.getElementById('libPlanAdd').getAttribute('aria-expanded') === 'true'
      && document.activeElement === document.getElementById('libPlanPick')));
    ok('  the file picker takes several files, zips and PDFs', await p.evaluate(() => {
      const i = document.getElementById('libPlanFile');
      return i.multiple && /\.zip/.test(i.accept) && /\.pdf/.test(i.accept);
    }));
    await shot(p, '1-add-a-plan-set.png');
    await p.keyboard.press('Escape');
    ok('Escape closes the panel, not the drawer, and gives the focus back to the button', !(await visible(p, '#libPlanF'))
      && await p.evaluate(() => document.body.classList.contains('library') && document.activeElement === document.getElementById('libPlanAdd')
        && document.getElementById('libPlanAdd').getAttribute('aria-expanded') === 'false'));
    // New folder and the panel: one at a time.
    await p.click('#libPlanAdd');
    await p.click('#libNewFolder');
    ok('opening New folder closes the plan panel', !(await visible(p, '#libPlanF')) && await visible(p, '#libNewF'));
    await p.click('#libPlanAdd');
    ok('  and the other way round', await visible(p, '#libPlanF') && !(await visible(p, '#libNewF')));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);

    let q = await open({ setup: S => { S.canAdd = false; } });
    ok('not for a login the listing says may not add one (canAdd false)', !(await visible(q, '#libPlanAdd')) && await visible(q, '#libPick'));
    await done(q);
    q = await open({ setup: S => { S.noPlansLimits = true; } });
    ok('not under an older server (no limits.plans)', !(await visible(q, '#libPlanAdd')) && await visible(q, '#libPick'));
    await done(q);
    q = await open({ widget: 'm7' });
    ok('not under the m7 widget a browser may still hold (no uploadPlanSet)', await q.evaluate(() => typeof window.Mathis.library.uploadPlanSet !== 'function')
      && !(await visible(q, '#libPlanAdd')));
    ok('  its plan-set rows still read "Plan set · 68 sheets", with no Download and no Sheets', (await text(q, row(403) + ' .lib-m')).startsWith('Plan set · 68 sheets · text only')
      && await q.evaluate(r => { const b = [...document.querySelectorAll(r + ' .lib-acts .btn')].map(x => x.textContent); return !b.includes('Download') && !b.includes('Sheets') && !b.includes('Merge back') && b.includes('Delete'); }, row(403)));
    ok('  and no script errors', q.errors.length === 0, q.errors.join(' | '));
    await done(q);
  });

  await section('a zip of three projects, filed into the folder open', async () => {
    const p = await open({ shot: true });
    await openFolder7(p);
    await p.click('#libPlanAdd');
    ok('in the folder, the choice starts as the folder\'s own (Turf Management, level 1 and up)', await p.evaluate(() => {
      const t = document.getElementById('libTarget'), l = document.getElementById('libLevel');
      return t.options[t.selectedIndex].textContent === 'Turf Management' && l.value === 'basic';
    }));
    S.partBytes = 600;
    S.holdAfter = 5;
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => /^Uploading sheet \d of 6$/.test(document.getElementById('libPlanStep').textContent), null, { timeout: 15000 });
    await p.waitForTimeout(300);
    const prog = await p.evaluate(() => ({
      step: document.getElementById('libPlanStep').textContent,
      bytes: document.getElementById('libPlanBytes').textContent,
      now: Number(document.getElementById('libPlanBar').getAttribute('aria-valuenow')),
      vt: document.getElementById('libPlanBar').getAttribute('aria-valuetext'),
      stop: !document.getElementById('libPlanStop').hidden && document.getElementById('libPlanStop').getClientRects().length > 0,
      pickOff: document.getElementById('libPlanPick').disabled,
      focus: document.activeElement && document.activeElement.id,
      live: document.getElementById('libPlanLive').textContent,
    }));
    ok('while it goes: "Uploading sheet N of 6", the bytes, a progress bar that says the same', /^Uploading sheet \d of 6$/.test(prog.step)
      && / of [\d.]+ KB$/.test(prog.bytes) && prog.now > 0 && prog.now < 100 && prog.vt === prog.step, JSON.stringify(prog));
    ok('  Stop is offered (and has the focus), "Choose files…" waits', prog.stop && prog.pickOff && prog.focus === 'libPlanStop', JSON.stringify(prog));
    ok('  a screen reader hears the step once ("Uploading 6 sheets…"), not every part', prog.live === 'Uploading 6 sheets…', prog.live);
    const st = S.starts[0] || {};
    ok('plan_start: the folder open, filed with the drawer\'s choice', st.folderId === 7 && st.visibility === 'division' && st.division === 'turf' && st.minLevel === 'basic',
      JSON.stringify({ f: st.folderId, v: st.visibility, d: st.division, m: st.minLevel }));
    await shot(p, '2-uploading.png');
    releaseHeld();
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    const doneBox = await p.evaluate(() => {
      const b = document.getElementById('libPlanDone');
      return { lead: b.firstElementChild.textContent, items: [...b.querySelectorAll('li')].map(x => x.textContent),
        skipped: (b.querySelector('.lib-s') || {}).textContent, focus: document.activeElement && document.activeElement.id,
        prog: document.getElementById('libPlanProg').hidden };
    });
    ok('after it: "Filed as 3 plan sets · Merge back"', doneBox.lead === 'Filed as 3 plan sets · Merge back', doneBox.lead);
    ok('  the three sets by title, with their sheets', JSON.stringify(doneBox.items) === JSON.stringify(['“Sample Alpha Fields” — 2 sheets', '“Sample Bravo Fields” — 3 sheets', '“Sample Charlie Fields” — 1 sheet']),
      JSON.stringify(doneBox.items));
    ok('  the file that was not a PDF is named as skipped', doneBox.skipped === 'Skipped 1 file that is not a PDF: Sample readme.txt.', doneBox.skipped);
    ok('  the progress is gone; the focus is on Merge back (the Stop it was on went away)', doneBox.prog && doneBox.focus === 'libPlanMerge', doneBox.focus);
    const rows = await p.evaluate(() => [...document.querySelectorAll('#libList > li')].map(li => ({ key: li.dataset.key,
      t: li.querySelector('.lib-t') && li.querySelector('.lib-t').textContent, m: li.querySelector('.lib-m') && li.querySelector('.lib-m').textContent,
      acts: [...li.querySelectorAll('.lib-acts .btn')].map(b => b.textContent) })));
    const sets = rows.filter(r => /^Sample (Alpha|Bravo|Charlie) Fields$/.test(r.t));
    ok('three plan-set rows in the folder, each "Plan set · N sheets · text only"', sets.length === 3 && sets.every(r => /^Plan set · \d sheets? · text only · filed by you · Turf Management — level 1 and up$/.test(r.m)),
      JSON.stringify(sets.map(r => r.m)));
    ok('  no Download on any; Sheets, Merge back and Delete on each', sets.every(r => !r.acts.includes('Download') && r.acts.includes('Sheets') && r.acts.includes('Merge back') && r.acts.includes('Delete')),
      JSON.stringify(sets.map(r => r.acts)));
    await p.evaluate(() => document.activeElement && document.activeElement.blur());
    await shot(p, '3-filed-as-3-plan-sets.png');
    // Merge back, from the line.
    await p.click('#libPlanMerge');
    await p.waitForFunction(() => /^Merged back/.test(document.getElementById('libPlanDone').textContent));
    ok('Merge back: plan_merge for one of them, and the line says so', S.merges.length === 1 && [...S.sets.keys()].length === 1
      && (await text(p, '#libPlanDone')) === 'Merged back into one plan set: “Sample Merged Plan Set”.', await text(p, '#libPlanDone'));
    ok('  one row is left in the folder, and the focus is on the line', await p.evaluate(() => [...document.querySelectorAll('#libList .lib-t')].filter(t => /Fields$|Merged/.test(t.textContent)).length === 1
      && document.activeElement === document.getElementById('libPlanDone')));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('Merge back on a set\'s own row, and the server\'s refusal', async () => {
    const p = await open();
    await p.click('#libPlanAdd');
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    await p.click('#libPlanAdd');                 // closed: the rows are what is left
    S.mergeRefuse = 'One of these plan sets was re-filed or moved since the split, so they can\u2019t be merged back.';
    const id = S.lib.docs.find(d => d.title === 'Sample Bravo Fields').id;
    await p.click(row(id) + ' [data-part="merge"]');
    await p.waitForFunction(r => /re-filed or moved/.test((document.querySelector(r + ' .lib-s.err') || {}).textContent || ''), row(id));
    ok('refused: the server\'s sentence under that row', (await text(p, row(id) + ' .lib-s.err')).startsWith('One of these plan sets was re-filed or moved since the split'));
    await p.waitForFunction(r => document.activeElement && document.activeElement.closest(r), row(id), { timeout: 3000 }).catch(() => {});
    ok('  the focus back on that row\'s Merge back once the list is drawn again (not its first button)', await p.evaluate(r => document.activeElement === document.querySelector(r + ' [data-part="merge"]'), row(id)),
      await p.evaluate(() => document.activeElement && (document.activeElement.textContent || document.activeElement.tagName)));
    S.mergeRefuse = null;
    const sid = S.lib.docs.find(d => d.title === 'Sample Charlie Fields').id;
    await p.click(row(sid) + ' [data-part="merge"]');
    await p.waitForFunction(() => /^Merged back/.test(document.getElementById('libLine').textContent));
    ok('merged: the line above the list says so, one row left', (await text(p, '#libLine')) === 'Merged back into one plan set: “Sample Merged Plan Set”.'
      && await p.evaluate(() => [...document.querySelectorAll('#libList .lib-t')].filter(t => /Fields$|Merged/.test(t.textContent)).length === 1));
    ok('  the focus on the merged set\'s row', await p.evaluate(() => { const li = document.activeElement && document.activeElement.closest('#libList > li'); return Boolean(li) && /Merged/.test(li.textContent); }));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('the drop zone', async () => {
    const p = await open();
    await p.click('#libPlanAdd');
    const over = await p.evaluate(() => {
      const dz = document.getElementById('libPlanDrop');
      const dt = new DataTransfer();
      dt.items.add(new File(['%PDF-1.4'], 'x.pdf', { type: 'application/pdf' }));
      dz.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      return dz.classList.contains('over');
    });
    ok('files dragged over it light it up', over);
    await p.evaluate(files => {
      const dz = document.getElementById('libPlanDrop');
      const dt = new DataTransfer();
      window.__files(files).forEach(f => dt.items.add(f));
      dz.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, [T.asFile('Sample two.pdf', ONE), T.asFile('Sample one.pdf', ONE)]);
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    ok('dropped PDFs go in, in name order', JSON.stringify(((S.starts[0] || {}).sheets || []).map(x => x.name)) === '["Sample one.pdf","Sample two.pdf"]'
      && (await text(p, '#libPlanDone')).startsWith('Filed as one plan set: “Sample Plan Set” — 2 sheets.'), await text(p, '#libPlanDone'));
    ok('  and the zone is no longer lit', await p.evaluate(() => !document.getElementById('libPlanDrop').classList.contains('over')));
    ok('a file dropped beside the zone is not opened by the browser in place of the page', await p.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'x.pdf'));
      const e = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
      document.querySelector('#libList').dispatchEvent(e);
      return e.defaultPrevented;
    }));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('never for sales', async () => {
    const p = await open();
    await p.selectOption('#libTarget', { label: 'Turf Management' });
    await p.selectOption('#libLevel', 'sales');
    await p.click('#libPlanAdd');
    ok('the panel says why, and "Choose files…" waits', (await text(p, '#libPlanWarn')) === PLAN_SALES
      && await p.evaluate(() => document.getElementById('libPlanPick').disabled && document.getElementById('libPlanDrop').classList.contains('off')));
    await p.evaluate(files => {
      const dt = new DataTransfer();
      window.__files(files).forEach(f => dt.items.add(f));
      document.getElementById('libPlanDrop').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    }, [T.asFile('Sample one.pdf', ONE)]);
    await p.waitForTimeout(300);
    ok('  a drop does nothing: nothing is sent', S.starts.length === 0 && S.calls.every(c => !c.body || c.body.action !== 'plan_start'));
    await p.selectOption('#libLevel', 'basic');
    ok('level 1 and up: offered again', (await text(p, '#libPlanWarn')) === '' && await p.evaluate(() => !document.getElementById('libPlanPick').disabled));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('plan-set rows, the sheet list, the drawing warning', async () => {
    const p = await open({ shot: true, setup: S => {
      S.sheetInfo = { 403: SHEET_INFO };
      S.lib.docs.find(x => x.id === 403).plan.unread = 3;
      const d = T.freshLibrary().docs.find(x => x.id === 403);
      S.lib.docs.push(Object.assign({}, d, { id: 404, title: 'Sample half-sent set', status: 'uploading',
        plan: { stage: 'uploading', sheetCount: 12, scans: 0, splitFrom: null, splitSiblings: [], textOnly: true } }));
      S.lib.docs.push(Object.assign({}, d, { id: 405, title: 'Sample unreadable set',
        plan: { stage: 'ready', sheetCount: 3, scans: 0, unread: 3, splitFrom: null, splitSiblings: [], textOnly: true } }));
      S.lib.docs.push(Object.assign({}, d, { id: 406, title: 'Sample scanned set',
        plan: { stage: 'ready', sheetCount: 2, scans: 2, unread: 0, splitFrom: null, splitSiblings: [], textOnly: true } }));
    } });
    ok('a set none of whose sheets could be read: "none read", never "text only"', (await text(p, row(405) + ' .lib-m')).startsWith('Plan set · 3 sheets · none read · filed by you'), await text(p, row(405) + ' .lib-m'));
    ok('  a set of scans only: not "text only" either', (await text(p, row(406) + ' .lib-m')).startsWith('Plan set · 2 sheets · 2 scans · filed by you'), await text(p, row(406) + ' .lib-m'));
    ok('"Plan set · 68 sheets · text only · 2 scans · 3 not read": the sheets the server could not read are counted', (await text(p, row(403) + ' .lib-m')).startsWith('Plan set · 68 sheets · text only · 2 scans · 3 not read · filed by you'), await text(p, row(403) + ' .lib-m'));
    const acts = await p.evaluate(r => [...document.querySelectorAll(r + ' .lib-acts .btn')].map(b => b.textContent), row(403));
    ok('  no Download; Sheets, Attach, Re-file, Move… and Delete', !acts.includes('Download') && acts[0] === 'Sheets' && acts.includes('Attach to next question') && acts.includes('Re-file') && acts.includes('Delete'),
      JSON.stringify(acts));
    ok('  no Merge back on a set that was never split', !acts.includes('Merge back'));
    await p.focus(row(403) + ' [data-part="sheets"]');
    await p.keyboard.press('Enter');
    await p.waitForFunction(r => document.querySelectorAll(r + ' .lib-sheets li').length === 4, row(403));
    const list = await p.evaluate(r => {
      const box = document.querySelector(r + ' .lib-sheetsf');
      return { head: box.querySelector('.lib-sheets-h').textContent, focus: document.activeElement === box.querySelector('.lib-sheets-h'),
        exp: document.querySelector(r + ' [data-part="sheets"]').getAttribute('aria-expanded'),
        items: [...box.querySelectorAll('.lib-sheets li')].map(li => li.textContent), imgs: box.querySelectorAll('img, b').length };
    }, row(403));
    ok('Sheets (keyboard): the list opens, the focus on its heading, aria-expanded true', list.focus && list.exp === 'true', JSON.stringify(list));
    ok('  the heading says what has been read: the text layer only, and counts the scan and the sheet not read', list.head === '4 sheets (1 scan, 1 not read). Read from each sheet’s text layer only: notes drawn as lines haven’t been read yet.', list.head);
    ok('  number, title, revision and date, "text only" (and no file name: its number and title find it)', list.items[0] === 'C0.0SAMPLE COVER SHEETRev 3 · 2026-10-02 · text only', list.items[0]);
    ok('  a revision already written "Rev B" is not doubled; a title with markup in it shows as text', list.items[1] === 'C2.1' + HOSTILE + 'Rev B · text only' && list.imgs === 0, list.items[1]);
    ok('  a scan: "Page 3", the file it came from (as text), "scan, not read yet"', list.items[2] === 'Page 3Title not read yet' + HOSTILE + '.pdf · scan, not read yet' && list.imgs === 0, list.items[2]);
    // The server's sentence was written for an ordinary upload ("…and
    // upload that"): its diagnosis stays, its instruction gives way to the
    // set's, so the sheet never carries two different things to do.
    ok('  a sheet the server could not read: its file named, "not read" (never "text only"), the server\'s diagnosis without its "upload that", and what to do in a set\'s terms',
      list.items[3] === 'C4.3SAMPLE DETAILSSample Ballfield - Page_4.pdf · Rev 1 · 2026-09-14 · not readThis file can’t be read as a PDF — it may be damaged or only partly downloaded.'
        + 'To have it read, save a fresh copy of “Sample Ballfield - Page_4.pdf”, add the set again with it, then delete this one.', list.items[3]);
    ok('  "not read" in the amber of "scan, not read yet", not the green of "text only"', await p.evaluate(r => {
      const tags = [...document.querySelectorAll(r + ' .lib-sheets .lib-tag')].map(t => getComputedStyle(t).color);
      return tags[3] === tags[2] && tags[3] !== tags[0];
    }, row(403)));
    ok('  read once, from the endpoint, under the library\'s rule (GET ?id=403&sheets=1)', S.calls.filter(c => /[?&]sheets=1/.test(c.url || '')).length === 1
      && S.calls.some(c => c.url === '/api/ai/mathis-library?id=403&sheets=1'));
    await p.locator(row(403)).scrollIntoViewIfNeeded();
    if (SHOTS) {
      await p.evaluate(() => document.activeElement.blur());
      await shot(p, '4-sheet-list.png');
      await p.focus(row(403) + ' .lib-sheets-h');
    }
    await p.keyboard.press('Escape');
    ok('Escape closes the list, not the drawer, and gives the focus back to Sheets', await p.evaluate(r => {
      const b = document.querySelector(r + ' [data-part="sheets"]');
      return document.body.classList.contains('library') && document.activeElement === b && b.getAttribute('aria-expanded') === 'false'
        && document.querySelector(r + ' .lib-sheetsf').hidden;
    }, row(403)));
    // The drawing warning.
    ok('the warning under a drawing uploaded the ordinary way', (await text(p, row(402) + ' .lib-drawing')) === DRAWING);
    ok('  and under nothing else', await p.evaluate(() => document.querySelectorAll('#libList .lib-drawing').length === 1));
    ok('  in the drawer\'s amber, not red', await p.evaluate(r => getComputedStyle(document.querySelector(r + ' .lib-drawing')).color === 'rgb(180, 83, 9)', row(402)));
    await p.locator(row(402)).scrollIntoViewIfNeeded();
    await shot(p, '5-drawing-warning.png');
    // A set left half sent.
    ok('a set left half sent says how to carry on, naming how it was filed, and offers no Sheets', (await text(p, row(404) + ' .lib-s.err')) === 'Upload not finished. To carry on, add the same files as a plan set again, filed as “Turf Management — level 1 and up”.'
      && await p.evaluate(r => ![...document.querySelectorAll(r + ' .lib-acts .btn')].some(b => b.textContent === 'Sheets'), row(404)));
    ok('nothing ran from a name', await p.evaluate(() => window.__pwned === undefined));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a failure, and Stop', async () => {
    const p = await open();
    await p.addScriptTag({ url: '/plan-upload.js?v=p1' });
    await p.evaluate(() => { window.MathisPlanUpload.config.retryDelays = [20, 40]; });
    await p.click('#libPlanAdd');
    S.partBytes = 600;
    S.dropAfter = 4;
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => document.getElementById('libPlanMsg').textContent, null, { timeout: 15000 });
    const f = await p.evaluate(() => ({ msg: document.getElementById('libPlanMsg').textContent, prog: document.getElementById('libPlanProg').hidden,
      focus: document.activeElement && document.activeElement.id, done: document.getElementById('libPlanDone').hidden,
      live: document.getElementById('libPlanLive').textContent }));
    ok('a dropped connection: the sentence says to pick the same files again', /connection dropped/.test(f.msg) && /Pick the same files again to carry on/.test(f.msg), f.msg);
    ok('  in red, said once to a screen reader, the focus back on "Choose files…"', f.prog && f.done && f.focus === 'libPlanPick' && f.live === f.msg
      && await p.evaluate(() => getComputedStyle(document.getElementById('libPlanMsg')).color === 'rgb(220, 38, 38)'), JSON.stringify(f));
    ok('  the half-sent set is in the list, saying how to carry on', await p.evaluate(() => [...document.querySelectorAll('#libList .lib-s.err')]
      .some(e => e.textContent === 'Upload not finished. To carry on, add the same files as a plan set again, filed as “Only me”.')));
    S.dropAfter = null;
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    ok('the same files again: it carries on and files them', S.sets.size === 1 && (await text(p, '#libPlanDone')).startsWith('Filed as 3 plan sets'));
    ok('  the error is gone', (await text(p, '#libPlanMsg')) === '');
    // Stop.
    S.holdAfter = S.putCount + 2;
    await p.setInputFiles('#libPlanFile', { name: 'Sample two.pdf', mimeType: 'application/pdf', buffer: await T.multiPdf(4) });
    await p.waitForFunction(() => !document.getElementById('libPlanProg').hidden && /^Uploading sheet/.test(document.getElementById('libPlanStep').textContent), null, { timeout: 15000 });
    await p.click('#libPlanStop');
    releaseHeld();
    await p.waitForFunction(() => document.getElementById('libPlanMsg').textContent, null, { timeout: 15000 });
    ok('Stop: "The upload was stopped. Pick the same files again…"', /^The upload was stopped\. Pick the same files again/.test(await text(p, '#libPlanMsg')), await text(p, '#libPlanMsg'));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('Stop goes away once the sheets are being filed', async () => {
    const p = await open();
    await p.click('#libPlanAdd');
    S.holdFinish = true;
    await p.setInputFiles('#libPlanFile', [{ name: 'Sample one.pdf', mimeType: 'application/pdf', buffer: ONE }, { name: 'Sample two.pdf', mimeType: 'application/pdf', buffer: ONE }]);
    await p.waitForFunction(() => /^Filing 2 sheets/.test(document.getElementById('libPlanStep').textContent), null, { timeout: 15000 });
    const f = await p.evaluate(() => ({ stop: !document.getElementById('libPlanStop').hidden && document.getElementById('libPlanStop').getClientRects().length > 0,
      focus: document.activeElement && document.activeElement.id, step: document.getElementById('libPlanStep').textContent }));
    ok('"Filing 2 sheets…": no Stop (the server files them whatever the page does)', !f.stop, JSON.stringify(f));
    ok('  the focus Stop had is on the progress bar, which says the step', f.focus === 'libPlanBar'
      && await p.evaluate(() => document.getElementById('libPlanBar').getAttribute('aria-valuetext') === document.getElementById('libPlanStep').textContent), JSON.stringify(f));
    releaseHeld();
    S.holdFinish = false;
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    ok('  then filed, said so, once', S.finishes.length === 1 && (await text(p, '#libPlanDone')).startsWith('Filed as one plan set'), await text(p, '#libPlanDone'));
    // The next one offers Stop again.
    S.holdAfter = S.putCount;
    await p.setInputFiles('#libPlanFile', { name: 'Sample three.pdf', mimeType: 'application/pdf', buffer: ONE });
    await p.waitForFunction(() => /^Uploading sheet/.test(document.getElementById('libPlanStep').textContent), null, { timeout: 15000 });
    ok('  the next set offers Stop again, with the focus', await p.evaluate(() => !document.getElementById('libPlanStop').hidden && document.activeElement === document.getElementById('libPlanStop')));
    releaseHeld();
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('sheets the server could not read, counted once filed', async () => {
    const p = await open({ setup: S => { S.unread = [1, 0, 1]; } });
    await p.click('#libPlanAdd');
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    const box = await p.evaluate(() => {
      const b = document.getElementById('libPlanDone');
      return { lead: b.firstElementChild.textContent, items: [...b.querySelectorAll('li')].map(x => x.textContent), warn: (b.querySelector('.lib-warn') || {}).textContent };
    });
    ok('the line still says "Filed as 3 plan sets · Merge back"', box.lead === 'Filed as 3 plan sets · Merge back', box.lead);
    ok('  each set counts its sheets not read', JSON.stringify(box.items) === JSON.stringify(['“Sample Alpha Fields” — 2 sheets, 1 not read', '“Sample Bravo Fields” — 3 sheets', '“Sample Charlie Fields” — 1 sheet, 1 not read']), JSON.stringify(box.items));
    ok('  and a warning says how many were not read, and where to look', box.warn === '2 sheets were not read, so Mathis can’t search their text yet. Open Sheets on a set to see which.', box.warn);
    const alpha = S.lib.docs.find(d => d.title === 'Sample Alpha Fields').id;
    ok('  the set\'s row counts it too', (await text(p, row(alpha) + ' .lib-m')).startsWith('Plan set · 2 sheets · text only · 1 not read · filed by you'), await text(p, row(alpha) + ' .lib-m'));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('Merge back refused, from the line: the focus stays on it', async () => {
    const p = await open();
    await p.click('#libPlanAdd');
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    S.mergeRefuse = 'One of these plan sets was re-filed or moved since the split, so they can\u2019t be merged back.';
    const lists = () => S.calls.filter(c => c.method === 'GET' && c.url === '/api/ai/mathis-library').length;
    const before = lists();
    await p.focus('#libPlanMerge');
    await p.keyboard.press('Enter');
    await p.waitForFunction(() => /re-filed or moved/.test(document.getElementById('libPlanDone').textContent));
    for (let i = 0; i < 80 && lists() === before; i++) await p.waitForTimeout(25);
    await p.waitForTimeout(150);
    const f = await p.evaluate(() => ({ focus: document.activeElement && (document.activeElement.id || document.activeElement.tagName), err: (document.querySelector('#libPlanDone .lib-s.err') || {}).textContent }));
    ok('the server\'s sentence in the line, and the list read again', /^One of these plan sets was re-filed or moved/.test(f.err || '') && lists() > before, JSON.stringify(f));
    ok('  the focus is back on Merge back once the list is drawn again (not lost to the page)', f.focus === 'libPlanMerge', f.focus);
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a set left half sent, carried on after the page was opened again', async () => {
    const p = await open();
    await p.addScriptTag({ url: '/plan-upload.js?v=p1' });
    await p.evaluate(() => { window.MathisPlanUpload.config.retryDelays = [20, 40]; });
    await p.selectOption('#libTarget', { label: 'Turf Management' });
    await p.selectOption('#libLevel', 'basic');
    await p.click('#libPlanAdd');
    S.partBytes = 600;
    S.dropAfter = 4;
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => document.getElementById('libPlanMsg').textContent, null, { timeout: 15000 });
    const sent1 = S.puts.length;
    S.dropAfter = null;
    // The page opened again: the choice above is back to its default.
    await p.reload();
    await p.waitForFunction(() => window.Mathis && window.Mathis.library && typeof window.Mathis.library.list === 'function');
    await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
    await p.waitForFunction(() => document.querySelectorAll('#libList > li').length > 0);
    const half = [...S.sets.values()][0].id;
    ok('opened again, the choice above reads "Only me" (its default at the top)', await p.evaluate(() => { const t = document.getElementById('libTarget'); return t.options[t.selectedIndex].textContent === 'Only me'; }));
    ok('  the half-sent set\'s row names how it was filed', (await text(p, row(half) + ' .lib-s.err')) === 'Upload not finished. To carry on, add the same files as a plan set again, filed as “Turf Management — level 1 and up”.', await text(p, row(half) + ' .lib-s.err'));
    await p.click('#libPlanAdd');
    const picked = () => p.evaluate(() => {
      const t = document.getElementById('libTarget'), l = document.getElementById('libLevel');
      return { target: t.options[t.selectedIndex].textContent, level: document.getElementById('libLevelRow').hidden ? '' : l.value,
        carry: document.getElementById('libPlanCarry').textContent, shown: !document.getElementById('libPlanCarry').hidden,
        focus: document.activeElement && (document.activeElement.id || document.activeElement.textContent) };
    });
    const opened = await picked();
    ok('"Add a plan set" opens without touching the choice above: still "Only me"', opened.target === 'Only me' && opened.level === '' && opened.focus === 'libPlanPick', JSON.stringify(opened));
    ok('  it lists the set left half sent: its sheets, size, when it was started, how it was filed, and "Use this filing"', opened.shown
      && /^A plan set you started here wasn’t finished\. To carry it on, add the same files again, filed as it was:6 sheets, [\d.]+ KB, started \d{1,2}:\d\d [AP]M, filed as “Turf Management — level 1 and up” · Use this filing$/.test(opened.carry),
      opened.carry);
    await p.focus('#libPlanCarry button');
    await p.keyboard.press('Enter');
    const used = await picked();
    ok('"Use this filing" (keyboard) sets the choice above to it (Turf Management, level 1 and up), and the focus goes to "Choose files…"',
      used.target === 'Turf Management' && used.level === 'basic' && used.focus === 'libPlanPick', JSON.stringify(used));
    ok('  the list says it is filed as chosen now', /filed as “Turf Management — level 1 and up” — as chosen above, so adding the same files again carries it on\.$/.test(used.carry), used.carry);
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    const total = S.sets.get(half).sheets.reduce((n, x) => n + x.partCount, 0);
    ok('the same files: the same set carried on (no second set), only what was missing sent, then filed',
      S.sets.size === 1 && S.starts.length === 2 && S.puts.length - sent1 < total && (await text(p, '#libPlanDone')).startsWith('Filed as 3 plan sets'),
      JSON.stringify({ sets: S.sets.size, starts: S.starts.map(x => [x.visibility, x.division, x.minLevel]), again: S.puts.length - sent1, total }));
    ok('  and the carry-on line is gone (nothing is half sent now)', await p.evaluate(() => document.getElementById('libPlanCarry').hidden));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('opening "Add a plan set" never changes who can read what is added next', async () => {
    const today = new Date(); today.setHours(10, 42, 0, 0);
    const half = (id, o) => Object.assign({}, T.freshLibrary().docs.find(x => x.id === 403), { title: 'Plan set', status: 'uploading', sizeBytes: 14 * 1048576,
      plan: { stage: 'uploading', sheetCount: 12, scans: 0, splitFrom: null, splitSiblings: [], textOnly: true }, createdAt: today.toISOString() }, { id }, o);
    const p = await open({ setup: S => { S.lib.docs.unshift(half(404, { visibility: 'division', division: 'turf', minLevel: 'basic' })); } });
    const choice = () => p.evaluate(() => {
      const t = document.getElementById('libTarget');
      return t.options[t.selectedIndex].textContent + (document.getElementById('libLevelRow').hidden ? '' : ' / ' + document.getElementById('libLevel').value);
    });
    ok('at the top the choice reads "Only me"', (await choice()) === 'Only me');
    await p.click('#libPlanAdd');
    ok('opened with a Turf set left half sent here: the choice still reads "Only me"', (await choice()) === 'Only me', await choice());
    ok('  the half-sent set is listed with what tells it apart, and how it was filed', /^A plan set you started here wasn’t finished\. .*:12 sheets, 14 MB, started 10:42 AM, filed as “Turf Management — level 1 and up” · Use this filing$/.test(await text(p, '#libPlanCarry')),
      await text(p, '#libPlanCarry'));
    await p.setInputFiles('#libPlanFile', { name: 'Sample other set.pdf', mimeType: 'application/pdf', buffer: ONE });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    const st = S.starts[0] || {};
    ok('an unrelated set added then is filed as chosen: Only me (not the half-sent set\'s Turf, level 1 and up)', st.visibility === 'private' && st.division === undefined && st.minLevel === undefined,
      JSON.stringify({ v: st.visibility, d: st.division, m: st.minLevel }));
    // Opened and closed again, then an ordinary upload: filed as chosen.
    await p.click('#libPlanAdd');
    await p.click('#libPlanAdd');
    ok('opened and closed again: still "Only me"', (await choice()) === 'Only me', await choice());
    await p.setInputFiles('#libFile', { name: 'Sample letter spec.pdf', mimeType: 'application/pdf', buffer: ONE });
    await p.waitForFunction(() => /Unknown action/.test(document.getElementById('libLine').textContent), null, { timeout: 15000 });
    const up = S.calls.find(c => c.body && c.body.action === 'start') || {};
    ok('  an ordinary "Upload a file…" then is filed as chosen: Only me', up.body && up.body.visibility === 'private' && up.body.division == null, JSON.stringify(up.body && { v: up.body.visibility, d: up.body.division }));
    // The line above the list said what that upload did; a plan set added next clears it.
    await p.click('#libPlanAdd');
    await p.setInputFiles('#libPlanFile', { name: 'Sample third set.pdf', mimeType: 'application/pdf', buffer: ONE });
    for (let i = 0; i < 300 && S.finishes.length < 2; i++) await p.waitForTimeout(25);
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden && document.getElementById('libPlanProg').hidden, null, { timeout: 15000 });
    ok('the line above the list no longer describes the earlier upload once a plan set goes in', (await text(p, '#libLine')) === '', await text(p, '#libLine'));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);

    // Two sets left half sent, both "Plan set": told apart, newest first, each with its own filing.
    const yesterday = new Date(today.getTime() - 86400000);
    const q = await open({ setup: S => {
      S.lib.docs.unshift(half(404, { visibility: 'division', division: 'turf', minLevel: 'basic', sizeBytes: 6 * 1048576, createdAt: yesterday.toISOString(),
        plan: { stage: 'uploading', sheetCount: 6, scans: 0, splitFrom: null, splitSiblings: [], textOnly: true } }));
      S.lib.docs.unshift(half(405, { visibility: 'division', division: 'paving', minLevel: 'full', sizeBytes: 9 * 1048576,
        plan: { stage: 'uploading', sheetCount: 6, scans: 0, splitFrom: null, splitSiblings: [], textOnly: true } }));
    } });
    await q.click('#libPlanAdd');
    const items = await q.evaluate(() => [...document.querySelectorAll('#libPlanCarry li')].map(li => li.textContent));
    const day = yesterday.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    ok('two sets left half sent: both listed, newest first, each by its size, start and filing', JSON.stringify(items) === JSON.stringify([
      '6 sheets, 9.0 MB, started 10:42 AM, filed as “Paving — level 3 and admins only” · Use this filing',
      '6 sheets, 6.0 MB, started ' + day + ', 10:42 AM, filed as “Turf Management — level 1 and up” · Use this filing']), JSON.stringify(items));
    ok('  still "Only me"', await q.evaluate(() => { const t = document.getElementById('libTarget'); return t.options[t.selectedIndex].textContent === 'Only me'; }));
    await q.click('#libPlanCarry li:nth-child(2) button');
    const after = await q.evaluate(() => ({ items: [...document.querySelectorAll('#libPlanCarry li')].map(li => li.textContent),
      t: document.getElementById('libTarget').options[document.getElementById('libTarget').selectedIndex].textContent, l: document.getElementById('libLevel').value }));
    ok('"Use this filing" on the older one sets the choice to Turf Management, level 1 and up; the other keeps its button',
      after.t === 'Turf Management' && after.l === 'basic' && /· Use this filing$/.test(after.items[0]) && /— as chosen above, so adding the same files again carries it on\.$/.test(after.items[1]),
      JSON.stringify(after));
    ok('no script errors', q.errors.length === 0, q.errors.join(' | '));
    await done(q);
  });

  await section('a part waiting on the server\'s check says so', async () => {
    const p = await open();
    await p.addScriptTag({ url: '/plan-upload.js?v=p1' });
    await p.evaluate(() => { Object.assign(window.MathisPlanUpload.config, { checkingDelayMs: 500, retryDelays: [20, 40] }); });
    await p.click('#libPlanAdd');
    // Every announcement, in order.
    await p.evaluate(() => {
      window.__live = [];
      const el = document.getElementById('libPlanLive');
      new MutationObserver(() => window.__live.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
    });
    // Both sheets wait, in turn, three times each (sent side by side, so the waits interleave).
    S.failNext = [1, 2, 1, 2, 1, 2].map(seq => ({ kind: 'put', checking: true, seq }));
    await p.setInputFiles('#libPlanFile', [{ name: 'Sample one.pdf', mimeType: 'application/pdf', buffer: ONE }, { name: 'Sample two.pdf', mimeType: 'application/pdf', buffer: ONE }]);
    await p.waitForFunction(() => /still being read on the server/.test(document.getElementById('libPlanStep').textContent), null, { timeout: 15000 });
    const w = await p.evaluate(() => ({ step: document.getElementById('libPlanStep').textContent, live: document.getElementById('libPlanLive').textContent,
      vt: document.getElementById('libPlanBar').getAttribute('aria-valuetext') }));
    ok('the step says the sheet is still being read on the server, and that it waits', /^Sheet [12] is still being read on the server — waiting for it…$/.test(w.step) && w.vt === w.step, JSON.stringify(w));
    ok('  said to a screen reader too', /^Sheet [12] is still being read on the server — waiting for it…$/.test(w.live), w.live);
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    ok('  then filed as usual', (await text(p, '#libPlanDone')).startsWith('Filed as one plan set') && S.failNext.length === 0, await text(p, '#libPlanDone'));
    const live = await p.evaluate(() => window.__live);
    const waits = live.filter(t => /still being read/.test(t));
    // Each sheet's first part: refused three times, then taken.
    const tries = [1, 2].map(seq => S.calls.filter(c => c.method === 'PUT' && c.seq === seq && c.part === 0).length);
    ok('  each sheet\'s wait is announced once, not again every time the two take turns', waits.length === 2 && new Set(waits).size === 2 && tries.join() === '4,4'
      && live.filter(t => /^Uploading \d+ sheets…$/.test(t)).length <= 1, JSON.stringify(live) + ' tries ' + tries);
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a set going into another folder than the one open', async () => {
    const p = await open();
    await openFolder7(p);
    await p.click('#libPlanAdd');
    S.partBytes = 600;
    S.holdAfter = 3;
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => /^Uploading sheet/.test(document.getElementById('libPlanStep').textContent), null, { timeout: 15000 });
    ok('in its own folder: no "going into" line', !(await visible(p, '#libPlanWhere')));
    await p.click('#libCrumbs button.lib-crumb');
    await p.waitForFunction(() => document.getElementById('libCrumbs').hidden || !document.querySelector('#libCrumbs .lib-here'));
    ok('the drawer at the top meanwhile: "This plan set is going into “Sample projects”."', (await visible(p, '#libPlanWhere')) && (await text(p, '#libPlanWhere')) === 'This plan set is going into “Sample projects”.',
      await text(p, '#libPlanWhere'));
    releaseHeld();
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    const d = await p.evaluate(() => ({ where: (document.querySelector('#libPlanDone .lib-where') || {}).textContent,
      here: [...document.querySelectorAll('#libList .lib-t')].map(t => t.textContent).filter(t => /Fields$/.test(t)) }));
    ok('filed: the line says where, with the way there; the sets are not in the list open', d.where === 'Filed in “Sample projects”. Open that folder' && d.here.length === 0, JSON.stringify(d));
    await p.click('#libPlanGo');
    await p.waitForFunction(() => document.querySelector('#libCrumbs:not([hidden]) .lib-here'));
    const there = await p.evaluate(() => ({ here: document.querySelector('#libCrumbs .lib-here').textContent,
      sets: [...document.querySelectorAll('#libList .lib-t')].map(t => t.textContent).filter(t => /Fields$/.test(t)).length,
      where: Boolean(document.querySelector('#libPlanDone .lib-where')), focusRow: Boolean(document.activeElement && document.activeElement.closest('#libList > li')) }));
    ok('"Open that folder": the folder, its three sets, the focus on one of them, and the line gone', there.here === 'Sample projects' && there.sets === 3 && !there.where && there.focusRow, JSON.stringify(there));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a division where this login is sales', async () => {
    const p = await open({ setup: S => { S.targets = [
      { visibility: 'private', division: null, name: 'Only me', maxLevel: null },
      { visibility: 'division', division: 'turf', name: 'Turf Management', maxLevel: 'sales' },
      { visibility: 'division', division: 'paving', name: 'Paving', maxLevel: 'full' }]; } });
    await p.selectOption('#libTarget', { label: 'Turf Management' });
    await p.click('#libPlanAdd');
    const w = await p.evaluate(() => ({ levels: [...document.getElementById('libLevel').options].map(o => o.value), warn: document.getElementById('libPlanWarn').textContent,
      off: document.getElementById('libPlanPick').disabled }));
    ok('only "everyone there, sales included" is offered there: the panel says to choose another, not a level it can\'t offer',
      JSON.stringify(w.levels) === '["sales"]' && w.off && w.warn === 'Your login is sales in Turf Management, and plan sets can’t be filed for sales. Choose “Only me” or another division above.', JSON.stringify(w));
    await p.selectOption('#libTarget', { label: 'Paving' });
    ok('  Paving with sales still chosen, where levels above are offered: the usual sentence', (await text(p, '#libPlanWarn')) === PLAN_SALES, await text(p, '#libPlanWarn'));
    await p.selectOption('#libLevel', 'basic');
    ok('  Paving, level 1 and up: offered again', (await text(p, '#libPlanWarn')) === '' && await p.evaluate(() => !document.getElementById('libPlanPick').disabled));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('leaving the page while a set is uploading asks first', async () => {
    const p = await open();
    await p.click('#libPlanAdd');
    S.partBytes = 600;
    S.holdAfter = 2;
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => /^Uploading sheet/.test(document.getElementById('libPlanStep').textContent), null, { timeout: 15000 });
    await p.close({ runBeforeUnload: true });
    for (let i = 0; i < 40 && !p.dialogTypes.length; i++) await new Promise(r => setTimeout(r, 50));
    ok('closing the tab mid-upload: the browser asks first (beforeunload)', p.dialogTypes.includes('beforeunload'), JSON.stringify(p.dialogTypes));
    releaseHeld();
    await done(p);
    const q = await open();
    await q.click('#libPlanAdd');
    await q.setInputFiles('#libPlanFile', { name: 'Sample one.pdf', mimeType: 'application/pdf', buffer: ONE });
    await q.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    await q.close({ runBeforeUnload: true });
    await new Promise(r => setTimeout(r, 500));
    ok('  once filed, it does not', !q.dialogTypes.includes('beforeunload'), JSON.stringify(q.dialogTypes));
    await done(q);
  });

  await section('a zip inside the zip, and a name the zip holds twice, said once filed', async () => {
    const p = await open();
    await p.click('#libPlanAdd');
    const inner = T.makeZip([{ name: 'Inner - Page_1.pdf', data: ONE }]);
    const zip = T.makeZip([{ name: 'Sample ALPHA - Page_1.pdf', data: ONE }, { name: 'Sample ALPHA - Page_1.pdf', data: await T.sheetPdf({ number: 'C9.9' }) },
      { name: 'Sample ALPHA - Page_2.pdf', data: ONE }, { name: 'inner.zip', data: inner, method: 0 }]);
    await p.setInputFiles('#libPlanFile', { name: 'Sample odd zip.zip', mimeType: 'application/zip', buffer: zip });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    const lines = await p.evaluate(() => [...document.querySelectorAll('#libPlanDone .lib-s')].map(x => x.textContent));
    ok('the zip inside the zip: named, with what to do', lines.includes('“inner.zip” is a zip inside the zip: unzip it and add its sheets.'), JSON.stringify(lines));
    ok('  the name held twice: named, saying only the first went in', lines.includes('The zip holds “Sample ALPHA - Page_1.pdf” more than once: only the first was added.'), JSON.stringify(lines));
    ok('  neither is called "not a PDF"', !lines.some(l => /not a PDF/.test(l)), JSON.stringify(lines));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('names as text', async () => {
    const p = await open({ setup: S => { S.titles = [HOSTILE, 'Sample <i>two</i>', 'Sample three']; } });
    await p.click('#libPlanAdd');
    await p.setInputFiles('#libPlanFile', { name: '<b>Sample</b>.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    ok('set titles in the line and the rows: text, never markup', await p.evaluate(h => {
      const box = document.getElementById('libPlanDone');
      return box.querySelector('li').textContent === '“' + h + '” — 2 sheets' && !box.querySelector('img, i, b:not(strong)')
        && [...document.querySelectorAll('#libList .lib-t')].some(t => t.textContent === h) && !document.querySelector('#libList img');
    }, HOSTILE));
    ok('nothing ran from a name', await p.evaluate(() => window.__pwned === undefined));
    await done(p);
  });

  await section('the keyboard, and the focus ring', async () => {
    const p = await open();
    await p.focus('#libPick');
    await p.keyboard.press('Tab');
    const ring = await p.evaluate(() => {
      const a = document.activeElement;
      const cs = getComputedStyle(a);
      return { id: a.id, color: cs.outlineColor, style: cs.outlineStyle, w: parseFloat(cs.outlineWidth) };
    });
    ok('Tab from "Upload a file…" reaches "Add a plan set", with a visible green ring', ring.id === 'libPlanAdd' && ring.style !== 'none' && ring.w >= 2 && ring.color === GREEN, JSON.stringify(ring));
    await p.keyboard.press('Enter');
    ok('Enter opens it, the focus on "Choose files…"', await p.evaluate(() => document.activeElement.id === 'libPlanPick' && !document.getElementById('libPlanF').hidden));
    const pickRing = await p.evaluate(() => { const cs = getComputedStyle(document.activeElement); return cs.outlineStyle !== 'none' && cs.outlineColor; });
    ok('  "Choose files…" shows the ring too', pickRing === GREEN, String(pickRing));
    await p.keyboard.press('Shift+Tab');
    const back1 = await p.evaluate(() => document.activeElement.id);
    await p.keyboard.press('Shift+Tab');
    const back2 = await p.evaluate(() => document.activeElement.id);
    ok('Shift+Tab goes back through the buttons in order (the panel sits after them)', back1 === 'libNewFolder' && back2 === 'libPlanAdd', back1 + ' then ' + back2);
    await p.keyboard.press('Escape');
    ok('Escape from the buttons above closes the panel first', await p.evaluate(() => document.getElementById('libPlanF').hidden && document.body.classList.contains('library')));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a phone, 390 px', async () => {
    const p = await open({ viewport: { width: 390, height: 844 }, phone: true, shot: true, setup: S => { S.sheetInfo = { 403: SHEET_INFO }; } });
    await p.click('#libPlanAdd');
    S.partBytes = 600;
    await p.setInputFiles('#libPlanFile', { name: 'Sample three projects.zip', mimeType: 'application/zip', buffer: ZIP3 });
    await p.waitForFunction(() => !document.getElementById('libPlanDone').hidden, null, { timeout: 15000 });
    await p.click(row(403) + ' [data-part="sheets"]');
    await p.waitForFunction(r => document.querySelectorAll(r + ' .lib-sheets li').length === 4, row(403));
    const fit = await p.evaluate(() => {
      const d = document.getElementById('libDrawer');
      const r = d.getBoundingClientRect();
      const over = [...d.querySelectorAll('#libPlanF *, #libList *')].filter(el => el.getClientRects().length && el.getBoundingClientRect().right > r.right + 0.5)
        .map(el => el.tagName + '.' + el.className);
      return { over: over.slice(0, 5), sw: d.scrollWidth, cw: d.clientWidth, list: document.getElementById('libList').scrollWidth <= document.getElementById('libList').clientWidth };
    });
    ok('nothing runs past the drawer: the panel, the line, the rows, the sheet list', fit.over.length === 0 && fit.sw <= fit.cw && fit.list, JSON.stringify(fit));
    await p.evaluate(() => { document.querySelector('#libDrawer .lib-list').scrollTop = 0; document.activeElement && document.activeElement.blur(); });
    await shot(p, '6-phone-390.png');
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await section('a tab left open on the page before plan sets (3bb7e5d, widget m7)', async () => {
    let p;
    try { p = await open({ page: 'old', drawer: false }); } catch (e) { p = null; }
    const has = p && await p.evaluate(() => Boolean(document.getElementById('libDrawer')));
    if (!has) { ok('(3bb7e5d is not in this clone: skipped)', true); if (p) await done(p); return; }
    await (async q => { if (!(await q.isVisible('#openLibrary')) && await q.isVisible('#openHistory')) { await q.click('#openHistory'); await q.waitForTimeout(250); } await q.click('#openLibrary'); })(p); // the Library: at the chats column's foot, behind the menu button under 900 px
    await p.waitForFunction(() => document.querySelectorAll('#libList > li').length > 0);
    // That page's own words (it predates the widget's): "PLANS".
    ok('plan-set rows read "PLANS · …" and offer no Download', (await text(p, row(403) + ' .lib-m')).startsWith('PLANS · ')
      && await p.evaluate(r => ![...document.querySelectorAll(r + ' .lib-acts .btn')].some(b => b.textContent === 'Download'), row(403)));
    await p.click(row(403) + ' .lib-acts .btn >> text=Re-file');
    await p.locator(row(403) + ' .lib-refile select').nth(0).selectOption({ label: 'Turf Management' });
    await p.locator(row(403) + ' .lib-refile select').nth(1).selectOption('sales');
    await p.click(row(403) + ' .lib-refile .lib-pick');
    await p.waitForFunction(r => /sales/.test((document.querySelector(r + ' .lib-s.err') || {}).textContent || ''), row(403));
    ok('Re-file to sales is refused, in the server\'s words', (await text(p, row(403) + ' .lib-s.err')) === 'A plan set can’t be filed for sales.');
    await p.click(row(403) + ' .lib-acts .btn.lib-del');
    await p.waitForFunction(r => !document.querySelector(r), row(403));
    ok('Delete works', !S.lib.docs.some(d => d.id === 403));
    ok('no script errors', p.errors.length === 0, p.errors.join(' | '));
    await done(p);
  });

  await browser.close();
  server.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
