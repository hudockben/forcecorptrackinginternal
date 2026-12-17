#!/usr/bin/env node
'use strict';
/**
 * Tests for the plan renderer (api/lib/plan-render.js), in a real headless
 * Chromium running the real pdf.js, on synthetic sheets made at test time
 * (scripts/make-plan-fixtures.js: CCITT G4, JBIG2 and JPEG 2000 scans, a
 * scanner's OCR, rotated and odd-sized sheets, locked files, a blank page, a
 * dense notes sheet, an aerial photo). No model is called; nothing leaves the
 * machine (the renderer's page answers every request itself).
 *
 *   node scripts/test-plan-render.js
 *     (skips cleanly when there is no Chrome: set CHROME_EXECUTABLE_PATH, or
 *      have Playwright's Chromium at /opt/pw-browsers. Runs single-process,
 *      as on Vercel, unless CHROME_SINGLE_PROCESS=0; one section always runs
 *      a multi-process browser too.)
 *
 * What it holds the renderer to:
 *   - every picture is the size the API keeps (the vision guide's
 *     resized_size, its own examples included), and under 3.75 MB;
 *   - every text-layer word, found independently (doc-text's own reader and
 *     Helvetica's widths), lies wholly inside at least one tile;
 *   - each scan draws, a 300 ppi scan stays well inside a 2 GB function, and
 *     twenty sheets in one browser do not grow its memory;
 *   - rotated and odd-sized sheets come out as shown; a blank page, a locked
 *     file and a sheet too large are refused in plain words.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const CHROME = [
  process.env.CHROME_EXECUTABLE_PATH,
  process.env.PW_CHROMIUM,
  '/opt/pw-browsers/chromium_headless_shell-1194/chrome-linux/headless_shell',
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/opt/pw-browsers/chromium',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(p => p && fs.existsSync(p) && fs.statSync(p).isFile());

const pr = require(path.join(ROOT, 'api/lib/plan-render.js'));
const fxm = require('./make-plan-fixtures');
const { extractLayout } = require(path.join(ROOT, 'api/lib/doc-text.js'));
const PDFLib = require('../vendor/pdf-lib.min.js');

let passed = 0, failed = 0;
const out = process.stdout;
function assert(label, cond, detail) {
  if (cond) { passed++; out.write(`  ok   ${label}\n`); }
  else { failed++; out.write(`  FAIL ${label}${detail !== undefined ? ` — ${String(detail).slice(0, 600)}` : ''}\n`); }
}
function section(name) { out.write(`\n${name}\n`); }
async function caught(p) { try { await p; return null; } catch (e) { return e; } }

// ── The guide's sizing rule (pure: no browser) ──────────────────────────────
// resized_size from the claude-api vision guide (shared/vision-coordinates.md),
// run in Python for these sizes: [w, h, w', h'] on the high-resolution tier
// (2576 px, 4784 tokens), and the guide's own two standard-tier examples.
const HIGH = [[1920, 1080, 1920, 1080], [1075, 1520, 1075, 1520], [36000, 24000, 2352, 1568], [10800, 7200, 2352, 1568],
  [5292, 3780, 2274, 1624], [18500, 12500, 2324, 1570], [2352, 1568, 2352, 1568], [2353, 1569, 2352, 1568], [17000, 11000, 2380, 1540],
  [4000, 4000, 1932, 1932], [30000, 42000, 1624, 2274], [100, 5000, 52, 2576], [8000, 7999, 1932, 1932], [2576, 2576, 1932, 1932],
  [3000, 100, 2576, 86], [1, 1, 1, 1], [999, 7, 999, 7], [12345, 6789, 2576, 1417], [5355, 2521, 2576, 1213], [6518, 10714, 1499, 2464],
  [841, 1236, 841, 1236], [8829, 1592, 2576, 464], [6041, 9598, 1516, 2408], [1000, 8363, 308, 2576], [3567, 664, 2576, 480],
  [1458, 7154, 525, 2576], [6901, 1194, 2576, 446], [3993, 1536, 2576, 991], [9078, 7005, 2184, 1685], [1018, 9314, 282, 2576]];
const fits = (w, h) => Math.ceil(w / 28) * 28 <= 2576 && Math.ceil(h / 28) * 28 <= 2576 && Math.ceil(w / 28) * Math.ceil(h / 28) <= 4784;

function testSizing() {
  section('Sizes: the vision guide\'s rule');
  assert('standard tier: 1920 × 1080 → 1456 × 819 (the guide\'s example)', String(pr.resizedSizeFor(1920, 1080, 1568, 1568)) === '1456,819', pr.resizedSizeFor(1920, 1080, 1568, 1568));
  assert('standard tier: 1075 × 1520 → 924 × 1307 (the guide\'s example)', String(pr.resizedSizeFor(1075, 1520, 1568, 1568)) === '924,1307', pr.resizedSizeFor(1075, 1520, 1568, 1568));
  const bad = HIGH.filter(([w, h, a, b]) => String(pr.resizedSize(w, h)) !== `${a},${b}`);
  assert(`high tier: ${HIGH.length} sizes match the guide's resized_size`, bad.length === 0, JSON.stringify(bad.map(([w, h]) => [w, h, pr.resizedSize(w, h)])));
  let worst = null;
  for (let i = 0; i < 400; i++) {
    const w = 1 + Math.floor(((i * 7919) % 14000) + (i % 13)), h = 1 + Math.floor(((i * 104729) % 9000) + (i % 7));
    const [a, b] = pr.resizedSize(w, h);
    if (!fits(a, b) || String(pr.resizedSize(a, b)) !== `${a},${b}` || a > w || b > h) { worst = [w, h, a, b]; break; }
  }
  assert('every result fits the tier, is never larger, and is its own size again', worst === null, JSON.stringify(worst));
  assert('tokens are ceil(w/28) × ceil(h/28)', pr.imageTokens(2352, 1568) === 84 * 56 && pr.imageTokens(29, 1) === 2);
  const lay = pr.layoutFor(36, 24);
  assert('36 × 24: the overview is 2352 × 1568 and the tiles are 2 × 2', lay.overview.w === 2352 && lay.overview.h === 1568 && lay.rows === 2 && lay.cols === 2, JSON.stringify(lay));
  const tab = pr.layoutFor(17, 11);
  assert('11 × 17: the overview is sharp enough, no tiles', tab.rows === 0 && tab.cols === 0 && tab.overview.w === 2380, JSON.stringify(tab));
  const e1 = pr.layoutFor(42, 30);
  assert('30 × 42: tiled', e1.rows >= 2 && e1.cols >= 2, JSON.stringify(e1));
  for (const [w, h] of [[36, 24], [24, 36], [42, 30], [17, 11], [11, 17], [48, 36], [8.5, 11]]) {
    const s = pr.largestFor(w, h);
    assert(`largestFor(${w}, ${h}) is a size the model keeps`, String(pr.resizedSize(s.w, s.h)) === `${s.w},${s.h}` && fits(s.w, s.h), JSON.stringify(s));
  }
}

// ── Pictures, looked at in the browser ──────────────────────────────────────
const magic = img => (img.mediaType === 'image/png' ? img.data.slice(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  : img.mediaType === 'image/jpeg' ? img.data.slice(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) : false);

/** Decodes pictures in a page of the renderer's own browser: [{ w, h, mean, dark }] (luminance; dark < 160). */
async function look(renderer, imgs, { diffWith = null } = {}) {
  const page = await renderer.browser.newPage();
  try {
    const list = imgs.map(i => ({ type: i.mediaType || 'image/jpeg', b64: (i.data || i).toString('base64') }));
    const other = diffWith ? diffWith.map(i => ({ type: i.mediaType || 'image/jpeg', b64: (i.data || i).toString('base64') })) : null;
    return await page.evaluate(async (list, other) => {
      const pixels = async ({ type, b64 }) => {
        const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        const bmp = await createImageBitmap(new Blob([bytes], { type }));
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(bmp, 0, 0);
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        c.width = 0; c.height = 0;
        return { w: bmp.width, h: bmp.height, d };
      };
      const res = [];
      for (let k = 0; k < list.length; k++) {
        const a = await pixels(list[k]);
        let sum = 0, dark = 0, diff = null;
        for (let i = 0; i < a.d.length; i += 4) {
          const l = (a.d[i] * 299 + a.d[i + 1] * 587 + a.d[i + 2] * 114) / 1000;
          sum += l; if (l < 160) dark++;
        }
        if (other && other[k]) {
          const b = await pixels(other[k]);
          if (b.w === a.w && b.h === a.h) {
            let s = 0;
            for (let i = 0; i < a.d.length; i += 4) s += Math.abs(a.d[i] - b.d[i]) + Math.abs(a.d[i + 1] - b.d[i + 1]) + Math.abs(a.d[i + 2] - b.d[i + 2]);
            diff = s / (a.w * a.h * 3);
          } else diff = Infinity;
        }
        const n = a.w * a.h;
        res.push({ w: a.w, h: a.h, mean: sum / n, dark: dark / n, diff });
      }
      return res;
    }, list, other);
  } finally { await page.close().catch(() => {}); }
}

/** Every picture of a render: the overview and each tile's. */
const imagesOf = r => [r.overview, ...r.tiles.map(t => t.img)];
const ALL_IMAGES = [];

function checkPictures(label, r) {
  const imgs = imagesOf(r);
  ALL_IMAGES.push(...imgs.map(i => ({ label, i })));
  const wrongSize = imgs.filter(i => String(pr.resizedSize(i.width, i.height)) !== `${i.width},${i.height}`);
  assert(`${label}: every picture is a size the model keeps`, wrongSize.length === 0, JSON.stringify(wrongSize.map(i => [i.width, i.height])));
  const big = imgs.filter(i => !(i.data.length < pr.MAX_IMAGE_BYTES));
  assert(`${label}: every picture is under 3.75 MB`, big.length === 0, JSON.stringify(big.map(i => i.data.length)));
  assert(`${label}: tokens and picture formats are right`, imgs.every(i => i.tokens === pr.imageTokens(i.width, i.height) && magic(i)),
    JSON.stringify(imgs.map(i => [i.mediaType, i.tokens])));
  const ov = pr.largestFor(r.sheetIn.w, r.sheetIn.h);
  assert(`${label}: the overview is the largest the model keeps for the sheet`, r.overview.width === ov.w && r.overview.height === ov.h, `${r.overview.width}x${r.overview.height} vs ${ov.w}x${ov.h}`);
  assert(`${label}: the preview is a JPEG of at most ${pr.PREVIEW_EDGE} px`, Buffer.isBuffer(r.preview) && r.preview.slice(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])));
}

// ── Words, found independently ──────────────────────────────────────────────
let HELV = null;
async function helvetica() {
  if (!HELV) {
    const doc = await PDFLib.PDFDocument.create();
    HELV = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
  }
  return HELV;
}
/**
 * Every text-layer word of a PDF's first page in inches as shown, read by
 * doc-text's own reader (its own pdf.js, in its own process), each word's
 * share of its run measured with Helvetica's widths, its box from the
 * capital height down to the descenders.
 */
async function wordsOf(file) {
  const font = await helvetica();
  const wid = s => { try { return font.widthOfTextAtSize(s, 1); } catch (_) { return s.length * 0.55; } };
  const lay = await extractLayout(fs.readFileSync(file), { maxPages: 1 });
  const pg = lay.pages[0];
  const words = [];
  for (const it of pg.items || []) {
    const [str, x, y, w, h, angle] = Array.isArray(it) ? it : [it.str, it.x, it.y, it.w, it.h, it.angle];
    const total = wid(str) || 1;
    const a = (Number(angle) || 0) * Math.PI / 180;
    const dx = Math.cos(a), dy = Math.sin(a), ux = dy, uy = -dx;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(str))) {
      const t0 = (wid(str.slice(0, m.index)) / total) * w, t1 = (wid(str.slice(0, m.index + m[0].length)) / total) * w;
      const pts = [];
      for (const t of [t0, t1]) {
        const bx = x + dx * t, by = y + dy * t;
        pts.push([bx + ux * 0.72 * h, by + uy * 0.72 * h], [bx - ux * 0.21 * h, by - uy * 0.21 * h]);
      }
      const xs = pts.map(p => p[0] / 72), ys = pts.map(p => p[1] / 72);
      words.push({ text: m[0], x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) });
    }
  }
  return { words, width: pg.width / 72, height: pg.height / 72 };
}

const SLACK = 0.02;   // inches: a fiftieth, under a pixel of the sharpest tile
function wordsOutside(words, r) {
  const boxes = r.tiles.length ? r.tiles.map(t => t.box) : [{ x: 0, y: 0, w: r.sheetIn.w, h: r.sheetIn.h }];
  return words.filter(wd => !boxes.some(b => wd.x0 >= b.x - SLACK && wd.y0 >= b.y - SLACK && wd.x1 <= b.x + b.w + SLACK && wd.y1 <= b.y + b.h + SLACK));
}

// ── Memory (Linux): Chromium's own processes, PSS ───────────────────────────
const canMeasure = (() => { try { fs.readFileSync('/proc/self/smaps_rollup', 'utf8'); return true; } catch (_) { return false; } })();
function memoryOf(pid) {
  if (!pid || !canMeasure) return { pss: 0, procs: 0 };
  const rows = execFileSync('ps', ['-e', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')
    .map(l => l.trim().split(/\s+/).map(Number)).filter(r => r.length === 2);
  const kids = new Map();
  for (const [p, pp] of rows) { if (!kids.has(pp)) kids.set(pp, []); kids.get(pp).push(p); }
  let pss = 0, procs = 0;
  const st = [pid];
  while (st.length) {
    const p = st.pop();
    try {
      const m = fs.readFileSync(`/proc/${p}/smaps_rollup`, 'utf8').match(/^Pss:\s+(\d+)/m);
      pss += m ? Number(m[1]) : 0; procs++;
    } catch (_) { /* gone */ }
    for (const k of kids.get(p) || []) st.push(k);
  }
  return { pss: pss / 1024, procs };
}
async function peakDuring(renderer, fn) {
  let peak = 0;
  const poll = setInterval(() => { try { peak = Math.max(peak, memoryOf(renderer.pid).pss); } catch (_) { /* gone */ } }, 50);
  try { const value = await fn(); peak = Math.max(peak, memoryOf(renderer.pid).pss); return { value, peak }; }
  finally { clearInterval(poll); }
}

// ── The suite ───────────────────────────────────────────────────────────────
(async () => {
  testSizing();
  testDecodingPath();
  if (!CHROME) {
    out.write('\nno Chrome/Chromium on this box — skipping the browser checks\n');
    return finish();
  }
  process.env.CHROME_EXECUTABLE_PATH = CHROME;
  if (process.env.CHROME_SINGLE_PROCESS == null) process.env.CHROME_SINGLE_PROCESS = '1';
  out.write(`\nChrome: ${CHROME}${process.env.CHROME_SINGLE_PROCESS === '1' ? ' (single-process, as on Vercel)' : ''}\n`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-render-test-'));
  const fx = await fxm.makeRenderFixtures({ dir: path.join(dir, 'render') });
  const set = await fxm.makePlanFixtures({ dir: path.join(dir, 'set') });
  const read = f => fs.readFileSync(f);
  const renderer = await pr.openRenderer();
  try {
    await testPlainSheet(renderer, fx, read);
    await testDensity(renderer);
    await testWordsInsideTiles(renderer, fx, set, read);
    await testRotatedAndOddSizes(renderer, fx, read);
    await testScans(renderer, fx, read);
    await testScanMemory(renderer, fx, read);
    await testRefusals(renderer, fx, read);
    await testHeavy(renderer, fx, read);
    await testCrops(renderer, fx, read);
    await testPhoto(renderer, fx, read);
    await testManySheets(renderer, fx, set, read, 'this browser');
  } finally {
    await renderer.close();
  }
  await testMultiProcess(fx, set, read);
  await testClosed();
  await testBrowserGone(fx, read);

  section('Every picture made in this run');
  const over = ALL_IMAGES.filter(({ i }) => !(i.data.length < pr.MAX_IMAGE_BYTES));
  assert(`all ${ALL_IMAGES.length} pictures are under 3.75 MB`, over.length === 0, JSON.stringify(over.map(o => [o.label, o.i.data.length])));
  const odd = ALL_IMAGES.filter(({ i }) => String(pr.resizedSize(i.width, i.height)) !== `${i.width},${i.height}`);
  assert('all of them are sizes the model keeps', odd.length === 0, JSON.stringify(odd.map(o => [o.label, o.i.width, o.i.height])));

  fs.rmSync(dir, { recursive: true, force: true });
  return finish();
})().catch(err => { console.error(err); process.exit(1); });

function finish() {
  out.write(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

function testDecodingPath() {
  section('Which decoder a file\'s pictures get');
  const h = pr._internal.hasNativeImages;
  const s = fxm.scanSheetBits(4, 3, 100, { notes: 2 });
  const g4 = { dict: `/Type /XObject /Subtype /Image /Width ${s.w} /Height ${s.h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns ${s.w} /Rows ${s.h} >>`, stream: fxm.ccittG4(s.bits, s.w, s.h) };
  const jpg = (w, hh) => ({ dict: `/Type /XObject /Subtype /Image /Width ${w} /Height ${hh} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode`, stream: fxm.flatJpeg(w, hh) });
  const doc = (...images) => fxm.handPdf([
    { dict: '/Type /Catalog /Pages 2 0 R' }, { dict: '/Type /Pages /Kids [3 0 R] /Count 1' },
    { dict: `/Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Resources << /XObject << ${images.map((_, i) => `/Im${i} ${5 + i} 0 R`).join(' ')} >> >> /Contents 4 0 R` },
    { dict: '', stream: Buffer.from(images.map((_, i) => `q 100 0 0 100 ${i * 120} 0 cm /Im${i} Do Q`).join('\n'), 'latin1') },
    ...images,
  ]);
  assert('a CCITT scan alone: pdf.js keeps it packed', h(doc(g4)) === false);
  assert('a JPEG alone: Chromium decodes it to the size drawn', h(doc(jpg(800, 600))) === true);
  assert('a big CCITT scan with a small JPEG logo: the scan decides', h(doc(g4, jpg(40, 20))) === false);
  assert('a big JPEG with a small CCITT stamp: the JPEG decides', h(doc(jpg(1600, 1200), g4)) === true);
  assert('no pictures at all: no', h(doc()) === false);
}

async function testPlainSheet(renderer, fx, read) {
  section('A plain 36 × 24 sheet');
  const r = await renderer.renderSheet({ pdf: read(fx.plain), rotation: 0, widthPt: 2592, heightPt: 1728 });
  assert('drawn at 36 × 24 in', Math.abs(r.sheetIn.w - 36) < 0.01 && Math.abs(r.sheetIn.h - 24) < 0.01, JSON.stringify(r.sheetIn));
  checkPictures('plain', r);
  assert('four tiles, 2 × 2, each at 100 DPI or better', r.tiles.length === 4 && r.grid.rows === 2 && r.grid.cols === 2 && r.tiles.every(t => t.img.dpi >= pr.MIN_DPI),
    JSON.stringify(r.tiles.map(t => [t.id, t.img.dpi])));
  assert('tile ids and cuts are labelled', r.tiles.map(t => t.id).join() === 'r0c0,r0c1,r1c0,r1c1' && r.tiles.every(t => t.cut === 'gutter' || t.cut === 'overlap'));
  const union = (axis, len) => {
    const spans = r.tiles.map(t => axis === 'x' ? [t.box.x, t.box.x + t.box.w] : [t.box.y, t.box.y + t.box.h]).sort((a, b) => a[0] - b[0]);
    let reach = 0;
    for (const [a, b] of spans) { if (a > reach + 0.02) return false; reach = Math.max(reach, b); }
    return reach >= len - 0.02;
  };
  assert('the tiles cover the whole sheet', union('x', 36) && union('y', 24), JSON.stringify(r.tiles.map(t => t.box)));
  assert('each tile\'s box is what its picture shows (pixels ÷ DPI)', r.tiles.every(t => Math.abs(t.box.w - t.img.width / t.img.dpi) < 1e-6 && Math.abs(t.box.h - t.img.height / t.img.dpi) < 1e-6));
  assert('the text layer is read, with the sheet number placed in the title block',
    r.textSource === 'layer' && r.textLines.some(l => l.text.includes('C-301') && l.box.x > 27 && l.box.y > 18), JSON.stringify(r.textLines.slice(-3)));
  assert('density comes from the drawing\'s own paths', r.density.from === 'paths' && r.density.strokes >= 0 && r.density.estWords === Math.round(r.density.strokes / 10), JSON.stringify(r.density));
  assert('not blank, not a picture-only sheet', !r.blank && !r.imageOnly && r.inkFraction > 0.005, r.inkFraction);
  const seen = await look(renderer, [r.overview, ...r.tiles.map(t => t.img), { mediaType: 'image/jpeg', data: r.preview }]);
  assert('every picture decodes at its stated size', seen.slice(0, 5).every((s, i) => s.w === imagesOf(r)[i].width && s.h === imagesOf(r)[i].height), JSON.stringify(seen));
  assert('the preview is at most 1200 px on its long side', Math.max(seen[5].w, seen[5].h) <= pr.PREVIEW_EDGE, JSON.stringify(seen[5]));
  assert('the overview and each tile show ink', seen.slice(0, 5).every(s => s.dark > 0.002), JSON.stringify(seen.map(s => s.dark)));
  assert('it took under 20 seconds', r.ms < 20000, r.ms);
}

async function testDensity(renderer) {
  section('Density: drawn letters counted, dashes, dots and big lines not');
  // 150 letters 8 pt tall; 150 drawn 16 pt and scaled by half (8 pt shown);
  // 100 drawn 16 pt (too big for a letter); 300 single dashes (a pipe's line
  // type); 300 dots; 50 long lines. Only the first 300 are letters.
  const ops = ['1 w'];
  const at = i => [72 + (i % 40) * 30, 1600 - Math.floor(i / 40) * 30];
  for (let i = 0; i < 150; i++) { const [x, y] = at(i); ops.push(`${x} ${y} m ${x + 3} ${y + 8} l ${x + 6} ${y} l S`); }
  ops.push('q 0.5 0 0 0.5 0 0 cm');
  for (let i = 150; i < 300; i++) { const [x, y] = at(i); ops.push(`${2 * x} ${2 * y} m ${2 * x + 6} ${2 * y + 16} l ${2 * x + 12} ${2 * y} l S`); }
  ops.push('Q');
  for (let i = 300; i < 400; i++) { const [x, y] = at(i); ops.push(`${x} ${y} m ${x + 6} ${y + 16} l ${x + 12} ${y} l S`); }
  for (let i = 400; i < 700; i++) { const [x, y] = at(i); ops.push(`${x} ${y} m ${x + 6} ${y} l S`); }
  for (let i = 700; i < 1000; i++) { const [x, y] = at(i); ops.push(`${x} ${y} m ${x + 0.5} ${y} l S`); }
  for (let i = 0; i < 50; i++) ops.push(`100 ${100 + i * 4} m 2400 ${100 + i * 4} l 2400 ${200 + i * 4} l S`);
  const pdf = fxm.handPdf([
    { dict: '/Type /Catalog /Pages 2 0 R' }, { dict: '/Type /Pages /Kids [3 0 R] /Count 1' },
    { dict: '/Type /Page /Parent 2 0 R /MediaBox [0 0 2592 1728] /Contents 4 0 R' },
    { dict: '', stream: Buffer.from(ops.join('\n'), 'latin1') },
  ]);
  const r = await renderer.renderSheet({ pdf });
  assert('exactly the 300 letters are counted, as 30 drawn words', r.density.strokes === 300 && r.density.estWords === 30 && r.density.from === 'paths', JSON.stringify(r.density));
}

async function testWordsInsideTiles(renderer, fx, set, read) {
  section('Every text-layer word wholly inside a tile (words found by doc-text, measured in Helvetica)');
  const files = [
    ['plain', fx.plain], ['dense notes', fx.dense], ['stored turned 90', fx.rotated90], ['stored turned 180', fx.rotated180],
    ['stored turned 270', fx.rotated270], ['30 × 42', fx.sheet30x42], ['owner password', fx.ownerLocked], ['shared resources', fx.shared],
    ['scanner OCR', fx.ocrScan], ['set: rotated', set.rotated], ['set: 24 × 36 text poster', set.bigText], ['set: cover', set.threeProject[0]],
    ['set: sheet', set.threeProject[6]],
  ];
  let total = 0;
  for (const [label, file] of files) {
    const r = await renderer.renderSheet({ pdf: read(file) });
    const { words } = await wordsOf(file);
    total += words.length;
    const missed = wordsOutside(words, r);
    assert(`${label}: all ${words.length} words lie inside a tile`, words.length > 0 && missed.length === 0,
      `${missed.length} outside, e.g. ${JSON.stringify(missed.slice(0, 3).map(w => [w.x0, w.y0, w.x1, w.y1].map(v => v.toFixed(2))))}; tiles ${JSON.stringify(r.tiles.map(t => t.box))}`);
    checkPictures(label, r);
  }
  assert('the check saw thousands of words', total > 5000, total);
  const dense = await renderer.renderSheet({ pdf: read(fx.dense) });
  assert('dense notes: words crossing both middles were kept whole (the tiles were stretched, or cut in a gutter)',
    dense.cuts.x.length === 1 && dense.cuts.y.length === 1, JSON.stringify(dense.cuts));
}

async function testRotatedAndOddSizes(renderer, fx, read) {
  section('Rotated and odd sizes');
  const plain = await renderer.renderSheet({ pdf: read(fx.plain) });
  const pnum = plain.textLines.find(l => l.text.includes('C-301'));
  for (const deg of [90, 180, 270]) {
    // A caller's record of no rotation does not turn the sheet: the file's own /Rotate decides.
    const r = await renderer.renderSheet({ pdf: read(fx[`rotated${deg}`]), rotation: 0 });
    assert(`stored turned ${deg}: shown 36 × 24, its /Rotate read`, Math.abs(r.sheetIn.w - 36) < 0.01 && Math.abs(r.sheetIn.h - 24) < 0.01 && r.rotate === deg, JSON.stringify([r.sheetIn, r.rotate]));
    const num = r.textLines.find(l => l.text.includes('C-301'));
    assert(`stored turned ${deg}: the sheet number sits where the upright sheet's does`, num && pnum && Math.abs(num.box.x - pnum.box.x) < 0.05 && Math.abs(num.box.y - pnum.box.y) < 0.05,
      JSON.stringify([num && num.box, pnum && pnum.box]));
    const [d] = await look(renderer, [r.overview], { diffWith: [plain.overview] });
    assert(`stored turned ${deg}: the overview is the upright sheet's`, d.diff < 1.5, d.diff);
    checkPictures(`turned ${deg}`, r);
  }
  const tab = await renderer.renderSheet({ pdf: read(fx.tabloid) });
  assert('11 × 17: no tiles, an overview of 2380 × 1540 (140 DPI)', tab.tiles.length === 0 && tab.overview.width === 2380 && tab.overview.height === 1540 && Math.round(tab.overview.dpi) === 140,
    JSON.stringify([tab.tiles.length, tab.overview.width, tab.overview.height, tab.overview.dpi]));
  checkPictures('11 × 17', tab);
  const e1 = await renderer.renderSheet({ pdf: read(fx.sheet30x42) });
  assert('30 × 42: shown as its page box says, tiled, each tile at 100 DPI or better',
    Math.abs(e1.sheetIn.w - 42) < 0.01 && Math.abs(e1.sheetIn.h - 30) < 0.01 && e1.tiles.length >= 4 && e1.tiles.every(t => t.img.dpi >= pr.MIN_DPI),
    JSON.stringify([e1.sheetIn, e1.tiles.map(t => t.img.dpi)]));
  checkPictures('30 × 42', e1);
}

async function testScans(renderer, fx, read) {
  section('Scans: each kind draws');
  const scans = [['CCITT G4, 200 ppi', fx.g4Scan], ['CCITT G4, 300 ppi', fx.g4Scan300], ['JBIG2, 150 ppi', fx.jbig2Scan],
    ['scanner OCR over G4', fx.ocrScan], ['G4 stored turned', fx.rotatedScan], ['G4 with a JPEG logo', fx.mixedScan]];
  if (fx.jpxScan) scans.push(['JPEG 2000, 100 ppi', fx.jpxScan]);
  else out.write(`  (JPEG 2000 not checked: ${fx.jpxMissing})\n`);
  const byLabel = {};
  for (const [label, file] of scans) {
    const truth = file === fx.g4Scan300 ? fx.scanWords300.length : fx.scanWords.length;
    const r = await renderer.renderSheet({ pdf: read(file) });
    byLabel[label] = r;
    checkPictures(label, r);
    assert(`${label}: not blank, a picture-only sheet with ink`, !r.blank && r.imageOnly && r.inkFraction > 0.01, JSON.stringify([r.blank, r.imageOnly, r.inkFraction]));
    const seen = await look(renderer, imagesOf(r));
    assert(`${label}: the overview and every tile show ink`, seen.every(s => s.dark > 0.003), JSON.stringify(seen.map(s => s.dark.toFixed(4))));
    assert(`${label}: density counted from the pixels, near the ${truth} words drawn`,
      r.density.from === 'pixels' && r.density.estWords > truth * 0.6 && r.density.estWords < truth * 1.8, JSON.stringify(r.density));
  }
  const g4 = byLabel['CCITT G4, 200 ppi'], turned = byLabel['G4 stored turned'];
  assert('the scans without JPEG were drawn by the page a part at a time', ['CCITT G4, 200 ppi', 'CCITT G4, 300 ppi', 'JBIG2, 150 ppi', 'G4 stored turned', 'G4 with a JPEG logo'].every(k => byLabel[k].ops.bigPictures === 1),
    JSON.stringify(Object.entries(byLabel).map(([k, v]) => [k, v.ops.bigPictures])));
  if (fx.jpxScan) assert('the JPEG 2000 scan was left to pdf.js (decoded to the size drawn)', byLabel['JPEG 2000, 100 ppi'].ops.bigPictures === 0);
  const [d] = await look(renderer, [turned.overview], { diffWith: [g4.overview] });
  assert('a scan stored turned shows as the upright scan does', d.diff < 1, d.diff);
  assert('the logo beside a scan is drawn too', byLabel['G4 with a JPEG logo'].inkFraction > g4.inkFraction + 0.002,
    JSON.stringify([byLabel['G4 with a JPEG logo'].inkFraction, g4.inkFraction]));
  const truth = fx.scanWords.length;
  const ocr = byLabel['scanner OCR over G4'];
  assert('a scanner\'s invisible text is the text source, not a text layer', ocr.textSource === 'scanner' && ocr.textWords > truth * 0.8, JSON.stringify([ocr.textSource, ocr.textWords]));
  assert('a scan without OCR has no text', g4.textSource === 'none' && g4.textWords === 0);
  // A word of the scan, read back from a crop of the native pixels.
  const wd = fx.scanWords.find(w => w.x > 25 && w.y > 18) || fx.scanWords[fx.scanWords.length - 1];
  const crops = await renderer.renderCrops({ pdf: read(fx.g4Scan300), boxes: [{ x: wd.x - 0.1, y: wd.y - 0.1, w: wd.w + 0.2, h: wd.h + 0.2 }, { x: 0.05, y: 0.05, w: 0.6, h: 0.4 }], dpi: 300 });
  const [cw, ce] = await look(renderer, crops);
  assert('a crop of a 300 ppi scan at 300 DPI shows the word, a crop of its margin shows nothing',
    Math.abs(crops[0].dpi - 300) < 1 && cw.dark > 0.05 && ce.dark < 0.001, JSON.stringify([crops[0].dpi, cw.dark, ce.dark]));
  const bad = await caught(renderer.renderSheet({ pdf: read(fx.badScan), allowBlank: true }));
  assert('a damaged JBIG2 scan does not stop the renderer', !bad || ['render_failed', 'blank'].includes(bad.reason), bad && bad.message);
  const after = await renderer.renderSheet({ pdf: read(fx.plain) });
  assert('…and the next sheet draws as before', !after.blank && after.tiles.length === 4);
}

async function testScanMemory(shared, fx, read) {
  section('A 300 ppi scan stays within memory (Chromium\'s processes, PSS)');
  if (!canMeasure) { out.write('  (no /proc here: memory not measured)\n'); return; }
  // Measured in a single-process browser, as on Vercel, whatever mode the
  // rest of the suite runs in: a multi-process browser's PSS adds up its
  // GPU, network and zygote processes too, which a function never has.
  void shared;
  const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));
  const keep = process.env.CHROME_SINGLE_PROCESS;
  process.env.CHROME_SINGLE_PROCESS = '1';
  let renderer;
  try { renderer = await pr.openRenderer({ launch: launchBrowser }); }
  finally { if (keep == null) delete process.env.CHROME_SINGLE_PROCESS; else process.env.CHROME_SINGLE_PROCESS = keep; }
  try { await testScanMemoryIn(renderer, fx, read); }
  finally { await renderer.close(); }
}

async function testScanMemoryIn(renderer, fx, read) {
  await renderer.renderSheet({ pdf: read(fx.plain) });
  const base = memoryOf(renderer.pid).pss;
  const { value: r, peak } = await peakDuring(renderer, () => renderer.renderSheet({ pdf: read(fx.g4Scan300) }));
  out.write(`  36 × 24 at 300 ppi (10,800 × 7,200): ${(r.ms / 1000).toFixed(1)} s, Chromium ${Math.round(base)} MB before, ${Math.round(peak)} MB at its peak\n`);
  assert('the peak stays under 1,000 MB (a 2 GB function also holds Node and the sheet)', peak < 1000, Math.round(peak));
  assert('it took under 30 seconds', r.ms < 30000, r.ms);
  const big = await fxm.bigScanPdf();
  const { value: rj, peak: pj } = await peakDuring(renderer, () => renderer.renderSheet({ pdf: big }));
  out.write(`  a 10,800 × 7,200 JPEG scan: ${(rj.ms / 1000).toFixed(1)} s, ${Math.round(pj)} MB at its peak\n`);
  assert('a JPEG scan of the same size stays under 1,000 MB too', pj < 1000, Math.round(pj));
  const settled = memoryOf(renderer.pid).pss;
  assert('memory comes back after the sheet (within 200 MB of before)', settled < base + 200, `${Math.round(base)} → ${Math.round(settled)}`);
}

async function testRefusals(renderer, fx, read) {
  section('Refused in plain words');
  const blank = await caught(renderer.renderSheet({ pdf: read(fx.blank) }));
  assert('a blank page: reason blank, plain words, the render kept for the record',
    blank && blank.reason === 'blank' && blank.message === pr.MESSAGES.blank && blank.render && blank.render.blank === true && blank.render.inkFraction === 0,
    blank && JSON.stringify([blank.reason, blank.message]));
  const allowed = await renderer.renderSheet({ pdf: read(fx.blank), allowBlank: true });
  assert('…and with allowBlank it is returned, marked blank', allowed.blank === true && allowed.inkFraction < pr.BLANK_INK);
  const locked = await caught(renderer.renderSheet({ pdf: read(fx.userLocked) }));
  assert('a file that needs a password: reason encrypted, plain words', locked && locked.reason === 'encrypted' && locked.message === pr.MESSAGES.encrypted, locked && locked.message);
  const owner = await renderer.renderSheet({ pdf: read(fx.ownerLocked) });
  assert('a file with only an owner password draws, its text read', !owner.blank && owner.textLines.some(l => l.text.includes('C-601')));
  const huge = fxm.handPdf([
    { dict: '/Type /Catalog /Pages 2 0 R' }, { dict: '/Type /Pages /Kids [3 0 R] /Count 1' },
    { dict: '/Type /Page /Parent 2 0 R /MediaBox [0 0 9360 2880] /Contents 4 0 R' },
    { dict: '', stream: Buffer.from('2 w 36 36 m 9000 2800 l S', 'latin1') },
  ]);
  const tooLarge = await caught(renderer.renderSheet({ pdf: huge }));
  assert('a 130 × 40 in page: reason too_large', tooLarge && tooLarge.reason === 'too_large' && tooLarge.message === pr.MESSAGES.too_large, tooLarge && tooLarge.message);
  const junk = await caught(renderer.renderSheet({ pdf: Buffer.from('%PDF-1.7\nthis is not a PDF at all\n') }));
  assert('bytes that are not a PDF: reason render_failed, plain words', junk && junk.reason === 'render_failed' && junk.message === pr.MESSAGES.render_failed, junk && junk.message);
  const empty = await caught(renderer.renderSheet({ pdf: Buffer.alloc(0) }));
  assert('no bytes: render_failed', empty && empty.reason === 'render_failed');
  const pagesBefore = (await renderer.browser.pages()).length;
  const slow = await caught(renderer.renderSheet({ pdf: read(fx.plain), timeoutMs: 1 }));
  assert('out of time: reason timeout, plain words', slow && slow.reason === 'timeout' && slow.message === pr.MESSAGES.timeout, slow && slow.message);
  const slow2 = await caught(renderer.renderSheet({ pdf: read(fx.dense), timeoutMs: 400 }));
  assert('out of time part way through drawing: timeout', slow2 && slow2.reason === 'timeout', slow2 && slow2.reason);
  const next = await renderer.renderSheet({ pdf: read(fx.plain) });
  assert('the renderer goes on after each refusal', next.tiles.length === 4 && !next.blank);
  await new Promise(r => setTimeout(r, 1500));
  const pagesAfter = (await renderer.browser.pages()).length;
  assert('a sheet that ran out of time leaves no page open', pagesAfter <= pagesBefore, `${pagesBefore} → ${pagesAfter}`);
  const messages = [blank, locked, tooLarge, junk, slow].map(e => e && e.message).join(' ');
  assert('no refusal echoes the sheet\'s text or an internal error', !/C-301|GRADING|Error:|at \w+ \(|PasswordException|pdf\.js/i.test(messages), messages);
}

// A sheet drawn line by line by a program: many tiny stroked paths.
function tinyPathsPdf(n, wPt = 2592, hPt = 1728) {
  const lines = ['0.3 w 0 G'];
  for (let i = 0; i < n; i++) {
    const x = 20 + ((i * 7.3) % (wPt - 40)), y = 20 + ((Math.floor(i * 7.3 / (wPt - 40)) * 6.1) % (hPt - 40));
    lines.push(`${x.toFixed(1)} ${y.toFixed(1)} m ${(x + 2).toFixed(1)} ${(y + 3).toFixed(1)} l ${(x + 4).toFixed(1)} ${y.toFixed(1)} l S`);
  }
  return fxm.handPdf([
    { dict: '/Type /Catalog /Pages 2 0 R' }, { dict: '/Type /Pages /Kids [3 0 R] /Count 1' },
    { dict: `/Type /Page /Parent 2 0 R /MediaBox [0 0 ${wPt} ${hPt}] /Contents 4 0 R` },
    { dict: '/Filter /FlateDecode', stream: zlib.deflateSync(Buffer.from(lines.join('\n'), 'latin1')) },
  ]);
}

async function testHeavy(renderer, fx, read) {
  section('A sheet with too much drawn on it is refused before it fills memory');
  assert('the drawing budget is set (paths, points, operations) and named in plain words',
    pr.DRAW_BUDGET && pr.DRAW_BUDGET.paths > 281284 && pr.DRAW_BUDGET.ops > 0 && pr.DRAW_BUDGET.points > 0 && typeof pr.HEAVY_MESSAGE === 'string', JSON.stringify(pr.DRAW_BUDGET));
  // Measured in a single-process browser, as on Vercel (2 GB for the whole
  // function, Node and the sheet included).
  const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));
  const keep = process.env.CHROME_SINGLE_PROCESS;
  process.env.CHROME_SINGLE_PROCESS = '1';
  const solo = await pr.openRenderer({ launch: launchBrowser });
  process.env.CHROME_SINGLE_PROCESS = keep;
  const pdf = tinyPathsPdf(1000000);
  try {
    await solo.renderSheet({ pdf: read(fx.plain) });
    const base = memoryOf(solo.pid).pss;
    const t0 = Date.now();
    const { value: e, peak } = await peakDuring(solo, () => caught(solo.renderSheet({ pdf })));
    const ms = Date.now() - t0;
    out.write(`  1,000,000 tiny stroked paths (${(pdf.length / 1048576).toFixed(1)} MB), single-process: ${(ms / 1000).toFixed(1)} s, Chromium ${Math.round(base)} MB before, ${Math.round(peak)} MB at its peak\n`);
    assert('refused: reason too_large, in plain words', e && e.reason === 'too_large' && e.message === pr.HEAVY_MESSAGE && e.heavy, e && `${e.reason} ${e.message}`);
    assert('…without echoing the sheet', e && !/\d+\.\d+ \d+\.\d+ m/.test(e.message));
    if (canMeasure) assert('…and Chromium stays under 1,300 MB while it is', peak < 1300, Math.round(peak));
    assert('…in under 30 seconds', ms < 30000, ms);
    await new Promise(r => setTimeout(r, 500));
    if (canMeasure) {
      const settled = memoryOf(solo.pid).pss;
      assert('memory comes back after it (within 300 MB of before)', settled < base + 300, `${Math.round(base)} → ${Math.round(settled)}`);
    }
    const next = await solo.renderSheet({ pdf: read(fx.plain) });
    assert('the renderer goes on: the next sheet draws', next.tiles.length === 4 && !next.blank);
    const crops = await caught(solo.renderCrops({ pdf, boxes: [{ x: 1, y: 1, w: 2, h: 2 }], dpi: 250 }));
    assert('crops of a heavy sheet are refused the same way', crops && crops.reason === 'too_large' && crops.heavy, crops && crops.reason);
  } finally { await solo.close(); }

  // The budget is the renderer's: a small one refuses a sheet of 5,000 paths,
  // the default draws it.
  const some = tinyPathsPdf(5000);
  const small = await caught(renderer.renderSheet({ pdf: some, drawBudget: { paths: 1000 } }));
  assert('a sheet over a given budget: too_large, heavy', small && small.reason === 'too_large' && small.heavy && small.message === pr.HEAVY_MESSAGE, small && small.reason);
  const drawn = await renderer.renderSheet({ pdf: some });
  assert('…the same sheet under the default budget draws, counting what it drew', !drawn.blank && drawn.ops && drawn.ops.paths >= 5000 && drawn.ops.paths < (pr.DRAW_BUDGET || {}).paths, JSON.stringify(drawn.ops));
  const smallCrops = await caught(renderer.renderCrops({ pdf: some, boxes: [{ x: 1, y: 1, w: 2, h: 2 }], drawBudget: { paths: 1000 } }));
  assert('…and its crops under that budget too', smallCrops && smallCrops.reason === 'too_large' && smallCrops.heavy, smallCrops && smallCrops.reason);

  // A content stream that unpacks to more than CONTENT_MAX_BYTES (a few KB
  // that inflate to 80 MB) is refused before Chromium sees it.
  const bomb = fxm.handPdf([
    { dict: '/Type /Catalog /Pages 2 0 R' }, { dict: '/Type /Pages /Kids [3 0 R] /Count 1' },
    { dict: '/Type /Page /Parent 2 0 R /MediaBox [0 0 2592 1728] /Contents 4 0 R' },
    { dict: '/Filter /FlateDecode', stream: zlib.deflateSync(Buffer.alloc(80 * 1024 * 1024, 0x20), { level: 9 }) },
  ]);
  const pages = (await renderer.browser.pages()).length;
  const t1 = Date.now();
  const b = await caught(renderer.renderSheet({ pdf: bomb }));
  assert(`a file of ${Math.round(bomb.length / 1024)} KB that unpacks to 80 MB: too_large, heavy, at once`, b && b.reason === 'too_large' && b.heavy && b.message === pr.HEAVY_MESSAGE
    && Date.now() - t1 < 5000, b && `${b.reason} ${Date.now() - t1} ms`);
  assert('…before any page was opened for it', (await renderer.browser.pages()).length === pages);
  const tiny = await caught(renderer.renderSheet({ pdf: read(fx.plain), contentMax: 64 }));
  assert('the content limit is the renderer\'s, above the heaviest real sheet\'s 9.2 MB', pr.CONTENT_MAX_BYTES >= 32 * 1024 * 1024
    && tiny && tiny.reason === 'too_large' && tiny.heavy);
}

async function testCrops(renderer, fx, read) {
  section('Crops');
  const pdf = read(fx.plain);
  const r = await renderer.renderSheet({ pdf });
  const num = r.textLines.find(l => l.text.includes('C-301'));
  const crops = await renderer.renderCrops({ pdf, boxes: [{ x: num.box.x - 0.3, y: num.box.y - 0.2, w: 2, h: 0.8 }, { x: 2, y: 2, w: 20, h: 10 }, { x: 35.5, y: 23.5, w: 5, h: 5 }], dpi: 250 });
  assert('three crops', crops.length === 3);
  assert('a small box is drawn at 250 DPI, its size exact', crops[0].width === 500 && crops[0].height === 200 && crops[0].dpi === 250, JSON.stringify(crops[0] && [crops[0].width, crops[0].height, crops[0].dpi]));
  assert('a box too big for the model is drawn at the size it keeps (lower DPI)', String(pr.resizedSize(crops[1].width, crops[1].height)) === `${crops[1].width},${crops[1].height}` && crops[1].dpi < 250 && crops[1].width > 2000,
    JSON.stringify([crops[1].width, crops[1].height, crops[1].dpi]));
  assert('a box running off the sheet is kept on it', crops[2].box.x + crops[2].box.w <= 36 + 1e-6 && crops[2].box.y + crops[2].box.h <= 24 + 1e-6, JSON.stringify(crops[2].box));
  assert('every crop is a size the model keeps and under 3.75 MB', crops.every(c => String(pr.resizedSize(c.width, c.height)) === `${c.width},${c.height}` && c.data.length < pr.MAX_IMAGE_BYTES && magic(c)));
  const [seen] = await look(renderer, [crops[0]]);
  assert('the crop of the sheet number shows ink', seen.dark > 0.02, seen.dark);
  const clamp = await renderer.renderCrops({ pdf, boxes: [{ x: 1, y: 1, w: 1, h: 1 }], dpi: 1000 });
  assert('DPI is held to 200–300', clamp[0].dpi === 300, clamp[0].dpi);
  const many = await renderer.renderCrops({ pdf, boxes: Array.from({ length: 20 }, (_, i) => ({ x: i, y: 1, w: 1, h: 1 })), dpi: 200 });
  assert('at most 12 crops a call', many.length === 12, many.length);
  assert('no boxes: no crops (and no browser work)', (await renderer.renderCrops({ pdf, boxes: [] })).length === 0);
}

async function testPhoto(renderer, fx, read) {
  section('An aerial photo (hard to compress)');
  const r = await renderer.renderSheet({ pdf: read(fx.photo) });
  checkPictures('aerial photo', r);
  assert('drawn, not blank', !r.blank && r.inkFraction > 0.2, r.inkFraction);
}

async function testManySheets(renderer, fx, set, read, label) {
  section(`Twenty sheets in one browser (${label}): memory does not grow`);
  const files = [...set.threeProject, fx.g4Scan, fx.dense, fx.photo, fx.jbig2Scan, fx.sheet30x42, fx.ocrScan, fx.mixedScan, fx.rotated90].slice(0, 20);
  const after = [];
  const procs = [];
  let ok = 0;
  for (const f of files) {
    const r = await caught(renderer.renderSheet({ pdf: read(f) }));
    if (!r) ok++;
    const m = memoryOf(renderer.pid);
    after.push(m.pss); procs.push(m.procs);
  }
  assert(`all ${files.length} drew`, ok === files.length, ok);
  if (!canMeasure) { out.write('  (no /proc here: memory not measured)\n'); return; }
  const avg = a => a.reduce((s, v) => s + v, 0) / a.length;
  const first = avg(after.slice(0, 5)), last = avg(after.slice(-5));
  out.write(`  Chromium after each sheet (MB): ${after.map(v => Math.round(v)).join(' ')}\n`);
  assert('the last five sheets leave no more than the first five, give or take 150 MB', last < first + 150, `${Math.round(first)} → ${Math.round(last)}`);
  assert('Chromium\'s process count does not grow', Math.max(...procs.slice(-5)) <= Math.max(...procs.slice(0, 5)) + 1, procs.join(' '));
}

async function testMultiProcess(fx, set, read) {
  section('A multi-process browser (each sheet in a context of its own)');
  const keep = process.env.CHROME_SINGLE_PROCESS;
  process.env.CHROME_SINGLE_PROCESS = '0';
  const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));
  const renderer = await pr.openRenderer({ launch: launchBrowser });
  process.env.CHROME_SINGLE_PROCESS = keep;
  try {
    const r = await renderer.renderSheet({ pdf: read(fx.plain) });
    checkPictures('multi-process', r);
    await testManySheets(renderer, fx, set, read, 'multi-process');
  } finally { await renderer.close(); }
}

async function testClosed() {
  section('A closed renderer');
  const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));
  const renderer = await pr.openRenderer({ launch: launchBrowser });
  await renderer.close();
  const e = await caught(renderer.renderSheet({ pdf: Buffer.from('%PDF-1.7') }));
  assert('refuses with render_failed', e && e.reason === 'render_failed');
  const bad = await caught(pr.openRenderer({ launch: async () => { throw new Error('no chrome here'); } }));
  assert('a browser that will not start: render_failed, plain words', bad && bad.reason === 'render_failed' && bad.message === pr.MESSAGES.render_failed);
}

async function testBrowserGone(fx, read) {
  section('A browser that dies (its memory, most likely): said so, so the queue can start a new one');
  const { launchBrowser } = require(path.join(ROOT, 'api/lib/pdf.js'));
  let renderer = await pr.openRenderer({ launch: launchBrowser });
  try {
    assert('a live renderer is not dead', renderer.dead === false, renderer.dead);
    // Killed while a sheet is being drawn.
    const drawing = caught(renderer.renderSheet({ pdf: tinyPathsPdf(250000) }));
    await new Promise(r => setTimeout(r, 400));
    process.kill(renderer.pid, 'SIGKILL');
    const e = await drawing;
    assert('the sheet being drawn: render_failed, browserGone, not before', e && e.reason === 'render_failed' && e.browserGone === true && !e.before && e.message === pr.MESSAGES.render_failed,
      e && JSON.stringify([e.reason, e.browserGone, e.before, e.message]));
    await new Promise(r => setTimeout(r, 200));
    assert('…and the renderer says it is dead', renderer.dead === true, renderer.dead);
    const t0 = Date.now();
    const next = await caught(renderer.renderSheet({ pdf: read(fx.plain) }));
    assert('the next sheet is refused at once, browserGone and before (not its fault)', next && next.browserGone === true && next.before === true && Date.now() - t0 < 2000,
      next && JSON.stringify([next.reason, next.browserGone, next.before, Date.now() - t0]));
    const crops = await caught(renderer.renderCrops({ pdf: read(fx.plain), boxes: [{ x: 1, y: 1, w: 1, h: 1 }] }));
    assert('…crops too', crops && crops.browserGone === true && crops.before === true);
    await renderer.close();
    renderer = await pr.openRenderer({ launch: launchBrowser });
    const again = await renderer.renderSheet({ pdf: read(fx.plain) });
    assert('a new renderer draws again', again.tiles.length === 4 && renderer.dead === false);
  } finally { await renderer.close(); }
}
