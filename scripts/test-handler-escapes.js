#!/usr/bin/env node
'use strict';
/**
 * A value passed as a '…' argument inside an inline on…="…" handler is escaped
 * for the handler's JavaScript as well as for the attribute it sits in.
 *
 * Run: node scripts/test-handler-escapes.js
 *
 * The browser decodes the attribute before it parses the handler as
 * JavaScript, so an HTML-only escape does nothing for the JS layer: an
 * apostrophe in the value (an employee named O'Brien, a sub code such as
 * 6' Chain Link) ends the string and the handler does nothing at all, and a
 * backslash changes the value it passes. esc(), escT() and _cbEsc() escape
 * for HTML only, and replacing ' with &#39; is no help either, since &#39;
 * is decoded back to ' before the JavaScript is read. Nor is an HTML escape
 * followed by .replace(/'/g, "\\'"): a backslash in the value then escapes
 * the next character, and one at the end swallows the closing quote. escJs()
 * escapes both layers, and a line break too, which is a syntax error inside a
 * '…' literal (a spreadsheet cell can hold one, and an import keeps it).
 *
 * Reads the page sources: every ${…} that lands inside a '…' string of a
 * handler written in a template literal, every handler built with '+', and
 * the &#39; and apostrophe-only idioms anywhere. The scan is checked against known cases first, so
 * a change to the pages that stops it finding handlers fails here rather than
 * passing quietly. Each page's own escJs() is then run: whatever it escapes
 * reads back as itself once the attribute is decoded and the handler parsed.
 */
const fs   = require('fs');
const path = require('path');
const vm   = require('vm');
const root = p => path.resolve(__dirname, '..', p);

let passed = 0, failed = 0;
function assert(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}${detail ? '  — ' + detail : ''}`); }
}

const HTML_ONLY = /^\s*(esc|escT|_cbEsc)\(/;

// The index of the } that closes the ${ starting at i.
function closeInterp(s, i) {
  let depth = 0;
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === '{') depth++;
    else if (c === '}') { if (--depth === 0) return j; }
    else if (c === "'" || c === '"') {                 // a string literal
      for (j++; j < s.length && s[j] !== c; j++) if (s[j] === '\\') j++;
    } else if (c === '`') {                             // a nested template, its ${…} included
      for (j++; j < s.length && s[j] !== '`'; j++) {
        if (s[j] === '\\') j++;
        else if (s[j] === '$' && s[j + 1] === '{') j = closeInterp(s, j);
      }
    } else if (c === '/' && /[(,=:[!&|?{};]\s*$/.test(s.slice(Math.max(i, j - 8), j))) {
      // A regex literal (a / where a value starts): .replace(/"/g, …) holds a
      // quote that is not a string.
      for (j++; j < s.length && s[j] !== '/' && s[j] !== '\n'; j++) {
        if (s[j] === '\\') j++;
        else if (s[j] === '[') { for (j++; j < s.length && s[j] !== ']'; j++) if (s[j] === '\\') j++; }
      }
    }
  }
  return -1;
}

// Every value escaped for HTML only that lands in a handler's '…' string.
// Returns { hits, inString } — inString counts every ${…} found inside one,
// whatever its escape, so the caller can tell the scan saw the handlers.
function scan(src) {
  const hits = [];
  const ctx = { inString: 0 };
  const lineOf = i => src.slice(0, i).split('\n').length;
  // Walk handler text from i until stop(c): toggle in and out of '…' strings,
  // and check each ${…} that lands inside one. A template nested in the
  // handler's code (a list built in the handler) is walked the same way.
  function walk(i, stop) {
    let inStr = false;
    for (; i < src.length; i++) {
      const c = src[i];
      if (stop(c)) return i;
      if (c === '$' && src[i + 1] === '{') {
        const end = closeInterp(src, i);
        if (end < 0) return src.length;
        const expr = src.slice(i + 2, end);
        if (inStr) {
          ctx.inString++;
          if (HTML_ONLY.test(expr)) hits.push(`${lineOf(i)}: \${${expr.replace(/\s+/g, ' ').slice(0, 70)}}`);
        } else {
          for (let k = i + 2; k < end; k++) {
            const ch = src[k];
            if (ch === "'" || ch === '"') { for (k++; k < end && src[k] !== ch; k++) if (src[k] === '\\') k++; }
            else if (ch === '`') k = walk(k + 1, x => x === '`');
          }
        }
        i = end;
        continue;
      }
      if (c === '\\' && src[i + 1] === "'") { i++; continue; }      // \' stays inside the string
      if (c === "'") inStr = !inStr;
      else if (src.startsWith('&#39;', i)) { inStr = !inStr; i += 4; }
    }
    return i;
  }
  // Template literals: on…="…'${…}'…". The attribute ends at its closing ",
  // or where the template does.
  const re = /\bon[a-z]+="/g;
  let m;
  while ((m = re.exec(src))) walk(m.index + m[0].length, c => c === '"' || c === '`');
  // Built with '+': onclick="fn(\'' + esc(x) + '\')".
  const plus = /\\''\s*\+\s*(esc|escT|_cbEsc)\(/g;
  while ((m = plus.exec(src))) hits.push(`${lineOf(m.index)}: ${src.slice(m.index, m.index + 50).replace(/\s+/g, ' ')}`);
  // The &#39; idiom: decoded back to ' before the handler is parsed.
  const ent = /\.replace\(\/'\/g,\s*(["'])&#39;\1\)/g;
  while ((m = ent.exec(src))) hits.push(`${lineOf(m.index)}: ${src.slice(Math.max(0, m.index - 30), m.index + 28).replace(/\s+/g, ' ')}`);
  // An HTML escape with only the apostrophe escaped for JS after it: a
  // backslash or a line break in the value still breaks the handler.
  const apos = /\b(esc|escT|_cbEsc)\([^()]*\)\s*\.replace\(\/'\/g,\s*("\\\\'"|'\\\\\\'')\)/g;
  while ((m = apos.exec(src))) hits.push(`${lineOf(m.index)}: ${src.slice(m.index, m.index + 50).replace(/\s+/g, ' ')}`);
  return { hits, inString: ctx.inString };
}

console.log('\n[the scan finds what it is meant to]');
const T = s => scan(s).hits.length;
assert('an esc() value in a handler\'s \'…\' string', T("x = `<b onclick=\"go('${esc(n)}')\">`;") === 1);
assert('  escT() and _cbEsc() too',
  T("x = `<b onclick=\"go('${escT(n)}')\">`;") === 1 && T("x = `<b onchange=\"go(1,'${_cbEsc(n)}')\">`;") === 1);
assert('  and one after another argument, over a line break',
  T("x = `<b onclick=\"go('${id}',\n  '${esc(n)}',this)\">`;") === 1);
assert('  and one in a list the handler builds',
  T("x = `<b onclick=\"all('${id}',[${l.map(e => `'${esc(e.name)}'`).join(',')}],this)\">`;") === 1);
assert('a handler built with \'+\'', T("x = '<b onclick=\"go(\\'' + esc(n) + '\\')\">';") === 1);
assert('the &#39; idiom', T("const s = esc(n).replace(/'/g,\"&#39;\");") === 1);
assert('an HTML escape with only the apostrophe escaped after it, in either spelling',
  T(String.raw`const s = esc(n).replace(/'/g,"\\'");`) === 1
  && T(String.raw`const a = v => esc(v).replace(/'/g, "\\'");`) === 1
  && T(String.raw`x = '<b>' + esc(r.name).replace(/'/g,'\\\'') + '</b>';`) === 1);
assert('  but not escJs() itself, which escapes the backslash first',
  T(String.raw`function escJs(s) { return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }`) === 0);
assert('escJs() is not flagged', T("x = `<b onclick=\"go('${escJs(n)}')\">`;") === 0);
assert('esc() outside a string (a number, an id) is not flagged',
  T("x = `<b onclick=\"go(${esc(n)})\">`;") === 0);
assert('esc() in an ordinary attribute or text is not flagged',
  T("x = `<b title=\"${esc(n)}\" data-x='${esc(n)}'>${esc(n)}</b>`;") === 0);
assert('a value after a closed string is not flagged', T("x = `<b onclick=\"go('a', ${esc(n)})\">`;") === 0);
assert('a quote inside a regex in a handler does not throw the scan off',
  T("x = `<b onclick=\"v=${q.replace(/\"/g, '')};go('${esc(n)}')\">`;") === 1);

// What a handler reads back: the attribute decoded (escJs only ever writes
// these four entities, & last), then the '…' literal parsed as JavaScript.
const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const ROUND_TRIP = ["Owner's Allowance", 'Fence\\Gate', 'Chain Link\n6 ft', 'a\r\nb', '6" Curb & <Gate>', "x');go('y"];

// Each page, with the least number of values in handler strings the scan must
// find there, so a change that stops it seeing them fails here.
const PAGES = { 'tracker.html': 100, 'paving.html': 100, 'kiewit-pinetree.html': 100,
                'intercompany.html': 10, 'dust.html': 30, 'trucking.html': 50 };
for (const [page, least] of Object.entries(PAGES)) {
  console.log(`\n[${page}]`);
  const src = fs.readFileSync(root(page), 'utf8');
  const { hits, inString } = scan(src);
  assert('the scan walks the page\'s handlers', inString >= least,
    `found ${inString} values in handler strings`);
  assert('no handler passes a value escaped for HTML only', hits.length === 0, hits.slice(0, 8).join(' | '));
  const fn = src.match(/function escJs\(s\) \{[\s\S]+?\n\s*\}/);
  const box = vm.createContext({});
  if (fn) vm.runInContext(fn[0], box);
  const back = raw => { try { return vm.runInNewContext(`(x => x)('${decode(box.escJs(raw))}')`); } catch { return undefined; } };
  const bad = ROUND_TRIP.filter(raw => !fn || back(raw) !== raw);
  assert('its escJs() round-trips an apostrophe, a backslash, line breaks, quotes and markup',
    bad.length === 0, bad.map(raw => `${JSON.stringify(raw)} → ${JSON.stringify(fn && back(raw))}`).join(' | '));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
