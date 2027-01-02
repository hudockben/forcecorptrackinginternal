'use strict';
/**
 * An answer's words as plain text, on the server (part 1b).
 *
 * The widget from part 1b draws an answer's markdown (bold, lists, small
 * headings; mathis.js mdTree / mdDraw) and claims 'markdown' in `renders`.
 * A page opened before it (m31, m38, m39) draws every answer as plain text,
 * and stays open for days. Such a page is told per question that its screen
 * shows plain text, and this file makes sure of it whatever the model
 * writes:
 *   - plainSink(sink): the words of an answer streamed (or sent whole) to a
 *     page that did not claim 'markdown' come through plainStream, a line at
 *     a time, with the marks taken out as Copy takes them out. A line with
 *     no mark in it goes out as it arrives; one with a mark waits for its
 *     end. The answer is stored as written, marks and all, for the pages
 *     that draw them.
 *   - plainWords(text): a stored answer as plain words, for a conversation
 *     opened again (GET ?id) or viewed shared (?shared=) by a page that did
 *     not say it draws markdown (md=1).
 *
 * The lines between MD WORDS begin and MD WORDS end are the widget's own,
 * byte for byte (scripts/test-mathis-render.js checks), so the plain words
 * here are exactly the words Copy gives there. Pure: no I/O, never throws on
 * any text.
 */

const md = (function () {
  /* ── MD WORDS begin ── api/lib/mathis-md.js holds these same lines, byte
   * for byte (scripts/test-mathis-render.js checks), so the server gives a
   * page that draws no markdown the same plain words Copy gives here. ───── */
  var MD_TAGS = { p: 1, h3: 1, h4: 1, strong: 1, em: 1, ul: 1, ol: 1, li: 1, blockquote: 1, code: 1, pre: 1, hr: 1, br: 1 };
  var MD_MAX = 60000;                  // characters drawn as markdown; anything past it is one plain paragraph
  var MD_LINE_MAX = 8000;              // a line longer than this is drawn as its text
  var MD_DEPTH = 6;                    // quotes and lists inside each other, and bold inside italic, at most
  // Every ASCII punctuation mark may be escaped with a backslash: "\$41,250" is "$41,250".
  var MD_PUNCT = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';
  var MD_MARKS = '\\`![*_';              // the characters that can start something inline
  var MD_FENCE = /^ {0,3}(`{3,}|~{3,})/;
  var MD_RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  // A list item has words after its marker: "41." alone (an answer still
  // arriving, "41.5 tons" a moment later) is words, not an empty list.
  var MD_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(\S.*)$/;
  var MD_QUOTE = /^ {0,3}> ?(.*)$/;
  // Marks that turn a figure around on screen ("\u202E$41,250" would show
  // as "052,14$"): taken out of the words before anything is drawn.
  var MD_BIDI = /[\u202A-\u202E\u2066-\u2069]/g;
  var MD_OWN = Object.prototype.hasOwnProperty;

  function mdTree(text) {
    var s = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(MD_BIDI, '');
    var rest = '';
    if (s.length > MD_MAX) { rest = s.slice(MD_MAX); s = s.slice(0, MD_MAX); }
    var out = mdBlocks(s.split('\n'), 0);
    if (rest) out.push({ t: 'p', c: [{ t: 'text', v: rest }] });
    return out;
  }
  /* The ends of a line trimmed in one pass each, never by a regular
   * expression that tries every start in a long run of spaces. */
  function mdTrimEnd(s) {
    var e = s.length;
    while (e > 0 && /\s/.test(s.charAt(e - 1))) e--;
    return e === s.length ? s : s.slice(0, e);
  }
  function mdTrim(s) { return String(s).trim(); }
  function mdIndent(s) {
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      if (s.charAt(i) === ' ') n++;
      else if (s.charAt(i) === '\t') n += 4 - (n % 4);
      else break;
    }
    return n;
  }
  function mdBlank(s) { return !/\S/.test(s); }
  /* "# Words" (up to six #, then a space): { level, words }, or null. Read
   * in one pass: closing #'s after a space are taken off, as markdown does. */
  function mdHead(l) {
    var i = 0;
    while (i < 3 && l.charAt(i) === ' ') i++;
    var h = 0;
    while (l.charAt(i + h) === '#') h++;
    if (h < 1 || h > 6) return null;
    var j = i + h;
    var c = l.charAt(j);
    if (c !== ' ' && c !== '\t') return null;
    while (l.charAt(j) === ' ' || l.charAt(j) === '\t') j++;
    var e = l.length;
    while (e > j && (l.charAt(e - 1) === ' ' || l.charAt(e - 1) === '\t')) e--;
    var k = e;
    while (k > j && l.charAt(k - 1) === '#') k--;
    if (k < e && k > j && (l.charAt(k - 1) === ' ' || l.charAt(k - 1) === '\t')) {
      e = k;
      while (e > j && (l.charAt(e - 1) === ' ' || l.charAt(e - 1) === '\t')) e--;
    }
    return { level: h, words: l.slice(j, e) };
  }
  /* An unescaped | in the line. */
  function mdHasPipe(s) {
    for (var i = 0; i < s.length; i++) {
      if (s.charAt(i) === '\\') { i++; continue; }
      if (s.charAt(i) === '|') return true;
    }
    return false;
  }
  /* A table's |---| row: pipes, dashes, colons and spaces only. */
  function mdIsSep(l) {
    return /^[ \t|:\-]+$/.test(l) && l.indexOf('-') >= 0 && l.indexOf('|') >= 0;
  }
  /* The lines looked at once, so that finding a table is not a search
   * from every line: where each run of lines with a pipe ends, and how many
   * |---| rows and lines not starting with a pipe come before each line. */
  function mdScan(lines) {
    var n = lines.length, pipe = [], end = [], sep = [0], odd = [0];
    for (var k = 0; k < n; k++) {
      var l = lines[k];
      pipe[k] = !mdBlank(l) && mdHasPipe(l) && !MD_FENCE.test(l);
      sep[k + 1] = sep[k] + (pipe[k] && mdIsSep(l) ? 1 : 0);
      odd[k + 1] = odd[k] + (pipe[k] && l.replace(/^\s+/, '').charAt(0) !== '|' ? 1 : 0);
    }
    for (var b = n - 1; b >= 0; b--) end[b] = pipe[b] ? (b + 1 < n && pipe[b + 1] ? end[b + 1] : b + 1) : b;
    return { lines: lines, end: end, sep: sep, odd: odd };
  }
  /* The run of lines from i that is a markdown table, or 0: lines with a
   * pipe in them, one after another, where one is a |---| row or every one
   * starts with a pipe. */
  function mdTableRun(sc, i) {
    var j = sc.end[i];
    if (!(j > i)) return 0;
    return sc.sep[j] - sc.sep[i] > 0 || sc.odd[j] - sc.odd[i] === 0 ? j - i : 0;
  }
  /* One row of a table as a plain line: its cells, pipes taken out. An
   * empty cell keeps its place as a dash, so the figure after it stays
   * under its own heading; only the empty ends the outer pipes make go. */
  function mdCells(line) {
    var cells = [], cur = '';
    var s = mdTrim(line);
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i);
      if (ch === '\\' && s.charAt(i + 1) === '|') { cur += '|'; i++; continue; }
      if (ch === '|') { cells.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur);
    if (cells.length > 1 && s.charAt(0) === '|' && !mdTrim(cells[0])) cells.shift();
    if (cells.length > 1 && s.charAt(s.length - 1) === '|' && s.charAt(s.length - 2) !== '\\' && !mdTrim(cells[cells.length - 1])) cells.pop();
    var out = [], any = false;
    for (var k = 0; k < cells.length; k++) {
      var c = mdTrim(cells[k]);
      if (c) any = true;
      out.push(c || '\u2014');
    }
    return any ? out.join(' \u00b7 ') : '';
  }
  /* A line that starts a block of its own (ends a paragraph). Inside a
   * paragraph a numbered line starts a list only at 1, as markdown has it,
   * so "2025. 41,250 tons" under a line of words stays words. */
  function mdStarts(sc, i, inPara) {
    var l = sc.lines[i];
    if (MD_FENCE.test(l) || mdHead(l) || MD_RULE.test(l) || MD_QUOTE.test(l) || mdTableRun(sc, i) > 0) return true;
    var m = MD_ITEM.exec(l);
    return Boolean(m) && !(inPara && /^\d/.test(m[2]) && parseInt(m[2], 10) !== 1);
  }
  /* Inline words of several lines, one line under another. */
  function mdLinesInline(ls, depth) {
    var c = [];
    for (var k = 0; k < ls.length; k++) {
      if (k) c.push({ t: 'br' });
      c.push.apply(c, mdInline(mdTrim(ls[k]), depth));
    }
    return c;
  }

  function mdBlocks(lines, depth) {
    var out = [];
    var sc = mdScan(lines);
    var i = 0;
    while (i < lines.length) {
      var l = lines[i];
      if (mdBlank(l)) { i++; continue; }
      var m = MD_FENCE.exec(l);
      if (m) {
        var fence = m[1], body = [];
        i++;
        while (i < lines.length) {
          var f = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
          if (f && f[1].charAt(0) === fence.charAt(0) && f[1].length >= fence.length) { i++; break; }
          body.push(lines[i]);
          i++;
        }
        out.push({ t: 'pre', c: [{ t: 'code', v: body.join('\n') }] });
        continue;
      }
      var hd = mdHead(l);
      if (hd) {
        out.push({ t: hd.level <= 2 ? 'h3' : 'h4', c: mdInline(hd.words, depth) });
        i++;
        continue;
      }
      var run = mdTableRun(sc, i);
      if (run) {
        var rows = [];
        for (var r = i; r < i + run; r++) {
          if (mdIsSep(lines[r])) continue;
          var row = mdCells(lines[r]);
          if (row) rows.push(row);
        }
        if (rows.length) out.push({ t: 'p', c: mdLinesInline(rows, depth) });
        i += run;
        continue;
      }
      if (MD_RULE.test(l)) { out.push({ t: 'hr' }); i++; continue; }
      if (MD_QUOTE.test(l)) {
        var q = [];
        while (i < lines.length && MD_QUOTE.test(lines[i])) { q.push(MD_QUOTE.exec(lines[i])[1]); i++; }
        out.push({ t: 'blockquote', c: depth < MD_DEPTH ? mdBlocks(q, depth + 1) : [{ t: 'p', c: mdLinesInline(q, depth) }] });
        continue;
      }
      if (MD_ITEM.test(l)) {
        i = mdList(sc, i, depth, out);
        continue;
      }
      var para = [l];
      i++;
      while (i < lines.length && !mdBlank(lines[i]) && !mdStarts(sc, i, true)) { para.push(lines[i]); i++; }
      out.push({ t: 'p', c: mdLinesInline(para, depth) });
    }
    return out;
  }

  /* A list from line i, with lists inside it by how far each item is
   * indented; returns the line after it. A line under an item that is not
   * an item itself continues that item, as the next line of it. A numbered
   * item keeps its own number (n): "1042." and "1187." are never drawn or
   * copied as 1042 and 1043. */
  function mdList(sc, i, depth, out) {
    var lines = sc.lines;
    var stack = [];                    // { indent, node }
    var lastLi = null;
    function newList(kind, num) {
      var node = { t: kind, c: [] };
      if (kind === 'ol' && num > 1) node.start = num;
      return node;
    }
    while (i < lines.length) {
      var l = lines[i];
      if (mdBlank(l)) {
        // A blank line ends the list unless the next line carries it on.
        var j = i + 1;
        while (j < lines.length && mdBlank(lines[j])) j++;
        if (j < lines.length && (MD_ITEM.test(lines[j]) || (lastLi && mdIndent(lines[j]) >= 2)) && !MD_FENCE.test(lines[j])) { i = j; continue; }
        break;
      }
      var m = MD_ITEM.exec(l);
      if (m && !MD_RULE.test(l)) {
        var ind = mdIndent(m[1]);
        var kind = /^\d/.test(m[2]) ? 'ol' : 'ul';
        var num = kind === 'ol' ? parseInt(m[2], 10) : 0;
        while (stack.length && stack[stack.length - 1].indent > ind) stack.pop();
        var top = stack.length ? stack[stack.length - 1] : null;
        if (top && top.indent === ind && top.node.t !== kind) {
          // Another kind of list at the same place: a new list beside it.
          stack.pop();
          top = null;
        }
        if (!top || top.indent < ind) {
          var under = stack.length ? stack[stack.length - 1] : null;
          if (under && stack.length >= MD_DEPTH) top = under;      // no deeper than MD_DEPTH: kept at the deepest
          else {
            var node = newList(kind, num);
            if (under) under.node.c[under.node.c.length - 1].c.push(node);
            else out.push(node);
            top = { indent: ind, node: node };
            stack.push(top);
          }
        }
        lastLi = { t: 'li', c: mdInline(mdTrimEnd(String(m[3] || '')), depth) };
        if (kind === 'ol') {
          lastLi.n = num;
          // A number of three digits or more (a job number, a year) does
          // not fit the usual margin: the list is drawn with its numbers inside.
          if (num >= 100 && top.node.t === 'ol') top.node.wide = true;
        }
        top.node.c.push(lastLi);
        i++;
        continue;
      }
      if (!lastLi) break;
      // Under an item: more of it, unless it starts a block of its own at
      // the margin.
      if (mdIndent(l) < 2 && mdStarts(sc, i, false)) break;
      lastLi.c.push({ t: 'br' });
      lastLi.c.push.apply(lastLi.c, mdInline(mdTrim(l), depth));
      i++;
    }
    return i;
  }

  /* How many of ch in a row from i. */
  function mdRun(s, i, ch) {
    var n = 0;
    while (s.charAt(i + n) === ch) n++;
    return n;
  }
  function mdSpace(c) { return !c || /\s/.test(c); }
  function mdWordChar(c) { return Boolean(c) && /[A-Za-z0-9]/.test(c); }
  /* A run of r delimiters at i may open: something other than a space
   * after it, and (for _ and a single *) not inside a word. */
  function mdOpens(s, i, r, ch) {
    if (mdSpace(s.charAt(i + r))) return false;
    if ((ch === '_' || r === 1) && mdWordChar(s.charAt(i - 1))) return false;
    return true;
  }
  function mdCloses(s, j, rr, ch, want) {
    if (mdSpace(s.charAt(j - 1))) return false;
    if ((ch === '_' || want === 1) && mdWordChar(s.charAt(j + rr))) return false;
    return true;
  }
  /* Where the closing ** (want 2) or * (want 1) of ch is, from `from`, or
   * -1. A run of three or more closes with its last ones. */
  function mdCloseAt(s, from, ch, want) {
    for (var j = from; j < s.length; j++) {
      var c = s.charAt(j);
      if (c === '\\') { j++; continue; }
      if (c !== ch) continue;
      var rr = mdRun(s, j, ch);
      var fits = want === 2 ? rr >= 2 : rr !== 2;
      if (fits && mdCloses(s, j, rr, ch, want)) return j + rr - want;
      j += rr - 1;
    }
    return -1;
  }
  /* [words](address) from i (at the "["): { text, end }, or null. Brackets
   * and parentheses inside each other at most four deep, the words at most
   * 1,000 characters and the address 2,000: so no run of brackets makes a
   * line slow to draw. */
  function mdLink(s, i) {
    var depthB = 0, j = i, lim = Math.min(s.length, i + 1000);
    for (; j < lim; j++) {
      var c = s.charAt(j);
      if (c === '\\') { j++; continue; }
      if (c === '[') { if (++depthB > 4) return null; }
      else if (c === ']' && --depthB === 0) break;
    }
    if (j >= lim || s.charAt(j) !== ']' || s.charAt(j + 1) !== '(') return null;
    var p = 0, k = j + 1, lim2 = Math.min(s.length, j + 2002);
    for (; k < lim2; k++) {
      var d = s.charAt(k);
      if (d === '\\') { k++; continue; }
      if (d === '(') { if (++p > 4) return null; }
      else if (d === ')' && --p === 0) break;
    }
    if (k >= lim2 || s.charAt(k) !== ')') return null;
    return { text: s.slice(i + 1, j), end: k + 1 };
  }

  /* One line's words as inline nodes: text, strong, em, code. */
  function mdInline(s, depth) {
    s = String(s == null ? '' : s);
    if (!s) return [];
    if (depth > MD_DEPTH || s.length > MD_LINE_MAX) return [{ t: 'text', v: s }];
    var out = [], buf = '';
    var none = {};                     // a delimiter that found no closer: none later in the line will either
    function flush() {
      if (!buf) return;
      var last = out[out.length - 1];
      if (last && last.t === 'text') last.v += buf;
      else out.push({ t: 'text', v: buf });
      buf = '';
    }
    function put(nodes) {
      flush();
      for (var k = 0; k < nodes.length; k++) {
        var last = out[out.length - 1];
        if (nodes[k].t === 'text' && last && last.t === 'text') last.v += nodes[k].v;
        else out.push(nodes[k]);
      }
    }
    var i = 0;
    while (i < s.length) {
      var ch = s.charAt(i);
      if (ch === '\\' && i + 1 < s.length && MD_PUNCT.indexOf(s.charAt(i + 1)) >= 0) { buf += s.charAt(i + 1); i += 2; continue; }
      if (ch === '`') {
        var n = mdRun(s, i, '`');
        var close = none['`' + n] ? -1 : s.indexOf(new Array(n + 1).join('`'), i + n);
        while (close >= 0 && (s.charAt(close + n) === '`' || s.charAt(close - 1) === '`')) close = s.indexOf(new Array(n + 1).join('`'), close + 1);
        if (close < 0) { none['`' + n] = true; buf += s.substr(i, n); i += n; continue; }
        var code = s.slice(i + n, close);
        if (code.length > 2 && code.charAt(0) === ' ' && code.charAt(code.length - 1) === ' ') code = code.slice(1, -1);
        put([{ t: 'code', v: code }]);
        i = close + n;
        continue;
      }
      if ((ch === '!' && s.charAt(i + 1) === '[') || ch === '[') {
        var at = ch === '!' ? i + 1 : i;
        var ln = mdLink(s, at);
        if (ln) { put(mdInline(ln.text, depth + 1)); i = ln.end; continue; }
        buf += ch;
        i++;
        continue;
      }
      if (ch === '*' || ch === '_') {
        var r = mdRun(s, i, ch);
        if (r >= 2 && r <= 3 && mdOpens(s, i, r, ch)) {
          var c2 = none[ch + ch] ? -1 : mdCloseAt(s, i + r, ch, 2);
          if (c2 < 0) none[ch + ch] = true;
          else { put([{ t: 'strong', c: mdInline(s.slice(i + 2, c2), depth + 1) }]); i = c2 + 2; continue; }
        }
        if (r === 1 && mdOpens(s, i, 1, ch)) {
          var c1 = none[ch] ? -1 : mdCloseAt(s, i + 1, ch, 1);
          if (c1 < 0) none[ch] = true;
          else if (c1 > i + 1) { put([{ t: 'em', c: mdInline(s.slice(i + 1, c1), depth + 1) }]); i = c1 + 1; continue; }
        }
        buf += s.substr(i, r);
        i += r;
        continue;
      }
      // Plain words up to the next mark, in one step.
      var next = i + 1;
      while (next < s.length && MD_MARKS.indexOf(s.charAt(next)) < 0) next++;
      buf += s.slice(i, next);
      i = next;
    }
    flush();
    return out;
  }

  /* The words of some nodes, a br as a line break. */
  function mdText(nodes) {
    var s = '';
    for (var i = 0; i < (nodes || []).length; i++) {
      var nd = nodes[i];
      if (!nd) continue;
      if (nd.t === 'br') s += '\n';
      else if (typeof nd.v === 'string') s += nd.v;
      else if (nd.c) s += mdText(nd.c);
    }
    return s;
  }
  /* The answer's words as plain text, for Copy: no asterisks or hashes,
   * lists kept as "- " and "1." lines, each number as it was written. */
  function mdPlain(text) {
    var lines = [];
    mdPlainBlocks(mdTree(text), '', lines);
    var s = lines.join('\n').replace(/\n{3,}/g, '\n\n');
    var a = 0;
    while (s.charAt(a) === '\n') a++;
    return mdTrimEnd(a ? s.slice(a) : s);
  }
  function mdPlainBlocks(nodes, pad, lines) {
    for (var i = 0; i < nodes.length; i++) {
      var nd = nodes[i];
      if (nd.t === 'ul' || nd.t === 'ol') {
        var num = nd.t === 'ol' ? (nd.start || 1) : 0;
        for (var k = 0; k < nd.c.length; k++) {
          var li = nd.c[k], inline = [], inner = [];
          for (var q = 0; q < li.c.length; q++) (li.c[q].t === 'ul' || li.c[q].t === 'ol' ? inner : inline).push(li.c[q]);
          var mark = nd.t === 'ol' ? (typeof li.n === 'number' ? li.n : num + k) + '. ' : '- ';
          var words = mdText(inline).split('\n');
          lines.push(pad + mark + words[0]);
          for (var w = 1; w < words.length; w++) lines.push(pad + '  ' + words[w]);
          if (inner.length) mdPlainBlocks(inner, pad + '  ', lines);
        }
        if (!pad) lines.push('');
        continue;
      }
      if (nd.t === 'blockquote') { mdPlainBlocks(nd.c, pad, lines); continue; }
      if (nd.t === 'hr') { lines.push(''); continue; }
      var t = mdText(nd.t === 'pre' ? nd.c : (nd.c || [])).split('\n');
      for (var z = 0; z < t.length; z++) lines.push(pad + t[z]);
      if (!pad) lines.push('');
    }
  }
  /* ── MD WORDS end ──────────────────────────────────────────────────── */

  return { mdTree: mdTree, mdPlain: mdPlain, mdTrim: mdTrim, mdTrimEnd: mdTrimEnd, MD_FENCE: MD_FENCE };
})();

/** A stored answer as plain words (what Copy gives). */
function plainWords(text) {
  try { return md.mdPlain(text); } catch { return String(text == null ? '' : text); }
}

// A line that may still become something with marks in it: held until it
// ends. Words alone (and "- " or "1. " items, which read the same either
// way) go out as they arrive.
const HOLD_MARKS = /[*_`#[\]|\\~]/;
const HOLD_START = /^\s*(?:$|[>+]|\d+\)?$|\d+\)|-\s*(?:-|$))/;

/**
 * Words arriving in pieces, given out as plain text: emit(text) is called
 * with what may be shown so far. push(chunk) as pieces come, end() once at
 * the end (what is held goes out).
 */
function plainStream(emit) {
  let line = '';        // the line so far (since the last \n)
  let sent = 0;         // how much of it has gone out as it was
  let fence = null;     // inside ``` or ~~~: the fence's mark, lines go out as they are
  const out = s => { if (s) emit(s); };
  function lead(l) { const m = /^[ \t]*/.exec(l); return m ? m[0] : ''; }
  // One whole line's plain words: a list item keeps its indent; a line
  // that was only marks (a table's dash row, a rule) is nothing.
  function plainLine(l) {
    if (!md.mdTrim(l)) return '';
    const p = plainWords(l);
    if (!p) return null;
    return lead(l) + p.replace(/\n+/g, ' ');
  }
  function finishLine(nl) {
    const l = line;
    line = '';
    const was = sent;
    sent = 0;
    const f = md.MD_FENCE.exec(l);
    if (fence) {
      if (f && f[1].charAt(0) === fence.charAt(0) && f[1].length >= fence.length && !md.mdTrim(l.slice(f[0].length))) { fence = null; return; }
      out(l.slice(was) + nl);
      return;
    }
    if (f) { fence = f[1]; return; }
    const p = plainLine(l);
    if (p === null) return;                     // only marks: nothing to show
    const said = l.slice(0, was);
    if (p.startsWith(said)) out(p.slice(said.length) + nl);
    else out(l.slice(was) + nl);                // already partly out as it was: the rest as it was
  }
  function maySend() {
    if (fence) {
      // A line inside a fence goes out as it is, unless it may be the closing fence.
      if (/^ {0,3}[`~]*$/.test(line)) return;
      out(line.slice(sent));
      sent = line.length;
      return;
    }
    // A mark anywhere in the line so far: the rest waits for its end.
    if (HOLD_MARKS.test(line) || (sent === 0 && HOLD_START.test(line))) return;
    out(line.slice(sent));
    sent = line.length;
  }
  return {
    push(chunk) {
      let s = String(chunk == null ? '' : chunk).replace(/\r\n?/g, '\n');
      let nl;
      while ((nl = s.indexOf('\n')) >= 0) {
        line += s.slice(0, nl);
        s = s.slice(nl + 1);
        finishLine('\n');
      }
      line += s;
      if (line) maySend();
    },
    end() {
      if (line) finishLine('');
    },
  };
}

/**
 * The same sink, for a page that did not claim 'markdown': its words come
 * through plainStream; whatever is held goes out before anything that ends
 * the answer (done, error). Everything else passes through as it is.
 */
function plainSink(sink) {
  const words = plainStream(t => sink.text(t));
  const wrapped = Object.create(null);
  for (const k of Object.keys(sink)) wrapped[k] = sink[k];
  wrapped.text = chunk => words.push(chunk);
  wrapped.error = (...a) => { words.end(); return sink.error(...a); };
  wrapped.done = (...a) => { words.end(); return sink.done(...a); };
  wrapped.plain = true;
  return wrapped;
}

module.exports = { plainWords, plainStream, plainSink, mdTree: md.mdTree };
