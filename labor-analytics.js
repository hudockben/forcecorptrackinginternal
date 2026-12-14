/*
 * The Executive division's Labor tab, drawn from /api/labor-analytics
 * (api/lib/labor-metrics.js holds the rules: each division's own Labor
 * Analytics tab's, so a division's row ties to that tab).
 *
 *   LaborAnalytics.executive(el)   every division in one table, a row each,
 *                                  condensed. A division opens to its
 *                                  employees (the division tab's columns);
 *                                  an employee to their jobs, cost codes,
 *                                  job classes and months; a job to that
 *                                  employee's daily entries on it.
 *
 * Everything lives in this closure and under the `la-` class prefix, as
 * equipment-cost.js keeps to `ec-`. Every name shown is put through esc():
 * employee, job and cost-code names are typed by people.
 */
(function () {
  'use strict';
  if (window.LaborAnalytics) return;

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  // As the division tab writes them (its fmt): hours to a tenth, dollars to the cent.
  const fmt = (n, d) => (n == null || !Number.isFinite(Number(n)) ? '—'
    : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
  const hrs = n => fmt(n, 1);
  const money = n => (n == null || !Number.isFinite(Number(n)) ? '—' : (n < 0 ? '-$' : '$') + fmt(Math.abs(n), 2));
  const rateText = n => (n ? money(n) : '—');
  const share = (part, whole) => (whole ? part / whole * 100 : 0);
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const monthText = m => (/^\d{4}-\d{2}$/.test(m || '') ? `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}` : esc(m));
  const range = (lo, hi) => (lo && hi && lo !== hi ? `${money(lo)} – ${money(hi)}` : lo ? money(lo) : '—');
  const dates = (a, b) => (a && b && a !== b ? `${a} – ${b}` : a || '—');

  // ── Data ─────────────────────────────────────────────────────────────────

  const cache = new Map();
  function get(query, fresh) {
    if (!fresh && cache.has(query)) return cache.get(query);
    const token = localStorage.getItem('fct_token') || '';
    const p = fetch(`/api/labor-analytics${query ? '?' + query : ''}`, { headers: { Authorization: `Bearer ${token}` } })
      .then(async res => {
        let data = null;
        try { data = await res.json(); } catch { data = null; }
        if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || `The server answered ${res.status}.`);
        return data;
      });
    cache.set(query, p);
    p.catch(() => cache.delete(query));
    return p;
  }

  // ── Look ─────────────────────────────────────────────────────────────────

  function style() {
    if (document.getElementById('la-style')) return;
    const s = document.createElement('style');
    s.id = 'la-style';
    s.textContent = `
      .la { --la-muted: #8f8fa0; color: var(--text, #e0e0e0); font-size: 0.85rem; }
      .la-card { background: var(--surface, #111118); border: 1px solid var(--border, #2a2a3a); border-radius: 8px; padding: 0.9rem 1rem; margin-bottom: 1rem; }
      .la-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0.5rem 1rem; margin-bottom: 0.35rem; }
      .la-title { font-size: 0.95rem; font-weight: 700; }
      .la-sub, .la-note { color: var(--la-muted); font-size: 0.78rem; }
      .la-note { margin-top: 0.7rem; line-height: 1.45; }
      .la-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
      .la select, .la input[type=search], .la input[type=date] { font: inherit; font-size: 0.8rem; color: var(--text, #e0e0e0); background: var(--surface2, #1a1a26);
        border: 1px solid var(--border, #2a2a3a); border-radius: 5px; padding: 0.3rem 0.5rem; color-scheme: dark; }
      .la-btn { font: inherit; font-size: 0.74rem; font-weight: 700; letter-spacing: 0.04em; color: var(--text, #e0e0e0); background: var(--surface2, #1a1a26);
        border: 1px solid var(--border, #2a2a3a); border-radius: 5px; padding: 0.32rem 0.65rem; cursor: pointer; }
      .la-btn:hover { border-color: var(--la-muted); }
      .la-link { background: none; border: none; color: #93c5fd; font: inherit; font-size: 0.78rem; cursor: pointer; padding: 0; text-decoration: underline; }
      .la-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 0.55rem; margin: 0.7rem 0 0.9rem; }
      .la-tile { background: var(--surface2, #1a1a26); border: 1px solid var(--border, #2a2a3a); border-radius: 6px; padding: 0.55rem 0.7rem; min-width: 0; }
      .la-tile .l { font-size: 0.64rem; letter-spacing: 0.1em; text-transform: uppercase; color: var(--la-muted); }
      .la-tile .v { font-size: 1.1rem; font-weight: 650; font-variant-numeric: tabular-nums; margin-top: 0.1rem; color: #60a5fa;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .la-tile .s { font-size: 0.74rem; color: var(--la-muted); }
      .la-filters { margin-bottom: 0.5rem; }
      .la-scroll { overflow-x: auto; border: 1px solid var(--border, #2a2a3a); border-radius: 6px; }
      .la table { border-collapse: collapse; width: 100%; font-size: 0.8rem; }
      .la th, .la td { padding: 0.42rem 0.6rem; border-bottom: 1px solid var(--border, #2a2a3a); text-align: left; vertical-align: middle; white-space: nowrap; }
      .la th { font-size: 0.64rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--la-muted); background: var(--surface2, #1a1a26); font-weight: 700; }
      .la th[data-sort] { cursor: pointer; user-select: none; }
      .la th[data-sort]:hover { color: var(--text, #e0e0e0); }
      .la th.on { color: #86efac; }
      .la th.on::after { content: ' ▼'; }
      .la th.on.asc::after { content: ' ▲'; }
      .la td.n, .la th.n { text-align: right; font-variant-numeric: tabular-nums; }
      .la td.la-rr { color: var(--la-muted); font-size: 0.74rem; }
      .la tfoot td { font-weight: 700; background: var(--surface2, #1a1a26); }
      .la-main > tbody > tr.la-div { cursor: pointer; background: rgba(255,255,255,0.025); }
      .la-main > tbody > tr.la-div > td { font-weight: 650; border-top: 1px solid var(--border, #2a2a3a); }
      .la-main > tbody > tr.la-div > td:first-child { border-left: 3px solid var(--la-c, #60a5fa); }
      .la-main > tbody > tr.la-emp { cursor: pointer; }
      .la-main > tbody > tr.la-emp > td:first-child { padding-left: 2.1rem; }
      .la-main > tbody > tr.la-div:hover, .la-main > tbody > tr.la-emp:hover { background: rgba(147,197,253,0.06); }
      .la-main > tbody > tr.la-emp.open { background: rgba(147,197,253,0.05); }
      .la td.nm { white-space: normal; overflow-wrap: anywhere; min-width: 12rem; }
      .la .nm small { display: block; color: var(--la-muted); font-size: 0.7rem; font-weight: 400; white-space: normal; }
      .la-tog { background: none; border: none; color: var(--la-muted); font: inherit; font-size: 0.62rem; width: 1.2rem; padding: 0; margin-right: 0.3rem; cursor: pointer; }
      .la-tog:focus-visible { outline: 2px solid #93c5fd; border-radius: 3px; }
      .la-bar { display: inline-flex; align-items: center; gap: 0.35rem; justify-content: flex-end; }
      .la-bar b { display: inline-block; width: 52px; height: 5px; border-radius: 2px; background: var(--surface2, #1a1a26); overflow: hidden; }
      .la-bar b i { display: block; height: 100%; border-radius: 2px; }
      .la-also { color: #c4b5fd !important; }
      .la-detail-row > td { padding: 0; background: var(--bg, #0a0a0f); border-bottom: 2px solid var(--border, #2a2a3a); white-space: normal; }
      .la-detail { position: sticky; left: 0; box-sizing: border-box; width: var(--la-vw, 100%); max-width: 100%; padding: 0.85rem 1rem 1rem 2.1rem; }
      .la-dgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 1rem 1.5rem; }
      .la-dgrid > .la-jobs { grid-column: 1 / -1; }
      .la h4 { font-size: 0.65rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; margin: 0 0 0.45rem; }
      .la-detail table { font-size: 0.76rem; }
      .la-detail th { background: none; font-size: 0.6rem; padding: 0.25rem 0.5rem; }
      .la-detail td { padding: 0.3rem 0.5rem; }
      .la-detail .la-dscroll { overflow-x: auto; }
      .la-jobs tr.la-job { cursor: pointer; }
      .la-jobs tr.la-job:hover { background: rgba(147,197,253,0.06); }
      .la-entries > td { background: var(--surface, #111118); padding: 0.4rem 0.5rem 0.6rem 1.7rem; }
      .la-entries table th { color: var(--la-muted); }
      .la-tag { display: inline-block; font-size: 0.62rem; font-weight: 700; padding: 0.02rem 0.4rem; border-radius: 999px; border: 1px solid rgba(147,197,253,0.4); color: #93c5fd; margin-left: 0.3rem; }
      .la-msg { padding: 0.9rem 0.2rem; color: var(--la-muted); }
      .la-msg.err, .la-err { color: #f87171; }
      .la-empty { color: var(--la-muted); font-style: italic; }
      /* A phone: the table scrolls sideways in its box, and the names stay put. */
      @media (max-width: 640px) {
        .la-detail { padding-left: 0.8rem; padding-right: 0.8rem; }
        .la-main > tbody > tr.la-emp > td:first-child { padding-left: 1.4rem; }
        .la td.nm { min-width: 8.5rem; max-width: 10.5rem; }
        .la-main > thead > tr > th:first-child, .la-main > tbody > tr.la-div > td:first-child,
        .la-main > tbody > tr.la-emp > td:first-child, .la-main > tfoot > tr > td:first-child {
          position: sticky; left: 0; z-index: 1; background: var(--surface, #111118); box-shadow: 1px 0 0 var(--border, #2a2a3a); }
        .la-main > thead > tr > th:first-child, .la-main > tfoot > tr > td:first-child { background: var(--surface2, #1a1a26); }
      }
      @media print {
        .la, .la-card, .la-tile, .la th, .la tfoot td, .la-detail-row > td, .la-entries > td, .la-main > tbody > tr.la-div { background: #fff !important; color: #111 !important; border-color: #bbb !important; }
        .la-controls .la-btn, .la-controls select, .la-controls input, .la-controls .la-link, .la-noprint { display: none !important; }
        .la-sub, .la-note, .la-tile .l, .la-tile .s, .la th, .la .nm small { color: #444 !important; }
        .la-tile .v { color: #111 !important; }
        .la-scroll, .la-detail .la-dscroll { overflow: visible; border-color: #bbb; }
        .la-detail { position: static; width: auto; }
        .la th, .la td { white-space: normal; padding: 0.22rem 0.32rem; font-size: 0.64rem; }
        .la tr { break-inside: avoid; }
      }`;
    document.head.appendChild(s);
  }

  const bar = (pct, color) => `<span class="la-bar"><span>${fmt(pct, 1)}%</span><b><i style="width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%;background:${color}"></i></b></span>`;
  const K = (...parts) => JSON.stringify(parts);

  // A division's job classes, from its employees'.
  function topClass(people) {
    const t = new Map();
    for (const p of people) for (const c of p.jobClasses || []) t.set(c.name, (t.get(c.name) || 0) + c.hours);
    let best = null;
    for (const [name, h] of t) if (!best || h > best[1] || (h === best[1] && name.localeCompare(best[0]) < 0)) best = [name, h];
    return best ? best[0] : null;
  }

  // ── The Executive division's Labor tab ───────────────────────────────────

  function executive(el) {
    if (!el) return;
    style();
    if (el.getAttribute('data-la') === 'all') return;          // drawn already; ↻ reads it again
    el.setAttribute('data-la', 'all');
    el.classList.add('la');
    const st = {
      period: 'all', from: '', to: '', search: '', sort: { key: 'hours', asc: false },
      // `shut`: divisions closed by hand while a search has them all open.
      open: new Set(), shut: new Set(), entries: new Map(), data: null, seq: 0,
    };
    const periodQuery = () => (st.period === 'range'
      ? new URLSearchParams(Object.fromEntries([['from', st.from], ['to', st.to]].filter(([, v]) => v))).toString()
      : st.period === 'all' ? '' : `year=${encodeURIComponent(st.period)}`);
    const divOf = key => (st.data.divisions.find(d => d.key === key) || {}).name || key;

    const SORTS = {
      name: p => p.name.toLowerCase(),
      avgRate: p => p.avgRate || 0,
      hours: p => p.hours,
      cost: p => p.cost,
      cph: p => (p.hours ? p.cost / p.hours : 0),
      pctHours: p => p.hours,
      pctCost: p => p.cost,
      days: p => p.days,
      last: p => p.last || '',
      jobs: p => p.jobs,
    };
    const sortPeople = list => {
      const f = SORTS[st.sort.key] || SORTS.hours;
      return list.slice().sort((a, b) => {
        const x = f(a), y = f(b);
        const c = typeof x === 'number' ? x - y : String(x).localeCompare(String(y));
        return (st.sort.asc ? c : -c) || a.name.localeCompare(b.name);
      });
    };
    const matches = p => !st.search || p.name.toLowerCase().includes(st.search.toLowerCase());

    function cells(o, whole, color) {
      const cph = o.hours ? o.cost / o.hours : null;
      return `
        <td class="n">${rateText(o.avgRate)}</td>
        <td class="n la-rr">${range(o.minRate, o.maxRate)}</td>
        <td class="n">${hrs(o.hours)}</td>
        <td class="n">${money(o.cost)}</td>
        <td class="n">${cph ? money(cph) : '—'}</td>
        <td class="n">${bar(share(o.hours, whole.hours), color || '#22c55e')}</td>
        <td class="n">${bar(share(o.cost, whole.cost), '#60a5fa')}</td>
        <td class="n">${fmt(o.days, 0)}</td>
        <td class="n">${esc(o.last || '—')}</td>
        <td class="n">${fmt(o.jobs, 0)}</td>`;
    }

    function detail(div, p) {
      const pctOf = h => (p.hours ? `${fmt(h / p.hours * 100, 1)}%` : '—');
      const jobRows = p.jobList.map(j => {
        const key = K('j', div.key, p.name, j.id);
        const open = st.open.has(key);
        const e = st.entries.get(key);
        let entries = '';
        if (open) {
          let inner;
          if (!e || e.loading) inner = '<div class="la-msg">Reading the daily entries…</div>';
          else if (e.error) inner = `<div class="la-err">The entries could not be read: ${esc(e.error)} <button class="la-link" data-retry="${esc(key)}">Try again</button></div>`;
          else if (!e.rows.length) inner = '<div class="la-empty">No entries in this period.</div>';
          else {
            inner = `<div class="la-dscroll"><table><thead><tr><th>Date</th><th>Cost code</th><th>Sub code</th><th>Job class</th><th>Field</th>
              <th class="n">Hours</th><th class="n">Rate</th><th class="n">Cost</th></tr></thead><tbody>${e.rows.map(x => `<tr>
                <td>${esc(x.date)}${x.from_payroll ? '<span class="la-tag" title="Put on the job by payroll approval">Payroll</span>' : ''}</td>
                <td>${esc(x.cost_code || '—')}</td><td>${esc(x.sub_code || '—')}</td><td>${esc(x.job_class || '—')}</td><td>${esc(x.field_type || '—')}</td>
                <td class="n">${hrs(x.hours)}</td><td class="n">${rateText(x.rate)}</td><td class="n">${money(x.cost)}</td></tr>`).join('')}</tbody>
              <tfoot><tr><td colspan="5">${fmt(e.rows.length, 0)} entr${e.rows.length === 1 ? 'y' : 'ies'}${e.more ? ' (the first 2,000)' : ''}</td>
                <td class="n">${hrs(e.rows.reduce((s, x) => s + x.hours, 0))}</td><td></td><td class="n">${money(e.rows.reduce((s, x) => s + x.cost, 0))}</td></tr></tfoot></table></div>`;
          }
          entries = `<tr class="la-entries"><td colspan="9">${inner}</td></tr>`;
        }
        return `<tr class="la-job" data-key="${esc(key)}" tabindex="0" role="button" aria-expanded="${open}">
            <td><span class="la-tog" aria-hidden="true">${open ? '▼' : '▶'}</span>${esc(j.name)}</td>
            <td>${esc(j.number || '—')}</td>
            <td class="n">${hrs(j.hours)}</td><td class="n">${money(j.cost)}</td>
            <td class="n">${j.hours ? money(j.cost / j.hours) : '—'}</td>
            <td class="n">${pctOf(j.hours)}</td>
            <td class="n">${fmt(j.days, 0)}</td>
            <td>${esc(dates(j.first, j.last))}</td>
            <td>${esc(j.status || '—')}</td>
          </tr>${entries}`;
      }).join('');
      const small = (title, color, rows, head, row, none) => `<section><h4 style="color:${color}">${title}</h4>${rows.length
        ? `<div class="la-dscroll"><table><thead><tr>${head}</tr></thead><tbody>${rows.map(row).join('')}</tbody></table></div>`
        : `<div class="la-empty">${none}</div>`}</section>`;
      return `<tr class="la-detail-row"><td colspan="12"><div class="la-detail"><div class="la-dgrid">
        <section class="la-jobs"><h4 style="color:#86efac">Jobs <span class="la-sub" style="text-transform:none;letter-spacing:0;font-weight:400">— open a job for ${esc(p.name)}'s daily entries on it</span></h4>
          <div class="la-dscroll"><table><thead><tr><th>Job</th><th>Job #</th><th class="n">Hours</th><th class="n">Cost</th><th class="n">Cost / Hr</th>
            <th class="n">% of Hrs</th><th class="n">Days</th><th>Worked</th><th>Status</th></tr></thead><tbody>${jobRows}</tbody></table></div></section>
        ${small('Cost codes', '#60a5fa', p.costCodes, '<th>Cost code</th><th class="n">Hours</th><th class="n">Cost</th><th class="n">% of Hrs</th>',
          c => `<tr><td>${esc(c.name)}</td><td class="n">${hrs(c.hours)}</td><td class="n">${money(c.cost)}</td><td class="n">${pctOf(c.hours)}</td></tr>`, 'No cost codes on the entries.')}
        ${small('Job classes', '#fbbf24', p.jobClasses, '<th>Job class</th><th class="n">Hours</th><th class="n">Cost</th><th class="n">Cost / Hr</th>',
          c => `<tr><td>${esc(c.name)}</td><td class="n">${hrs(c.hours)}</td><td class="n">${money(c.cost)}</td><td class="n">${c.hours ? money(c.cost / c.hours) : '—'}</td></tr>`, 'No job classes on the entries.')}
        ${small('By month', '#c4b5fd', p.months, '<th>Month</th><th class="n">Hours</th><th class="n">Cost</th><th class="n">Cost / Hr</th>',
          m => `<tr><td>${monthText(m.month)}</td><td class="n">${hrs(m.hours)}</td><td class="n">${money(m.cost)}</td><td class="n">${m.hours ? money(m.cost / m.hours) : '—'}</td></tr>`, 'No months.')}
      </div></div></td></tr>`;
    }

    function draw() {
      const r = st.data;
      const c = r.company;
      const divs = r.divisions;
      const searching = Boolean(st.search);
      let shown = 0, total = 0;

      const body = divs.map(div => {
        const people = div.people.filter(matches);
        total += div.people.length;
        shown += people.length;
        if (searching && !people.length) return '';
        const dk = K('d', div.key);
        const open = searching ? !st.shut.has(dk) : st.open.has(dk);
        const top = div.topEmployee;
        const sub = div.failed ? '<small class="la-err">Its jobs could not be read</small>'
          : `<small>${fmt(div.employees, 0)} employee${div.employees === 1 ? '' : 's'}${top ? ` · most hours: ${esc(top.name)} (${hrs(top.hours)})` : ''}</small>`;
        const head = `<tr class="la-div" data-key="${esc(dk)}" style="--la-c:${esc(div.color || '#60a5fa')}">
          <td class="nm"><button class="la-tog" aria-expanded="${open}" aria-label="${open ? 'Close' : 'Open'} ${esc(div.name)}">${open ? '▼' : '▶'}</button>${esc(div.name)}${sub}</td>
          ${cells(div, c, div.color)}
          <td>${esc(topClass(div.people) || '—')}</td></tr>`;
        if (!open) return head;
        if (!div.people.length) return head + `<tr><td colspan="12" class="la-empty" style="padding-left:2.1rem">No labor entries ${r.period.key === 'all' ? 'yet' : 'in this period'}.</td></tr>`;
        return head + sortPeople(people).map(p => {
          const ek = K('e', div.key, p.name);
          const eo = st.open.has(ek);
          const also = p.elsewhere && p.elsewhere.length ? `<small class="la-also">also worked in ${esc(p.elsewhere.map(divOf).join(', '))}</small>` : '';
          return `<tr class="la-emp${eo ? ' open' : ''}" data-key="${esc(ek)}">
            <td class="nm"><button class="la-tog" aria-expanded="${eo}" aria-label="${eo ? 'Close' : 'Open'} ${esc(p.name)}">${eo ? '▼' : '▶'}</button>${esc(p.name)}${also}</td>
            ${cells(p, div)}
            <td style="color:var(--la-muted);font-size:0.74rem">${esc(p.topJobClass || '—')}</td></tr>${eo ? detail(div, p) : ''}`;
        }).join('');
      }).join('');

      const s = st.sort;
      const th = (key, lbl, n, title) => `<th${n ? ' class="n' : ' class="'}${s.key === key ? ' on' : ''}${s.key === key && s.asc ? ' asc' : ''}" data-sort="${key}"${title ? ` title="${esc(title)}"` : ''}>${esc(lbl)}</th>`;
      const periods = [['all', 'All time']].concat(r.years.map(y => [String(y), y === Number(r.today.slice(0, 4)) ? `${y} to date` : String(y)]), [['range', 'Pick dates…']]);
      const cph = c.hours ? c.cost / c.hours : null;
      const most = c.mostHours, high = c.highestCost, jobs = c.mostJobs;
      const where = t => (t && t.divisions ? t.divisions.map(divOf).join(', ') : '');
      const tile = (l, v, sub) => `<div class="la-tile"><div class="l">${esc(l)}</div><div class="v" title="${esc(v)}">${esc(v)}</div><div class="s">${sub}</div></div>`;
      const tiles = [
        tile('Employees', fmt(c.employees, 0), esc(divs.filter(d => d.employees).map(d => `${d.name} ${fmt(d.employees, 0)}`).join(' · ') || 'None in this period')),
        tile('Labor hours', hrs(c.hours), `${fmt(c.days, 0)} days worked`),
        tile('Labor cost', money(c.cost), `${cph ? money(cph) : '—'} an hour on average`),
        most ? tile('Most hours', most.name, `${hrs(most.hours)} hrs · ${esc(where(most))}`) : '',
        high ? tile('Highest cost', high.name, `${money(high.cost)} · ${esc(where(high))}`) : '',
        jobs ? tile('Most jobs', jobs.name, `${fmt(jobs.jobs, 0)} job${jobs.jobs === 1 ? '' : 's'}`) : '',
      ].join('');

      const focused = document.activeElement && el.contains(document.activeElement) ? document.activeElement : null;
      const refocus = focused && (focused.matches('.la-search') ? { sel: '.la-search', pos: focused.selectionStart }
        : focused.closest('[data-key]') ? { key: focused.closest('[data-key]').getAttribute('data-key'), tog: focused.classList.contains('la-tog') } : null);

      el.innerHTML = `<div class="la-card">
        <div class="la-head"><span class="la-title">Labor analytics</span>
          <span class="la-controls">
            <select class="la-period" aria-label="Period">${periods.map(([v, l]) => `<option value="${v}"${st.period === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>
            ${st.period === 'range' ? `<input type="date" class="la-from" aria-label="From" value="${esc(st.from)}"><span class="la-sub">to</span><input type="date" class="la-to" aria-label="To" value="${esc(st.to)}">` : ''}
            <button class="la-btn la-csv">Download CSV</button><button class="la-btn la-print">Print</button><button class="la-btn la-reload" title="Read the figures again">↻</button>
          </span></div>
        <div class="la-sub la-period-line">${esc(r.period.label)} · ${fmt(c.employees, 0)} employees · ${hrs(c.hours)} hours · ${money(c.cost)} labor cost</div>
        <div class="la-tiles">${tiles}</div>
        <div class="la-controls la-filters">
          <input type="search" class="la-search" placeholder="Search employee…" value="${esc(st.search)}" aria-label="Search employee">
          <button class="la-btn la-expand">Open every division</button><button class="la-btn la-collapse">Close all</button>
          <span class="la-sub la-count">${searching ? `${fmt(shown, 0)} of ${fmt(total, 0)} employee rows match` : 'Open a division for its employees, an employee for their jobs'}</span>
        </div>
        <div class="la-scroll"><table class="la-main">
          <thead><tr>
            ${th('name', 'Division / Employee')}
            ${th('avgRate', 'Avg Rate', true, 'The average of the entries\' rates')}
            <th class="n">Rate Range</th>
            ${th('hours', 'Total Hours', true)}
            ${th('cost', 'Total Cost', true, 'Hours × each entry\'s rate')}
            ${th('cph', 'Cost / Hr', true)}
            ${th('pctHours', '% of Hours', true, 'A division: of the company. An employee: of their division.')}
            ${th('pctCost', '% of Cost', true, 'A division: of the company. An employee: of their division.')}
            ${th('days', 'Days Worked', true)}
            ${th('last', 'Last Worked', true)}
            ${th('jobs', 'Jobs', true)}
            <th>Top Job Class</th>
          </tr></thead>
          <tbody>${body || `<tr><td colspan="12" class="la-empty">${searching ? 'No employee matches the search.' : 'No labor entries.'}</td></tr>`}</tbody>
          <tfoot><tr class="la-total">
            <td>Company</td>${cells(c, c)}<td>${esc(topClass(divs.flatMap(d => d.people)) || '—')}</td>
          </tr></tfoot>
        </table></div>
        <div class="la-note">Each division's figures follow its own Labor Analytics tab: every daily entry with an employee and labor hours, on the jobs on the division's job list (archived Turf jobs aside), costed at hours × the entry's rate. Avg Rate is the average of the entries' rates; % of Hours and % of Cost are of the company for a division and of the division for an employee. An employee is counted once in the company's figures when their name matches in more than one division.</div>
      </div>`;

      // Wire it.
      el.querySelector('.la-period').addEventListener('change', e => {
        st.period = e.target.value;
        if (st.period === 'range') { draw(); const f = el.querySelector('.la-from'); if (f) f.focus(); return; }
        go(true);
      });
      const onDate = () => {
        const f = el.querySelector('.la-from').value, t = el.querySelector('.la-to').value;
        st.from = f; st.to = t;
        if (f && t && f > t) {
          const line = el.querySelector('.la-period-line');
          if (line) line.textContent = 'The start date is after the end date: pick the dates again.';
          return;
        }
        go(true);
      };
      if (st.period === 'range') {
        el.querySelector('.la-from').addEventListener('change', onDate);
        el.querySelector('.la-to').addEventListener('change', onDate);
      }
      el.querySelector('.la-reload').addEventListener('click', () => { cache.clear(); st.entries.clear(); go(true, true); });
      el.querySelector('.la-csv').addEventListener('click', () => csv(r));
      el.querySelector('.la-print').addEventListener('click', () => window.print());
      el.querySelector('.la-expand').addEventListener('click', () => { divs.forEach(d => st.open.add(K('d', d.key))); st.shut.clear(); draw(); });
      el.querySelector('.la-collapse').addEventListener('click', () => {
        st.open.clear();
        if (st.search) divs.forEach(d => st.shut.add(K('d', d.key)));
        draw();
      });
      el.querySelector('.la-search').addEventListener('input', e => { st.search = e.target.value; st.shut.clear(); draw(); });
      el.querySelectorAll('.la-main > thead th[data-sort]').forEach(h => h.addEventListener('click', () => {
        const k = h.getAttribute('data-sort');
        if (st.sort.key === k) st.sort.asc = !st.sort.asc;
        else { st.sort.key = k; st.sort.asc = k === 'name'; }
        draw();
      }));
      const main = el.querySelector('.la-main');
      main.addEventListener('click', e => {
        const retry = e.target.closest('[data-retry]');
        if (retry) { e.stopPropagation(); const k = retry.getAttribute('data-retry'); st.entries.delete(k); loadEntries(k); return; }
        const row = e.target.closest('tr[data-key]');
        if (!row || !main.contains(row) || e.target.closest('a, input, select')) return;
        toggle(row.getAttribute('data-key'));
      });
      main.addEventListener('keydown', e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('tr.la-job[data-key]');
        if (!row || e.target !== row) return;
        e.preventDefault();
        toggle(row.getAttribute('data-key'));
      });
      fitDetails();
      if (refocus) {
        const back = refocus.sel ? el.querySelector(refocus.sel)
          : [...el.querySelectorAll('[data-key]')].find(n => n.getAttribute('data-key') === refocus.key);
        const target = back && !refocus.sel && refocus.tog ? back.querySelector('.la-tog') || back : back;
        if (target) {
          target.focus();
          if (refocus.sel) try { target.setSelectionRange(refocus.pos, refocus.pos); } catch { /* not a text field */ }
        }
      }
    }

    // A detail panel is as wide as the table's window, not the table, so a
    // phone does not have to scroll sideways to read it.
    function fitDetails() {
      const sc = el.querySelector('.la-scroll');
      if (sc) el.style.setProperty('--la-vw', `${sc.clientWidth}px`);
    }
    window.addEventListener('resize', () => { if (el.isConnected) fitDetails(); });

    function toggle(key) {
      if (st.search && JSON.parse(key)[0] === 'd') {
        if (st.shut.has(key)) st.shut.delete(key); else st.shut.add(key);
        draw();
        return;
      }
      if (st.open.has(key)) st.open.delete(key);
      else {
        st.open.add(key);
        if (JSON.parse(key)[0] === 'j' && !st.entries.has(key)) { loadEntries(key); return; }
      }
      draw();
    }

    function loadEntries(key) {
      const [, division, employee, job] = JSON.parse(key);
      const at = st.seq;
      st.entries.set(key, { loading: true });
      draw();
      const qs = new URLSearchParams({ entries: '1', division, job, employee });
      const pq = periodQuery();
      get(`${qs.toString()}${pq ? '&' + pq : ''}`, true).then(r => {
        if (at !== st.seq) return;
        st.entries.set(key, { rows: r.entries, more: r.more });
        draw();
      }, err => {
        if (at !== st.seq) return;
        st.entries.set(key, { error: err.message });
        draw();
      });
    }

    function csv(r) {
      // Text that a spreadsheet would run as a formula is kept as text.
      const q = v => {
        if (v == null) return '';
        if (typeof v === 'number') return String(Math.round(v * 10000) / 10000);
        let s = String(v);
        if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        return /[",\n\r]/.test(s) || s !== String(v) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const head = ['Level', 'Division', 'Employee', 'Job', 'Job #', 'Avg Rate', 'Min Rate', 'Max Rate', 'Total Hours', 'Total Cost', 'Cost / Hr',
        '% of Hours', '% of Cost', 'Days Worked', 'First Worked', 'Last Worked', 'Jobs', 'Top Job Class'];
      const two = n => (n == null ? '' : Math.round(n * 100) / 100);
      const line = (level, div, emp, job, num, o, whole, jobsN, top) => [level, div, emp, job, num, o.avgRate, o.minRate, o.maxRate,
        Math.round(o.hours * 10000) / 10000, two(o.cost), o.hours ? two(o.cost / o.hours) : '',
        whole && whole.hours ? (o.hours / whole.hours * 100).toFixed(1) : '', whole && whole.cost ? (o.cost / whole.cost * 100).toFixed(1) : '',
        o.days, o.first, o.last, jobsN, top].map(q).join(',');
      const lines = [head.map(q).join(',')];
      for (const div of r.divisions) {
        const people = sortPeople(div.people.filter(matches));
        if (st.search && !people.length) continue;
        lines.push(line('Division', div.name, '', '', '', div, r.company, div.jobs, topClass(div.people)));
        for (const p of people) {
          lines.push(line('Employee', div.name, p.name, '', '', p, div, p.jobs, p.topJobClass));
          for (const j of p.jobList) lines.push(line('Job', div.name, p.name, j.name, j.number, j, p, 1, ''));
        }
      }
      lines.push(line('Company', '', '', '', '', r.company, r.company, r.company.jobs, ''));
      const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      const tag = r.period.key === 'all' ? 'all-time' : r.period.key === 'range' ? `${r.period.from || 'start'}-to-${r.period.to || r.today}` : r.period.key;
      a.download = `labor-analytics-${tag}.csv`;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    }

    const go = (keep, fresh) => {
      const at = ++st.seq;
      st.entries.clear();
      // Open jobs are read again for the new period; open divisions and
      // employees stay open.
      for (const k of [...st.open]) if (JSON.parse(k)[0] === 'j') st.open.delete(k);
      if (!st.data || !keep) el.innerHTML = '<div class="la-card"><div class="la-msg">Reading the labor figures…</div></div>';
      else { const line = el.querySelector('.la-period-line'); if (line) line.textContent = 'Reading the labor figures…'; }
      get(periodQuery(), fresh).then(r => {
        if (at !== st.seq) return;
        st.data = r;
        draw();
      }, err => {
        if (at !== st.seq) return;
        el.innerHTML = `<div class="la-card"><div class="la-msg err">The labor figures could not be read: ${esc(err.message)} <button class="la-link la-retry">Try again</button></div></div>`;
        el.querySelector('.la-retry').addEventListener('click', () => go(false, true));
      });
    };
    go(false);
  }

  window.LaborAnalytics = { executive, _test: { esc, fmt, money, hrs } };
})();
