'use strict';
/* Mathis plan sets — what one sheet says about itself, read for free.
 *
 * The plan reader's first pass works from the sheet's text layer alone (no
 * model, no rendering): the positioned text runs ./doc-text.js extractLayout
 * gives back, in the frame of the sheet as shown (origin top left, y down,
 * points). From them:
 *
 *   textLayer(page)   the sheet's words as lines, in reading order — the
 *                     horizontal text first, then text that reads up or down
 *                     (title blocks are often turned), then anything at an
 *                     odd angle (leaders, curved labels), one run a line.
 *   titleBlock(page)  the title block, read from the right-hand and bottom
 *                     strips of the sheet: sheet number (C2.1), sheet title,
 *                     project title, revision rows (mark, date, what), the
 *                     sheet's own date, and whether it is a cover or an index.
 *                     Every limit is a fraction of the sheet's box or of a
 *                     font size, so 11×17, 24×36, 30×42 and turned sheets
 *                     read alike.
 *   scrubContacts(s)  emails, phone numbers and license / seal numbers become
 *                     "[contact removed]"; a line labelled Phone, Tel, Cell,
 *                     Fax, Email or Contact goes whole. Firm names and roles
 *                     stay. Run on everything kept or chunked.
 *   groupSheets(list) where one upload holds several projects: a new group at
 *                     a cover or index sheet, where sheet numbers start over,
 *                     or where the project title changes — and whether that
 *                     grouping is clear enough to split on.
 *
 * Nothing here touches the database or the network; mathis-plans.js does.
 * Heuristics, every one: they read a title block well when it is laid out
 * the usual way, and say nothing (null) rather than guess when it is not.
 */

const CONTACT = '[contact removed]';

// ── Contact scrub ─────────────────────────────────────────────────────────

// Every part bounded (an address's own limits: 64 before the @, 63 a label,
// a handful of labels): unbounded, a long run with no spaces made the
// pattern backtrack in time that grows with the square of the run — 70,000
// characters took seconds, and the process ran nothing else meanwhile. Only
// tried on a line with an @ in it.
const EMAIL_RE = /[A-Z0-9._%+'-]{1,64}@[A-Z0-9-]{1,63}(?:\.[A-Z0-9-]{1,63}){0,8}\.[A-Z]{2,24}/gi;
// North American numbers: an area code and an exchange that can be one
// (neither starts 0 or 1), with or without +1, and an extension. Never inside
// a longer run of digits (a ZIP+4 such as 15601-1234 is not a phone number,
// nor is a tax-map number). The area code in brackets takes any separator,
// "(412)-555-0100" too. Without brackets, a separator that is not a space (.
// - /) must come between the groups somewhere, unless +1 leads, so a row of
// figures (QTY 250 300 4500) is never taken for one; nor are ten digits with
// nothing between them (a serial, a coordinate such as 412555.0100).
const AREA = '[2-9]\\d{2}';
const EXCH = '[2-9]\\d{2}';
const EXT = '(?:\\s*(?:x|ext\\.?|extension)\\s*\\d{1,6})?';
// A separator may have a space either side of it: (412) 555 - 0100.
const SEP = '(?:[ \\t]?[./-][ \\t]?|\\s)';
const DASH = '[ \\t]?[./-][ \\t]?';
const PHONE_RE = new RegExp('(?<![\\d-])(?:'
  + `(?:\\+?1[\\s.-]?)?\\(${AREA}\\)${SEP}?${EXCH}${SEP}?\\d{4}`            // (412) 555-0100, (412)-555-0100, (412) 555 - 0100
  + `|(?:\\+?1[.-])?${AREA}(?:${DASH}${EXCH}${SEP}|\\s${EXCH}${DASH})\\d{4}`     // 412.555.0100, 412/555-0100, 412 555-0100, 412 - 555 - 0100
  + `|\\+1[\\s.-]?${AREA}[\\s.-]?${EXCH}[\\s.-]?\\d{4}`                     // +1 412 555 0100
  + `)${EXT}(?![\\d-])`, 'gi');
// Spaces alone between the groups (412 555 0100) only where it can be
// nothing but a phone number: on a line of its own (an address block's last
// line), after a phone label (T: Tel Office Cell ...), or after a state and
// ZIP (PITTSBURGH, PA 15222 412 555 0100). Elsewhere it is a row of figures.
// The spaces each look-behind takes are bounded: unbounded, two runs of \s*
// side by side made a long run of blanks cost time that grows with its cube
// (a 2,000-blank line took 9 s), and a scrub runs on every line kept.
const SPACED = `${AREA}\\s${EXCH}\\s\\d{4}${EXT}(?![\\d.,-])`;
const SPACED_PHONE_RE = new RegExp('(?:'
  + `^\\s*(?:\\+?1\\s+)?[(\\[]?${SPACED}[)\\].,;]?\\s*$`                  // on its own line (1 412 555 0100 too)
  + `|(?<=^\\s{0,8}[A-Z][.:]?\\s{1,8})[(\\[]?${SPACED}[)\\].,;]?(?=\\s*$)`             // …or after a one-letter label alone (M 412 555 0100)
  + `|(?<=(?:\\b[tpomcf]\\s{0,3}[.:]|\\b(?:ph|tel|phone|telephone|office|cell|mobile|fax|main|direct|voice)\\.?\\s{0,3}[:.]?)\\s{0,6})${SPACED}`
  + `|(?<=\\b[A-Z]{2}\\.?,?\\s{1,6}\\d{5}(?:-\\d{4})?,?\\s{1,6})${SPACED}`
  + ')', 'gi');
// A labelled number without an area code (Phone: 555-0142).
// A one-letter label only with a colon (T: 555-0142): with a dot it is as
// likely an elevation's (T.C. 812.4500, F.F. 125.5000, C. 125-1500).
const SHORT_PHONE_RE = /(?:\b(?:phone|tel|telephone|cell|mobile|fax|ph)\s*[.:]|\b[pftcmo]\s*:)\s*\d{3}[\s.-]\d{4}\b/gi;
// License, registration and seal numbers. A labelled number in any form; a
// bare professional designation only with five to seven digits after it, so
// a pipe resin code (HDPE PE 3408, PE4710) is never taken for a license.
// Pennsylvania's own form ends in a letter (PE012345E, SU075123E,
// LA001234E, PE-012345-E), so every pattern takes one after the digits.
// A label is a whole word (SEALANT, SEALER, LICENSED are not labels), and a
// number with a unit after it is a quantity, never a license (CRACK SEAL
// 500 LF, SEAL 1500 SY): this is a paving company's takeoff as much as a seal.
const LIC_END = '(?:-?[A-Z])?\\b';
const NOT_QTY = '(?![ \\t]*(?:LF|SF|SY|CY|CF|EA|TONS?|GAL|LS|LBS?|AC|FT|SQ|HRS?)\\b|[ \\t]*(?:L\\.F|S\\.F|S\\.Y|C\\.Y|L\\.S)\\.)';
const MARK = '(?:[Nn][Oo]\\b\\.?|[Nn](?:umber|UMBER)\\b|#)';    // No. / NO / Number / #, in either case where a pattern minds case
// "License" and "Lic." label a number on their own ("LICENSE 012345").
const LICENSE_LABELLED_RE = new RegExp(`\\b(?:licen[cs]e|lic)\\b\\.?\\s*${MARK}?\\s*[:#]?\\s*[A-Z]{0,3}[-\\s]?\\d{3,10}${LIC_END}${NOT_QTY}`, 'gi');
// A seal, certificate or registration number only with No., # or a colon:
// "SEAL 1500" is as likely a quantity of crack seal.
const SEAL_LABELLED_RE = new RegExp(`\\b(?:seal|certificate|cert|registration|reg)\\b\\.?\\s*(?:${MARK}|:)\\s*[:#]?\\s*[A-Z]{0,3}[-\\s]?\\d{3,10}${LIC_END}${NOT_QTY}`, 'gi');
const LICENSE_DESIGNATION_RE = new RegExp(`\\b(?:P\\.?\\s?E|P\\.?\\s?L\\.?\\s?S|R\\.?\\s?L\\.?\\s?A|S\\.?\\s?E|R\\.?\\s?A)\\.?\\s*(?:${MARK}|lic(?:ense)?\\b\\.?)\\s*[:#]?\\s*[A-Z]{0,2}-?\\d{3,8}${LIC_END}${NOT_QTY}`, 'gi');
const LICENSE_BARE_RE = new RegExp(`\\b(?:P\\.?\\s?E|P\\.?\\s?L\\.?\\s?S|R\\.?\\s?L\\.?\\s?A)\\.?\\s*[-#]?\\s*[A-Z]{0,2}\\d{5,7}${LIC_END}${NOT_QTY}`, 'g');
// A land surveyor's (PLS, RLS) or a California civil engineer's (RCE)
// number has four digits or more; PLS is no resin code. Not "L.S." alone,
// which is as often a lump sum (MOBILIZATION 1 L.S. 4500): LS only with
// No. or # (LS No. 4567).
const LICENSE_SURVEYOR_RE = new RegExp(`\\b(?:P\\.?\\s?L\\.?\\s?S|R\\.?\\s?L\\.?\\s?S|R\\.?\\s?C\\.?\\s?E)\\.?\\s*${MARK}?\\s*[:#]?\\s*[A-Z]{0,2}-?\\d{4,8}${LIC_END}${NOT_QTY}`
  + `|\\bL\\.?\\s?S\\.?\\s*${MARK}\\s*[:#]?\\s*\\d{4,8}${LIC_END}${NOT_QTY}`, 'g');
// California's seal ("No. C54321", "C 54321 EXP. 12-31-27") and New
// Jersey's license numbers (24GE04567800, 24GS…, 24GA…).
const LICENSE_STATE_RE = /\bNo\.\s*C\s?-?\d{5,6}\b|\bC\s?-?\d{5,6}(?=\s+EXP\b)|\b\d{2}G[A-Z]\d{6,8}\b/gi;
// "No. C12345" right after a document's own number word is that document's
// number, never a licence: CONTRACT No. C12345, BID NO C-12345 stays. The word
// is matched whole (CONTRACTOR, SUBCONTRACT and PROJECTS are not on the list),
// in any case, with or without its dot. A licence's own words (LIC, LICENSE,
// PE, PLS, RA, REG, SEAL, ENGINEER) and every other word keep the removal.
const DOC_NUMBER_BEFORE = /(?<![A-Za-z0-9])(?:CONTRACT|PROJECT|BID|JOB|SHEET|DRAWING|DWG|PERMIT|ITEM|ADDENDUM)\.?[ \t]*$/i;
// "No. C54321 EXP. 12-31-27" is a licence with its expiry, whatever word
// comes before it (also "No. C54321, EXP 2027", "No. C54321 EXPIRES …").
const EXPIRY_AFTER = /^\s*[,;:(]?\s*EXP(?:IRES?|IRED|IRING|IRATION|IRY)?(?![A-Za-z])/i;
/**
 * Whether LICENSE_STATE_RE's match m at off in all is a document's own
 * number: the "No. C12345" reading, right after a document's number word
 * (looked for in the 40 characters before it, the word whole: the
 * character before the window counts), with no expiry after it.
 */
function isDocNumber(m, off, all) {
  if (!/^No\./i.test(m) || EXPIRY_AFTER.test(all.slice(off + m.length, off + m.length + 20))) return false;
  const from = Math.max(0, off - 40);
  return DOC_NUMBER_BEFORE.test(all.slice(from ? from - 1 : 0, off));
}
// Pennsylvania's prefixes on their own, capitals only: PE012345E, SU075123E,
// LA001234E (and Arizona's AR-012345). Five digits only with the letter
// after them, so a Louisiana address (NEW ORLEANS, LA 70112) keeps its ZIP.
const LICENSE_PA_RE = /\b(?:PE|PLS|SU|LA|RA|PG|AR)[-\s]?(?:\d{6,7}(?:[-\s]?[A-Z])?|\d{5}[-\s]?[A-Z])\b/g;
// A seal's wording: "PROFESSIONAL ENGINEER No. 080123", "LAND SURVEYOR
// SU075123E". The number goes, the role stays. Without "No." the number
// needs five digits, after letters or not, so "CITY ENGINEER 2026" and a
// sheet reference ("SEE ARCHITECT A-1001") stay.
const LICENSE_SEAL_RE = new RegExp(`(?<=\\b(?:engineer|surveyor|architect|geologist)\\s+)(?:${MARK}\\s*[:#]?\\s*[A-Z]{0,3}-?\\d{4,8}|[A-Z]{1,3}-?\\d{5,8}|\\d{5,8})${LIC_END}${NOT_QTY}`, 'gi');
// A line that is a contact line: one of these labels with a colon (or a dot
// after an abbreviation) — "Phone: …", "E-mail: …", "Contact: …".
const CONTACT_LINE_RE = /(?:^|[\s,;|(])(?:phone|telephone|tel|cell|mobile|fax|e-?mail|contact)\s*[:]|(?:^|[\s,;|(])(?:tel|ph|fax)\.\s*[\d(+]/i;

/**
 * Text with contacts taken out: { text, count }. count is how many
 * replacements were made (a whole contact line counts once). A document's
 * number ("CONTRACT No. C12345") is kept; { docNumbers: false } reads it as
 * a licence, as before (the review's frozen cleaning for its keys and
 * signatures, ./plan-review.js cleanToday).
 */
function scrubContacts(text, { docNumbers = true } = {}) {
  let count = 0;
  const lines = String(text == null ? '' : text).split('\n').map(line => {
    if (CONTACT_LINE_RE.test(line)) { count++; return CONTACT; }
    let s = line;
    const sub = re => {
      s = s.replace(re, (m, off, all) => {
        if (docNumbers && re === LICENSE_STATE_RE && isDocNumber(m, off, all)) return m;
        count++;
        return CONTACT;
      });
    };
    if (s.includes('@')) sub(EMAIL_RE);
    sub(LICENSE_LABELLED_RE);
    sub(SEAL_LABELLED_RE);
    sub(LICENSE_DESIGNATION_RE);
    sub(LICENSE_BARE_RE);
    sub(LICENSE_SURVEYOR_RE);
    sub(LICENSE_STATE_RE);
    sub(LICENSE_PA_RE);
    sub(LICENSE_SEAL_RE);
    sub(SHORT_PHONE_RE);
    sub(PHONE_RE);
    sub(SPACED_PHONE_RE);
    return s;
  });
  return { text: lines.join('\n'), count };
}

/** One short value (a title, a revision's words) scrubbed: the text, or null when nothing but a contact is left. */
function scrubValue(v) {
  if (v == null) return { text: null, count: 0 };
  const r = scrubContacts(String(v).replace(/\s+/g, ' ').trim());
  const left = r.text.split(CONTACT).join('').replace(/[\s,;:.|/-]+/g, '');
  return { text: left ? r.text : null, count: r.count };
}

// ── Runs, lines and blocks ────────────────────────────────────────────────

/** A run's direction snapped to the four ways text reads, or null for an odd angle. */
function snapDir(angle) {
  const a = ((Math.round(Number(angle)) % 360) + 540) % 360 - 180;   // -180..179
  for (const d of [0, -90, 90, 180, -180]) if (Math.abs(a - d) <= 4) return d === -180 ? 180 : d;
  return null;
}

/**
 * A run in its own reading frame: u along the text (left to right as read),
 * v across it (down the lines as read). For text reading up (-90), the next
 * line sits to its right; reading down (90), to its left.
 */
function frameOf(it, W, H) {
  const d = snapDir(it.angle);
  if (d === 0) return { d, u: it.x, v: it.y };
  if (d === -90) return { d, u: H - it.y, v: it.x };
  if (d === 90) return { d, u: it.y, v: W - it.x };
  if (d === 180) return { d, u: W - it.x, v: H - it.y };
  return null;
}

// A line of the text layer is at most this long (a run, as the reader caps
// it, at most RUN_MAX): runs that keep joining on one baseline start another
// line past it, so no line handed to the scrub or the title block is long.
const RUN_MAX = 2000;
const LINE_MAX = 2000;
// The title block is read from at most this many lines of its strips and
// runs of its region, the ones nearest the sheet's bottom right-hand corner
// (where a title block sits): some of its steps compare every line with
// every other, and a crafted sheet can fill the strips (20,000 one-run lines
// took 20 s, the request's process doing nothing else). Real title blocks
// hold a few hundred.
const TB_MAX_LINES = 1500;
const TB_MAX_RUNS = 4000;
const TB_LINE_RUNS = 40;   // a line of more runs than this is a note, not one of the title block's: its runs are not looked at one by one

/** At most `max` of `list` (lines or runs, with cx/cy or fx/fy), those nearest the bottom right-hand corner, in their own order. */
function nearestCorner(list, max) {
  if (list.length <= max) return list;
  const at = x => (x.cx != null ? x.cx + x.cy : x.fx + x.fy);
  const keep = new Set(list.slice().sort((a, b) => at(b) - at(a)).slice(0, max));
  return list.filter(x => keep.has(x));
}

/** Runs of a laid-out page, cleaned and placed: [{ str, x, y, w, h, d, u, v, fx, fy }]. */
function runsOf(page) {
  const W = Number(page && page.width) || 0;
  const H = Number(page && page.height) || 0;
  const out = [];
  if (!(W > 0) || !(H > 0)) return out;
  for (const it of (page.items || [])) {
    const str = String(it.str || '').slice(0, RUN_MAX).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
    if (!str.trim()) continue;
    const f = frameOf(it, W, H);
    const h = Number(it.h) > 0 ? Number(it.h) : 1;
    const w = Number(it.w) > 0 ? Number(it.w) : str.length * h * 0.5;
    out.push({ str, x: it.x, y: it.y, w, h, angle: it.angle, d: f ? f.d : null, u: f ? f.u : 0, v: f ? f.v : 0, fx: it.x / W, fy: it.y / H });
  }
  return out;
}

/**
 * Lines: runs of one direction on one baseline whose gaps are no wider than
 * a few characters, joined in reading order. A wider gap starts another line
 * (a second column of notes on the same baseline is another line).
 */
function linesOf(runs, { gap = 2.2 } = {}) {
  const byDir = new Map();
  for (const r of runs) {
    if (r.d == null) continue;
    if (!byDir.has(r.d)) byDir.set(r.d, []);
    byDir.get(r.d).push(r);
  }
  const lines = [];
  for (const [d, list] of byDir) {
    list.sort((a, b) => a.v - b.v || a.u - b.u);
    // Rows: runs whose baselines lie within a third of their size.
    const rows = [];
    for (const r of list) {
      let row = null;
      for (let i = rows.length - 1; i >= 0 && i >= rows.length - 6; i--) {
        const c = rows[i];
        if (Math.abs(c.v - r.v) <= 0.35 * Math.max(c.h, r.h) && Math.max(c.h, r.h) / Math.min(c.h, r.h) < 1.6) { row = c; break; }
      }
      if (!row) { row = { v: r.v, h: r.h, runs: [] }; rows.push(row); }
      row.runs.push(r);
    }
    for (const row of rows) {
      row.runs.sort((a, b) => a.u - b.u);
      let cur = null;
      for (const r of row.runs) {
        const end = cur ? cur.u1 : 0;
        if (cur && r.u - end <= gap * Math.max(cur.h, r.h) && cur.text.length + 1 + r.str.length <= LINE_MAX) {
          const space = r.u - end > 0.12 * r.h && !/\s$/.test(cur.text) && !/^\s/.test(r.str);
          cur.text += (space ? ' ' : '') + r.str;
          cur.u1 = Math.max(cur.u1, r.u + r.w);
          cur.runs.push(r);
          cur.h = Math.max(cur.h, r.h);
        } else {
          cur = { d, v: row.v, u0: r.u, u1: r.u + r.w, h: r.h, text: r.str, runs: [r] };
          lines.push(cur);
        }
      }
    }
  }
  for (const l of lines) {
    l.text = l.text.replace(/\s+/g, ' ').trim();
    const first = l.runs[0];
    l.fx = first.fx; l.fy = first.fy;
    // The line's middle as a fraction of the sheet, for "which strip".
    const xs = l.runs.map(r => r.fx), ys = l.runs.map(r => r.fy);
    l.cx = (Math.min(...xs) + Math.max(...xs)) / 2;
    l.cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  }
  return lines.filter(l => l.text);
}

const DIR_ORDER = { 0: 0, '-90': 1, 90: 2, 180: 3 };

/**
 * The sheet's text layer as lines in reading order: horizontal text top to
 * bottom (left to right along each baseline), then text that reads up, then
 * down, then upside down, then odd-angle runs one a line. → { text, words }.
 */
function textLayer(page) {
  const runs = runsOf(page);
  const lines = linesOf(runs);
  lines.sort((a, b) => (DIR_ORDER[a.d] - DIR_ORDER[b.d]) || (a.v - b.v) || (a.u0 - b.u0));
  const odd = runs.filter(r => r.d == null).sort((a, b) => a.y - b.y || a.x - b.x).map(r => r.str.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const text = lines.map(l => l.text).concat(odd).join('\n');
  const words = (text.match(/\S+/g) || []).length;
  return { text, words };
}

// ── The title block ───────────────────────────────────────────────────────

// Where a title block sits, as fractions of the sheet shown: the right-hand
// strip, or the bottom strip.
const RIGHT_STRIP = 0.78;
const BOTTOM_STRIP = 0.84;
const inStrip = l => l.cx >= RIGHT_STRIP || l.cy >= BOTTOM_STRIP;

// A sheet number: one to three letters (the discipline), maybe a dash or dot,
// then one to three digits, maybe more groups — C2.1, C-101, L1.00, G-001,
// A101, S2.01, E1 — or a bare number where it is labelled as a sheet number.
const SHEET_NO_RE = /^([A-Z]{1,3})[-.\s]?(\d{1,3}(?:[.-]\d{1,3}){0,2})([A-Z]?)$/;
const NOT_A_SHEET = new Set(['NO', 'REV', 'PG', 'SEC', 'STA', 'EL', 'ELEV', 'TYP', 'MIN', 'MAX', 'DIA', 'SCH', 'IN', 'FT', 'LF', 'SF', 'SY', 'CY',
  'TO', 'OF', 'AT', 'BY', 'PH', 'TEL', 'FAX', 'RT', 'SR', 'US', 'PA', 'NY', 'NJ', 'OH', 'MD', 'WV', 'VA', 'DE', 'CT', 'MA', 'ID', 'OR', 'ON',
  'DR', 'ST', 'RD', 'AVE', 'HWY', 'PE', 'PLS', 'RLA', 'LIC', 'NPS', 'PSI', 'MPH', 'GPM', 'CFS', 'HP', 'KV', 'KW', 'AC', 'DC', 'UNIT', 'LOT',
  'APT', 'STE', 'BOX', 'POB', 'RTE', 'EX', 'PR', 'TB', 'MW', 'SB', 'BM', 'CB', 'MH', 'INV', 'TC', 'BC', 'TW', 'BW', 'FF', 'FG', 'EG', 'HP',
  'LP', 'WM', 'FH', 'GV', 'CO', 'UP', 'DN', 'NO.', 'X', 'R', 'D', 'L', 'S', 'T', 'H', 'W', 'Z', 'Q', 'K', 'J', 'U', 'V', 'Y', 'O', 'N']);
const SHEET_LABEL_RE = /\b(?:sheet|sht|dwg|drawing)\b\.?\s*(?:no|num(?:ber)?|#)?\.?\s*:?/i;
const SHEET_TITLE_LABEL_RE = /^\s*(?:sheet|drawing|dwg)\s+title\s*:?\s*$|^\s*title\s*:?\s*$/i;
const PROJECT_LABEL_RE = /^\s*project(?:\s+(?:title|name))?\s*:?\s*$/i;
const COVER_RE = /\b(?:cover|title)\s+sheet\b|\bcover\b|\b(?:sheet|drawing)\s+index\b|\bindex\s+of\s+(?:sheets|drawings)\b|\blist\s+of\s+drawings\b/i;

// Dates as title blocks write them: 01/15/2026, 1-15-26, 2026-01-15,
// 1.15.26, JAN 15, 2026, 15 January 2026.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DATE_RE = /\b(?:\d{1,2}[/.-]\d{1,2}[/.-](?:\d{4}|\d{2})|\d{4}[/.-]\d{1,2}[/.-]\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?,?\s+\d{4})\b/i;

/** A date as text, as a sortable number (yyyymmdd), or null. Two-digit years are 20xx. */
function dateKey(s) {
  const t = String(s || '').trim();
  let m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(t);
  if (m) { const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]); return okDate(y, Number(m[1]), Number(m[2])); }
  m = /^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})$/.exec(t);
  if (m) return okDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(t);
  if (m) return okDate(Number(m[3]), MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, Number(m[2]));
  m = /^(\d{1,2})\s+([a-z]+)\.?,?\s+(\d{4})$/i.exec(t);
  if (m) return okDate(Number(m[3]), MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, Number(m[1]));
  return null;
}
function okDate(y, mo, d) {
  if (!(y >= 1950 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  return y * 10000 + mo * 100 + d;
}

// A one-letter discipline that is also a common abbreviation (L, S, T, R …)
// counts only in a sheet number's full form: L-101, S2.01, T-001 — never
// "R 12" or "D4", which are a radius and a detail tag.
const SINGLE_LETTER_SHEET = /^[A-Z][-.]?(?:\d{3}|\d{1,3}[.-]\d)/;

/** A sheet number in a string, normalised (C2.1, C-101), or null. */
function sheetNumberIn(s) {
  const t = String(s || '').replace(SHEET_LABEL_RE, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
  const m = SHEET_NO_RE.exec(t);
  if (!m) return null;
  if (NOT_A_SHEET.has(m[1]) && !(m[1].length === 1 && SINGLE_LETTER_SHEET.test(t))) return null;
  return t.replace(/\s+/g, '');
}

/** A sheet number's parts, for ordering: { prefix, nums: [..] } or null. */
function sheetKey(no) {
  const m = SHEET_NO_RE.exec(String(no || '').toUpperCase());
  if (!m) return null;
  return { prefix: m[1], nums: m[2].split(/[.-]/).map(Number), suffix: m[3] || '' };
}

/** Compare two sheet keys of one discipline: <0, 0, >0. */
function cmpNums(a, b) {
  for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i++) {
    const x = a.nums[i] || 0, y = b.nums[i] || 0;
    if (x !== y) return x - y;
  }
  return a.suffix < b.suffix ? -1 : a.suffix > b.suffix ? 1 : 0;
}

/**
 * Blocks: consecutive lines of one direction, one font size and one start,
 * spaced as one paragraph — a two-line title is one block.
 */
function blocksOf(lines) {
  const sorted = lines.slice().sort((a, b) => (DIR_ORDER[a.d] - DIR_ORDER[b.d]) || (a.v - b.v) || (a.u0 - b.u0));
  const blocks = [];
  const used = new Set();
  for (const l of sorted) {
    if (used.has(l)) continue;
    const block = { d: l.d, h: l.h, lines: [l] };
    used.add(l);
    let last = l;
    for (;;) {
      const next = sorted.find(m => !used.has(m) && m.d === last.d && Math.abs(m.h - last.h) <= 0.15 * last.h
        && Math.abs(m.u0 - last.u0) <= 2.5 * last.h && m.v > last.v && m.v - last.v <= 2.1 * last.h);
      if (!next) break;
      block.lines.push(next);
      used.add(next);
      last = next;
    }
    block.text = block.lines.map(x => x.text).join(' ').replace(/\s+/g, ' ').trim();
    block.cx = block.lines.reduce((n, x) => n + x.cx, 0) / block.lines.length;
    block.cy = block.lines.reduce((n, x) => n + x.cy, 0) / block.lines.length;
    blocks.push(block);
  }
  return blocks;
}

/** Whether block `b` follows label line `label` closely, in the label's reading frame. */
function follows(b, label) {
  const first = b.lines[0];
  if (first.d !== label.d) return false;
  const sameLine = Math.abs(first.v - label.v) <= 0.6 * Math.max(first.h, label.h) && first.u0 > label.u0 && first.u0 - label.u1 <= 4 * label.h;
  const below = first.v > label.v && first.v - label.v <= 3.5 * Math.max(first.h, label.h) && Math.abs(first.u0 - label.u0) <= 6 * label.h;
  return sameLine || below;
}

const isLabelText = t => /^(?:sheet|drawing|dwg|project|title|date|scale|drawn|checked|designed|approved|rev(?:ision)?s?|no\.?|by|job|file|client|owner|seal|issue|description)(?:\s+(?:no\.?|title|name|by|date|number|#))?\s*[:.#]?$/i.test(String(t).trim());
const looksLikeAddressOrContact = t => /\d{5}(?:-\d{4})?\b|@|\b(?:suite|ste\.?|street|st\.|road|rd\.|avenue|ave\.?|drive|dr\.|boulevard|blvd|highway|hwy|p\.?\s?o\.?\s+box|phone|fax|tel)\b/i.test(t) || t.includes(CONTACT);
const mostlyDigits = t => (String(t).replace(/[^0-9]/g, '').length) > 0.5 * String(t).replace(/\s/g, '').length;

/**
 * Revision rows: each line in the title block that holds a date, with the
 * runs on its row (same direction and baseline, within a table's width)
 * that are a mark (1, 2, A, B, REV 3) and the words that say what changed.
 * → [{ mark, date, key, what }] in the order found.
 */
function revisionRows(runs, region) {
  const rows = [];
  const dated = runs.filter(r => region(r) && r.d != null && DATE_RE.test(r.str));
  const seen = new Set();
  for (const r of dated) {
    if (seen.has(r)) continue;
    const row = runs.filter(o => o.d === r.d && region(o) && Math.abs(o.v - r.v) <= 0.45 * Math.max(o.h, r.h)
      && Math.abs(o.u - r.u) <= 45 * r.h && Math.max(o.h, r.h) / Math.min(o.h, r.h) < 1.6);
    row.sort((a, b) => a.u - b.u);
    row.forEach(o => seen.add(o));
    const text = row.map(o => o.str.trim()).join(' ');
    // A labelled date ("DATE: 01/15/26", "DRAWN 01/15/26") is the sheet's own date, not a revision.
    if (/\b(?:date|drawn|plot(?:ted)?|printed|issued?|scale)\b/i.test(text) && !/\brev/i.test(text)) continue;
    const dm = DATE_RE.exec(text);
    if (!dm) continue;
    let mark = null;
    for (const o of row) {
      const s = o.str.trim();
      if (DATE_RE.test(s)) continue;
      const mm = /^(?:rev\.?\s*)?([A-Z]|\d{1,2}|[A-Z]\d{1,2})$/i.exec(s);
      if (mm && !NOT_A_SHEET.has(mm[1].toUpperCase())) { mark = mm[1].toUpperCase(); break; }
    }
    if (!mark) continue;
    const what = text.replace(dm[0], ' ').replace(new RegExp(`(^|\\s)(?:rev\\.?\\s*)?${mark}(?=\\s|$)`, 'i'), ' ').replace(/\s+/g, ' ').trim();
    rows.push({ mark, date: dm[0], key: dateKey(dm[0]), what: what || null });
  }
  return rows;
}

/** Where a run's glyphs lie across the sheet, [x0, x1] or [y0, y1], as fractions of the sheet. */
function spanOf(r, axis, W, H) {
  if (axis === 'x') {
    if (r.d === 0 || r.d === 180) { const a = r.x, b = r.d === 0 ? r.x + r.w : r.x - r.w; return [Math.min(a, b) / W, Math.max(a, b) / W]; }
    if (r.d === -90) return [(r.x - r.h) / W, r.x / W];
    if (r.d === 90) return [r.x / W, (r.x + r.h) / W];
    return [r.x / W, r.x / W];
  }
  if (r.d === -90 || r.d === 90) { const a = r.y, b = r.d === -90 ? r.y - r.w : r.y + r.w; return [Math.min(a, b) / H, Math.max(a, b) / H]; }
  if (r.d === 0) return [(r.y - r.h) / H, r.y / H];
  if (r.d === 180) return [r.y / H, (r.y + r.h) / H];
  return [r.y / H, r.y / H];
}

/**
 * The near edge of the title block: the empty gutter (no text across the
 * whole sheet) closest to the sheet number on the drawing's side, between
 * the strip's edge and the number — the space at the title block's border.
 * Returns the fraction where the title block begins, or null when there is
 * no such gutter (the strip is shared with the drawing).
 */
function titleBlockEdge(runs, axis, from, to, W, H) {
  if (!(to > from)) return null;
  const bins = 400;
  const step = (to - from) / bins;
  const used = new Uint8Array(bins);
  for (const r of runs) {
    const [a, b] = spanOf(r, axis, W, H);
    if (b < from || a > to) continue;
    for (let i = Math.max(0, Math.floor((a - from) / step)); i <= Math.min(bins - 1, Math.floor((b - from) / step)); i++) used[i] = 1;
  }
  // The gutter must be at least about a third of an inch on a 36-inch sheet.
  const need = Math.max(2, Math.ceil(0.008 / step));
  let run = 0;
  for (let i = bins - 1; i >= 0; i--) {
    if (!used[i]) { run++; if (run >= need) { let j = i; while (j > 0 && !used[j - 1]) j--; return from + (i + run) * step; } }
    else run = 0;
  }
  return null;
}

/**
 * The title block of a laid-out page: { number, title, project, revision,
 * revisionDate, date, revisions: [{ mark, date, what }], cover, indexRefs }
 * — each null (or empty) when it cannot be read with confidence. Text is
 * not yet scrubbed: the caller scrubs whatever it keeps.
 */
function titleBlock(page) {
  const empty = { number: null, title: null, project: null, candidates: [], revision: null, revisionDate: null, date: null, revisions: [], cover: false, indexRefs: 0 };
  const runs = runsOf(page);
  if (!runs.length) return empty;
  const lines = linesOf(runs);
  const strip = nearestCorner(lines.filter(inStrip), TB_MAX_LINES);
  const region = r => r.fx >= RIGHT_STRIP || r.fy >= BOTTOM_STRIP;
  const regionRuns = nearestCorner(runs.filter(r => region(r) && r.d != null), TB_MAX_RUNS);

  // Sheet number: the largest sheet-number-shaped text in the strips, nudged
  // up when a SHEET / DWG NO label sits beside it, and toward the corner.
  const labels = strip.filter(l => SHEET_LABEL_RE.test(l.text) && l.text.replace(SHEET_LABEL_RE, '').trim().length <= 12);
  let best = null;
  const consider = (text, unit, size) => {
    const no = sheetNumberIn(text);
    if (!no) return;
    const near = labels.some(lb => lb !== unit && Math.hypot(lb.cx - unit.cx, lb.cy - unit.cy) < 0.06);
    const labelled = SHEET_LABEL_RE.test(text);
    const corner = (unit.cx + unit.cy) / 2;
    const score = size * (1 + (near || labelled ? 0.5 : 0)) * (0.8 + 0.4 * corner);
    if (!best || score > best.score) best = { no, score, unit, size };
  };
  for (const l of strip) {
    consider(l.text, l, l.h);
    if (l.runs.length > 1 && l.runs.length <= TB_LINE_RUNS) for (const r of l.runs) consider(r.str, { cx: r.fx, cy: r.fy }, r.h);
  }
  // A bare number counts only beside a sheet label ("SHEET NO." then "3").
  for (const l of strip) {
    if (best) break;
    const t = l.text.trim();
    if (/^\d{1,3}$/.test(t) && labels.some(lb => follows({ lines: [l] }, lb))) best = { no: t, score: l.h, unit: l, size: l.h };
  }
  const numberLine = best && best.unit && best.unit.runs ? best.unit : null;
  const numberH = best ? best.size : 0;

  // The title block itself: the strip beyond the gutter nearest the number,
  // so the drawing's own labels that reach into the strip are left out.
  const W = Number(page.width), H = Number(page.height);
  let inBlock = l => inStrip(l);
  if (best && best.unit) {
    const nx = best.unit.runs ? Math.min(...best.unit.runs.map(r => spanOf(r, 'x', W, H)[0])) : best.unit.cx;
    const ny = best.unit.runs ? Math.min(...best.unit.runs.map(r => spanOf(r, 'y', W, H)[0])) : best.unit.cy;
    if (best.unit.cx >= RIGHT_STRIP) {
      const edge = titleBlockEdge(runs, 'x', RIGHT_STRIP - 0.08, nx, W, H);
      if (edge != null) inBlock = l => l.runs.every(r => spanOf(r, 'x', W, H)[0] >= edge - 0.002);
    } else if (best.unit.cy >= BOTTOM_STRIP) {
      const edge = titleBlockEdge(runs, 'y', BOTTOM_STRIP - 0.08, ny, W, H);
      if (edge != null) inBlock = l => l.runs.every(r => spanOf(r, 'y', W, H)[0] >= edge - 0.002);
    }
  }

  // Revision rows and the sheet's own date.
  const revisions = revisionRows(regionRuns, region);
  const revDates = [...new Set(revisions.slice(0, 200).map(rv => rv.date))];
  const revisionRuns = new Set();
  for (const r of regionRuns) {
    if (revDates.some(d => r.str.includes(d))) revisionRuns.add(r);
  }
  let date = null;
  const dateLines = strip.filter(l => inBlock(l) && DATE_RE.test(l.text) && !l.runs.some(r => revisionRuns.has(r)));
  const labelledDate = dateLines.find(l => /\bdate\b/i.test(l.text))
    || dateLines.find(l => strip.some(lb => /^\s*(?:issue\s+)?date\s*:?\s*$/i.test(lb.text) && follows({ lines: [l] }, lb)));
  const pick = labelledDate || dateLines.slice().sort((a, b) => (dateKey(DATE_RE.exec(b.text)[0]) || 0) - (dateKey(DATE_RE.exec(a.text)[0]) || 0))[0];
  if (pick) date = DATE_RE.exec(pick.text)[0];

  // Titles: blocks in the strips that are not the number, a label, a date,
  // a revision row, an address or a contact.
  const blocks = blocksOf(strip.filter(l => l !== numberLine && inBlock(l) && !l.runs.some(r => revisionRuns.has(r))));
  const usable = blocks.filter(b => {
    const t = b.text;
    if (t.length < 3 || isLabelText(t) || DATE_RE.test(t) || mostlyDigits(t) || looksLikeAddressOrContact(t)) return false;
    if (sheetNumberIn(t)) return false;
    if (!/[A-Za-z]{3}/.test(t)) return false;
    return true;
  });
  const labelOf = re => strip.filter(l => re.test(l.text));
  const after = re => {
    for (const lb of labelOf(re)) {
      const b = usable.filter(x => follows(x, lb)).sort((p, q) => q.h - p.h)[0];
      if (b) return b;
    }
    return null;
  };
  let titleB = after(SHEET_TITLE_LABEL_RE);
  let projectB = after(PROJECT_LABEL_RE);
  const big = usable.filter(b => b !== titleB && b !== projectB && (!numberH || b.h <= numberH * 1.05)).sort((p, q) => q.h - p.h);
  if (!titleB && big.length) {
    // The sheet title: of the two largest, the one nearer the sheet number.
    const top = big.slice(0, 2).filter(b => b.h >= 0.6 * big[0].h);
    const ref = best && best.unit ? best.unit : { cx: 1, cy: 1 };
    titleB = top.sort((p, q) => Math.hypot(p.cx - ref.cx, p.cy - ref.cy) - Math.hypot(q.cx - ref.cx, q.cy - ref.cy))[0] || null;
  }
  if (!projectB) {
    projectB = big.filter(b => b !== titleB && b.text.split(/\s+/).length >= 2 && b.h >= 0.25 * (titleB ? titleB.h : big[0] ? big[0].h : 0))
      .sort((p, q) => q.h - p.h)[0] || null;
  }

  // The latest revision: the row with the latest date, else the highest mark.
  let rev = null;
  for (const r of revisions) {
    if (!rev) { rev = r; continue; }
    const k = (r.key || 0) - (rev.key || 0);
    if (k > 0 || (k === 0 && markRank(r.mark) > markRank(rev.mark))) rev = r;
  }

  // A cover or an index: its title says so, its number is a zero sheet, or
  // its drawing area lists many sheet numbers.
  const refs = new Set();
  for (const l of lines) {
    if (inStrip(l) && l === numberLine) continue;
    const no = sheetNumberIn(l.text);
    if (no && !(numberLine && no === best.no && inStrip(l))) refs.add(no);
  }
  const k = best ? sheetKey(best.no) : null;
  const zero = Boolean(k && k.nums.every(n => n === 0));
  const title = titleB ? cap(titleB.text, 160) : null;
  const cover = Boolean((title && COVER_RE.test(title)) || zero || refs.size >= 6);

  const candidates = usable.filter(b => b !== titleB && b !== projectB && b.text.split(/\s+/).length >= 2)
    .sort((p, q) => q.h - p.h).slice(0, 4).map(b => cap(b.text, 200));
  return {
    number: best ? best.no : null,
    title,
    project: projectB ? cap(projectB.text, 200) : null,
    candidates,
    revision: rev ? rev.mark : null,
    revisionDate: rev ? rev.date : date,
    date,
    revisions: revisions.slice(0, 20).map(r => ({ mark: r.mark, date: r.date, what: r.what ? cap(r.what, 160) : null })),
    cover,
    indexRefs: refs.size,
  };
}

const markRank = m => (/^\d+$/.test(m) ? 1000 + Number(m) : String(m).charCodeAt(0));
const cap = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

// ── Projects in one upload ────────────────────────────────────────────────

const normProject = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();

/**
 * Sheets (in upload order: [{ number, project, cover, scan }]) grouped into
 * projects. Each sheet after the first is checked for three signs that a new
 * project starts with it: it is a cover or index; its number starts over
 * (the same discipline counting down, or a number already in the group); its
 * project title differs from the group's. A new group starts only where at
 * least two signs agree — one alone is as likely a misread title block or a
 * sheet out of order. The grouping is clear, fit to split one upload into
 * several sets, when there are at least two groups, each of at least two
 * sheets, and no scan (which says nothing about itself) sits beside a
 * boundary. maybeSeveral: not split, but some sign was seen.
 * → { groups: [[index, …], …], clear, signs: [[sign, …] per boundary], maybeSeveral }
 */
function groupSheets(sheets) {
  const groups = [];
  const signs = [];
  let cur = null;
  let seen = null;
  let lastKey = null;
  let project = null;
  let lone = 0;
  sheets.forEach((sh, i) => {
    const key = sh.number ? sheetKey(sh.number) : null;
    const proj = normProject(sh.project);
    const why = [];
    if (cur && cur.length) {
      if (sh.cover) why.push('cover');
      if (key && ((lastKey && key.prefix === lastKey.prefix && cmpNums(key, lastKey) < 0) || seen.has(String(sh.number).toUpperCase()))) why.push('restart');
      if (proj && project && proj !== project) why.push('project');
    }
    if (why.length === 1) lone++;
    if (!cur || why.length >= 2) {
      if (cur) signs.push(why);
      cur = [];
      groups.push(cur);
      seen = new Set();
      lastKey = null;
      project = null;
    }
    cur.push(i);
    if (sh.number) seen.add(String(sh.number).toUpperCase());
    if (key) lastKey = key;
    if (proj && !project) project = proj;
  });
  const scanAt = new Set(sheets.map((s, i) => (s.scan ? i : -1)).filter(i => i >= 0));
  const boundaryNearScan = groups.slice(1).some(g => scanAt.has(g[0]) || scanAt.has(g[0] - 1));
  const clear = groups.length >= 2 && groups.every(g => g.length >= 2) && !boundaryNearScan;
  return { groups: clear ? groups : [sheets.map((_, i) => i)], clear, signs, maybeSeveral: !clear && (groups.length >= 2 || lone > 0) };
}

/**
 * Each sheet's project title agreed across the whole upload. A sheet keeps
 * its own reading when another sheet read the same title, or when nothing
 * better is on offer; a sheet whose reading no other sheet shares (a
 * drawing's label that reached into its title block) takes, from the other
 * titles read on it, the one most other sheets picked as theirs. → [title | null].
 */
function agreedProjects(sheets) {
  const picks = new Map();
  for (const sh of sheets) {
    const t = normProject(sh.project);
    if (t) picks.set(t, (picks.get(t) || 0) + 1);
  }
  return sheets.map(sh => {
    const own = normProject(sh.project);
    if (own && (picks.get(own) || 0) >= 2) return sh.project;
    let pick = sh.project || null, n = 1;
    for (const o of sh.candidates || []) {
      const c = picks.get(normProject(o)) || 0;
      if (c > n) { pick = o; n = c; }
    }
    return pick;
  });
}

module.exports = {
  CONTACT, CONTACT_LINE_RE,
  scrubContacts, scrubValue,
  textLayer, titleBlock, groupSheets, agreedProjects,
  sheetNumberIn, sheetKey, dateKey, normProject,
  _test: { runsOf, linesOf, blocksOf, snapDir, frameOf, revisionRows, DATE_RE, SHEET_NO_RE },
};
