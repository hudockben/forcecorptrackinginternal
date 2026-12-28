#!/usr/bin/env node
'use strict';
/**
 * The Dust Control Tracking report (Print / PDF and Email) itemizes
 * each line as it is tracked, then the whole report: hours and dollars per truck / vehicle, gallons and dollars for Ultra Bond,
 * and totals that agree with the daily table. No rates.
 *
 * Run: node scripts/test-dust-report-itemized.js
 */
const fs   = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

let passed = 0, failed = 0;
function eq(label, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.error(`  ✗ ${label}\n      got  ${g}\n      want ${w}`); }
}

const row = o => Object.assign({ date: '2026-10-05', start_time: '07:00', end_time: '11:00', company: 'Acme',
  location: 'Pad 1', vehicle1: '', v1_unit: '', v1_rate: '', vehicle2: '', v2_unit: '', v2_rate: '', gallons_ub: '' }, o);
const DIST = { vehicle1: 'Distributor Truck', v1_unit: '4000', v1_rate: '100' };
const ROWS = [
  // 4 h: truck 400, escort 200, UB 1000 × 0.5 = 500
  row({ id: 'a', ...DIST, vehicle2: 'Escort Vehicle', v2_unit: '', v2_rate: '50', gallons_ub: '1000' }),
  // 2 h, the same truck in the OTHER slot, spelled with its unit and its own case: 200
  row({ id: 'b', date: '2026-10-06', end_time: '09:00', vehicle2: 'distributor  truck 4000', v2_unit: '4000', v2_rate: '100' }),
  // The same kind of truck under another unit # is an item of its own: 4 h × 25
  row({ id: 'c', date: '2026-10-07', vehicle1: 'Distributor Truck', v1_unit: '500', v1_rate: '25' }),
  // Another customer, a hostile name, and money on a slot with no vehicle picked
  row({ id: 'd', company: 'Beta <b>', vehicle1: 'Truck <img>', v1_rate: '10', v2_rate: '5' }),
  // Outside the range
  row({ id: 'e', date: '2026-11-30', ...DIST }),
];

(async () => {
  const vc = new VirtualConsole();
  const answer = body => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body), clone() { return this; } });
  const dom = new JSDOM(fs.readFileSync(process.env.DUST_HTML || path.resolve(__dirname, '../dust.html'), 'utf8'), {
    runScripts: 'dangerously', url: 'https://example.test/dust.html', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(win) {
      win.localStorage.setItem('fct_token', 't');
      win.localStorage.setItem('fct_division', 'dust');
      win.localStorage.setItem('fct_user', JSON.stringify({ userId: 1, username: 'u', companyCode: 'TEST', allowedDivisions: ['dust'] }));
      win.alert = () => {};
      win.fetch = async url => String(url).includes('/api/dust-config')
        ? answer({ settings: { ub_rate: 0.5 }, lists: { equipment: [], employees: [], materials: [], states: [], mu: [],
            companies: [{ id: '1', name: 'Acme', locations: [], men: [] }, { id: '2', name: 'Beta <b>', locations: [], men: [] }] } })
        : String(url).includes('/api/dust-rows') ? answer({ dustRows: JSON.parse(JSON.stringify(ROWS)) })
        : answer({ value: null, updated_at: null });
    },
  });
  const win = dom.window, doc = win.document;
  for (let i = 0; i < 200 && !win.eval('dustLoaded && dustConfigLoaded'); i++) await new Promise(r => setTimeout(r, 25));

  let printed = '', emailed = '';
  win.dwReportTab = () => ({ fill: h => { printed = h; } });
  win.openReportEmailModal = o => { emailed = o.getHTML(); };

  // Every table of the report as rows of cell text.
  const tables = html => [...new win.DOMParser().parseFromString(html, 'text/html').querySelectorAll('table')]
    .map(t => [...t.querySelectorAll('tr')].map(tr => [...tr.children].map(c => c.textContent.trim())));
  const run = customers => {
    win.eval('openPrintModal()');
    doc.getElementById('prtStart').value = '2026-10-01';
    doc.getElementById('prtEnd').value   = '2026-10-31';
    doc.querySelectorAll('.prt-co-cb').forEach(cb => { cb.checked = customers.includes(cb.value); });
    win.eval('generateDustReport()');
    win.eval('emailDustReport()');
    return { print: tables(printed), email: tables(emailed) };
  };
  const ACME = [['Acme', 'Hours', 'Gallons', 'Total'], ['Distributor Truck 500', '4.00', '—', '$100.00'],
                ['Distributor Truck 4000', '6.00', '—', '$600.00'], ['Escort Vehicle', '4.00', '—', '$200.00'],
                ['Ultra Bond', '—', '1,000', '$500.00'], ['Total', '14.00', '1,000', '$1,400.00']];
  const BETA = [['Beta <b>', 'Hours', 'Gallons', 'Total'], ['Truck <img>', '4.00', '—', '$40.00'],
                ['Vehicle not named', '4.00', '—', '$20.00'], ['Total', '8.00', '0', '$60.00']];

  let r = run(['Acme']);
  eq('one customer: the daily table, then an itemized block', r.print.length, 2);
  eq('each truck is one line whichever slot it was in, then Ultra Bond and the total', r.print[1], ACME);
  eq('each line: date, location, customer, each vehicle with hours and total, gallons, total', r.print[0], [
    ['Date', 'Location', 'Customer', 'Vehicle 1', 'Vehicle 1 Hours', 'Vehicle 1 Total', 'Vehicle 2', 'Vehicle 2 Hours', 'Vehicle 2 Total', 'Gallons of UB', 'UB Total', 'Grand Total'],
    ['10/5/2026', 'Pad 1', 'Acme', 'Distributor Truck 4000', '4.00', '$400.00', 'Escort Vehicle', '4.00', '$200.00', '1,000', '$500.00', '$1,100.00'],
    ['10/6/2026', 'Pad 1', 'Acme', '—', '—', '—', 'distributor truck 4000', '2.00', '$200.00', '0', '$0.00', '$200.00'],
    ['10/7/2026', 'Pad 1', 'Acme', 'Distributor Truck 500', '4.00', '$100.00', '—', '—', '—', '0', '$0.00', '$100.00'],
    ['TOTAL — 3 entries', '', '8.00', '$500.00', '', '6.00', '$400.00', '1,000', '$500.00', '$1,400.00']]);
  eq('the total is the daily table\'s', r.print[0].at(-1).at(-1), '$1,400.00');
  eq('the email itemizes the same', r.email, r.print);
  if (process.env.SAVE_HTML) fs.writeFileSync(process.env.SAVE_HTML, printed);

  r = run([]);
  if (process.env.SAVE_HTML) { fs.writeFileSync(process.env.SAVE_HTML + '.all.html', printed); fs.writeFileSync(process.env.SAVE_HTML + '.email.html', emailed); }
  eq('all customers: the daily table, a block each, one across them', r.print.length, 4);
  eq('  the first customer', r.print[1], ACME);
  eq('  the second: names escaped, unnamed vehicle money kept', r.print[2], BETA);
  eq('  all of them', r.print[3], [['All customers on this report', 'Hours', 'Gallons', 'Total'], ...ACME.slice(1, 4),
    ['Truck <img>', '4.00', '—', '$40.00'], ['Vehicle not named', '4.00', '—', '$20.00'], ACME[4], ['Total', '22.00', '1,000', '$1,460.00']]);
  eq('  agrees with the grand total', r.print[0].at(-1).at(-1), '$1,460.00');
  eq('  and the email the same', r.email, r.print);

  // Money held back from this login: no item it touches shows a partial sum.
  win.eval("dustMoneyHidden = true; rows.find(r => r.id === 'a')._money_hidden = true");
  const H = 'Not shown at your level';
  r = run(['Acme']);
  eq('held-back money is not shown as a smaller total', r.print[1], [ACME[0], ACME[1],
    ['Distributor Truck 4000', '6.00', '—', H], ['Escort Vehicle', '4.00', '—', H], ['Ultra Bond', '—', '1,000', H], ['Total', '14.00', '1,000', H]]);

  eq('  nor on its own line', r.print[0][1], ['10/5/2026', 'Pad 1', 'Acme', 'Distributor Truck 4000', '4.00', H, 'Escort Vehicle', '4.00', H, '1,000', H, H]);

  win.eval('rows.length = 0');
  r = run(['Acme']);
  eq('no entries: no itemized block', r.print.length, 1);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
