#!/usr/bin/env node
'use strict';
/**
 * Kiewit Mansio is Kiewit Pinetree, run for a second Kiewit division.
 *
 * Run: node scripts/test-kiewit-mansio.js
 *
 *   1. kiewit-mansio.html is exactly what scripts/build-kiewit-mansio.js makes
 *      of kiewit-pinetree.html. A change to Pinetree that was not built across
 *      fails here, so every update to Pinetree reaches Mansio.
 *   2. The build swaps the division and nothing else: Mansio's page reads and
 *      writes only Mansio's records, under its own name, and every other line
 *      is Pinetree's.
 *   3. The build refuses a Pinetree page it cannot carry across safely,
 *      instead of shipping a Mansio page still bound to Pinetree's jobs.
 *   4. Everything that registers a division knows Mansio wherever it knows
 *      Pinetree: the roles, the stored-key rules, the schema's division
 *      checks, the report types, the page-build rules, Mathis. And a sweep of
 *      the code: a list or map that names 'kiewit' names 'mansio' too, so a
 *      division list added later cannot leave Mansio out unnoticed.
 */
const fs   = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const root = f => path.join(ROOT, f);
const read = f => fs.readFileSync(root(f), 'utf8');

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail !== undefined && detail !== '' ? `  — ${detail}` : ''}`); }
}
const throws = fn => { try { fn(); return null; } catch (e) { return e.message; } };

const builder  = require('./build-kiewit-mansio');
const pinetree = read('kiewit-pinetree.html');
const mansio   = read('kiewit-mansio.html');

// ── 1. Built, and up to date ────────────────────────────────────────────────
console.log('\n[kiewit-mansio.html is built from kiewit-pinetree.html]');
{
  let built = null, err = null;
  try { built = builder.build(pinetree); } catch (e) { err = e.message; }
  assert('the build runs on the committed Pinetree page', built !== null, err);
  assert('kiewit-mansio.html is exactly what it makes of kiewit-pinetree.html (else: node scripts/build-kiewit-mansio.js)',
    built !== null && built === mansio,
    built === null ? '' : (() => {
      const a = built.split('\n'), b = mansio.split('\n');
      const i = a.findIndex((l, n) => l !== b[n]);
      return `first difference at line ${i + 1}: built ${JSON.stringify((a[i] || '').slice(0, 100))} vs committed ${JSON.stringify((b[i] || '').slice(0, 100))}`;
    })());
  assert('  and says so at the top, for whoever opens it to edit',
    mansio.split('\n')[1] === builder.BANNER && mansio.startsWith('<!DOCTYPE html>\n'));
  const { execFileSync } = require('child_process');
  let checkOut = '';
  try { checkOut = execFileSync(process.execPath, [root('scripts/build-kiewit-mansio.js'), '--check'], { encoding: 'utf8' }); }
  catch (e) { checkOut = 'exit ' + e.status + ': ' + (e.stderr || e.stdout); }
  assert('  `node scripts/build-kiewit-mansio.js --check` agrees', /up to date/.test(checkOut), checkOut.trim());
}

// ── At deploy ───────────────────────────────────────────────────────────────
console.log('\n[every deploy builds Mansio from the Pinetree page it deploys]');
{
  const vercel = JSON.parse(read('vercel.json'));
  assert('it is the first step of the deploy, and a Mansio page it cannot build stops the deploy (vercel.json buildCommand)',
    vercel.buildCommand === 'node scripts/build-kiewit-mansio.js --deploy && node scripts/run-schema.js', vercel.buildCommand);
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mansio-'));
  const source = path.join(dir, 'kiewit-pinetree.html'), target = path.join(dir, 'kiewit-mansio.html');
  const quiet = fn => {
    const w = console.warn, l = console.log, e = console.error;
    console.warn = console.log = console.error = () => {};
    try { return fn(); } finally { console.warn = w; console.log = l; console.error = e; }
  };
  try {
    fs.writeFileSync(source, pinetree);
    fs.writeFileSync(target, 'an old build');
    const code = quiet(() => builder.deploy({ source, target }));
    assert('a Mansio page behind Pinetree is rebuilt for the deploy', code === 0 && fs.readFileSync(target, 'utf8') === mansio);
    const changed = pinetree.replace('<title>Kiewit Pinetree</title>', '<title>Kiewit Pinetree</title><meta name="x" content="new">');
    fs.writeFileSync(source, changed);
    quiet(() => builder.deploy({ source, target }));
    assert('  so a change to Pinetree reaches Mansio even if nobody ran the build',
      fs.readFileSync(target, 'utf8').includes('<title>Kiewit Mansio</title><meta name="x" content="new">'));
    fs.writeFileSync(source, pinetree.replace('\nlet _loggingOut = false;', "\nif (DIVISION === 'kiewit') x();\nlet _loggingOut = false;"));
    fs.writeFileSync(target, mansio);
    let said = '';
    const err = console.error;
    console.error = m => { said += m; };
    let refused;
    try { refused = builder.deploy({ source, target }); } finally { console.error = err; }
    assert('a Pinetree page it cannot carry across stops the deploy (exit 1), writing nothing',
      refused === 1 && fs.readFileSync(target, 'utf8') === mansio, `exit ${refused}`);
    assert('  and the build log says why, and what to do', /DEPLOY STOPPED/.test(said) && /line \d+/.test(said) && /node scripts\/build-kiewit-mansio\.js/.test(said), said);
    // The command itself, as the deploy runs it: exit 1, so `&&` never reaches the schema step.
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(root('scripts/build-kiewit-mansio.js'), path.join(dir, 'scripts', 'build-kiewit-mansio.js'));
    const { spawnSync } = require('child_process');
    const run = spawnSync(process.execPath, [path.join(dir, 'scripts', 'build-kiewit-mansio.js'), '--deploy'], { encoding: 'utf8' });
    assert('  `node scripts/build-kiewit-mansio.js --deploy` exits 1 on it', run.status === 1 && /DEPLOY STOPPED/.test(run.stderr), `exit ${run.status}`);
    fs.writeFileSync(source, pinetree);
    fs.writeFileSync(target, 'an old build');
    const ok = spawnSync(process.execPath, [path.join(dir, 'scripts', 'build-kiewit-mansio.js'), '--deploy'], { encoding: 'utf8' });
    assert('  and 0 once Pinetree can be carried across, rebuilding Mansio', ok.status === 0 && fs.readFileSync(target, 'utf8') === mansio, `exit ${ok.status}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ── 2. What the build changes ───────────────────────────────────────────────
console.log('\n[Mansio is Pinetree with the division swapped, and nothing else]');
{
  const P = pinetree.split('\n');
  const M = mansio.split('\n');
  assert('one line longer than Pinetree (the line saying it is built)', M.length === P.length + 1, `${M.length} vs ${P.length}`);
  // Pinetree's line i is Mansio's line i + 1 below the doctype (the built-from line sits between).
  const at = i => (i === 0 ? M[0] : M[i + 1]);
  const changed = [];
  for (let i = 0; i < P.length; i++) if (P[i] !== at(i)) changed.push(i);
  const unexplained = changed.filter(i => !/kiewit/i.test(P[i]));
  assert('every line that differs is one that names Kiewit in Pinetree', unexplained.length === 0,
    unexplained.slice(0, 3).map(i => `line ${i + 1}: ${P[i].trim().slice(0, 80)}`).join(' | '));
  // Each changed line, with its swaps put back, is Pinetree's line again.
  const unswap = l => l.replace(/fct_mansio_/g, 'fct_kiewit_').replace(/Kiewit Mansio/g, 'Kiewit Pinetree')
    .replace(/\bmansio_(?=[a-z])/g, 'kiewit_').replace(/([?&]division=)mansio\b/g, '$1kiewit')
    .replace(/'mansio'/g, "'kiewit'");
  const other = changed.filter(i => unswap(at(i)) !== P[i]);
  assert('  and differs only by the swaps (division, keys, report types, name)', changed.length > 50 && other.length === 0,
    other.slice(0, 3).map(i => `line ${i + 1}: ${at(i).trim().slice(0, 80)}`).join(' | '));

  assert("its division is 'mansio'", /\nconst DIVISION\s*=\s*'mansio';\n/.test(mansio) && !/const DIVISION\s*=\s*'kiewit'/.test(mansio));
  assert('it sends back to the division picker anyone the picker did not send to Mansio', mansio.includes("if (fctDivision !== 'mansio') {"));
  assert('it is called Kiewit Mansio: tab title, header and printed reports',
    mansio.includes('<title>Kiewit Mansio</title>') && mansio.includes('<span class="brand">Kiewit Mansio</span>')
    && mansio.includes("divisionLabel: 'Kiewit Mansio'") && !mansio.includes('Kiewit Pinetree'));
  assert('it reads and writes no Pinetree record', !/fct_kiewit/.test(mansio) && !/[?&]division=kiewit/.test(mansio) && !/['"`]kiewit['"`]/.test(mansio));
  const keys = [...new Set(mansio.match(/fct_mansio_[a-z_]+/g))].sort();
  for (const k of ['fct_mansio_projects_index', 'fct_mansio_project_', 'fct_mansio_lists', 'fct_mansio_cost_rows',
                   'fct_mansio_inventory', 'fct_mansio_crm_people', 'fct_mansio_conschedule_', 'fct_mansio_fin_settings']) {
    assert(`  its own ${k}…`, keys.includes(k), keys.join(', '));
  }
  assert('its purchase orders are filed under mansio', (mansio.match(/purchase-orders\?division=mansio/g) || []).length >= 4);
  const types = [...mansio.matchAll(/AR\.register\('([a-z_]+)'/g)].map(m => m[1]).sort();
  assert('the reports it offers to schedule are mansio_ reports', types.length === 6 && types.every(t => t.startsWith('mansio_')), types.join(', '));
  // The KPIs are Pinetree's: a mobile home set is the unit of production, on
  // the page and in Custom Reporting (whose catalog is built from the engine).
  assert('  the same production tables: Homes Set', mansio.split('Homes Set').length === pinetree.split('Homes Set').length
    && pinetree.includes('Homes Set'));
  const ai = require(root('api/lib/report-ai-catalog.json')).divisions;
  const asKiewit = JSON.stringify(Object.assign({}, ai.mansio || {}, { division: 'kiewit' }));
  assert('  and Custom Reporting offers Mansio exactly what it offers Pinetree', !!ai.mansio && asKiewit === JSON.stringify(ai.kiewit));
  for (const kpi of ['Homes Set', 'Homes / Day', 'Man-Hours / Home']) {
    assert(`    with the mobile-home KPI ${kpi}`, JSON.stringify(ai.mansio || {}).includes(`"${kpi}"`));
  }
  assert('and the same build number as Pinetree (FCT_PAGE_REV), so the server treats both alike',
    (/\nconst FCT_PAGE_REV = '(\d+)';/.exec(mansio) || [])[1] === (/\nconst FCT_PAGE_REV = '(\d+)';/.exec(pinetree) || [])[1]
    && /\nconst FCT_PAGE_REV = '\d+';/.test(mansio));
}

// ── 3. What the build refuses ───────────────────────────────────────────────
console.log('\n[the build refuses a Pinetree page it cannot carry across]');
{
  const cases = [
    ['a new division check, written for Pinetree', pinetree.replace('\nlet _loggingOut = false;', "\nif (DIVISION === 'kiewit') console.log('x');\nlet _loggingOut = false;"), /'kiewit' division literal/],
    ['a link to the Pinetree page', pinetree.replace('<title>', '<a href="kiewit-pinetree.html">x</a><title>'), /reference to the Pinetree page/],
    ['a request naming the kiewit division another way', pinetree.replace('\nlet _loggingOut = false;', "\nfetch('/api/board?x=1&div=kiewit');\nlet _loggingOut = false;"), /request naming the kiewit division/],
    ['a page whose division is no longer declared the way it was', pinetree.replace("const DIVISION    = 'kiewit';", "const DIVISION = \"kiewit\";"), /division the page belongs to|'kiewit' division literal/],
    ['a page that declares its division twice', pinetree.replace("const DIVISION    = 'kiewit';", "const DIVISION    = 'kiewit';\nconst DIVISION    = 'kiewit';"), /expected 1 match/],
    ['a page that already names Mansio', pinetree.replace('<title>', '<span data-key="fct_mansio_lists"></span><title>'), /already names Mansio/],
    ['a data script that names the division', pinetree.replace('<title>', '<script type="application/json">{"division":"kiewit"}</script><title>'), /'kiewit' division literal/],
    ['a file that is not the page', 'hello', /DOCTYPE/],
  ];
  for (const [what, src, want] of cases) {
    const msg = throws(() => builder.build(src));
    assert(`refuses ${what}`, msg !== null && want.test(msg), msg || 'built without complaint');
  }
  const msg = throws(() => builder.build(pinetree.replace('\nlet _loggingOut = false;', "\nif (DIVISION === 'kiewit') console.log('x');\nlet _loggingOut = false;")));
  assert('  and names the line, and what to do about it', /line \d+/.test(msg || '') && /TRANSFORMS/.test(msg || ''), msg);

  // Any other kiewit left in the code: a key, an id, a path or a name of
  // Pinetree's that the swaps do not know would be Pinetree's in Mansio too.
  // Each line goes in a block of its own, so a name it declares cannot clash
  // with one of the page's and stop the script compiling.
  const MARK = '\nlet _loggingOut = false;';
  const code = line => pinetree.replace(MARK, '\n{\n' + line + '\n}' + MARK);
  const inCode = [
    ['a key that runs kiewit into a name', "localStorage.getItem('kiewitCsOpen');"],
    ['a key with kiewit inside it', 'const r = rates.ic_kiewit_labor_rate;'],
    ['an element id', "document.getElementById('kiewit-tab');"],
    ['a path', "fetch('/api/kiewit/jobs');"],
    ['a division map keyed kiewit', "const NAMES = { kiewit: 'Kiewit Pinetree' };"],
    ['a name run into Kiewit', 'const isKiewit = true;'],
    ['code after a // inside a string', "const u = 'http://example.com'; const k = 'kiewitX';"],
    ['code after a regular expression holding // and a quote', "const r = /\\/\\/'/; const k = 'kiewitY';"],
    ['code after a template literal holding // and ${}', "const t = `a//b ${1 + 1}`; const k = 'kiewitZ';"],
    ['code after if (…) and a regular expression holding //', "if (ok) /\\/\\//.test(u); fetch('/api/kiewit/x');"],
    ['code after while (…) and a regular expression holding a quote', "while (ok) /'/.test(u); fetch('/api/kiewit/x');"],
    ['a property named KIEWIT', 'const d = DIVS.KIEWIT;'],
    ['a property chain through kiewit', 'const d = totals.kiewit.homes;'],
    ['a key at the company\'s domain that is not an address', "localStorage.getItem('fct_kiewit.com_seen');"],
    // kiewit.net outside an address is code: a division's net, say.
    ['a property .net of kiewit', 'const net = totals.kiewit.net;'],
    // With capitals: keys, values and names, not words people read.
    ["a property named 'KIEWIT'", "const d = DIVS['KIEWIT'];"],
    ['a division compared in capitals', "const d = String(fctDivision).toUpperCase() === 'KIEWIT';"],
    ["a division compared as 'Kiewit'", "const mine = j => j.division === 'Kiewit';"],
    ['a key that starts with Kiewit', "localStorage.getItem('Kiewit-filters');"],
    ['a name read from (KIEWIT.key)', 'const { KIEWIT } = window.DIVS || {}; const k = KIEWIT.storageKey;'],
    ['a request naming the division as Kiewit, among words', 'const u = `Open ${base}?division=Kiewit now`;'],
    // Pinetree's own name, which the swaps do not carry: Mansio would show or use it.
    ['a key named for Pinetree', "localStorage.setItem('pinetreeLotMap', '{}');"],
    ['a path named for Pinetree', "fetch('/api/pinetree/lots');"],
    ['the name in capitals', "const h = 'KIEWIT PINETREE — DAILY REPORT';"],
    // A '/*' that is not a style comment, then a */: what is between is code.
    ['a key between accept="image/*" and a CSS comment, in markup a template writes',
      "const h = `<input type=\"file\" accept=\"image/*\" onchange=\"localStorage.setItem('kiewitLastUpload', 1)\"><style>.t{max-width:80px} /* thumbs */</style>`;"],
    ['an id between "image/*" and "*/*", in a string', "const h = '<input accept=\"image/*\" id=\"kiewit-photo\"><input accept=\"*/*\">';"],
    ['a path with /*/ in it', "fetch('/api/files/*/kiewit/*/list');"],
    // The code of a ${ } in a template's comment runs, and is read.
    ['a key in the ${ } of an HTML comment a template writes', "const r = `<!-- ${localStorage.getItem('kiewitRow')} -->`;"],
    ['a key after an HTML comment a template leaves open', 'const r = p => `<!-- ${p} <tr class="kiewit-row">`;'],
    // Names a division follows, in letters beyond ASCII or spelled with an escape.
    ['a key in a template after a division by a name in Greek letters',
      "const σ = 2, μ = 1, cv = σ / μ, row = `<tr>\n<!-- cv row --><td>${localStorage.getItem('kiewitCvMode')}</td>\n</tr>`;"],
    ['a key after a division by a name spelled with an escape', "const \\u{61} = 4, h = \\u{61} / 2, s = '/x', t = '// kiewit';"],
  ];
  for (const [what, line] of inCode) {
    const m = throws(() => builder.build(code(line)));
    assert(`refuses ${what}: ${line.replace(/\n/g, "\\n")}`, m !== null && /names kiewit in its code|still holds/.test(m) && /line \d+/.test(m), m || 'built without complaint');
  }
  const inPage = [
    ['a tag after an empty HTML comment (<!-->)', '<!--><div id="kiewit-tab"></div>'],
    ['a tag after an HTML comment closed with --!>', '<!-- x --!><div id="kiewit-tab"></div><!-- y -->'],
    ['a template script, whose // is text, not a comment', '<script type="text/x-template">// <tr class="kiewit-row"></script>'],
  ];
  for (const [what, html] of inPage) {
    const m = throws(() => builder.build(pinetree.replace('<title>', html + '<title>')));
    assert(`refuses ${what}: ${html}`, m !== null && /names kiewit in its code/.test(m), m || 'built without complaint');
  }
  // What is carried as it is: comments, and Kiewit as a word in a name.
  const carried = [
    ['a /* */ comment that names kiewit keys', code("/* kiewit's jobs, isKiewit and 'kiewitCsOpen' */")],
    ['a // comment after code', code("const x = 1; // see kiewit-tab and /api/kiewit/")],
    ['an HTML comment', pinetree.replace('<title>', '<!-- kiewit-tab, /api/kiewit/ -->\n<title>')],
    ['a CSS comment', pinetree.replace('<style>', '<style>/* .kiewit-tab */')],
    ['the company\'s name in what people read', code("const label = 'Kiewit jobs';")],
    ['the company\'s name hyphenated or with a slash (Kiewit-owned, Kiewit/Mansio)', pinetree.replace('<title>', '<span>Kiewit-owned equipment for Kiewit/Mansio crews</span><title>')],
    ['the company\'s e-mail and web addresses', code("const help = 'pm@kiewit.com', site = 'https://www.kiewit.com/';")],
    ['a comment that names the division as code would', code("// only for division 'kiewit'; the old route was /api/kiewit/?division=kiewit")],
    ['a comment after x++ / 2', code('const half = n++ / 2; // kiewit crews split the day')],
    ['a comment after a property named like a keyword (x.new / y)', code('const share = counts.new / counts.all; // kiewit homes')],
    ['a comment after if (…) and a regular expression holding a quote', code("if (ok) /'/.test(s); // kiewit's note")],
    ['an HTML comment in markup the script writes out', code('const html = `<tr><!-- kiewit row --></tr>`, row = \'<td><!-- kiewit cell --></td>\';')],
    ['a CSS comment in styles the script writes out', code('const css = `<style>/* kiewit print layout */ td { color: red }</style>`;')],
    ['an HTML comment a template writes around a ${ }', code("const r = p => `<!-- ${p.id}: same layout as kiewit's daily PM --><tr><td>${p.name}</td></tr>`;")],
    ['a CSS comment a template writes around a ${ }', code('const css = t => `<style>/* ${t}: kiewit print sheet */ body { font: 11px sans-serif }</style>`;')],
    ['a comment that quotes the check the division picker sent them', code("// as at the top: fctDivision !== 'kiewit' sends them back\nconst _x = 1;")],
    ['a /* */ comment that quotes it', code("/* fctDivision !== 'kiewit' is checked once, above */ const _x = 1;")],
    ['the company\'s SharePoint address', code("const sp = 'https://kiewit.sharepoint.com/sites/safety';")],
    ['a comment after a division by names in Greek letters', code('const σ = 2, μ = 1, cv = σ / μ; // kiewit crews spread')],
  ];
  for (const [what, src] of carried) {
    const m = throws(() => builder.build(src));
    assert(`carries ${what}`, m === null, m);
  }
  // A comment is swapped with the code: it describes Mansio's page too.
  const quoting = throws(() => builder.build(code("// as at the top: fctDivision !== 'kiewit' sends them back\nconst _x = 1;")));
  assert('  and the comment that quotes the check is swapped with it',
    quoting === null && builder.build(code("// as at the top: fctDivision !== 'kiewit' sends them back\nconst _x = 1;"))
      .includes("// as at the top: fctDivision !== 'mansio' sends them back"), quoting);
  // A string that quotes it is code: a second copy of what makes the page
  // Pinetree's is looked at by someone, not swapped unseen.
  const inString = throws(() => builder.build(code("console.debug(\"redirect rule: fctDivision !== 'kiewit'\");")));
  assert('refuses a string in the code that quotes the check the division picker sent them',
    /expected 1 match .* in the code of kiewit-pinetree\.html, found 2/.test(inString || ''), inString);
  // A page saved with Windows line ends, or a byte order mark, builds as it is.
  const crlf = pinetree.replace(/\n/g, '\r\n');
  let builtCrlf = null, builtBom = null;
  const crlfErr = throws(() => { builtCrlf = builder.build(crlf); });
  const bomErr = throws(() => { builtBom = builder.build('\uFEFF' + pinetree); });
  assert('builds a page saved with Windows line ends, keeping them (the line under the doctype too)',
    builtCrlf !== null && builtCrlf === mansio.replace(/\n/g, '\r\n'), crlfErr);
  assert('builds a page saved with a byte order mark, keeping it', builtBom !== null && builtBom === '\uFEFF' + mansio, bomErr);
  // What someone decides the two pages may share goes in CARRY_AS_IS, word for word.
  const shared = code("el.classList.add('kiewit-gold');");
  const before = throws(() => builder.build(shared));
  builder.CARRY_AS_IS.push({ text: "'kiewit-gold'", why: 'a CSS class both pages share' });
  let after;
  try { after = throws(() => builder.build(shared)); } finally { builder.CARRY_AS_IS.pop(); }
  assert('carries code listed in CARRY_AS_IS, and lists nothing today but the company\'s web and e-mail addresses',
    /names kiewit in its code/.test(before || '') && /CARRY_AS_IS/.test(before || '') && after === null
      && builder.CARRY_AS_IS.length === 1 && /web and e-mail addresses/.test(builder.CARRY_AS_IS[0].why),
    `${before} / ${after}`);
  // A Pinetree comment may mention Mansio: only its code may not.
  const aboutMansio = throws(() => builder.build(pinetree.replace('<title>', '<!-- Mansio\'s page is built from this one: scripts/build-kiewit-mansio.js -->\n<title>')));
  assert('carries a comment that mentions Mansio\'s page', aboutMansio === null, aboutMansio);
  // Comments that mention Kiewit describe this page too, and are carried as they are.
  const comment = throws(() => builder.build(pinetree.replace('\nlet _loggingOut = false;', '\n// paving and kiewit both do this; see kiewit-pinetree.html\nlet _loggingOut = false;')));
  assert('a comment that mentions kiewit is carried as it is', comment === null, comment);
}

// ── The comment reader ──────────────────────────────────────────────────────
// What it takes for comment is carried whatever it says, so it must read the
// script as a browser does: a comment it misses would refuse a harmless edit,
// and code it took for a comment would carry a Pinetree key to Mansio unseen.
console.log('\n[the build reads comments as a browser does]');
{
  const page = js => `<!DOCTYPE html>\n<script>\n${js}\n</script>\n`;
  // Each line ends in a comment naming kiewit, so the comment is carried only
  // if what comes before it was read right; or, last, code naming kiewit that
  // is found only if what comes before it was read right.
  const comments = [
    ['after a division', 'x = a / 2; // kiewit'],
    ['after x++ / 2 and x-- / 2', 'x = i++ / 2; // kiewit\ny = j-- / 2; // kiewit'],
    ['after a property named like a keyword', 'x = s.new / s.in / s.of / s.return; // kiewit'],
    ['after if (…) and a regular expression holding a quote', "if (ok) /'/.test(s); // kiewit"],
    ['after while (…) and a regular expression holding a backtick', 'while (ok) /`/.test(s); // kiewit'],
    ['after a call and a division', "x = f(a) / g('/'); // kiewit"],
    ['after => and a regular expression', "const f = s => /'/.test(s); // kiewit"],
    ['after return, else and typeof', "return /'/.test(s); // kiewit\nif (a) x(); else /'/.test(s); // kiewit"],
    ['after nested template literals', 'const t = `a ${`b ${c} //x`} //y`; // kiewit'],
    ['after a template literal holding { }', 'const t = `${ {a:1}.a }`; // kiewit'],
    ["after strings ending in \\' and \\\\", "const s = 'it\\'s // here', t = 'a\\\\'; // kiewit"],
    ['after regular expressions holding / and ] in a class', "const r = /[/'`]/g, q = /[\\]/]/g; // kiewit"],
    ['after a regular expression then a division', 'const n = /a/.exec(s).length / 2; // kiewit'],
    ['after a string carried over a line (LF)', "const s = 'abc\\\ndef'; // kiewit"],
    ['after a string carried over a line (CRLF)', "const s = 'abc\\\r\ndef'; // kiewit\r"],
    ['in a <!-- line comment', '<!-- kiewit\nconst a = 1;'],
    ['in a --> line comment at the start of a line', 'const a = 1;\n  --> kiewit\nconst b = 2;'],
    ['in a /* */ comment that ends a line, then --> at the start of the next', 'const a = 1; /* x\n*/ --> kiewit'],
    ['after a division by names in Greek letters', 'x = σ / μ / 2; // kiewit'],
    ['after a division by a name spelled with an escape', 'x = \\u{61} / 2; // kiewit'],
    ['after a division by a private name like a keyword (this.#in / 2)', 'class C { #in = 1; m() { return this.#in / 2; // kiewit\n} }'],
    ['in an HTML comment a template writes around a ${ }', 'u = `<!-- ${f(1)} kiewit -->`;'],
    ['in a CSS comment a template writes around a ${ }', 'u = `<style>/* ${t} kiewit */</style>`;'],
  ];
  for (const [what, js] of comments) {
    const at = builder.kiewitInCode(page(js));
    assert(`carries a comment ${what}`, at === -1, at >= 0 ? JSON.stringify(page(js).slice(at - 20, at + 10)) : '');
  }
  const code = [
    ['after if (…) and a regular expression holding //', "if (ok) /\\/\\//.test(u); fetch('/api/kiewit/x');"],
    ['after a regular expression holding a backtick', "if (ok) /`/.test(s);\nconst z = `https://x`; fetch('/api/kiewit/y');"],
    ['after --> that does not start a line (n-- > x)', 'while (n --> kiewitMin) n++;'],
    ['in a data script', '<script type="application/json">{"division":"kiewit"}</script>'],
    // Not JavaScript, so nothing in it is a comment: a // there is text.
    ['in a script that is not JavaScript, after a //', '<script type="text/plain">// kiewit-tab</script>'],
    ['in the ${ } of an HTML comment a template writes', "u = `<!-- ${f('kiewit')} -->`;"],
    ['after an HTML comment a template leaves open at its end', 'u = `<!-- ${f(1)} kiewit`;'],
    ['between "image/*" and a CSS comment, in a string', "s = 'accept=\"image/*\" kiewit /* c */';"],
    ['after "*/*", in a string', "s = 'accept=\"*/*\" kiewit */';"],
  ];
  for (const [what, js] of code) {
    const p = js.startsWith('<script') ? `<!DOCTYPE html>\n${js}\n` : page(js);
    assert(`finds kiewit in code ${what}`, builder.kiewitInCode(p) >= 0);
  }

  // On the page itself.
  const scan = builder.scanPage(pinetree);
  const blanked = scan.code;
  assert('blanking the comments keeps every character and line where it was',
    blanked.length === pinetree.length && blanked.split('\n').length === pinetree.split('\n').length);
  const read = scan.scripts.filter(x => x.classic && x.comments.length);
  const chars = read.reduce((n, x) => n + x.to - x.from, 0);
  assert(`it reads the page's inline script (${read.length}, ${chars.toLocaleString('en-US')} characters, ${read.reduce((n, x) => n + x.comments.length, 0)} comments)`,
    read.length >= 1 && chars > pinetree.length / 2);
  assert('  and blanked each kind of comment: HTML, CSS, // and /* */ in the script, and markup in its strings',
    /\/\/ Kiewit keeps no archive/.test(pinetree) && !/\/\/ Kiewit keeps no archive/.test(blanked)
      && pinetree.includes("/* The caller's level IN KIEWIT") && !blanked.includes("/* The caller's level IN KIEWIT")
      && pinetree.includes('<!-- Row 1: scatter') && !blanked.includes('<!-- Row 1: scatter')
      && pinetree.includes('/* Preserve dark SVG backgrounds */') && !blanked.includes('/* Preserve dark SVG backgrounds */'));
  // Every comment it blanked, written over with '@', and the script still
  // compiles: none of it was code.
  const unchecked = [];
  assert('every comment it took from the Pinetree page is comment (written over, the script still compiles)',
    builder.misreadScript(pinetree, scan, unchecked) === null, JSON.stringify(builder.misreadScript(pinetree, scan)));
  assert('  and every script on it was checked so', unchecked.length === 0, JSON.stringify(unchecked));
  assert('  and from the Mansio page', builder.misreadScript(mansio, builder.scanPage(mansio)) === null);
  assert('every kiewit left in the Mansio page is in a comment, or the company\'s name', builder.kiewitInCode(mansio) === -1);

  // The check itself: code marked as comment is caught.
  const small = '<!DOCTYPE html>\n<script>\nconst a = 1; // note\nconst k = \'x\'; fetch(k);\n</script>\n';
  const s1 = builder.scanPage(small);
  const clean = builder.misreadScript(small, s1);
  const from = small.indexOf('const k');
  s1.scripts[0].comments.push([from, small.indexOf('\n', from), 0, 0]);
  const caught = builder.misreadScript(small, s1);
  assert('the check finds code taken for a comment, and names its line', clean === null && caught !== null && caught.line === 4,
    JSON.stringify({ clean, caught }));
  // A comment of the script's, taken where it is in fact inside a template
  // literal (or a string, or a regular expression), is caught too: what it is
  // written over with ends that, and what follows fails to compile.
  const inTemplate = '<!DOCTYPE html>\n<script>\nconst t = `ab // kiewit def`;\n</script>\n';
  const s2 = builder.scanPage(inTemplate);
  const inTemplateClean = builder.misreadScript(inTemplate, s2);
  const at2 = inTemplate.indexOf('// kiewit');
  s2.scripts[0].comments.push([at2, inTemplate.indexOf('`;', at2), 2, 0]);
  const inTemplateCaught = builder.misreadScript(inTemplate, s2);
  assert('  and one it took inside a template literal', inTemplateClean === null && inTemplateCaught !== null && inTemplateCaught.line === 3,
    JSON.stringify({ inTemplateClean, inTemplateCaught }));
  const inString = '<!DOCTYPE html>\n<script>\nconst s = \'ab // kiewit def\';\nconst r = /ab \\/\\/ kiewit def/;\n</script>\n';
  const s3 = builder.scanPage(inString);
  for (const needle of ["// kiewit def';", '\\/\\/ kiewit def/']) {
    const from3 = inString.indexOf(needle);
    s3.scripts[0].comments.push([from3, from3 + needle.length - 2, 2, 0]);
  }
  const s3Caught = builder.misreadScript(inString, s3);
  assert('  and one it took inside a string', s3Caught !== null && s3Caught.line === 3, JSON.stringify(s3Caught));
  s3.scripts[0].comments.splice(-2, 1);
  const s3Regex = builder.misreadScript(inString, s3);
  assert('  and one it took inside a regular expression', s3Regex !== null && s3Regex.line === 4, JSON.stringify(s3Regex));
  // A script this Node cannot compile (a regular expression newer than it,
  // here one no Node takes) is still checked, with that expression set aside.
  const newer = '<!DOCTYPE html>\n<script>\nconst ymd = /(?<y>\\d{4})(?<y>-)/; // dates\nconst k = \'x\'; fetch(k);\n</script>\n';
  const s4 = builder.scanPage(newer);
  const un4 = [];
  const newerClean = builder.misreadScript(newer, s4, un4);
  const from4 = newer.indexOf('const k');
  s4.scripts[0].comments.push([from4, newer.indexOf('\n', from4), 0, 0]);
  const un4b = [];
  const newerCaught = builder.misreadScript(newer, s4, un4b);
  assert('a script with a regular expression this Node cannot compile is still checked',
    newerClean === null && un4.length === 0 && newerCaught !== null && newerCaught.line === 4 && un4b.length === 0,
    JSON.stringify({ newerClean, un4, newerCaught, un4b }));
  // One that cannot be compiled even so is not trusted silently: the build says so.
  const broken = pinetree.replace('<title>', '<script>// a script this Node cannot compile\nconst = ;</script><title>');
  let warned = '';
  const warn = console.warn;
  console.warn = m => { warned += m; };
  let brokenErr;
  try { brokenErr = throws(() => builder.build(broken)); } finally { console.warn = warn; }
  assert('  and the build log names a script it could not check at all, by line',
    brokenErr === null && /line \d+: this Node cannot compile the script there/.test(warned) && /still checked the script's code for kiewit/.test(warned),
    brokenErr || warned);
  const mod = '<!DOCTYPE html>\n<script type="module">// a module\nexport {};</script>\n';
  const unMod = [];
  builder.misreadScript(mod, builder.scanPage(mod), unMod);
  assert('  and a module, which it does not compile', unMod.length === 1 && /module/.test(unMod[0].message), JSON.stringify(unMod));
  // And the build uses it. The reader does not know `for await (…)` heads a
  // statement, so it takes the '/' after one for division, and the '<!--' of
  // the regular expression /<!--/ for a comment that hides the rest of the
  // line. (Should it learn for await, find another line it misreads.)
  const misread = '\n{\n(async () => { for await (const x of []) /<!--/.test(x); fetch("/api/kiewit/x"); })();\n}';
  const m = throws(() => builder.build(pinetree.replace('\nlet _loggingOut = false;', misread + '\nlet _loggingOut = false;')));
  assert('a page whose script it misreads is refused, not trusted, naming the line', m !== null && /lost its place/.test(m) && /line \d+/.test(m), m);
}

// ── 4. Registered wherever Pinetree is ──────────────────────────────────────
console.log('\n[Mansio is a division wherever Pinetree is one]');
{
  const auth = require(root('api/lib/auth.js'));
  assert('a division the server knows (ALL_DIVISIONS)', auth.ALL_DIVISIONS.includes('mansio'));
  assert('that raises purchase orders against its jobs (PO_SOURCE_DIVISIONS, PO_JOB_DIVISIONS)',
    auth.PO_SOURCE_DIVISIONS.includes('mansio') && auth.PO_JOB_DIVISIONS.includes('mansio'));
  assert('whose stored records are its own (fct_mansio_* → mansio)',
    auth.divisionForKey('fct_mansio_project_j1') === 'mansio' && auth.divisionForKey('fct_mansio_lists') === 'mansio'
    && auth.divisionForKey('fct_kiewit_project_j1') === 'kiewit');

  const pageRev = require(root('api/lib/page-rev.js'));
  assert('a job page whose out-of-date tabs are refused job saves like the others (page-rev JOB_PAGES)',
    pageRev.JOB_PAGES['kiewit-mansio.html'] === 'mansio' && pageRev.JOB_PAGES['kiewit-pinetree.html'] === 'kiewit');

  const catalog = require(root('api/lib/report-catalog.js'));
  const types = [...mansio.matchAll(/AR\.register\('([a-z_]+)'/g)].map(m => m[1]);
  const div = catalog.DIVISIONS.find(d => d.key === 'mansio');
  assert('the report robot opens kiewit-mansio.html for its reports', div && div.page === 'kiewit-mansio.html' && div.name === 'Kiewit Mansio');
  const scheduled = new Set(catalog.SCHEDULABLE ? Object.keys(catalog.SCHEDULABLE) : []);
  const known = Object.keys(catalog.REPORT_TYPES || {});
  const missing = types.filter(t => !known.includes(t) && !scheduled.has(t));
  assert('every report the page offers to schedule is one the server knows', missing.length === 0, missing.join(', '));
  const kiewitTypes = known.filter(t => t.startsWith('kiewit_'));
  const noTwin = kiewitTypes.filter(t => !known.includes(t.replace(/^kiewit_/, 'mansio_')));
  assert('  each of Pinetree\'s report types has a Mansio twin', noTwin.length === 0, noTwin.join(', '));

  const emailSrc = read('report-email.js');
  const sent = [...new Set([...mansio.matchAll(/reportType:\s*'([a-z_]+)'/g)].map(m => m[1]))];
  const unlabelled = sent.filter(t => !new RegExp(`\\b${t}:\\s*'[^']*Kiewit Mansio'`).test(emailSrc));
  assert('every report it e-mails has its Kiewit Mansio label (report-email.js)', sent.length >= 5 && unlabelled.length === 0, unlabelled.join(', '));

  const schema = read('neon-schema.sql').split('\n').filter(l => !l.trim().startsWith('--'));
  const checks = schema.filter(l => /division IN \(/.test(l) && /'kiewit'/.test(l));
  const without = checks.filter(l => !/'mansio'/.test(l));
  assert(`every division CHECK in neon-schema.sql that takes 'kiewit' takes 'mansio' (${checks.length})`,
    checks.length >= 11 && without.length === 0, without.map(l => l.trim().slice(0, 90)).join(' | '));

  const help = require(root('api/lib/mathis-help.js'));
  assert('Mathis\'s help describes its page (mathis-help JOB_PAGES)', help.JOB_PAGES.includes('kiewit-mansio.html'));
  const tools = require(root('api/lib/mathis-tools.js'));
  assert('and Mathis answers for it (SUPPORTED, job history)', tools.SUPPORTED.includes('mansio') && tools.JOB_HISTORY_DIVISIONS.includes('mansio'));
  assert('  the widget knows the page (mathis.js PAGE_DIVISION)', /'kiewit-mansio\.html':\s*'mansio'/.test(read('mathis.js')));

  const divisions = read('divisions.html');
  assert('the division picker has its card, opening kiewit-mansio.html',
    /\bmansio:\s*\{\s*name:\s*'Kiewit Mansio',[\s\S]{0,400}?href:\s*'kiewit-mansio\.html',\s*built:\s*true/.test(divisions));
  assert('  and Manage Users can grant it (a role select and a column)',
    divisions.includes('<select id="mu-role-mansio">') && divisions.includes('title="Kiewit Mansio">Mansio</th>'));
}

// ── The sweep: a list that names kiewit names mansio ────────────────────────
console.log('\n[a division list or map that names kiewit names mansio too]');
{
  // Where 'kiewit' is meant to stand alone, and why. Anything else that names
  // kiewit as a division in a list or map without mansio beside it fails:
  // add mansio, or add it here with the reason.
  const ALONE = [
    // An executive report schedule saved before the Executive tiers took over
    // named the divisions it covered; these lists read those old schedules.
    // Mansio postdates every such schedule.
    { file: 'executive.html',            has: "EXEC_WHOLE_FOR = ['turf', 'paving', 'kiewit']" },
    { file: 'api/lib/report-catalog.js', has: 'EXEC_WHOLE_FOR' },
    // The divisions' deleted-record lists as they stood before records were
    // kept per job; Mansio never had one.
    { file: 'api/company/deleted-came-back.js', has: 'kiewit' },
    // The Mathis site plan draws each division in a function of its own, a
    // few dozen lines long, so Mansio's drawing is the next entry rather than
    // the next line. Checked below that it is there.
    { file: 'mathis-neurons.js',         has: 'kiewit: function (c, w, h, hue, R, small)' },
  ];
  assert("  the site plan draws Mansio too (its own drawing, after Pinetree's)",
    /\bkiewit: function \(c, w, h, hue, R, small\)[\s\S]{0,4000}?\bmansio: function \(c, w, h, hue, R, small\)/.test(read('mathis-neurons.js')));
  const skipDir = new Set(['node_modules', '.git', '.vercel', 'fixtures']);
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDir.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      const rel = path.relative(ROOT, p);
      if (!/\.(js|html)$/.test(rel)) continue;
      if (rel === 'kiewit-pinetree.html' || rel === 'kiewit-mansio.html') continue;   // checked above
      if (/^scripts\/test-/.test(rel) || rel === 'scripts/build-kiewit-mansio.js') continue;
      files.push(rel);
    }
  })(ROOT);

  /**
   * The bracket pairs of the code in `src` (JavaScript, or the inline scripts
   * of a page), skipping strings, template text, comments and regular
   * expressions, so a "(" in a comment does not unbalance a list. Also the
   * stretches that are comments, so a mention there is not counted.
   */
  function scan(src, isHtml) {
    const pairs = [], comments = [];
    const regions = [];
    if (isHtml) {
      const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g;
      let m;
      while ((m = re.exec(src))) regions.push([m.index + m[0].indexOf('>') + 1, m.index + m[0].length - '</script>'.length]);
      const c = /<!--[\s\S]*?-->/g;
      while ((m = c.exec(src))) comments.push([m.index, m.index + m[0].length]);
    } else regions.push([0, src.length]);
    for (const [from, to] of regions) {
      const stack = [];
      let i = from, prev = '';
      while (i < to) {
        const c = src[i], n = src[i + 1];
        if (c === '/' && n === '/') { const e = src.indexOf('\n', i); const j = e < 0 || e > to ? to : e; comments.push([i, j]); i = j; continue; }
        if (c === '/' && n === '*') { const e = src.indexOf('*/', i + 2); const j = e < 0 || e > to ? to : e + 2; comments.push([i, j]); i = j; continue; }
        if (c === "'" || c === '"' || c === '`') {
          let j = i + 1;
          while (j < to && src[j] !== c) { if (src[j] === '\\') j++; else if (c !== '`' && src[j] === '\n') break; j++; }
          i = j + 1; prev = 'x'; continue;
        }
        if (c === '/' && (prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev))) {
          let j = i + 1, cls = false;
          while (j < to && src[j] !== '\n') {
            if (src[j] === '\\') { j += 2; continue; }
            if (src[j] === '[') cls = true; else if (src[j] === ']') cls = false;
            else if (src[j] === '/' && !cls) break;
            j++;
          }
          if (src[j] === '/') { i = j + 1; prev = 'x'; continue; }
        }
        if (c === '(' || c === '[' || c === '{') stack.push(i);
        else if (c === ')' || c === ']' || c === '}') { const o = stack.pop(); if (o !== undefined) pairs.push([o, i]); }
        if (!/\s/.test(c)) prev = c;
        i++;
      }
    }
    return { pairs, comments };
  }

  const MANSIO = /['"`]mansio['"`]|\bmansio\s*:|fct_mansio_|\bmansio_|kiewit-mansio\.html|Kiewit Mansio/;
  const offenders = [];
  let seen = 0;
  for (const rel of files) {
    const src = read(rel);
    if (!/kiewit/.test(src)) continue;
    const { pairs, comments } = scan(src, rel.endsWith('.html'));
    const lines = src.split('\n');
    const re = /['"`]kiewit['"`]|\bkiewit\s*:(?!\/)|fct_kiewit_|\bkiewit_(?:\||\))|\bkiewit_(?:daily_pm|daily_summary|bid_items|job_summary|construction_schedule|custom_report)\b/g;
    let m;
    while ((m = re.exec(src))) {
      if (comments.some(([a, b]) => m.index >= a && m.index < b)) continue;
      const lineNo = src.slice(0, m.index).split('\n').length;
      const line = lines[lineNo - 1];
      seen++;
      if (ALONE.some(a => a.file === rel && (line.includes(a.has) || a.has === 'kiewit'))) continue;
      // Mansio beside it: on its line, a few lines either side (the next entry
      // of a map written one to a line, the next arm of a ternary), or in one
      // of the lists or maps around it.
      if (lines.slice(Math.max(0, lineNo - 7), lineNo + 6).some(l => MANSIO.test(l))) continue;
      const around = pairs.filter(([a, b]) => a < m.index && m.index < b && b - a < 20000)
        .sort((x, y) => (x[1] - x[0]) - (y[1] - y[0])).slice(0, 3);
      if (around.some(([a, b]) => MANSIO.test(src.slice(a, b + 1)))) continue;
      offenders.push(`${rel}:${lineNo}: ${line.trim().slice(0, 110)}`);
    }
  }
  assert(`the sweep found the places that name kiewit (${seen})`, seen > 50, String(seen));
  assert('every one of them names mansio beside it, or is listed as meant to stand alone', offenders.length === 0,
    '\n      ' + offenders.join('\n      '));
}

console.log(`\n${'─'.repeat(40)}\n  ${passed} passed, ${failed} failed\n${'─'.repeat(40)}`);
process.exit(failed ? 1 : 0);
