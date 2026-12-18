#!/usr/bin/env node
/**
 * The Mathis file preview's static parts: the vendored PDF engine and the
 * header rule that serves it. No server, no database, no browser.
 *
 * Run: node scripts/test-mathis-preview-static.js
 *
 * The owner's words (2026-12-18): "when a user asks for a file, that the
 * prompt will show a preview of it so the user can read it right from there
 * rather than having to download it and save it off. i still want the
 * download option". PDF pages are drawn by pdf.js 6.5.438, vendored from the
 * unpdf package the app already has, inside a sandboxed frame with no origin
 * of its own.
 *
 * What it holds, worst first:
 *   S13. vercel.json keeps the headers every page gets (nosniff, the
 *        frame rule SAMEORIGIN, HSTS, referrer, permissions) exactly as they
 *        were, and its cache rules; it adds ONE rule for the modules in
 *        /vendor/pdfjs-6.5.438/: Access-Control-Allow-Origin * (the sandboxed
 *        frame can load the modules only with it), a JavaScript type (nosniff
 *        refuses a module without one), a year's cache (the version is in the
 *        path). No other rule gives any other path that header, the rule
 *        matches every vendored module and neither README.txt nor a licence
 *        (they are text, not JavaScript), and the .js cache rule matches none.
 *   The folder holds exactly the eight modules, unpdf's MIT LICENSE, the
 *   eight licence files of unpdf's dist/licenses, and README.txt, nothing
 *   else. ALWAYS: every file matches the SHA-256 README.txt lists for it, and
 *   README lists every file. ADDITIONALLY, when node_modules holds unpdf
 *   3.1.0: every file is byte for byte its copy there.
 *   The modules are what they say: pdf.js 6.5.438 (its API version), each
 *   relative import names a file in the folder, and each is UTF-8 (served
 *   with charset=utf-8).
 *   W. A file's size and kind are written one way (L3): mathis.js's
 *      fileSizeWords and fileKindWords, which the reader is handed and the
 *      page asks for; the page's own copies (for an older cached widget) and
 *      the folder uploader's sizes agree with them over a sweep of sizes; the
 *      reader has no words of its own.
 *   S12. mathis-preview.js has none of innerHTML, outerHTML,
 *        insertAdjacentHTML, document.write, eval(, new Function,
 *        allow-same-origin, and no .blob(); its one sandbox is exactly
 *        "allow-scripts", its frame's CSP connects nowhere, and mathis.html
 *        does not load it.
 */
'use strict';

const fs     = require('fs');
const path   = require('path');
const crypto = require('crypto');
const ROOT = path.resolve(__dirname, '..');
const root = p => path.join(ROOT, p);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + String(detail).slice(0, 700) : ''}`); }
}
const section = name => console.log(`\n${name}`);
function part(name, fn) {
  try { fn(); } catch (e) { assert(`${name}: ran to the end`, false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)); }
}

const VERSION = '6.5.438';
const DIR = `vendor/pdfjs-${VERSION}`;
const MODULES = [
  'pdfjs.mjs', 'pdfjs-decoders.mjs', 'pdfjs-loader.mjs', 'pdfjs-rolldown-runtime.mjs',
  'pdfjs-jbig2.mjs', 'pdfjs-jbig2_nowasm_fallback.mjs', 'pdfjs-openjpeg.mjs', 'pdfjs-openjpeg_nowasm_fallback.mjs',
];
const LICENCES = [
  'LICENSE',
  'licenses/LICENSE_BROTLI', 'licenses/LICENSE_JBIG2', 'licenses/LICENSE_OPENJPEG', 'licenses/LICENSE_PDFJS',
  'licenses/LICENSE_PDFJS_JBIG2', 'licenses/LICENSE_PDFJS_OPENJPEG', 'licenses/LICENSE_PDFJS_QCMS', 'licenses/LICENSE_QCMS',
];
const EXPECTED = MODULES.concat(LICENCES, ['README.txt']).sort();
const MODULE_BYTES = 2353369;   // the eight modules together, as unpdf 3.1.0 ships them

/** Every file under dir, as paths relative to it with '/'. */
function filesUnder(dir) {
  const out = [];
  const walk = rel => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else out.push(r);
    }
  };
  walk('');
  return out.sort();
}
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * A vercel.json "source" as a RegExp, for the syntax this file uses and no
 * more: literal text, "(.*)", and "/:name*" (zero or more whole segments,
 * path-to-regexp's repeat). Anything else throws, so a new pattern makes this
 * test say so instead of guessing.
 */
function sourceRegExp(source) {
  let re = '';
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    let m;
    if (rest.startsWith('(.*)')) { re += '(.*)'; i += 4; continue; }
    if ((m = /^\/:([A-Za-z_][A-Za-z0-9_]*)\*/.exec(rest))) { re += '(?:/[^/#?]+?(?:/[^/#?]+?)*)?'; i += m[0].length; continue; }
    if (/[()[\]{}:*+?!^$|\\]/.test(rest[0])) throw new Error(`source syntax this test does not know: ${source}`);
    re += rest[0].replace(/[.\\/-]/g, c => '\\' + c);
    i += 1;
  }
  return new RegExp(`^${re}$`);
}

section('Before anything: the matcher reads vercel.json\'s patterns as the platform does');
part('matcher', () => {
  const all = sourceRegExp('/(.*)'), js = sourceRegExp('/:path*.js'), html = sourceRegExp('/:path*.html');
  assert('"/(.*)" matches every path', all.test('/') && all.test('/mathis.html') && all.test(`/${DIR}/licenses/LICENSE_PDFJS`));
  assert('"/:path*.js" matches /mathis.js and /vendor/pdf-lib.min.js, not .mjs, .json or .js.map',
    js.test('/mathis.js') && js.test('/vendor/pdf-lib.min.js') && !js.test('/x/pdfjs.mjs') && !js.test('/vercel.json') && !js.test('/a.js.map'));
  assert('"/:path*.html" matches /mathis.html only by its ending', html.test('/mathis.html') && !html.test('/mathis.htmlx'));
  let threw = false;
  try { sourceRegExp('/:path(\\d+)'); } catch { threw = true; }
  assert('a pattern it does not know is refused, not guessed', threw);
});

// ── S13: vercel.json ──────────────────────────────────────────────────────
section('S13: vercel.json — every page\'s headers kept, one rule added for the PDF engine');
part('vercel.json', () => {
  const vc = JSON.parse(fs.readFileSync(root('vercel.json'), 'utf8'));
  const rules = vc.headers || [];
  assert('the files are served from the repository root (outputDirectory ".")', vc.outputDirectory === '.', vc.outputDirectory);
  const every = rules.filter(r => r.source === '/(.*)');
  assert('every page\'s headers are exactly as they were', every.length === 1 && JSON.stringify(every[0].headers) === JSON.stringify([
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'same-origin' },
    { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
    { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
    { key: 'Permissions-Policy', value: 'geolocation=(), microphone=(), camera=()' },
  ]), JSON.stringify(every));
  const cache = src => (rules.find(r => r.source === src) || { headers: [] }).headers;
  assert('the page and script cache rules are as they were', JSON.stringify(cache('/:path*.html')) === JSON.stringify([{ key: 'Cache-Control', value: 'private, max-age=300, stale-while-revalidate=600' }])
    && JSON.stringify(cache('/:path*.js')) === JSON.stringify([{ key: 'Cache-Control', value: 'private, max-age=300, stale-while-revalidate=600' }])
    && JSON.stringify(cache('/:path*.png')) === JSON.stringify([{ key: 'Cache-Control', value: 'public, max-age=86400, immutable' }])
    && JSON.stringify(cache('/:path*.jpg')) === JSON.stringify([{ key: 'Cache-Control', value: 'public, max-age=86400, immutable' }]));
  const VSRC = `/${DIR}/(.*).mjs`;
  const vendor = rules.filter(r => r.source === VSRC);
  assert(`one rule for the modules in /${DIR}/`, vendor.length === 1, JSON.stringify(rules.map(r => r.source)));
  assert('…giving Access-Control-Allow-Origin *, a JavaScript type and a year\'s cache, and nothing else',
    vendor.length === 1 && JSON.stringify(vendor[0].headers) === JSON.stringify([
      { key: 'Access-Control-Allow-Origin', value: '*' },
      { key: 'Content-Type', value: 'text/javascript; charset=utf-8' },
      { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
    ]), vendor[0] && JSON.stringify(vendor[0].headers));
  const acao = rules.filter(r => (r.headers || []).some(h => String(h.key).toLowerCase() === 'access-control-allow-origin'));
  assert('no other rule gives any path Access-Control-Allow-Origin (the app\'s pages stay closed to other origins)',
    acao.length === 1 && acao[0].source === VSRC, JSON.stringify(acao.map(r => r.source)));
  assert('no rule other than the vendor\'s sets Content-Type', rules.filter(r => (r.headers || []).some(h => String(h.key).toLowerCase() === 'content-type')).length === 1);
  const got = fs.existsSync(root(DIR)) ? filesUnder(root(DIR)) : [];
  const urls = got.map(f => `/${DIR}/${f}`);
  const vre = sourceRegExp(VSRC);
  const mods = urls.filter(u => /\.mjs$/.test(u)), texts = urls.filter(u => !/\.mjs$/.test(u));
  assert('the rule matches every vendored module', mods.length === MODULES.length && mods.every(u => vre.test(u)), urls.filter(u => !vre.test(u)).join(', ') || 'no files');
  assert('…and no README or licence: those are text, never served as JavaScript', texts.length === EXPECTED.length - MODULES.length && texts.every(u => !vre.test(u)),
    texts.filter(u => vre.test(u)).join(', ') || texts.length);
  assert('…and nothing outside the folder (not the app\'s own scripts, not pdf-lib)', !vre.test('/mathis.js') && !vre.test('/vendor/pdf-lib.min.js')
    && !vre.test('/vendor/pdfjs-6.5.439/pdfjs.mjs') && !vre.test(`/${DIR}`));
  const cachers = rules.filter(r => r.source !== VSRC && (r.headers || []).some(h => h.key === 'Cache-Control'));
  const clash = urls.filter(u => cachers.some(r => sourceRegExp(r.source).test(u)));
  assert('no other cache rule matches a vendored file (the year\'s cache is the only one)', urls.length > 0 && clash.length === 0, clash.join(', '));
});

// ── The folder ────────────────────────────────────────────────────────────
section(`${DIR}: exactly the engine, its licences and README.txt`);
part('folder', () => {
  const dir = root(DIR);
  assert('the folder exists', fs.existsSync(dir), dir);
  const got = fs.existsSync(dir) ? filesUnder(dir) : [];
  assert(`exactly ${EXPECTED.length} files: the eight modules, nine licences, README.txt`, JSON.stringify(got) === JSON.stringify(EXPECTED),
    `extra: ${got.filter(f => !EXPECTED.includes(f)).join(', ') || '-'}; missing: ${EXPECTED.filter(f => !got.includes(f)).join(', ') || '-'}`);
  const bytes = MODULES.reduce((n, f) => n + (fs.existsSync(path.join(dir, f)) ? fs.statSync(path.join(dir, f)).size : 0), 0);
  assert(`the eight modules are ${MODULE_BYTES.toLocaleString('en-US')} bytes together, as shipped`, bytes === MODULE_BYTES, bytes);
  for (const f of LICENCES) {
    const p = path.join(dir, f);
    assert(`${f} is there and not empty`, fs.existsSync(p) && fs.statSync(p).size > 200, fs.existsSync(p) ? fs.statSync(p).size : 'missing');
  }
  const read = f => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  assert('LICENSE is unpdf\'s MIT licence', /^MIT License/.test(read('LICENSE')) && /Johann Schopplich/.test(read('LICENSE')));
  assert('licenses/LICENSE_PDFJS is the Apache 2.0 licence', /Apache License\s+Version 2\.0/.test(read('licenses/LICENSE_PDFJS')));
});

section('README.txt: source, version, and the SHA-256 of every file (always checked)');
part('readme', () => {
  const dir = root(DIR);
  const readme = fs.existsSync(path.join(dir, 'README.txt')) ? fs.readFileSync(path.join(dir, 'README.txt'), 'utf8') : '';
  assert('it names pdf.js 6.5.438 and unpdf 3.1.0, and where the files came from', /pdf\.js 6\.5\.438/.test(readme) && /unpdf 3\.1\.0/.test(readme)
    && /node_modules\/unpdf\/dist\//.test(readme) && /registry\.npmjs\.org\/unpdf\/-\/unpdf-3\.1\.0\.tgz/.test(readme));
  const lines = readme.split('\n').filter(l => /^[0-9a-f]{64} {2}\S/.test(l));
  const listed = new Map(lines.map(l => [l.slice(66), l.slice(0, 64)]));
  const want = EXPECTED.filter(f => f !== 'README.txt');
  assert(`it lists a SHA-256 for each of the ${want.length} files, once, and nothing else`, lines.length === want.length
    && JSON.stringify([...listed.keys()].sort()) === JSON.stringify(want), JSON.stringify([...listed.keys()]));
  const bad = want.filter(f => !fs.existsSync(path.join(dir, f)) || sha256(fs.readFileSync(path.join(dir, f))) !== listed.get(f));
  assert('every file matches its SHA-256', want.length > 0 && bad.length === 0, bad.join(', '));
  // Its integrity line is the lock file's, so README and package-lock.json name the same package.
  const lock = JSON.parse(fs.readFileSync(root('package-lock.json'), 'utf8'));
  const entry = (lock.packages || {})['node_modules/unpdf'] || {};
  if (entry.version === '3.1.0') {
    assert('the package-lock.json integrity of unpdf 3.1.0 is the one README.txt gives', Boolean(entry.integrity) && readme.includes(entry.integrity), entry.integrity);
  } else {
    console.log(`  · package-lock.json now locks unpdf ${entry.version || '(none)'}: this folder stays pdf.js ${VERSION}, checked by its own list above`);
  }
});

section('The modules are pdf.js 6.5.438, with their imports inside the folder');
part('modules', () => {
  const dir = root(DIR);
  const read = f => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f)) : Buffer.alloc(0));
  const main = read('pdfjs.mjs').toString('utf8');
  assert('pdfjs.mjs is API version 6.5.438 (the folder\'s name is true)', /apiVersion:`6\.5\.438`/.test(main) && !/apiVersion:`(?!6\.5\.438)[0-9.]+`/.test(main));
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const notUtf8 = MODULES.filter(f => { try { decoder.decode(read(f)); return false; } catch { return true; } });
  assert('every module is UTF-8, as its Content-Type says', notUtf8.length === 0, notUtf8.join(', '));
  const imports = [];
  for (const f of MODULES) {
    const t = read(f).toString('utf8');
    for (const m of t.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)["'`](\.\/[^"'`]+)["'`]/g)) imports.push([f, m[1]]);
  }
  const missing = imports.filter(([, spec]) => !MODULES.includes(spec.slice(2)));
  assert('each relative import names one of the eight modules (names kept, nothing renamed)', imports.length >= 6 && missing.length === 0,
    `${imports.length} imports; missing: ${missing.map(x => x.join(' → ')).join(', ')}`);
  assert('the decoder loader reaches all four decoders', ['pdfjs-jbig2.mjs', 'pdfjs-jbig2_nowasm_fallback.mjs', 'pdfjs-openjpeg.mjs', 'pdfjs-openjpeg_nowasm_fallback.mjs']
    .every(d => imports.some(([f, spec]) => f === 'pdfjs-decoders.mjs' && spec === './' + d)), JSON.stringify(imports));
});

section('Byte for byte from node_modules/unpdf (when it holds 3.1.0)');
part('node_modules', () => {
  const pkgPath = root('node_modules/unpdf/package.json');
  const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : null;
  if (!pkg || pkg.version !== '3.1.0') {
    console.log(`  · node_modules holds unpdf ${pkg ? pkg.version : '(not installed)'}, not 3.1.0: this comparison is not made; the SHA-256 list above still is`);
    return;
  }
  const from = f => (f === 'LICENSE' ? root('node_modules/unpdf/LICENSE') : root(`node_modules/unpdf/dist/${f}`));
  const differ = EXPECTED.filter(f => f !== 'README.txt').filter(f => {
    const a = path.join(root(DIR), f);
    return !fs.existsSync(a) || !fs.existsSync(from(f)) || !fs.readFileSync(a).equals(fs.readFileSync(from(f)));
  });
  assert('every module and licence is byte for byte unpdf 3.1.0\'s', differ.length === 0, differ.join(', '));
  const shipped = filesUnder(root('node_modules/unpdf/dist/licenses')).map(f => `licenses/${f}`);
  assert('every licence unpdf ships in dist/licenses is here', shipped.length === 8 && shipped.every(f => LICENCES.includes(f)), shipped.join(', '));
});

section('S12 mathis-preview.js puts no markup together from data and makes no frame with an origin');
part('S12', () => {
  const f = root('mathis-preview.js');
  assert('mathis-preview.js is there', fs.existsSync(f));
  if (!fs.existsSync(f)) return;
  // Comments say what is NOT done; the rule is about code.
  const code = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:'"])\/\/[^'"\n]*$/gm, '$1');
  const banned = ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'allow-same-origin',
    'allow-top-navigation', 'allow-popups', 'allow-forms', 'localStorage', 'sessionStorage', 'document.cookie', 'postMessage(\'*\''];
  const found = banned.filter(b => code.indexOf(b) >= 0);
  assert('none of innerHTML, outerHTML, insertAdjacentHTML, document.write, eval(, new Function, allow-same-origin (nor other sandbox ' +
    'allowances, storage or cookies)', found.length === 0, found.join(', '));
  assert('no .blob() anywhere: a fetched response is read as bytes, never made a Blob of the server\'s type', !/\.blob\s*\(/.test(code));
  const sandboxes = Array.from(code.matchAll(/setAttribute\(\s*'sandbox'\s*,\s*'([^']*)'\s*\)/g)).map(m => m[1]);
  assert('the one sandbox is exactly "allow-scripts"', sandboxes.length === 1 && sandboxes[0] === 'allow-scripts', sandboxes.join(' | '));
  const made = (code.match(/new Blob\(/g) || []).length;
  const blobTypes = Array.from(code.matchAll(/new Blob\(\[[^\]]*\],\s*\{\s*type(?::\s*([^}]+?))?\s*\}\s*\)/g)).map(m => (m[1] || 'type').trim());
  const fromBytes = /const type = picType\(bytes\);[\s\S]{0,1000}new Blob\(\[bytes\], \{ type \}\)/.test(code);
  assert('every Blob it makes is typed image/jpeg, application/octet-stream, or the picture type read from its own bytes',
    made >= 5 && blobTypes.length === made && fromBytes &&
    blobTypes.every(t => t === "'image/jpeg'" || t === "'application/octet-stream'" || t === 'type'), made + ': ' + blobTypes.join(' | '));
  assert('the frame\'s CSP: nothing by default, scripts only by nonce and the vendor folder, no connections',
    /default-src 'none'; script-src 'nonce-" \+ nonce \+ "' " \+ base \+ " 'wasm-unsafe-eval'; /.test(code) && /connect-src 'none'/.test(code));
  assert('a job file is fetched without credentials and without a referrer',
    /mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer'/.test(code));
  assert('the window message to the frame is the hello alone', (code.match(/contentWindow\.postMessage\(/g) || []).length === 1 &&
    /contentWindow\.postMessage\(\{ t: 'hello', v: 1 \}, '\*', \[ch\.port2\]\)/.test(code));
  const page = fs.readFileSync(root('mathis.html'), 'utf8');
  assert('mathis.html does not load mathis-preview.js (it is loaded lazily, never on page load)', page.indexOf('mathis-preview') < 0);
});

section('W one way of writing a file\'s size and kind: the widget\'s, everywhere a file is shown');
part('W', () => {
  /* A function lifted out of a file's source by its name (its braces counted). */
  function lift(file, name) {
    const s = fs.readFileSync(root(file), 'utf8');
    const at = s.indexOf('function ' + name + '(');
    if (at < 0) return null;
    let i = s.indexOf('{', at), depth = 0;
    for (; i < s.length; i++) {
      if (s[i] === '{') depth++;
      else if (s[i] === '}' && --depth === 0) break;
    }
    // eslint-disable-next-line no-new-func
    return new Function('return (' + s.slice(at, i + 1) + ');')();
  }
  const widgetSize = lift('mathis.js', 'fileSizeWords'), widgetKind = lift('mathis.js', 'fileKindWords');
  const pageSize = lift('mathis.html', 'ownSizeWords'), pageKind = lift('mathis.html', 'ownKindWords');
  const vm = require('vm');
  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(root('folder-upload.js'), 'utf8'), ctx, { filename: 'folder-upload.js' });
  const folder = ctx.window.MathisFolderUpload && ctx.window.MathisFolderUpload._test.sizeWords;
  assert('the widget writes sizes and kinds (fileSizeWords, fileKindWords) and the page keeps its copies for an older widget',
    typeof widgetSize === 'function' && typeof widgetKind === 'function' && typeof pageSize === 'function' && typeof pageKind === 'function'
      && typeof folder === 'function');
  if (!widgetSize || !pageSize || !widgetKind || !pageKind) return;
  const MB = 1048576;
  const said = [534, 4915, 123904, 3.2 * MB, 31.4 * MB, 1024 * MB].map(widgetSize);
  assert('sizes as people write them: 534 B, 4.8 KB, 121 KB, 3.2 MB, 31 MB, 1.0 GB', said.join(', ') === '534 B, 4.8 KB, 121 KB, 3.2 MB, 31 MB, 1.0 GB', said.join(', '));
  assert('  an unknown size is no words at all', widgetSize(NaN) === '' && widgetSize(-1) === '' && widgetSize(undefined) === '', [widgetSize(NaN), widgetSize(-1)]);
  const sizes = [];
  for (let n = 0; n < 4096; n++) sizes.push(n);
  for (let e = 12; e <= 33; e += 0.05) { const n = Math.round(Math.pow(2, e)); sizes.push(n - 1, n, n + 1); }
  [10239, 10240, 10241, MB - 513, MB - 512, MB - 1, MB, 10 * MB - 1, 10 * MB, 1024 * MB - 1, 1024 * MB].forEach(n => sizes.push(n));
  const pageOff = sizes.filter(n => pageSize(n) !== widgetSize(n));
  assert('the page\'s copy writes every size as the widget does (' + sizes.length + ' sizes)', pageOff.length === 0,
    pageOff.slice(0, 5).map(n => n + ': ' + pageSize(n) + ' / ' + widgetSize(n)).join('; '));
  const folderOff = sizes.filter(n => folder(n) !== widgetSize(n));
  assert('  and so does the folder uploader (folder-upload.js), whose way it is', folderOff.length === 0,
    folderOff.slice(0, 5).map(n => n + ': ' + folder(n) + ' / ' + widgetSize(n)).join('; '));
  const KINDS = ['pdf', 'docx', 'xlsx', 'pptx', 'csv', 'txt', 'md', 'image', 'plans'];
  const words = KINDS.map(widgetKind);
  assert('kinds in words, never an upper-cased extension: PDF, Word document, Excel workbook, PowerPoint, CSV, Text, Markdown, Picture, Plan set',
    words.join(', ') === 'PDF, Word document, Excel workbook, PowerPoint, CSV, Text, Markdown, Picture, Plan set', words.join(', '));
  assert('  a kind it does not know is no word at all', widgetKind('heic') === '' && widgetKind('') === '' && widgetKind(null) === '' && widgetKind('constructor') === '');
  const kindOff = KINDS.concat(['PDF', 'IMAGE', 'heic', '', 'constructor', 'toString']).filter(k => pageKind(k) !== widgetKind(k));
  assert('  the page\'s copy writes every kind as the widget does', kindOff.length === 0, kindOff.join(', '));
  // The reader has no way of its own: it is handed the widget's.
  const reader = fs.readFileSync(root('mathis-preview.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert('the reader writes no size or kind of its own (no KB, MB or bytes words; no kind table): it asks the host',
    !/' (KB|MB|GB|B|bytes)'/.test(reader) && !/Word document|Excel workbook|\bimage\s*:\s*'Picture'/.test(reader)
      && /host\.sizeWords\(/.test(reader) && /host\.kindWords\(/.test(reader));
  const widget = fs.readFileSync(root('mathis.js'), 'utf8');
  assert('  and the widget hands it its own (previewHost: sizeWords, kindWords), as it does the page (library.sizeWords, kindWords)',
    /sizeWords: fileSizeWords,\s*kindWords: fileKindWords/.test(widget) && /sizeWords: function \(n\) \{ return fileSizeWords\(n\); \}/.test(widget)
      && /kindWords: function \(kind\) \{ return fileKindWords\(kind\); \}/.test(widget));
  const page = fs.readFileSync(root('mathis.html'), 'utf8');
  assert('the drawer writes a document\'s kind in those words (no upper-cased kind)', !/kind \|\| ''\)\.toUpperCase\(\)/.test(page)
    && /\[kindOf\(isPlan \? 'plans' : d\.kind\)\]/.test(page));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
