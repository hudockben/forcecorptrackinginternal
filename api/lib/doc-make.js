'use strict';

/**
 * Mathis makes a document (C): a PDF, an Excel workbook, a CSV or a Word file
 * from this turn's own query_data results, at the asker's level.
 *
 *   run(c, input)      make_document: the file, written as a draft only its
 *                      maker can open, for 24 hours. Never a change, so no
 *                      confirm card: the draft is not filed anywhere.
 *   readDraft(...)     GET /api/ai/mathis-library?draft=<id>[&part=<k>]: its
 *                      maker only, while their access still covers what it
 *                      was made from (the same judgement as their own earlier
 *                      answers). Every miss is one 404.
 *   sweepDrafts(...)   the cron's part: expired drafts out, in batches.
 *
 * Every figure in a file is a cell of a query_data result of this turn, read
 * by the engine at the asker's tier; the maker never reads again and has no
 * other source. A cell the level holds back prints "Not shown at your level"
 * (the engine's server-only `made`, never a 0 or a dash), a division left
 * out prints under its table, an unknown prints "—". The model's own words
 * (title, headings, paragraphs, captions) may hold no figure that is not in
 * the user's typed words or in a printed cell, and never a currency amount.
 * In a turn or conversation that read plans, every money column is dropped
 * whole and every word goes through planReview.dropMoney. A document for
 * someone outside the company carries no level words, no "Not included"
 * lines and no column with a held cell (the card says what was left out).
 *
 * The ZIP, XML escape and sheet-name rules are copies of the report engine's
 * (custom-reports-engine.js, a browser file outside the functions' bundle);
 * the CSV rules copy the widget's qCsv (mathis.js). Tests compare the bytes.
 * No package.
 */

const crypto = require('crypto');
const share = require('./mathis-share');
const pdf = require('./pdf');
const R = require('./mathis-actions/resolve');

const libraryOf = () => require('./mathis-library');
const planReviewOf = () => require('./plan-review');
const engineOf = () => require('./mathis-data/engine');

// ── Limits (the owner's Q2 and Q3) ─────────────────────────────────────────
const MB = 1024 * 1024;
const PDF_MAX_BYTES = 4 * MB;            // a made PDF
const FILE_MAX_BYTES = 5 * MB;           // a made workbook, CSV or Word file
const LIVE_MAX_BYTES = 25 * MB;          // one login's unexpired drafts
const DRAFTS_PER_DAY = 50;               // one login's drafts a day
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const PDF_LAUNCH_MS = 15000;             // Chrome's start, at most
const PDF_MIN_LEFT_MS = 75000;           // the turn's time a PDF needs left
const SWEEP_BATCH = 100;
const SWEEP_TIME_MS = 40000;
const TITLE_MAX = 120;
const PART_BYTES = 2 * MB;               // a stored part, as the library's
const TEXT_CHUNK = 50000;                // a stored text chunk
const MAX_BLOCKS = 40;
const MAX_TABLES = 10;
const MAX_TEXT = 4000;                   // one heading, paragraph or caption
const MAX_COLUMNS = 30;

// ── What a cell can say instead of a figure ───────────────────────────────
const HELD_WORDS = 'Not shown at your level';
const UNKNOWN_MARK = '—';
const UNKNOWN_LEGEND = '— means no value on file: unknown, not zero';
const UNREAD_WORDS = 'could not be read';
const PARTIAL_WORDS = 'Totals leave out figures not shown at your level.';
const PRICE_OUT = '[price left out]';
const MIXED_KEY = label => `"${HELD_WORDS}" under ${label} also counts entries with no ${label} on file.`;

const FORMATS = {
  pdf:  { ext: 'pdf',  label: 'PDF',   mime: 'application/pdf' },
  xlsx: { ext: 'xlsx', label: 'Excel', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  csv:  { ext: 'csv',  label: 'CSV',   mime: 'text/csv; charset=utf-8' },
  docx: { ext: 'docx', label: 'Word',  mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
};
const KINDS = ['report', 'list', 'rfq', 'letter', 'memo', 'other'];
const OUTSIDE_KINDS = new Set(['rfq', 'letter']);

// ── The sentences ─────────────────────────────────────────────────────────
const MSG = {
  notHere: 'A file can be made only in your own conversation in the Mathis console. Say so in one short line.',
  noLibrary: 'Making files needs the document library, which this login does not have. Say so in one short line.',
  onePerTurn: 'A file was already made for this question. Say so; the user can ask again for another.',
  today: `You have made ${DRAFTS_PER_DAY} files today. Ask again tomorrow, or save the ones you need.`,
  live: `Your unsaved files come to ${LIVE_MAX_BYTES / MB} MB. Save or wait for older ones to clear (24 hours), then ask again.`,
  pdfBig: `The PDF would be over ${PDF_MAX_BYTES / MB} MB. Narrow the question or ask for Excel instead.`,
  fileBig: `The file would be over ${FILE_MAX_BYTES / MB} MB. Narrow the question.`,
  time: 'The time for this question is nearly up: ask again to make the file.',
  pdfFail: 'The PDF could not be made right now. Ask for Word or Excel instead.',
  figure: f => `A figure in the text is not in the records in this file: ${f}.`,
  dollar: 'Dollar amounts go in table cells only, never in the text.',
  // A file for outside: a table left with no column, or grouped by a field
  // some of its entries hold back (said to the model, never in a file).
  outsideEmpty: 'Every column chosen for this table is not shown at your level on some rows, so the table cannot go to someone outside. Choose other columns.',
  outsideKey: label => `This table is grouped by ${label}, which is not shown at your level on some entries, so it cannot go to someone outside. Group it another way, or leave those entries out.`,
  kept: 'The file could not be kept just now. Ask again in a moment.',
  checkFail: 'The file could not be checked just now. Try again.',
  noDraft: 'No such draft.',
};

// ── Copies of the report engine's writers (custom-reports-engine.js) ──────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

// UTF-8 on Buffer: a lone surrogate becomes U+FFFD, as the engine's does.
const utf8 = s => Buffer.from(String(s), 'utf8');

/** A ZIP of stored entries, no dates, so the same entries give the same bytes. */
function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  files.forEach(f => {
    const name = utf8(f.name), data = Buffer.isBuffer(f.data) ? f.data : utf8(f.data);
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8);
    crc = (crc ^ 0xFFFFFFFF) >>> 0;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);   // local file header
    local.writeUInt16LE(20, 4);           // version needed
    local.writeUInt16LE(0x0800, 6);       // UTF-8 names
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); // stored: compressed = uncompressed
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    parts.push(local, data);
    const cd = Buffer.alloc(46 + name.length);
    cd.writeUInt32LE(0x02014b50, 0);      // central directory entry
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    name.copy(cd, 46);
    central.push(cd);
    offset += local.length + data.length;
  });
  const cdSize = central.reduce((t, c) => t + c.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);       // end of central directory
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat(parts.concat(central, [end]));
}

const xesc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  // XML 1.0 cannot carry these, and Excel refuses the whole file over one.
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');

function colName(n) {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// The engine's number formats: money and price as dollars, other figures to
// two places, dates as Dec 14, 2026.
const FMT = { money: '"$"#,##0.00;-"$"#,##0.00', number: '#,##0.00', date: 'mmm d, yyyy' };

// Excel's rules: ≤ 31 characters, none of []:*?/\, not blank, unique
// ignoring case.
function sheetName(raw, used) {
  let n = String(raw || '').replace(/[\[\]:*?\/\\\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^'+|'+$/g, '').trim();
  if (!n) n = 'Sheet';
  n = n.slice(0, 31).trim();
  const base = n;
  for (let i = 2; used.has(n.toLowerCase()); i++) {
    const suf = ` (${i})`;
    n = base.slice(0, 31 - suf.length).trim() + suf;
  }
  used.add(n.toLowerCase());
  return n;
}

// ── Copies of the widget's CSV rules (mathis.js qPlain, qCsv) ─────────────
const Q_NUMERIC = { number: true, money: true, price: true };
function qPlain(type, v) {
  if (v === null || v === undefined) return '';
  if (type === 'bool') return v ? 'Yes' : 'No';
  return String(v);
}
function csvCell(c, v) {
  let s = qPlain(c.type, v);
  // A figure goes over as the bare number (a negative one included). The
  // guard is on the VALUE: a text cell that starts with = + - @, a tab or a
  // return is a formula to Excel, so it goes with a leading quote mark.
  const figure = Q_NUMERIC[c.type] === true && typeof v === 'number' && isFinite(v);
  if (!figure && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ── Small helpers ─────────────────────────────────────────────────────────
const isStr = v => typeof v === 'string' && v.length > 0;
const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const cleanLine = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, ' ')
  .replace(/[ \t]+/g, ' ').trim().slice(0, max);
const cleanText = (s, max) => String(s == null ? '' : s).replace(/\r\n?/g, '\n')
  .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
function longDate(iso) {
  const m = ISO.exec(String(iso || ''));
  if (!m) return String(iso || '');
  return `${MONTHS[Number(m[2]) - 1] || m[2]} ${Number(m[3])}, ${m[1]}`;
}
function dateSerial(iso) {
  const m = ISO.exec(String(iso || ''));
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(t) ? Math.round(t / 86400000) + 25569 : null;
}
const toId = v => (/^\d{1,15}$/.test(String(v == null ? '' : v).trim()) ? Number(String(v).trim()) : null);
const toPartNo = v => (/^\d{1,4}$/.test(String(v == null ? '' : v).trim()) ? Number(String(v).trim()) : null);
const onlyKey = owner => ({ key: `only:${owner}` });

/** A cell's figure as printed in a PDF or Word file (and anchored on). */
function shown(type, v) {
  if (type === 'money') {
    const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${v < 0 ? '-' : ''}$${s}`;
  }
  if (type === 'price') {
    const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    return `${v < 0 ? '-' : ''}$${s}`;
  }
  if (type === 'number') return v.toLocaleString('en-US', { maximumFractionDigits: 4 });
  if (type === 'bool') return v ? 'Yes' : 'No';
  if (type === 'date') return longDate(v);
  return String(v);
}

// ── Tables ────────────────────────────────────────────────────────────────

/**
 * One table of the file, from one query_data result of this turn (`entry`,
 * as mathis-tools.js keeps it: { handle, dataset, made, digest }). Every
 * cell is { k, v, type, text }: k 'v' a figure, 'held', 'unknown', 'unread',
 * 'price' (a money column in a plan turn), or 'blank'.
 */
function buildTable(entry, block, opts) {
  const d = entry.digest || {};
  const m = entry.made || {};
  const allCols = Array.isArray(d.columns) ? d.columns : [];
  const byKey = new Map(allCols.map(c => [c.key, c]));
  const want = Array.isArray(block.columns) && block.columns.length ? block.columns : allCols.map(c => c.key);
  const grouped = Boolean(d.query && Array.isArray(d.query.group_by) && d.query.group_by.length);
  const money = new Set(Array.isArray(m.money) ? m.money : []);
  for (const c of allCols) if (c.type === 'money' || c.type === 'price') money.add(c.key);
  const pair = (i, k) => `${i}\u0000${k}`;
  const held = new Set((m.held || []).map(([i, k]) => pair(i, k)));
  const heldAll = new Set((m.heldAll || []).map(([i, k]) => pair(i, k)));
  const heldSome = new Set((m.heldSome || []).map(([i, k]) => pair(i, k)));
  // A group's key the level holds back: 'all' its rows, or 'some' (the rest
  // have no value on file). Either way it prints as held, never "—".
  const keyHeld = new Map((m.keysHeld || []).map(([i, k, how]) => [pair(i, k), how]));
  const keyCols = new Set(grouped ? d.query.group_by : []);
  const totalsAll = new Set(m.totalsHeldAll || []);
  const totalsSome = new Set(m.totalsHeldSome || []);
  const rows = Array.isArray(d.rows) ? d.rows : [];
  // A field the digest says could not be read: its blanks say so. The
  // engine names those columns (unreadMarks: a list's fields, a group's key
  // or sum), as the panel reads them, where unreadFigures says what could
  // not be read; a note that names the column itself counts too.
  const unreadNotes = Array.isArray(d.unreadFigures) ? d.unreadFigures.map(String) : [];
  const unreadMarked = new Set(unreadNotes.length && d.unreadMarks && typeof d.unreadMarks === 'object' && Array.isArray(d.unreadMarks.columns)
    ? d.unreadMarks.columns.map(String) : []);
  const unreadKey = c => unreadMarked.has(c.key)
    || unreadNotes.some(n => new RegExp(`(^|[^a-z0-9_])${c.key.replace(/[^a-z0-9_]/gi, '')}([^a-z0-9_]|$)`, 'i').test(n)
    || (isStr(c.label) && n.toLowerCase().includes(c.label.toLowerCase())));

  let cols = want.map(k => byKey.get(k)).filter(Boolean).slice(0, MAX_COLUMNS);
  const cellHeld = (i, k) => held.has(pair(i, k)) || heldAll.has(pair(i, k)) || heldSome.has(pair(i, k)) || keyHeld.has(pair(i, k));
  const touched = c => rows.some((r, i) => cellHeld(i, c.key)) || totalsAll.has(c.key) || totalsSome.has(c.key);
  const leftOut = [];
  let refused = null;
  if (opts.outside) {
    // A document for outside: a column with any held cell is left out whole,
    // and the card says what and why. A grouping the level holds back on
    // some entries cannot be left out (its rows would be nameless), and a
    // table with no column left is no table: both are refused.
    const want0 = cols.length;
    cols = cols.filter(c => {
      if (!touched(c)) return true;
      if (keyCols.has(c.key) && !refused) refused = MSG.outsideKey(cleanLine(c.label || c.key, 120));
      const n = rows.filter((r, i) => cellHeld(i, c.key)).length;
      leftOut.push(`${c.label || c.key} (not shown at your level on ${n || 'some'} ${n === 1 ? 'row' : 'rows'})`);
      return false;
    });
    if (!refused && want0 && !cols.length) refused = MSG.outsideEmpty;
  }
  const columns = cols.map(c => ({ key: c.key, label: cleanLine(c.label || c.key, 120), type: c.type || 'text',
    money: money.has(c.key), unread: unreadKey(c) }));

  const cellOf = (col, v, isHeld) => {
    if (opts.plan && col.money) return { k: 'price', type: col.type, text: PRICE_OUT };
    if (isHeld) return { k: 'held', type: col.type, text: HELD_WORDS };
    const empty = v === null || v === undefined || v === '' || (Q_NUMERIC[col.type] === true && !(typeof v === 'number' && isFinite(v)));
    if (empty) return col.unread ? { k: 'unread', type: col.type, text: UNREAD_WORDS } : { k: 'unknown', type: col.type, text: UNKNOWN_MARK };
    // A plan turn: a dollar amount written inside a text cell (a description,
    // a note) is left out too, however it is written.
    if (opts.plan && typeof v === 'string' && (col.type === 'text' || !col.type)) {
      const t = scrubMoney(v);
      return { k: 'v', type: col.type, v: t, text: t };
    }
    return { k: 'v', type: col.type, v, text: shown(col.type, v) };
  };
  const body = rows.map((r, i) => columns.map(col => cellOf(col, r ? r[col.key] : null,
    held.has(pair(i, col.key)) || heldAll.has(pair(i, col.key)) || keyHeld.has(pair(i, col.key)))));

  // The totals the engine worked over everything matched (a grouped result,
  // or a list whose dataset names a total), labelled in the first column.
  let total = null;
  const t = d.totals && typeof d.totals === 'object' ? d.totals : null;
  if (t && columns.some(c => Object.prototype.hasOwnProperty.call(t, c.key))) {
    const label = d.truncated ? (grouped ? `Total, all ${d.groupCount} groups` : `Total, all ${d.matchedRows} rows`) : 'Total';
    total = columns.map((col, ci) => {
      if (Object.prototype.hasOwnProperty.call(t, col.key)) return cellOf(col, t[col.key], totalsAll.has(col.key));
      return ci === 0 ? { k: 'label', type: 'text', text: label } : { k: 'blank', type: 'text', text: '' };
    });
    if (Object.prototype.hasOwnProperty.call(t, columns[0].key)) total.unshift({ k: 'label', type: 'text', text: label });
    if (total.length > columns.length) {
      // The first column is a total itself: the label gets a column of its own.
      columns.unshift({ key: '_total', label: '', type: 'text', money: false, unread: false });
      body.forEach(row => row.unshift({ k: 'blank', type: 'text', text: '' }));
    }
  }

  // The lines under the table.
  const notes = [];
  if (!opts.outside) {
    for (const e of Array.isArray(d.excludedDivisions) ? d.excludedDivisions : []) {
      if (!e || !isStr(String(e.division || ''))) continue;
      const why = cleanLine(e.reason || '', 400).replace(/[.\s]+$/, '');
      notes.push(`Not included: ${cleanLine(e.division, 240)}${why ? ` — ${why}` : ''}.`);
    }
    const partial = columns.some(c => rows.some((r, i) => heldSome.has(pair(i, c.key))) || totalsSome.has(c.key));
    if (partial && Array.isArray(d.heldFigures) && d.heldFigures.length) notes.push(PARTIAL_WORDS);
    // A group whose key is held on some entries and blank on the others: the
    // held words stand for both, and the line under the table says so.
    for (const col of columns) {
      if (rows.some((r, i) => keyHeld.get(pair(i, col.key)) === 'some')) notes.push(MIXED_KEY(col.label || col.key));
    }
  } else {
    for (const e of Array.isArray(d.excludedDivisions) ? d.excludedDivisions : []) {
      if (!e || !e.division) continue;
      const why = cleanLine(e.reason || '', 400).replace(/[.\s]+$/, '');
      leftOut.push(`${cleanLine(e.division, 240)}${why ? ` — ${why}` : ''}`);
    }
  }
  if (d.truncated) {
    notes.push(grouped
      ? `First ${rows.length} of ${d.groupCount} groups: narrow the question for the rest.`
      : `First ${rows.length} of ${d.matchedRows} rows: narrow the question for the rest.`);
  }
  if (d.loadCapped) notes.push('The read stopped at its row limit, so the totals are at least these figures.');
  const unreadable = Array.isArray(d.unreadable) ? d.unreadable.map(x => cleanLine(x, 240)).filter(Boolean) : [];
  if (unreadable.length) notes.push(`Could not be read just now, and not in these figures: ${unreadable.join('; ')}.`);
  for (const n of unreadNotes) notes.push(`Could not be read just now: ${cleanLine(n, 300).replace(/[.\s]+$/, '')}.`);

  return {
    type: 'table',
    ...(refused ? { refused } : {}),
    caption: block.caption || '',
    dataset: entry.dataset,
    label: cleanLine(d.label || entry.dataset || '', 120),
    divisions: Array.isArray(m.divisions) ? m.divisions.filter(isStr) : [],
    columns,
    rows: body,
    total,
    notes,
    leftOut,
  };
}

/** The counts the card shows, over the tables a format writes. */
function countsOf(tables, { totals = true } = {}) {
  let rows = 0, held = 0, unknown = 0;
  for (const t of tables) {
    rows += t.rows.length;
    for (const row of t.rows.concat(totals && t.total ? [t.total] : [])) {
      for (const cell of row) {
        if (cell.k === 'held') held++;
        else if (cell.k === 'unknown') unknown++;
      }
    }
  }
  return { rows, held, unknown };
}

const hasUnknown = t => t.rows.concat(t.total ? [t.total] : []).some(row => row.some(c => c.k === 'unknown'));
// A CSV has no totals row: its legend goes by its own rows.
const rowsUnknown = t => t.rows.some(row => row.some(c => c.k === 'unknown'));

// ── The model's words ─────────────────────────────────────────────────────
// A dollar amount, however it is written, is refused in the model's words:
// any currency sign ($500, 500$, € 40, ₹40, ¢40, US$ 40); a currency code
// beside a figure (USD 40, 40 EUR); "dollars", "euros" or "cents" anywhere
// ("12k dollars", "twelve thousand dollars", "thousands of dollars"), but
// "dollar amounts" and the like; "grand" or "bucks" after an amount ("12
// grand", "forty bucks").
const NUM_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty',
  'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'million', 'billion'];
const NUM_WORD = `(?:${NUM_WORDS.join('|')})`;
const CODES = '(?:usd|eur|gbp|cad|aud|mxn|jpy|chf|cny|inr)';
const MULT = '(?:k|mm|m|bn|thousand|million|billion)';
const CURRENCY_RES = [
  /\p{Sc}/u,
  new RegExp(`\\b(?:usd|us\\$)\\b|\\b${CODES}\\s*\\d|\\d[\\d,.]*\\s*${MULT}?\\s*${CODES}\\b|\\b${NUM_WORD}\\s+${CODES}\\b`, 'i'),
  /\b(?:dollars?|euros?|cents?)\b(?!\s+(?:amounts?|figures?|values?|totals?|columns?|signs?|terms|formats?)\b)/i,
  new RegExp(`(?:\\d[\\d,.]*\\s*${MULT}?|\\b${NUM_WORD})\\s+(?:grand|bucks?)\\b`, 'i'),
];
const FIGURE_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d*\.\d+|\d+/g;
// A figure with a multiplier after it is the figure it stands for: "12k" is
// 12,000, "1.5 million" 1,500,000 ("12 m" stays 12: a length).
const MULT_AFTER = [[/^\s?[kK]\b/, 1e3], [/^(?:M|MM)\b/, 1e6], [/^\s?(?:bn|BN)\b/, 1e9],
  [/^\s*thousand\b/i, 1e3], [/^\s*million\b/i, 1e6], [/^\s*billion\b/i, 1e9]];
// A figure written in words: checked like one written in figures when it is
// twenty or more, or names a hundred, thousand, million or billion ("four
// thousand three hundred twenty-one"); a small count in words is prose.
const WORD_VALUES = Object.fromEntries(NUM_WORDS.map((w, i) => [w, i <= 20 ? i : i <= 27 ? (i - 18) * 10 : null]));
const SCALES = { hundred: 100, thousand: 1e3, million: 1e6, billion: 1e9 };
const WORD_RUN_RE = new RegExp(`(?<![\\d.,]\\s*)\\b${NUM_WORD}(?:(?:\\s+|-)${NUM_WORD})*\\b`, 'gi');
function wordsValue(run) {
  let total = 0, cur = 0, counts = false;
  for (const w of run.toLowerCase().split(/[\s-]+/).filter(Boolean)) {
    if (SCALES[w]) {
      counts = true;
      if (w === 'hundred') cur = (cur || 1) * 100;
      else { total += (cur || 1) * SCALES[w]; cur = 0; }
    } else {
      const v = WORD_VALUES[w];
      if (v >= 20) counts = true;
      cur += v || 0;
    }
  }
  return counts ? total + cur : null;
}

/** The first problem with the model's words, or null. */
function wordsProblem(texts, anchors, typed) {
  for (const t of texts) if (CURRENCY_RES.some(re => re.test(String(t || '')))) return MSG.dollar;
  const said = String(typed || '').toLowerCase();
  for (const t of texts) {
    const s = String(t || '');
    let m;
    FIGURE_RE.lastIndex = 0;
    while ((m = FIGURE_RE.exec(s))) {
      const after = s.slice(m.index + m[0].length);
      const mult = MULT_AFTER.find(([re]) => re.test(after));
      const token = mult ? m[0] + after.match(mult[0])[0] : m[0];
      const n = Number(m[0].replace(/,/g, '')) * (mult ? mult[1] : 1);
      if (Number.isFinite(n) && !R.anchoredNumber(n, anchors) && !(mult && said.includes(token.toLowerCase()))) return MSG.figure(token.trim());
    }
    WORD_RUN_RE.lastIndex = 0;
    while ((m = WORD_RUN_RE.exec(s))) {
      const n = wordsValue(m[0]);
      if (n != null && !R.anchoredNumber(n, anchors) && !said.includes(m[0].toLowerCase())) return MSG.figure(m[0]);
    }
  }
  return null;
}

/**
 * A plan turn's text cell (a description, a note): every amount in a
 * currency, or written where the words say it is a price, left out —
 * planReview.dropMoney, then the currencies and amounts in words it does not
 * read, a number left before a sign it took out ("1,200$"), and a number with
 * a size word or letter ("45k", "1.2 million").
 */
const SCRUB_RES = [
  new RegExp(`\\p{Sc}\\s*\\d[\\d,.]*(?:\\s?${MULT}\\b)?`, 'giu'),
  new RegExp(`\\d[\\d,.]*\\s*${MULT}?\\s*\\p{Sc}`, 'giu'),
  new RegExp(`\\b(?:${CODES}|us\\$)\\s*\\d[\\d,.]*(?:\\s?${MULT}\\b)?|\\d[\\d,.]*\\s*${MULT}?\\s*${CODES}\\b`, 'gi'),
  new RegExp(`(?:\\d[\\d,.]*\\s*${MULT}?|\\b${NUM_WORD}(?:(?:\\s+|-)${NUM_WORD})*)\\s+(?:dollars?|euros?|cents?|grand|bucks?)\\b`, 'gi'),
  /\p{Sc}/gu,
];
// What dropMoney leaves of "1,200$" (it takes the sign out first): the number
// before the mark it put there; and of "Budget 45k": the size after it.
const LEFT_BEFORE_RE = new RegExp(`\\d[\\d,]*(?:\\.\\d+)?\\s*${MULT}?\\s*\\[price left out\\]`, 'gi');
const LEFT_AFTER_RE = /\[price left out\](?:\s?(?:thousand|million|billion)s?|k|mm?|bn)\b/gi;
// A number with a size word or letter ("45k", "3.5M", "1.2 million"), unless
// a unit of measure follows ("50k sq ft", "45k tons"). Stricter than a figure
// needs, never looser.
const SIZE_UNIT = '(?:sq|sf|lf|cy|cf|sy|ft|feet|foot|yds?|yards?|in|inch(?:es)?|mi|miles?|tons?|lbs?|pounds?|gal|gallons?|acres?|psi|ksi|kips?|loads?|units?|hrs?|hours?|days?|square|cubic|linear)';
const SIZE_RE = new RegExp(`(?<![\\w.,])\\d[\\d,]*(?:\\.\\d+)?\\s?(?:[kK]|M{1,2}|(?:million|billion|thousand)s?)\\b(?!\\s*${SIZE_UNIT}\\b)`, 'gi');
function scrubMoney(v) {
  let t = planReviewOf().dropMoney(String(v == null ? '' : v));
  t = t.replace(LEFT_BEFORE_RE, PRICE_OUT).replace(LEFT_AFTER_RE, PRICE_OUT);
  for (const re of SCRUB_RES) t = t.replace(re, PRICE_OUT);
  // "2.5 mm" or "100 m" (lower case) is a length, not a size.
  return t.replace(SIZE_RE, m => (/^\d[\d,]*(?:\.\d+)?\s?m{1,2}$/.test(m) ? m : PRICE_OUT));
}

// "for Acme Stone Co.", "a letter to the supplier": an outside recipient.
const OUTSIDE_NOUN_RE = /\b(?:to|for)\s+(?:the\s+|our\s+|a\s+|an\s+|this\s+|that\s+|their\s+)?(?:suppliers?|vendors?|gcs?|g\.c\.|general\s+contractors?|contractors?|sub-?contractors?|subs|customers?|clients?|owners?|architects?|engineers?|inspectors?|city|town|county|state|landlord)\b/i;
const NAME = "[A-Z][\\w&'.-]*(?:\\s+[A-Z][\\w&'.-]*){0,5}";
const ENDINGS = '(?:Co\\.?|Company|Inc\\.?|LLC|L\\.L\\.C\\.|Ltd\\.?|Corp\\.?|Corporation|Builders|Construction|Contractors?|Supply|Suppliers?|Aggregates'
  + '|Materials|Group|Partners|Paving|Stone|Concrete|Asphalt|Excavating|Excavation|Landscaping|Hauling|Trucking|Sand|Gravel|Industries'
  + '|Enterprises|Services|Associates|Engineering|Engineers|Architects|Developers|Development|Properties|Homes|Sitework|Electric|Plumbing'
  + '|Mechanical|Rentals|Equipment)';
const OUTSIDE_NAME_RE = new RegExp(`\\b(?:to|for)\\s+((?:[A-Z][\\w&'.-]*\\s+){1,5}${ENDINGS})(?=$|[\\s.,;:!?])`, 'g');
// Sending it somewhere: "… to send to Acme Stone", "a PDF I can email to
// Acme", "send Acme Stone Co. a PDF of the hauls".
const anyCase = w => w.replace(/[a-z]/g, ch => `[${ch}${ch.toUpperCase()}]`);
const SEND_VERB = `(?:${['send', 'sends', 'sending', 'sent', 'email', 'emails', 'emailing', 'emailed', 'e-mail', 'e-mailing', 'mail', 'mailing',
  'forward', 'forwarding', 'fax', 'faxing', 'submit', 'submitting', 'give', 'giving', 'hand', 'handing'].map(anyCase).join('|')})`;
const SEND_TO_RE = new RegExp(`\\b${SEND_VERB}\\b[^.!?;\\n]*?\\b(?:to|for)\\s+(?:the\\s+)?(${NAME})`, 'g');
const SEND_NAME_RE = new RegExp(`\\b${SEND_VERB}\\s+(${NAME})\\s+(?:a|an|the|this|that|these|those|it|them|our|my|some|over)\\b`, 'g');
// Words that name the company's own divisions, people's own pronouns, the
// app and the file kinds: a "recipient" made only of these is inside.
const INSIDE_WORDS = new Set(['turf', 'paving', 'kiewit', 'pinetree', 'mansio', 'trucking', 'dust', 'control', 'quarry', 'intercompany',
  'payroll', 'general', 'purchasing', 'scheduler', 'mathis', 'job', 'jobs', 'division', 'divisions', 'office', 'po', 'pos', 'i', 'me', 'myself',
  'excel', 'word', 'pdf', 'csv', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'january', 'february', 'march',
  'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'management', 'level']);
const outsideName = name => String(name || '').split(/\s+/).map(w => w.toLowerCase().replace(/[^a-z0-9&]/g, '')).filter(Boolean)
  .some(w => !INSIDE_WORDS.has(w));
function outsideWords(message) {
  const t = String(message || '');
  if (OUTSIDE_NOUN_RE.test(t)) return true;
  for (const re of [OUTSIDE_NAME_RE, SEND_TO_RE, SEND_NAME_RE]) {
    for (const m of t.matchAll(re)) if (outsideName(m[1])) return true;
  }
  return false;
}

/** A title made safe as a file name: no path characters, 120 at most. */
function fileNameOf(title, ext) {
  const base = String(title || '').replace(/[\\/:*?"<>|\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, TITLE_MAX).replace(/^[.\s]+|[.\s]+$/g, '');
  return `${base || 'Document'}.${ext}`;
}

// ── The letterhead (the owner's Q1) ───────────────────────────────────────

/** A logo's bytes only as PNG or JPEG, by their own first bytes. */
function logoData(b64) {
  if (!isStr(b64) || b64.length > 2 * MB) return null;
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch { return null; }
  if (buf.length < 8) return null;
  const png = buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
  const jpeg = buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  if (!png && !jpeg) return null;
  return `data:${png ? 'image/png' : 'image/jpeg'};base64,${buf.toString('base64')}`;
}

/**
 * The company's report branding (Manage System), its own company only: the
 * display name, the logo and a contact line; with no row (or no table), the
 * company's name; with neither, its code.
 */
async function readLetterhead(sql, companyCode) {
  const co = String(companyCode || '').toUpperCase();
  let name = '', logo = null, contact = '';
  try {
    const rows = await sql`
      SELECT display_name, logo_base64, phone, email, website, address
        FROM company_branding WHERE company_code = ${co} AND division = ''`;
    const b = rows[0];
    if (b) {
      name = cleanLine(b.display_name, 120);
      logo = logoData(b.logo_base64);
      contact = [b.address, b.phone, b.email, b.website].map(x => cleanLine(x, 160)).filter(Boolean).join(' · ');
    }
  } catch (err) {
    console.error('[doc-make] branding not read, using the company name:', err.message);
  }
  if (!name) {
    try {
      const rows = await sql`SELECT name FROM companies WHERE code = ${co}`;
      name = cleanLine(rows[0] && rows[0].name, 120);
    } catch (err) {
      console.error('[doc-make] company name not read:', err.message);
    }
  }
  return { name: name || co, logo, contact };
}

// ── Writers ───────────────────────────────────────────────────────────────

/** Excel: a sheet per table, the words before a table above it. */
function xlsx(doc) {
  const used = new Set();
  const sheets = [];
  let pending = [];
  for (const b of doc.blocks) {
    if (b.type === 'table') {
      sheets.push({ name: sheetName(b.caption || b.label || doc.title, used), before: pending, table: b, after: [] });
      pending = [];
    } else pending.push(b);
  }
  if (!sheets.length) sheets.push({ name: sheetName(doc.title, used), before: pending, table: null, after: [] });
  else sheets[sheets.length - 1].after = pending;

  // Styles: 1 header, 2 money, 3 number, 4 date, 5 title, 6 note, 7 bold.
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    // A plan turn's file has no dollar format at all (its money cells are words).
    + `<numFmts count="3"><numFmt numFmtId="164" formatCode="${xesc(doc.plan ? FMT.number : FMT.money)}"/><numFmt numFmtId="165" formatCode="${xesc(FMT.number)}"/><numFmt numFmtId="166" formatCode="${xesc(FMT.date)}"/></numFmts>`
    + '<fonts count="4">'
    + '<font><sz val="11"/><color rgb="FF1F2937"/><name val="Calibri"/><family val="2"/></font>'
    + '<font><b/><sz val="11"/><color rgb="FF1F2937"/><name val="Calibri"/><family val="2"/></font>'
    + '<font><b/><sz val="14"/><color rgb="FF15803D"/><name val="Calibri"/><family val="2"/></font>'
    + '<font><i/><sz val="9"/><color rgb="FF475569"/><name val="Calibri"/><family val="2"/></font>'
    + '</fonts>'
    + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFE8F5E9"/><bgColor indexed="64"/></patternFill></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="8">'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>'
    + '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    + '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    + '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    + '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
    + '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
    + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>'
    + '</cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>';
  const S = { header: 1, money: 2, number: 3, date: 4, title: 5, note: 6, bold: 7 };

  const cellXml = (ref, c) => {
    if (!c) return '';
    const st = c.s ? ` s="${c.s}"` : '';
    if (typeof c.v === 'number') return isFinite(c.v) ? `<c r="${ref}"${st}><v>${Math.round(c.v * 1e6) / 1e6}</v></c>` : `<c r="${ref}"${st}/>`;
    if (c.v == null || c.v === '') return c.s ? `<c r="${ref}"${st}/>` : '';
    return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${xesc(c.v)}</t></is></c>`;
  };
  const xCell = cell => {
    if (cell.k !== 'v') return { v: cell.text };
    if (cell.type === 'money' || cell.type === 'price') return { v: cell.v, s: S.money };
    if (cell.type === 'number') return { v: cell.v, s: S.number };
    if (cell.type === 'date') { const n = dateSerial(cell.v); return n == null ? { v: String(cell.v) } : { v: n, s: S.date }; }
    if (cell.type === 'bool') return { v: cell.v ? 'Yes' : 'No' };
    return { v: String(cell.v) };
  };
  const words = list => list.flatMap(b => String(b.text || '').split('\n').map(line => ({ cells: [{ v: line, s: b.type === 'heading' ? S.bold : 0 }] })));

  const built = sheets.map(sh => {
    const rows = [
      { cells: [{ v: doc.letterhead.name, s: S.bold }] },
      { cells: [{ v: doc.title, s: S.title }] },
      { cells: [{ v: doc.prepared, s: S.note }] },
      { cells: [] },
    ].concat(words(sh.before));
    let headRow = 0;
    const widths = [];
    const t = sh.table;
    if (t) {
      if (t.caption) rows.push({ cells: [{ v: t.caption, s: S.bold }] });
      rows.push({ cells: t.columns.map(c => ({ v: c.label, s: S.header })) });
      headRow = rows.length;
      t.columns.forEach((c, i) => { widths[i] = Math.max(10, Math.min(40, (c.label || '').length + 2)); });
      for (const row of t.rows.concat(t.total ? [t.total] : [])) {
        rows.push({ cells: row.map((cell, i) => {
          widths[i] = Math.max(widths[i] || 10, Math.min(50, String(cell.text || '').length + 2));
          return xCell(cell);
        }) });
      }
      const lines = t.notes.concat(hasUnknown(t) ? [UNKNOWN_LEGEND] : []);
      if (lines.length) { rows.push({ cells: [] }); lines.forEach(l => rows.push({ cells: [{ v: l, s: S.note }] })); }
    }
    if (sh.after.length) { rows.push({ cells: [] }); words(sh.after).forEach(r => rows.push(r)); }
    if (!widths.length) widths.push(90);
    const ncol = Math.max(1, widths.length);
    const pane = headRow
      ? `<pane ySplit="${headRow}" topLeftCell="A${headRow + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A${headRow + 1}" sqref="A${headRow + 1}"/>`
      : '';
    const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
      + `<dimension ref="A1:${colName(ncol)}${Math.max(1, rows.length)}"/>`
      + `<sheetViews><sheetView${sh === sheets[0] ? ' tabSelected="1"' : ''} workbookViewId="0">${pane}</sheetView></sheetViews>`
      + '<sheetFormatPr defaultRowHeight="15"/>'
      + '<cols>' + widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('') + '</cols>'
      + '<sheetData>' + rows.map((row, i) => `<row r="${i + 1}">`
        + (row.cells || []).map((c, ci) => cellXml(colName(ci + 1) + (i + 1), c)).join('') + '</row>').join('') + '</sheetData>'
      + '<pageMargins left="0.4" right="0.4" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>'
      + `<pageSetup orientation="${ncol > 7 ? 'landscape' : 'portrait'}" fitToWidth="1" fitToHeight="0"/>`
      + '</worksheet>';
    return { name: sh.name, xml, head: headRow };
  });

  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const ct = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const qn = n => `'${n.replace(/'/g, "''")}'`;
  const defined = built.map((sh, i) => (sh.head
    ? `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">${xesc(qn(sh.name))}!$${sh.head}:$${sh.head}</definedName>` : '')).join('');
  return zip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + `<Override PartName="/xl/workbook.xml" ContentType="${ct}.sheet.main+xml"/>`
      + built.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${ct}.worksheet+xml"/>`).join('')
      + `<Override PartName="/xl/styles.xml" ContentType="${ct}.styles+xml"/>`
      + '</Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + `<Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/>`
      + '</Relationships>' },
    { name: 'xl/workbook.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}">`
      + '<bookViews><workbookView activeTab="0"/></bookViews><sheets>'
      + built.map((sh, i) => `<sheet name="${xesc(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')
      + '</sheets>' + (defined ? `<definedNames>${defined}</definedNames>` : '')
      + '<calcPr calcId="124519" fullCalcOnLoad="1"/></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + built.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
      + `<Relationship Id="rId${built.length + 1}" Type="${rel}/styles" Target="styles.xml"/>`
      + '</Relationships>' },
    { name: 'xl/styles.xml', data: styles },
  ].concat(built.map((sh, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sh.xml }))));
}

/**
 * CSV: the first table only, UTF-8 with a BOM, the widget's rules; the lines
 * under the table and the legend after it. No letterhead line: a CSV row
 * would be read as data.
 */
function csv(table) {
  const head = table.columns.map(c => csvCell({ type: 'text' }, c.label || c.key)).join(',');
  const out = [head];
  for (const row of table.rows) {
    out.push(row.map((cell, i) => (cell.k === 'v'
      ? csvCell(table.columns[i], cell.v)
      : csvCell({ type: 'text' }, cell.text))).join(','));
  }
  const lines = table.notes.concat(rowsUnknown(table) ? [UNKNOWN_LEGEND] : []);
  for (const l of lines) out.push(csvCell({ type: 'text' }, l));
  return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), utf8(out.join('\r\n'))]);
}

/** Word: minimal OOXML on the same ZIP. The company name heads the page. */
function docx(doc) {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const run = (text, rPr) => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${xesc(text)}</w:t></w:r>`;
  const para = (text, style, extra) => String(text == null ? '' : text).split('\n')
    .map(line => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${extra || ''}</w:pPr>${line ? run(line) : ''}</w:p>`).join('');
  const wide = doc.blocks.some(b => b.type === 'table' && b.columns.length > 6);
  const pageW = wide ? 15840 : 12240, pageH = wide ? 12240 : 15840, margin = 1080;
  const tableXml = t => {
    const width = Math.floor((pageW - 2 * margin) / Math.max(1, t.columns.length));
    const tc = (cell, opts) => `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${opts.fill ? '<w:shd w:val="clear" w:color="auto" w:fill="E8F5E9"/>' : ''}</w:tcPr>`
      + `<w:p><w:pPr><w:spacing w:before="0" w:after="0"/>${opts.right ? '<w:jc w:val="right"/>' : ''}</w:pPr>`
      + (cell.text ? run(cell.text, opts.bold ? '<w:b/>' : (cell.k !== 'v' && cell.k !== 'label' && cell.k !== 'blank' ? '<w:i/><w:color w:val="475569"/>' : '')) : '')
      + '</w:p></w:tc>';
    const right = (cell, col) => cell.k === 'v' && Q_NUMERIC[col.type] === true;
    const border = s => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>`;
    return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders>`
      + '<w:tblLayout w:type="fixed"/></w:tblPr>'
      + `<w:tblGrid>${t.columns.map(() => `<w:gridCol w:w="${width}"/>`).join('')}</w:tblGrid>`
      + `<w:tr><w:trPr><w:tblHeader/></w:trPr>${t.columns.map(c => tc({ k: 'label', text: c.label }, { bold: true, fill: true })).join('')}</w:tr>`
      + t.rows.map(row => `<w:tr>${row.map((cell, i) => tc(cell, { right: right(cell, t.columns[i]) })).join('')}</w:tr>`).join('')
      + (t.total ? `<w:tr>${t.total.map((cell, i) => tc(cell, { bold: cell.k === 'v' || cell.k === 'label', right: right(cell, t.columns[i]) })).join('')}</w:tr>` : '')
      + '</w:tbl>';
  };
  const unknownAnywhere = doc.blocks.some(b => b.type === 'table' && hasUnknown(b));
  const body = para(doc.letterhead.name, 'Company') + para(doc.title, 'Title') + para(doc.prepared, 'Note')
    + doc.blocks.map(b => {
      if (b.type === 'heading') return para(b.text, 'Heading1');
      if (b.type === 'paragraph') return para(b.text, null);
      return (b.caption ? para(b.caption, 'Heading2') : '') + tableXml(b) + b.notes.map(n => para(n, 'Note')).join('');
    }).join('')
    + (unknownAnywhere ? para(UNKNOWN_LEGEND, 'Note') : '')
    + `<w:sectPr><w:pgSz w:w="${pageW}" w:h="${pageH}"${wide ? ' w:orient="landscape"' : ''}/>`
    + `<w:pgMar w:top="${margin}" w:right="${margin}" w:bottom="${margin}" w:left="${margin}" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;
  const style = (id, name, rPr, pPr) => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/><w:basedOn w:val="Normal"/><w:qFormat/>`
    + `${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}<w:rPr>${rPr}</w:rPr></w:style>`;
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<w:styles xmlns:w="${W}">`
    + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="20"/><w:color w:val="1F2937"/></w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:after="120"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + style('Company', 'Company', '<w:b/><w:sz w:val="22"/><w:color w:val="0F172A"/>')
    + style('Title', 'Title', '<w:b/><w:sz w:val="34"/><w:color w:val="15803D"/>', '<w:spacing w:before="120" w:after="40"/>')
    + style('Heading1', 'heading 1', '<w:b/><w:sz w:val="26"/><w:color w:val="15803D"/>', '<w:keepNext/><w:spacing w:before="240" w:after="80"/>')
    + style('Heading2', 'heading 2', '<w:b/><w:sz w:val="22"/><w:color w:val="1F2937"/>', '<w:keepNext/><w:spacing w:before="200" w:after="60"/>')
    + style('Note', 'Note', '<w:sz w:val="17"/><w:color w:val="475569"/>', '<w:spacing w:before="40" w:after="40"/>')
    + '</w:styles>';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
      + '</Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + `<Relationship Id="rId1" Type="${rel}/officeDocument" Target="word/document.xml"/>`
      + '</Relationships>' },
    { name: 'word/_rels/document.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + `<Relationship Id="rId1" Type="${rel}/styles" Target="styles.xml"/>`
      + '</Relationships>' },
    { name: 'word/document.xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + `<w:document xmlns:w="${W}" xmlns:r="${rel}"><w:body>${body}</w:body></w:document>` },
    { name: 'word/styles.xml', data: styles },
  ]);
}

/** The PDF's HTML: every value escaped here, at build time. */
function pdfHtml(doc) {
  const wide = doc.blocks.some(b => b.type === 'table' && b.columns.length > 7);
  const mast = doc.letterhead;
  const cellHtml = (cell, col) => {
    const cls = cell.k === 'v' ? (Q_NUMERIC[col.type] === true ? ' class="n"' : '')
      : cell.k === 'held' ? ' class="held"' : (cell.k === 'unknown' || cell.k === 'unread' || cell.k === 'price') ? ' class="unk"' : '';
    return `<td${cls}>${esc(cell.text)}</td>`;
  };
  const tableHtml = t => (t.caption ? `<div class="caption">${esc(t.caption)}</div>` : '')
    + '<table><thead><tr>' + t.columns.map(c => `<th${Q_NUMERIC[c.type] === true ? ' class="n"' : ''}>${esc(c.label)}</th>`).join('') + '</tr></thead><tbody>'
    + t.rows.map(row => `<tr>${row.map((cell, i) => cellHtml(cell, t.columns[i])).join('')}</tr>`).join('')
    + (t.total ? `<tr class="total">${t.total.map((cell, i) => cellHtml(cell, t.columns[i])).join('')}</tr>` : '')
    + '</tbody></table>'
    + t.notes.map(n => `<div class="note">${esc(n)}</div>`).join('');
  const unknownAnywhere = doc.blocks.some(b => b.type === 'table' && hasUnknown(b));
  return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + esc(doc.title) + '</title><style>'
    + `@page{size:Letter${wide ? ' landscape' : ''};margin:0.6in 0.5in}`
    + 'body{font-family:Helvetica,Arial,sans-serif;color:#1f2937;font-size:10pt;margin:0}'
    + '.mast{display:flex;align-items:center;gap:12px;border-bottom:2px solid #15803d;padding-bottom:8px;margin-bottom:12px}'
    + '.mast img{max-height:48px;max-width:160px}.mast .name{font-size:14pt;font-weight:700;color:#0f172a}'
    + '.mast .contact{font-size:8.5pt;color:#475569;margin-top:2px}'
    + 'h1{font-size:16pt;color:#15803d;margin:0 0 2px}.prepared{font-size:9pt;color:#475569;margin-bottom:14px}'
    + 'h2{font-size:12pt;color:#15803d;margin:16px 0 6px}p{margin:0 0 8px;line-height:1.4;white-space:pre-wrap}'
    + 'table{border-collapse:collapse;width:100%;margin:6px 0;font-size:9pt}thead{display:table-header-group}'
    + 'th{background:#f0fdf4;color:#14532d;text-align:left;border:1px solid #cbd5e1;padding:4px 6px}'
    + 'td{border:1px solid #e2e8f0;padding:3px 6px;vertical-align:top}th.n,td.n{text-align:right}'
    + 'td.held,td.unk{color:#64748b;font-style:italic}tr.total td{font-weight:700;background:#f8fafc}'
    + '.caption{font-weight:700;margin-top:12px}.note{font-size:8.5pt;color:#475569;margin:2px 0}'
    + '</style></head><body>'
    + '<div class="mast">' + (mast.logo ? `<img src="${esc(mast.logo)}" alt="">` : '')
    + `<div><div class="name">${esc(mast.name)}</div>${mast.contact ? `<div class="contact">${esc(mast.contact)}</div>` : ''}</div></div>`
    + `<h1>${esc(doc.title)}</h1><div class="prepared">${esc(doc.prepared)}</div>`
    + doc.blocks.map(b => (b.type === 'heading' ? `<h2>${esc(b.text)}</h2>` : b.type === 'paragraph' ? `<p>${esc(b.text)}</p>` : tableHtml(b))).join('')
    + (unknownAnywhere ? `<div class="note">${esc(UNKNOWN_LEGEND)}</div>` : '')
    + '</body></html>';
}

/**
 * The text the maker wrote, kept beside the bytes (saving never reads the
 * file again): only what the file itself holds. A CSV holds its one table's
 * header, rows, the lines under it and the legend, nothing else.
 */
function docText(doc, tables) {
  if (doc.format === 'csv') {
    const t = (tables || []).find(b => b && b.type === 'table');
    if (!t) return '';
    const lines = [t.columns.map(c => c.label).join('\t')]
      .concat(t.rows.map(row => row.map(c => c.text).join('\t')), t.notes, rowsUnknown(t) ? [UNKNOWN_LEGEND] : []);
    return lines.join('\n').trim();
  }
  const out = [doc.letterhead.name, doc.title, doc.prepared, ''];
  const only = tables ? new Set(tables) : null;
  for (const b of doc.blocks) {
    if (b.type !== 'table') { out.push(b.text, ''); continue; }
    if (only && !only.has(b)) continue;
    if (b.caption) out.push(b.caption);
    out.push(b.columns.map(c => c.label).join('\t'));
    for (const row of b.rows.concat(b.total ? [b.total] : [])) out.push(row.map(c => c.text).join('\t'));
    out.push(...b.notes, '');
  }
  if (doc.blocks.some(b => b.type === 'table' && (!only || only.has(b)) && hasUnknown(b))) out.push(UNKNOWN_LEGEND);
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ── One PDF render at a time per instance ─────────────────────────────────
let queue = Promise.resolve();
function inQueue(fn) {
  const run = queue.then(fn, fn);
  queue = run.then(() => {}, () => {});
  return run;
}
// A test stands in for the renderer here.
const _deps = { render: (html, opts) => pdf.renderHtmlToPdf(html, opts) };

// ── What a draft was made from (the turn's keys) ──────────────────────────
const TIER_RANK = { sales: 1, basic: 2, full: 3 };
const isMarker = key => key.startsWith(share.MARKERS.inhref) || key.startsWith(share.MARKERS.ver);

/**
 * The made keys, whether the turn or its conversation read plans, and the
 * outside material the turn carried. No key is lowered: every record the
 * turn ledger holds so far, the attachments' doc: keys, the context's and
 * the question's division keys, and the stored keys of every earlier answer
 * replayed into this turn (and of the answers those were given, and their
 * questions' attachments), never the inhref: markers themselves.
 */
async function sourcesOf(c) {
  const mt = c.makeTurn;
  const authz = c.authz;
  const owner = authz.userId;
  const recs = [];
  const add = list => {
    for (const r of list || []) {
      const x = typeof r === 'string' ? { key: r } : r;
      if (!x || !isStr(x.key) || isMarker(x.key)) continue;
      recs.push({ m: 'a', ref: 'mk', key: x.key, doc: x.doc != null ? x.doc : null,
        detail: x.detail && typeof x.detail === 'object' && !Array.isArray(x.detail) ? x.detail : null });
    }
  };
  let plan = Boolean(mt.planTurn);
  let replayed = false;
  // Some of what the turn carried could not be keyed (the ledger or the
  // conversation's keys not read, an earlier answer replayed with none): the
  // keys alone cannot say what the file holds, so its read also needs the
  // access mark unchanged (keys_tracked false).
  let untracked = false;
  try { add(mt.ledger && typeof mt.ledger._records === 'function' ? mt.ledger._records() : []); }
  catch { add([onlyKey(owner)]); untracked = true; }
  const turnDocs = new Set();
  for (const a of Array.isArray(mt.attachments) ? mt.attachments : []) {
    const id = Number(a && a.id);
    if (Number.isSafeInteger(id) && id > 0) { add([{ key: `doc:${id}`, doc: id }]); turnDocs.add(id); }
    else add([onlyKey(owner)]);
  }
  try {
    add(share.divKeys(Array.isArray(mt.focusDivisions) ? mt.focusDivisions : [], authz, owner));
    if (mt.pageDivision && share.heldThen(authz, mt.pageDivision)) add([{ key: `n:${mt.pageDivision}` }]);
    add(share.scanDivisions(String(mt.question || ''), authz));
  } catch { add([onlyKey(owner)]); untracked = true; }
  for (const r of recs) {
    const p = r.key.split(':');
    if (p[0] === 'doc' && p.length === 2 && /^\d+$/.test(p[1])) turnDocs.add(Number(p[1]));
  }

  // Every message of the conversation, its keys whole (one statement).
  let msgs = [];
  if (mt.threadId) {
    try {
      const rows = await c.sql`
        SELECT m.id, m.role, m.turn_no, m.sources_recorded, s.ref, s.source_key, s.detail
          FROM mathis_messages m
          JOIN mathis_threads t ON t.id = m.thread_id
          LEFT JOIN mathis_turn_sources s ON s.message_id = m.id
         WHERE m.thread_id = ${mt.threadId}
           AND t.company_code = ${authz.companyCode} AND t.user_id = ${authz.userId}
         ORDER BY m.id, s.ref, s.source_key`;
      const by = new Map();
      for (const r of rows) {
        const id = Number(r.id);
        if (!Number.isSafeInteger(id)) continue;
        if (!by.has(id)) {
          by.set(id, { id, role: r.role, turnNo: r.turn_no == null ? null : Number(r.turn_no),
            sourcesRecorded: r.sources_recorded === true, keys: [] });
        }
        if (isStr(r.source_key) && isStr(r.ref)) {
          let detail = r.detail;
          if (typeof detail === 'string') { try { detail = JSON.parse(detail); } catch { detail = null; } }
          by.get(id).keys.push({ ref: r.ref, key: r.source_key, detail: detail && typeof detail === 'object' ? detail : null });
        }
      }
      msgs = [...by.values()].sort((a, b) => a.id - b.id);
    } catch (err) {
      // The earlier answers' keys could not be read: the file is its
      // maker's only, and read as a plan turn.
      console.error('[doc-make] conversation keys not read:', err.message);
      add([onlyKey(owner)]);
      plan = true;
      untracked = true;
    }
  }
  const byId = new Map(msgs.map(m => [m.id, m]));
  const questionOf = m => {
    if (m.turnNo != null) {
      const q = msgs.find(x => x.role === 'user' && x.turnNo === m.turnNo);
      if (q) return q;
    }
    let q = null;
    for (const x of msgs) { if (x.id >= m.id) break; if (x.role === 'user') q = x; }
    return q;
  };
  const queue2 = (Array.isArray(mt.replayedAnswerIds) ? mt.replayedAnswerIds : []).map(Number);
  const seen = new Set();
  while (queue2.length) {
    const id = queue2.shift();
    if (!Number.isSafeInteger(id) || seen.has(id)) continue;
    seen.add(id);
    const m = byId.get(id);
    if (!m || !share.isTracked(m)) {
      // An answer replayed with no keys: it may hold anything, so the file
      // is its maker's only, read as a plan turn, and opened only while the
      // maker's access mark is what it was.
      add([onlyKey(owner)]);
      plan = true;
      untracked = true;
      continue;
    }
    replayed = true;
    add(m.keys);
    const q = questionOf(m);
    if (q && share.isTracked(q)) add(q.keys.filter(k => k.ref === 'a'));
    for (const k of m.keys) {
      if (k.key.startsWith(share.MARKERS.inhref)) queue2.push(Number(k.key.slice(share.MARKERS.inhref.length)));
    }
  }

  // Plans: a doc: key, in this turn or on any message of the conversation,
  // whose document is a plan set, or one whose kind cannot be told (a plan
  // tool used this turn has already set planTurn). `lib` alone is not a plan:
  // every library search and browse records it, and a list of plan sets
  // records each set's doc: key beside it.
  const docIds = new Set(turnDocs);
  for (const m of msgs) {
    for (const k of m.keys) {
      const p = k.key.split(':');
      if (p[0] === 'doc' && p.length === 2 && /^\d+$/.test(p[1])) docIds.add(Number(p[1]));
    }
  }
  for (const r of recs) {
    const p = r.key.split(':');
    if (p[0] === 'doc' && p.length === 2 && /^\d+$/.test(p[1])) docIds.add(Number(p[1]));
  }
  const titles = new Map();
  if (docIds.size) {
    try {
      const rows = await c.sql`
        SELECT id, kind, title, made_keys FROM mathis_library_docs
         WHERE company_code = ${authz.companyCode} AND id = ANY(${[...docIds]}::bigint[])`;
      const kinds = new Map(rows.map(r => [Number(r.id), r.kind]));
      for (const r of rows) titles.set(Number(r.id), cleanLine(r.title, 120));
      // docs8 D: a saved made file read or attached this turn brings what it
      // was made from, beside its doc: key (keys that cannot be read: its
      // maker's only).
      for (const r of rows) {
        if (r.made_keys == null || !turnDocs.has(Number(r.id))) continue;
        const made = parseKeys(r.made_keys);
        add(made && made.length ? made : [onlyKey(owner)]);
      }
      const planKind = libraryOf().PLAN_KIND || 'plans';
      for (const id of docIds) if (!kinds.has(id) || kinds.get(id) === planKind) plan = true;
    } catch (err) {
      console.error('[doc-make] document kinds not read:', err.message);
      plan = true;
    }
  }

  let keys = share.mergeKeys(recs).map(r => Object.assign({ key: r.key },
    r.doc != null ? { doc: r.doc } : {}, r.detail ? { detail: r.detail } : {}));
  if (!keys.length) keys = [onlyKey(owner)];
  const fromWords = !replayed && !keys.some(k => /^(?:q|doc):/.test(k.key));
  let tier = 'sales';
  for (const k of keys) {
    const p = k.key.split(':');
    if (p[0] === 'q' && p.length === 4 && TIER_RANK[p[3]] && TIER_RANK[p[3]] > TIER_RANK[tier]) tier = p[3];
  }
  // Outside material: the attachments, the library documents read this
  // turn, a job file read this turn.
  const outside = [];
  for (const a of Array.isArray(mt.attachments) ? mt.attachments : []) {
    const t = cleanLine(a && a.title, 120) || titles.get(Number(a && a.id));
    if (t && !outside.includes(t)) outside.push(t);
  }
  for (const id of turnDocs) { const t = titles.get(id); if (t && !outside.includes(t)) outside.push(t); }
  if (recs.some(r => r.key.startsWith('v:')) && !outside.includes('a job file')) outside.push('a job file');
  return { keys, plan, fromWords, tier, outside, ownerOnly: keys.some(k => k.key.startsWith('only:')), tracked: !untracked };
}

// ── The draft's rows ──────────────────────────────────────────────────────

/** The draft this login made on this turn, if any (a retried request). */
async function draftForTurn(sql, authz, turnId) {
  const rows = await sql`
    SELECT id, thread_id, format, title, filename, size_bytes, pages, row_count, held_count, unknown_count, for_outside,
           made_from_tier, made_keys, keys_tracked, access_mark, card_notes, expires_at
      FROM mathis_made_drafts
     WHERE company_code = ${authz.companyCode} AND owner_id = ${authz.userId} AND turn_id = ${turnId}`;
  return rows[0] || null;
}

/**
 * Whether its maker's access now still covers a draft: its made keys judged
 * as their own answer would be. A draft whose keys cannot say everything it
 * holds (keys_tracked false: made on a preview, or from an earlier answer
 * that has no keys) also needs the access mark unchanged. Throws when a
 * check cannot be made.
 */
async function draftOpen(sql, authz, row) {
  if (row.keys_tracked !== true && !(isStr(row.access_mark) && row.access_mark === share.accessMark(authz))) return false;
  return share.ownerMeetsKeys(sql, authz, parseKeys(row.made_keys) || []);
}

/**
 * Write a draft: one transaction behind this login's lock, so makes sent at
 * once cannot both pass the day's count or the live bytes (READ COMMITTED:
 * the insert's statement reads after the lock is held). Inserted only under
 * both limits and only once per turn; today's count goes up only when a row
 * was inserted. → { id } | { refused: message } | { existing: row }
 */
async function insertDraft(sql, authz, row, bytes, text) {
  const co = authz.companyCode, uid = authz.userId;
  const parts = [];
  for (let at = 0; at < bytes.length; at += PART_BYTES) parts.push(bytes.subarray(at, at + PART_BYTES).toString('base64'));
  if (!parts.length) parts.push('');
  const chunks = [];
  for (let at = 0; at < text.length; at += TEXT_CHUNK) chunks.push(text.slice(at, at + TEXT_CHUNK));
  const [, rows] = await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(hashtext(${`mathis-made-drafts:${co}:${uid}`})) IS NULL AS n`,
    sql`
      WITH lim AS (
        SELECT COALESCE((SELECT made_drafts FROM mathis_usage
                          WHERE company_code = ${co} AND user_id = ${uid} AND day = CURRENT_DATE), 0) AS made,
               COALESCE((SELECT SUM(size_bytes) FROM mathis_made_drafts
                          WHERE company_code = ${co} AND owner_id = ${uid} AND expires_at > NOW()), 0) AS live
      ), ins AS (
        INSERT INTO mathis_made_drafts (company_code, owner_id, thread_id, turn_id, format, title, filename, content_type,
          size_bytes, sha256, part_count, text_chars, made_from_tier, made_keys, keys_tracked, access_mark, for_outside,
          pages, row_count, held_count, unknown_count, card_notes, expires_at)
        SELECT ${co}::text, ${uid}::int, ${row.threadId}::bigint, ${row.turnId}::text, ${row.format}::text, ${row.title}::text,
               ${row.filename}::text, ${row.contentType}::text, ${bytes.length}::bigint, ${row.sha256}::text, ${parts.length}::int,
               ${text.length}::int, ${row.tier}::text, ${JSON.stringify(row.keys)}::jsonb, ${row.tracked}::boolean,
               ${row.accessMark}::text, ${row.outside}::boolean, ${row.pages}::int, ${row.rows}::int, ${row.held}::int,
               ${row.unknown}::int, ${JSON.stringify(row.notes || {})}::jsonb, NOW() + (${DRAFT_TTL_MS}::bigint * INTERVAL '1 millisecond')
          FROM lim
         WHERE lim.made < ${DRAFTS_PER_DAY}::int AND lim.live + ${bytes.length}::bigint <= ${LIVE_MAX_BYTES}::bigint
        ON CONFLICT (company_code, owner_id, turn_id) DO NOTHING
        RETURNING id, expires_at
      ), parts AS (
        INSERT INTO mathis_made_draft_parts (draft_id, company_code, part_no, bytes)
        SELECT ins.id, ${co}::text, (p.ord - 1)::int, decode(p.data, 'base64')
          FROM ins, unnest(${parts}::text[]) WITH ORDINALITY AS p(data, ord)
        RETURNING draft_id
      ), texts AS (
        INSERT INTO mathis_made_draft_text (draft_id, company_code, chunk_no, text)
        SELECT ins.id, ${co}::text, (t.ord - 1)::int, t.txt
          FROM ins, unnest(${chunks}::text[]) WITH ORDINALITY AS t(txt, ord)
        RETURNING draft_id
      ), counted AS (
        INSERT INTO mathis_usage (company_code, user_id, day, turns, made_drafts)
        SELECT ${co}::text, ${uid}::int, CURRENT_DATE, 0, 1 FROM ins
        ON CONFLICT (company_code, user_id, day) DO UPDATE SET made_drafts = mathis_usage.made_drafts + 1
        RETURNING made_drafts
      )
      SELECT ins.id, ins.expires_at, (SELECT count(*) FROM parts)::int AS parts_written FROM ins`,
  ], { isolationLevel: 'ReadCommitted' });
  if (rows && rows[0]) return { id: Number(rows[0].id), expiresAt: rows[0].expires_at };
  const had = await draftForTurn(sql, authz, row.turnId);
  if (had) return { existing: had };
  const lim = await sql`
    SELECT COALESCE((SELECT made_drafts FROM mathis_usage WHERE company_code = ${co} AND user_id = ${uid} AND day = CURRENT_DATE), 0) AS made`;
  if (Number(lim[0] && lim[0].made) >= DRAFTS_PER_DAY) return { refused: MSG.today };
  return { refused: MSG.live };
}

const parseKeys = v => {
  let k = v;
  if (typeof k === 'string') { try { k = JSON.parse(k); } catch { k = null; } }
  return Array.isArray(k) ? k : null;
};

/** The card's lines a draft row keeps (what was left out, made from what). */
const NOTE_KEYS = ['madeFrom', 'ownerOnly', 'includesWordsFrom', 'leftOut', 'pricesLeftOut'];
function notesOf(row) {
  let n = row && row.card_notes;
  if (typeof n === 'string') { try { n = JSON.parse(n); } catch { n = null; } }
  if (!n || typeof n !== 'object' || Array.isArray(n)) return {};
  return Object.fromEntries(NOTE_KEYS.filter(k => n[k] !== undefined).map(k => [k, n[k]]));
}

/** What the card and the model are told about a draft. */
function cardOf(row, extra) {
  const format = FORMATS[row.format] || FORMATS.pdf;
  const pages = row.pages != null ? Number(row.pages) : null;
  const rows = row.row_count != null ? Number(row.row_count) : (row.rows != null ? Number(row.rows) : null);
  return Object.assign({
    id: Number(row.id),
    title: row.title,
    format: row.format,
    formatLabel: format.label,
    filename: row.filename,
    size: Number(row.size_bytes != null ? row.size_bytes : row.size),
    pages,
    rows,
    held: Number(row.held_count != null ? row.held_count : row.held) || 0,
    unknown: Number(row.unknown_count != null ? row.unknown_count : row.unknown) || 0,
    forOutside: row.for_outside === true || row.outside === true,
    expiresAt: row.expires_at || row.expiresAt || null,
  }, extra || {});
}
function modelLine(card) {
  const n = card.format === 'pdf' && card.pages
    ? `${card.pages} ${card.pages === 1 ? 'page' : 'pages'}`
    : card.rows ? `${card.rows} ${card.rows === 1 ? 'row' : 'rows'}` : 'no table';
  return `Draft made: ${card.title}, ${card.formatLabel}, ${n}.`;
}

// ── make_document ─────────────────────────────────────────────────────────

/** The tool, for a console that claims 'make' (mathis-tools.js toolsFor). */
function definition() {
  return {
    name: 'make_document',
    description:
      'Make a file the user asked for — a PDF, an Excel workbook, a CSV or a Word document — from this turn\'s query_data results, at the user\'s own level. '
      + 'First get the records with query_data; then call this once. A table names a query_data result of THIS turn by its handle: "q1" is the first query_data call this turn that returned a result, "q2" the second, and so on (a refused or failed call gets none). '
      + 'Its cells are that result\'s own values: you never pass a figure, and a cell the user\'s level does not show is printed as such. '
      + 'Your own words (title, headings, paragraphs, captions) may hold no figure that is not in the user\'s words or in a table of this file, and never a dollar amount. '
      + 'Set for_outside when the file goes to a supplier, GC, customer or anyone outside the company (an RFQ or a letter always does): it then carries nothing about levels, and a column the user\'s level holds back is left out. '
      + 'One file per question. The user gets a card with the draft, which only they can open, for 24 hours; you get one line back.',
    input_schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: Object.keys(FORMATS), description: 'pdf, xlsx (Excel), csv (one table) or docx (Word).' },
        title: { type: 'string', maxLength: TITLE_MAX, description: 'The file\'s title, also its file name.' },
        kind: { type: 'string', enum: KINDS, description: 'What it is: a report, a list, an RFQ, a letter, a memo or other.' },
        for_outside: { type: 'boolean', description: 'True when it goes to anyone outside the company.' },
        blocks: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_BLOCKS,
          description: 'The file from top to bottom.',
          items: {
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['heading', 'paragraph', 'table'] },
              text: { type: 'string', maxLength: MAX_TEXT, description: 'A heading\'s or paragraph\'s words.' },
              handle: { type: 'string', maxLength: 4, description: 'A table\'s query_data result: q1, q2, …' },
              columns: { type: 'array', maxItems: MAX_COLUMNS, items: { type: 'string', maxLength: 80 },
                description: 'Which of the result\'s columns, in this order (by key). Omit for all of them.' },
              caption: { type: 'string', maxLength: 400, description: 'A line above the table.' },
            },
            required: ['type'],
          },
        },
      },
      required: ['format', 'title', 'blocks'],
    },
  };
}

/**
 * The file from the model's input and this turn's results: { doc } or
 * { error }. Nothing is read here.
 */
function compose(c, input, src, letterhead, today) {
  const mt = c.makeTurn;
  const i = input && typeof input === 'object' ? input : {};
  const format = typeof i.format === 'string' ? i.format.toLowerCase() : '';
  if (!FORMATS[format]) return { error: 'format must be pdf, xlsx, csv or docx.' };
  let title = cleanLine(i.title, TITLE_MAX);
  if (!title) return { error: 'The file needs a title.' };
  const kind = KINDS.includes(i.kind) ? i.kind : 'other';
  const outside = i.for_outside === true || OUTSIDE_KINDS.has(kind) || outsideWords(mt.message);
  const plan = src.plan;
  const list = Array.isArray(i.blocks) ? i.blocks.slice(0, MAX_BLOCKS) : [];
  if (!list.length) return { error: 'The file has nothing in it: give it a table or a paragraph.' };
  const results = Array.isArray(c.turnResults) ? c.turnResults : [];
  const live = () => (results.length
    ? `The results this turn are: ${results.map(r => `${r.handle} (${r.dataset})`).join(', ')}.`
    : 'A table comes only from a query_data result of this turn: call query_data first.');
  const blocks = [];
  let tables = 0;
  for (const b of list) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'heading' || b.type === 'paragraph') {
      const text = b.type === 'heading' ? cleanLine(b.text, MAX_TEXT) : cleanText(b.text, MAX_TEXT);
      if (text) blocks.push({ type: b.type, text });
      continue;
    }
    if (b.type !== 'table') return { error: 'A block is a heading, a paragraph or a table.' };
    if (++tables > MAX_TABLES) return { error: `A file holds at most ${MAX_TABLES} tables.` };
    const h = String(b.handle || '').trim().toLowerCase();
    const entry = results.find(r => r.handle === h);
    if (!entry) return { error: `There is no result "${cleanLine(b.handle, 8)}" this turn. ${live()}` };
    const cols = Array.isArray(b.columns) ? b.columns.map(x => String(x || '').trim()).filter(Boolean) : [];
    const have = new Set(((entry.digest && entry.digest.columns) || []).map(x => x.key));
    const bad = cols.find(k => !have.has(k));
    if (bad) return { error: `Result ${h} has no column "${cleanLine(bad, 40)}". Its columns are: ${[...have].join(', ')}.` };
    const table = buildTable(entry, { columns: cols, caption: cleanLine(b.caption, 400) }, { outside, plan });
    if (table.refused) return { error: table.refused };
    blocks.push(table);
  }
  if (!blocks.length) return { error: 'The file has nothing in it: give it a table or a paragraph.' };
  const tableList = blocks.filter(b => b.type === 'table');
  if (format === 'csv' && !tableList.length) return { error: 'A CSV holds one table: name a result for it.' };

  // The model's words: no figure that is not typed or printed, no money.
  const printed = format === 'csv' ? tableList.slice(0, 1) : tableList;
  const prepared = `Prepared ${longDate(today)}`;
  // What a figure in the words may stand on: the user's typed words, the
  // file's own date line, and the cells it prints.
  const anchors = [String(mt.message || ''), prepared];
  for (const t of printed) {
    for (const row of t.rows.concat(t.total ? [t.total] : [])) {
      for (const cell of row) if (cell.k === 'v') anchors.push(cell.text, String(cell.v));
    }
  }
  const words = [title].concat(blocks.flatMap(b => (b.type === 'table' ? (b.caption ? [b.caption] : []) : [b.text])));
  const problem = wordsProblem(words, anchors, mt.message);
  if (problem) return { error: problem };
  if (plan) {
    // A plan turn: no amount in any word, however it is written.
    const drop = planReviewOf().dropMoney;
    title = cleanLine(drop(title), TITLE_MAX);
    for (const b of blocks) {
      if (b.type === 'table') b.caption = b.caption ? drop(b.caption) : b.caption;
      else b.text = drop(b.text);
    }
  }
  const doc = {
    format, kind, outside, plan, title,
    filename: fileNameOf(title, FORMATS[format].ext),
    letterhead,
    prepared,
    blocks,
  };
  return { doc, printed };
}

/**
 * make_document. Every return carries `used` (the made keys for a draft,
 * the owner's only for anything else).
 */
async function run(c, input) {
  const authz = c && c.authz;
  const owner = authz ? authz.userId : undefined;
  const fail = message => ({ error: message, used: [onlyKey(owner)] });
  const mt = c && c.makeTurn;
  if (!mt || !authz || !c.sql || !Array.isArray(c.turnResults) || !mt.threadId || !isStr(mt.turnId)) return fail(MSG.notHere);
  let hasLib = false;
  try { hasLib = libraryOf().hasLibrary(authz); } catch { hasLib = false; }
  if (!hasLib) return fail(MSG.noLibrary);
  if (mt.made) return fail(MSG.onePerTurn);

  // A retried request of this turn: the draft already made, counted once,
  // handed back only in the conversation it was made in and only while its
  // maker's access still covers it (as its read: draftOpen). Otherwise the
  // turn says a file was made, and nothing of it.
  const again = async existing => {
    mt.made = true;
    let open = false;
    try { open = Number(existing.thread_id) === Number(mt.threadId) && await draftOpen(c.sql, authz, existing); }
    catch (err) { console.error('[doc-make] draft judgement failed:', err.message); return fail(MSG.checkFail); }
    if (!open) return fail(MSG.onePerTurn);
    const keys = parseKeys(existing.made_keys) || [onlyKey(owner)];
    const card = cardOf(existing, notesOf(existing));
    return { draft: card, madeKeys: keys, used: keys, modelText: modelLine(card) };
  };
  let had;
  try { had = await draftForTurn(c.sql, authz, mt.turnId); }
  catch (err) { console.error('[doc-make] draft read failed:', err.message); return fail(MSG.kept); }
  if (had) return again(had);

  const src = await sourcesOf(c);
  const now = () => (typeof mt.now === 'function' ? mt.now() : Date.now());
  const today = engineOf().officeToday(new Date(now()));
  const letterhead = await readLetterhead(c.sql, authz.companyCode);
  const made = compose(c, input, src, letterhead, today);
  if (made.error) return fail(made.error);
  const { doc, printed } = made;

  let bytes, pages = null;
  try {
    if (doc.format === 'pdf') {
      const left = () => Number(mt.startedAt) + Number(mt.wallBudgetMs) - now();
      if (!(left() >= PDF_MIN_LEFT_MS)) return fail(MSG.time);
      if (mt.sink && typeof mt.sink.step === 'function') mt.sink.step('Making the PDF… (up to a minute)');
      const html = pdfHtml(doc);
      const r = await inQueue(async () => {
        // The slot may have come late: a short one is given up at once.
        if (!(left() >= PDF_MIN_LEFT_MS)) return { late: true };
        return _deps.render(html, { launchTimeoutMs: PDF_LAUNCH_MS, landscape: doc.blocks.some(b => b.type === 'table' && b.columns.length > 7) });
      });
      if (r && r.late) return fail(MSG.time);
      if (!r || !r.ok) {
        if (r && /too large/i.test(String(r.error || ''))) return fail(MSG.pdfBig);
        console.error('[doc-make] PDF render failed:', r && r.error);
        return fail(MSG.pdfFail);
      }
      bytes = Buffer.from(r.buffer);
      pages = Number.isFinite(r.pageCount) ? r.pageCount : null;
    } else if (doc.format === 'xlsx') bytes = xlsx(doc);
    else if (doc.format === 'csv') bytes = csv(printed[0]);
    else bytes = docx(doc);
  } catch (err) {
    console.error('[doc-make] file not made:', err.message);
    return fail(doc.format === 'pdf' ? MSG.pdfFail : MSG.kept);
  }
  if (doc.format === 'pdf' && bytes.length > PDF_MAX_BYTES) return fail(MSG.pdfBig);
  if (doc.format !== 'pdf' && bytes.length > FILE_MAX_BYTES) return fail(MSG.fileBig);

  // A CSV carries no totals row (the widget's CSV has none either).
  const counts = countsOf(printed, { totals: doc.format !== 'csv' });
  // A preview's keys are never trusted (only the maker's, judged by the
  // access mark); a draft whose keys cannot say all it holds is judged by
  // both (sourcesOf: untracked).
  const here = share.tracksHere();
  const leftOut = printed.flatMap(t => t.leftOut);
  const sources = printed.map(t => `${t.label}${t.divisions.length ? ` (${t.divisions.join(', ')})` : ''}`);
  const notes = {
    madeFrom: src.fromWords ? 'Made from your words only' : `Made from ${[...new Set(sources)].join('; ') || 'this conversation'}`,
    ownerOnly: src.ownerOnly,
    ...(src.outside.length ? { includesWordsFrom: src.outside.slice(0, 5) } : {}),
    ...(leftOut.length ? { leftOut: [...new Set(leftOut)] } : {}),
    ...(doc.plan ? { pricesLeftOut: true } : {}),
  };
  const row = {
    threadId: mt.threadId, turnId: mt.turnId, format: doc.format, title: doc.title, filename: doc.filename,
    contentType: FORMATS[doc.format].mime, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    tier: src.tier, keys: here ? src.keys : [onlyKey(owner)], tracked: here && src.tracked !== false, accessMark: share.accessMark(authz),
    outside: doc.outside, pages, rows: counts.rows, held: counts.held, unknown: counts.unknown, notes,
  };
  let put;
  try { put = await insertDraft(c.sql, authz, row, bytes, docText(doc, printed)); }
  catch (err) { console.error('[doc-make] draft write failed:', err.message); return fail(MSG.kept); }
  if (put.refused) return fail(put.refused);
  mt.made = true;
  if (put.existing) return again(put.existing);
  const card = cardOf(Object.assign({ id: put.id, size: bytes.length, expiresAt: put.expiresAt }, row), notes);
  return { draft: card, madeKeys: src.keys, used: src.keys, modelText: modelLine(card) };
}

// ── Reading a draft back ──────────────────────────────────────────────────

/**
 * GET ?draft=<id> (its card) or ?draft=<id>&part=<k> (a part, base64 inside
 * JSON, never raw bytes). Its maker only, unexpired, every part written, and
 * their access now still covering what it was made from (draftOpen): the
 * made keys judged as their own answer, and also the access mark unchanged
 * for a draft whose keys cannot say all it holds (made on a preview, or from
 * an earlier answer with no keys). → { status, body }: one 404 body for every
 * miss; 503 with no bytes when the judgement cannot be made.
 */
async function readDraft(sql, authz, idRaw, partRaw) {
  const none = { status: 404, body: { error: MSG.noDraft } };
  const id = toId(idRaw);
  if (!id || !authz || !isStr(String(authz.companyCode || '')) || !Number.isSafeInteger(Number(authz.userId))) return none;
  const k = partRaw == null ? null : toPartNo(partRaw);
  if (partRaw != null && k == null) return none;
  let hasLib = false;
  try { hasLib = libraryOf().hasLibrary(authz); } catch { hasLib = false; }
  if (!hasLib) return none;
  let row;
  try {
    const rows = await sql`
      SELECT d.id, d.format, d.title, d.filename, d.content_type, d.size_bytes, d.sha256, d.part_count, d.made_keys,
             d.keys_tracked, d.access_mark, d.for_outside, d.pages, d.row_count, d.held_count, d.unknown_count,
             d.made_from_tier, d.card_notes, d.created_at, d.expires_at,
             (SELECT count(*)::int FROM mathis_made_draft_parts p
               WHERE p.draft_id = d.id AND p.company_code = d.company_code) AS stored_parts
        FROM mathis_made_drafts d
       WHERE d.company_code = ${authz.companyCode} AND d.owner_id = ${authz.userId} AND d.id = ${id}
         AND d.expires_at > NOW()`;
    row = rows[0];
  } catch (err) {
    if (/relation .*mathis_made_draft.* does not exist/i.test(String(err && err.message))) return none;
    console.error('[doc-make] draft read failed:', err.message);
    return { status: 503, body: { error: MSG.checkFail } };
  }
  if (!row || Number(row.stored_parts) !== Number(row.part_count)) return none;
  let ok;
  try {
    ok = await draftOpen(sql, authz, row);
  } catch (err) {
    console.error('[doc-make] draft judgement failed:', err.message);
    return { status: 503, body: { error: MSG.checkFail } };
  }
  if (!ok) return none;
  const count = Number(row.part_count);
  if (k == null) {
    return { status: 200, body: { draft: Object.assign(cardOf(row, notesOf(row)), { contentType: row.content_type, partCount: count,
      madeFromTier: row.made_from_tier, createdAt: row.created_at, sha256: row.sha256 }) } };
  }
  if (k >= count) return none;
  let parts;
  try {
    parts = await sql`
      SELECT translate(encode(bytes, 'base64'), chr(10), '') AS data FROM mathis_made_draft_parts
       WHERE draft_id = ${id} AND company_code = ${authz.companyCode} AND part_no = ${k}`;
  } catch (err) {
    console.error('[doc-make] draft part read failed:', err.message);
    return { status: 503, body: { error: MSG.checkFail } };
  }
  if (!parts[0]) return none;
  return { status: 200, body: { part: k, partCount: count, data: String(parts[0].data).replace(/\s+/g, '') } };
}

// ── Saving a draft (docs8 D) ──────────────────────────────────────────────

/**
 * The draft as its maker may save it: the same rule as readDraft (theirs,
 * unexpired, every part written, draftOpen), with its text joined. → the
 * row (made_keys, made_from_tier, keys_tracked, sha256, part_count,
 * content_type, title, filename, thread_id, pages, card_notes, text), or
 * null for every miss. Throws when the judgement cannot be made.
 */
async function draftForSave(sql, authz, idRaw) {
  const id = toId(idRaw);
  if (!id || !authz || !isStr(String(authz.companyCode || '')) || !Number.isSafeInteger(Number(authz.userId))) return null;
  const rows = await sql`
    SELECT d.id, d.thread_id, d.format, d.title, d.filename, d.content_type, d.size_bytes, d.sha256, d.part_count,
           d.text_chars, d.made_keys, d.keys_tracked, d.access_mark, d.for_outside, d.pages, d.row_count, d.held_count,
           d.unknown_count, d.made_from_tier, d.card_notes, d.created_at, d.expires_at,
           (SELECT count(*)::int FROM mathis_made_draft_parts p
             WHERE p.draft_id = d.id AND p.company_code = d.company_code) AS stored_parts,
           (SELECT string_agg(t.text, '' ORDER BY t.chunk_no) FROM mathis_made_draft_text t
             WHERE t.draft_id = d.id AND t.company_code = d.company_code) AS text
      FROM mathis_made_drafts d
     WHERE d.company_code = ${authz.companyCode} AND d.owner_id = ${authz.userId} AND d.id = ${id}
       AND d.expires_at > NOW()`;
  const row = rows[0];
  if (!row || Number(row.stored_parts) !== Number(row.part_count)) return null;
  if (!(await draftOpen(sql, authz, row))) return null;
  return Object.assign(row, { id: Number(row.id), thread_id: Number(row.thread_id), text: row.text || '', notes: notesOf(row) });
}

/**
 * This login's unexpired drafts in one conversation, newest first (the save
 * card's "the file you made"): their names only, never their text or
 * bytes. With { open: true } (the save words and the save card), only those
 * its maker may still open (draftOpen, as readDraft and draftForSave judge
 * them): a draft made from records their access no longer covers is not
 * counted, offered or named. [] for none, or when the table is not there
 * yet. Throws when a check cannot be made.
 */
async function liveDraftsOf(sql, authz, threadId, opts = {}) {
  const tid = toId(threadId);
  if (!tid || !authz || !Number.isSafeInteger(Number(authz.userId))) return [];
  let rows;
  try {
    rows = await sql`
      SELECT id, format, title, filename, sha256, created_at, expires_at, made_keys, keys_tracked, access_mark FROM mathis_made_drafts
       WHERE company_code = ${authz.companyCode} AND owner_id = ${authz.userId} AND thread_id = ${tid}
         AND expires_at > NOW()
       ORDER BY created_at DESC, id DESC
       LIMIT 20`;
  } catch (err) {
    if (/relation .*mathis_made_drafts.* does not exist/i.test(String(err && err.message))) return [];
    throw err;
  }
  const out = [];
  for (const r of rows) {
    if (opts && opts.open === true && !(await draftOpen(sql, authz, r))) continue;
    out.push({ id: Number(r.id), format: r.format, title: r.title, filename: r.filename, sha256: r.sha256,
      created_at: r.created_at, expires_at: r.expires_at });
  }
  return out;
}

// ── The sweep ─────────────────────────────────────────────────────────────

/**
 * Expired drafts out (their parts and text by cascade), SWEEP_BATCH at a
 * time, until none are left or SWEEP_TIME_MS has passed (or `stopAt`).
 * → { draftsPurged, bytesPurged, more }
 */
async function sweepDrafts(sql, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const batch = Number.isSafeInteger(opts.batch) && opts.batch > 0 ? Math.min(opts.batch, SWEEP_BATCH) : SWEEP_BATCH;
  const until = Math.min(Number.isFinite(opts.stopAt) ? opts.stopAt : Infinity, now() + SWEEP_TIME_MS);
  let draftsPurged = 0, bytesPurged = 0, more = false;
  try {
    for (;;) {
      if (now() >= until) { more = true; break; }
      const rows = await sql`
        WITH gone AS (
          SELECT id FROM mathis_made_drafts WHERE expires_at <= NOW()
           ORDER BY expires_at, id LIMIT ${batch} FOR UPDATE SKIP LOCKED
        )
        DELETE FROM mathis_made_drafts d USING gone WHERE d.id = gone.id
        RETURNING d.size_bytes`;
      draftsPurged += rows.length;
      for (const r of rows) bytesPurged += Number(r.size_bytes) || 0;
      if (rows.length < batch) { more = false; break; }
      more = true;
    }
  } catch (err) {
    if (/relation .*mathis_made_drafts.* does not exist/i.test(String(err && err.message))) {
      return { draftsPurged: 0, bytesPurged: 0, more: false, note: 'no draft table yet' };
    }
    throw err;
  }
  return { draftsPurged, bytesPurged, more };
}

module.exports = {
  PDF_MAX_BYTES, FILE_MAX_BYTES, LIVE_MAX_BYTES, DRAFTS_PER_DAY, DRAFT_TTL_MS, PDF_LAUNCH_MS, PDF_MIN_LEFT_MS,
  SWEEP_BATCH, SWEEP_TIME_MS, TITLE_MAX, PART_BYTES,
  HELD_WORDS, UNKNOWN_MARK, UNKNOWN_LEGEND, UNREAD_WORDS, PARTIAL_WORDS, PRICE_OUT, FORMATS, MSG,
  // the copies (tests compare them with the engine's and the widget's)
  CRC_TABLE, zip, xesc, colName, FMT, sheetName, qPlain, csvCell,
  // the writers and rules
  buildTable, countsOf, wordsProblem, outsideWords, fileNameOf, logoData, readLetterhead,
  xlsx, csv, docx, pdfHtml, docText, compose,
  definition, run, readDraft, sweepDrafts, insertDraft, sourcesOf,
  // saving a draft (docs8 D)
  draftForSave, liveDraftsOf,
  // a typed note on a tag card in a conversation that read plans (docs8 E)
  scrubMoney,
  _deps,
};
