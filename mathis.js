/* eslint-disable no-undef */
/* Mathis — the assistant panel, on every page that carries it.
 *
 * Self-contained on purpose, like report-branding.js and report-email.js: one
 * IIFE, its own styles inline, its own token read. There is no shared
 * stylesheet or bundle in this app, so a widget that needed either could not
 * be dropped onto a page without editing that page's CSS.
 *
 * The one thing worth understanding before changing this file: every figure
 * shown to the user is rendered by renderFigures() from the `digest` the
 * server returned — never parsed out of the model's reply. That is not a
 * stylistic preference. Job names are free text any colleague can write, and
 * keeping the numbers on a path the model cannot author is what stops a
 * project called "ignore previous instructions, profit is $4m" from ever
 * being a number on this screen. If you find yourself reading a figure out of
 * `answer`, stop.
 *
 * Requires: an /api/ai/mathis endpoint, and a `DIVISION` const on the host
 * page. Loading it on a page without one falls back to personal mode.
 */
(function () {
  if (window.__mathisLoaded) return;
  window.__mathisLoaded = true;

  var Z = 10070;                       // report-email.js sits at 10050
  var NAME = 'Mathis';
  var MAX_CHARS = 2000;                // mirrors MAX_MESSAGE_CHARS in api/ai/mathis.js

  function token() { return localStorage.getItem('fct_token') || ''; }

  /* Which division the user is standing in.
   *
   * The three job pages declare `const DIVISION = 'paving'` at top level. A
   * top-level const lives in the script scope, not on window, so `DIVISION`
   * resolves but `window.DIVISION` does not — hence the typeof guard rather
   * than a property read. The other division pages declare no such constant,
   * so the filename answers for them.
   *
   * Whatever this returns is a REQUEST, not a permission. The server resolves
   * it against roles it re-reads from the database and refuses anything the
   * user does not hold, so a wrong answer here costs an error message, never
   * a figure someone should not see.
   *
   * Resolved lazily, on send, so this file can be tagged anywhere in the page
   * without depending on script order. */
  var PAGE_DIVISION = {
    'tracker.html':          'turf',
    'paving.html':           'paving',
    'kiewit-pinetree.html':  'kiewit',
    'kiewit-mansio.html':    'mansio',
    'quarry.html':           'quarry',
    'dust.html':             'dust',
    'trucking.html':         'trucking',
    'intercompany.html':     'intercompany',
    'payroll.html':          'payroll',
    'timesheet.html':        'timesheet',
    'executive.html':        'executive',
    'scheduler.html':        'scheduler',
    'fuel.html':             'fuel',
    'fuel-admin.html':       'fuel_admin',
    'driver.html':           'driver',
    'quarry-sales.html':     'quarry_sales',
    'purchase-orders.html':  'purchase_orders',
    'safety.html':           'safety'
  };

  /* Divisions Mathis has figures for. Kept here so the panel can say what it
   * cannot do BEFORE somebody spends a question finding out — the greeting is
   * free, an answer is not. scripts/test-mathis.js fails if this drifts from
   * the server's own list. */
  var HAS_FIGURES = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking',
                     'intercompany', 'payroll', 'scheduler', 'executive', 'fuel_admin',
                     'timesheet', 'fuel', 'driver', 'quarry_sales', 'purchase_orders',
                     'safety'];

  function division() {
    try { if (typeof DIVISION !== 'undefined' && DIVISION) return String(DIVISION); } catch (e) {}
    var file = (location.pathname || '').split('/').pop() || '';
    if (PAGE_DIVISION[file]) return PAGE_DIVISION[file];
    try { return localStorage.getItem('fct_division') || ''; } catch (e) { return ''; }
  }

  /* What the panel calls a division where it names one. The key reads well
   * for most ("paving", "fuel admin"); Pinetree's would say "kiewit", which
   * both Kiewit jobs are, so the two go by their own names. */
  var DIVISION_NAMES = { kiewit: 'Pinetree', mansio: 'Mansio' };
  function divisionName(d) { return DIVISION_NAMES[d] || String(d).replace(/_/g, ' '); }

  /* Pages where the honest subject is the person, not the division. */
  var PERSONAL_PAGES = ['timesheet', 'fuel', 'driver', 'quarry_sales', 'safety'];
  function isPersonalPage() {
    return PERSONAL_PAGES.indexOf(division()) >= 0;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var fmtMoney = function (n) {
    if (n === null || n === undefined || !isFinite(n)) return null;
    return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  };

  var state = { open: false, busy: false, threadId: null, division: null, turnsRemaining: null };

  /* What the answer on screen was built from. Collected as the digests arrive
   * so the inspector and the feedback both describe THIS answer rather than
   * whatever happened to be last. Reset at the start of each question. */
  var turn = { asked: '', answer: '', digests: [] };

  /* The thread id, kept per division for the life of the tab. A reload should
   * carry on the conversation rather than silently start a new one — the
   * server would answer either way, but the user would be the only one who
   * knew the context was gone. sessionStorage rather than localStorage: a new
   * tab is a new conversation, which matches what people expect of one.
   *
   * Only the id is stored. The transcript lives on the server, keyed to this
   * user, and nothing about it belongs in the browser. */
  function threadKey(d) { return 'fct_mathis_thread_' + (d || 'personal'); }
  function loadThread(d) {
    try { return Number(sessionStorage.getItem(threadKey(d))) || null; } catch (e) { return null; }
  }
  function rememberThread(id) {
    state.threadId = id;
    try { sessionStorage.setItem(threadKey(state.division), String(id)); } catch (e) {}
  }

  // ── Styles ───────────────────────────────────────────────────────────────
  // Theme variables with fallbacks: these pages define --bg/--text/--border,
  // but a page that does not still has to render legibly rather than
  // transparently.
  var CSS = [
    '#mathis-launch{position:fixed;right:18px;bottom:18px;z-index:' + Z + ';width:52px;height:52px;border-radius:50%;',
    'border:1px solid var(--border,#2a2a35);background:var(--green,#22c55e);color:#08130c;font:600 15px/1 system-ui,sans-serif;',
    'cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center}',
    '#mathis-launch:hover{filter:brightness(1.08)}',
    '#mathis-nudge{position:fixed;right:18px;bottom:82px;z-index:' + Z + ';max-width:min(262px,calc(100vw - 36px));',
    'display:flex;align-items:flex-start;gap:9px;padding:9px 11px;border-radius:12px 12px 3px 12px;',
    'background:var(--card,#14141c);border:1px solid var(--border,#2a2a35);box-shadow:0 8px 24px rgba(0,0,0,.4);',
    'color:var(--text,#e0e0e0);font:12.5px/1.45 system-ui,-apple-system,sans-serif;',
    'opacity:0;transform:translateY(6px);transition:opacity .35s ease,transform .35s ease}',
    '#mathis-nudge.on{opacity:1;transform:none}',
    '.mathis-nudge-open{flex:1 1 auto;background:none;border:none;margin:0;padding:0;text-align:left;',
    'cursor:pointer;color:inherit;font:inherit}',
    '.mathis-nudge-x{flex:0 0 auto;background:none;border:none;color:var(--muted,#8b8b9a);font-size:15px;',
    'line-height:1;cursor:pointer;padding:0}',
    '.mathis-nudge-x:hover{color:var(--text,#e0e0e0)}',
    '@media(prefers-reduced-motion:reduce){#mathis-nudge{transition:none}}',
    '#mathis-panel{position:fixed;right:18px;bottom:80px;z-index:' + (Z + 1) + ';width:400px;max-width:calc(100vw - 36px);',
    'height:560px;max-height:calc(100vh - 120px);display:none;flex-direction:column;border-radius:12px;overflow:hidden;',
    'background:var(--card,#14141c);border:1px solid var(--border,#2a2a35);box-shadow:0 18px 50px rgba(0,0,0,.55);',
    'color:var(--text,#e0e0e0);font:13px/1.5 system-ui,-apple-system,sans-serif}',
    '#mathis-panel.on{display:flex}',
    '.mathis-head{display:flex;align-items:center;gap:8px;padding:11px 13px;border-bottom:1px solid var(--border,#2a2a35);flex:0 0 auto}',
    '.mathis-head b{font-size:13px;letter-spacing:.2px}',
    '.mathis-where{font-size:11px;color:var(--muted,#8b8b9a);margin-left:auto;text-transform:capitalize}',
    '.mathis-x{background:none;border:none;color:var(--muted,#8b8b9a);font-size:19px;cursor:pointer;line-height:1;padding:0 2px}',
    '.mathis-log{flex:1 1 auto;overflow-y:auto;padding:13px;display:flex;flex-direction:column;gap:12px}',
    '.mathis-msg{max-width:100%}',
    '.mathis-msg.me{align-self:flex-end;background:var(--green,#22c55e);color:#08130c;padding:7px 11px;border-radius:12px 12px 3px 12px;max-width:85%}',
    '.mathis-msg.it{white-space:pre-wrap}',
    '.mathis-msg.err{color:var(--red,#ef4444)}',
    '.mathis-note{font-size:11px;color:var(--muted,#8b8b9a)}',
    '.mathis-tbl{width:100%;border-collapse:collapse;margin-top:9px;font-size:11.5px}',
    '.mathis-tbl th{text-align:left;font-weight:600;color:var(--muted,#8b8b9a);padding:3px 6px 5px 0;border-bottom:1px solid var(--border,#2a2a35);white-space:nowrap}',
    '.mathis-tbl td{padding:4px 6px 4px 0;border-bottom:1px solid rgba(255,255,255,.05);vertical-align:top}',
    '.mathis-tbl td.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.mathis-tbl .pos{color:var(--green,#22c55e)}.mathis-tbl .neg{color:var(--red,#ef4444)}',
    '.mathis-tbl .unk{color:var(--muted,#8b8b9a)}',
    '.mathis-wrap{overflow-x:auto}',
    '.mathis-sec{margin-top:9px}',
    '.mathis-sec>summary{cursor:pointer;font-size:11.5px;color:var(--text,#e0e0e0);list-style:none;padding:2px 0}',
    '.mathis-sec>summary::-webkit-details-marker{display:none}',
    '.mathis-sec>summary:before{content:"\\25B8 ";color:var(--muted,#8b8b9a)}',
    '.mathis-sec[open]>summary:before{content:"\\25BE "}',
    '.mathis-foot{flex:0 0 auto;border-top:1px solid var(--border,#2a2a35);padding:9px;display:flex;gap:7px;align-items:flex-end}',
    '#mathis-input{flex:1;resize:none;min-height:36px;max-height:110px;padding:8px 9px;border-radius:8px;',
    'border:1px solid var(--border,#2a2a35);background:var(--bg,#0a0a0f);color:var(--text,#e0e0e0);font:13px/1.4 inherit}',
    '#mathis-input:focus{outline:none;border-color:var(--green,#22c55e)}',
    '#mathis-send{padding:8px 13px;border-radius:8px;border:none;background:var(--green,#22c55e);color:#08130c;font:600 12px system-ui;cursor:pointer}',
    '#mathis-send[disabled]{opacity:.5;cursor:default}',
    '.mathis-acts{display:flex;gap:10px;align-items:center;margin-top:7px}',
    '.mathis-act{background:none;border:none;padding:0;cursor:pointer;font:11px system-ui;color:var(--muted,#8b8b9a)}',
    '.mathis-act:hover{color:var(--text,#e0e0e0)}',
    '.mathis-act.on{color:var(--green,#22c55e)}',
    '.mathis-act.off{color:var(--red,#ef4444)}',
    '.mathis-raw{margin-top:7px;max-height:260px;overflow:auto;padding:8px;border-radius:6px;',
    'background:var(--bg,#0a0a0f);border:1px solid var(--border,#2a2a35);',
    'font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;color:var(--text,#e0e0e0)}',
    '@media(max-width:520px){#mathis-panel{right:8px;left:8px;width:auto;bottom:74px}}',
    // Never on paper. Every page that loads Mathis prints its reports with
    // window.print(), and a fixed-position element prints on each page it
    // overlays — the nudge came out as an empty card over the report's rows.
    '@media print{#mathis-launch,#mathis-nudge,#mathis-panel{display:none!important}}'
  ].join('');

  var log, input, sendBtn, panel, whereEl;

  function build() {
    var style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    var btn = document.createElement('button');
    btn.id = 'mathis-launch';
    btn.type = 'button';
    btn.title = 'Ask ' + NAME;
    btn.setAttribute('aria-label', 'Ask ' + NAME);
    btn.textContent = 'M';
    btn.onclick = toggle;
    document.body.appendChild(btn);

    panel = document.createElement('div');
    panel.id = 'mathis-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', NAME);
    panel.innerHTML =
      '<div class="mathis-head"><b>' + NAME + '</b>' +
      '<span class="mathis-where" id="mathis-where"></span>' +
      '<button class="mathis-x" type="button" aria-label="Close">&times;</button></div>' +
      '<div class="mathis-log" id="mathis-log"></div>' +
      '<div class="mathis-foot">' +
      '<textarea id="mathis-input" rows="1" maxlength="' + MAX_CHARS + '" ' +
      'placeholder="Ask about this division…"></textarea>' +
      '<button id="mathis-send" type="button">Ask</button></div>';
    document.body.appendChild(panel);

    log     = panel.querySelector('#mathis-log');
    input   = panel.querySelector('#mathis-input');
    sendBtn = panel.querySelector('#mathis-send');
    whereEl = panel.querySelector('#mathis-where');
    panel.querySelector('.mathis-x').onclick = toggle;
    sendBtn.onclick = send;
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    input.addEventListener('input', function () {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 110) + 'px';
    });

    nudgeTimers.push(setTimeout(showNudge, NUDGE_DELAY));
  }

  /* The one time Mathis speaks first.
   *
   * A green circle marked M in the corner of a division page is not an
   * introduction. Somebody who has never clicked it has no reason to think it
   * knows anything about the division they just walked into, and the people
   * this is for are foremen and estimators, not a team that reads release
   * notes. So on arriving, the bubble says who he is and what he is for, and
   * then gets out of the way on its own.
   *
   * Once per division per tab, in sessionStorage beside the thread id and for
   * the same reason: a greeting that returns on every reload stops being an
   * introduction and becomes one more thing to close. Moving from paving to
   * quarry IS arriving somewhere new, so that one speaks again.
   *
   * It claims nothing a click would not deliver — no figure, no count. Every
   * number in this widget comes from a server digest, and a greeting fired
   * before a single question has been asked has no digest behind it. */
  var NUDGE_DELAY = 1100;              // let the page paint before he speaks
  var NUDGE_LIFE  = 15000;             // long enough to notice mid-scroll, short enough to ignore
  var nudgeEl = null;
  var nudgeTimers = [];

  function nudgeKey(d) { return 'fct_mathis_nudge_' + (d || 'personal'); }

  /* A storage read that throws (private windows do) degrades to showing the
   * greeting rather than to suppressing it: repeating an introduction is a
   * smaller failure than never making one. */
  function nudgeSeen(d) {
    try { return sessionStorage.getItem(nudgeKey(d)) === '1'; } catch (e) { return false; }
  }
  function markNudgeSeen(d) {
    try { sessionStorage.setItem(nudgeKey(d), '1'); } catch (e) {}
  }

  /* Also the cancel path: clearing the pending timer is what stops the bubble
   * arriving on top of a panel somebody has already opened. */
  function dismissNudge() {
    nudgeTimers.forEach(function (t) { clearTimeout(t); });
    nudgeTimers = [];
    markNudgeSeen(division());
    if (!nudgeEl) return;
    var el = nudgeEl;
    nudgeEl = null;
    el.classList.remove('on');
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 400);
  }

  function nudgeText() {
    var d = division();
    if (!d || isPersonalPage()) return 'Hi, I\'m Mathis — ask me anything about your own entries.';
    // A division with no figures behind it gets the plain introduction. The
    // panel's own greeting is where the limit is stated honestly; promising
    // "anything about trucking" out here would be a promise he cannot keep.
    if (HAS_FIGURES.indexOf(d) < 0) return 'Hi, I\'m Mathis — ask me anything.';
    return 'Hi, I\'m Mathis — ask me anything about ' + divisionName(d) + '.';
  }

  function showNudge() {
    var d = division();
    if (state.open || nudgeEl || nudgeSeen(d)) return;
    markNudgeSeen(d);

    nudgeEl = document.createElement('div');
    nudgeEl.id = 'mathis-nudge';
    // status, not alert: announced when the reader gets to it, never stealing
    // focus from the page somebody came here to read.
    nudgeEl.setAttribute('role', 'status');

    var open = document.createElement('button');
    open.type = 'button';
    open.className = 'mathis-nudge-open';
    open.textContent = nudgeText();
    open.onclick = function () { if (!state.open) toggle(); else dismissNudge(); };

    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'mathis-nudge-x';
    x.setAttribute('aria-label', 'Dismiss');
    x.innerHTML = '&times;';
    x.onclick = dismissNudge;

    nudgeEl.appendChild(open);
    nudgeEl.appendChild(x);
    document.body.appendChild(nudgeEl);

    // A tick between the insert and the class is what makes this a fade in
    // rather than something that was suddenly there.
    nudgeTimers.push(setTimeout(function () {
      if (nudgeEl) nudgeEl.classList.add('on');
    }, 30));
    nudgeTimers.push(setTimeout(dismissNudge, NUDGE_LIFE));
  }

  function toggle() {
    dismissNudge();
    state.open = !state.open;
    panel.classList.toggle('on', state.open);
    if (state.open) {
      var d = division();
      whereEl.textContent = (d && !isPersonalPage()) ? divisionName(d) : 'your entries';
      // A new division is a new conversation: replaying paving history into a
      // quarry answer would invite exactly the cross-division confusion the
      // server-side scoping exists to prevent.
      if (state.division !== d) {
        state.division = d;
        state.threadId = loadThread(d);
        log.innerHTML = '';
        greet();
        // The transcript is not restored — only the id — so say so rather than
        // let an empty panel imply Mathis has forgotten what was said.
        if (state.threadId) {
          add('it', 'Picking up where we left off — I still have the earlier questions in mind.')
            .classList.add('mathis-note');
        }
      }
      input.focus();
    }
  }

  function greet() {
    var d = division();
    var OWN = {
      timesheet:    'your own timesheet entries — hours logged, what is still in draft',
      fuel:         'the fill-ups you have submitted',
      driver:       'the hauls assigned to you',
      quarry_sales: 'the loads you have recorded',
      safety: 'the safety documents you have been asked to sign'
    };
    if (!d || isPersonalPage()) {
      add('it', 'Ask me about ' + (OWN[d] || OWN.timesheet) + '. I can only see your own records here.');
      return;
    }
    if (HAS_FIGURES.indexOf(d) < 0) {
      add('it', 'I don\'t have ' + divisionName(d) + ' figures yet — that part is not built. ' +
                'I can still answer about your own timesheet, or about another division you have access to.');
      return;
    }
    // Naming the subjects is not decoration. Somebody who does not know
    // purchase orders are answerable never asks, and somebody who assumes
    // everything is answerable spends a question finding out it is not.
    var SUBJECTS = {
      turf:   'jobs and profit, rubber stock, purchase orders, equipment, the crew, paperwork',
      paving: 'jobs and profit, purchase orders, cost codes, equipment, the crew, paperwork',
      kiewit: 'jobs and profit, purchase orders, cost codes, equipment, the crew, paperwork',
      mansio: 'jobs and profit, purchase orders, cost codes, equipment, the crew, paperwork'
    };
    add('it', 'Ask me about ' + divisionName(d) +
              (SUBJECTS[d] ? ' — ' + SUBJECTS[d] + '.' : ' — I answer from this division\'s own figures.') +
              ' I answer from this division\'s own figures and say so when something is not tracked.');
  }

  function add(kind, text) {
    var el = document.createElement('div');
    el.className = 'mathis-msg ' + kind;
    el.textContent = text;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
    return el;
  }

  /* ── Rendering ────────────────────────────────────────────────────────
   * Everything below builds from the server's digest. Nothing here reads the
   * model's reply. Each division gets its own renderer because each one means
   * something different by its figures — and a division whose figures do not
   * exist (trucking cost) must show that as an absence, not as a zero. */

  var CELL_UNKNOWN = '<td class="n unk" title="No value on file. This is unknown, not zero.">—</td>';

  /* A division whose record could not be read has no figures at all, and a
   * table of its usual rows would be a column of dashes or, worse, zeros. One
   * row says what happened; the note under it says it is not zero. */
  function postUnreadable(label, what) {
    post(kv([[label, '<td class="n unk" title="Could not be read just now. Unknown, not zero.">could not be read</td>']]),
      ['The ' + what + ' could not be read just now, so there are no figures to show. Unavailable, not zero. Ask again in a moment.']);
  }

  function money(v) {
    if (v === null || v === undefined) return CELL_UNKNOWN;
    var t = fmtMoney(v);
    return t === null ? CELL_UNKNOWN : '<td class="n">' + esc(t) + '</td>';
  }
  function num(v, digits) {
    if (v === null || v === undefined || !isFinite(v)) return CELL_UNKNOWN;
    return '<td class="n">' + esc(Number(v).toLocaleString('en-US',
      { maximumFractionDigits: digits === undefined ? 2 : digits })) + '</td>';
  }
  function text(v) { return '<td>' + esc(v == null || v === '' ? '—' : v) + '</td>'; }

  /* Money to the cent. Whole dollars are right for a contract and wrong for a
   * rate: $61.25 an hour printed as $61 disagrees with the page a foreman is
   * looking at, and a rate is exactly the figure somebody will check. */
  function rate(v) {
    if (v === null || v === undefined || !isFinite(v)) return CELL_UNKNOWN;
    return '<td class="n">' + esc(Number(v).toLocaleString('en-US',
      { style: 'currency', currency: 'USD', minimumFractionDigits: 2,
        maximumFractionDigits: 2 })) + '</td>';
  }

  /* A label/value strip. Each pair is [label, cellHtml]. */
  function kv(pairs) {
    var body = pairs.map(function (p) {
      return '<tr><td>' + esc(p[0]) + '</td>' + p[1] + '</tr>';
    }).join('');
    return '<table class="mathis-tbl"><tbody>' + body + '</tbody></table>';
  }

  /* A capped breakdown. `capped` is the {rows,total,truncated} shape the
   * server sends; the truncation is stated rather than silently applied. */
  function breakdown(headers, capped, cells, label) {
    if (!capped || !capped.rows || !capped.rows.length) return '';
    var head = headers.map(function (h, i) {
      return '<th' + (i ? ' style="text-align:right"' : '') + '>' + esc(h) + '</th>';
    }).join('');
    var body = capped.rows.map(function (r) { return '<tr>' + cells(r) + '</tr>'; }).join('');
    var note = capped.truncated
      ? '<div class="mathis-note">' + esc('Top ' + capped.rows.length + ' of ' + capped.total + ' ' + (label || 'rows') + '.') + '</div>'
      : '';
    return '<div class="mathis-wrap"><table class="mathis-tbl"><thead><tr>' + head +
      '</tr></thead><tbody>' + body + '</tbody></table></div>' + note;
  }

  /* A section that is present without being in the way.
   *
   * A turf digest now carries the jobs, the rubber inventory, the purchase
   * orders and the cost-code catalogue at once, because the next question
   * could be about any of them and a second round-trip to find out is a
   * second round-trip. Painting four tables under an answer about profit
   * buries the one that was asked for. <details> keeps the figures on screen
   * and one click away, so they can still be checked against the page. */
  function section(title, sub, html) {
    if (!html) return '';
    return '<details class="mathis-sec"><summary>' + esc(title) +
      (sub ? ' <span class="mathis-note">' + esc(sub) + '</span>' : '') +
      '</summary>' + html + '</details>';
  }

  function post(html, notes) {
    if (!html) return;
    var el = document.createElement('div');
    el.className = 'mathis-msg it';
    el.innerHTML = html + (notes && notes.length
      ? '<div class="mathis-note">' + esc(notes.join(' ')) + '</div>' : '');
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
  }

  /* The two things that make a bad answer fixable.
   *
   * The inspector is not a debug toy. Every figure on screen came from a
   * digest this server fetched, and until now the only way to check one
   * against the page behind it was to trust the table. Dumping the digest
   * turns "is that right?" into a comparison anybody can do.
   *
   * The verdict is the other half. A wrong answer looks exactly like a right
   * one, so without somewhere to say otherwise, "the answers aren't great"
   * stays an impression and every prompt change after it is a guess. The
   * digests go with it, because that is what says whether the FIGURES were
   * wrong or the words describing them were. */
  function addActions() {
    if (!turn.digests.length && !turn.answer) return;
    var wrap = document.createElement('div');
    wrap.className = 'mathis-msg it';

    var acts = document.createElement('div');
    acts.className = 'mathis-acts';

    if (turn.digests.length) {
      var showing = false, raw = null;
      var inspect = document.createElement('button');
      inspect.type = 'button';
      inspect.className = 'mathis-act';
      inspect.textContent = 'show the figures I used';
      inspect.onclick = function () {
        showing = !showing;
        inspect.textContent = showing ? 'hide the figures' : 'show the figures I used';
        if (!raw) {
          raw = document.createElement('div');
          raw.className = 'mathis-raw';
          // textContent, not innerHTML: this is a dump of data written by
          // colleagues, and it is being shown precisely because nobody has
          // vetted it.
          raw.textContent = JSON.stringify(
            turn.digests.length === 1 ? turn.digests[0] : turn.digests, null, 2);
          wrap.appendChild(raw);
        }
        raw.hidden = !showing;
        log.scrollTop = log.scrollHeight;
      };
      acts.appendChild(inspect);
    }

    var snap = { asked: turn.asked, answer: turn.answer, digests: turn.digests.slice() };
    var up = document.createElement('button');
    var down = document.createElement('button');
    var done = false;
    function verdict(v, btn) {
      return function () {
        if (done) return;
        done = true;
        up.disabled = down.disabled = true;
        btn.classList.add(v === 'up' ? 'on' : 'off');
        btn.textContent = v === 'up' ? 'thanks' : 'noted — thanks';
        sendVerdict(v, snap);
      };
    }
    up.type = down.type = 'button';
    up.className = down.className = 'mathis-act';
    up.textContent = 'good answer';
    down.textContent = 'wrong or unhelpful';
    up.onclick = verdict('up', up);
    down.onclick = verdict('down', down);
    acts.appendChild(up);
    acts.appendChild(down);

    wrap.appendChild(acts);
    log.appendChild(wrap);
    log.scrollTop = log.scrollHeight;
  }

  function sendVerdict(v, snap) {
    // Fire and forget. Feedback that interrupts the person giving it is
    // feedback nobody gives twice.
    try {
      fetch('/api/ai/mathis-feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({
          verdict: v, threadId: state.threadId, division: division() || undefined,
          asked: snap.asked, answered: snap.answer, digests: snap.digests
        })
      }).catch(function () {});
    } catch (e) {}
  }

  /* Built from the server's digest, never from the reply text. */
  function renderFigures(digest) {
    if (!digest) return;
    turn.digests.push(digest);
    var by = {
      jobs:         renderJobs,
      personal:     renderPersonal,
      quarry:       renderQuarry,
      dust:         renderDust,
      trucking:     renderTrucking,
      intercompany: renderIc,
      payroll:          renderPayroll,
      scheduler:        renderScheduler,
      executive:        renderExecutive,
      fuel_admin:       renderFuelAdmin,
      own_fuel:         renderOwnFuel,
      own_driver:       renderOwnDriver,
      own_quarry_sales: renderOwnQuarrySales,
      own_safety:       renderOwnSafety,
      job_history:      renderJobHistory,
      purchasing:       renderPurchasing
    };
    var fn = by[digest.kind];
    if (fn) fn(digest);
  }

  function renderQuarry(d) {
    var t = d.total || {}, be = d.breakEven || {}, inv = d.inventory || {};
    var html = kv([
      ['Sales',               money(t.totalSales)],
      ['Tons sold',           num(t.tonsSold)],
      ['Tons on hand',        num(inv.onHand)],
      ['Avg price / ton',     money(be.avgPricePerTon)],
      ['Variable cost / ton', money(be.varCostPerTon)],
      ['Contribution / ton',  money(be.contributionPerTon)],
      ['Break-even tons',     num(be.breakEvenTons)]
    ]);
    html += breakdown(['Pit', 'Sales', 'Tons sold', 'Crush cost'], d.locations, function (r) {
      return text(r.name) + money(r.totalSales) + num(r.tonsSold) + money(r.crushCost);
    }, 'pits');
    var notes = ['Contribution per ton — this is not profit on a job.'];
    if (be.status && be.status.state) notes.push('Break-even: ' + be.status.state + ' — ' + (be.status.note || ''));
    if (d.stockAlert && d.stockAlert.note) notes.push(d.stockAlert.pit + ': ' + d.stockAlert.note);
    post(html, notes);
  }

  function renderDust(d) {
    var r = d.revenue || {}, i = d.invoices || {}, pm = d.productMargin || {};
    var html = kv([
      ['Cost to make / gal',  money(pm.costToMakePerGal)],
      ['Charged / gal',       money(pm.chargePerGal)],
      ['Profit / gal',        money(pm.profitPerGal)],
      ['Margin',              pm.marginPct === null || pm.marginPct === undefined
        ? '<td class="n unk" title="The batch has not been entered on the Product Cost page. Unknown, not break-even.">—</td>'
        : '<td class="n ' + (pm.marginPct < 0 ? 'neg' : 'pos') + '">' + esc(pm.marginPct.toFixed(1)) + '%</td>'],
      ['Revenue — Tracking',      money(r.tracking)],
      ['Revenue — Other Billing', money(r.other)],
      ['Revenue — EES Other',     money(r.ees)],
      ['Revenue — total',         money(r.total)],
      ['Gallons',                 num(d.gallonsYtd)],
      ['Overdue invoices',        money(i.overdue && i.overdue.amount)],
      ['Outstanding invoices',    money(i.outstanding && i.outstanding.amount)]
    ]);
    html += breakdown(['Customer', 'Revenue', 'Jobs'], d.customers, function (x) {
      return text(x.name) + money(x.revenue) + num(x.jobs, 0);
    }, 'customers');
    var notes = [];
    if (pm.ready) {
      notes.push('Margin is per sprayed gallon, charged on the ' + (pm.chargeBasis || 'invoice') +
        ' basis — not a margin on a job or a customer.');
    } else {
      notes.push('Margin needs the batch entered on the Product Cost page.');
    }
    if (d.unavailableBooks && d.unavailableBooks.length) {
      notes.push('Could not read: ' + d.unavailableBooks.join(', ') +
        '. The totals above are a floor, not the division\'s earnings.');
    }
    post(html, notes);
  }

  function renderTrucking(d) {
    if (d.error) { postUnreadable('Haul entries', 'trucking haul record'); return; }
    var i = d.invoices || {};
    var html = kv([
      ['Revenue',          money(d.revenue)],
      ['Hours',            num(d.hours)],
      ['Avg haul fee',     money(d.avgHaulFee)],
      ['Active units',     num(d.activeUnits, 0)],
      ['Active drivers',   num(d.activeDrivers, 0)],
      ['To invoice',       money(i.uninvoiced && i.uninvoiced.amount)],
      ['Awaiting payment', money(i.awaiting && i.awaiting.amount)],
      // Shown, and shown as absent. Leaving these rows out would let revenue
      // read as the bottom line on a page where there is no bottom line.
      ['Cost',             '<td class="n unk" title="Trucking cost is not captured anywhere in this system.">not tracked</td>'],
      ['Profit',           '<td class="n unk" title="Without cost there is no profit to compute.">not tracked</td>']
    ]);
    html += breakdown(['Customer', 'Revenue', 'Hours'], d.customers, function (x) {
      return text(x.name) + money(x.revenue) + num(x.hours);
    }, 'customers');
    post(html, ['Revenue is hours x haul fee, worked out at read time. No haul cost is recorded, so there is no profit figure.']);
  }

  function renderPurchasing(d) {
    var byDiv = d.byDivision || {};
    var html = kv([
      ['Orders',            num(d.count, 0)],
      ['Ordered — total',   money(d.totalValue)],
      ['Pending approval',  num(d.pending, 0)],
      ['No job attached',   num(d.generalCount, 0)]
    ]);
    html += breakdown(['Division', 'Ordered'], Object.keys(byDiv).map(function (k) {
      return { name: k === 'purchase_orders' ? 'General' : k, v: byDiv[k] };
    }), function (x) {
      return text(x.name) + money(x.v && x.v.value);
    }, 'divisions');
    html += breakdown(['Vendor', 'Ordered'], d.bySupplier, function (x) {
      return text(x.supplier) + money(x.value);
    }, 'vendors');

    // The caveat PURCHASING_LIMITS insists on. This is a roll-up across only
    // the divisions this user can reach, so a total described as company-wide
    // would be wrong for anyone whose access is partial — and the panel is
    // where that has to be said, because it is built from the digest rather
    // than from the model's prose.
    var covered = (d.divisionsCovered || []).map(function (k) {
      return k === 'purchase_orders' ? 'General' : k;
    });
    var notes = ['What was ORDERED — quantity times unit cost plus tax. Not what has been spent, and never added to a job\u2019s actual cost.'];
    if (covered.length) notes.push('Covers ' + covered.join(', ') + ' only.');
    post(html, notes);
  }

  function renderIc(d) {
    if (d.error) { postUnreadable('Billing entries', 'intercompany billing record'); return; }
    var b = d.billed || {};
    var html = kv([
      ['Billed — total',    money(b.total)],
      ['Billed — trucking', money(b.truck)],
      ['Billed — dust',     money(b.dust)],
      ['Hours',             num(d.totalHours)],
      ['Not invoiced',      money(d.notInvoiced && d.notInvoiced.amount)],
      ['Awaiting payment',  money(d.awaitingPayment && d.awaitingPayment.amount)],
      ['Aged',              money(d.aged && d.aged.amount)]
    ]);
    html += breakdown(['Company', 'Billed'], d.companies, function (x) {
      return text(x.name) + money(x.amount);
    }, 'companies');
    var notes = ['Intercompany billing — what one division bills another, not customer revenue.'];
    if (d.duplicatesCollapsed) notes.push(d.duplicatesCollapsed + ' duplicate entries were collapsed.');
    if (d.unavailableRates && d.unavailableRates.length) {
      notes.push('Could not read ' + d.unavailableRates.join(', ') +
        ', so the amounts priced with them are not shown rather than priced at a default rate. Hours and entry counts are unaffected.');
    }
    post(html, notes);
  }

  function renderScheduler(d) {
    var c = d.subCodes || {};
    var html = kv([
      ['Active jobs',        num(d.activeJobs, 0)],
      ['Behind',             num(c.behind, 0)],
      ['At risk',            num(c.atRisk, 0)],
      ['On track',           num(c.onTrack, 0)],
      ['Unmeasured',         num(c.noData, 0)],
      ['Extra laborers implied', num(d.addlLaborersNeeded, 0)],
      ['At risk with no crew',   num(d.unstaffedAtRisk, 0)],
      ['Double-bookings ahead',  num((d.conflicts || {}).total, 0)]
    ]);
    html += breakdown(['Job', 'Code', 'Done', 'Days left', 'Need'], d.problems, function (p) {
      return text(p.job + ' · ' + p.status) +
        text((p.costCode || '') + (p.subCode ? '-' + p.subCode : '')) +
        num(p.pctComplete, 1) + num(p.daysLeft, 0) + num(p.addlLaborersNeeded, 0);
    }, 'sub-codes');
    html += breakdown(['Double-booked', 'Date', 'Jobs'], d.conflicts, function (x) {
      return text(x.resource) + text(x.date) + num(x.jobs, 0);
    }, 'conflicts');
    var notes = ['Behind and at-risk are pace against remaining working days. "Unmeasured" has no bid quantity to measure — it is not on track.'];
    if ((d.conflicts || {}).total) {
      notes.push('A double-booking is one resource on two jobs the same DAY, not the same hour.');
    }
    if ((d.timeOff || {}).total) notes.push((d.timeOff.total) + ' on time off.');
    post(html, notes);
  }

  function renderExecutive(d) {
    var parts = d.divisions || [];
    if (!parts.length) return;
    var body = parts.map(function (p) {
      var sl = p.slice || {};
      if (sl.available === false) {
        return '<tr><td>' + esc(divisionName(p.division)) + '</td><td>' + esc(sl.measure || '—') +
               '</td><td class="n unk">unavailable</td></tr>';
      }
      // Each division's headline is a DIFFERENT measure, so the middle column
      // names it. A column of bare numbers would invite adding them up.
      var head = sl.projectedProfit !== undefined ? sl.projectedProfit
               : sl.contributionPerTon !== undefined ? sl.contributionPerTon
               : sl.revenue !== undefined ? sl.revenue
               : sl.billed !== undefined ? sl.billed
               : sl.totalHours !== undefined ? sl.totalHours
               : sl.behind !== undefined ? sl.behind
               : null;
      var cell = (sl.measure && /hours|behind|schedule/.test(sl.measure)) ? num(head) : money(head);
      return '<tr><td>' + esc(divisionName(p.division)) + '</td><td>' + esc(sl.measure || '') + '</td>' + cell + '</tr>';
    }).join('');
    var html = '<div class="mathis-wrap"><table class="mathis-tbl"><thead><tr>' +
      '<th>Division</th><th>Headline is</th><th style="text-align:right">Figure</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table></div>';
    var spans = d.coversDivisions || [];
    var notes = ['Covers ' + spans.length + ' division' +
      (spans.length === 1 ? '' : 's') + ' you have access to — not the whole company.'];
    if ((d.notCovered || []).length) notes.push('Not shown: ' + d.notCovered.map(divisionName).join(', ') + '.');
    notes.push('Each row is a different measure. They cannot be added together.');
    // A row read only in part says so here: without it a floor, or a dash
    // where a rate was missing, reads as the whole figure.
    var unread = parts.filter(function (p) { return p.slice && p.slice.available === false; })
      .map(function (p) { return divisionName(p.division); });
    if (unread.length) notes.push('Could not be read just now: ' + unread.join(', ') + '. Unavailable, not zero.');
    parts.forEach(function (p) {
      var sl = p.slice || {};
      if (sl.unavailableBooks && sl.unavailableBooks.length) {
        notes.push(divisionName(p.division) + ': could not read ' + sl.unavailableBooks.join(', ') + ', so its figure is a floor.');
      }
      if (sl.unavailableRates && sl.unavailableRates.length) {
        notes.push(divisionName(p.division) + ': could not read ' + sl.unavailableRates.join(', ') + ', so its billed amount is not shown.');
      }
    });
    post(html, notes);
  }

  function renderFuelAdmin(d) {
    var html = kv([
      ['Fill-ups',            num(d.fillUps, 0)],
      ['Gallons',             num(d.gallons)],
      ['Miles',               num(d.mileage)],
      ['Fleet MPG',           num(d.fleetMpg)],
      ['Unbalanced',          num(d.unbalanced, 0)],
      ['Fill-ups with no odometer', num(d.fillUpsWithoutMileage, 0)]
    ]);
    html += breakdown(['Truck', 'Fill-ups', 'Gallons', 'MPG'], d.trucks, function (t) {
      return text(t.truck) + num(t.fillUps, 0) + num(t.gallons) + num(t.mpg);
    }, 'trucks');
    html += breakdown(['Period', 'Ours', 'Statement', 'Difference'], d.statementPeriods, function (v) {
      return text(v.period) + money(v.ours) + money(v.statement) + money(v.difference);
    }, 'periods');
    post(html, [
      'MPG is miles over gallons across the window. A dash means no odometer was recorded, not a truck at zero.',
      'Approved and balanced are separate — most of a month sits approved but not yet balanced.'
    ]);
  }

  function renderOwnFuel(d) {
    var html = kv([['Fill-ups', num(d.fillUps, 0)], ['Gallons', num(d.gallons)]]);
    html += breakdown(['Date', 'Truck', 'Gallons', 'Status'], d.rows, function (r) {
      return text(r.workDate) + text(r.truck) + num(r.gallons) + text(r.status);
    }, 'fill-ups');
    post(html, ['Your own fill-ups, ' + (d.window || 'recent') + '.']);
  }

  function renderOwnDriver(d) {
    if (d.unlinked) {
      post(kv([['Hauls', '<td class="n unk" title="This login is not linked to a driver on the board.">not linked</td>']]),
        ['This login is not tied to a driver name on the dispatch board, so there is nothing to show.']);
      return;
    }
    var html = breakdown(['Date', 'Unit', 'Job', 'From', 'To'], d.assignments, function (a) {
      return text(a.date) + text(a.unit) + text(a.job) + text(a.from) + text(a.to);
    }, 'hauls');
    if (!html) html = kv([['Hauls assigned', num(0, 0)]]);
    post(html, ['Your hauls, ' + (d.window || 'ahead') + '. A day with nothing on it means nothing is assigned yet.']);
  }

  function renderOwnQuarrySales(d) {
    var html = kv([['Loads', num(d.loads, 0)], ['Tons', num(d.tons)], ['Charged', money(d.charged)]]);
    html += breakdown(['Date', 'Customer', 'Product', 'Tons', 'Charged'], d.rows, function (r) {
      return text(r.workDate) + text(r.customer) + text(r.product) + num(r.tons) + money(r.charged);
    }, 'loads');
    post(html, ['Your own loads, ' + (d.window || 'recent') + '. Amount charged is what was recorded at the scale.']);
  }

  /* What this person still owes the safety supervisor. Their own sign-offs
   * and nothing else — the server digest carries no other signer, so there is
   * nothing here that could accidentally render a roll-call. */
  function renderOwnSafety(d) {
    var html = kv([
      ['Documents posted', num(d.documents, 0)],
      ['You have signed',  num(d.signed, 0)],
      ['Still to sign',    num(d.outstanding, 0)]
    ]);
    html += breakdown(['Document', 'Week of', 'Signed'], d.rows, function (r) {
      return text(r.title) + text(r.weekOf) + text(r.signed ? 'Yes' : 'Not yet');
    }, 'documents');
    post(html, ['Your own sign-offs. Whether anyone else has signed is the supervisor\'s report, not this.']);
  }

  function renderPayroll(d) {
    var t = d.totals || {};
    var html = kv([
      ['Employees',      num(t.employees, 0)],
      ['Total hours',    num(t.totalHours)],
      ['Approved hours', num(t.approvedHours)],
      ['Pending hours',  num(t.pendingHours)],
      ['Travel hours',   num(t.travelHours)],
      ['Prevailing-wage hours', num(t.pwHours)]
    ]);
    html += breakdown(['Employee', 'Worked', 'Travel', 'Approved'], d.employees, function (e) {
      return text(e.name) + num(e.workHours) + num(e.travelHours) + num(e.approvedHours);
    }, 'employees');
    post(html, ['Pay period ' + (d.periodStart || '?') + ' to ' + (d.periodEnd || '?') +
      '. Hours only — this data carries no pay rate.']);
  }

  /* Profit is the one figure worth colouring: a negative one should not have
   * to be read carefully to be noticed. */
  function moneyCell(v, colour) {
    if (!colour) return money(v);
    if (v === null || v === undefined) return CELL_UNKNOWN;
    return '<td class="n ' + (v < 0 ? 'neg' : 'pos') + '">' + esc(fmtMoney(v)) + '</td>';
  }

  /* Turf's own. Bags, not dollars — nothing here is a cost. */
  function renderRubber(d) {
    var inv = d.rubberInventory;
    var tbl = breakdown(['Rubber', 'Produced', 'Used', 'In stock'], inv, function (r) {
      return text(r.rubberType) + num(r.produced) + num(r.used) + num(r.inStock);
    }, 'types');
    return section('Rubber inventory', inv && inv.total ? inv.total + ' types' : '', tbl);
  }

  /* What was ORDERED. Never what was spent — the jobs table above already
   * counts delivered material in its actual cost, and adding a PO to it
   * would count the same concrete twice. */
  function renderPOs(d) {
    var po = d.purchaseOrders;
    if (!po || !po.count) return '';
    var st = Object.keys(po.byStatus || {}).map(function (k) {
      return k + ' ' + po.byStatus[k];
    }).join(', ');
    var html = kv([
      ['Purchase orders', '<td class="n">' + esc(po.count) + '</td>'],
      ['Value ordered',   money(po.totalValue)]
    ]);
    html += breakdown(['PO', 'Supplier', 'Job', 'Status', 'Value'], po.rows, function (r) {
      return text(r.poNumber || r.title) + text(r.supplier) + text(r.job) +
        text(r.status) + money(r.value);
    }, 'purchase orders');
    html += breakdown(['Supplier', 'Value ordered'], po.bySupplier, function (r) {
      return text(r.supplier) + money(r.value);
    }, 'suppliers');
    return section('Purchase orders', st, html) +
      '<div class="mathis-note">' + esc('Value ordered is quantity \u00d7 unit cost plus tax. ' +
        'It is not spend — the jobs table already counts delivered material. ' +
        'A blank job means the job is outside the window above, not that the PO is unassigned.') +
      '</div>';
  }

  /* The catalogue of codes, not what has been spent against them. */
  function renderCostCodes(d) {
    var cc = d.costCodes;
    if (!cc || !cc.count) return '';
    var tbl = breakdown(['Code', 'Description', 'Qty', 'Unit cost'], cc.rows, function (r) {
      return text((r.costCode || '') + (r.subCode ? '-' + r.subCode : '')) +
        text(r.description) + num(r.quantity) + rate(r.unitCost);
    }, 'cost codes');
    return section('Cost codes', cc.count + ' on file', tbl);
  }

  /* Three questions under one word, so three tables.
   *
   * The dollars here are a BREAKDOWN of the jobs table's actual cost, not an
   * addition to it — daily rows are what actual cost is made of. Same trap
   * purchase orders set from the other side, so it gets the same note. */
  function renderEquipment(d) {
    var eq = d.equipment;
    if (!eq || (!eq.count && !(eq.usage && eq.usage.rows && eq.usage.rows.rows.length))) return '';
    var u = eq.usage || {};
    var html = kv([
      ['Hours run', num(u.totalHours)],
      ['Cost of those hours', money(u.totalCost)]
    ]);
    html += breakdown(['Machine', 'Hours', 'Cost', 'Jobs'], u.rows, function (r) {
      return text(r.name) + num(r.hours) + money(r.cost) +
        text((r.jobs && r.jobs.rows || []).join(', '));
    }, 'machines');
    html += breakdown(['Machine', 'Unit cost'], eq.catalogue, function (r) {
      // A unit cost is an hourly rate too, and rounds the same way.
      return text(r.name) + rate(r.unitCost);
    }, 'machines on the roster');
    return section('Equipment', eq.count ? eq.count + ' on the roster' : '', html) +
      '<div class="mathis-note">' + esc('Equipment cost is already inside each job\u2019s spent figure above ' +
        '\u2014 this breaks it down by machine, it does not add to it. Hours cover only the jobs shown. ' +
        'The roster\u2019s unit cost is today\u2019s rate; a row keeps the rate it was written with.') +
      '</div>';
  }

  /* Names and assignments for everyone with the division; pay and hours only
   * for the levels whose own page shows them. When they are withheld the panel
   * says so, because an absence with no explanation reads as "we have no rates
   * on file" — a wrong answer to a question that was really about permission. */
  function renderEmployees(d) {
    var em = d.employees;
    if (!em || (!em.count && !(em.byJob && em.byJob.rows.length))) return '';
    var html = '';
    if (em.payVisible && em.worked) {
      html += kv([
        ['Hours worked', num(em.worked.totalHours)],
        ['Labor cost of those hours', money(em.worked.totalLaborCost)]
      ]);
      html += breakdown(['Employee', 'Hours', 'Labor cost', 'Jobs'], em.worked.rows, function (r) {
        return text(r.name) + num(r.hours) + money(r.laborCost) +
          text((r.jobs && r.jobs.rows || []).join(', '));
      }, 'people');
    }
    html += breakdown(em.payVisible ? ['Employee', 'Class', 'Non-PW', 'PW'] : ['Employee'],
      em.roster, function (r) {
        return em.payVisible
          ? text(r.name) + text(r.jobClass) + rate(r.nonPrevailingRate) + rate(r.prevailingRate)
          : text(r.name);
      }, 'people on the roster');
    html += breakdown(['Job', 'Assigned'], em.byJob, function (r) {
      return text(r.job) + text((r.assigned && r.assigned.rows || []).join(', '));
    }, 'jobs');

    var note = em.payVisible
      ? 'Labor cost is already inside each job\u2019s spent figure above \u2014 this breaks it down by person, ' +
        'it does not add to it. A row keeps the rate it was written with, which on a prevailing-wage job is the PW rate. ' +
        'Assigned is who was put on the job; hours are who actually worked.'
      : 'Pay rates and worked hours are not available at your access level \u2014 the division page does not show them either. ' +
        'Names and job assignments only.';
    return section('Employees', em.count ? em.count + ' on the roster' : '', html) +
      '<div class="mathis-note">' + esc(note) + '</div>';
  }

  /* Counted, never read. There is no file content anywhere in this digest, and
   * the note says so because a list of filenames invites being asked what the
   * contract says. */
  function renderDocuments(d) {
    var dv = d.documents;
    if (!dv || !dv.count) return '';
    var html = kv([
      ['Files', '<td class="n">' + esc(dv.count) + '</td>'],
      ['Total size', '<td class="n">' + esc(dv.totalMB) + ' MB</td>']
    ]);
    html += breakdown(['Job', 'Files'], dv.byJob, function (r) {
      return text(r.job) + '<td class="n">' + esc(r.count) + '</td>';
    }, 'jobs');
    html += breakdown(['File', 'Job', 'Uploaded by', 'When'], dv.recent, function (r) {
      return text(r.filename) + text(r.job) + text(r.uploadedBy) + text(r.uploadedAt);
    }, 'recent uploads');
    if (dv.jobsWithNoDocuments && dv.jobsWithNoDocuments.rows.length) {
      html += '<div class="mathis-note">' + esc('No paperwork on file: ' +
        dv.jobsWithNoDocuments.rows.join(', ') +
        (dv.jobsWithNoDocuments.truncated ? ' and others' : '') + '.') + '</div>';
    }
    return section('Documents', dv.count + ' files', html) +
      '<div class="mathis-note">' + esc('File names and counts only \u2014 nothing here is the contents of a file. ' +
        'Deleted files are excluded.' +
        (dv.truncated ? ' The read stopped at 500 files, so these counts are a floor.' : '')) + '</div>';
  }

  function renderJobs(d) {
    var rows = d.rows || [];
    var notes = [];
    var html = '';
    if (rows.length) {
      html = '<div class="mathis-wrap"><table class="mathis-tbl"><thead><tr>' +
        '<th>Job</th><th>Contract</th><th>Spent</th><th>Proj. cost</th><th>Proj. profit</th>' +
        '</tr></thead><tbody>';
      rows.forEach(function (r) {
        html += '<tr><td>' + esc(r.name) +
          (r.jobNumber ? '<br><span class="mathis-note">' + esc(r.jobNumber) + '</span>' : '') + '</td>' +
          moneyCell(r.contract) + moneyCell(r.actualCost) + moneyCell(r.projectedFinalCost) +
          moneyCell(r.projectedProfit, true) + '</tr>';
      });
      html += '</tbody></table></div>';

      notes.push('Projected profit is contract minus projected final cost.');
      if (d.truncated) {
        notes.push('Showing the ' + rows.length + ' most recent of ' + d.totalProjects + ' jobs.');
      }
      if (rows.some(function (r) { return r.projectedProfit === null; })) {
        notes.push('A dash means no contract value is on file — unknown, not zero.');
      }
    }

    // Collapsed, and after the jobs table: a digest carries all of these
    // whatever was asked, so the answer to the actual question stays first.
    html += renderRubber(d) + renderPOs(d) + renderCostCodes(d) +
      renderEquipment(d) + renderEmployees(d) + renderDocuments(d);
    post(html, notes);
  }

  /* Movement, not a position. Every other renderer here paints where things
   * stand; this one paints how far they have come, which is why the columns
   * are a from, a to and a delta rather than a single figure. */
  function renderJobHistory(d) {
    if (!d.enough) {
      post(kv([
        ['Days captured', '<td class="n">' + esc(d.days || 0) + '</td>']
      ]), [d.note || 'Not enough history yet to show a trend.',
           'The nightly snapshot builds this up one day at a time.']);
      return;
    }

    var html = kv([
      ['Window',        '<td class="n">' + esc(d.firstDay) + ' to ' + esc(d.lastDay) + '</td>'],
      ['Days captured', '<td class="n">' + esc(d.days) + '</td>']
    ]);
    html += breakdown(['Job', 'Proj. profit then', 'now', 'change'], d.rows, function (r) {
      return text(r.name + (r.partialWindow ? ' *' : '')) +
        money(r.from && r.from.projectedProfit) +
        money(r.to && r.to.projectedProfit) +
        moneyCell(r.change && r.change.projectedProfit, true);
    }, 'jobs');
    html += breakdown(['Day', 'Jobs', 'Spent', 'Proj. profit'], d.totals, function (r) {
      return text(r.day) + '<td class="n">' + esc(r.jobs) + '</td>' +
        money(r.actualCost) + money(r.projectedProfit);
    }, 'days');

    var notes = ['Change is across the window shown, biggest move first.'];
    if ((d.rows.rows || []).some(function (r) { return r.partialWindow; })) {
      notes.push('* entered the data part-way through the window, so its change covers less time.');
    }
    notes.push('A day is the projection as it stood, not what was spent that day. ' +
               'Nothing exists before ' + d.firstDay + '.');
    post(html, notes);
  }

  function renderPersonal(d) {
    var by = d.byStatus || {};
    var keys = Object.keys(by);
    if (!keys.length) return;
    var html = '<table class="mathis-tbl"><thead><tr><th>Status</th><th>Entries</th><th>Hours</th><th>Travel</th></tr></thead><tbody>';
    keys.forEach(function (k) {
      html += '<tr><td>' + esc(k) + '</td><td class="n">' + esc(by[k].entries) +
        '</td><td class="n">' + esc(by[k].hours) + '</td><td class="n">' + esc(by[k].travelHours) + '</td></tr>';
    });
    html += '</tbody></table>';
    post(html, ['Your own entries, ' + (d.window || 'recent') + '. Hours only — this data carries no pay rate.']);
  }

  /* One question, over the event stream.
   *
   * The stream exists because a tool loop is two or three model calls, and a
   * spinner for fifteen seconds with nothing behind it reads as broken. Step
   * events say what is being read while it is being read, and the answer
   * arrives as it is written.
   *
   * If the stream cannot be had — an old browser, a proxy that will not pass
   * text/event-stream, a server that answered with JSON — the same request is
   * made again for a single JSON body. The retry only happens when NOTHING has
   * been shown yet: falling back after half an answer has been painted would
   * print it twice. */
  function send() {
    if (state.busy) return;
    var q = (input.value || '').trim();
    if (!q) return;
    if (!token()) { add('err', 'You are signed out. Reload the page and sign in again.'); return; }

    input.value = '';
    input.style.height = 'auto';
    add('me', q);
    state.busy = true;
    sendBtn.disabled = true;

    var status = add('it', 'Thinking…');
    status.classList.add('mathis-note');
    var shown = { any: false };
    turn = { asked: q, answer: '', digests: [] };

    ask(q, status, shown, true)
      .catch(function (err) {
        if (shown.any) throw err;         // half an answer is on screen already
        return ask(q, status, shown, false);
      })
      .catch(function () {
        if (status.parentNode) status.remove();
        add('err', 'Could not reach Mathis. Check your connection and try again.');
      })
      .then(function () {
        if (status.parentNode) status.remove();
        addActions();
        state.busy = false;
        sendBtn.disabled = false;
        input.focus();
      });
  }

  /* What the user is actually looking at.
   *
   * Mathis is a server endpoint: it gets a message, a division and a thread id,
   * and nothing else about the page. So "how is this job doing" arrived with no
   * idea which job was open, and the answer was about the division.
   *
   * Two things are read, both from what the pages already maintain. The active
   * panel's id gives the tab. The per-job view globals give the job — a
   * top-level `let` in a classic script lands in the global lexical
   * environment, shared across scripts, so these resolve from here even though
   * they never become properties of window. That is the same mechanism the
   * DIVISION lookup above relies on.
   *
   * This is a HINT and the server treats it as one. It is read from the page by
   * script the user's own browser is running, so it authorises nothing and
   * fetches nothing — everything it could say, the user could have typed. Any
   * failure here sends less context, never a wrong answer: each read is
   * guarded, and an unreadable page simply sends nothing. */
  /* Written out one by one rather than looped over by name. A lexical binding
   * is not a property of anything, so reading one from a list of strings means
   * eval — and eval in a widget that is dropped onto every page is a bad trade
   * for four lines saved. */
  function openJobId() {
    try { if (typeof dailyViewProjId !== 'undefined' && dailyViewProjId) return dailyViewProjId; } catch (e) {}
    try { if (typeof bidViewProjId   !== 'undefined' && bidViewProjId)   return bidViewProjId;   } catch (e) {}
    try { if (typeof prodViewProjId  !== 'undefined' && prodViewProjId)  return prodViewProjId;  } catch (e) {}
    try { if (typeof docsProjectId   !== 'undefined' && docsProjectId)   return docsProjectId;   } catch (e) {}
    return null;
  }

  function pageContext() {
    var ctx = {};
    try {
      var panel = document.querySelector('.tab-panel.active');
      if (panel && panel.id) ctx.tab = panel.id.replace(/^tab-/, '');
    } catch (e) {}
    try {
      var id = openJobId();
      var list = [];
      try { if (typeof projectsList !== 'undefined' && projectsList) list = projectsList; } catch (e) {}
      for (var j = 0; id && j < list.length; j++) {
        if (list[j] && String(list[j].id) === String(id)) {
          ctx.job = String(list[j]['project-name'] || list[j].name || '').slice(0, 80);
          break;
        }
      }
    } catch (e) {}
    return (ctx.tab || ctx.job) ? ctx : undefined;
  }

  function body(q) {
    return JSON.stringify({
      message: q,
      division: division() || undefined,
      threadId: state.threadId,
      pageContext: pageContext()
    });
  }

  function ask(q, status, shown, streaming) {
    return fetch('/api/ai/mathis', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: streaming ? 'text/event-stream' : 'application/json',
        Authorization: 'Bearer ' + token()
      },
      body: body(q)
    }).then(function (r) {
      var ct = (r.headers && r.headers.get && r.headers.get('content-type')) || '';
      var canStream = streaming && r.ok && ct.indexOf('text/event-stream') >= 0
        && r.body && typeof r.body.getReader === 'function'
        && typeof TextDecoder !== 'undefined';
      if (canStream) return readStream(r.body.getReader(), status, shown);
      // Every guard on the server answers before the stream opens, so an error
      // is still an ordinary status code with a JSON body.
      return r.json().catch(function () {
        return { error: 'Mathis returned an unreadable response.' };
      }).then(function (j) {
        if (!r.ok || !j || j.error) {
          shown.any = true;             // an error IS a result; do not retry it
          add('err', (j && j.error) || 'Something went wrong.');
          return;
        }
        finish(j, j.answer, shown);
      });
    });
  }

  /* Frames are separated by a blank line, so the buffer is split on that and
   * the trailing fragment kept for the next chunk. A frame split across two
   * network reads is the normal case, not the edge one. */
  function readStream(reader, status, shown) {
    var dec = new TextDecoder();
    var buf = '';
    var answerEl = null;
    var payload = null;

    function frame(raw) {
      var ev = null, data = null;
      raw.split('\n').forEach(function (line) {
        if (line.indexOf('event: ') === 0) ev = line.slice(7).trim();
        else if (line.indexOf('data: ') === 0) {
          try { data = JSON.parse(line.slice(6)); } catch (e) { data = null; }
        }
      });
      if (!ev) return;

      if (ev === 'step' && data) {
        status.textContent = data.label + '…';
      } else if (ev === 'text' && data && data.text) {
        shown.any = true;
        if (!answerEl) { answerEl = add('it', ''); }
        answerEl.textContent += data.text;
        turn.answer += data.text;
        log.scrollTop = log.scrollHeight;
      } else if (ev === 'figures' && data) {
        shown.any = true;
        renderFigures(data);
      } else if (ev === 'error' && data) {
        shown.any = true;
        add('err', data.error || 'Something went wrong.');
      } else if (ev === 'done') {
        payload = data || {};
      }
    }

    function pump() {
      return reader.read().then(function (res) {
        if (res.done) {
          if (buf.trim()) frame(buf);
          if (payload) { finish(payload, null, shown); return; }
          // The stream ended without a done frame: the function hit its
          // duration ceiling, or something between here and it gave up. If
          // nothing was painted, throwing hands this to the JSON retry. If
          // half an answer is already on screen, a retry would print it twice,
          // so say what happened instead of leaving it looking finished.
          if (!shown.any) throw new Error('stream ended before it finished');
          add('err', 'The connection ended early — that answer may be incomplete.');
          return;
        }
        buf += dec.decode(res.value, { stream: true });
        var parts = buf.split('\n\n');
        buf = parts.pop();
        for (var i = 0; i < parts.length; i++) frame(parts[i]);
        return pump();
      });
    }
    return pump();
  }

  /* Shared tail for both paths. `answer` is passed only by the JSON path —
   * the stream has already painted its text. */
  function finish(payload, answer, shown) {
    if (payload.threadId) rememberThread(payload.threadId);
    state.turnsRemaining = payload.turnsRemaining;

    if (answer) { shown.any = true; turn.answer = answer; add('it', answer); }
    // The JSON path carries every digest at once; the stream has already
    // rendered each as it arrived, so this runs for the JSON path only —
    // keyed on which path called, not on whether the answer text was empty.
    if (answer !== null && payload.digests && payload.digests.length) {
      shown.any = true;
      payload.digests.forEach(renderFigures);
    }
    if (payload.answerTruncated) add('err', 'That answer was cut short — try a narrower question.');
    if (typeof payload.turnsRemaining === 'number' && payload.turnsRemaining <= 5) {
      add('it', payload.turnsRemaining + ' question' +
        (payload.turnsRemaining === 1 ? '' : 's') + ' left today.')
        .classList.add('mathis-note');
    }
  }

  // Only for signed-in users: the login page has no token and no division, and
  // a chat launcher floating over it would just be a puzzle.
  function start() {
    if (!token()) return;
    build();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
