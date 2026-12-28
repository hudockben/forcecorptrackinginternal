'use strict';
/**
 * Temporary smaller copies of a picture too big for the scan reader
 * (./doc-ocr.js): wider or taller than 8,000 pixels, or over 3.75 MB. The
 * owner's call (2026-12-23): read the text of such a picture from copies
 * made for that one read and never stored. They live in this function's
 * memory and Chromium's for as long as the read takes: never written to the
 * library, to blob storage, to the database or to a log. The stored original
 * is never changed.
 *
 *   piecesFor({ buffer, size, timeoutMs, launch })
 *     → Promise<{ width, height,          the picture as Chromium draws it (turned as its EXIF says)
 *                 scale, drawn: { w, h }, the size the pieces are cut from (scale ≤ 1)
 *                 along: 'down' | 'across', count, overlap,
 *                 pieces: [{ mediaType, data: Buffer, box: { x, y, w, h } }] }>
 *     or null when no copies can be made: past the caps below, Chromium not
 *     starting (or stopping), or not done within timeoutMs. Never throws; the
 *     caller then refuses the picture as before.
 *     or { damaged: true } (no pieces) when Chromium is up but cannot open or
 *     decode the picture itself (its data cut short or corrupt): that is the
 *     same on every try, so the caller says so rather than refusing it for
 *     its size (which would be offered Read again for ever).
 *     `size` is the width and height the caller read from the header (null
 *     when it could not): a picture past the caps by it never starts Chromium.
 *     `launch` defaults to ./pdf.js launchBrowser (@sparticuz/chromium on
 *     Vercel, CHROME_EXECUTABLE_PATH locally), as ./plan-render.js does.
 *
 *   layoutFor(width, height) → { scale, drawn, along, count, overlap, boxes } or null
 *
 * How the copies are chosen, so the text stays legible to the reader: the
 * model keeps a picture sharp only up to 2,576 pixels on its long side and
 * 4,784 visual tokens (./plan-render.js resizedSize, the reading model's
 * high-resolution tier); past that it shrinks it again. One copy at that size
 * is what the reader makes of any picture it is given whole. A long picture
 * loses most of its pixels that way (a 1,500 × 12,000 scrolling screenshot
 * would be read at 322 × 2,576, its text a fifth of its size), so a picture
 * is cut into strips along its long side instead, in reading order (top to
 * bottom, or left to right), each strip sharing OVERLAP pixels with the next
 * and each within the size the model keeps sharp, when that draws it at least
 * CUT_GAIN times as large as one copy would, or when one copy would be drawn
 * smaller than MIN_SCALE (below) and strips would not: the 1,500 × 12,000
 * screenshot is read as five strips of 1,500 × 2,452 at its own size, and an
 * 11,151 × 5,650 panorama as four at 0.456 of its size. A photo of ordinary
 * shape gains little from cutting and is read from one copy, as the reader
 * would see it anyway (a 4,032 × 3,024 photo at 2,212 × 1,659, as any such
 * photo under 3.75 MB is read today). Strips are drawn at the largest scale
 * up to the picture's own size that fits in MAX_PIECES of them, using as few
 * as reach that scale. Nothing is drawn smaller than MIN_SCALE, the smallest
 * the reader draws any picture it takes whole.
 *
 * The caps: MAX_PICTURE_PIXELS (the picture is decoded whole once, four bytes
 * a pixel, inside a 2 GB function: Chromium's own limit for a canvas is 268
 * million pixels, far past what is safe here), MAX_PIECES, MIN_SCALE, each
 * strip at most PIECE_MAX_BYTES (the API's 3.75 MB for one picture) and all
 * of them together at most TOTAL_MAX_BYTES (the request's 32 MB, in base64).
 * Each copy is the smaller of a PNG and a JPEG at 0.85, and past its share
 * of bytes a JPEG at lower quality, as ./plan-render.js encodes its tiles.
 */

const { resizedSize } = require('./plan-render');

// The smallest the reader draws any picture it takes whole: one of 8,000 ×
// 8,000 pixels, read at 1,932 × 1,932. No copy is drawn smaller than that.
const MIN_SCALE = resizedSize(8000, 8000)[0] / 8000;

const MAX_PICTURE_PIXELS = 64 * 1000 * 1000;   // decoded whole: 256 MB of pixels
const MAX_PIECES = 10;                          // as many as the pages of one scan (doc-ocr MAX_OCR_PAGES)
const CUT_GAIN = 2;                             // cut only when strips draw it at least twice as large as one copy
const OVERLAP = 64;                             // pixels (as drawn) two neighbouring strips share
const PIECE_MAX_BYTES = 3750000;                // 5 MB of base64, the API's size for one picture
const TOTAL_MAX_BYTES = 20 * 1024 * 1024;       // all of them, well inside a 32 MB request once in base64
const PIECES_MS = 60000;                        // the most the copies may take, launch included
const CLOSE_MS = 5000;

// A fixed loopback origin nothing listens on (as ./plan-render.js): the page
// and the picture are answered from memory by request interception, and
// everything else the page asks for is aborted, so nothing leaves the machine.
const ORIGIN = 'http://127.0.0.1:9';

// The page's own code: the picture's size without decoding it, then decoded
// once (turned as its EXIF says), then each strip drawn on a canvas of its
// own, on white (a JPEG has no transparency), encoded, and the canvas freed.
const PAGE_JS = String.raw`
const S = { blob: null, bmp: null };
const b64 = async blob => {
  const u = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
};
const toBlob = (c, type, q) => new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('encode'))), type, q));
async function encode(c, maxBytes) {
  // The smaller of PNG and JPEG q85; past the cap, JPEG at lower quality (./plan-render.js).
  const png = await toBlob(c, 'image/png');
  let best = png, type = 'image/png';
  const jpg = await toBlob(c, 'image/jpeg', 0.85);
  if (jpg.size < best.size) { best = jpg; type = 'image/jpeg'; }
  for (const q of [0.75, 0.6, 0.45, 0.3]) {
    if (best.size <= maxBytes) break;
    const j = await toBlob(c, 'image/jpeg', q);
    if (j.size < best.size) { best = j; type = 'image/jpeg'; }
  }
  if (best.size > maxBytes) return { over: best.size };
  return { type, data: await b64(best), bytes: best.size };
}
window.PP = {
  async size() {
    S.blob = await (await fetch('/picture')).blob();
    const url = URL.createObjectURL(S.blob);
    try {
      const img = new Image();
      // A picture the browser cannot open: said, not thrown (damaged).
      const opened = await new Promise(ok => { img.onload = () => ok(true); img.onerror = () => ok(false); img.src = url; });
      return opened ? { w: img.naturalWidth, h: img.naturalHeight } : { bad: true };
    } finally { URL.revokeObjectURL(url); }
  },
  async decode() {
    try { S.bmp = await createImageBitmap(S.blob, { imageOrientation: 'from-image' }); }
    catch (e) {
      // Its data could not be decoded (corrupt or cut short): said. Anything
      // else (no memory for it, say) is thrown, and may pass another time.
      if (e && e.name === 'InvalidStateError' && /decod/i.test(String(e.message || ''))) { S.blob = null; return { bad: true }; }
      throw e;
    }
    S.blob = null;
    return { w: S.bmp.width, h: S.bmp.height };
  },
  async piece(p) {
    const c = document.createElement('canvas');
    c.width = p.w; c.height = p.h;
    try {
      const x = c.getContext('2d');
      x.fillStyle = '#fff';
      x.fillRect(0, 0, p.w, p.h);
      x.imageSmoothingEnabled = true;
      x.imageSmoothingQuality = 'high';
      x.drawImage(S.bmp, p.sx, p.sy, p.sw, p.sh, 0, 0, p.w, p.h);
      return await encode(c, p.maxBytes);
    } finally { c.width = 0; c.height = 0; }
  },
  close() { if (S.bmp) { try { S.bmp.close(); } catch (_) { /* gone */ } } S.bmp = null; S.blob = null; },
};
window.PP_READY = true;
`;
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>pieces</title></head><body><script>${PAGE_JS}</script></body></html>`;

// ── The layout ──────────────────────────────────────────────────────────────
/** Whether the model keeps a w × h picture as it is sent. */
function sharp(w, h) {
  const [rw, rh] = resizedSize(w, h);
  return rw === w && rh === h;
}
/** The length of each of `parts` strips over `len` pixels, neighbours sharing `ov`. */
function stripLen(len, parts, ov) {
  return parts <= 1 ? len : Math.ceil((len + (parts - 1) * ov) / parts);
}
/** Where each strip starts: evenly, the last one ending at the far edge. */
function stripStarts(len, parts, ov) {
  const L = stripLen(len, parts, ov);
  const out = [];
  for (let k = 0; k < parts; k++) out.push(k === parts - 1 ? len - L : k * (L - ov));
  return out;
}
const drawnOf = (n, s) => Math.max(1, Math.round(n * s));
/** Whether `parts` strips along the long side of `long × short`, drawn at scale s, are each kept sharp. */
function stripsFit(long, short, parts, s, ov) {
  const l = drawnOf(long, s), sh = drawnOf(short, s);
  const L = stripLen(l, parts, ov);
  if (parts > 1 && L <= 2 * ov) return false;
  return sharp(L, sh);
}
/** The largest scale (≤ 1) at which `parts` strips are each kept sharp. */
function bestScale(long, short, parts, ov) {
  if (stripsFit(long, short, parts, 1, ov)) return 1;
  let lo = 0, hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (stripsFit(long, short, parts, mid, ov)) lo = mid; else hi = mid;
  }
  return lo;
}

/**
 * How a width × height picture is cut for the reader (see the top of the
 * file), or null when it is past the caps.
 */
function layoutFor(width, height, { maxPieces = MAX_PIECES, minScale = MIN_SCALE, gain = CUT_GAIN, overlap = OVERLAP, maxPixels = MAX_PICTURE_PIXELS } = {}) {
  const W = Number(width), H = Number(height);
  if (!(Number.isInteger(W) && Number.isInteger(H) && W > 0 && H > 0)) return null;
  if (W * H > maxPixels) return null;
  const along = H > W ? 'down' : 'across';
  const long = Math.max(W, H), short = Math.min(W, H);
  // One copy: the size the reader shrinks the picture to itself.
  const [ow, oh] = resizedSize(W, H);
  const one = ow / W;
  const most = bestScale(long, short, maxPieces, overlap);
  let count = 1, scale = one;
  // Strips when they draw it at least `gain` times as large as one copy, or
  // when one copy would be drawn below minScale and strips are not: a wide
  // scan or a panorama of 57 to 64 million pixels (11,151 x 5,650 is one
  // copy at 0.231 but four strips at 0.456), or 8,001 x 7,999, whose one
  // copy is the 1,932 x 1,932 of an 8,000 x 8,000 picture but a hair under
  // its scale.
  if (most >= minScale && (most >= gain * one || one < minScale)) {
    count = maxPieces;
    for (let k = 2; k < maxPieces; k++) {
      if (bestScale(long, short, k, overlap) >= most * (1 - 1e-9)) { count = k; break; }
    }
    scale = bestScale(long, short, count, overlap);
  } else if (one < minScale) return null;
  const drawn = count === 1 ? { w: ow, h: oh } : { w: drawnOf(W, scale), h: drawnOf(H, scale) };
  const boxes = [];
  if (count === 1) boxes.push({ x: 0, y: 0, w: drawn.w, h: drawn.h });
  else if (along === 'down') {
    const L = stripLen(drawn.h, count, overlap);
    for (const y of stripStarts(drawn.h, count, overlap)) boxes.push({ x: 0, y, w: drawn.w, h: L });
  } else {
    const L = stripLen(drawn.w, count, overlap);
    for (const x of stripStarts(drawn.w, count, overlap)) boxes.push({ x, y: 0, w: L, h: drawn.h });
  }
  return { scale: count === 1 ? one : scale, drawn, along, count, overlap: count > 1 ? overlap : 0, boxes };
}

// ── Chromium ────────────────────────────────────────────────────────────────
function quietly(label, why) {
  // Why no copies were made, in a word: never the picture, never a copy.
  console.error(`[picture-pieces] no smaller copies: ${label}${why ? ` (${String(why).slice(0, 120)})` : ''}`);
  return null;
}
/** A picture Chromium cannot open or decode: the same on every try. */
function damaged(label) {
  quietly(label);
  return { damaged: true };
}

async function piecesFor({ buffer, size = null, timeoutMs = PIECES_MS, launch = null } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer
    : buffer instanceof Uint8Array ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : null;
  if (!buf || !buf.length) return quietly('empty');
  // Past the caps by its own header: Chromium is never started for it.
  if (size && Number.isInteger(size.width) && Number.isInteger(size.height) && !layoutFor(size.width, size.height)) {
    return quietly('past the limits', `${size.width} x ${size.height}`);
  }
  const ms = Math.max(1, Math.min(PIECES_MS, Number(timeoutMs) > 0 ? Number(timeoutMs) : PIECES_MS));
  const start = launch || (() => require('./pdf').launchBrowser());
  let browser = null;
  let over = false;
  const closeBrowser = async () => {
    const b = browser;
    browser = null;
    if (!b) return;
    try { await Promise.race([b.close(), new Promise(r => setTimeout(r, CLOSE_MS))]); } catch (_) { /* gone */ }
  };
  const work = (async () => {
    const b = await start();
    browser = b;
    if (over) throw new Error('late');
    const page = await b.newPage();
    if (over) throw new Error('late');
    await page.setRequestInterception(true);
    page.on('request', req => {
      let answer;
      try {
        const url = req.url();
        const p = url.startsWith(ORIGIN + '/') ? url.slice(ORIGIN.length).split(/[?#]/)[0] : null;
        if (p === '/pieces.html') answer = req.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: PAGE_HTML });
        else if (p === '/picture') answer = req.respond({ status: 200, contentType: 'application/octet-stream', body: buf });
        else answer = req.abort();
      } catch (_) { /* already handled */ }
      if (answer && typeof answer.catch === 'function') answer.catch(() => {});
    });
    page.on('pageerror', () => {});
    await page.goto(ORIGIN + '/pieces.html', { waitUntil: 'load', timeout: ms });
    await page.waitForFunction('window.PP_READY === true', { timeout: ms });
    const seen = await page.evaluate(() => window.PP.size());
    if (seen && seen.bad) return damaged('the picture could not be opened');
    if (!seen || !layoutFor(seen.w, seen.h)) return quietly('past the limits', seen && `${seen.w} x ${seen.h}`);
    const got = await page.evaluate(() => window.PP.decode());
    if (got && got.bad) return damaged('the picture could not be decoded');
    const lay = got && layoutFor(got.w, got.h);
    if (!lay) return quietly('past the limits', got && `${got.w} x ${got.h}`);
    const maxBytes = Math.min(PIECE_MAX_BYTES, Math.floor(TOTAL_MAX_BYTES / lay.count));
    const fx = got.w / lay.drawn.w, fy = got.h / lay.drawn.h;
    const pieces = [];
    let total = 0;
    for (const box of lay.boxes) {
      if (over) throw new Error('late');
      const r = await page.evaluate(spec => window.PP.piece(spec), {
        w: box.w, h: box.h, sx: box.x * fx, sy: box.y * fy, sw: box.w * fx, sh: box.h * fy, maxBytes,
      });
      if (!r || !r.data) return quietly('a copy too large', r && r.over);
      const data = Buffer.from(r.data, 'base64');
      total += data.length;
      if (data.length > maxBytes || total > TOTAL_MAX_BYTES) return quietly('the copies too large', total);
      pieces.push({ mediaType: r.type, data, box: { ...box } });
    }
    try { await page.evaluate(() => window.PP.close()); } catch (_) { /* closing anyway */ }
    return { width: got.w, height: got.h, scale: lay.scale, drawn: lay.drawn, along: lay.along, count: lay.count, overlap: lay.overlap, pieces };
  })();
  let timer = null;
  const TIMEOUT = Symbol('timeout');
  const limit = new Promise(r => { timer = setTimeout(() => r(TIMEOUT), ms); });
  try {
    const out = await Promise.race([work, limit]);
    if (out === TIMEOUT) return quietly('too slow', `${ms} ms`);
    return out;
  } catch (err) {
    return quietly('Chromium could not make them', err && err.message);
  } finally {
    over = true;
    clearTimeout(timer);
    // A launch or a drawing still under way (it ran out of time) closes its
    // browser when it stops; what is open now is closed now.
    work.then(closeBrowser, closeBrowser).catch(() => {});
    await closeBrowser();
  }
}

module.exports = {
  piecesFor,
  layoutFor,
  MAX_PICTURE_PIXELS,
  MAX_PIECES,
  MIN_SCALE,
  CUT_GAIN,
  OVERLAP,
  PIECE_MAX_BYTES,
  TOTAL_MAX_BYTES,
  PIECES_MS,
  ORIGIN,
  _internal: { sharp, stripLen, stripStarts, bestScale, PAGE_JS },
};
