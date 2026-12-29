#!/usr/bin/env node
'use strict';
/**
 * The dust reports (Print / PDF and Email), from Dust Control Tracking and from
 * Other Billing: each line itemized as it is tracked, then the whole report —
 * hours and dollars per vehicle, quantity and dollars per material, and totals
 * that agree with the daily table. No rates. And the Material column the
 * tracking report takes its gallons headers from.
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
  location: 'Pad 1', company_man: 'Nate P', vehicle1: '', v1_unit: '', v1_rate: '', vehicle2: '', v2_unit: '', v2_rate: '', gallons_ub: '' }, o);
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
  // Payroll's row, locked but for the material, on a tab that has none picked yet
  row({ id: 'tsd-7-row', company: 'Gamma', company_man: '', end_time: '08:00', ...DIST, material: 'Calcium', gallons_ub: '10' }),
  row({ id: 'tsd-8-row', company: 'Gamma', company_man: '', end_time: '08:00', ...DIST, material: '', gallons_ub: '20' }),
  // Outside the range
  row({ id: 'e', date: '2026-11-30', ...DIST }),
];
const ob = o => Object.assign({ date: '2026-10-05', inv_number: '', driver: 'Lee', truck_number: '4000', trailer_number: '', customer: 'Acme',
  destination: 'Yard', state: 'PA', material: '', gallons_bags: '', mu: '', price_per_unit: '', trucking_hrs: '', trucking_rate: '', comments: '' }, o);
const OB_ROWS = [
  ob({ id: 'o1', inv_number: 'INV-1', company_man: 'Dana Q', material: 'Calcium', gallons_bags: '1600', mu: 'GAL', price_per_unit: '0.5', trucking_hrs: '2', trucking_rate: '100' }),
  ob({ id: 'o2', date: '2026-10-06', customer: ' acme ', material: 'Magic Salt', gallons_bags: '40', mu: 'BAG', price_per_unit: '10' }),
  // A customer that is not on the companies list, material not named, trucking only on a second
  ob({ id: 'o3', customer: 'Walk-in', gallons_bags: '5', mu: 'BAG', price_per_unit: '1' }),
  ob({ id: 'o4', customer: 'Walk-in', date: '2026-10-07', trucking_hrs: '1', trucking_rate: '80' }),
  ob({ id: 'tso-9-1', date: '2026-11-29', material: 'Calcium', gallons_bags: '1', price_per_unit: '1' }),
  ob({ id: 'o5', date: '2026-11-30', material: 'Calcium', gallons_bags: '1', price_per_unit: '1' }),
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
        ? answer({ settings: { ub_rate: 0.5 }, lists: { equipment: [], employees: [], materials: ['Ultrabond 2000', 'Calcium', 'Magic Salt'], states: [], mu: [],
            companies: [{ id: '1', name: 'Acme', locations: [], men: [{ id: 'm1', name: 'Nate P' }, { id: 'm2', name: 'Abe K' }] }, { id: '2', name: 'Beta <b>', locations: [], men: [] }, { id: '3', name: 'Gamma', locations: [], men: [] }] } })
        : String(url).includes('/api/dust-rows') ? answer({ dustRows: JSON.parse(JSON.stringify(ROWS)) })
        : String(url).includes('dust_other_billing_rows') ? answer({ value: JSON.parse(JSON.stringify(OB_ROWS)), updated_at: null })
        : answer({ value: null, updated_at: null });
    },
  });
  const win = dom.window, doc = win.document;
  for (let i = 0; i < 200 && !win.eval('dustLoaded && dustConfigLoaded && obLoaded'); i++) await new Promise(r => setTimeout(r, 25));

  let printed = '', emailed = '', sentAs = null;
  win.dwReportTab = () => ({ fill: h => { printed = h; } });
  win.openReportEmailModal = o => { emailed = o.getHTML(); sentAs = [o.reportType, o.defaultSubject]; };

  // Every table of the report as rows of cell text.
  const tables = html => [...new win.DOMParser().parseFromString(html, 'text/html').querySelectorAll('table')]
    .map(t => [...t.querySelectorAll('tr')].map(tr => [...tr.children].map(c => c.textContent.trim())));
  const run = (customers, kind) => {
    win.eval(kind ? `openPrintModal('${kind}')` : 'openPrintModal()');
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
  eq('each line: date, location, customer, material, customer contact, each vehicle with hours and total, gallons, total', r.print[0], [
    ['Date', 'Location', 'Customer', 'Material', 'Customer Contact', 'Vehicle 1', 'Vehicle 1 Hours', 'Vehicle 1 Total', 'Vehicle 2', 'Vehicle 2 Hours', 'Vehicle 2 Total', 'Gallons of UB', 'UB Gallon Total $', 'Grand Total'],
    ['10/5/2026', 'Pad 1', 'Acme', 'Ultra Bond', 'Nate P', 'Distributor Truck 4000', '4.00', '$400.00', 'Escort Vehicle', '4.00', '$200.00', '1,000', '$500.00', '$1,100.00'],
    ['10/6/2026', 'Pad 1', 'Acme', '—', 'Nate P', '—', '—', '—', 'distributor truck 4000', '2.00', '$200.00', '0', '$0.00', '$200.00'],
    ['10/7/2026', 'Pad 1', 'Acme', '—', 'Nate P', 'Distributor Truck 500', '4.00', '$100.00', '—', '—', '—', '0', '$0.00', '$100.00'],
    ['TOTAL — 3 entries', '', '8.00', '$500.00', '', '6.00', '$400.00', '1,000', '$500.00', '$1,400.00']]);
  eq('the total is the daily table\'s', r.print[0].at(-1).at(-1), '$1,400.00');
  eq('the email itemizes the same', r.email, r.print);
  if (process.env.SAVE_HTML) fs.writeFileSync(process.env.SAVE_HTML, printed);

  r = run(['Acme', 'Beta <b>']);
  if (process.env.SAVE_HTML) { fs.writeFileSync(process.env.SAVE_HTML + '.all.html', printed); fs.writeFileSync(process.env.SAVE_HTML + '.email.html', emailed); }
  eq('two customers: the daily table, a block each, one across them', r.print.length, 4);
  eq('  the first customer', r.print[1], ACME);
  eq('  the second: names escaped, unnamed vehicle money kept', r.print[2], BETA);
  eq('  all of them', r.print[3], [['All customers on this report', 'Hours', 'Gallons', 'Total'], ...ACME.slice(1, 4),
    ['Truck <img>', '4.00', '—', '$40.00'], ['Vehicle not named', '4.00', '—', '$20.00'], ACME[4], ['Total', '22.00', '1,000', '$1,460.00']]);
  eq('  agrees with the grand total', r.print[0].at(-1).at(-1), '$1,460.00');
  eq('  and the email the same', r.email, r.print);

  // The material picked in the tab names the gallons, in the tab and on the report.
  const heads = () => ['dustGalHead', 'dustGalTotHead'].map(id => doc.getElementById(id).textContent);
  const cell = id => doc.querySelector(`#dustTbody tr[data-idx="${win.eval(`rows.findIndex(r => r.id === '${id}')`)}"] .cb[data-field="material"] .cb-input`);
  const pick = (id, name) => { const i = cell(id); i.value = name; win.cbCommit(i); };
  eq('Material is the column after Company', [...doc.querySelectorAll('#dustGalHead')[0].closest('tr').children].map(t => t.firstChild?.textContent.trim()).slice(5, 8),
    ['Company', 'Material', 'Customer Contact']);
  eq('  the row lines up with its headers', [...cell('a').closest('tr').children].length, doc.getElementById('dustGalHead').closest('tr').children.length);
  eq('  its dropdown is Manage Lists → Materials', win.eval("cbOptionsFor(0, 'material')"), ['Calcium', 'Magic Salt', 'Ultrabond 2000']);
  eq('  a locked timesheet row can be picked on too', !!cell('tsd-7-row'), true);
  eq('two materials in the table: both in the header', heads(), ['Gallons of Calcium / UB', 'Calcium / UB Gallon Total $']);
  win.setFilter('company', 'acme');
  eq('  nothing picked on the rows showing: UB', heads(), ['Gallons of UB', 'UB Gallon Total $']);
  pick('a', 'Ultrabond 2000');
  eq('  one picked: that one', heads(), ['Gallons of Ultrabond 2000', 'Ultrabond 2000 Gallon Total $']);
  win.setFilter('company', '');
  eq('  three: Material', heads(), ['Gallons of Material', 'Material Gallon Total $']);
  r = run(['Acme']);
  eq('the report\'s headers', r.print[0][0].slice(-3), ['Gallons of Ultrabond 2000', 'Ultrabond 2000 Gallon Total $', 'Grand Total']);
  eq('  its Material column', r.print[0].slice(1, 4).map(l => l[3]), ['Ultrabond 2000', '—', '—']);
  eq('  and its itemized totals', r.print[1].at(-2), ['Ultrabond 2000', '—', '1,000', '$500.00']);
  eq('  the money is what it was', r.print[0].at(-1).at(-1), '$1,400.00');
  r = run(['Gamma']);
  eq('two materials on one report: a line each', r.print[1].slice(1), [['Distributor Truck 4000', '2.00', '—', '$200.00'],
    ['Calcium', '—', '10', '$5.00'], ['Ultra Bond', '—', '20', '$10.00'], ['Total', '2.00', '30', '$215.00']]);
  eq('  no customer contact on the row', r.print[0][1][4], '—');
  pick('a', '');

  // Other Billing.
  eq('the tracking report goes out as itself', sentAs, ['dust_tracking_summary', 'Material Tracking Report — Gamma']);
  r = run(['Acme'], 'other');
  eq('Other Billing: each line', r.print[0], [
    ['Date', 'Invoice #', 'Destination', 'Customer', 'Customer Contact', 'Material', 'Driver', 'Truck #', 'Gallons / Bags', 'Material Total $', 'Trucking Hours', 'Trucking Total $', 'Grand Total'],
    ['10/5/2026', 'INV-1', 'Yard', 'Acme', 'Dana Q', 'Calcium', 'Lee', '4000', '1,600 GAL', '$800.00', '2.00', '$200.00', '$1,000.00'],
    ['10/6/2026', '—', 'Yard', 'Acme', '—', 'Magic Salt', 'Lee', '4000', '40 BAG', '$400.00', '0.00', '$0.00', '$400.00'],
    ['TOTAL — 2 entries', '1,600 GAL + 40 BAG', '$1,200.00', '2.00', '$200.00', '$1,400.00']]);
  eq('  its itemized totals: gallons and bags kept apart', r.print[1], [['Acme', 'Hours', 'Gallons / Bags', 'Total'],
    ['Calcium', '—', '1,600 GAL', '$800.00'], ['Magic Salt', '—', '40 BAG', '$400.00'], ['Trucking', '2.00', '—', '$200.00'],
    ['Total', '2.00', '1,600 GAL + 40 BAG', '$1,400.00']]);
  eq('  the email the same', r.email, r.print);
  eq('  sent as its own report', sentAs, ['dust_other_billing_summary', 'Other Billing Report — Acme']);
  if (process.env.SAVE_HTML) { fs.writeFileSync(process.env.SAVE_HTML + '.ob.html', printed); fs.writeFileSync(process.env.SAVE_HTML + '.ob.email.html', emailed); }
  eq('  a customer off the companies list can be picked', [...doc.querySelectorAll('.prt-co-cb')].map(c => c.value), ['Acme', 'Beta <b>', 'Gamma', 'Walk-in']);
  r = run([], 'other');
  eq('  all customers agree with the grand total', [r.print.length, r.print[0].at(-1).at(-1), r.print.at(-1).at(-1).at(-1)], [4, '$1,485.00', '$1,485.00']);
  eq('  money with no material named is still listed', r.print[2].slice(1), [['Material not named', '—', '5 BAG', '$5.00'], ['Trucking', '1.00', '—', '$80.00'], ['Total', '1.00', '5 BAG', '$85.00']]);
  // Its Customer Contact column.
  win.eval("obYear = 'all'; obRenderTable()");
  const obTr = id => doc.querySelector(`#obTbody tr[data-idx="${win.eval(`obRows.findIndex(r => r.id === '${id}')`)}"]`);
  const contact = id => obTr(id).querySelector('select[data-role="ob-contact"]');
  const names = id => [...contact(id).options].map(o => o.value);
  const obHead = [...doc.querySelectorAll('#tab-other-billing .col-row th')].map(t => t.firstChild?.textContent.trim());
  eq('Customer Contact is the column after Customer', obHead.slice(6, 9), ['Customer', 'Customer Contact', 'Destination']);
  eq('  the row lines up with its headers', [obTr('o1').children.length, [...obTr('o1').children].indexOf(contact('o1').closest('td'))], [obHead.length, 7]);
  eq('  the customer\'s people, and a name already on the row', [names('o1'), contact('o1').value], [['', 'Dana Q', 'Abe K', 'Nate P'], 'Dana Q']);
  const choose = (sel, v) => { sel.value = v; sel.dispatchEvent(new win.Event('change', { bubbles: true })); };
  win.apiPutStatus = async () => 200;
  choose(contact('tso-9-1'), 'Nate P');
  eq('  a locked timesheet row can be given one', win.eval("obRows.find(r => r.id === 'tso-9-1').company_man"), 'Nate P');
  choose(obTr('o1').querySelector('td.cw-co select'), 'Beta <b>');
  eq('  another customer clears it, with that customer\'s people to pick from', [win.eval("obRows.find(r => r.id === 'o1').company_man"), names('o1')], ['', ['']]);
  win.eval("clearTimeout(obSaveTimer); obLoaded = false"); printed = 'none';
  win.eval("openPrintModal('other'); generateDustReport()");
  eq('  not made from a tab that did not load', printed, 'none');
  win.eval('obLoaded = true');
  const cat = require('../api/lib/report-catalog');
  eq('  the server will send it', cat.REPORT_TYPES.dust_other_billing_summary?.division, 'dust');

  // The label is Customer Contact everywhere; a CSV under the old heading still imports.
  for (const page of ['dust.html', 'payroll.html', 'intercompany.html']) {
    eq(`"Company Man" is on no label in ${page}`, fs.readFileSync(path.join(__dirname, '..', page), 'utf8').split('\n')
      .filter(l => /company m[ae]n\b/i.test(l) && !/^\s*(\/\/|\*)/.test(l) && !/findIdx/.test(l)), []);
  }
  for (const head of ['Customer Contact', 'Company Contact', 'Company Man', 'COMPANY MAN']) {
    const got = JSON.parse(win.eval(`JSON.stringify(parseImportCSV('Date,Company,${head},Location\\n3/14/2025,Acme,Nate P,Pad 1'))`));
    eq(`  a CSV headed "${head}" imports the name`, [got.length, got[0].company_man, got[0].location], [1, 'Nate P', 'Pad 1']);
  }

  // Named for the customer, who is not told the division.
  for (const [kind, title] of [['tracking', 'Material Tracking'], ['other', 'Other Billing']]) {
    run(['Acme'], kind);
    eq(`the ${kind} report is headed ${title}; it, its email and its subject never say Dust Control`,
      [printed.includes(`>DataWatch<small>${title}</small>`), /dust control/i.test(printed), /dust control/i.test(emailed), /dust control/i.test(sentAs[1]),
       /dust control/i.test(cat.REPORT_TYPES[sentAs[0]].label)], [true, false, false, false, false]);
  }

  // The Notes box.
  const notesOf = html => { const d = new win.DOMParser().parseFromString(html, 'text/html');
    const h = [...d.querySelectorAll('div')].find(x => x.textContent.trim() === 'Notes' && !x.children.length);
    return h ? h.nextElementSibling.innerHTML : null; };
  run(['Acme']);
  eq('nothing typed: no Notes section', [notesOf(printed), notesOf(emailed)], [null, null]);
  for (const kind of ['tracking', 'other']) {
    win.eval(`openPrintModal('${kind}'); printPreset('all')`);
    doc.getElementById('prtNotes').value = '  Performed testing on roadway prior to spraying\nTested <b>2</b> spots  ';
    win.eval('generateDustReport(); emailDustReport()');
    const want = 'Performed testing on roadway prior to spraying<br>Tested &lt;b&gt;2&lt;/b&gt; spots';
    eq(`a note prints on the ${kind} report and its email, as typed`, [notesOf(printed), notesOf(emailed)], [want, want]);
    if (process.env.SAVE_HTML) fs.writeFileSync(`${process.env.SAVE_HTML}.note.${kind}.email.html`, emailed);
  }
  win.eval('openPrintModal()');
  eq('  and is gone the next time the box opens', doc.getElementById('prtNotes').value, '');

  // Money held back from this login: no item it touches shows a partial sum.
  win.eval("dustMoneyHidden = true; rows.find(r => r.id === 'a')._money_hidden = true");
  const H = 'Not shown at your level';
  r = run(['Acme']);
  eq('held-back money is not shown as a smaller total', r.print[1], [ACME[0], ACME[1],
    ['Distributor Truck 4000', '6.00', '—', H], ['Escort Vehicle', '4.00', '—', H], ['Ultra Bond', '—', '1,000', H], ['Total', '14.00', '1,000', H]]);

  eq('  nor on its own line', r.print[0][1], ['10/5/2026', 'Pad 1', 'Acme', 'Ultra Bond', 'Nate P', 'Distributor Truck 4000', '4.00', H, 'Escort Vehicle', '4.00', H, '1,000', H, H]);

  win.eval('rows.length = 0');
  r = run(['Acme']);
  eq('no entries: no itemized block', r.print.length, 1);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
