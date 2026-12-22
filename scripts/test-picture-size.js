#!/usr/bin/env node
'use strict';
/**
 * A picture's width and height, read from its header bytes
 * (api/lib/picture-size.js), and the widget's copy of the same rules
 * (mathis.js pictureSize). Mathis uses the size to keep a picture wider or
 * taller than 8,000 pixels from going to the model as itself (the model
 * refuses the whole question for one): the owner, 2026-12-22.
 *
 * Run: node scripts/test-picture-size.js   (no database, no browser)
 *
 * What it holds them to:
 *   - PNG: a whole IHDR first, its CRC right; noise after 'IHDR' (as
 *     test-mathis-files-sql's PNG(n) fixtures have) is never a size, nor an
 *     IHDR whose length field is not 13 (the CRC does not cover the length);
 *   - JPEG: the first frame header (SOF0-3, 5-7, 9-11, 13-15), each segment
 *     skipped by its length, so an EXIF thumbnail's frame is never taken, nor
 *     a DHT, JPG or DAC segment that looks like one; fill bytes and stray
 *     bytes between segments; markers with no length (RSTn, TEM, FF 00)
 *     stepped over; a scan before any frame, a frame of the wrong length, a
 *     height of 0 (DNL) or one cut short is null;
 *   - GIF87a / GIF89a; WebP VP8 (its 2 scale bits never part of the size),
 *     VP8L and VP8X, each with its own marks;
 *   - anything else, and anything not bytes, is null, never a throw;
 *   - every prefix of every fixture is null or the right answer, never a
 *     wrong size; random bytes behind each signature never throw;
 *   - the widget's copy gives the very same answer for every input here, and
 *     its two limits are the server's (OCR_IMAGE_BYTES = doc-ocr's
 *     MAX_OCR_IMAGE_BYTES; MAX_SIDE_WORDS = mathis-tools' MAX_SIDE_WORDS).
 *
 * The fixtures are made here, byte by byte, with a CRC written here: nothing
 * of the code under test makes them.
 */

const fs     = require('fs');
const path   = require('path');
const vm     = require('vm');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; console.log('  ✓ ' + l); }
  else   { failed++; console.log('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 900) : '')); }
};
const section = t => console.log('\n' + t);

let lib = null;
try { lib = require(path.join(ROOT, 'api/lib/picture-size.js')); } catch (e) { lib = null; }
ok('api/lib/picture-size.js is there and gives pictureSize', Boolean(lib && typeof lib.pictureSize === 'function'));
const size = b => (lib ? lib.pictureSize(b) : undefined);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── Fixtures ────────────────────────────────────────────────────────────────
function crc32(buf) {
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    let c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
function chunk(type, data, badCrc) {
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  return Buffer.concat([u32(data.length), td, u32((crc32(td) ^ (badCrc ? 1 : 0)) >>> 0)]);
}
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function png(w, h, o = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w >>> 0, 0); ihdr.writeUInt32BE(h >>> 0, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([SIG, chunk(o.type || 'IHDR', ihdr, o.badCrc), chunk('IEND', Buffer.alloc(0))]);
}
// A whole IHDR (13 bytes, its CRC right over 'IHDR' and them) behind a length field of 14.
function ihdrLength14(w, h) {
  const b = png(w, h);
  b.writeUInt32BE(14, 8);
  return b;
}
// As test-mathis-files-sql's PNG(n): a signature, a length of 13, 'IHDR', then noise.
const noisyPng = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), crypto.randomBytes(n)]);

const seg = (m, payload) => Buffer.concat([Buffer.from([0xff, m, (payload.length + 2) >> 8, (payload.length + 2) & 255]), Buffer.from(payload)]);
const APP0 = seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const DQT = seg(0xdb, [0].concat(Array.from({ length: 64 }, (_, i) => 1 + (i % 50))));
const sofPayload = (w, h, nf = 3, p = 8) => [p, h >> 8, h & 255, w >> 8, w & 255, nf].concat(...Array.from({ length: nf }, (_, i) => [i + 1, i ? 0x11 : 0x22, i ? 1 : 0]));
const SOF = (m, w, h, nf, p) => seg(m, sofPayload(w, h, nf, p));
const DHT = seg(0xc4, [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
const SOS = Buffer.concat([seg(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0]), Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56, 0xff, 0xd0, 0x78])]);
const EOI = Buffer.from([0xff, 0xd9]);
const SOI = Buffer.from([0xff, 0xd8]);
const jpg = (...parts) => Buffer.concat([SOI, ...parts.map(p => Buffer.from(p))]);
// An APP1 EXIF block carrying a thumbnail: a whole little JPEG of its own.
const thumb = jpg(APP0, DQT, SOF(0xc0, 160, 120), DHT, SOS, EOI);
const APP1 = seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 0, 0]), thumb]));

function gif(sig, w, h) {
  const b = Buffer.alloc(13 + 3 * 2 + 12);
  b.write(sig, 0, 'latin1'); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8); b[10] = 0x80; b[13] = 0;
  b[19] = 0x2c; b[b.length - 1] = 0x3b;
  return b;
}
function riff(form, ch, body) {
  const data = Buffer.concat([Buffer.from(ch, 'latin1'), Buffer.alloc(4), body]);
  data.writeUInt32LE(body.length, 4);
  const out = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from(form, 'latin1'), data]);
  out.writeUInt32LE(out.length - 8, 4);
  return out;
}
function vp8(w, h, start = [0x9d, 0x01, 0x2a]) {
  const b = Buffer.alloc(16);
  b[0] = 0x50; b[1] = 0x09; b[2] = 0x00; b[3] = start[0]; b[4] = start[1]; b[5] = start[2];
  b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8);
  return riff('WEBP', 'VP8 ', b);
}
function vp8l(w, h, sig = 0x2f) {
  const b = Buffer.alloc(14);
  b[0] = sig;
  b.writeUInt32LE((((h - 1) & 0x3fff) * 16384 + ((w - 1) & 0x3fff)) >>> 0, 1);
  return riff('WEBP', 'VP8L', b);
}
function vp8x(w, h) {
  const b = Buffer.alloc(14);
  b[0] = 0x10; b.writeUIntLE(w - 1, 4, 3); b.writeUIntLE(h - 1, 7, 3);
  return riff('WEBP', 'VP8X', b);
}

const P = (w, h) => ({ type: 'image/png', width: w, height: h });
const J = (w, h) => ({ type: 'image/jpeg', width: w, height: h });
const G = (w, h) => ({ type: 'image/gif', width: w, height: h });
const W = (w, h) => ({ type: 'image/webp', width: w, height: h });

const FIX = [
  ['PNG 120 x 80', png(120, 80), P(120, 80)],
  ['PNG 9000 x 40', png(9000, 40), P(9000, 40)],
  ['PNG 8000 x 8000', png(8000, 8000), P(8000, 8000)],
  ['PNG 1 x 8001', png(1, 8001), P(1, 8001)],
  ['PNG with a wrong IHDR CRC', png(9000, 40, { badCrc: true }), null],
  ['PNG whose first chunk is IHDX', png(9000, 40, { type: 'IHDX' }), null],
  ['PNG 0 wide', png(0, 40), null],
  ['PNG 0x80000000 wide', png(0x80000000, 40), null],
  ['PNG under 33 bytes', png(9000, 40).subarray(0, 32), null],
  // The CRC covers the chunk's type and data, not its length: a length that
  // is not IHDR's 13 is caught only by reading it.
  ['PNG whose IHDR length says 14 (its CRC right over the type and 13 bytes)', ihdrLength14(9000, 40), null],
  ['JPEG baseline 640 x 480 (APP0, DQT, SOF0, DHT, SOS)', jpg(APP0, DQT, SOF(0xc0, 640, 480), DHT, SOS, EOI), J(640, 480)],
  ['JPEG progressive 600 x 9000 (SOF2)', jpg(APP0, DQT, SOF(0xc2, 600, 9000), DHT, SOS, EOI), J(600, 9000)],
  ['JPEG with an EXIF thumbnail (its own SOF0 160 x 120) before the main SOF0 9000 x 600', jpg(APP0, APP1, DQT, SOF(0xc0, 9000, 600), DHT, SOS, EOI), J(9000, 600)],
  ['JPEG with FF fill bytes before a marker', jpg(APP0, [0xff, 0xff, 0xff], DQT, SOF(0xc0, 640, 480), SOS, EOI), J(640, 480)],
  ['JPEG with stray 00 bytes between segments', jpg(APP0, [0, 0, 0x13], DQT, [0], SOF(0xc1, 1024, 768), SOS, EOI), J(1024, 768)],
  // Markers that carry no length (RST0-7, TEM, a stuffed FF 00): stepped over
  // as two bytes, never read as a segment of the length the next bytes say.
  ['JPEG with an RST0 marker (FF D0, no length) between APP0 and the frame', jpg(APP0, [0xff, 0xd0], DQT, SOF(0xc0, 640, 480), SOS, EOI), J(640, 480)],
  ['JPEG with TEM (FF 01), RST7 (FF D7) and FF 00 before the frame', jpg(APP0, [0xff, 0x01, 0xff, 0xd7, 0xff, 0x00], SOF(0xc0, 640, 480), SOS, EOI), J(640, 480)],
  ['JPEG grey (one component), 12-bit, SOF3 lossless', jpg(SOF(0xc3, 300, 200, 1, 12), SOS, EOI), J(300, 200)],
  ['JPEG arithmetic SOF9 and SOF13-15', jpg(SOF(0xc9, 10, 20), SOS), J(10, 20)],
  ['JPEG SOF15', jpg(DQT, SOF(0xcf, 9001, 2), SOS), J(9001, 2)],
  ['JPEG: a DHT whose payload looks like a 9000 x 600 frame is skipped', jpg(seg(0xc4, sofPayload(9000, 600)), SOF(0xc0, 640, 480), SOS), J(640, 480)],
  ['JPEG: a JPG (C8) segment that looks like a frame is skipped', jpg(seg(0xc8, sofPayload(9000, 600)), SOF(0xc0, 640, 480), SOS), J(640, 480)],
  ['JPEG: a DAC (CC) segment that looks like a frame is skipped', jpg(seg(0xcc, sofPayload(9000, 600)), SOF(0xc2, 641, 481), SOS), J(641, 481)],
  ['JPEG: a scan before any frame', jpg(APP0, DQT, SOS, SOF(0xc0, 640, 480), EOI), null],
  ['JPEG: the end before any frame', jpg(APP0, EOI, SOF(0xc0, 640, 480)), null],
  ['JPEG: a frame whose length is not 8 + 3 x components', jpg(seg(0xc0, sofPayload(640, 480, 3).concat([0])), SOS), null],
  ['JPEG: a frame with 5 components', jpg(seg(0xc0, sofPayload(640, 480, 5)), SOS), null],
  ['JPEG: a frame of precision 1', jpg(SOF(0xc0, 640, 480, 3, 1)), null],
  ['JPEG: height 0 (set later by a DNL)', jpg(SOF(0xc0, 640, 0), SOS), null],
  ['JPEG: width 0', jpg(SOF(0xc0, 0, 480), SOS), null],
  ['JPEG: a segment length under 2', jpg(APP0, [0xff, 0xe2, 0, 1], SOF(0xc0, 640, 480)), null],
  ['JPEG: a frame cut short', jpg(APP0, SOF(0xc0, 640, 480)).subarray(0, 2 + APP0.length + 8), null],
  ['GIF87a 8001 x 1', gif('GIF87a', 8001, 1), G(8001, 1)],
  ['GIF89a 8001 x 1', gif('GIF89a', 8001, 1), G(8001, 1)],
  ['GIF89a 0 x 1', gif('GIF89a', 0, 1), null],
  ['"GIF88a"', gif('GIF88a', 8001, 1), null],
  ['WebP VP8 8192 x 100', vp8(8192, 100), W(8192, 100)],
  ['WebP VP8 with a wrong start code', vp8(8192, 100, [0x9d, 0x01, 0x2b]), null],
  // A VP8 frame's width and height are 14 bits each; the top 2 are a scale
  // (an upscaling hint), never part of the size.
  ['WebP VP8 640 x 480 with its scale bits set', vp8(0x4000 | 640, 0xc000 | 480), W(640, 480)],
  ['WebP VP8L 16384 x 1', vp8l(16384, 1), W(16384, 1)],
  ['WebP VP8L 9000 x 40', vp8l(9000, 40), W(9000, 40)],
  ['WebP VP8L whose signature byte is not 0x2F', vp8l(16384, 1, 0x2e), null],
  ['WebP VP8X 9000 x 9000', vp8x(9000, 9000), W(9000, 9000)],
  ['WebP VP8X 8000 x 1', vp8x(8000, 1), W(8000, 1)],
  ['RIFF/WAVE', riff('WAVE', 'fmt ', Buffer.alloc(16)), null],
  ['WebP with an ALPH chunk first', riff('WEBP', 'ALPH', Buffer.alloc(16)), null],
  ['BMP', Buffer.concat([Buffer.from('BM', 'latin1'), Buffer.alloc(60)]), null],
  ['TIFF', Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0]), Buffer.alloc(60)]), null],
];
const NOT_BYTES = [['empty', Buffer.alloc(0)], ['null', null], ['undefined', undefined], ['a string', '\x89PNG\r\n\x1a\n' + 'x'.repeat(40)], ['a number', 1234]];

// ── The server's reader ─────────────────────────────────────────────────────
section('api/lib/picture-size.js');
for (const [name, buf, want] of FIX) {
  const got = size(buf);
  ok(`${name}: ${want ? want.width + ' x ' + want.height : 'null'}`, same(got, want), got);
}
for (const [name, v] of NOT_BYTES) {
  let got, threw = null;
  try { got = size(v); } catch (e) { threw = e.message; }
  ok(`${name}: null, nothing thrown`, lib && !threw && got === null, threw || got);
}
ok('a Uint8Array reads as a Buffer does', lib && same(size(new Uint8Array(png(9000, 40))), P(9000, 40)) && same(size(new Uint8Array(vp8x(9000, 9000))), W(9000, 9000)));
{
  let wrong = 0, ex = null;
  for (let i = 0; i < 2000; i++) { const b = noisyPng(600); const r = size(b); if (r !== null) { wrong++; ex = ex || r; } }
  ok('2,000 PNGs as test-mathis-files-sql makes them (noise after "IHDR"): every one null', lib && wrong === 0, { wrong, ex });
}
{
  const bad = [];
  for (const [name, buf, want] of FIX) {
    if (!want) continue;
    for (let n = 0; n < buf.length; n++) {
      let r;
      try { r = size(buf.subarray(0, n)); } catch (e) { r = 'threw ' + e.message; }
      if (r !== null && !same(r, want)) { bad.push([name, n, r]); break; }
    }
  }
  ok('every prefix of every picture here: null or the right size, never a wrong one, never a throw', lib && bad.length === 0, bad.slice(0, 4));
}
{
  const heads = [SIG, Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('GIF89a', 'latin1'), Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8', 'latin1')])];
  let threw = 0, wrongType = 0;
  for (const h of heads) {
    for (let i = 0; i < 5000; i++) {
      const b = Buffer.concat([h, crypto.randomBytes(1 + (i % 120))]);
      if (i % 3 === 0 && h === SIG && b.length >= 16) { b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); }
      try { const r = size(b); if (r && (!(r.width > 0) || !(r.height > 0))) wrongType++; } catch (e) { threw++; }
    }
  }
  ok('5,000 random buffers behind each of the four signatures: nothing thrown, never a size of 0', lib && threw === 0 && wrongType === 0, { threw, wrongType });
}

// ── The widget's copy (mathis.js) ───────────────────────────────────────────
section('mathis.js pictureSize, the same rules');
const widget = fs.readFileSync(path.join(ROOT, 'mathis.js'), 'utf8');
/** The text of `function name(` to its closing brace, strings skipped. */
function lift(src, name) {
  const at = src.indexOf('function ' + name + '(');
  if (at < 0) return null;
  let depth = 0, i = src.indexOf('{', at), q = null;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (q) { if (ch === '\\') i++; else if (ch === q) q = null; continue; }
    if (ch === '\'' || ch === '"') { q = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return src.slice(at, i + 1);
  }
  return null;
}
const fnText = lift(widget, 'pictureSize');
const crcText = lift(widget, 'pngCrc');
let widgetSize = null;
if (fnText && crcText) {
  const box = {};
  vm.createContext(box);
  vm.runInContext(fnText + '\n' + crcText + '\nthis.pictureSize = pictureSize;', box);
  widgetSize = box.pictureSize;
}
ok('mathis.js has pictureSize and its CRC helper (pngCrc), on their own', typeof widgetSize === 'function');
const wsize = b => {
  if (!widgetSize) return undefined;
  const u = b && typeof b === 'object' && typeof b.length === 'number' ? new Uint8Array(b) : b;
  const r = widgetSize(u);
  return r ? { type: r.type, width: r.width, height: r.height } : r;
};
{
  const diff = [];
  for (const [name, buf] of FIX) if (!same(wsize(buf), size(buf))) diff.push([name, wsize(buf), size(buf)]);
  for (const [name, v] of NOT_BYTES) { let r; try { r = wsize(v); } catch (e) { r = 'threw'; } if (r !== null) diff.push([name, r]); }
  ok(`every picture here (${FIX.length}) and every non-picture: the widget gives the server's answer`, widgetSize && lib && diff.length === 0, diff.slice(0, 4));
}
{
  const diff = [];
  for (const [name, buf] of FIX) {
    for (let n = 0; n < buf.length && diff.length < 4; n++) {
      const p = buf.subarray(0, n);
      if (!same(wsize(p), size(p))) diff.push([name, n, wsize(p), size(p)]);
    }
  }
  const heads = [SIG, Buffer.from([0xff, 0xd8, 0xff]), Buffer.from('GIF87a', 'latin1'), Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8', 'latin1')])];
  for (const h of heads) {
    for (let i = 0; i < 2000 && diff.length < 4; i++) {
      const b = Buffer.concat([h, crypto.randomBytes(1 + (i % 90))]);
      if (h === SIG && i % 2 === 0 && b.length >= 16) { b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); }
      if (h === SIG && i % 4 === 0 && b.length >= 33) b.writeUInt32BE(crc32(b.subarray(12, 29)), 29);
      let r; try { r = wsize(b); } catch (e) { r = 'threw ' + e.message; }
      if (!same(r, size(b))) diff.push(['random ' + i, r, size(b)]);
    }
  }
  ok('every prefix, and 8,000 random buffers behind the four signatures (some PNG with a right CRC): the same answer both sides',
    widgetSize && lib && diff.length === 0, diff);
}
{
  const fig = name => { const m = new RegExp('var ' + name + ' = (\\d+);').exec(widget); return m ? Number(m[1]) : null; };
  const word = name => { const m = new RegExp('var ' + name + " = '([^']*)';").exec(widget); return m ? m[1] : null; };
  const ocr = require(path.join(ROOT, 'api/lib/doc-ocr.js'));
  ok('the widget\'s OCR_IMAGE_BYTES is the reader\'s MAX_OCR_IMAGE_BYTES (api/lib/doc-ocr.js)',
    fig('OCR_IMAGE_BYTES') !== null && fig('OCR_IMAGE_BYTES') === ocr.MAX_OCR_IMAGE_BYTES, [fig('OCR_IMAGE_BYTES'), ocr.MAX_OCR_IMAGE_BYTES]);
  let tools = null;
  try { tools = require(path.join(ROOT, 'api/lib/mathis-tools.js')); } catch (e) { tools = null; }
  ok('the widget\'s MAX_SIDE_WORDS is the server\'s (api/lib/mathis-tools.js), and says 8,000',
    tools && word('MAX_SIDE_WORDS') === tools.MAX_SIDE_WORDS && /8,000/.test(String(tools.MAX_SIDE_WORDS))
      && fig('IMAGE_MAX_SIDE') === tools.IMAGE_MAX_SIDE && tools.IMAGE_MAX_SIDE === ocr.MAX_OCR_IMAGE_SIDE,
    [word('MAX_SIDE_WORDS'), tools && tools.MAX_SIDE_WORDS]);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
