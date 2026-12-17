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
 * From the command line: node scripts/make-plan-fixtures.js [dir]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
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
 * this same landscape sheet.
 */
function drawSheet(doc, fonts, o) {
  const [W, H] = o.size || SIZES.arch;
  const page = o.rotate ? doc.addPage([H, W]) : doc.addPage([W, H]);
  if (o.rotate) {
    page.setRotation(degrees(90));
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(0, 1, -1, 0, H, 0));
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

  if (o.rotate) page.pushOperators(popGraphicsState());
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

module.exports = { makePlanFixtures, scanPng, flatJpeg, bigScanPdf, zipOf, crc32, CONTACTS, STROKED, PROJECTS };

if (require.main === module) {
  makePlanFixtures({ dir: process.argv[2] || undefined }).then(fx => {
    console.log(`Plan fixtures in ${fx.dir}:`);
    for (const f of fs.readdirSync(fx.dir).sort()) console.log(`  ${f}  ${fs.statSync(path.join(fx.dir, f)).size} bytes`);
  }).catch(err => { console.error(err); process.exit(1); });
}
