'use strict';
/**
 * A picture's width and height, read from the first bytes of the file (its
 * header), without decoding it. Mathis uses it to tell, from a picture's own
 * stored bytes, whether the model would refuse it for its size (8,000 pixels
 * wide or tall at most) before the picture is sent (./mathis-tools.js
 * loadAttachments). The widget (mathis.js pictureSize) reads the same way;
 * scripts/test-picture-size.js holds the two to the same answers.
 *
 * pictureSize(bytes) → { type, width, height } or null. The type is told from
 * the bytes (PNG, JPEG, GIF, WebP), never from a name or a content type. It
 * never throws, and it answers null whenever it cannot be sure: a header that
 * is cut short, damaged or not one of these four. It never guesses a size.
 *
 *   - PNG: its first chunk must be a whole IHDR whose CRC is right. Without
 *     the CRC, any 'IHDR' followed by noise would read as some size.
 *   - JPEG: the segments are walked from the start to the first frame header
 *     (SOF0-3, 5-7, 9-11, 13-15), each skipped by its own length, so a
 *     thumbnail inside the EXIF block (APP1) is never taken for the picture.
 *     A turn set by EXIF does not matter here: both sides have one limit.
 *   - GIF: the logical screen's size.
 *   - WebP: the VP8 (lossy), VP8L (lossless) or VP8X (extended) header.
 *
 * Plain JavaScript over index reads only, so a Buffer or a Uint8Array works.
 */

/** CRC-32 (PNG's) of b[from..to). Bit by bit: a chunk header is 17 bytes. */
function crc32(b, from, to) {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) {
    c ^= b[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
const be16 = (b, i) => b[i] * 256 + b[i + 1];
const be32 = (b, i) => b[i] * 16777216 + b[i + 1] * 65536 + b[i + 2] * 256 + b[i + 3];
const le16 = (b, i) => b[i] + b[i + 1] * 256;
const le24 = (b, i) => b[i] + b[i + 1] * 256 + b[i + 2] * 65536;
const le32 = (b, i) => b[i] + b[i + 1] * 256 + b[i + 2] * 65536 + b[i + 3] * 16777216;
const at = (b, i, s) => { for (let k = 0; k < s.length; k++) if (b[i + k] !== s.charCodeAt(k)) return false; return true; };

function png(b) {
  if (b.length < 33 || be32(b, 8) !== 13 || !at(b, 12, 'IHDR')) return null;
  const width = be32(b, 16), height = be32(b, 20);
  if (width < 1 || width > 0x7fffffff || height < 1 || height > 0x7fffffff) return null;
  if (crc32(b, 12, 29) !== be32(b, 29)) return null;
  return { type: 'image/png', width, height };
}

// The frame headers: SOF0-3, 5-7, 9-11, 13-15 (C4 is DHT, C8 JPG, CC DAC).
const isFrame = m => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
function jpeg(b) {
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) { i++; continue; }                     // not a marker: resync
    if (i + 1 >= b.length) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }                         // fill
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += 2; continue; }   // no length
    if (m === 0xd9 || m === 0xda) return null;                 // the end, or the scan, before any frame
    if (i + 3 >= b.length) return null;
    const len = be16(b, i + 2);
    if (len < 2 || i + 2 + len > b.length) return null;
    if (isFrame(m)) {
      const p = b[i + 4], height = be16(b, i + 5), width = be16(b, i + 7), nf = b[i + 9];
      if (p < 2 || p > 16 || nf < 1 || nf > 4 || len !== 8 + 3 * nf || height < 1 || width < 1) return null;
      return { type: 'image/jpeg', width, height };
    }
    i += 2 + len;
  }
  return null;
}

function gif(b) {
  if (b.length < 10) return null;
  const width = le16(b, 6), height = le16(b, 8);
  return width > 0 && height > 0 ? { type: 'image/gif', width, height } : null;
}

function webp(b) {
  if (b.length < 30) return null;
  let width = 0, height = 0;
  if (at(b, 12, 'VP8 ')) {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    width = le16(b, 26) & 0x3fff; height = le16(b, 28) & 0x3fff;
  } else if (at(b, 12, 'VP8L')) {
    if (b[20] !== 0x2f) return null;
    const bits = le32(b, 21);
    width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1;
  } else if (at(b, 12, 'VP8X')) {
    width = le24(b, 24) + 1; height = le24(b, 27) + 1;
  } else return null;
  return width > 0 && height > 0 ? { type: 'image/webp', width, height } : null;
}

function pictureSize(buf) {
  try {
    if (!buf || typeof buf !== 'object' || typeof buf.length !== 'number' || buf.length < 10) return null;
    const b = buf;
    if (b[0] === 0x89 && at(b, 1, 'PNG\r\n\x1a\n')) return png(b);
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return jpeg(b);
    if (at(b, 0, 'GIF87a') || at(b, 0, 'GIF89a')) return gif(b);
    if (at(b, 0, 'RIFF') && at(b, 8, 'WEBP')) return webp(b);
    return null;
  } catch (_) {
    return null;
  }
}

module.exports = { pictureSize, _internal: { crc32 } };
