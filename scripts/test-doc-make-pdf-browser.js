#!/usr/bin/env node
'use strict';
/**
 * Mathis makes a document (C): the PDF, rendered with Chromium and read
 * back, and the time rules around it (api/lib/doc-make.js, api/lib/pdf.js).
 *
 * Run: CHROME_EXECUTABLE_PATH=/path/to/chromium node scripts/test-doc-make-pdf-browser.js
 *      No database: the drafts table is a stand-in that records what would
 *      be stored. No model and no network.
 *
 * What it holds the PDF to:
 *   - it reads back (unpdf, as the library reads every PDF) with the
 *     masthead (the company's report branding name and its logo, a 2x2 PNG
 *     planted for this test), the title, "Prepared <date>", the table and
 *     the held words; a value written as markup (<img src=x onerror=...>)
 *     is printed as text, never run;
 *   - a logo that is not a PNG or JPEG by its own bytes is not drawn;
 *   - the 15 s bound on Chrome's start reaches puppeteer.launch (a stand-in
 *     records what launch was asked), on both launch paths; every other
 *     caller passes none and launches exactly as before;
 *   - a PDF needs 75 s of the turn left: with less it is refused before any
 *     render; one waiting behind a slow render (80 s left when asked, 60 s
 *     when its turn came) is refused without rendering;
 *   - a renderer that cannot start: "The PDF could not be made right now…"
 *     and nothing is stored.
 *
 * Every name and figure here is invented.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);

let passed = 0, failed = 0, skipped = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  \u2713 ${label}`); }
  else { failed++; console.log(`  \u2717 ${label}${detail !== undefined && detail !== '' ? '  \u2014 ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 700) : ''}`); }
}
function skip(label, why) { skipped++; console.log(`  ~ ${label} (skipped: ${why})`); }
const section = t => console.log('\n' + t);
const J = v => JSON.stringify(v);

let dm = null, loadError = null;
try { dm = require(root('api/lib/doc-make.js')); } catch (e) { loadError = e; }
const pdf = require(root('api/lib/pdf.js'));
const { extractText } = require(root('api/lib/doc-text.js'));

const CO = 'MAKETEST';
const PNG_2x2 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGPU+M8ABEwMQMDIwMDAAAAhGQGV+0kN8gAAAABJRU5ErkJggg==';
const GIF_1x1 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const authz = { userId: 7, username: 'make_login', companyCode: CO, role: 'level3', divisionRoles: { trucking: 'level3' },
  allowedDivisions: ['trucking'], isPlatformAdmin: false };

/** A stand-in for the database: branding, the company's name, and the draft write (recorded). */
function stubSql(o = {}) {
  const calls = [];
  const route = (text, values) => {
    if (/FROM company_branding/.test(text)) return o.branding ? [o.branding] : [];
    if (/FROM companies/.test(text)) return [{ name: 'Make Test Co' }];
    if (/FROM mathis_made_drafts/.test(text) && /turn_id =/.test(text)) return [];
    if (/INSERT INTO mathis_made_drafts/.test(text)) return [{ id: 41, expires_at: new Date(Date.now() + 86400e3), parts_written: 1 }];
    if (/pg_advisory_xact_lock/.test(text)) return [{ n: null }];
    return [];
  };
  const sql = (strings, ...values) => {
    const text = strings.join('$?');
    const pending = { text, values, then: (a, b) => Promise.resolve().then(() => { calls.push({ text, values }); return route(text, values); }).then(a, b) };
    return pending;
  };
  sql.transaction = async list => {
    const out = [];
    for (const x of list) { calls.push({ text: x.text, values: x.values }); out.push(route(x.text, x.values)); }
    return out;
  };
  sql.calls = calls;
  return sql;
}
const stored = sql => sql.calls.filter(c => /INSERT INTO mathis_made_drafts/.test(c.text));

const DIGEST = () => ({
  dataset: 'intercompany_billing', label: 'Intercompany billing',
  columns: [{ key: 'date', label: 'Date', type: 'date' }, { key: 'source', label: 'Book', type: 'text' },
    { key: 'customer_total', label: 'Customer charge', type: 'money' }],
  rows: [{ date: '2026-12-02', source: 'Trucking', customer_total: 1500 },
    { date: '2026-12-03', source: '<img src=x onerror=alert(1)>', customer_total: null }],
  matchedRows: 2, query: { filters: [], limit: 40 },
});
const MADE = () => ({ held: [[1, 'customer_total']], heldAll: [], heldSome: [], totalsHeldAll: [], totalsHeldSome: [], money: ['customer_total'], types: {}, divisions: ['intercompany'] });
function turn(sql, o = {}) {
  const share = require(root('api/lib/mathis-share.js'));
  const clock = o.clock || { t: 1e12 };
  return {
    sql, companyCode: CO, authz, division: null,
    turnResults: [{ handle: 'q1', dataset: 'intercompany_billing', digest: DIGEST(), made: MADE() }],
    makeTurn: { startedAt: clock.start != null ? clock.start : clock.t, wallBudgetMs: 280000, now: () => clock.t,
      ledger: share.newLedger({ ownerId: 7, authz }), attachments: [], replayedAnswerIds: [], historyIds: [],
      threadId: 99, turnId: o.turnId || `pdfturn-${Math.random().toString(36).slice(2)}`, planTurn: false,
      sink: { step: () => {} }, made: false, message: 'make a pdf of the intercompany entries', question: 'make a pdf of the intercompany entries',
      focusDivisions: [], pageDivision: null },
  };
}
const PDF_INPUT = { format: 'pdf', title: 'Intercompany <b>entries</b>', kind: 'report',
  blocks: [{ type: 'paragraph', text: 'Entries for the week.' }, { type: 'table', handle: 'q1' }] };
async function quiet(fn) {
  const keep = console.error; console.error = () => {};
  try { return await fn(); } finally { console.error = keep; }
}

(async () => {
  if (!dm) {
    for (const n of ['api/lib/doc-make.js loads', 'the PDF reads back', 'the launch bound reaches Chrome', 'the time rules', 'a failed start stores nothing']) {
      assert(n, false, loadError ? loadError.message.split('\n')[0] : 'missing');
    }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  }
  const realRender = dm._deps.render;
  const chrome = process.env.CHROME_EXECUTABLE_PATH || process.env.PW_CHROMIUM || '';

  // ── 1. The launch bound ───────────────────────────────────────────────────
  section('1. The 15 s bound on Chrome\'s start reaches puppeteer.launch; other callers pass none');
  {
    const seen = [];
    pdf._deps.puppeteer = { launch: async opts => { seen.push(opts); throw new Error('stand-in: no Chrome here'); } };
    pdf._deps.chromium = { executablePath: async () => '/stand-in/chromium', args: ['--stand-in'], headless: true };
    const keepPath = process.env.CHROME_EXECUTABLE_PATH;
    process.env.CHROME_EXECUTABLE_PATH = '/stand-in/local-chrome';
    const r1 = await pdf.renderHtmlToPdf('<html><body>x</body></html>', { launchTimeoutMs: dm.PDF_LAUNCH_MS });
    const r2 = await pdf.renderHtmlToPdf('<html><body>x</body></html>');
    let r3; try { await pdf.launchBrowser(); } catch (e) { r3 = e.message; }
    delete process.env.CHROME_EXECUTABLE_PATH; delete process.env.PUPPETEER_EXECUTABLE_PATH;
    const keepPup = process.env.PUPPETEER_EXECUTABLE_PATH;
    const r4 = await pdf.renderHtmlToPdf('<html><body>x</body></html>', { launchTimeoutMs: dm.PDF_LAUNCH_MS });
    const r5 = await pdf.renderHtmlToPdf('<html><body>x</body></html>');
    if (keepPath !== undefined) process.env.CHROME_EXECUTABLE_PATH = keepPath;
    if (keepPup !== undefined) process.env.PUPPETEER_EXECUTABLE_PATH = keepPup;
    pdf._deps.puppeteer = null; pdf._deps.chromium = null;
    assert('the local Chrome path: launch is asked for timeout 15000 by the maker', seen[0] && seen[0].timeout === 15000, J(seen[0]));
    assert('…and for none by a caller that passes none (renderHtmlToPdf, launchBrowser)', seen[1] && !('timeout' in seen[1]) && seen[2] && !('timeout' in seen[2]), J([seen[1], seen[2]]));
    assert('the serverless path: 15000 by the maker, none by the rest', seen[3] && seen[3].timeout === 15000 && seen[4] && !('timeout' in seen[4]), J([seen[3], seen[4]]));
    assert('a start that fails answers { ok: false } and says so', r1.ok === false && /Could not start the PDF renderer/.test(r1.error) && r2.ok === false
      && /stand-in/.test(r3 || '') && r4.ok === false && r5.ok === false, J([r1, r2, r4]));
  }

  // ── 2. A real PDF ─────────────────────────────────────────────────────────
  section('2. A PDF rendered with Chromium reads back with the masthead, the table and the held words');
  if (!chrome || !fs.existsSync(chrome)) {
    skip('the Chromium render', 'set CHROME_EXECUTABLE_PATH');
  } else {
    process.env.CHROME_EXECUTABLE_PATH = chrome;
    dm._deps.render = realRender;
    const sql = stubSql({ branding: { display_name: 'Sample Turf Co.', logo_base64: PNG_2x2, phone: '555-0100', email: null, website: null, address: null } });
    const RENDERS = [];
    dm._deps.render = async (html, opts) => { RENDERS.push({ html, opts }); return realRender(html, opts); };
    const out = await quiet(() => dm.run(turn(sql), PDF_INPUT));
    const ins = stored(sql)[0];
    assert('made: a draft card for a PDF of 1 page', out.draft && out.draft.format === 'pdf' && out.draft.pages >= 1, J(out.error || out.draft));
    assert('the renderer was asked with the 15 s launch bound', RENDERS[0] && RENDERS[0].opts.launchTimeoutMs === 15000, J(RENDERS[0] && RENDERS[0].opts));
    const html = RENDERS[0] ? RENDERS[0].html : '';
    assert('the page: the logo as a PNG data URL, the markup value escaped', /<img src="data:image\/png;base64,iVBORw0KGgo/.test(html)
      && html.includes('&lt;img src=x onerror=alert(1)&gt;') && !/<img src=x/.test(html) && !/<script/i.test(html), html.slice(0, 300));
    // The bytes the draft would store, read back as the library reads a PDF.
    const b64 = ins ? ins.values.find(v => Array.isArray(v) && v.length && typeof v[0] === 'string' && /^JVBER/.test(v[0])) : null;
    const buf = b64 ? Buffer.from(b64.join(''), 'base64') : Buffer.alloc(0);
    let text = '';
    try { text = (await extractText(buf, { kind: 'pdf', filename: 'x.pdf' })).pages.map(p => p.text).join('\n'); } catch (e) { text = `threw: ${e.message}`; }
    assert('the stored bytes are a PDF', buf.slice(0, 5).toString() === '%PDF-', buf.slice(0, 8).toString());
    assert('it reads back: "Sample Turf Co.", the title, "Prepared", the table, "Not shown at your level"',
      text.includes('Sample Turf Co.') && /Intercompany <b>entries<\/b>/.test(text) && /Prepared [A-Z][a-z]{2} \d{1,2}, \d{4}/.test(text)
        && text.includes('$1,500.00') && text.includes('Not shown at your level'), text.slice(0, 500));
    assert('…and the markup value is printed as text', text.includes('<img src=x onerror=alert(1)>'), text.slice(0, 500));
    const gif = dm.logoData(GIF_1x1);
    assert('a logo that is not a PNG or JPEG by its own bytes is not drawn', gif === null && dm.logoData(PNG_2x2).startsWith('data:image/png;base64,')
      && dm.logoData(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4]).toString('base64')).startsWith('data:image/jpeg;base64,'));
    const noBrand = await dm.readLetterhead(stubSql({}), CO);
    assert('with no branding row: the company\'s name, no logo', noBrand.name === 'Make Test Co' && noBrand.logo === null, J(noBrand));
  }

  // ── 3. The time rules ─────────────────────────────────────────────────────
  section('3. A PDF needs 75 s of the turn left, before and after its wait in line');
  {
    let renders = 0;
    let release;
    const gate = new Promise(r => { release = r; });
    dm._deps.render = async () => { renders++; await gate; return { ok: true, buffer: Buffer.from('%PDF-1.4 stand-in'), pageCount: 1 }; };
    // Under 75 s left: refused, nothing rendered or stored.
    const s0 = stubSql({});
    const tight = await quiet(() => dm.run(turn(s0, { clock: { t: 1e12, start: 1e12 - (280000 - 74000) } }), PDF_INPUT));
    assert('74 s left: "The time for this question is nearly up…", no render, nothing stored',
      tight.error === dm.MSG.time && renders === 0 && stored(s0).length === 0, J(tight));
    // A slow render holds the line; the next PDF asked with 80 s left gets its turn at 60 s.
    const clock = { t: 1e12, start: 1e12 - (280000 - 200000) };
    const s1 = stubSql({}), s2 = stubSql({});
    const first = quiet(() => dm.run(turn(s1, { clock }), PDF_INPUT));
    await new Promise(r => setTimeout(r, 50));
    const clock2 = { t: 1e12, start: 1e12 - (280000 - 80000) };
    const second = quiet(() => dm.run(turn(s2, { clock: clock2 }), PDF_INPUT));
    await new Promise(r => setTimeout(r, 50));
    clock2.t += 20000;   // 60 s left by the time the first is done
    release();
    const [a, b] = await Promise.all([first, second]);
    assert('the first PDF is made', a.draft && a.draft.format === 'pdf', J(a));
    assert('the one behind it, 60 s left when its turn came: refused without rendering, nothing stored',
      b.error === dm.MSG.time && renders === 1 && stored(s2).length === 0, J([b, renders]));
  }

  // ── 4. A renderer that cannot start ───────────────────────────────────────
  section('4. A renderer that cannot start: the plain refusal, nothing stored');
  {
    dm._deps.render = async () => ({ ok: false, error: 'Could not start the PDF renderer: stand-in' });
    const s = stubSql({});
    const r = await quiet(() => dm.run(turn(s), PDF_INPUT));
    assert('"The PDF could not be made right now. Ask for Word or Excel instead." and no draft row', r.error === dm.MSG.pdfFail && stored(s).length === 0, J(r));
    dm._deps.render = async () => ({ ok: false, error: 'The rendered PDF is too large to attach' });
    const s2 = stubSql({});
    const big = await quiet(() => dm.run(turn(s2), PDF_INPUT));
    assert('a PDF over the size: "The PDF would be over 4 MB…", nothing stored', big.error === dm.MSG.pdfBig && stored(s2).length === 0, J(big));
    dm._deps.render = async () => ({ ok: true, buffer: Buffer.alloc(dm.PDF_MAX_BYTES + 1, 0x20), pageCount: 1 });
    const s3 = stubSql({});
    const over = await quiet(() => dm.run(turn(s3), PDF_INPUT));
    assert('…the maker\'s own 4 MB check too', over.error === dm.MSG.pdfBig && stored(s3).length === 0, J(over));
    dm._deps.render = realRender;
  }

  console.log(`\n${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
