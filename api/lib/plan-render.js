'use strict';
/**
 * Drawing one plan sheet as pictures for the plan reader (plan-read.js):
 * headless Chromium running unpdf's own pdf.js, one browser per cron run, a
 * new page per sheet.
 *
 *   openRenderer({ launch }) → Renderer
 *     launch defaults to ./pdf.js launchBrowser (the report cron's Chromium:
 *     @sparticuz/chromium on Vercel, CHROME_EXECUTABLE_PATH locally).
 *
 *   Renderer.renderSheet({ pdf, rotation, widthPt, heightPt, timeoutMs, allowBlank })
 *     the first page of `pdf`, shown as its own /Rotate says (rotation,
 *     widthPt and heightPt are the caller's record of the page, not orders)
 *     → { sheetIn: { w, h },             inches, as shown (after /Rotate)
 *         overview: Img,                 the whole sheet, the largest size the model keeps
 *         tiles: [{ id: 'r0c0'…, box: { x, y, w, h } (inches, top-left origin),
 *                   cut: 'gutter' | 'overlap', img: Img }],
 *                                        2 × 2 on a 36 × 24 sheet; none on a sheet
 *                                        small enough that the overview is already
 *                                        sharp (11 × 17); more on a very large one
 *         grid: { rows, cols }, cuts: { x: [{ at, mode, ink, crossing }], y: [...] },
 *         textLines: [{ text, box }],    from pdf.js, inches, UNSCRUBBED
 *         textWords, textSource: 'layer' | 'scanner' | 'none',
 *         density: { strokes, estWords, from: 'paths' | 'pixels' },
 *                                        strokes: stroked paths shaped like drawn
 *                                        letters (CAD text), estWords their tenth;
 *                                        on a picture-only sheet, word-sized
 *                                        patches of ink in the overview instead
 *         inkFraction, blank, imageOnly, preview: Buffer (JPEG, about 1200 px), ms }
 *
 *   Renderer.renderCrops({ pdf, rotation, boxes: [{ x, y, w, h }] (inches), dpi })
 *     → Img[]   each box drawn on its own at `dpi` (200–300), never the whole
 *               sheet at that resolution; shrunk only where the model would.
 *
 *   Img = { mediaType: 'image/png' | 'image/jpeg', data: Buffer, width, height, dpi, tokens }
 *
 *   resizedSize(w, h), imageTokens(w, h), largestFor(wIn, hIn), layoutFor(wIn, hIn)
 *     the API's sizing rule for claude-opus-5-5's high-resolution tier (2,576
 *     px on the long edge, 4,784 visual tokens, ceil(w/28) × ceil(h/28)),
 *     ported from the vision guide's resized_size, and what follows from it.
 *
 * Errors: err.reason ∈ render_failed | blank | too_large | timeout | encrypted,
 * with a plain err.message (never the sheet's text). too_large with err.heavy:
 * the sheet has more drawn on it than DRAW_BUDGET (or unpacks past
 * CONTENT_MAX_BYTES), refused before it can take Chromium past the function's
 * memory. render_failed with err.browserGone: Chromium died while the sheet
 * was drawn (with err.before too: it had died before), so the next sheet
 * needs a new renderer (Renderer.dead says so).
 *
 * Renderer.renderSheet and renderCrops also take timeoutMs (default 90 s),
 * drawBudget ({ ops, paths, points }) and contentMax (bytes).
 *
 * How it stays inside a 2 GB function: the pdf.js files are served from a
 * fixed loopback origin by request interception and everything else the page
 * asks for is aborted; a sheet gets its own page (and, in a multi-process
 * browser, its own context), closed after it with a garbage collection and a
 * memory-pressure signal so Chromium hands the memory back; the overview is
 * drawn once at about 65 DPI and each tile on its own at its own DPI, so no
 * whole-sheet canvas is ever drawn at tile resolution; what the sheet is
 * made of is counted from the overview's own drawing, so pdf.js never builds
 * a second operator list. The loopback page is a secure context, so pdf.js
 * can use Chromium's own image decoder and decode a JPEG straight to the size
 * it is drawn at. A file whose biggest picture is not a JPEG (a CCITT G4,
 * JBIG2 or Flate scan) has its pictures kept as pdf.js's packed data and
 * drawn by the page itself, a part at a time, each drawing averaging only the
 * pixels it shows (boxDown): a 300 ppi 36 × 24 G4 scan peaks near 0.45 GB of
 * Chromium and a 600 ppi one near 0.5 GB, where pdf.js's own path took 1.7
 * and 5.7 GB. The heaviest vector sheet of the owner's sample (281,000 paths)
 * peaks near 1.25 GB.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const sheets = require('./mathis-plan-sheet');

// ── The model's sizes (claude-opus-5-5, high-resolution tier) ─────────────────
const TIER = { maxEdge: 2576, maxTokens: 4784 };
const MAX_IMAGE_BYTES = 3750000;          // 5 MB of base64
const PREVIEW_EDGE = 1200;
const BLANK_INK = 0.001;                  // under 0.1% ink: drawn blank
const MIN_DPI = 100;                      // the probe's legibility floor
const SHARP_OVERVIEW_DPI = 120;           // an overview this sharp needs no tiles
const GUTTER_REACH_IN = 2;                // a cut looks this far either side of its line
const GUTTER_PAST_IN = 0.5;               // a tile runs this far past a clean cut
const OVERLAP_PAST_IN = 1;                // …and this far past a cut with no clean gutter (2" overlap)
const WORD_STRETCH_MAX_IN = 4;            // how far a tile may grow to take in a word crossing its cut
const GUTTER_CLEAN = 0.004;               // a band this empty (fraction of its pixels inked, long lines aside) is a gutter
const MAX_SHEET_IN = 120;                 // a side longer than this is not a plan sheet
const RENDER_MS = 90000;
const CROP_DPI = 250;
// What one sheet may ask pdf.js to draw. pdf.js keeps a native path for every
// path drawn while the page is open, so Chromium's memory grows with the
// sheet's paths and their points, not with its bytes: a 6 MB sheet of 600,000
// tiny strokes peaked near 2.3 GB, past a 2 GB function. The owner's heaviest
// real sheet has 281,000 paths (about 1.25 GB at its peak); 350,000 tiny
// strokes peak near 1.5 GB, which with Node's 0.3 GB still fits. Past any of
// these a sheet is refused (too_large) as soon as the overview's drawing
// reaches it, before any tile.
const DRAW_BUDGET = { ops: 2500000, paths: 350000, points: 4000000 };
// What a sheet's drawing instructions may come to once unpacked (every
// compressed stream that is not a picture or a font), checked here before
// Chromium is asked anything: pdf.js unpacks a page's content whole, and its
// text pass reads all of it before any budget applies, so a few MB that
// unpack to gigabytes would stop the run. The owner's heaviest sheet unpacks
// to 9.2 MB.
const CONTENT_MAX_BYTES = 64 * 1024 * 1024;

/** Python's round(): exact halves go to the even neighbour, as the API does. */
function pyRound(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** The vision guide's resized_size, for any tier. */
function resizedSizeFor(width, height, maxEdge, maxTokens) {
  const fits = (w, h) => Math.ceil(w / 28) * 28 <= maxEdge && Math.ceil(h / 28) * 28 <= maxEdge
    && Math.ceil(w / 28) * Math.ceil(h / 28) <= maxTokens;
  if (fits(width, height)) return [width, height];
  if (height > width) {
    const [h, w] = resizedSizeFor(height, width, maxEdge, maxTokens);
    return [w, h];
  }
  const aspect = width / height;
  let lo = 1, hi = width;   // lo always fits; hi never does
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid, Math.max(pyRound(mid / aspect), 1))) lo = mid; else hi = mid;
  }
  return [lo, Math.max(pyRound(lo / aspect), 1)];
}

/** The size claude-opus-5-5 resizes a w × h picture to: [w, h]. */
function resizedSize(w, h) { return resizedSizeFor(w, h, TIER.maxEdge, TIER.maxTokens); }
/** What a picture of that size costs in visual tokens. */
function imageTokens(w, h) { return Math.ceil(w / 28) * Math.ceil(h / 28); }

/** The largest picture of a wIn × hIn region the model keeps as sent: { w, h, dpi }. */
function largestFor(wIn, hIn) {
  const [w, h] = resizedSize(Math.max(1, Math.round(wIn * 1000)), Math.max(1, Math.round(hIn * 1000)));
  return { w, h, dpi: Math.min(w / wIn, h / hIn) };
}

/**
 * The grid of tiles for a sheet wIn × hIn as shown: none when the overview is
 * already sharp, else the fewest rows × columns whose tiles (each running
 * past its cuts) are drawn at MIN_DPI or more.
 */
function layoutFor(wIn, hIn) {
  const overview = largestFor(wIn, hIn);
  if (overview.dpi >= SHARP_OVERVIEW_DPI) return { overview, rows: 0, cols: 0, tileDpi: null };
  const grids = [[2, 2], [2, 3], [3, 2], [3, 3], [3, 4], [4, 3], [4, 4], [4, 5], [5, 4], [5, 5]];
  let pick = null;
  for (const [rows, cols] of grids) {
    const tw = wIn / cols + (cols > 1 ? (cols === 2 ? 1 : 2) * GUTTER_PAST_IN : 0);
    const th = hIn / rows + (rows > 1 ? (rows === 2 ? 1 : 2) * GUTTER_PAST_IN : 0);
    const dpi = largestFor(tw, th).dpi;
    pick = { rows, cols, tileDpi: dpi };
    if (dpi >= MIN_DPI) break;
  }
  return { overview, ...pick };
}

// ── Errors ──────────────────────────────────────────────────────────────────
const MESSAGES = {
  render_failed: 'This sheet could not be drawn for reading (the PDF may be damaged).',
  blank: 'This sheet came out blank when drawn, so it was not read. Its pictures may be in a format the reader cannot draw.',
  too_large: 'This sheet is too large to draw for reading.',
  timeout: 'Drawing this sheet took too long and was stopped.',
  encrypted: 'This sheet is locked with a password, so it cannot be drawn. Open it, print it to a new PDF, and upload that.',
};
// too_large, for a sheet whose drawing is past DRAW_BUDGET (err.heavy holds the counts).
const HEAVY_MESSAGE = 'This sheet has too much drawn on it to be drawn for reading.';
function renderError(reason, extra, cause) {
  const e = new Error((extra && extra.heavy ? HEAVY_MESSAGE : null) || MESSAGES[reason] || MESSAGES.render_failed);
  e.reason = reason;
  e.userFacing = true;
  if (extra) Object.assign(e, extra);
  if (cause) e.cause = cause;
  return e;
}

// ── The page ────────────────────────────────────────────────────────────────
// A fixed loopback origin nothing listens on: every request the page makes is
// answered here from memory or aborted, so nothing reaches the network. A
// loopback page is a secure context, so Chromium's own image decoder
// (ImageDecoder) decodes a scan's JPEG straight to the size it is drawn at,
// instead of pdf.js decoding all 78 million pixels of a 300 ppi sheet in JS.
// (A made-up https host would also be a secure context, but Chromium learns
// to open a connection to a host it has loaded and would try, through any
// proxy, ahead of the next sheet. A loopback port never leaves the machine.)
const ORIGIN = 'http://127.0.0.1:9';
// A picture larger than this (pixels) is decoded in halvings until it fits:
// a 36 × 24 in sheet scanned at 300 ppi (78 MP) is decoded at 150 ppi, more
// than any tile is drawn at, and never held whole.
const IMAGE_MAX_PIXELS = 32 * 1024 * 1024;
const ASSETS = ['pdfjs.mjs', 'pdfjs-decoders.mjs', 'pdfjs-loader.mjs', 'pdfjs-jbig2.mjs', 'pdfjs-jbig2_nowasm_fallback.mjs',
  'pdfjs-openjpeg.mjs', 'pdfjs-openjpeg_nowasm_fallback.mjs', 'pdfjs-rolldown-runtime.mjs'];
let assetCache = null;
function assets() {
  if (assetCache) return assetCache;
  const dir = path.dirname(require.resolve('unpdf/pdfjs'));
  const m = new Map();
  for (const f of ASSETS) m.set('/' + f, fs.readFileSync(path.join(dir, f)));
  assetCache = m;
  return m;
}

// The page's own code. It runs pdf.js on the main thread (unpdf's serverless
// build needs no worker), with unpdf's JBIG2 / CCITT and JPEG 2000 decoders
// registered so scans in those formats are drawn rather than left blank.
const PAGE_JS = String.raw`
const ORIGIN = '__ORIGIN__';
const MAX_AREA_BYTES = __MAX_AREA_BYTES__;
const BIG_IMAGE_PIXELS = 4000000;
globalThis[Symbol.for('unpdf.loadImageDecoder')] = async name => (await import(ORIGIN + '/pdfjs-decoders.mjs')).loadDecoder(name);
const pdfjs = await import(ORIGIN + '/pdfjs.mjs');
const S = { doc: null, page: null, task: null, rot: 0, ov: null };
const release = c => { if (c) { c.width = 0; c.height = 0; } };
const b64 = async blob => {
  const u = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
};
const toBlob = (c, type, q) => new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('encode'))), type, q));
async function encode(c, maxBytes) {
  // The smaller of PNG and JPEG q85; past the cap, JPEG at lower quality.
  const png = await toBlob(c, 'image/png');
  let best = png, type = 'image/png';
  const jpg = await toBlob(c, 'image/jpeg', 0.85);
  if (jpg.size < best.size) { best = jpg; type = 'image/jpeg'; }
  for (const q of [0.75, 0.6, 0.45, 0.3]) {
    if (best.size <= maxBytes) break;
    const j = await toBlob(c, 'image/jpeg', q);
    if (j.size < best.size) { best = j; type = 'image/jpeg'; }
  }
  return { type, data: await b64(best), bytes: best.size, png: png.size, jpeg: jpg.size };
}
// Matrices as pdf.js and the canvas use them: [a, b, c, d, e, f], A∘B applies B first.
const mul = (A, B) => [A[0] * B[0] + A[2] * B[1], A[1] * B[0] + A[3] * B[1], A[0] * B[2] + A[2] * B[3], A[1] * B[2] + A[3] * B[3],
  A[0] * B[4] + A[2] * B[5] + A[4], A[1] * B[4] + A[3] * B[5] + A[5]];
const inv = M => {
  const det = M[0] * M[3] - M[1] * M[2];
  if (!det) return null;
  return [M[3] / det, -M[1] / det, -M[2] / det, M[0] / det, (M[2] * M[5] - M[3] * M[4]) / det, (M[1] * M[4] - M[0] * M[5]) / det];
};
const apply = (M, x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]];

/**
 * Part of a big decoded picture (pdf.js's own data: packed 1-bit, RGB or
 * RGBA), averaged down by k × k pixel boxes into a canvas of its own: a scan
 * is never turned into a full-size canvas, only into what one drawing needs.
 */
function boxDown(img, x0, y0, x1, y1, k) {
  const w = img.width, data = img.data, kind = img.kind;
  const ow = Math.max(1, Math.ceil((x1 - x0) / k)), oh = Math.max(1, Math.ceil((y1 - y0) / k));
  const can = document.createElement('canvas');
  can.width = ow; can.height = oh;
  const cx = can.getContext('2d');
  const id = cx.createImageData(ow, oh);
  const px = id.data;
  const ch = kind === 1 ? 1 : 3, step = kind === 3 ? 4 : 3;
  const acc = new Float64Array(ow * ch);
  const colOf = new Int32Array(x1 - x0);
  for (let x = x0; x < x1; x++) colOf[x - x0] = Math.floor((x - x0) / k);
  const rowBytes = (w + 7) >> 3;
  for (let oy = 0; oy < oh; oy++) {
    acc.fill(0);
    const ya = y0 + oy * k, yb = Math.min(y1, ya + k);
    for (let y = ya; y < yb; y++) {
      if (kind === 1) {
        const base = y * rowBytes;
        for (let x = x0; x < x1; x++) acc[colOf[x - x0]] += (data[base + (x >> 3)] >> (7 - (x & 7))) & 1;
      } else {
        const base = y * w * step;
        for (let x = x0; x < x1; x++) {
          const o = colOf[x - x0] * 3, p = base + x * step;
          if (step === 4 && data[p + 3] !== 255) {
            // Partly see-through (a soft mask): as it shows over white paper.
            const a = data[p + 3] / 255;
            acc[o] += 255 - a * (255 - data[p]); acc[o + 1] += 255 - a * (255 - data[p + 1]); acc[o + 2] += 255 - a * (255 - data[p + 2]);
          } else { acc[o] += data[p]; acc[o + 1] += data[p + 1]; acc[o + 2] += data[p + 2]; }
        }
      }
    }
    const rows = yb - ya;
    for (let ox = 0; ox < ow; ox++) {
      const n = rows * (Math.min(x1, x0 + (ox + 1) * k) - (x0 + ox * k));
      const q = (oy * ow + ox) * 4;
      if (kind === 1) { const v = (255 * acc[ox]) / n; px[q] = v; px[q + 1] = v; px[q + 2] = v; }
      else { px[q] = acc[ox * 3] / n; px[q + 1] = acc[ox * 3 + 1] / n; px[q + 2] = acc[ox * 3 + 2] / n; }
      px[q + 3] = 255;
    }
  }
  cx.putImageData(id, 0, 0);
  return can;
}

/** A big picture drawn into the canvas over what pdf.js drew (multiplied: ink stays ink), only the part in view. */
function paintBig(ctx, vp, b, cw, chh) {
  const img = b.img, w = img.width, h = img.height;
  // Unit square of the picture, its first row at the top.
  const M = mul(mul(vp.transform, b.ctm), [1, 0, 0, -1, 0, 1]);
  const I = inv(M);
  if (!I) return;
  const pts = [[0, 0], [cw, 0], [0, chh], [cw, chh]].map(([x, y]) => apply(I, x, y));
  const us = pts.map(p => p[0]), ts = pts.map(p => p[1]);
  const sx0 = Math.max(0, Math.floor(Math.min(...us) * w) - 1), sy0 = Math.max(0, Math.floor(Math.min(...ts) * h) - 1);
  let sx1 = Math.min(w, Math.ceil(Math.max(...us) * w) + 1), sy1 = Math.min(h, Math.ceil(Math.max(...ts) * h) + 1);
  if (sx1 <= sx0 || sy1 <= sy0) return;
  // Picture pixels per canvas pixel, the finer of its two directions.
  const k = Math.max(1, Math.floor(Math.min(w / Math.hypot(M[0], M[1]), h / Math.hypot(M[2], M[3]))));
  // Whole boxes where the picture allows, so each box keeps its place.
  sx1 = Math.min(w, sx0 + Math.ceil((sx1 - sx0) / k) * k);
  sy1 = Math.min(h, sy0 + Math.ceil((sy1 - sy0) / k) * k);
  const part = boxDown(img, sx0, sy0, sx1, sy1, k);
  ctx.save();
  ctx.setTransform(M[0], M[1], M[2], M[3], M[4], M[5]);
  ctx.globalCompositeOperation = 'multiply';
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(part, 0, 0, part.width, part.height, sx0 / w, sy0 / h, (sx1 - sx0) / w, (sy1 - sy0) / h);
  ctx.restore();
  release(part);
}

/**
 * An operations filter for one drawing that takes out each big picture pdf.js
 * holds as data (a scan in a file without JPEG: CCITT, JBIG2, Flate), with
 * where the page puts it, so draw() paints it itself. It walks the drawing's
 * own operator list alongside pdf.js; a picture inside a transparency group,
 * a soft mask or an annotation is left to pdf.js.
 */
function bigPictureFilter(found) {
  const O = pdfjs.OPS;
  const ctm = [[1, 0, 0, 1, 0, 0]], masked = [false];
  let at = 0, groups = 0;
  const step = (fn, a) => {
    if (fn === O.save) { ctm.push(ctm[ctm.length - 1]); masked.push(masked[masked.length - 1]); }
    else if (fn === O.restore) { if (ctm.length > 1) { ctm.pop(); masked.pop(); } }
    else if (fn === O.transform && a) ctm[ctm.length - 1] = mul(ctm[ctm.length - 1], Array.from(a));
    else if (fn === O.paintFormXObjectBegin) {
      const f = a && a[0];
      ctm.push(f && f.length === 6 ? mul(ctm[ctm.length - 1], Array.from(f)) : ctm[ctm.length - 1]);
      masked.push(masked[masked.length - 1]);
    } else if (fn === O.paintFormXObjectEnd) { if (ctm.length > 1) { ctm.pop(); masked.pop(); } }
    else if (fn === O.beginGroup || fn === O.beginAnnotation) groups++;
    else if (fn === O.endGroup || fn === O.endAnnotation) groups = Math.max(0, groups - 1);
    else if (fn === O.setGState && Array.isArray(a && a[0])) {
      for (const kv of a[0]) if (Array.isArray(kv) && kv[0] === 'SMask') masked[masked.length - 1] = kv[1] !== false && kv[1] != null;
    }
  };
  return (i, ol) => {
    const fns = ol.fnArray, args = ol.argsArray;
    while (at < i) { step(fns[at], args[at]); at++; }
    const fn = fns[i], a = args[i];
    if (fn !== O.paintImageXObject || !a || typeof a[0] !== 'string' || !(a[1] * a[2] >= BIG_IMAGE_PIXELS)) return true;
    if (groups > 0 || masked[masked.length - 1]) return true;
    const objs = a[0].startsWith('g_') ? S.page.commonObjs : S.page.objs;
    let img = null;
    try { img = objs.has(a[0]) ? objs.get(a[0]) : null; } catch (_) { img = null; }
    if (!img || !img.data || img.bitmap || ![1, 2, 3].includes(img.kind) || !(img.width > 0 && img.height > 0)) return true;
    found.push({ img, ctm: ctm[ctm.length - 1] });
    return false;
  };
}

/**
 * Counts what a page is made of as pdf.js draws it, op by op: stroked paths
 * shaped like drawn letters, all paths, pictures, and text shown or kept
 * invisible (a scanner's OCR). step(fn, args) for each operator in order.
 */
function makeCounter() {
  const O = pdfjs.OPS;
  const STROKE = new Set([O.stroke, O.closeStroke, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
  const SHOW = new Set([O.showText, O.showSpacedText, O.nextLineShowText, O.nextLineSetSpacingShowText]);
  const IMG = new Set([O.paintImageXObject, O.paintInlineImageXObject, O.paintImageMaskXObject, O.paintImageXObjectRepeat,
    O.paintImageMaskXObjectRepeat, O.paintImageMaskXObjectGroup, O.paintSolidColorImageMask].filter(v => v !== undefined));
  const sc = [1], md = [0];
  const n = { strokes: 0, paths: 0, points: 0, images: 0, visible: 0, invisible: 0, ops: 0 };
  // A drawn letter: a stroked path of two or more segments, 2 to 11 points
  // across. Single dashes (a pipe's line type) and hatch dots are not
  // letters. On the owner's 68-sheet sample this tracked the probe's
  // per-layer count of drawn text (correlation 0.85, 1.1 times it) where
  // every small stroke did not (0.33, 3.2 times).
  const path = (op, data, s) => {
    let k = 0, x0 = 0, y0 = 0, x1 = 0, y1 = 0, open = false, pts = 0;
    const stroked = STROKE.has(op);
    const close = () => {
      if (!open) return;
      n.paths++;
      if (stroked && pts >= 3) { const z = Math.max(x1 - x0, y1 - y0) * s; if (z <= 11 && z >= 2) n.strokes++; }
      open = false; pts = 0;
    };
    const pt = (x, y) => { pts++; n.points++; if (!open) { x0 = x1 = x; y0 = y1 = y; open = true; } else { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } };
    while (k < data.length) {
      const c = data[k++];
      if (c === 0) { close(); pt(data[k], data[k + 1]); k += 2; }
      else if (c === 1) { pt(data[k], data[k + 1]); k += 2; }
      else if (c === 2) { pt(data[k], data[k + 1]); pt(data[k + 2], data[k + 3]); pt(data[k + 4], data[k + 5]); k += 6; }
      else if (c === 3) { pt(data[k], data[k + 1]); pt(data[k + 2], data[k + 3]); k += 4; }
      else if (c === 4) { /* closePath: same subpath */ }
      else break;
    }
    close();
  };
  return {
    counts: n,
    step(fn, a) {
      n.ops++;
      if (fn === O.save) { sc.push(sc[sc.length - 1]); md.push(md[md.length - 1]); }
      else if (fn === O.restore) { if (sc.length > 1) { sc.pop(); md.pop(); } }
      else if (fn === O.transform && a) sc[sc.length - 1] *= Math.sqrt(Math.abs(a[0] * a[3] - a[1] * a[2])) || 1;
      else if (fn === O.paintFormXObjectBegin) {
        const f = a && a[0];
        sc.push(sc[sc.length - 1] * (f ? Math.sqrt(Math.abs(f[0] * f[3] - f[1] * f[2])) || 1 : 1));
        md.push(md[md.length - 1]);
      } else if (fn === O.paintFormXObjectEnd) { if (sc.length > 1) { sc.pop(); md.pop(); } }
      else if (fn === O.setTextRenderingMode && a) md[md.length - 1] = a[0];
      else if (SHOW.has(fn)) { const mode = md[md.length - 1] | 0; if (mode === 3 || mode === 7) n.invisible++; else n.visible++; }
      else if (IMG.has(fn)) n.images++;
      else if (fn === O.constructPath && a) {
        const data = Array.isArray(a[1]) ? a[1][0] : null;
        if (data && typeof data.length === 'number') path(a[0], data, sc[sc.length - 1]);
      }
    },
  };
}

const overBudget = (n, B) => Boolean(B) && (n.ops > B.ops || n.paths > B.paths || n.points > B.points);

/**
 * The page's operator list counted as pdf.js builds it, chunk by chunk, and
 * stopped past the budget. pdf.js runs here without a worker, so it builds a
 * page's whole operator list before the first operator is drawn: a sheet of
 * a million tiny strokes held about 1.2 GB before drawing began. Each chunk
 * reaches the page through its _renderPageChunk; past the budget the stream
 * is cancelled (pdf.js then stops parsing at its next time check) and the
 * drawing waiting on it is cancelled too. Should a later pdf.js not have
 * that method, draw()'s own count still refuses the sheet, only later.
 */
function guardPage(page, budget) {
  S.guard = { counter: makeCounter(), budget: budget || null, heavy: null };
  const orig = page && page._renderPageChunk;
  if (typeof orig !== 'function') return false;
  page._renderPageChunk = function (chunk, intentState) {
    const g = S.guard;
    if (g && g.budget && chunk && chunk.fnArray && chunk.argsArray) {
      if (g.heavy) return undefined;
      for (let k = 0; k < chunk.fnArray.length; k++) g.counter.step(chunk.fnArray[k], chunk.argsArray[k]);
      if (overBudget(g.counter.counts, g.budget)) {
        g.heavy = { ...g.counter.counts };
        try { if (intentState && intentState.streamReader) intentState.streamReader.cancel(new Error('too much drawn')); } catch (_) { /* gone */ }
        try { if (S.drawTask) S.drawTask.cancel(); } catch (_) { /* over */ }
        return undefined;
      }
    }
    return orig.call(this, chunk, intentState);
  };
  return true;
}

/**
 * Draws one region of the page. Every drawing is held to spec.budget (what a
 * sheet may ask pdf.js to draw: operators, paths, path points): pdf.js keeps
 * a native path for each path it draws, for as long as the page is open, so a
 * sheet of a million tiny strokes would take Chromium past the function's
 * memory. What the sheet is made of is counted as pdf.js builds its operator
 * list (which runs ahead of the drawing), and past the budget the drawing is
 * stopped where it is, and the list stops being built: it comes back as
 * { heavy: counts }.
 */
async function draw(spec) {
  const vp = S.page.getViewport({ scale: spec.scale, rotation: S.rot, offsetX: -spec.offX, offsetY: -spec.offY });
  const c = document.createElement('canvas');
  c.width = spec.pw; c.height = spec.ph;
  const ctx = c.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
  const big = [];
  const params = { canvasContext: ctx, canvas: c, viewport: vp, background: '#ffffff' };
  const pick = S.natives ? null : bigPictureFilter(big);
  const counter = makeCounter();
  const B = spec.budget || null;
  let task = null, heavy = false, scanned = 0;
  params.operationsFilter = (i, ol) => {
    if (heavy) return false;
    // Every operator built so far, in order (the list is built ahead of the drawing).
    const fns = ol.fnArray, args = ol.argsArray;
    while (scanned < fns.length) { counter.step(fns[scanned], args[scanned]); scanned++; }
    if (overBudget(counter.counts, B) || (S.guard && S.guard.heavy)) {
      heavy = true;
      try { if (task) task.cancel(); } catch (_) { /* already over */ }
      return false;
    }
    return pick ? pick(i, ol) : true;
  };
  task = S.drawTask = S.page.render(params);
  try { await task.promise; }
  catch (e) {
    if (S.guard && S.guard.heavy) heavy = true;
    if (!heavy) throw e;
  } finally { S.drawTask = null; }
  if (heavy) {
    release(c);
    const g = S.guard && S.guard.heavy, n = counter.counts;
    return { heavy: g && g.ops >= n.ops ? g : { ...n } };
  }
  if (spec.count) S.counts = counter.counts;
  // Over what pdf.js drew, multiplied: on white paper a scan shows as it is.
  for (const b of big) paintBig(ctx, vp, b, c.width, c.height);
  S.bigSeen = Math.max(S.bigSeen || 0, big.length);
  return c;
}
window.PR = {
  async open(url, natives, budget) {
    const data = new Uint8Array(await (await fetch(url)).arrayBuffer());
    // With JPEG or JPEG 2000 pictures in the file, pdf.js decodes them
    // straight to the size they are drawn at (Chromium's decoder, OpenJPEG's
    // reduced resolutions), which needs its OffscreenCanvas path. Without,
    // that path would turn a 1-bit scan into a full-size bitmap first; it is
    // left packed instead and drawn by boxDown, a part at a time.
    S.task = pdfjs.getDocument({
      data, isEvalSupported: false, verbosity: 0, stopAtErrors: false,
      isOffscreenCanvasSupported: Boolean(natives), canvasMaxAreaInBytes: natives ? MAX_AREA_BYTES : -1,
    });
    S.natives = Boolean(natives);
    S.bigSeen = 0; S.counts = null; S.drawTask = null;
    try { S.doc = await S.task.promise; }
    catch (e) { return { error: e && e.name === 'PasswordException' ? 'encrypted' : 'open', name: e && e.name }; }
    S.page = await S.doc.getPage(1);
    S.hooked = guardPage(S.page, budget);
    S.rot = S.page.rotate;
    const vp = S.page.getViewport({ scale: 1, rotation: S.rot });
    return { w: vp.width, h: vp.height, rotate: S.page.rotate, pages: S.doc.numPages, hooked: S.hooked };
  },
  async text() {
    const vp = S.page.getViewport({ scale: 1, rotation: S.rot });
    const m = vp.transform;
    const tc = await S.page.getTextContent();
    const items = [];
    for (const it of tc.items || []) {
      if (!it || typeof it.str !== 'string' || !it.str || !Array.isArray(it.transform)) continue;
      if (items.length >= 60000) break;
      const t = it.transform;
      const a = m[0] * t[0] + m[2] * t[1], b = m[1] * t[0] + m[3] * t[1];
      const c = m[0] * t[2] + m[2] * t[3], d = m[1] * t[2] + m[3] * t[3];
      const x = m[0] * t[4] + m[2] * t[5] + m[4], y = m[1] * t[4] + m[3] * t[5] + m[5];
      const h = Math.hypot(c, d) || Math.abs(Number(it.height)) || 0;
      const angle = Math.round(Math.atan2(b, a) * 180 / Math.PI);
      items.push([it.str.slice(0, 2000), x, y, Math.abs(Number(it.width)) || 0, h, angle]);
    }
    return items;
  },
  // What the sheet is made of, counted from the overview's own drawing
  // (the operator list pdf.js drew from: no second list is built).
  async stats() { return S.counts || { strokes: 0, paths: 0, points: 0, images: 0, visible: 0, invisible: 0, ops: 0 }; },
  async overview(spec) {
    const c = await draw({ ...spec, count: true });
    if (c.heavy) return { heavy: c.heavy };
    const w = c.width, h = c.height;
    const px = c.getContext('2d').getImageData(0, 0, w, h).data;
    const dark = new Uint8Array(w * h);
    let ink = 0;
    for (let p = 0, i = 0; p < w * h; p++, i += 4) {
      if (px[i] * 299 + px[i + 1] * 587 + px[i + 2] * 114 < 160000) { dark[p] = 1; ink++; }
    }
    S.ov = { dark, w, h };
    const img = await encode(c, spec.maxBytes);
    // The preview for the drawer's sheet list.
    const k = Math.min(1, spec.preview / Math.max(w, h));
    const pc = document.createElement('canvas');
    pc.width = Math.max(1, Math.round(w * k)); pc.height = Math.max(1, Math.round(h * k));
    const pctx = pc.getContext('2d', { alpha: false });
    pctx.imageSmoothingEnabled = true; pctx.imageSmoothingQuality = 'high';
    pctx.drawImage(c, 0, 0, pc.width, pc.height);
    const preview = await b64(await toBlob(pc, 'image/jpeg', 0.8));
    release(pc); release(c);
    return { img, ink: ink / (w * h), preview, big: S.bigSeen || 0 };
  },
  // Gutter scores: for each candidate cut, the inked pixels in a band either
  // side of it, leaving out rows (or columns) the band is wholly inked across —
  // a long line crossing the cut is not a word cut in two.
  gutters(spec) {
    const { dark, w, h } = S.ov;
    const band = spec.band, full = 2 * band + 1, solid = Math.ceil(full * 0.9);
    const out = { x: [], y: [] };
    for (const [from, to] of spec.x) {
      const scores = [];
      for (let x = from; x <= to; x++) scores.push(0);
      const pre = new Int32Array(w + 1);
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) pre[x + 1] = pre[x] + dark[row + x];
        for (let x = from; x <= to; x++) {
          const a = Math.max(0, x - band), b = Math.min(w, x + band + 1);
          const n = pre[b] - pre[a];
          if (n && n < solid) scores[x - from] += n;
        }
      }
      out.x.push(scores);
    }
    for (const [from, to] of spec.y) {
      const scores = [];
      for (let y = from; y <= to; y++) scores.push(0);
      const pre = new Int32Array(h + 1);
      for (let x = 0; x < w; x++) {
        for (let y = 0; y < h; y++) pre[y + 1] = pre[y] + dark[y * w + x];
        for (let y = from; y <= to; y++) {
          const a = Math.max(0, y - band), b = Math.min(h, y + band + 1);
          const n = pre[b] - pre[a];
          if (n && n < solid) scores[y - from] += n;
        }
      }
      out.y.push(scores);
    }
    return out;
  },
  // Writing in a sheet that is only a picture: the overview's dark pixels with
  // gaps of a few pixels along each row closed (letters run into words), then
  // each word-sized patch (lettering height, not a long line) counted as one
  // word per wordW of its width.
  specks(spec) {
    const { dark, w, h } = S.ov;
    const m = new Uint8Array(dark);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let last = -1;
      for (let x = 0; x < w; x++) {
        if (!dark[row + x]) continue;
        if (last >= 0 && x - last > 1 && x - last - 1 <= spec.gap) m.fill(1, row + last + 1, row + x);
        last = x;
      }
    }
    const seen = new Uint8Array(w * h);
    const stack = new Int32Array(w * h);
    let words = 0, patches = 0, all = 0;
    for (let p0 = 0; p0 < w * h; p0++) {
      if (!m[p0] || seen[p0]) continue;
      all++;
      let sp = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
      stack[sp++] = p0; seen[p0] = 1;
      while (sp) {
        const p = stack[--sp];
        const x = p % w, y = (p - x) / w;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const q = yy * w + xx;
          if (m[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; }
        }
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bh >= spec.minH && bh <= spec.maxH && bw <= spec.maxW) {
        patches++;
        words += Math.max(1, Math.round(bw / spec.wordW));
      }
    }
    return { words, patches, all };
  },
  async region(spec) {
    const c = await draw(spec);
    if (c.heavy) return { heavy: c.heavy };
    const img = await encode(c, spec.maxBytes);
    release(c);
    return img;
  },
  async close() {
    S.ov = null; S.guard = null; S.drawTask = null;
    try { if (S.page) S.page.cleanup(); } catch (_) {}
    try { if (S.doc) await S.doc.destroy(); else if (S.task) await S.task.destroy(); } catch (_) {}
    S.page = null; S.doc = null; S.task = null;
    return true;
  },
};
window.PR_READY = true;
`;
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"></head><body><script type="module">${
  PAGE_JS.replace('__ORIGIN__', ORIGIN).replace('__MAX_AREA_BYTES__', String(IMAGE_MAX_PIXELS * 4))}</script></body></html>`;

// ── Text lines and words, in inches ─────────────────────────────────────────
/** A run's box in the shown page (points): its baseline from (x, y) along `angle`, w long, h tall. */
function runBox(r) {
  const a = (Number(r.angle) || 0) * Math.PI / 180;
  const dx = Math.cos(a), dy = Math.sin(a);
  const ux = dy, uy = -dx;                    // the text's "up", in a y-down frame
  const h = Number(r.h) || 0;
  const pts = [];
  for (const t of [0, Number(r.w) || 0]) {
    const bx = r.x + dx * t, by = r.y + dy * t;
    pts.push([bx + ux * h, by + uy * h], [bx - ux * 0.25 * h, by - uy * 0.25 * h]);
  }
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}
const inch = b => ({ x: b.x0 / 72, y: b.y0 / 72, w: (b.x1 - b.x0) / 72, h: (b.y1 - b.y0) / 72 });

/** Each word of a run with its share of the run's length (characters as equal widths). */
function wordsOfRun(r) {
  const out = [];
  const s = String(r.str || '');
  const n = s.length || 1;
  const re = /\S+/g;
  let m;
  while ((m = re.exec(s))) {
    const t0 = (m.index / n) * (Number(r.w) || 0);
    const t1 = ((m.index + m[0].length) / n) * (Number(r.w) || 0);
    const a = (Number(r.angle) || 0) * Math.PI / 180;
    const sub = { x: r.x + Math.cos(a) * t0, y: r.y + Math.sin(a) * t0, w: t1 - t0, h: r.h, angle: r.angle };
    out.push({ text: m[0], box: runBox(sub) });
  }
  return out;
}

const DIR_ORDER = { 0: 0, '-90': 1, 90: 2, 180: 3 };

/** pdf.js items ([str, x, y, w, h, angle] in points) → { lines, words } in inches. */
function textOf(items, wPt, hPt) {
  const page = { width: wPt, height: hPt, items: (items || []).map(([str, x, y, w, h, angle]) => ({ str, x, y, w, h, angle })) };
  const runs = sheets._test.runsOf(page);
  const lines = sheets._test.linesOf(runs);
  lines.sort((a, b) => (DIR_ORDER[a.d] - DIR_ORDER[b.d]) || (a.v - b.v) || (a.u0 - b.u0));
  const textLines = lines.map(l => {
    const bs = l.runs.map(runBox);
    const box = { x0: Math.min(...bs.map(b => b.x0)), y0: Math.min(...bs.map(b => b.y0)), x1: Math.max(...bs.map(b => b.x1)), y1: Math.max(...bs.map(b => b.y1)) };
    return { text: l.text, box: inch(box) };
  });
  // Runs at odd angles: a line each, as the free first pass keeps them.
  for (const r of runs) {
    if (r.d != null) continue;
    const t = String(r.str).replace(/\s+/g, ' ').trim();
    if (t) textLines.push({ text: t, box: inch(runBox(r)) });
  }
  const words = [];
  for (const r of runs) for (const wd of wordsOfRun(r)) words.push({ text: wd.text, box: inch(wd.box) });
  return { textLines, words };
}

// ── Cuts ────────────────────────────────────────────────────────────────────
/**
 * Where to cut a sheet `len` inches long into `parts`, near each even
 * division: the cleanest candidate within GUTTER_REACH_IN that crosses no
 * text-layer word (scores: the overview's inked pixels around each candidate,
 * long lines aside), then each tile's reach past it — 0.5" past a clean
 * gutter, 1" past an inked one, stretched to take in any word that crosses
 * the cut. `spans(at)` → the words crossing a cut at `at` as [lo, hi] inches.
 * → [{ at, mode, lo, hi }]: the tile before the cut ends at hi, the next
 * starts at lo.
 */
function cutsAlong({ len, parts, dpi, scores, from, bandPx, across, spans }) {
  const cuts = [];
  for (let i = 1; i < parts; i++) {
    const mid = (len * i) / parts;
    const list = scores[i - 1] || [];
    let best = null;
    for (let k = 0; k < list.length; k++) {
      const at = (from[i - 1] + k + 0.5) / dpi;
      if (at <= 0.5 || at >= len - 0.5) continue;
      const crossing = spans(at).length;
      const cand = { at, score: list[k], crossing, off: Math.abs(at - mid) };
      if (!best
        || cand.crossing < best.crossing
        || (cand.crossing === best.crossing && (cand.score < best.score * 0.9 || (cand.score <= best.score * 1.1 && cand.off < best.off)))) best = cand;
    }
    if (!best) best = { at: mid, score: Infinity, crossing: spans(mid).length };
    const area = (2 * bandPx + 1) * across;
    const clean = best.crossing === 0 && best.score / area <= GUTTER_CLEAN;
    const past = clean ? GUTTER_PAST_IN : OVERLAP_PAST_IN;
    let lo = best.at - past, hi = best.at + past;
    for (const [a, b] of spans(best.at)) {
      if (b <= hi || a >= lo) continue;
      // Wholly in one of the two tiles: stretch whichever side needs less.
      if (b - hi <= lo - a) hi = Math.min(best.at + WORD_STRETCH_MAX_IN, Math.max(hi, b + 0.05));
      else lo = Math.max(best.at - WORD_STRETCH_MAX_IN, Math.min(lo, a - 0.05));
    }
    const ink = Number.isFinite(best.score) ? Math.round((best.score / area) * 10000) / 10000 : null;
    cuts.push({ at: best.at, mode: clean ? 'gutter' : 'overlap', lo: Math.max(0, lo), hi: Math.min(len, hi), ink, crossing: best.crossing });
  }
  return cuts;
}

/** Tile boxes from the cuts: [{ id, r, c, box, cut }]. */
function tilesFrom({ wIn, hIn, xCuts, yCuts }) {
  const edges = (cuts, len) => {
    const out = [];
    for (let i = 0; i <= cuts.length; i++) {
      const a = i === 0 ? 0 : cuts[i - 1].lo;
      const b = i === cuts.length ? len : cuts[i].hi;
      const modes = [i > 0 ? cuts[i - 1].mode : null, i < cuts.length ? cuts[i].mode : null].filter(Boolean);
      out.push({ a, b, overlap: modes.includes('overlap') });
    }
    return out;
  };
  const xs = edges(xCuts, wIn), ys = edges(yCuts, hIn);
  const tiles = [];
  ys.forEach((ry, r) => xs.forEach((cx, c) => {
    tiles.push({ id: `r${r}c${c}`, r, c, box: { x: cx.a, y: ry.a, w: cx.b - cx.a, h: ry.b - ry.a }, cut: cx.overlap || ry.overlap ? 'overlap' : 'gutter' });
  }));
  return tiles;
}

// ── The renderer ────────────────────────────────────────────────────────────
/**
 * Whether pdf.js should decode this file's pictures with Chromium's own
 * decoders (OffscreenCanvas): yes when its biggest picture is a JPEG or JPEG
 * 2000, which are then decoded straight to the size they are drawn at. No
 * when its biggest is anything else (a CCITT, JBIG2 or Flate scan): that path
 * would turn the scan into a full-size bitmap first, so pdf.js leaves it as
 * packed data and the page draws it a part at a time (boxDown); a small JPEG
 * beside it is decoded whole, which costs little. Image dictionaries are
 * never compressed (a stream is never inside an object stream), so the bytes
 * can be read as they are.
 */
function hasNativeImages(pdf) {
  const buf = Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf || []);
  const s = buf.toString('latin1');
  const re = /\/Subtype\s*\/Image\b/g;
  let m, native = 0, other = 0, seen = 0;
  while ((m = re.exec(s)) && seen < 5000) {
    seen++;
    const from = Math.max(0, m.index - 1500, s.lastIndexOf('obj', m.index));
    let to = s.indexOf('stream', m.index);
    if (to < 0 || to - m.index > 1500) to = Math.min(s.length, m.index + 1500);
    const d = s.slice(from, to);
    const num = k => Number((d.match(new RegExp(`/${k}\\s+(\\d+)`)) || [])[1]) || 0;
    const px = num('Width') * num('Height') || 1;
    if (/\/(?:DCTDecode|JPXDecode)\b/.test(d)) native = Math.max(native, px);
    else other = Math.max(other, px);
  }
  if (!seen) return /\/(?:DCTDecode|JPXDecode)\b/.test(s);
  return native > 0 && native >= other;
}

/** A drawing budget: each of ops, paths and points a positive number, else the default's. */
function budgetOf(b) {
  const o = b && typeof b === 'object' ? b : {};
  const pick = k => (Number(o[k]) > 0 ? Math.floor(Number(o[k])) : DRAW_BUDGET[k]);
  return { ops: pick('ops'), paths: pick('paths'), points: pick('points') };
}

/**
 * The unpacked size of a file's compressed streams other than pictures and
 * fonts (page content, forms, object streams), stopping once it passes
 * `cap`. → bytes, or Infinity past the cap. A stream that does not inflate
 * (another filter, or damaged) is left to pdf.js.
 */
function contentBytes(pdf, cap = CONTENT_MAX_BYTES) {
  const buf = Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf || []);
  const s = buf.toString('latin1');
  const re = /stream\r?\n/g;
  let m, total = 0;
  while ((m = re.exec(s))) {
    if (s.slice(Math.max(0, m.index - 3), m.index) === 'end') continue;      // "endstream"
    const head = s.slice(Math.max(0, m.index - 2000), m.index);
    const at = head.lastIndexOf('obj');
    const dict = at >= 0 ? head.slice(at) : head;
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) break;
    re.lastIndex = end;
    if (!/\/FlateDecode\b/.test(dict) || /\/Subtype\s*\/(?:Image|Type1C|CIDFontType0C|OpenType)\b|\/Length[123]\b/.test(dict)) continue;
    try {
      total += zlib.inflateSync(buf.subarray(start, end), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: Math.max(1, cap - total + 1) }).length;
    } catch (err) {
      if (err && (err.code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError)) return Infinity;
      continue;
    }
    if (total > cap) return Infinity;
  }
  return total;
}

/** Refuses, before Chromium is asked, a sheet whose drawing instructions unpack past CONTENT_MAX_BYTES. */
function checkContent(pdf, cap) {
  const n = contentBytes(pdf, cap);
  if (n > cap) throw renderError('too_large', { heavy: { contentBytes: n === Infinity ? null : n, cap } });
}

const toImg = (r, width, height, dpi) => ({
  mediaType: r.type, data: Buffer.from(r.data, 'base64'), width, height, dpi, tokens: imageTokens(width, height),
});

async function openRenderer({ launch } = {}) {
  const start = launch || (() => require('./pdf').launchBrowser());
  let browser;
  try { browser = await start(); }
  catch (err) { throw renderError('render_failed', null, err); }
  const files = assets();
  let closed = false;
  let singleProcess = false;
  // Whether the browser is still there: Chromium can die under a sheet (the
  // system's memory killer, a crash). A sheet drawn when it died is told so
  // (err.browserGone), and so is every sheet after it (err.before too), so
  // the caller can open another browser rather than blame those sheets.
  let gone = false;
  try { if (typeof browser.on === 'function') browser.on('disconnected', () => { gone = true; }); } catch (_) { /* not ours to ask */ }
  const alive = () => {
    if (gone) return false;
    try {
      if (typeof browser.isConnected === 'function') return browser.isConnected();
      if (typeof browser.connected === 'boolean') return browser.connected;
    } catch (_) { return false; }
    return true;
  };
  try {
    const proc = browser.process && browser.process();
    singleProcess = !!(proc && Array.isArray(proc.spawnargs) && proc.spawnargs.includes('--single-process'));
  } catch (_) { /* not ours to ask */ }

  /**
   * Hands a sheet's memory back before its page closes: a garbage collection
   * and a memory-pressure signal, so Chromium drops the decoded pictures and
   * drawing caches it would otherwise keep for the next page.
   */
  async function release(page) {
    let cdp = null;
    try {
      cdp = await page.target().createCDPSession();
      await Promise.race([(async () => {
        await cdp.send('HeapProfiler.collectGarbage');
        await cdp.send('Memory.simulatePressureNotification', { level: 'critical' });
      })(), new Promise(r => setTimeout(r, 3000))]);
    } catch (_) { /* best effort */ }
    if (cdp) { try { await cdp.detach(); } catch (_) { /* gone */ } }
  }

  /** A garbage collection from another open page (the browser's own blank one), once `gone` is closed. */
  async function collectAfterClose(gone) {
    let cdp = null;
    try {
      const pages = await browser.pages();
      const keep = pages.find(p => p !== gone && !(typeof p.isClosed === 'function' && p.isClosed()));
      if (!keep) return;
      cdp = await keep.target().createCDPSession();
      await Promise.race([(async () => {
        await cdp.send('HeapProfiler.collectGarbage');
        await cdp.send('Memory.simulatePressureNotification', { level: 'critical' });
      })(), new Promise(r => setTimeout(r, 3000))]);
    } catch (_) { /* best effort */ }
    if (cdp) { try { await cdp.detach(); } catch (_) { /* gone */ } }
  }

  /** A new page for one sheet, its bytes served at /sheet.pdf; everything else aborted. */
  async function withPage(pdf, timeoutMs, fn) {
    const buf = Buffer.isBuffer(pdf) ? pdf : pdf instanceof Uint8Array ? Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength) : null;
    if (!buf || !buf.length) throw renderError('render_failed');
    let page = null, ctx = null, timer = null, timedOut = false;
    // Closes what the sheet opened. Run again once the work has stopped, for
    // a page or context it opened after its time ran out.
    const cleanup = async () => {
      const pg = page, cx = ctx;
      page = null; ctx = null;
      if (pg) {
        try { await Promise.race([pg.evaluate(() => window.PR && window.PR.close()), new Promise(r => setTimeout(r, 3000))]); } catch (_) { /* gone */ }
        await release(pg);
        try { await pg.close(); } catch (_) { /* gone */ }
        // In a single-process browser a closed page's garbage stays in the
        // browser until something collects it (a sheet stopped part-way, by
        // its budget, left about 0.3 GB): collect it from a page still open.
        if (singleProcess) await collectAfterClose(pg);
      }
      if (cx) { try { await cx.close(); } catch (_) { /* gone */ } }
    };
    const work = (async () => {
      // A context of its own, so closing it ends the page's renderer too.
      // Not in a single-process browser (Vercel's): there the page lives in
      // the browser process, which a new context would bring down.
      const make = browser.createBrowserContext || browser.createIncognitoBrowserContext;
      if (!singleProcess && typeof make === 'function') { try { ctx = await make.call(browser); } catch (_) { ctx = null; } }
      if (timedOut) throw renderError('timeout');
      const pg = page = await (ctx || browser).newPage();
      if (timedOut) throw renderError('timeout');
      await pg.setRequestInterception(true);
      pg.on('request', req => {
        let answer;
        try {
          const url = req.url();
          const p = url.startsWith(ORIGIN + '/') ? url.slice(ORIGIN.length).split(/[?#]/)[0] : null;
          const cors = { 'access-control-allow-origin': ORIGIN };
          if (p === '/render.html') answer = req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE_HTML });
          else if (p === '/sheet.pdf') answer = req.respond({ status: 200, contentType: 'application/pdf', headers: cors, body: buf });
          else if (p && files.has(p)) answer = req.respond({ status: 200, contentType: 'text/javascript; charset=utf-8', headers: cors, body: files.get(p) });
          else answer = req.abort();
        } catch (_) { /* already handled */ }
        if (answer && typeof answer.catch === 'function') answer.catch(() => {});
      });
      pg.on('pageerror', () => {});
      await pg.goto(ORIGIN + '/render.html', { waitUntil: 'load', timeout: 30000 });
      await pg.waitForFunction('window.PR_READY === true', { timeout: 30000 });
      return fn(pg);
    })();
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => { timedOut = true; reject(renderError('timeout')); }, timeoutMs);
    });
    try {
      return await Promise.race([work, limit]);
    } catch (err) {
      if (!alive()) throw renderError('render_failed', { browserGone: true }, err);
      if (timedOut) throw renderError('timeout');
      if (err && err.reason && MESSAGES[err.reason]) throw err;
      throw renderError('render_failed', null, err);
    } finally {
      clearTimeout(timer);
      if (timedOut) work.then(cleanup, cleanup).catch(() => {});
      else work.catch(() => {});
      await cleanup();
    }
  }

  // The file's own /Rotate decides how a sheet is shown: `rotation` is the
  // caller's record of it (0 where it has none), never a turn of its own.
  async function open(page, pdf, budget) {
    const info = await page.evaluate((url, nat, b) => window.PR.open(url, nat, b), ORIGIN + '/sheet.pdf', hasNativeImages(pdf), budget || null);
    if (info && info.error === 'encrypted') throw renderError('encrypted');
    if (!info || info.error) throw renderError('render_failed');
    const wIn = info.w / 72, hIn = info.h / 72;
    if (!(wIn > 0.5 && hIn > 0.5)) throw renderError('render_failed');
    if (wIn > MAX_SHEET_IN || hIn > MAX_SHEET_IN) throw renderError('too_large', { sheetIn: { w: wIn, h: hIn } });
    return { ...info, wIn, hIn };
  }

  async function renderSheet({ pdf, rotation, widthPt, heightPt, timeoutMs = RENDER_MS, allowBlank = false, drawBudget = DRAW_BUDGET, contentMax = CONTENT_MAX_BYTES } = {}) {
    if (closed) throw renderError('render_failed');
    if (!alive()) throw renderError('render_failed', { browserGone: true, before: true });
    const budget = budgetOf(drawBudget);
    if (pdf && pdf.length) checkContent(pdf, contentMax);
    const t0 = Date.now();
    void widthPt; void heightPt; void rotation;   // the page's own box and /Rotate decide; these are the caller's record of them
    return withPage(pdf, timeoutMs, async page => {
      const info = await open(page, pdf, budget);
      const { wIn, hIn } = info;
      const lay = layoutFor(wIn, hIn);
      const ov = lay.overview;
      const items = await page.evaluate(() => window.PR.text());
      const scale = ov.w / info.w;
      const o = await page.evaluate(spec => window.PR.overview(spec), {
        scale, offX: 0, offY: 0, pw: ov.w, ph: ov.h, maxBytes: MAX_IMAGE_BYTES, preview: PREVIEW_EDGE, budget,
      });
      if (o && o.heavy) throw renderError('too_large', { heavy: o.heavy, sheetIn: { w: wIn, h: hIn } });
      const stats = await page.evaluate(() => window.PR.stats());   // counted while the overview was drawn
      const overview = toImg(o.img, ov.w, ov.h, ov.w / wIn);
      const preview = Buffer.from(o.preview, 'base64');
      const { textLines, words } = textOf(items, info.w, info.h);
      const visibleText = stats.visible > 0;
      const textSource = visibleText ? 'layer' : (stats.invisible > 0 && items.length ? 'scanner' : 'none');
      const imageOnly = stats.images > 0 && !visibleText && stats.strokes < 200 && stats.paths < 400;
      const pxPerIn = ov.w / wIn;
      let density = { strokes: stats.strokes, estWords: Math.round(stats.strokes / 10), from: 'paths' };
      if (imageOnly) {
        const sp = await page.evaluate(spec => window.PR.specks(spec), {
          gap: Math.max(1, Math.round(0.04 * pxPerIn)), minH: Math.max(2, Math.round(0.04 * pxPerIn)),
          maxH: Math.max(3, Math.round(0.3 * pxPerIn)), maxW: Math.round(3 * pxPerIn), wordW: Math.max(2, 0.45 * pxPerIn),
        });
        density = { strokes: stats.strokes, estWords: sp.words, from: 'pixels', patches: sp.patches };
      }
      const blank = o.ink < BLANK_INK;
      // Tiles: cuts placed in white gutters where the sheet has them.
      let tiles = [], cuts = { x: [], y: [] };
      if (lay.rows > 0) {
        const bandPx = Math.max(2, Math.round(0.1 * pxPerIn));
        const ranges = (len, parts, px) => {
          const out = [];
          for (let i = 1; i < parts; i++) {
            const mid = (len * i) / parts;
            const reach = Math.min(GUTTER_REACH_IN, len / parts / 3);
            out.push([Math.max(0, Math.floor((mid - reach) * pxPerIn)), Math.min(px - 1, Math.ceil((mid + reach) * pxPerIn))]);
          }
          return out;
        };
        const xr = ranges(wIn, lay.cols, ov.w), yr = ranges(hIn, lay.rows, ov.h);
        const g = await page.evaluate(spec => window.PR.gutters(spec), { band: bandPx, x: xr, y: yr });
        const spansX = at => words.filter(wd => wd.box.x < at && wd.box.x + wd.box.w > at).map(wd => [wd.box.x, wd.box.x + wd.box.w]);
        const spansY = at => words.filter(wd => wd.box.y < at && wd.box.y + wd.box.h > at).map(wd => [wd.box.y, wd.box.y + wd.box.h]);
        const xCuts = cutsAlong({ len: wIn, parts: lay.cols, dpi: pxPerIn, scores: g.x, from: xr.map(r => r[0]), bandPx, across: ov.h, spans: spansX });
        const yCuts = cutsAlong({ len: hIn, parts: lay.rows, dpi: pxPerIn, scores: g.y, from: yr.map(r => r[0]), bandPx, across: ov.w, spans: spansY });
        const brief = c => ({ at: c.at, mode: c.mode, ink: c.ink, crossing: c.crossing });
        cuts = { x: xCuts.map(brief), y: yCuts.map(brief) };
        if (!blank || allowBlank) {
          for (const t of tilesFrom({ wIn, hIn, xCuts, yCuts })) {
            const size = largestFor(t.box.w, t.box.h);
            const s = size.dpi / 72;
            const r = await page.evaluate(spec => window.PR.region(spec), {
              scale: s, offX: t.box.x * size.dpi, offY: t.box.y * size.dpi, pw: size.w, ph: size.h, maxBytes: MAX_IMAGE_BYTES, budget,
            });
            if (r && r.heavy) throw renderError('too_large', { heavy: r.heavy, sheetIn: { w: wIn, h: hIn } });
            // The box is what the picture shows: its pixels at its DPI.
            const box = { x: t.box.x, y: t.box.y, w: size.w / size.dpi, h: size.h / size.dpi };
            tiles.push({ id: t.id, box, cut: t.cut, img: toImg(r, size.w, size.h, size.dpi) });
          }
        }
      }
      const out = {
        sheetIn: { w: wIn, h: hIn }, rotate: info.rotate, pageCount: info.pages,
        overview, tiles, grid: { rows: lay.rows, cols: lay.cols }, cuts,
        textLines, textWords: words.length, textSource,
        density, inkFraction: o.ink, blank, imageOnly, preview,
        ops: { strokes: stats.strokes, paths: stats.paths, points: stats.points, all: stats.ops, images: stats.images, texts: stats.visible, invisible: stats.invisible, bigPictures: o.big },
        ms: Date.now() - t0,
      };
      if (blank && !allowBlank) throw renderError('blank', { render: out });
      return out;
    });
  }

  async function renderCrops({ pdf, rotation, boxes, dpi = CROP_DPI, timeoutMs = RENDER_MS, drawBudget = DRAW_BUDGET, contentMax = CONTENT_MAX_BYTES } = {}) {
    if (closed) throw renderError('render_failed');
    if (!alive()) throw renderError('render_failed', { browserGone: true, before: true });
    const budget = budgetOf(drawBudget);
    if (pdf && pdf.length) checkContent(pdf, contentMax);
    const list = (Array.isArray(boxes) ? boxes : []).slice(0, 12);
    if (!list.length) return [];
    const want = Math.min(300, Math.max(200, Number(dpi) || CROP_DPI));
    return withPage(pdf, timeoutMs, async page => {
      void rotation;
      const info = await open(page, pdf, budget);
      const out = [];
      for (const b0 of list) {
        // Kept on the sheet, at least a tenth of an inch each way.
        const x = Math.max(0, Math.min(info.wIn - 0.1, Number(b0.x) || 0));
        const y = Math.max(0, Math.min(info.hIn - 0.1, Number(b0.y) || 0));
        const w = Math.max(0.1, Math.min(info.wIn - x, Number(b0.w) || 0.1));
        const h = Math.max(0.1, Math.min(info.hIn - y, Number(b0.h) || 0.1));
        let pw = Math.max(1, Math.round(w * want)), ph = Math.max(1, Math.round(h * want));
        [pw, ph] = resizedSize(pw, ph);    // a crop too big for the model is drawn at the size it keeps
        const d = pw / w;
        const r = await page.evaluate(spec => window.PR.region(spec), {
          scale: d / 72, offX: x * d, offY: y * d, pw, ph, maxBytes: MAX_IMAGE_BYTES, budget,
        });
        if (r && r.heavy) throw renderError('too_large', { heavy: r.heavy, sheetIn: { w: info.wIn, h: info.hIn } });
        out.push(Object.assign(toImg(r, pw, ph, d), { box: { x, y, w: pw / d, h: ph / d } }));
      }
      return out;
    });
  }

  return {
    renderSheet,
    renderCrops,
    get pid() { try { const p = browser.process && browser.process(); return p ? p.pid : null; } catch (_) { return null; } },
    /** The browser has gone (died or was closed): a new renderer is needed. */
    get dead() { return closed || !alive(); },
    get browser() { return browser; },
    async close() {
      if (closed) return;
      closed = true;
      try { await browser.close(); } catch (_) { /* gone */ }
    },
  };
}

module.exports = {
  openRenderer,
  resizedSize,
  resizedSizeFor,
  imageTokens,
  largestFor,
  layoutFor,
  TIER,
  MAX_IMAGE_BYTES,
  PREVIEW_EDGE,
  BLANK_INK,
  MIN_DPI,
  CROP_DPI,
  DRAW_BUDGET,
  CONTENT_MAX_BYTES,
  HEAVY_MESSAGE,
  ORIGIN,
  IMAGE_MAX_PIXELS,
  MESSAGES,
  _internal: { pyRound, cutsAlong, tilesFrom, textOf, runBox, wordsOfRun, PAGE_JS, ASSETS, renderError, hasNativeImages, contentBytes, budgetOf },
};
