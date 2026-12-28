/*
 * Equipment cost recovery, drawn from /api/equipment-utilization
 * (api/lib/equipment-metrics.js holds the rules).
 *
 *   EquipCost.panel(el, division, opts)
 *                                   the panel at the top of a division's
 *                                   Equipment Utilization tab: its machines'
 *                                   hours, utilization, break-even and
 *                                   recovery for the year. With
 *                                   opts.costs === false it draws hours and
 *                                   utilization only, whatever the server
 *                                   sent (the page's own level rule).
 *   EquipCost.executive(el)         the whole company, by division and
 *                                   machine by machine, each opening to its
 *                                   jobs, and Dust's vehicles:
 *                                   the Executive division's Equipment tab and
 *                                   the Equipment page's Usage tab.
 *
 * Everything lives in this closure and under the `ec-` class prefix: the
 * pages that load it declare hundreds of globals of their own. Every name
 * shown is put through esc() — machine names are typed by people.
 */
(function () {
  'use strict';
  if (window.EquipCost) return;

  // Where machines log hours: the job divisions, the quarry, and Trucking
  // (its Truck Tracking hauls, by unit number).
  const DIVS = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'trucking'];
  const STATE = {
    covering:         { label: 'Covering its cost',  cls: 'ok',    rank: 4 },
    short:            { label: 'Below break-even',   cls: 'warn',  rank: 1 },
    idle:             { label: 'Idle',               cls: 'bad',   rank: 0 },
    'no-cost':        { label: 'No costs on register', cls: 'muted', rank: 3 },
    used:             { label: 'Used',               cls: 'ok',    rank: 4 },
    gone:             { label: 'Sold / retired',     cls: 'muted', rank: 6 },
    'not-in-service': { label: 'Not in service yet', cls: 'muted', rank: 5 },
    unregistered:     { label: 'Not on the register', cls: 'info', rank: 2 },
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  const num = (n, d) => (n == null || !Number.isFinite(Number(n)) ? '—'
    : Number(n).toLocaleString('en-US', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }));
  const hrs = n => (n == null ? '—' : num(n, Math.abs(n) < 100 && n % 1 ? 1 : 0));
  const money = n => (n == null ? '—' : (n < 0 ? '-$' : '$') + num(Math.abs(Math.round(n))));
  const pct = n => (n == null ? '—' : `${num(n * 100, n > 0 && n < 0.1 ? 1 : 0)}%`);
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dateText = s => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${MONTHS[Number(s.slice(5, 7)) - 1]} ${Number(s.slice(8, 10))}, ${s.slice(0, 4)}` : '—');

  // ── Data ─────────────────────────────────────────────────────────────────

  const cache = new Map();
  function load(division, year, fresh) {
    const key = `${division}|${year || ''}`;
    if (!fresh && cache.has(key)) return cache.get(key);
    const token = localStorage.getItem('fct_token') || '';
    const p = fetch(`/api/equipment-utilization?division=${encodeURIComponent(division)}${year ? `&year=${encodeURIComponent(year)}` : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then(async res => {
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || `The server answered ${res.status}.`);
      // An answer without the figures (a stand-in server, a proxy's page) is
      // said as an error on the card, never drawn half.
      if (!Array.isArray(data.machines) || !data.fleet || !data.period) throw new Error('The server\'s answer had no figures in it.');
      return data;
    });
    cache.set(key, p);
    p.catch(() => cache.delete(key));
    return p;
  }

  // The panels drawn on this page, so a change of the company's hours a work
  // day made elsewhere (a Mathis card, in this tab or another of this
  // browser) reads them again: invalidate(). Never under the user's hand: a
  // panel with the focus in it, or its hours editor open, waits until neither
  // is so (looking again when the focus leaves it, and every few seconds); a
  // page in a tab in the background waits until the tab is shown again (the
  // card is confirmed in the Mathis console's own tab); a panel not showing
  // waits until it is opened again (panel() and executive() are called each
  // time their tab is).
  const live = [];
  function track(el, refresh, busy) {
    const e = { el, refresh, busy, stale: false };
    live.push(e);
    return e;
  }
  function settle(e) {
    if (!e || !e.stale || !e.el.isConnected) return;
    if (document.visibilityState === 'hidden') {
      if (!e.hidden) {
        e.hidden = true;
        document.addEventListener('visibilitychange', () => { e.hidden = false; settle(e); }, { once: true });
      }
      return;
    }
    if (!e.el.getClientRects().length) return;
    if (e.busy() || e.el.contains(document.activeElement)) {
      if (!e.waiting) {
        e.waiting = true;
        e.el.addEventListener('focusout', () => setTimeout(() => { e.waiting = false; settle(e); }, 0), { once: true });
      }
      if (!e.timer) e.timer = setTimeout(() => { e.timer = null; settle(e); }, 2000);
      return;
    }
    e.stale = false;
    e.refresh();
  }
  function invalidate() {
    cache.clear();
    for (let i = live.length - 1; i >= 0; i--) {
      const e = live[i];
      if (!e.el.isConnected) { live.splice(i, 1); continue; }
      e.stale = true;
      settle(e);
    }
  }
  function staleFor(el) {
    return live.find(e => e.el === el && e.stale) || null;
  }

  // ── Look ─────────────────────────────────────────────────────────────────

  function style() {
    if (document.getElementById('ec-style')) return;
    const s = document.createElement('style');
    s.id = 'ec-style';
    s.textContent = `
      .ec { --ec-muted: #8f8fa0; color: var(--text, #e0e0e0); font-size: 0.85rem; }
      .ec-card { background: var(--surface, #111118); border: 1px solid var(--border, #2a2a3a); border-radius: 8px; padding: 0.9rem 1rem; margin-bottom: 1rem; }
      .ec-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0.5rem 1rem; margin-bottom: 0.35rem; }
      .ec-title { font-size: 0.95rem; font-weight: 700; }
      .ec-sub, .ec-note { color: var(--ec-muted); font-size: 0.78rem; }
      .ec-note { margin-top: 0.6rem; line-height: 1.45; }
      .ec-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
      .ec select, .ec input[type=search], .ec input[type=number] { font: inherit; font-size: 0.8rem; color: var(--text, #e0e0e0); background: var(--surface2, #1a1a26);
        border: 1px solid var(--border, #2a2a3a); border-radius: 5px; padding: 0.3rem 0.5rem; }
      .ec input[type=number] { width: 4.5rem; }
      .ec-btn { font: inherit; font-size: 0.74rem; font-weight: 700; letter-spacing: 0.04em; color: var(--text, #e0e0e0); background: var(--surface2, #1a1a26);
        border: 1px solid var(--border, #2a2a3a); border-radius: 5px; padding: 0.32rem 0.65rem; cursor: pointer; }
      .ec-btn:hover { border-color: var(--ec-muted); }
      .ec-link { background: none; border: none; color: #93c5fd; font: inherit; font-size: 0.78rem; cursor: pointer; padding: 0; text-decoration: underline; }
      .ec-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.55rem; margin: 0.7rem 0 0.9rem; }
      .ec-tile { background: var(--surface2, #1a1a26); border: 1px solid var(--border, #2a2a3a); border-radius: 6px; padding: 0.55rem 0.7rem; }
      .ec-tile .l { font-size: 0.64rem; letter-spacing: 0.1em; text-transform: uppercase; color: var(--ec-muted); }
      .ec-tile .v { font-size: 1.2rem; font-weight: 650; font-variant-numeric: tabular-nums; margin-top: 0.1rem; }
      .ec-tile .s { font-size: 0.74rem; color: var(--ec-muted); }
      .ec-scroll { overflow-x: auto; border: 1px solid var(--border, #2a2a3a); border-radius: 6px; }
      .ec table { border-collapse: collapse; width: 100%; font-size: 0.8rem; }
      .ec th, .ec td { padding: 0.4rem 0.55rem; border-bottom: 1px solid var(--border, #2a2a3a); text-align: left; vertical-align: middle; white-space: nowrap; }
      .ec th { font-size: 0.64rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ec-muted); background: var(--surface2, #1a1a26); font-weight: 700; }
      .ec th[data-sort] { cursor: pointer; user-select: none; }
      .ec th[data-sort]:hover { color: var(--text, #e0e0e0); }
      .ec th.on::after { content: ' ▾'; }
      .ec th.on.asc::after { content: ' ▴'; }
      .ec td.n, .ec th.n { text-align: right; font-variant-numeric: tabular-nums; }
      .ec tfoot td { font-weight: 700; background: var(--surface2, #1a1a26); }
      .ec .nm { white-space: normal; min-width: 12rem; }
      .ec .nm small { display: block; color: var(--ec-muted); font-size: 0.7rem; }
      .ec-bar { display: inline-block; width: 52px; height: 6px; border-radius: 3px; background: var(--border, #2a2a3a); vertical-align: middle; margin-right: 0.35rem; overflow: hidden; }
      .ec-bar i { display: block; height: 100%; border-radius: 3px; background: #60a5fa; }
      .ec-bar i.ok { background: #22c55e; } .ec-bar i.warn { background: #fbbf24; } .ec-bar i.bad { background: #f87171; }
      .ec-tag { display: inline-block; font-size: 0.68rem; font-weight: 700; padding: 0.08rem 0.45rem; border-radius: 999px; border: 1px solid; }
      .ec-tag.ok { color: #4ade80; border-color: rgba(74,222,128,0.4); } .ec-tag.warn { color: #fbbf24; border-color: rgba(251,191,36,0.4); }
      .ec-tag.bad { color: #f87171; border-color: rgba(248,113,113,0.4); } .ec-tag.info { color: #93c5fd; border-color: rgba(147,197,253,0.4); }
      .ec-tag.muted { color: var(--ec-muted); border-color: var(--border, #2a2a3a); }
      .ec-open { background: none; border: none; color: inherit; font: inherit; text-align: left; cursor: pointer; padding: 0; }
      .ec-open::before { content: '▸'; display: inline-block; width: 1em; color: var(--ec-muted); }
      .ec-open[aria-expanded=true]::before { content: '▾'; }
      .ec-open:hover { text-decoration: underline; }
      .ec tr.ec-detail > td { white-space: normal; background: var(--surface2, #1a1a26); padding: 0.55rem 0.8rem 0.8rem 1.6rem; }
      .ec tr.ec-detail table { width: auto; min-width: 26rem; }
      .ec-msg { padding: 0.9rem 0.2rem; color: var(--ec-muted); }
      .ec-msg.err { color: #f87171; }
      .ec-good { color: #4ade80; } .ec-bad { color: #f87171; } .ec-warn { color: #fbbf24; }
      .ec h3 { font-size: 0.68rem; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ec-muted); margin: 1rem 0 0.45rem; font-weight: 700; }
      .ec-spark { display: inline-flex; align-items: flex-end; gap: 1px; height: 16px; vertical-align: middle; }
      .ec-spark b { width: 4px; background: #60a5fa; border-radius: 1px 1px 0 0; min-height: 1px; opacity: 0.85; }
      .ec-spark b.z { background: var(--border, #2a2a3a); }
      .ec-units { margin: 0.3rem 0 0; padding-left: 1.1rem; }
      .ec-units li { margin: 0.1rem 0; }
      @media print {
        .ec, .ec-card, .ec-tile, .ec th, .ec tfoot td { background: #fff !important; color: #111 !important; border-color: #bbb !important; }
        .ec-controls .ec-btn, .ec-controls select, .ec-controls input, .ec-link, .ec-noprint { display: none !important; }
        .ec-sub, .ec-note, .ec-tile .l, .ec-tile .s, .ec th, .ec .nm small { color: #444 !important; }
        .ec-scroll { overflow: visible; border-color: #bbb; }
        .ec th, .ec td { white-space: normal; padding: 0.25rem 0.35rem; font-size: 0.68rem; }
        .ec-tag { border-color: #999 !important; color: #111 !important; }
      }`;
    document.head.appendChild(s);
  }

  const tag = state => { const s = STATE[state] || STATE.used; return `<span class="ec-tag ${s.cls}">${esc(s.label)}</span>`; };
  const bar = (frac, cls) => (frac == null ? '' : `<span class="ec-bar"><i class="${cls || ''}" style="width:${Math.max(0, Math.min(100, frac * 100)).toFixed(1)}%"></i></span>`);
  const recoveryCls = r => (r == null ? '' : r >= 1 ? 'ok' : r >= 0.5 ? 'warn' : 'bad');
  function spark(months, year) {
    let max = 0;
    const vals = [];
    for (let i = 1; i <= 12; i++) { const v = (months || {})[`${year}-${String(i).padStart(2, '0')}`] || 0; vals.push(v); if (v > max) max = v; }
    return `<span class="ec-spark" title="${esc(vals.map((v, i) => `${MONTHS[i]} ${num(v, 1)} h`).join(' · '))}">${vals.map(v =>
      `<b class="${v ? '' : 'z'}" style="height:${max ? Math.max(1, Math.round(v / max * 16)) : 1}px"></b>`).join('')}</span>`;
  }

  function periodLine(r) {
    const p = r.period;
    if (!p.started) return `${r.year} has not started yet. Its figures begin on its first work day.`;
    const span = p.complete ? `All of ${r.year}` : `${r.year} to date, through ${dateText(p.to)}`;
    return `${span} · ${num(p.workDays)} of ${num(p.yearWorkDays)} work days · ${num(r.hoursPerDay, r.hoursPerDay % 1 ? 1 : 0)} hours a work day = `
      + `${num(p.workDays * r.hoursPerDay)} available hours a machine`;
  }
  function yearSelect(r, cls) {
    return `<select class="${cls}" aria-label="Year">${r.years.map(y => `<option value="${y}"${y === r.year ? ' selected' : ''}>${y}</option>`).join('')}</select>`;
  }

  // A sortable table. `cols`: [{ key, label, num, get(row) for sorting, cell(row) → html, foot }].
  // `open`: { key(row), isOpen(key), html(row) } gives a row a detail row under it.
  function table(rows, cols, sort, foot, open) {
    const s = sort || {};
    const col = cols.find(c => c.key === s.key);
    const list = col && col.get ? rows.slice().sort((a, b) => {
      const x = col.get(a), y = col.get(b);
      const nx = x == null || x === '', ny = y == null || y === '';
      if (nx || ny) return nx === ny ? 0 : nx ? 1 : -1;            // blanks last either way
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return s.asc ? c : -c;
    }) : rows;
    const head = cols.map(c => {
      const cls = [c.num ? 'n' : '', c.key === s.key ? 'on' : '', c.key === s.key && s.asc ? 'asc' : ''].filter(Boolean).join(' ');
      return `<th${cls ? ` class="${cls}"` : ''}${c.get ? ` data-sort="${c.key}"` : ''}${c.title ? ` title="${esc(c.title)}"` : ''}>${esc(c.label)}</th>`;
    }).join('');
    const body = list.map(r => `<tr>${cols.map(c => `<td${c.num ? ' class="n"' : c.cls ? ` class="${c.cls}"` : ''}>${c.cell(r)}</td>`).join('')}</tr>`
      + (open && open.isOpen(open.key(r)) ? `<tr class="ec-detail"><td colspan="${cols.length}">${open.html(r)}</td></tr>` : '')).join('');
    const tf = foot ? `<tfoot><tr>${cols.map(c => `<td${c.num ? ' class="n"' : ''}>${c.foot != null ? c.foot : ''}</td>`).join('')}</tr></tfoot>` : '';
    return `<div class="ec-scroll"><table><thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${cols.length}" class="ec-sub">No machines.</td></tr>`}</tbody>${tf}</table></div>`;
  }
  // A click on a name opens or shuts its detail row in place, so the table
  // keeps its scroll and the name its focus. onOpen(key, cell) once opened.
  function openable(root, rows, set, open, onOpen) {
    root.querySelectorAll('.ec-open').forEach(b => b.addEventListener('click', () => {
      const key = b.getAttribute('data-open');
      const tr = b.closest('tr');
      if (set.has(key)) {
        set.delete(key);
        if (tr.nextElementSibling && tr.nextElementSibling.classList.contains('ec-detail')) tr.nextElementSibling.remove();
      } else {
        set.add(key);
        const row = rows.find(r => open.key(r) === key);
        const d = document.createElement('tr');
        d.className = 'ec-detail';
        d.innerHTML = `<td colspan="${tr.children.length}">${open.html(row)}</td>`;
        tr.after(d);
        if (onOpen) onOpen(key);
      }
      b.setAttribute('aria-expanded', String(set.has(key)));
    }));
  }
  const opener = (key, name, on) => `<button type="button" class="ec-open" data-open="${esc(key)}" aria-expanded="${on}">${esc(name)}</button>`;

  // Clicking a heading sorts by it; again, the other way.
  function sortable(root, sort, redraw) {
    root.querySelectorAll('th[data-sort]').forEach(th => th.addEventListener('click', () => {
      const k = th.getAttribute('data-sort');
      if (sort.key === k) sort.asc = !sort.asc; else { sort.key = k; sort.asc = false; }
      redraw();
    }));
  }

  const miles = m => (m.odometer == null ? '' : `${Number(m.odometer).toLocaleString(undefined, { maximumFractionDigits: 0 })} mi${m.odometerAsOf ? ` (${m.odometerAsOf})` : ''}`);
  const nameCell = (m, name) => `${name || esc(m.name)}<small>${esc([m.vin ? `VIN ${m.vin}` : '', m.type, miles(m), m.status && m.status !== 'Active' ? m.status : ''].filter(Boolean).join(' · ')
    || (m.onRegister ? '' : 'On no row of the equipment register'))}</small>`;
  const label = (r, d) => (r.labels && r.labels[d]) || d;

  // How Truck Tracking's units were matched to machines (r.trucking, the
  // company's view and Trucking's): what the office can fix is said by unit.
  function truckNote(r) {
    const t = r.trucking;
    if (!t || !t.rows) return '';
    const unitName = u => (u.unit ? `Unit ${u.unit}` : 'Rows with no unit');
    const hw = h => `${hrs(h)} ${h === 1 ? 'hr' : 'hrs'}`;
    const lines = [];
    lines.push(`Truck Tracking: ${num(t.matchedRows)} of ${num(t.rows)} hauls matched to a machine by unit number (the last four of its VIN), ${hw(t.matchedHours)} counted.`
      + (t.setAside && t.setAside.hours ? ` ${hw(t.setAside.hours)} on ${num(t.setAside.days)} ${t.setAside.days === 1 ? 'day' : 'days'} were also logged on a job by hand and are counted once.` : ''));
    const items = [];
    for (const u of t.unmatched || []) {
      items.push(`<li><b>${esc(unitName(u))}</b> · ${hw(u.hours)}, ${num(u.rows)} ${u.rows === 1 ? 'haul' : 'hauls'}: ${u.notTrucks && u.notTrucks.length
        ? `only ${esc(u.notTrucks.join(', '))} ${u.notTrucks.length === 1 ? 'has' : 'have'} that number, and it is no truck`
        : u.unit ? 'no machine on the register has that number' : 'pick the unit on those rows'}</li>`);
    }
    for (const u of t.several || []) {
      items.push(`<li><b>${esc(unitName(u))}</b> · ${hw(u.hours)}, ${num(u.rows)} ${u.rows === 1 ? 'haul' : 'hauls'}: ${esc(u.machines.join(' and '))} both end in that number</li>`);
    }
    return `<div class="ec-note">${esc(lines[0])}${items.length
      ? ` These units' hours are listed as not on the register until they match one machine (the unit number is the last four of the VIN):<ul class="ec-units">${items.join('')}</ul>`
      : ''}</div>`;
  }

  // ── The division panel ───────────────────────────────────────────────────

  function panel(el, division, opts) {
    if (!el) return;
    style();
    if (el.getAttribute('data-ec') === division) { settle(staleFor(el)); return; }      // drawn already; the ↻ reloads it
    el.setAttribute('data-ec', division);
    el.className = 'ec';
    const st = { year: null, sort: { key: null, asc: false }, all: false, data: null };
    const draw = () => {
      const r = st.data;
      if (!r) return;
      const here = m => (m.byDivision || {})[division] || 0;
      const reg = r.machines.filter(m => m.onRegister);
      // The page can hold the costs back where the server would send them
      // (opts.costs === false): a machine's state then reads as the server
      // gives it without costs.
      const costs = r.costs && !(opts && opts.costs === false);
      const stateOf = m => (!costs && ['covering', 'short', 'no-cost'].includes(m.state) ? 'used' : m.state);
      if (!st.sort.key) st.sort.key = costs ? 'short' : 'here';
      const f = r.fleet;
      const tiles = [
        ['Machines', num(f.machines), `${num(f.used)} used · ${num(f.idle)} idle${reg.length > f.machines ? ` · ${num(reg.length - f.machines)} from other divisions` : ''}`],
        ['Utilization', pct(f.utilization), `${hrs(f.hours)} of ${num(f.availableHours)} available hrs`],
      ];
      if (costs) {
        tiles.push(['Ownership cost to date', money(f.costToDate), `${money(f.annualCost)} a year · ${num(f.costed)} with costs`]);
        tiles.push(['Earned at internal rates', money(f.earned), `Recovery ${pct(f.recovery)}`]);
        tiles.push(['Below break-even', num(f.belowBreakEven), f.shortfall ? `Short ${money(f.shortfall)} to date` : 'None short']);
      }
      const cols = [
        { key: 'name', label: 'Machine', cls: 'nm', get: m => m.name.toLowerCase(), cell: m => nameCell(m) },
        { key: 'here', label: `Hours, ${label(r, division)}`, num: true, get: here, cell: m => hrs(here(m)) },
        { key: 'other', label: 'Other divisions', num: true, get: m => (m.hours || 0) - here(m), title: 'Hours the machine worked for other divisions this year',
          cell: m => { const o = (m.hours || 0) - here(m); return o > 0 ? `${hrs(o)}<span class="ec-sub"> · ${esc(Object.keys(m.byDivision).filter(d => d !== division && m.byDivision[d]).map(d => label(r, d)).join(', '))}</span>` : '—'; } },
        { key: 'util', label: 'Utilization', num: true, get: m => m.utilization, title: 'All its hours ÷ its available hours',
          cell: m => `${bar(m.utilization)}${pct(m.utilization)}` },
      ];
      if (costs) {
        cols.push({ key: 'be', label: 'Break-even to date', num: true, get: m => m.breakEvenToDate, title: 'Ownership cost to date ÷ internal rate', cell: m => (m.breakEvenToDate == null ? '—' : `${hrs(m.breakEvenToDate)} h`) });
        cols.push({ key: 'rec', label: 'Recovery', num: true, get: m => m.recovery, title: 'Hours ÷ break-even hours to date', cell: m => `${bar(m.recovery == null ? null : Math.min(1, m.recovery), recoveryCls(m.recovery))}${pct(m.recovery)}` });
        cols.push({ key: 'short', label: 'Short by', num: true, get: m => m.shortfall, cell: m => (m.shortfall ? `<span class="ec-warn">${money(m.shortfall)}</span>` : m.shortfall === 0 ? '—' : '') });
      }
      cols.push({ key: 'state', label: 'Status', get: m => (STATE[stateOf(m)] || STATE.used).rank, cell: m => tag(stateOf(m)) });
      const LIMIT = 12;
      const sorted = r.machines;
      let html = table(sorted, cols, st.sort);
      if (!st.all && sorted.length > LIMIT) {
        // Only the first rows of the sorted table, the rest behind "Show all".
        const tmp = document.createElement('div');
        tmp.innerHTML = html;
        const trs = tmp.querySelectorAll('tbody tr');
        for (let i = LIMIT; i < trs.length; i++) trs[i].remove();
        html = tmp.innerHTML;
      }
      el.innerHTML = `<div class="ec-card">
        <div class="ec-head"><span class="ec-title">Cost recovery</span>
          <span class="ec-controls">${yearSelect(r, 'ec-year')}<button class="ec-btn ec-reload" title="Read the figures again">↻</button></span></div>
        <div class="ec-sub">${esc(periodLine(r))}</div>
        ${r.registerCount ? '' : `<div class="ec-note ec-warn">The equipment register has not been loaded yet (Divisions → Equipment → Rename), so no machine has its VIN or costs here: the hours below are by the names on the jobs.</div>`}
        <div class="ec-tiles">${tiles.map(([l, v, s]) => `<div class="ec-tile"><div class="l">${esc(l)}</div><div class="v">${esc(v)}</div><div class="s">${esc(s)}</div></div>`).join('')}</div>
        ${html}
        ${sorted.length > LIMIT ? `<div style="margin-top:0.45rem"><button class="ec-link ec-all">${st.all ? 'Show fewer' : `Show all ${num(sorted.length)}`}</button></div>` : ''}
        <div class="ec-note">Available hours count every work day (Mon–Fri less six holidays) at the company's hours a day, from the in-service date for a machine bought this year. ${costs
          ? 'Ownership cost is the register\'s yearly payment or depreciation, insurance, registration and other costs, spread over the year\'s work days; break-even is that cost ÷ the internal rate, and a machine covers its cost when its hours reach break-even. Totals count this division\'s own machines; a machine that also works elsewhere is counted where it is based.'
          : 'Totals count this division\'s own machines.'} ${division === 'trucking'
          ? 'Trucking\'s hours are Truck Tracking\'s, each haul matched to the machine whose VIN ends in its unit number.'
          : 'The Trucking division\'s hours are Truck Tracking\'s, matched to machines by unit number.'} Dust is not counted yet.</div>
        ${truckNote(r)}
      </div>`;
      el.querySelector('.ec-year').addEventListener('change', e => go(Number(e.target.value)));
      el.querySelector('.ec-reload').addEventListener('click', () => go(st.year, true));
      const all = el.querySelector('.ec-all');
      if (all) all.addEventListener('click', () => { st.all = !st.all; draw(); });
      sortable(el, st.sort, draw);
    };
    const go = (year, fresh) => {
      st.year = year;
      if (!st.data) el.innerHTML = '<div class="ec-card"><div class="ec-msg">Reading the equipment figures…</div></div>';
      load(division, year, fresh).then(r => { st.data = r; st.year = r.year; draw(); }, err => {
        el.innerHTML = `<div class="ec-card"><div class="ec-msg err">Cost recovery could not be read: ${esc(err.message)} <button class="ec-link ec-retry">Try again</button></div></div>`;
        el.querySelector('.ec-retry').addEventListener('click', () => go(year, true));
      });
    };
    track(el, () => go(st.year, true), () => false);
    go(null);
  }

  // ── The whole company ────────────────────────────────────────────────────
  // The Executive division's Equipment tab, and the Usage tab of the
  // Equipment page (equipment-rename.html).

  function executive(el) {
    if (!el) return;
    style();
    if (el.getAttribute('data-ec') === 'all') { settle(staleFor(el)); return; }
    el.setAttribute('data-ec', 'all');
    el.classList.add('ec');
    const st = { year: null, division: '', state: '', search: '', sort: { key: 'short', asc: false }, vsort: { key: 'hours', asc: false }, data: null, editing: false,
      open: new Set(), vopen: new Set(), jobs: new Map() };

    // One machine's jobs, read when its name is first clicked: st.jobs keeps
    // { jobs } or { error } by machine, and starts over with the figures.
    const jobsHtml = m => {
      const r = st.data, got = st.jobs.get(m.key);
      if (!got || got.loading) return '<span class="ec-sub">Reading its jobs…</span>';
      if (got.error) return `<span class="ec-bad">Its jobs could not be read: ${esc(got.error)}</span> <button type="button" class="ec-link ec-jobs-retry">Try again</button>`;
      if (!got.jobs.length) return `<span class="ec-sub">No hours in ${r.year}.</span>`;
      return `<table><thead><tr><th>Division</th><th>Job or customer</th><th class="n">Hours</th><th class="n">Days</th><th class="n">Charged</th><th>Last used</th></tr></thead><tbody>${got.jobs.map(j =>
        `<tr><td>${esc(label(r, j.division))}</td><td>${esc([j.number, j.name || (j.id ? `Job ${j.id}` : ({ quarry: 'No location set', trucking: 'No customer set' }[j.division] || 'No job set'))].filter(Boolean).join(' · '))}</td>`
        + `<td class="n">${hrs(j.hours)}</td><td class="n">${num(j.days)}</td><td class="n">${money(j.charged)}</td><td>${esc(dateText(j.last))}</td></tr>`).join('')}</tbody></table>`;
    };
    const mOpen = { key: m => m.key, isOpen: k => st.open.has(k), html: jobsHtml };
    function showJobs(key) {
      const b = [...el.querySelectorAll('.ec-machines .ec-open')].find(x => x.getAttribute('data-open') === key);
      const d = b && b.closest('tr').nextElementSibling;
      const m = st.data && st.data.machines.find(x => x.key === key);
      if (!m || !d || !d.classList.contains('ec-detail')) return;
      d.firstElementChild.innerHTML = jobsHtml(m);
      const again = d.querySelector('.ec-jobs-retry');
      if (again) again.addEventListener('click', () => { st.jobs.delete(key); readJobs(key); showJobs(key); });
    }
    function readJobs(key) {
      if (st.jobs.has(key)) { showJobs(key); return; }
      const jobs = st.jobs;
      jobs.set(key, { loading: true });
      const done = v => { jobs.set(key, v); if (jobs === st.jobs) showJobs(key); };
      fetch(`/api/equipment-utilization?division=all&year=${st.data.year}&machine=${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${localStorage.getItem('fct_token') || ''}` },
      }).then(async res => {
        const j = await res.json().catch(() => null);
        if (!res.ok || !j || !j.ok) throw new Error((j && j.error) || `The server answered ${res.status}.`);
        done({ jobs: j.jobs });
      }).catch(err => done({ error: err.message }));
    }

    // Dust's vehicles, and what each worked for.
    const vKey = v => v.name.toLowerCase();
    const vOpen = { key: vKey, isOpen: k => st.vopen.has(k), html: v => `<table><thead><tr><th>Customer</th><th class="n">Hours</th><th class="n">Days</th><th>Last used</th></tr></thead><tbody>${v.customers.map(c =>
      `<tr><td>${esc(c.name || 'No customer set')}</td><td class="n">${hrs(c.hours)}</td><td class="n">${num(c.days)}</td><td>${esc(dateText(c.last))}</td></tr>`).join('')}</tbody></table>` };
    const vehiclesShown = r => (r.vehicles ? r.vehicles.list.filter(v => {
      const q = st.search.toLowerCase();
      return !q || [v.name, ...v.units].some(x => String(x).toLowerCase().includes(q));
    }) : []);
    const vCols = r => [
      { key: 'name', label: 'Vehicle', cls: 'nm', get: v => v.name.toLowerCase(),
        cell: v => `${opener(vKey(v), v.name, st.vopen.has(vKey(v)))}${v.units.length ? `<small>Unit ${esc(v.units.join(', '))}</small>` : ''}` },
      { key: 'hours', label: 'Hours', num: true, get: v => v.hours, cell: v => `<b>${hrs(v.hours)}</b>` },
      { key: 'months', label: 'By month', cell: v => spark(v.months, r.year) },
      { key: 'util', label: 'Utilization', num: true, get: v => v.utilization, title: 'Its hours ÷ its available hours; blank where one name is several unit numbers', cell: v => `${bar(v.utilization)}${pct(v.utilization)}` },
      { key: 'days', label: 'Days used', num: true, get: v => v.days, cell: v => num(v.days) },
      { key: 'last', label: 'Last used', get: v => v.lastUsed, cell: v => esc(dateText(v.lastUsed)) },
    ];
    const vehiclesHtml = r => {
      if (!r.vehicles) return '<div class="ec-note ec-bad">Dust\'s vehicles could not be read, so they are missing here. Press ↻ to try again.</div>';
      return `<div class="ec-vehicles">${r.vehicles.list.length ? table(vehiclesShown(r), vCols(r), st.vsort, false, vOpen)
        : '<div class="ec-sub">No Dust vehicle hours in this period.</div>'}</div>
        ${r.vehicles.noVehicle > 0 ? `<div class="ec-note ec-warn">${hrs(r.vehicles.noVehicle)} Dust hours are on entries that name no vehicle.</div>` : ''}
        <div class="ec-note">From Dust Control Tracking. These hours are not in the totals above: Dust's vehicles are not matched to the register yet, and a dust haul also logged on Truck Tracking already counts there.</div>`;
    };

    const filtered = r => r.machines.filter(m => {
      if (st.division && m.homeDivision !== st.division && !((m.byDivision || {})[st.division] > 0)) return false;
      if (st.state === 'below' && !(m.state === 'short' || (m.state === 'idle' && m.onRegister))) return false;
      if (st.state && st.state !== 'below' && m.state !== st.state) return false;
      if (st.search) {
        const q = st.search.toLowerCase();
        if (![m.name, m.vin, m.type, m.make, m.model].some(v => String(v || '').toLowerCase().includes(q))) return false;
      }
      return true;
    });
    const shownDivs = r => DIVS.filter(d => r.machines.some(m => (m.byDivision || {})[d] > 0) || (r.byDivision || []).some(t => t.key === d));

    function draw() {
      const r = st.data;
      const f = r.fleet;
      const costs = r.costs;
      const tiles = [
        ['Machines on the register', num(f.machines), `${num(f.used)} used · ${num(f.idle)} idle`],
        ['Fleet utilization', pct(f.utilization), `${hrs(f.hours)} of ${num(f.availableHours)} available hrs`],
      ];
      if (costs) {
        tiles.push(['Ownership cost to date', money(f.costToDate), `${money(f.annualCost)} a year`]);
        tiles.push(['Earned at internal rates', money(f.earned), `Recovery ${pct(f.recovery)}`]);
        tiles.push(['Below break-even', `${num(f.belowBreakEven)} of ${num(f.costed)}`, f.shortfall ? `Short ${money(f.shortfall)} to date` : 'None short']);
      }
      if (r.vehicles) tiles.push(['Dust vehicles', num(r.vehicles.list.length), `${hrs(r.vehicles.hours)} hrs, counted separately`]);
      tiles.push(['Not on the register', num(f.unregistered), f.unregistered ? `${hrs(f.unregisteredHours)} hrs under other names` : 'Every name matched']);

      // By division.
      const dcols = [
        { key: 'label', label: 'Division', get: t => t.label, cell: t => esc(t.label) },
        { key: 'machines', label: 'Machines based here', num: true, get: t => t.machines, cell: t => num(t.machines) },
        { key: 'worked', label: 'Hours worked here', num: true, get: t => t.hoursWorked, title: 'Every machine\'s hours on this division\'s jobs, on the register or not', cell: t => hrs(t.hoursWorked) },
        { key: 'util', label: 'Utilization', num: true, get: t => t.utilization, title: 'Its own machines\' hours ÷ their available hours', cell: t => `${bar(t.utilization)}${pct(t.utilization)}` },
        { key: 'idle', label: 'Idle', num: true, get: t => t.idle, cell: t => num(t.idle) },
      ];
      if (costs) {
        dcols.push({ key: 'cost', label: 'Ownership to date', num: true, get: t => t.costToDate, cell: t => money(t.costToDate) });
        dcols.push({ key: 'earned', label: 'Earned', num: true, get: t => t.earned, cell: t => money(t.earned) });
        dcols.push({ key: 'rec', label: 'Recovery', num: true, get: t => t.recovery, cell: t => `${bar(t.recovery == null ? null : Math.min(1, t.recovery), recoveryCls(t.recovery))}${pct(t.recovery)}` });
        dcols.push({ key: 'below', label: 'Below break-even', num: true, get: t => t.belowBreakEven, cell: t => num(t.belowBreakEven) });
        dcols.push({ key: 'short', label: 'Short by', num: true, get: t => t.shortfall, cell: t => (t.shortfall ? `<span class="ec-warn">${money(t.shortfall)}</span>` : '—') });
      }
      dcols.push({ key: 'un', label: 'Names not on register', num: true, get: t => t.unregistered, cell: t => (t.unregistered ? `${num(t.unregistered)} · ${hrs(t.unregisteredHours)} h` : '—') });
      dcols.forEach(c => {
        c.foot = { label: 'Company', machines: num(f.machines), worked: hrs((r.byDivision || []).reduce((s, t) => s + (t.hoursWorked || 0), 0)),
          util: pct(f.utilization), idle: num(f.idle), cost: money(f.costToDate), earned: money(f.earned), rec: pct(f.recovery),
          below: num(f.belowBreakEven), short: f.shortfall ? money(f.shortfall) : '—', un: f.unregistered ? `${num(f.unregistered)} · ${hrs(f.unregisteredHours)} h` : '—' }[c.key];
      });
      const dsort = st.dsort || (st.dsort = { key: 'label', asc: true });

      // Machine by machine.
      const divs = shownDivs(r);
      const mcols = [
        { key: 'name', label: 'Machine', cls: 'nm', get: m => m.name.toLowerCase(), title: 'Click a machine for its jobs', cell: m => nameCell(m, opener(m.key, m.name, st.open.has(m.key))) },
        { key: 'home', label: 'Based', get: m => label(r, m.homeDivision), cell: m => esc(label(r, m.homeDivision) || '—') },
        ...divs.map(d => ({ key: `d-${d}`, label: label(r, d), num: true, get: m => (m.byDivision || {})[d] || 0, cell: m => ((m.byDivision || {})[d] ? hrs(m.byDivision[d]) : '<span class="ec-sub">—</span>') })),
        { key: 'hours', label: 'Total hrs', num: true, get: m => m.hours, cell: m => `<b>${hrs(m.hours)}</b>` },
        { key: 'months', label: 'By month', cell: m => spark(m.months, r.year) },
        { key: 'util', label: 'Utilization', num: true, get: m => m.utilization, cell: m => `${bar(m.utilization)}${pct(m.utilization)}` },
      ];
      if (costs) {
        mcols.push({ key: 'rate', label: 'Rate', num: true, get: m => m.rate, cell: m => (m.rate == null ? '—' : money(m.rate)) });
        mcols.push({ key: 'own', label: 'Ownership to date', num: true, get: m => m.costToDate, cell: m => money(m.costToDate) });
        mcols.push({ key: 'be', label: 'Break-even', num: true, get: m => m.breakEvenToDate, title: 'Hours to cover ownership to date (a year)', cell: m => (m.breakEvenToDate == null ? '—' : `${hrs(m.breakEvenToDate)}<span class="ec-sub"> / ${hrs(m.breakEvenYear)}</span>`) });
        mcols.push({ key: 'rec', label: 'Recovery', num: true, get: m => m.recovery, cell: m => `${bar(m.recovery == null ? null : Math.min(1, m.recovery), recoveryCls(m.recovery))}${pct(m.recovery)}` });
        mcols.push({ key: 'short', label: 'Short by', num: true, get: m => m.shortfall, cell: m => (m.shortfall ? `<span class="ec-warn">${money(m.shortfall)}</span>` : '—') });
      }
      mcols.push({ key: 'charged', label: 'Charged to jobs', num: true, get: m => m.charged, title: 'The daily rows\' equipment totals and Truck Tracking\'s hours × haul fee (the quarry charges none)', cell: m => money(m.charged) });
      mcols.push({ key: 'last', label: 'Last used', get: m => m.lastUsed, cell: m => esc(dateText(m.lastUsed)) });
      mcols.push({ key: 'state', label: 'Status', get: m => (STATE[m.state] || STATE.used).rank, cell: m => tag(m.state) });
      const rows = filtered(r);

      el.innerHTML = `<div class="ec-card">
        <div class="ec-head"><span class="ec-title">Equipment utilization &amp; cost recovery</span>
          <span class="ec-controls">${yearSelect(r, 'ec-year')}<button class="ec-btn ec-csv">Download CSV</button><button class="ec-btn ec-print">Print</button><button class="ec-btn ec-reload" title="Read the figures again">↻</button></span></div>
        <div class="ec-sub"><span class="ec-period">${esc(periodLine(r))}</span>${r.canEditSettings ? ` <button class="ec-link ec-hpd">Change hours a day</button>` : ''}</div>
        <div class="ec-hpd-edit ec-noprint" style="display:${st.editing ? 'flex' : 'none'};gap:0.5rem;align-items:center;margin-top:0.5rem">
          <span class="ec-sub">Hours a work day</span><input type="number" min="0.5" max="24" step="0.5" value="${esc(r.hoursPerDay)}" class="ec-hpd-in">
          <button class="ec-btn ec-hpd-save">Save</button><button class="ec-link ec-hpd-cancel">Cancel</button><span class="ec-sub ec-hpd-msg"></span></div>
        ${r.registerCount ? '' : `<div class="ec-note ec-warn">The equipment register has not been loaded yet (Divisions → Equipment → Rename). Until it is, no machine has its VIN or costs: the hours below are by the names on the jobs.</div>`}
        ${r.period.started ? '' : `<div class="ec-note">Pick an earlier year to see figures.</div>`}
        <div class="ec-tiles">${tiles.map(([l, v, s]) => `<div class="ec-tile"><div class="l">${esc(l)}</div><div class="v">${esc(v)}</div><div class="s">${esc(s)}</div></div>`).join('')}</div>
        <h3>By division</h3>
        <div class="ec-div">${table(r.byDivision || [], dcols, dsort, true)}</div>
        <h3>Machine by machine</h3>
        <div class="ec-controls ec-filters" style="margin-bottom:0.5rem">
          <select class="ec-f-div" aria-label="Division"><option value="">Every division</option>${divs.map(d => `<option value="${d}"${st.division === d ? ' selected' : ''}>${esc(label(r, d))}</option>`).join('')}</select>
          <select class="ec-f-state" aria-label="Status"><option value="">Every machine</option>${(costs ? [['below', 'Below break-even or idle'], ['short', 'Below break-even'], ['covering', 'Covering its cost']] : [['used', 'Used']])
            .concat([['idle', 'Idle'], ['unregistered', 'Not on the register'], ['gone', 'Sold / retired']])
            .map(([v, l]) => `<option value="${v}"${st.state === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
          <input type="search" class="ec-f-search" placeholder="Name, VIN or type" value="${esc(st.search)}" aria-label="Search">
          <span class="ec-sub ec-count">${num(rows.length)} of ${num(r.machines.length)}</span>
        </div>
        <div class="ec-machines">${table(rows, mcols, st.sort, false, mOpen)}</div>
        <div class="ec-note">Hours are what the jobs recorded: every daily row (archived jobs too), Trucking-tab entries with no daily row, the quarry's daily entries and the Trucking division's Truck Tracking; Turf, Paving and Kiewit (Pinetree and Mansio) charge them to jobs at the row's rate, and Truck Tracking bills its hauls at the haul fee. Available hours count every work day (Mon–Fri less six holidays) at the company's hours a day, from the in-service date for a machine bought this year. ${costs
          ? 'Ownership cost is the register\'s yearly payment or depreciation, insurance, registration and other costs, spread over the year\'s work days; break-even is that cost ÷ the internal rate, and recovery is hours ÷ break-even hours. A division\'s totals count the machines based there; the hours columns show where each one worked. Ownership only: the rate also has to pay for fuel and repairs.'
          : ''} Trucking's hours are Truck Tracking's hauls, each matched to the machine whose VIN ends in its unit number; on a day a machine is also logged by hand on a job, only the hours beyond the job's are added, so one haul is not counted twice. Click a machine for its jobs, and for Trucking's customers.</div>
        ${truckNote(r)}
        <h3>Dust vehicles</h3>
        ${vehiclesHtml(r)}
      </div>`;

      el.querySelector('.ec-year').addEventListener('change', e => go(Number(e.target.value)));
      el.querySelector('.ec-reload').addEventListener('click', () => go(st.year, true));
      el.querySelector('.ec-csv').addEventListener('click', () => csv(r, rows, divs));
      el.querySelector('.ec-print').addEventListener('click', () => window.print());
      el.querySelector('.ec-f-div').addEventListener('change', e => { st.division = e.target.value; draw(); });
      el.querySelector('.ec-f-state').addEventListener('change', e => { st.state = e.target.value; draw(); });
      const search = el.querySelector('.ec-f-search');
      search.addEventListener('input', e => {
        st.search = e.target.value;
        const pos = e.target.selectionStart;
        draw();
        const again = el.querySelector('.ec-f-search');
        again.focus();
        try { again.setSelectionRange(pos, pos); } catch { /* not a text field */ }
      });
      sortable(el.querySelector('.ec-machines'), st.sort, draw);
      openable(el.querySelector('.ec-machines'), rows, st.open, mOpen, readJobs);
      rows.forEach(m => { if (st.open.has(m.key)) readJobs(m.key); });
      const veh = el.querySelector('.ec-vehicles');
      if (veh) { sortable(veh, st.vsort, draw); openable(veh, r.vehicles.list, st.vopen, vOpen); }
      sortable(el.querySelector('.ec-div'), dsort, draw);
      const hpd = el.querySelector('.ec-hpd');
      if (hpd) {
        hpd.addEventListener('click', () => { st.editing = true; draw(); el.querySelector('.ec-hpd-in').focus(); });
        el.querySelector('.ec-hpd-cancel').addEventListener('click', () => { st.editing = false; draw(); });
        el.querySelector('.ec-hpd-save').addEventListener('click', async () => {
          const v = Number(el.querySelector('.ec-hpd-in').value);
          const msg = el.querySelector('.ec-hpd-msg');
          msg.textContent = 'Saving…';
          try {
            const res = await fetch('/api/equipment-utilization', {
              method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('fct_token') || ''}` },
              body: JSON.stringify({ hoursPerDay: v }),
            });
            const j = await res.json().catch(() => null);
            if (!res.ok || !j || !j.ok) throw new Error((j && j.error) || `The server answered ${res.status}.`);
            st.editing = false;
            cache.clear();
            go(st.year, true);
          } catch (err) { msg.textContent = err.message; msg.classList.add('ec-bad'); }
        });
      }
    }

    function csv(r, rows, divs) {
      // Text that a spreadsheet would run as a formula is kept as text.
      const q = v => {
        if (v == null) return '';
        if (typeof v === 'number') return String(v);
        let s = String(v);
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        return /[",\n\r]/.test(s) || s !== String(v) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      // Dust's vehicles follow the machines, where there are any.
      const vehicles = vehiclesShown(r);
      const vdivs = vehicles.length ? ['dust'] : [];
      const head = ['Machine', 'VIN', 'Make', 'Model', 'Type', 'Odometer (miles)', 'Odometer as of', 'Based', 'Register status', ...divs.map(d => `Hours ${label(r, d)}`), ...vdivs.map(d => `Hours ${label(r, d)}`), 'Total hours',
        'Available hours', 'Utilization %'];
      if (r.costs) head.push('Internal rate', 'Ownership cost a year', 'Ownership cost to date', 'Break-even hours a year', 'Break-even hours to date', 'Earned at rate', 'Recovery %', 'Short by');
      head.push('Charged to jobs', 'Days used', 'Last used', 'Status');
      const lines = [head.map(q).join(',')];
      for (const m of rows) {
        const line = [m.name, m.vin, m.make, m.model, m.type, m.odometer == null ? '' : m.odometer, m.odometerAsOf || '', label(r, m.homeDivision), m.status, ...divs.map(d => (m.byDivision || {})[d] || 0), ...vdivs.map(() => ''), m.hours,
          m.availableHours, m.utilization == null ? '' : (m.utilization * 100).toFixed(1)];
        if (r.costs) line.push(m.rate, m.annualCost, m.costToDate, m.breakEvenYear, m.breakEvenToDate, m.earned, m.recovery == null ? '' : (m.recovery * 100).toFixed(1), m.shortfall);
        line.push(m.charged, m.days, m.lastUsed, (STATE[m.state] || STATE.used).label);
        lines.push(line.map(q).join(','));
      }
      for (const v of vehicles) {
        const line = [v.name, '', '', '', '', '', '', label(r, 'dust'), v.units.length ? `Unit ${v.units.join(', ')}` : '',
          ...divs.map(() => ''), v.hours, v.hours, v.availableHours, v.utilization == null ? '' : (v.utilization * 100).toFixed(1)];
        if (r.costs) line.push('', '', '', '', '', '', '', '');
        line.push('', v.days, v.lastUsed, 'Dust vehicle');
        lines.push(line.map(q).join(','));
      }
      const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `equipment-cost-recovery-${r.year}${r.period.complete || !r.period.to ? '' : '-to-' + r.period.to}.csv`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    }

    const go = (year, fresh) => {
      st.year = year;
      if (!st.data) el.innerHTML = '<div class="ec-card"><div class="ec-msg">Reading the equipment figures…</div></div>';
      load('all', year, fresh).then(r => { st.data = r; st.year = r.year; st.jobs = new Map(); draw(); }, err => {
        el.innerHTML = `<div class="ec-card"><div class="ec-msg err">The equipment figures could not be read: ${esc(err.message)} <button class="ec-link ec-retry">Try again</button></div></div>`;
        el.querySelector('.ec-retry').addEventListener('click', () => go(year, true));
      });
    };
    track(el, () => go(st.year, true), () => st.editing);
    go(null);
  }

  window.EquipCost = { panel, executive, invalidate, _test: { esc, periodLine, STATE } };
})();
