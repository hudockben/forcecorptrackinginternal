'use strict';
/**
 * Synthetic plan sheets for the plan-set tests, made at test time with
 * vendor/pdf-lib.min.js into a temporary folder (nothing binary is committed).
 * Every name, firm, phone number, email address and license number on them
 * is invented: the 555-01xx numbers are reserved for fiction, example.com is
 * reserved for examples, and the license numbers are all zeros but the last
 * digits.
 *
 *   const { makePlanFixtures } = require('./make-plan-fixtures');
 *   const fx = await makePlanFixtures();          // or ({ dir })
 *   fx.threeProject   12 one-page 36 × 24 sheets: three projects of 5, 4 and
 *                     3 sheets, each opening with a cover, numbering starting
 *                     over at each cover
 *   fx.rotated        a 36 × 24 sheet stored portrait with /Rotate 90
 *   fx.tabloid        an 11 × 17 drawing (notes drawn as lines, little text)
 *   fx.sheet30x42     a 30 × 42 sheet
 *   fx.letter         a letter-size text PDF (not a drawing)
 *   fx.bigText        a 24 × 36 page that is a text document, not a drawing
 *   fx.scan           a 36 × 24 sheet that is one picture, no text layer
 *   fx.multiPage      one PDF of three 36 × 24 sheets
 *   fx.zip            the three-project sheets in a zip (stored)
 *   fx.expected       what each sheet's title block says, by file name
 *   fx.contacts       the invented contacts printed on every sheet
 *   fx.stroked        words that appear ONLY as line strokes (never in a text layer)
 *   fx.cleanup()      removes the folder
 *
 *   const fr = await makeRenderFixtures();        // the renderer's own: scans in
 *                     CCITT G4, JBIG2 and JPEG 2000, a scanner's OCR, rotated
 *                     and odd-sized sheets, locked PDFs, shared resources, a
 *                     blank page, a dense notes sheet, an aerial photo (see
 *                     makeRenderFixtures below)
 *
 * From the command line: node scripts/make-plan-fixtures.js [dir] [--render]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const childProcess = require('child_process');
const PDFLib = require('../vendor/pdf-lib.min.js');

const { PDFDocument, StandardFonts, degrees, rgb } = PDFLib;
const { pushGraphicsState, popGraphicsState, concatTransformationMatrix, setLineWidth, moveTo, lineTo, stroke } = PDFLib;

const IN = 72;
const SIZES = {
  arch: [36 * IN, 24 * IN],      // 36 × 24, landscape
  tabloid: [17 * IN, 11 * IN],   // 11 × 17, landscape
  e1: [42 * IN, 30 * IN],        // 30 × 42, landscape
  letter: [8.5 * IN, 11 * IN],
};

const CONTACTS = {
  firm: 'EXAMPLE CIVIL ENGINEERING, LLC',
  name: 'AVERY PLACEHOLDER, P.E.',
  names: ['Avery Placeholder', 'Jordan Sampleton'],
  phones: ['(412) 555-0147', '412-555-0199', '412.555.0123'],
  emails: ['avery.placeholder@example.com', 'jordan.sampleton@example.com'],
  licenses: ['PE 000147', 'PLS 000233'],
};

// Words drawn only as strokes: a test can show the text layer never has them.
const STROKED = ['UNDERDRAIN', 'SUBGRADE', 'HOLDDOWN'];

const PROJECTS = [
  {
    project: 'NORTH FIELD TURF REPLACEMENT',
    sheets: [
      ['G-001', 'COVER SHEET'],
      ['C-101', 'EXISTING CONDITIONS PLAN'],
      ['C-102', 'LAYOUT AND MATERIALS PLAN'],
      ['C-103', 'GRADING AND DRAINAGE PLAN'],
      ['C-501', 'SITE DETAILS'],
    ],
  },
  {
    project: 'EAST TENNIS COURTS RESURFACING',
    sheets: [
      ['G-001', 'COVER SHEET'],
      ['C-101', 'DEMOLITION PLAN'],
      ['C-102', 'COURT LAYOUT PLAN'],
      ['L-101', 'FENCING AND NET POST DETAILS'],
    ],
  },
  {
    project: 'WEST TRACK RENOVATION',
    sheets: [
      ['G-001', 'COVER SHEET'],
      ['C-101', 'TRACK LAYOUT PLAN'],
      ['C-201', 'TRACK SURFACING DETAILS'],
    ],
  },
];

const REVISIONS = [
  ['1', '11/03/2026', 'ISSUED FOR BID'],
  ['2', '12/01/2026', 'REVISED PER OWNER COMMENTS'],
];
const SHEET_DATE = '12/16/2026';

// ── A simple stroke "font": every letter is one path of straight lines ──

const GLYPH = {
  A: [[0, 0], [0.5, 1], [1, 0], [0.75, 0.5], [0.25, 0.5]],
  B: [[0, 0], [0, 1], [0.8, 0.9], [0.8, 0.6], [0, 0.5], [0.9, 0.4], [0.9, 0.1], [0, 0]],
  D: [[0, 0], [0, 1], [0.7, 0.9], [1, 0.5], [0.7, 0.1], [0, 0]],
  E: [[1, 0], [0, 0], [0, 0.5], [0.7, 0.5], [0, 0.5], [0, 1], [1, 1]],
  G: [[1, 0.9], [0, 1], [0, 0], [1, 0], [1, 0.5], [0.5, 0.5]],
  H: [[0, 0], [0, 1], [0, 0.5], [1, 0.5], [1, 1], [1, 0]],
  I: [[0.5, 0], [0.5, 1]],
  L: [[0, 1], [0, 0], [1, 0]],
  N: [[0, 0], [0, 1], [1, 0], [1, 1]],
  O: [[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]],
  R: [[0, 0], [0, 1], [1, 1], [1, 0.5], [0, 0.5], [1, 0]],
  S: [[1, 1], [0, 1], [0, 0.5], [1, 0.5], [1, 0], [0, 0]],
  U: [[0, 1], [0, 0], [1, 0], [1, 1]],
  W: [[0, 1], [0.25, 0], [0.5, 0.6], [0.75, 0], [1, 1]],
};

/** Raw operators that stroke `word` at (x, y), letters `size` tall: one path a letter. */
function strokeWord(word, x, y, size) {
  const ops = [setLineWidth(1.2)];
  let at = x;
  for (const ch of word) {
    const g = GLYPH[ch];
    if (g) {
      ops.push(moveTo(at + g[0][0] * size * 0.7, y + g[0][1] * size));
      for (const [gx, gy] of g.slice(1)) ops.push(lineTo(at + gx * size * 0.7, y + gy * size));
      ops.push(stroke());
    }
    at += size * 0.95;
  }
  return ops;
}

// ── One sheet ─────────────────────────────────────────────────────────────

/**
 * Draw one sheet onto a new page of `doc`: drawing lines, notes (some as
 * text, some as strokes) and the title block down the right-hand side.
 * `rotate`: store the page portrait with /Rotate 90, drawn so it shows as
 * this same landscape sheet (true or 90; 180 stores it upside down, 270
 * portrait the other way).
 */
function drawSheet(doc, fonts, o) {
  const [W, H] = o.size || SIZES.arch;
  const rot = o.rotate === true ? 90 : (Number(o.rotate) || 0);
  const page = rot === 90 || rot === 270 ? doc.addPage([H, W]) : doc.addPage([W, H]);
  if (rot) {
    page.setRotation(degrees(rot));
    const m = rot === 90 ? [0, 1, -1, 0, H, 0] : rot === 180 ? [-1, 0, 0, -1, W, H] : [0, -1, 1, 0, 0, W];
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...m));
  }
  const k = W / SIZES.arch[0];           // everything scales with the sheet
  const text = (s, x, y, size, bold) => page.drawText(s, { x, y, size: size * Math.max(0.55, k), font: bold ? fonts.bold : fonts.regular, color: rgb(0, 0, 0) });
  const line = (x1, y1, x2, y2, t = 1) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: t, color: rgb(0, 0, 0) });

  // Border and the title block's edge.
  const m = 36 * k;
  const tb = W * 0.83;
  line(m, m, W - m, m, 2); line(W - m, m, W - m, H - m, 2); line(W - m, H - m, m, H - m, 2); line(m, H - m, m, m, 2);
  line(tb, m, tb, H - m, 2);

  // The drawing: a field outline and grid of lines (paths), and notes.
  if (!o.bare) {
    for (let i = 0; i < (o.gridLines || 60); i++) {
      const gx = m + 80 * k + i * ((tb - m - 160 * k) / (o.gridLines || 60));
      line(gx, H * 0.2, gx + 30 * k, H * 0.75, 0.5);
    }
    line(m + 80 * k, H * 0.2, tb - 80 * k, H * 0.2); line(m + 80 * k, H * 0.75, tb - 80 * k, H * 0.75);
    // A hatched area (a paved surface): short slanted strokes, as a real
    // sheet paints thousands of, so the sheet reads as a drawing by its
    // counts (doc-text's DRAWING_MIN_STROKES) as a real one does.
    const hatch = o.hatch == null ? 1200 : o.hatch;
    if (hatch > 0) {
      const ops = [pushGraphicsState(), setLineWidth(0.3)];
      const cols = 60, step = 7 * k, hx = m + 120 * k, hy = H * 0.3;
      for (let i = 0; i < hatch; i++) {
        const x = hx + (i % cols) * step, y = hy + Math.floor(i / cols) * step;
        ops.push(moveTo(x, y), lineTo(x + 5 * k, y + 5 * k));
      }
      ops.push(stroke(), popGraphicsState());
      page.pushOperators(...ops);
    }
  }
  const nx = m + 60 * k;
  let ny = H - m - 60 * k;
  if (o.notes) {
    text('GENERAL NOTES:', nx, ny, 14, true);
    ny -= 24 * k;
    for (const n of o.notes) { text(n, nx, ny, 10); ny -= 16 * k; }
  }
  if (o.stroked) {
    let sy = H * 0.15;
    for (const w of o.stroked) {
      for (let r = 0; r < (o.strokeRepeat || 4); r++) {
        page.pushOperators(...strokeWord(w, nx + r * 260 * k, sy, 12 * k));
      }
      sy -= 22 * k;
    }
  }
  if (o.cover) {
    text(o.project, m + 200 * k, H * 0.62, 40, true);
    text('EXAMPLE SCHOOL DISTRICT', m + 200 * k, H * 0.56, 24);
    text('INDEX OF DRAWINGS', m + 200 * k, H * 0.45, 16, true);
    let iy = H * 0.45 - 26 * k;
    for (const [no, t] of o.index || []) { text(`${no}    ${t}`, m + 200 * k, iy, 12); iy -= 18 * k; }
  }

  // The title block, top to bottom.
  const x0 = tb + 14 * k;
  let y = H - m - 40 * k;
  text(CONTACTS.firm, x0, y, 14, true); y -= 20 * k;
  text('100 EXAMPLE AVENUE, SAMPLE CITY, PA 15000', x0, y, 9); y -= 14 * k;
  if (o.contacts !== false) {
    text(`Phone: ${CONTACTS.phones[0]}`, x0, y, 9); y -= 14 * k;
    text(CONTACTS.emails[0], x0, y, 9); y -= 14 * k;
    text(`Tel. ${CONTACTS.phones[1]}   ${CONTACTS.emails[1]}`, x0, y, 9); y -= 22 * k;
    text(CONTACTS.name, x0, y, 10, true); y -= 14 * k;
    text(`${CONTACTS.licenses[0]}   survey by ${CONTACTS.licenses[1]}`, x0, y, 9); y -= 14 * k;
    text(`mobile ${CONTACTS.phones[2]}`, x0, y, 9); y -= 26 * k;
  }
  line(tb, y + 10 * k, W - m, y + 10 * k);
  // Revisions: a column each for mark, date and what.
  text('NO.', x0, y, 8, true); text('DATE', x0 + 40 * k, y, 8, true); text('DESCRIPTION', x0 + 130 * k, y, 8, true); y -= 14 * k;
  for (const [mark, date, what] of o.revisions || REVISIONS) {
    text(mark, x0, y, 9); text(date, x0 + 40 * k, y, 9); text(what, x0 + 130 * k, y, 9); y -= 14 * k;
  }
  y -= 20 * k;
  line(tb, y + 10 * k, W - m, y + 10 * k);
  text('PROJECT', x0, y, 8, true); y -= 26 * k;
  for (const part of splitTitle(o.project, 22)) { text(part, x0, y, 18, true); y -= 24 * k; }
  text('EXAMPLE SCHOOL DISTRICT', x0, y, 10); y -= 30 * k;
  line(tb, y + 10 * k, W - m, y + 10 * k);
  text('SHEET TITLE', x0, y, 8, true); y -= 22 * k;
  for (const part of splitTitle(o.title, 26)) { text(part, x0, y, 14, true); y -= 20 * k; }
  y -= 16 * k;
  text(`DATE: ${o.date || SHEET_DATE}`, x0, y, 9); y -= 14 * k;
  text('SCALE: 1" = 30\'', x0, y, 9);
  line(tb, m + 120 * k, W - m, m + 120 * k);
  text('SHEET NO.', x0, m + 100 * k, 8, true);
  text(o.number, x0 + 20 * k, m + 40 * k, 36, true);

  if (rot) page.pushOperators(popGraphicsState());
  return page;
}

/** A title in lines of about `n` characters, at word breaks. */
function splitTitle(s, n) {
  const out = [];
  let cur = '';
  for (const w of String(s).split(/\s+/)) {
    if (cur && (cur + ' ' + w).length > n) { out.push(cur); cur = w; } else cur = cur ? cur + ' ' + w : w;
  }
  if (cur) out.push(cur);
  return out;
}

const NOTES = [
  '1. ALL WORK SHALL CONFORM TO THE CONTRACT DOCUMENTS AND APPLICABLE CODES.',
  '2. CONTRACTOR SHALL VERIFY ALL EXISTING CONDITIONS BEFORE STARTING WORK.',
  '3. SYNTHETIC TURF SYSTEM SHALL BE INSTALLED PER MANUFACTURER REQUIREMENTS.',
  '4. PROVIDE 6 IN. AGGREGATE BASE COURSE UNDER ALL PAVED SURFACES.',
];

async function newDoc() {
  const doc = await PDFDocument.create();
  doc.setCreator('make-plan-fixtures');
  doc.setProducer('make-plan-fixtures');
  const fonts = { regular: await doc.embedFont(StandardFonts.Helvetica), bold: await doc.embedFont(StandardFonts.HelveticaBold) };
  return { doc, fonts };
}

async function oneSheet(o) {
  const { doc, fonts } = await newDoc();
  drawSheet(doc, fonts, o);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

// ── A picture, for the scan ───────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A grey PNG with lines on it (a scanned drawing, as far as any reader can tell). */
function scanPng(w = 720, h = 480) {
  const raw = Buffer.alloc((w + 1) * h, 255);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0;   // filter: none
    for (let x = 0; x < w; x++) {
      const ink = (x % 60 === 0) || (y % 45 === 0) || (Math.abs(x - y * 1.5) < 2) || (x > w * 0.83 && y % 12 < 2);
      raw[y * (w + 1) + 1 + x] = ink ? 30 : 235;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * A baseline JPEG of one flat mid-grey, w × h pixels: every 8 × 8 block is the
 * same (no difference from the last, no detail), so each is two bits and a
 * 10,800 × 7,200 picture — a 36 × 24 in sheet scanned at 300 ppi grey — is
 * about 300 KB, made in a moment. Unpacked it is what a real scan is: 78
 * million pixels.
 */
function flatJpeg(w, h) {
  const seg = (marker, body) => {
    const head = Buffer.alloc(4);
    head.writeUInt16BE(marker, 0); head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([head, body]);
  };
  const oneCode = Buffer.alloc(16); oneCode[0] = 1;           // one Huffman code, one bit long
  const blocks = Math.ceil(w / 8) * Math.ceil(h / 8);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    seg(0xffdb, Buffer.concat([Buffer.from([0x00]), Buffer.alloc(64, 1)])),                  // quantisation: all 1
    seg(0xffc0, Buffer.from([8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0])),           // one grey component
    seg(0xffc4, Buffer.concat([Buffer.from([0x00]), oneCode, Buffer.from([0x00])])),          // DC: "no change"
    seg(0xffc4, Buffer.concat([Buffer.from([0x10]), oneCode, Buffer.from([0x00])])),          // AC: "end of block"
    seg(0xffda, Buffer.from([1, 1, 0x00, 0, 63, 0])),
    Buffer.alloc(Math.ceil(blocks * 2 / 8)),                                                // two 0 bits a block
    Buffer.from([0xff, 0xd9]),
  ]);
}

/**
 * A 36 × 24 in sheet that is one 300 ppi grey scan (flatJpeg, 10,800 × 7,200
 * pixels) — with ocrText, the words a scanner's own reader lays invisibly
 * (text render mode 3) over the picture.
 */
async function bigScanPdf({ ocrText = null } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage(SIZES.arch);
  const img = await doc.embedJpg(flatJpeg(10800, 7200));
  page.drawImage(img, { x: 0, y: 0, width: SIZES.arch[0], height: SIZES.arch[1] });
  if (ocrText) {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.pushOperators(PDFLib.setTextRenderingMode(PDFLib.TextRenderingMode.Invisible));
    String(ocrText).split('\n').forEach((line, i) => page.drawText(line, { x: 72, y: SIZES.arch[1] - 72 - i * 14, size: 10, font }));
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

// ── A zip (stored, no compression) ────────────────────────────────────────

function zipOf(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of files) {
    const n = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x5a21, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, n, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0x5a21, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ── Everything ────────────────────────────────────────────────────────────

/**
 * Make every fixture into `dir` (a new temporary folder when not given).
 * → { dir, threeProject: [path], rotated, tabloid, sheet30x42, letter,
 *     bigText, scan, multiPage, zip, expected, contacts, stroked, cleanup }.
 */
async function makePlanFixtures({ dir } = {}) {
  const out = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'plan-fixtures-'));
  fs.mkdirSync(out, { recursive: true });
  const write = (name, buf) => { const p = path.join(out, name); fs.writeFileSync(p, buf); return p; };
  const expected = {};

  const threeProject = [];
  let n = 0;
  for (const [pi, pj] of PROJECTS.entries()) {
    for (const [si, [number, title]] of pj.sheets.entries()) {
      n++;
      const cover = si === 0;
      const name = `${String(n).padStart(2, '0')}-${['north', 'east', 'west'][pi]}-${number}.pdf`;
      const buf = await oneSheet({
        number, title, project: pj.project, cover, index: cover ? pj.sheets : null,
        notes: NOTES, stroked: STROKED,
      });
      threeProject.push(write(name, buf));
      expected[name] = { number, title, project: pj.project, cover, revision: '2', revisionDate: '12/01/2026' };
    }
  }

  const rotated = write('rotated-C-301.pdf', await oneSheet({
    number: 'C-301', title: 'GRADING PLAN', project: PROJECTS[0].project, notes: NOTES, stroked: STROKED, rotate: true,
  }));
  expected['rotated-C-301.pdf'] = { number: 'C-301', title: 'GRADING PLAN', project: PROJECTS[0].project, revision: '2' };

  const tabloid = write('tabloid-A-101.pdf', await oneSheet({
    size: SIZES.tabloid, number: 'A-101', title: 'FIELD HOUSE FLOOR PLAN', project: PROJECTS[0].project,
    notes: NOTES.slice(0, 2), stroked: STROKED, strokeRepeat: 20, gridLines: 120,
  }));
  expected['tabloid-A-101.pdf'] = { number: 'A-101', title: 'FIELD HOUSE FLOOR PLAN', project: PROJECTS[0].project, revision: '2' };

  const sheet30x42 = write('e1-C-401.pdf', await oneSheet({
    size: SIZES.e1, number: 'C-401', title: 'UTILITY PLAN', project: PROJECTS[0].project, notes: NOTES, stroked: STROKED,
  }));
  expected['e1-C-401.pdf'] = { number: 'C-401', title: 'UTILITY PLAN', project: PROJECTS[0].project, revision: '2' };

  let letter, bigText, scan, multiPage;
  // A letter-size text document.
  {
    const { doc, fonts } = await newDoc();
    for (let p = 0; p < 2; p++) {
      const page = doc.addPage(SIZES.letter);
      let y = 740;
      page.drawText(`Example Specification, Section 32 18 13, page ${p + 1}`, { x: 54, y, size: 14, font: fonts.bold });
      y -= 28;
      for (let i = 0; i < 40; i++) {
        page.drawText(`Part ${i + 1}. The synthetic turf system shall be installed over a prepared aggregate base as specified.`, { x: 54, y, size: 9, font: fonts.regular });
        y -= 16;
      }
    }
    expected['letter-spec.pdf'] = { drawing: false };
    letter = write('letter-spec.pdf', Buffer.from(await doc.save({ useObjectStreams: false })));
  }

  // A big page that is a text document (a schedule poster): no drawing.
  {
    const { doc, fonts } = await newDoc();
    const page = doc.addPage([24 * IN, 36 * IN]);
    let y = 36 * IN - 72;
    page.drawText('PROJECT SCHEDULE AND SPECIFICATIONS SUMMARY', { x: 72, y, size: 28, font: fonts.bold });
    y -= 40;
    for (let i = 0; i < 150; i++) {
      page.drawText(`${i + 1}. Submittal ${i + 1}: product data, samples and shop drawings for the synthetic turf system are due before installation of the base course and drainage layer begins.`, { x: 72, y, size: 9, font: fonts.regular });
      y -= 15;
    }
    expected['bigtext-schedule.pdf'] = { drawing: false };
    bigText = write('bigtext-schedule.pdf', Buffer.from(await doc.save({ useObjectStreams: false })));
  }

  // A scan: one picture over the whole sheet, no text at all.
  {
    const { doc } = await newDoc();
    const png = await doc.embedPng(scanPng());
    const [W, H] = SIZES.arch;
    const page = doc.addPage([W, H]);
    page.drawImage(png, { x: 0, y: 0, width: W, height: H });
    expected['scan-sheet.pdf'] = { scan: true };
    scan = write('scan-sheet.pdf', Buffer.from(await doc.save({ useObjectStreams: false })));
  }

  // One PDF of three sheets.
  {
    const { doc, fonts } = await newDoc();
    for (const [number, title] of [['S-101', 'FOUNDATION PLAN'], ['S-102', 'FRAMING PLAN'], ['S-501', 'STRUCTURAL DETAILS']]) {
      drawSheet(doc, fonts, { number, title, project: PROJECTS[0].project, notes: NOTES, stroked: STROKED });
    }
    multiPage = write('multi-page-set.pdf', Buffer.from(await doc.save({ useObjectStreams: false })));
  }

  const zip = write('three-projects.zip', zipOf(threeProject.map(p => ({ name: `sheets/${path.basename(p)}`, data: fs.readFileSync(p) }))));

  return {
    dir: out, threeProject, rotated, tabloid, sheet30x42, letter, bigText, scan, multiPage, zip,
    expected, contacts: CONTACTS, stroked: STROKED, projects: PROJECTS.map(p => p.project),
    cleanup: () => { if (!dir) fs.rmSync(out, { recursive: true, force: true }); },
  };
}

// ── Scans for the renderer: CCITT G4 and JBIG2 written here ───────────────
// The T.4 / T.6 code tables (white and black run lengths, make-up codes,
// the extended make-up codes both colours share, the 2-D mode codes). The
// encoder below writes the same bytes libtiff's Group 4 encoder does.
const G4_WHITE = ['00110101', '000111', '0111', '1000', '1011', '1100', '1110', '1111', '10011', '10100', '00111', '01000', '001000', '000011',
  '110100', '110101', '101010', '101011', '0100111', '0001100', '0001000', '0010111', '0000011', '0000100', '0101000', '0101011', '0010011',
  '0100100', '0011000', '00000010', '00000011', '00011010', '00011011', '00010010', '00010011', '00010100', '00010101', '00010110', '00010111',
  '00101000', '00101001', '00101010', '00101011', '00101100', '00101101', '00000100', '00000101', '00001010', '00001011', '01010010', '01010011',
  '01010100', '01010101', '00100100', '00100101', '01011000', '01011001', '01011010', '01011011', '01001010', '01001011', '00110010', '00110011',
  '00110100'];
const G4_BLACK = ['0000110111', '010', '11', '10', '011', '0011', '0010', '00011', '000101', '000100', '0000100', '0000101', '0000111', '00000100',
  '00000111', '000011000', '0000010111', '0000011000', '0000001000', '00001100111', '00001101000', '00001101100', '00000110111', '00000101000',
  '00000010111', '00000011000', '000011001010', '000011001011', '000011001100', '000011001101', '000001101000', '000001101001', '000001101010',
  '000001101011', '000011010010', '000011010011', '000011010100', '000011010101', '000011010110', '000011010111', '000001101100', '000001101101',
  '000011011010', '000011011011', '000001010100', '000001010101', '000001010110', '000001010111', '000001100100', '000001100101', '000001010010',
  '000001010011', '000000100100', '000000110111', '000000111000', '000000100111', '000000101000', '000001011000', '000001011001', '000000101011',
  '000000101100', '000001011010', '000001100110', '000001100111'];
const G4_WHITE_MAKEUP = ['11011', '10010', '010111', '0110111', '00110110', '00110111', '01100100', '01100101', '01101000', '01100111', '011001100',
  '011001101', '011010010', '011010011', '011010100', '011010101', '011010110', '011010111', '011011000', '011011001', '011011010', '011011011',
  '010011000', '010011001', '010011010', '011000', '010011011'];
const G4_BLACK_MAKEUP = ['0000001111', '000011001000', '000011001001', '000001011011', '000000110011', '000000110100', '000000110101', '0000001101100',
  '0000001101101', '0000001001010', '0000001001011', '0000001001100', '0000001001101', '0000001110010', '0000001110011', '0000001110100',
  '0000001110101', '0000001110110', '0000001110111', '0000001010010', '0000001010011', '0000001010100', '0000001010101', '0000001011010',
  '0000001011011', '0000001100100', '0000001100101'];
const G4_EXT_MAKEUP = ['00000001000', '00000001100', '00000001101', '000000010010', '000000010011', '000000010100', '000000010101', '000000010110',
  '000000010111', '000000011100', '000000011101', '000000011110', '000000011111'];
const G4_V = { 0: '1', 1: '011', 2: '000011', 3: '0000011', '-1': '010', '-2': '000010', '-3': '0000010' };

class BitOut {
  constructor() { this.buf = Buffer.alloc(1 << 16); this.len = 0; this.cur = 0; this.n = 0; }
  byte(b) {
    if (this.len === this.buf.length) { const nb = Buffer.alloc(this.buf.length * 2); this.buf.copy(nb); this.buf = nb; }
    this.buf[this.len++] = b;
  }
  put(code) {
    for (let i = 0; i < code.length; i++) {
      this.cur = (this.cur << 1) | (code.charCodeAt(i) === 49 ? 1 : 0);
      if (++this.n === 8) { this.byte(this.cur); this.cur = 0; this.n = 0; }
    }
  }
  done() { if (this.n) { this.byte((this.cur << (8 - this.n)) & 255); this.cur = 0; this.n = 0; } return Buffer.from(this.buf.subarray(0, this.len)); }
}

function g4Run(out, black, n) {
  const term = black ? G4_BLACK : G4_WHITE, makeup = black ? G4_BLACK_MAKEUP : G4_WHITE_MAKEUP;
  while (n >= 2560) { out.put(G4_EXT_MAKEUP[12]); n -= 2560; }
  if (n >= 64) { const k = Math.floor(n / 64); out.put(k <= 27 ? makeup[k - 1] : G4_EXT_MAKEUP[k - 28]); n -= k * 64; }
  out.put(term[n]);
}

function changesOf(line, w) {
  const out = [];
  let prev = 0;
  for (let x = 0; x < w; x++) { const v = line[x]; if (v !== prev) { out.push(x); prev = v; } }
  return out;
}

/**
 * CCITT Group 4 (T.6) coding of a w × h bitmap (bits[y * w + x] = 1 for
 * black), ending with EOFB: for /CCITTFaxDecode with /K -1, and for a JBIG2
 * generic region with MMR.
 */
function ccittG4(bits, w, h) {
  const out = new BitOut();
  let ref = new Uint8Array(w), refCh = [];
  for (let y = 0; y < h; y++) {
    const cur = bits.subarray(y * w, y * w + w);
    const ch = changesOf(cur, w);
    let a0 = -1, color = 0, ia = 0, ib = 0;
    for (;;) {
      while (ia < ch.length && ch[ia] <= a0) ia++;
      const a1 = ia < ch.length ? ch[ia] : w;
      while (ib < refCh.length && refCh[ib] <= a0) ib++;
      let k = ib;
      while (k < refCh.length && ref[refCh[k]] === color) k++;
      const b1 = k < refCh.length ? refCh[k] : w;
      const b2 = k + 1 < refCh.length ? refCh[k + 1] : w;
      if (b2 < a1) { out.put('0001'); a0 = b2; }                                  // pass
      else if (Math.abs(a1 - b1) <= 3) { out.put(G4_V[a1 - b1]); a0 = a1; color ^= 1; }   // vertical
      else {                                                                      // horizontal
        const a2 = ia + 1 < ch.length ? ch[ia + 1] : w;
        out.put('001'); g4Run(out, color, a1 - Math.max(0, a0)); g4Run(out, color ^ 1, a2 - a1);
        a0 = a2;
      }
      if (a0 >= w) break;
    }
    ref = cur; refCh = ch;
  }
  out.put('000000000001'); out.put('000000000001');
  return out.done();
}

/** A JBIG2 page as embedded in a PDF (no file header): page information, one immediate lossless generic region (MMR), end of page. */
function jbig2Page(bits, w, h, { data = null } = {}) {
  const seg = (num, type, body) => {
    const head = Buffer.alloc(11);
    head.writeUInt32BE(num, 0); head[4] = type; head[5] = 0; head[6] = 1; head.writeUInt32BE(body.length, 7);
    return Buffer.concat([head, body]);
  };
  const info = Buffer.alloc(19);
  info.writeUInt32BE(w, 0); info.writeUInt32BE(h, 4);
  const region = Buffer.alloc(18);
  region.writeUInt32BE(w, 0); region.writeUInt32BE(h, 4); region[16] = 0; region[17] = 0x01;   // OR; MMR
  return Buffer.concat([seg(0, 48, info), seg(1, 39, Buffer.concat([region, data || ccittG4(bits, w, h)])), seg(2, 49, Buffer.alloc(0))]);
}

// A blocky letter: strokes chosen from the character, 5 × 7 cells.
function letterCells(ch) {
  const c = ch.charCodeAt(0);
  const cells = [];
  for (let y = 0; y < 7; y++) { cells.push([0, y]); if (c & 1) cells.push([4, y]); }
  for (let x = 0; x < 5; x++) { cells.push([x, 0]); if (c & 2) cells.push([x, 3]); if (c & 4) cells.push([x, 6]); }
  if (c & 8) for (let y = 0; y < 7; y++) cells.push([2, y]);
  return cells;
}

/**
 * A scanned 36 × 24 (or wIn × hIn) sheet as a bitmap at `ppi`: border, title
 * block, a field drawn in lines, and notes in blocky letters. → { bits, w, h,
 * words: [{ text, x, y, w, h }] (inches, top-left origin) }.
 */
function scanSheetBits(wIn, hIn, ppi, { notes = 60 } = {}) {
  const w = Math.round(wIn * ppi), h = Math.round(hIn * ppi);
  const bits = new Uint8Array(w * h);
  const rect = (x0, y0, x1, y1) => {
    x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0)); x1 = Math.min(w, Math.round(x1)); y1 = Math.min(h, Math.round(y1));
    for (let y = y0; y < y1; y++) bits.fill(1, y * w + x0, y * w + x1);
  };
  const t = Math.max(2, Math.round(ppi / 70));
  const m = 0.5 * ppi, tb = wIn * 0.83 * ppi;
  rect(m, m, w - m, m + t); rect(m, h - m - t, w - m, h - m); rect(m, m, m + t, h - m); rect(w - m - t, m, w - m, h - m); rect(tb, m, tb + t, h - m);
  // The field: a rectangle and slanted lines.
  rect(2 * ppi, 9 * ppi, tb - 2 * ppi, 9 * ppi + t); rect(2 * ppi, 20 * ppi * hIn / 24, tb - 2 * ppi, 20 * ppi * hIn / 24 + t);
  for (let i = 0; i < 40; i++) {
    const x0 = 2.5 * ppi + i * ((tb - 5 * ppi) / 40);
    for (let y = 9 * ppi; y < 20 * ppi * hIn / 24; y += 1) rect(x0 + (y - 9 * ppi) * 0.3, y, x0 + (y - 9 * ppi) * 0.3 + t, y + 1);
  }
  const words = [];
  const cell = Math.max(1, Math.round(0.016 * ppi));           // 0.11" capitals
  const word = (text, xIn, yIn) => {
    let x = xIn * ppi;
    const y = yIn * ppi;
    for (const ch of text) {
      for (const [cx, cy] of letterCells(ch)) rect(x + cx * cell, y + cy * cell, x + (cx + 1) * cell, y + (cy + 1) * cell);
      x += 6.5 * cell;
    }
    words.push({ text, x: xIn, y: yIn, w: (x - xIn * ppi) / ppi, h: (7 * cell) / ppi });
    return x / ppi;
  };
  const line = (text, xIn, yIn) => { let x = xIn; for (const wd of text.split(' ')) x = word(wd, x, yIn) + 6.5 * cell / ppi; };
  line('GENERAL NOTES', 1, 1);
  const NOTE = 'CONTRACTOR SHALL VERIFY ALL EXISTING CONDITIONS BEFORE STARTING WORK AND REPORT ANY CONFLICT';
  for (let i = 0; i < notes; i++) line(`${i + 1} ${NOTE.split(' ').slice(0, 6 + (i % 8)).join(' ')}`, 1 + Math.floor(i / 30) * 9, 1.4 + (i % 30) * 0.25);
  line('SHEET NO', wIn * 0.83 + 0.3, hIn - 2.2);
  line('C-201', wIn * 0.83 + 0.6, hIn - 1.6);
  line('GRADING PLAN', wIn * 0.83 + 0.3, hIn - 4);
  return { bits, w, h, words };
}

// ── PDFs written by hand (for what pdf-lib does not write) ────────────────
const md5 = b => crypto.createHash('md5').update(b).digest();
function rc4(key, data) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i++) S[i] = i;
  for (let i = 0, j = 0; i < 256; i++) { j = (j + S[i] + key[i % key.length]) & 255; const t = S[i]; S[i] = S[j]; S[j] = t; }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255; j = (j + S[i]) & 255;
    const t = S[i]; S[i] = S[j]; S[j] = t;
    out[n] = data[n] ^ S[(S[i] + S[j]) & 255];
  }
  return out;
}
const PDF_PAD = Buffer.from('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A', 'hex');
const padPw = s => Buffer.concat([Buffer.from(String(s || ''), 'latin1'), PDF_PAD]).subarray(0, 32);
const xorKey = (k, i) => Buffer.from(k.map(b => b ^ i));

/** The standard security handler, revision 3 (RC4, 128-bit): { O, U, P, key }. */
function standardSecurity({ owner, user = '', id, P = -3904 }) {
  let k = md5(padPw(owner || user));
  for (let i = 0; i < 50; i++) k = md5(k);
  k = k.subarray(0, 16);
  let O = rc4(k, padPw(user));
  for (let i = 1; i <= 19; i++) O = rc4(xorKey(k, i), O);
  const p = Buffer.alloc(4); p.writeInt32LE(P);
  let h = md5(Buffer.concat([padPw(user), O, p, id]));
  for (let i = 0; i < 50; i++) h = md5(h.subarray(0, 16));
  const key = h.subarray(0, 16);
  let u = rc4(key, md5(Buffer.concat([PDF_PAD, id])));
  for (let i = 1; i <= 19; i++) u = rc4(xorKey(key, i), u);
  return { O, U: Buffer.concat([u, Buffer.alloc(16)]), P, key };
}

/**
 * A PDF from objects [{ dict: '/Type /Page …', stream?: Buffer }] numbered
 * from 1 (1 is the catalog); with `encrypt: { owner, user }` its streams are
 * encrypted (the dictionaries here hold no strings).
 */
function handPdf(objects, { encrypt = null } = {}) {
  const id = md5(Buffer.from(`make-plan-fixtures ${objects.length} ${encrypt ? 'locked' : 'open'}`));
  const sec = encrypt ? standardSecurity({ owner: encrypt.owner, user: encrypt.user || '', id }) : null;
  const parts = [Buffer.from('%PDF-1.6\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets = [];
  let at = parts[0].length;
  const add = b => { parts.push(b); at += b.length; };
  const all = objects.slice();
  if (sec) all.push({ dict: `/Filter /Standard /V 2 /R 3 /Length 128 /P ${sec.P} /O <${sec.O.toString('hex')}> /U <${sec.U.toString('hex')}>`, plain: true });
  all.forEach((o, i) => {
    const num = i + 1;
    offsets.push(at);
    if (o.stream) {
      let data = o.stream;
      if (sec && !o.plain) {
        const ok = md5(Buffer.concat([sec.key, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0])])).subarray(0, 16);
        data = rc4(ok, data);
      }
      add(Buffer.from(`${num} 0 obj\n<< ${o.dict} /Length ${data.length} >>\nstream\n`, 'latin1'));
      add(data);
      add(Buffer.from('\nendstream\nendobj\n', 'latin1'));
    } else {
      add(Buffer.from(`${num} 0 obj\n<< ${o.dict} >>\nendobj\n`, 'latin1'));
    }
  });
  const xref = at;
  let x = `xref\n0 ${all.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) x += `${String(off).padStart(10, '0')} 00000 n \n`;
  const hex = id.toString('hex');
  x += `trailer\n<< /Size ${all.length + 1} /Root 1 0 R${sec ? ` /Encrypt ${all.length} 0 R` : ''} /ID [<${hex}> <${hex}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  add(Buffer.from(x, 'latin1'));
  return Buffer.concat(parts);
}

/** A content stream of plain text lines (Helvetica as /F1) and a few lines: [{ text, x, y, size }] in points. */
function textOps(lines, { invisible = false } = {}) {
  const esc = s => String(s).replace(/[\\()]/g, m => `\\${m}`);
  let ops = '';
  for (const l of lines) ops += `BT ${invisible ? '3 Tr ' : ''}/F1 ${l.size || 10} Tf ${l.x} ${l.y} Td (${esc(l.text)}) Tj ET\n`;
  return ops;
}

/** One page that is a single bitmap image (G4, JBIG2 or JPX) over the whole sheet, optionally with invisible text over its words. */
function imagePagePdf({ wPt, hPt, image, ocr = null, rotate = false }) {
  // rotate: stored portrait with /Rotate 90, the picture turned by the page's
  // drawing (as scanners that feed sheets short side first store them).
  let ops = `q ${wPt} 0 0 ${hPt} 0 0 cm /Im1 Do Q\n` + (ocr ? textOps(ocr, { invisible: true }) : '');
  if (rotate) ops = `q 0 1 -1 0 ${hPt} 0 cm\n${ops}Q\n`;
  const box = rotate ? `/MediaBox [0 0 ${hPt} ${wPt}] /Rotate 90` : `/MediaBox [0 0 ${wPt} ${hPt}]`;
  return handPdf([
    { dict: '/Type /Catalog /Pages 2 0 R' },
    { dict: `/Type /Pages /Kids [3 0 R] /Count 1` },
    { dict: `/Type /Page /Parent 2 0 R ${box} /Resources << /XObject << /Im1 5 0 R >> /Font << /F1 6 0 R >> >> /Contents 4 0 R` },
    { dict: '', stream: Buffer.from(ops, 'latin1') },
    { dict: image.dict, stream: image.data },
    { dict: '/Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding' },
  ]);
}

const g4Image = s => ({ dict: `/Type /XObject /Subtype /Image /Width ${s.w} /Height ${s.h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode /DecodeParms << /K -1 /Columns ${s.w} /Rows ${s.h} >>`, data: ccittG4(s.bits, s.w, s.h) });
const jbig2Image = (s, data) => ({ dict: `/Type /XObject /Subtype /Image /Width ${s.w} /Height ${s.h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /JBIG2Decode`, data: jbig2Page(s.bits, s.w, s.h, { data }) });

/**
 * A JPEG 2000 codestream of a grey picture, made by Python's Pillow (OpenJPEG)
 * when this machine has it: nothing in Node writes JPEG 2000. → Buffer or null.
 */
function jpxOf(grey, w, h) {
  const script = [
    'import sys, io',
    'from PIL import Image',
    'w, h = int(sys.argv[1]), int(sys.argv[2])',
    'img = Image.frombytes("L", (w, h), sys.stdin.buffer.read())',
    'buf = io.BytesIO()',
    'img.save(buf, "JPEG2000", no_jp2=True, irreversible=True, quality_mode="rates", quality_layers=[20])',
    'sys.stdout.buffer.write(buf.getvalue())',
  ].join('\n');
  try {
    const r = childProcess.spawnSync('python3', ['-I', '-c', script, String(w), String(h)], { input: grey, maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
    if (r.status !== 0 || !r.stdout || r.stdout.length < 100) return null;
    return r.stdout;
  } catch (_) { return null; }
}

/** An RGB PNG of a blocky colour "aerial photo", w × h: no two blocks alike, hard to compress. */
function photoPng(w, h, block = 3) {
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const bw = Math.ceil(w / block), bh = Math.ceil(h / block);
  const blocks = new Uint8Array(bw * bh * 3);
  for (let i = 0; i < blocks.length; i += 3) {
    const g = 60 + rnd() * 120;
    blocks[i] = Math.min(255, g * (0.6 + rnd() * 0.5)); blocks[i + 1] = Math.min(255, g * (0.8 + rnd() * 0.5)); blocks[i + 2] = Math.min(255, g * (0.5 + rnd() * 0.4));
  }
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const b = ((Math.floor(y / block) * bw) + Math.floor(x / block)) * 3;
      raw[row + 1 + x * 3] = blocks[b]; raw[row + 2 + x * 3] = blocks[b + 1]; raw[row + 3 + x * 3] = blocks[b + 2];
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * The renderer's fixtures, into `dir` (a new temporary folder when not given):
 *   g4Scan      a 36 × 24 sheet scanned black and white at 200 ppi, CCITT G4
 *   g4Scan300   the same at 300 ppi (10,800 × 7,200): the memory check
 *   jbig2Scan   the same at 150 ppi as JBIG2 (generic region, MMR)
 *   jpxScan     a grey 100 ppi scan as JPEG 2000 — null where Python's Pillow
 *               (the only JPEG 2000 writer here) is missing; jpxMissing says why
 *   ocrScan     the G4 scan with a scanner's invisible text (render mode 3) over its words
 *   rotatedScan the G4 scan stored portrait (/Rotate 90, the picture turned by the page)
 *   mixedScan   the G4 scan with a small JPEG logo on it (the scan decides how pictures are decoded)
 *   badScan     a JBIG2 scan whose data is damaged (pdf.js draws what it can of it)
 *   blank       a 36 × 24 page with nothing on it
 *   rotated90 / rotated180 / rotated270   the plain sheet stored turned (/Rotate)
 *   plain       the plain 36 × 24 sheet; tabloid (11 × 17) and sheet30x42 (stored 42 × 30)
 *   dense       a notes-only 36 × 24 sheet, lines crossing both middles
 *   photo       a 36 × 24 sheet that is one colour aerial photo (hard to compress)
 *   ownerLocked a sheet with an owner password only (opens without one)
 *   userLocked  a sheet that needs a password to open
 *   shared      two sheets whose font and picture are shared by the page tree
 *   scanWords   the words drawn on the scans: [{ text, x, y, w, h }] (inches);
 *               scanWords300 those of the 300 ppi scan (more notes)
 *   cleanup()
 */
async function makeRenderFixtures({ dir } = {}) {
  const out = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'plan-render-fixtures-'));
  fs.mkdirSync(out, { recursive: true });
  const write = (name, buf) => { const p = path.join(out, name); fs.writeFileSync(p, buf); return p; };
  const [W, H] = SIZES.arch;
  const fx = { dir: out };

  const s200 = scanSheetBits(36, 24, 200);
  fx.scanWords = s200.words;
  fx.g4Scan = write('scan-g4-200.pdf', imagePagePdf({ wPt: W, hPt: H, image: g4Image(s200) }));
  fx.rotatedScan = write('scan-g4-rotated.pdf', imagePagePdf({ wPt: W, hPt: H, image: g4Image(s200), rotate: true }));
  {
    const logo = g4Image(s200);
    fx.mixedScan = write('scan-g4-with-logo.pdf', handPdf([
      { dict: '/Type /Catalog /Pages 2 0 R' },
      { dict: '/Type /Pages /Kids [3 0 R] /Count 1' },
      { dict: `/Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im1 5 0 R /Im2 6 0 R >> >> /Contents 4 0 R` },
      { dict: '', stream: Buffer.from(`q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q q 216 0 0 108 2300 1580 cm /Im2 Do Q\n`, 'latin1') },
      { dict: logo.dict, stream: logo.data },
      { dict: '/Type /XObject /Subtype /Image /Width 320 /Height 160 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode', stream: flatJpeg(320, 160) },
    ]));
  }
  fx.ocrScan = write('scan-g4-ocr.pdf', imagePagePdf({
    wPt: W, hPt: H, image: g4Image(s200),
    ocr: s200.words.map(wd => ({ text: wd.text, x: Math.round(wd.x * 72 * 100) / 100, y: Math.round((24 - wd.y - wd.h) * 72 * 100) / 100, size: 8 })),
  }));
  {
    const s300 = scanSheetBits(36, 24, 300, { notes: 90 });
    fx.scanWords300 = s300.words;
    fx.g4Scan300 = write('scan-g4-300.pdf', imagePagePdf({ wPt: W, hPt: H, image: g4Image(s300) }));
  }
  {
    const s150 = scanSheetBits(36, 24, 150);
    fx.jbig2Scan = write('scan-jbig2-150.pdf', imagePagePdf({ wPt: W, hPt: H, image: jbig2Image(s150) }));
    const junk = Buffer.alloc(4096);
    for (let i = 0; i < junk.length; i++) junk[i] = (i * 7919) & 255;
    fx.badScan = write('scan-jbig2-damaged.pdf', imagePagePdf({ wPt: W, hPt: H, image: jbig2Image(s150, junk) }));
  }
  {
    const s100 = scanSheetBits(36, 24, 100);
    const grey = Buffer.alloc(s100.w * s100.h);
    for (let i = 0; i < grey.length; i++) grey[i] = s100.bits[i] ? 40 : 235;
    const jpx = jpxOf(grey, s100.w, s100.h);
    fx.jpxScan = jpx ? write('scan-jpx-100.pdf', imagePagePdf({
      wPt: W, hPt: H,
      image: { dict: `/Type /XObject /Subtype /Image /Width ${s100.w} /Height ${s100.h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /JPXDecode`, data: jpx },
    })) : null;
    fx.jpxMissing = jpx ? null : 'Python 3 with Pillow (OpenJPEG) is not on this machine, and nothing in Node writes JPEG 2000';
  }
  {
    const { doc } = await newDoc();
    doc.addPage([W, H]);
    fx.blank = write('blank.pdf', Buffer.from(await doc.save({ useObjectStreams: false })));
  }
  const base = { number: 'C-301', title: 'GRADING PLAN', project: PROJECTS[0].project, notes: NOTES, stroked: STROKED };
  fx.plain = write('plain-C-301.pdf', await oneSheet(base));
  for (const r of [90, 180, 270]) fx[`rotated${r}`] = write(`rotated${r}-C-301.pdf`, await oneSheet({ ...base, rotate: r }));
  fx.tabloid = write('tabloid-A-101.pdf', await oneSheet({ ...base, size: SIZES.tabloid, number: 'A-101', title: 'FIELD HOUSE FLOOR PLAN', strokeRepeat: 20, gridLines: 120 }));
  fx.sheet30x42 = write('e1-C-401.pdf', await oneSheet({ ...base, size: SIZES.e1, number: 'C-401', title: 'UTILITY PLAN' }));
  {
    // Notes only, in columns, with lines that cross both middles of the sheet.
    const { doc, fonts } = await newDoc();
    const page = doc.addPage([W, H]);
    const words = 'THE CONTRACTOR SHALL PROVIDE ALL LABOR MATERIALS AND EQUIPMENT TO INSTALL THE SYNTHETIC TURF SYSTEM PER THE MANUFACTURER'.split(' ');
    let k = 0;
    for (let col = 0; col < 4; col++) {
      for (let row = 0; row < 120; row++) {
        const n = 10 + ((row * 7 + col) % 6);
        const text = `${row + 1}. ${Array.from({ length: n }, () => words[k++ % words.length]).join(' ')}`;
        const x = 36 + col * 560 + (row % 9 === 4 ? 240 : 0);
        page.drawText(text, { x, y: H - 60 - row * 13.6, size: 8, font: fonts.regular, color: rgb(0, 0, 0) });
      }
    }
    fx.dense = write('dense-notes.pdf', Buffer.from(await doc.save({ useObjectStreams: false })));
  }
  {
    const { doc, fonts } = await newDoc();
    const png = await doc.embedPng(photoPng(1800, 1200));
    const page = doc.addPage([W, H]);
    page.drawImage(png, { x: 0, y: 0, width: W, height: H });
    page.drawText('AERIAL PHOTO', { x: 72, y: 72, size: 20, font: fonts.bold, color: rgb(1, 1, 1) });
    fx.photo = write('photo-aerial.pdf', Buffer.from(await doc.save({ useObjectStreams: false })));
  }
  {
    const lines = [{ text: 'GENERAL NOTES:', x: 72, y: 1600, size: 14 }, ...NOTES.map((t, i) => ({ text: t, x: 72, y: 1570 - i * 16, size: 10 })),
      { text: 'SHEET NO.', x: 2200, y: 120, size: 8 }, { text: 'C-601', x: 2220, y: 60, size: 36 }];
    const strokes = '2 w 36 36 m 2556 36 l 2556 1692 l 36 1692 l h S 2151 36 m 2151 1692 l S\n';
    const page = (locked) => handPdf([
      { dict: '/Type /Catalog /Pages 2 0 R' },
      { dict: '/Type /Pages /Kids [3 0 R] /Count 1' },
      { dict: `/Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R` },
      { dict: '', stream: Buffer.from(strokes + textOps(lines), 'latin1') },
      { dict: '/Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding' },
    ], { encrypt: locked });
    fx.ownerLocked = write('owner-locked.pdf', page({ owner: 'owner-secret-0147' }));
    fx.userLocked = write('user-locked.pdf', page({ owner: 'owner-secret-0147', user: 'open-sesame' }));
  }
  {
    // Two sheets whose resources live on the page tree, shared by both.
    const logo = scanSheetBits(4, 2, 100, { notes: 2 });
    const content = n => Buffer.from(`2 w 36 36 m 2556 36 l 2556 1692 l 36 1692 l h S q 288 144 2200 1500 cm /Im1 Do Q\n`
      + textOps([{ text: `SHARED RESOURCES SHEET ${n}`, x: 72, y: 1600, size: 18 }, { text: NOTES[0], x: 72, y: 1560, size: 10 }]), 'latin1');
    fx.shared = write('shared-resources.pdf', handPdf([
      { dict: '/Type /Catalog /Pages 2 0 R' },
      { dict: `/Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> >>` },
      { dict: '/Type /Page /Parent 2 0 R /Contents 7 0 R' },
      { dict: '/Type /Page /Parent 2 0 R /Contents 8 0 R' },
      { dict: '/Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding' },
      g4Image(logo),
      { dict: '', stream: content(1) },
      { dict: '', stream: content(2) },
    ]));
  }
  fx.cleanup = () => { if (!dir) fs.rmSync(out, { recursive: true, force: true }); };
  return fx;
}

module.exports = {
  makePlanFixtures, makeRenderFixtures, scanPng, flatJpeg, bigScanPdf, zipOf, crc32, CONTACTS, STROKED, PROJECTS,
  ccittG4, jbig2Page, scanSheetBits, handPdf, standardSecurity, photoPng,
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const make = args.includes('--render') ? makeRenderFixtures : makePlanFixtures;
  make({ dir: args.find(a => !a.startsWith('--')) || undefined }).then(fx => {
    console.log(`Plan fixtures in ${fx.dir}:`);
    for (const f of fs.readdirSync(fx.dir).sort()) console.log(`  ${f}  ${fs.statSync(path.join(fx.dir, f)).size} bytes`);
  }).catch(err => { console.error(err); process.exit(1); });
}
