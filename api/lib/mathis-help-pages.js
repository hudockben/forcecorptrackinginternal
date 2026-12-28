'use strict';
/**
 * What the other panel pages look like, written down (step 6, PR 6.3).
 *
 * The four job pages are written up in ./mathis-help.js. This file is the
 * same kind of inventory for every other page the Mathis window is on:
 * Trucking, Dust Control, Quarry, Intercompany, Payroll, Timesheet,
 * Executive, Scheduler, Fuel, Fuel Admin, Driver, Quarry Sales and the
 * Safety Center. It is data only; ./mathis-help.js merges it into its
 * CONTROLS and serves it with the same evaluator (needMet), the same
 * renderer and the same share keys.
 *
 * Per page:
 *   page      the file it describes (each claim is grepped in it by
 *             scripts/test-mathis.js)
 *   name      the division as a person says it, for "takes level 3 or
 *             admin in Trucking"
 *   tabs      [key, label, claim, need], in tab-bar order. key is what
 *             mathis.js pageContext() sends as the tab (the panel id
 *             without tab-, or the active tab's data-tab / data-view / id).
 *   controls  key -> { label, tab, need, claim, gate? }. need is decided by
 *             needMet in ./mathis-help.js from the page's own permission
 *             rule, never a copy of it:
 *               view                  the division held (the page lets
 *                                     every level that holds it in)
 *               trucking.edit         trucking.html haulLogEditable
 *               trucking.board:<when> trucking.html schedCanChange
 *               scheduler.haul:<when> scheduler.html haulInReach
 *               payroll.approve       payroll.html sends a coder away
 *               fuel_admin            fuel-admin.html hasFuelAdmin
 *               safety.manage         safety.html canManage
 *               div:<division>        another division held (quarry-sales
 *                                     shows Everyone's sales to a Quarry
 *                                     login)
 *               cost                  level 3 and admin (pay rates and
 *                                     the money the server holds back)
 *             gate: a regex the page's source must match, showing the
 *             control is drawn behind that rule (scripts/test-mathis-help-
 *             levels.js part 5).
 *   gates     key -> need: a level the page checks, named by no sentence.
 *   topics    name -> { summary, claims, sentences }, as JOB_TOPICS. A
 *             sentence names its page's controls by their key here
 *             ({haul.add_row}, {list:a,b}, {level:key}); the merge
 *             prefixes them with the division.
 *   tabTopic  tab key -> the topic this_tab is on that tab.
 *   limit     the second "limits" line: what the text covers.
 *
 * Names in examples are invented. No dollar amounts anywhere.
 */

const PAGES = {

  // ── Trucking ────────────────────────────────────────────────────────────
  trucking: {
    page: 'trucking.html',
    name: 'Trucking',
    tabs: [
      ['dashboard', 'Dashboard', 'data-tab="dashboard">Dashboard</button>', 'view'],
      ['truck-tracking', 'Truck Tracking', 'data-tab="truck-tracking">Truck Tracking</button>', 'view'],
      ['scheduler', 'Scheduler', 'data-tab="scheduler">Scheduler</button>', 'view'],
      ['analytics', 'Analytics', 'data-tab="analytics">Analytics</button>', 'view'],
    ],
    controls: {
      // The haul log's toolbar is drawn behind canEdit = haulLogEditable(),
      // which is schedReach() !== 'none': Trucking level 2 and up.
      'haul.add_row': { label: '+ Add Row', tab: 'truck-tracking', need: 'trucking.edit',
        claim: '<button class="btn-add-row" onclick="addRow()">+ Add Row</button>',
        gate: /const canEdit = haulLogEditable\(\) && !noAccess;[\s\S]{0,20000}\$\{canEdit \? `<button class="btn-add-row" onclick="addRow\(\)">\+ Add Row<\/button>/ },
      'haul.upload': { label: 'Upload CSV', tab: 'truck-tracking', need: 'trucking.edit', claim: 'onclick="triggerCSVUpload()" style="font-size:0.65rem;padding:0.28rem 0.65rem">&#8679; Upload CSV</button>',
        gate: /const canEdit = haulLogEditable\(\) && !noAccess;[\s\S]{0,20000}\$\{canEdit \? `<button class="btn-add-row" onclick="addRow\(\)">\+ Add Row<\/button>[\s\S]{0,700}triggerCSVUpload\(\)[\s\S]{0,300}downloadCSVTemplate\(\)[^\n]*\n\s*: `<span id="haul-log-ro"/ },
      'haul.template': { label: 'CSV Template', tab: 'truck-tracking', need: 'trucking.edit', claim: '&#8681; CSV Template</button>',
        gate: /const canEdit = haulLogEditable\(\) && !noAccess;[\s\S]{0,20000}\$\{canEdit \? `<button class="btn-add-row" onclick="addRow\(\)">\+ Add Row<\/button>[\s\S]{0,700}triggerCSVUpload\(\)[\s\S]{0,300}downloadCSVTemplate\(\)[^\n]*\n\s*: `<span id="haul-log-ro"/ },
      // Open at every level; a name changed there reaches the rows only
      // where this level changes them (rowsToo = haulLogEditable()).
      lists: { label: 'Manage Lists', need: 'view', claim: 'onclick="openManageLists()">Manage Lists</button>' },
      'board.trucking': { label: 'Trucking Schedule', tab: 'scheduler', need: 'view', claim: 'data-board="trucking">Trucking Schedule</button>' },
      'board.labor': { label: 'Labor Schedule', tab: 'scheduler', need: 'view', claim: 'data-board="labor">Labor Schedule</button>' },
      'board.records': { label: 'Records', tab: 'scheduler', need: 'view', claim: 'data-board="records">Records</button>' },
      // Drawn for schedCanChange(date): level 2 today and later, level 3
      // and admin any day.
      'board.add': { label: '+ Add assignment', tab: 'scheduler', need: 'trucking.board:today',
        claim: 'onclick="schedAddAssign(\'${date}\',-1)">+ Add assignment</button>',
        gate: /const canAdd {3}= schedCanChange\(date\);[\s\S]{0,300}\$\{canAdd \? `<button class="sch-btn primary" onclick="schedAddAssign\('\$\{date\}',-1\)">\+ Add assignment<\/button>/ },
      'board.today': { label: 'Today', tab: 'scheduler', need: 'view', claim: 'onclick="schedGoToday()">Today</button>' },
      'board.day': { label: 'Day', tab: 'scheduler', need: 'view', claim: 'onclick="schedSetView(\'day\')">Day</button>' },
      'board.week': { label: 'Week', tab: 'scheduler', need: 'view', claim: 'onclick="schedSetView(\'week\')">Week</button>' },
      'board.report': { label: 'PDF / Email', tab: 'scheduler', need: 'view', claim: 'title="Print, save as PDF, or email this schedule">PDF / Email</button>' },
      'sheet.print': { label: 'Print / PDF', tab: 'scheduler', need: 'view', claim: 'onclick="schedSheetPrint()">Print / PDF</button>' },
      'sheet.email': { label: 'Email', tab: 'scheduler', need: 'view', claim: 'onclick="schedSheetEmail()">Email</button>' },
      'sheet.excel': { label: 'Download Excel', tab: 'scheduler', need: 'view', claim: 'onclick="schedSheetDownload()">Download Excel</button>' },
      'an.customer': { label: 'Customer Data', tab: 'analytics', need: 'view', claim: 'data-sub="customer-data">Customer Data</button>' },
      'an.financials': { label: 'Financials', tab: 'analytics', need: 'view', claim: 'data-sub="financials">Financials</button>' },
      'an.equip': { label: 'Equipment Utilization', tab: 'analytics', need: 'view', claim: 'data-sub="equipment-utilization">Equipment Utilization</button>' },
      'an.drivers': { label: 'Driver Performance', tab: 'analytics', need: 'view', claim: 'data-sub="driver-performance">Driver Performance</button>' },
      'an.pdf': { label: 'Download PDF', tab: 'analytics', need: 'view', claim: 'onclick="downloadAnalyticsPDF()">&#8595; Download PDF</button>' },
    },
    gates: { 'can.board_earlier': 'trucking.board:earlier' },
    topics: {
      haul_log: {
        summary: 'the haul log on Truck Tracking, one row per haul',
        claims: ['<th>Task Number</th>', '<th class="r">Haul Fee</th>', '<th>Customer</th>', '&#8592; Timesheet</span>'],
        sentences: [
          { text: 'The haul log is on {tab.truck-tracking}: one row per haul, with its task number, date, driver, unit, start and end times and hours, haul fee and total, customer and notes, and its invoice details.' },
          { text: '{haul.add_row} adds a row (the box beside it adds several at once), {haul.upload} brings rows in from a CSV file, and {haul.template} downloads the file to fill in.' },
          { text: 'A row marked "← Timesheet" came from an approved timesheet: it is changed in Payroll, not here.', uses: ['tab.truck-tracking'] },
          { text: 'The haul log reads at every level; adding and changing rows takes {level:haul.add_row}.', uses: ['tab.truck-tracking'], unless: ['haul.add_row'] },
          { text: '{lists} holds the drivers, the customers and their rates, the units, the materials and the locations the rows pick from.' },
        ],
      },
      dispatch_board: {
        summary: 'the Scheduler tab: who drives which haul on which day, and the dispatch sheet',
        claims: ['Dispatch Sheet</p>', 'Click a driver\'s row at the hour you want to start them.', 'double-booked'],
        sentences: [
          { text: '{tab.scheduler} has the {board.trucking} and {board.labor} boards, and {board.records}.' },
          { text: '{board.today}, {board.day} and {board.week} move the board, and {board.report} prints, saves or emails the schedule.' },
          { text: 'To book a driver, open the day and use {board.add}, or click the driver\'s row at the hour they start.' },
          { text: 'Changing the board for today and later days takes {level:board.add}; a haul dated before today takes {level:can.board_earlier}, and below that an earlier day\'s board is read-only.', uses: ['board.add'], unless: ['can.board_earlier'] },
          { text: 'Your level changes the board on any day, earlier days included.', uses: ['board.add', 'can.board_earlier'] },
          { text: 'The boards read at every level; changing them takes {level:board.add} for today and later days, and {level:can.board_earlier} for an earlier day.', uses: ['tab.scheduler'], unless: ['board.add'] },
          { text: 'Below a day\'s board is its Dispatch Sheet: {sheet.print}, {sheet.email} and {sheet.excel} give that day\'s sheet.' },
          { text: 'A driver booked on two hauls over the same hours is counted as double-booked in the bar above the board.', uses: ['tab.scheduler'] },
        ],
      },
      analytics: {
        summary: 'the Analytics tab and its four views',
        claims: [],
        sentences: [
          { text: '{tab.analytics} has {an.customer}, {an.financials}, {an.equip} and {an.drivers}, and {an.pdf} prints the view you are on, or saves it as a PDF.' },
        ],
      },
      finding_things: {
        summary: 'the layout of the Trucking page',
        claims: [],
        sentences: [
          { text: 'The tab bar has {list:tab.dashboard,tab.truck-tracking,tab.scheduler,tab.analytics}.', uses: ['can.view'] },
          { text: '{lists} is on both the haul log and the Scheduler tab\'s board.', uses: ['tab.truck-tracking', 'tab.scheduler'] },
          { text: 'Rights the level lacks are not shown as buttons: a missing button means missing permission, not a bug.', uses: ['can.view'] },
        ],
      },
      access_levels: {
        summary: 'what each permission level can see and do on this page',
        claims: [],
        sentences: [
          { text: 'Levels are set per division; this login is at {mylevel}.', uses: ['can.view'] },
          { text: 'Every level reads everything on this page, the haul log, the boards and Analytics; adding or changing hauls takes {level:haul.add_row}.', uses: ['can.view'], unless: ['haul.add_row'] },
          { text: 'Adding and changing rows in the haul log, and changing the boards for today and later days, take {level:haul.add_row}; an earlier day takes {level:can.board_earlier}.', uses: ['haul.add_row'], unless: ['can.board_earlier'] },
          { text: 'Your level changes the haul log and the boards on any day.', uses: ['haul.add_row', 'can.board_earlier'] },
          { text: 'Truck rates and totals are shown at every level that opens this page.', uses: ['can.view'] },
          { text: 'Every level can change {lists}; a renamed name reaches the haul log\'s rows only where your level changes them.' },
        ],
      },
    },
    tabTopic: { 'truck-tracking': 'haul_log', scheduler: 'dispatch_board', analytics: 'analytics', dashboard: 'finding_things' },
    limit: 'It describes the Trucking page only. Do not describe any other division\'s screen from it.',
  },

  // ── Dust Control ────────────────────────────────────────────────────────
  // The page draws every control for every level that holds the division;
  // below level 3 the server holds back pay rates and the amounts billed
  // through Intercompany (api/lib/dust-money.js seesDustMoney), and the page
  // shows "Not shown at your level" in their place.
  dust: {
    page: 'dust.html',
    name: 'Dust Control',
    tabs: [
      ['home', 'Home', 'data-tab="home">Home</button>', 'view'],
      ['tracking', 'Dust Control Tracking', 'data-tab="tracking">Dust Control Tracking</button>', 'view'],
      ['product-cost', 'Product Cost Tracking', 'data-tab="product-cost">Product Cost Tracking</button>', 'view'],
      ['other-billing', 'Other Billing', 'data-tab="other-billing">Other Billing</button>', 'view'],
      ['ees-other', 'EES Other', 'data-tab="ees-other">EES Other</button>', 'view'],
      ['analytics', 'Analytics', 'data-tab="analytics">Analytics</button>', 'view'],
      ['reports', 'Reports', 'data-tab="reports">Reports</button>', 'view'],
    ],
    controls: {
      lists: { label: 'Manage Lists', need: 'view', claim: 'id="manageListsBtn" onclick="openListsModal()">Manage Lists</button>' },
      add_row: { label: '+ Add Row', tab: 'tracking', need: 'view', claim: '<button class="btn-add" onclick="addRow()">+ Add Row</button>' },
      import: { label: 'Import CSV', tab: 'tracking', need: 'view', claim: 'onclick="openImportModal()">↑ Import CSV</button>' },
      repair: { label: 'Repair Lists', tab: 'tracking', need: 'view', claim: 'onclick="repairListsFromRows()">⟳ Repair Lists</button>' },
      print: { label: 'Print / PDF', tab: 'tracking', need: 'view', claim: 'onclick="openPrintModal()">🖨 Print / PDF</button>' },
      'an.pdf': { label: 'Export PDF', tab: 'analytics', need: 'view', claim: 'onclick="exportPDF()">↓ Export PDF</button>' },
      // The equipment register's view of the division's vehicles; the page
      // hides Export PDF and the year pills on it. Its cost columns come
      // only where the server sends costs (api/equipment-utilization.js
      // canSeeCosts, which every login meeting can.money meets).
      'an.equip': { label: 'Equipment', tab: 'analytics', need: 'view', claim: 'data-an="equipment">Equipment</button>' },
      'audit.csv': { label: 'Export CSV', tab: 'reports', need: 'view', claim: 'onclick="exportAuditCsv()">↓ Export CSV</button>' },
    },
    gates: { 'can.money': 'cost' },
    topics: {
      tracking: {
        summary: 'the Dust Control Tracking sheet and the other billing tabs',
        claims: ['onclick="obAddRow()">+ Add Row</button>', 'onclick="pcAddRow()">+ Add Row</button>'],
        sentences: [
          { text: 'Each dust control visit is a row on {tab.tracking}: {add_row} adds one (the box beside it adds several), {import} brings rows in from a CSV file, and {print} prints or emails a report of them.' },
          { text: '{repair} puts back into the lists any name a row uses that the lists are missing.' },
          { text: 'Work billed another way goes on {tab.other-billing} and {tab.ees-other}, and products bought go on {tab.product-cost}; Other Billing and Product Cost Tracking each have their own add-row button at the foot of the table.' },
          { text: '{lists} holds the equipment, companies, employees, materials and the other pick lists the rows use.' },
        ],
      },
      reports_and_analytics: {
        summary: 'the Analytics and Reports tabs',
        claims: ['Dust Tracking Audit Log'],
        sentences: [
          { text: '{tab.analytics} holds the customer and financial views, the profit margin calculators and {an.equip}; {an.pdf} saves any of them but {an.equip} as a PDF.' },
          { text: '{an.equip} shows each vehicle\'s hours from Dust Control Tracking, matched to the equipment register, with its utilization and cost recovery.', uses: ['can.money'] },
          { text: '{an.equip} shows each vehicle\'s hours from Dust Control Tracking, matched to the equipment register, with its utilization.', unless: ['can.money'] },
          { text: '{tab.reports} is the Dust Tracking Audit Log, every row added, changed or deleted on Dust Control Tracking; {audit.csv} downloads it.' },
        ],
      },
      finding_things: {
        summary: 'the layout of the Dust Control page',
        claims: [],
        sentences: [
          { text: 'The tab bar has {list:tab.home,tab.tracking,tab.product-cost,tab.other-billing,tab.ees-other,tab.analytics,tab.reports}.', uses: ['can.view'] },
          { text: '{lists} is in the header, beside Switch Division, so it is on every tab.' },
        ],
      },
      access_levels: {
        summary: 'what each permission level can see and do on this page',
        claims: ['Not shown at your level'],
        sentences: [
          { text: 'Levels are set per division; this login is at {mylevel}.', uses: ['can.view'] },
          { text: 'Every level that opens this page has the same tabs and buttons.', uses: ['can.view'] },
          { text: 'Pay rates, and the amounts of work billed through Intercompany, take {level:can.money}: below that they read "Not shown at your level", and the totals, reports and charts leave them out.', uses: ['can.view'], unless: ['can.money'] },
          { text: 'Your level sees every amount on this page, pay rates included.', uses: ['can.money'] },
        ],
      },
    },
    tabTopic: { tracking: 'tracking', 'other-billing': 'tracking', 'ees-other': 'tracking', 'product-cost': 'tracking',
      analytics: 'reports_and_analytics', reports: 'reports_and_analytics', home: 'finding_things' },
    limit: 'It describes the Dust Control page only. Do not describe any other division\'s screen from it.',
  },

  // ── Quarry ──────────────────────────────────────────────────────────────
  // Every level that holds the division gets every control; pay rates and
  // the figures with labor in them come from the server at level 3 and
  // admin only (the page's payHidden).
  quarry: {
    page: 'quarry.html',
    name: 'Quarry',
    tabs: [
      ['home', 'Home', 'data-tab="home"     onclick="switchTab(\'home\')">Home</button>', 'view'],
      ['daily', 'Daily Tracking', 'data-tab="daily"    onclick="switchTab(\'daily\')">Daily Tracking</button>', 'view'],
      ['crushing', 'Crushing Tracking', 'data-tab="crushing" onclick="switchTab(\'crushing\')">Crushing Tracking</button>', 'view'],
      ['sales', 'Sales Tracking', 'data-tab="sales"     onclick="switchTab(\'sales\')">Sales Tracking</button>', 'view'],
      ['inventory', 'Inventory', 'data-tab="inventory" onclick="switchTab(\'inventory\')">Inventory</button>', 'view'],
      ['analytics', 'Analytics', 'data-tab="analytics" onclick="switchTab(\'analytics\')">Analytics</button>', 'view'],
      ['breakeven', 'Break-Even', 'data-tab="breakeven" onclick="switchTab(\'breakeven\')">Break-Even</button>', 'view'],
      ['reports', 'Reports', 'data-tab="reports"   onclick="switchTab(\'reports\')">Reports</button>', 'view'],
    ],
    controls: {
      lists: { label: '⚙ Manage Lists', need: 'view', claim: 'onclick="openManageLists()">⚙ Manage Lists</button>' },
      add_row: { label: '+ Add Row', tab: 'daily', need: 'view', claim: 'id="dailyAddBtn" onclick="addDailyRow()">+ Add Row</button>' },
      bulk: { label: 'Bulk Upload CSV', tab: 'daily', need: 'view', claim: 'onclick="openBulk(\'daily\')">⇪ Bulk Upload CSV</button>' },
      download: { label: 'Download', tab: 'daily', need: 'view', claim: 'onclick="toggleExportMenu(\'daily\')"' },
      opening: { label: '+ Add Opening Balance', tab: 'inventory', need: 'view', claim: 'onclick="addInvOpeningRow()">+ Add Opening Balance</button>' },
      'rpt.royalties': { label: 'Royalties', tab: 'reports', need: 'view', claim: 'onclick="switchRptSubTab(\'royalties\')">Royalties</button>' },
      'rpt.salestax': { label: 'Sales Tax', tab: 'reports', need: 'view', claim: 'onclick="switchRptSubTab(\'salestax\')">Sales Tax</button>' },
      'rpt.lock': { label: 'Lock Month', tab: 'reports', need: 'view', claim: 'onclick="royToggleLock()">Lock Month</button>' },
      'rpt.filed': { label: 'Mark Filed', tab: 'reports', need: 'view', claim: 'onclick="stxToggleLock()">Mark Filed</button>' },
    },
    gates: { 'can.pay': 'cost' },
    topics: {
      tracking: {
        summary: 'the Daily, Crushing and Sales Tracking sheets',
        claims: ['id="crushAddBtn" onclick="addCrushRow()">+ Add Row</button>', 'id="salesAddBtn" onclick="addSalesRow()">+ Add Row</button>',
          'Excel (.xlsx)<small>', 'onclick="deleteFilteredRows(\'daily\')" disabled>Delete 0 Rows</button>'],
        sentences: [
          { text: '{tab.daily}, {tab.crushing} and {tab.sales} are each a sheet of rows, one per entry.' },
          { text: 'On each of the three, {add_row} adds a row and {bulk} brings rows in from a CSV file; {download} gives the rows the table shows as an Excel or CSV file.', uses: ['tab.crushing', 'tab.sales'] },
          { text: 'The Year, Month and Location filters narrow the sheet, and the red Delete button beside them deletes the rows they match, apart from rows sent in by Payroll or the Quarry Sales form.', uses: ['tab.daily'] },
          { text: '{lists} holds the customers, products, equipment, tasks, employees and locations the rows pick from.' },
        ],
      },
      inventory: {
        summary: 'the Inventory tab: stock by product',
        claims: ['onclick="addInvAdjRow()">+ Add Row</button>', 'onclick="downloadInventoryPDF()">⇩ Print / PDF</button>'],
        sentences: [
          { text: '{tab.inventory} keeps the stock of each product: {opening} sets where a product starts, and the adjustments table below it has its own add-row button.' },
          { text: 'Its Print / PDF button prints the inventory or saves it as a PDF.', uses: ['tab.inventory'] },
        ],
      },
      reports: {
        summary: 'the Reports, Break-Even and Analytics tabs',
        claims: ['onclick="printRoyaltyStatements()">⇩ Statements</button>', 'onclick="downloadBreakevenPDF()">⇩ Print / PDF</button>'],
        sentences: [
          { text: '{tab.reports} has two parts, {rpt.royalties} and {rpt.salestax}.' },
          { text: 'On Royalties, {rpt.lock} keeps a paid month\'s figures as they were, and its Statements button prints each owner\'s statement; on Sales Tax, {rpt.filed} does the same for a filed month.' },
          { text: '{tab.breakeven} works out the break-even from the monthly fixed costs you enter, and {tab.analytics} charts production and sales.' },
        ],
      },
      finding_things: {
        summary: 'the layout of the Quarry page',
        claims: [],
        sentences: [
          { text: 'The tab bar has {list:tab.home,tab.daily,tab.crushing,tab.sales,tab.inventory,tab.analytics,tab.breakeven,tab.reports}.', uses: ['can.view'] },
          { text: '{lists} sits at the right end of the tab bar.' },
        ],
      },
      access_levels: {
        summary: 'what each permission level can see and do on this page',
        claims: ['Pay rates and labor dollars are shown at Quarry level 3 and admin'],
        sentences: [
          { text: 'Levels are set per division; this login is at {mylevel}.', uses: ['can.view'] },
          { text: 'Every level that opens this page has the same tabs and buttons.', uses: ['can.view'] },
          { text: 'Pay rates, and the figures with labor in them, take {level:can.pay}: below that they read "Not shown at your level".', uses: ['can.view'], unless: ['can.pay'] },
          { text: 'Your level sees pay rates and the figures with labor in them.', uses: ['can.pay'] },
        ],
      },
    },
    tabTopic: { daily: 'tracking', crushing: 'tracking', sales: 'tracking', inventory: 'inventory', reports: 'reports', breakeven: 'reports',
      analytics: 'reports', home: 'finding_things' },
    limit: 'It describes the Quarry page only. Do not describe any other division\'s screen from it.',
  },

  // ── Intercompany ────────────────────────────────────────────────────────
  // The same controls for every level that holds the division; money the
  // other divisions hold back reads "Hidden at your level".
  intercompany: {
    page: 'intercompany.html',
    name: 'Intercompany',
    tabs: [
      ['dashboard', 'Dashboard', 'data-tab="dashboard"    onclick="switchTab(\'dashboard\')">Dashboard</button>', 'view'],
      ['company-info', 'Company Info', 'data-tab="company-info" onclick="switchTab(\'company-info\')">Company Info</button>', 'view'],
      ['analytics', 'Analytics', 'data-tab="analytics"    onclick="switchTab(\'analytics\')">Analytics</button>', 'view'],
      ['reports', 'Reports', 'data-tab="reports"      onclick="switchTab(\'reports\')">Reports</button>', 'view'],
    ],
    controls: {
      lists: { label: '⚙ Manage Lists', need: 'view', claim: 'onclick="openManageLists()">⚙ Manage Lists</button>' },
      'co.save': { label: 'Save Company', need: 'view', claim: 'onclick="saveCompany()">Save Company</button>' },
      'co.remove': { label: 'Remove', need: 'view', claim: 'onclick="deleteCompany(\'${escJs(co.id)}\')">Remove</button>' },
      'rpt.jobs': { label: 'Job Summary', tab: 'reports', need: 'view', claim: 'onclick="switchRptSubTab(\'job-summary\')">Job Summary</button>' },
      'rpt.fin': { label: 'Financials', tab: 'reports', need: 'view', claim: 'onclick="switchRptSubTab(\'financials\')">Financials</button>' },
      'rpt.run': { label: 'Run Report', tab: 'reports', need: 'view', claim: 'onclick="runIcFinancials()">Run Report</button>' },
    },
    gates: {},
    topics: {
      companies: {
        summary: 'the companies billed between divisions, and Company Info',
        claims: ['<div class="modal-title">Manage Companies</div>', 'onclick="switchCiDiv(\'trucking\')">Trucking</button>'],
        sentences: [
          { text: 'The companies billed between divisions are kept in {lists}, which opens Manage Companies: fill in the form and use {co.save}, or {co.remove} beside a company to take it off.' },
          { text: '{tab.company-info} shows each division\'s billing, one part per division: Trucking, Dust Control, Dust Other Billing, EES Other, Quarry, Kiewit Pinetree and Kiewit Mansio.' },
        ],
      },
      reports: {
        summary: 'the Reports tab: Job Summary and Financials',
        claims: ['onclick="runJobSummaryReport()">Run Report</button>'],
        sentences: [
          { text: '{tab.reports} has {rpt.jobs} and {rpt.fin}: pick the dates, then {rpt.run}; the report can then be printed or saved as a PDF, and Financials also downloaded for Excel.' },
          { text: 'An amount another division does not show your level reads "Hidden at your level", and the totals add only the amounts shown.', uses: ['tab.reports'] },
        ],
      },
      finding_things: {
        summary: 'the layout of the Intercompany page',
        claims: [],
        sentences: [
          { text: 'The tab bar has {list:tab.dashboard,tab.company-info,tab.analytics,tab.reports}, and {lists} sits at its right end.', uses: ['can.view'] },
          { text: 'Every level that opens this page has the same tabs and buttons.', uses: ['can.view'] },
        ],
      },
    },
    tabTopic: { 'company-info': 'companies', reports: 'reports', dashboard: 'finding_things', analytics: 'finding_things' },
    limit: 'It describes the Intercompany page only. Do not describe any other division\'s screen from it.',
  },

  // ── Payroll ─────────────────────────────────────────────────────────────
  // payroll.html sends a coder (payroll level 2) to coding.html before it
  // draws anything, so everything on it is an approver's (payrollAccess
  // canApprove). Haul prices in the approve windows are payroll level 3,
  // admin and platform admin only (haulMoneyHidden).
  payroll: {
    page: 'payroll.html',
    name: 'Payroll',
    tabs: [
      ['pending', 'Pending Review', 'data-tab="pending" onclick="switchTab(\'pending\')">', 'payroll.approve'],
      ['approved', 'Approved', 'data-tab="approved" onclick="switchTab(\'approved\')">', 'payroll.approve'],
      ['reports', 'Reports', 'data-tab="reports" onclick="switchTab(\'reports\')">', 'payroll.approve'],
      ['auditlog', 'Audit Log', 'data-tab="auditlog" onclick="switchTab(\'auditlog\')">', 'payroll.approve'],
      ['analytics', 'Analytics', 'data-tab="analytics" onclick="switchTab(\'analytics\')">', 'payroll.approve'],
    ],
    controls: {
      approve_selected: { label: 'Approve Selected', tab: 'pending', need: 'payroll.approve', claim: 'onclick="bulkApprove()">Approve Selected</button>',
        gate: /if \(isPayrollCoder\) \{\s*window\.location\.replace\('coding\.html'\);/ },
      approve_all: { label: 'Approve All Submitted', tab: 'pending', need: 'payroll.approve', claim: 'onclick="approveAllSubmitted()">Approve All Submitted</button>',
        gate: /if \(isPayrollCoder\) \{\s*window\.location\.replace\('coding\.html'\);/ },
      approve_one: { label: 'Approve', tab: 'pending', need: 'payroll.approve', claim: 'onclick="approveOne(\'${e.id}\')">Approve</button>' },
      edit: { label: 'Edit', tab: 'pending', need: 'payroll.approve', claim: 'onclick="openEdit(\'${e.id}\')">Edit</button>' },
      unapprove: { label: 'Un-approve', tab: 'approved', need: 'payroll.approve', claim: 'title="Un-approve and put the entry back into Pending, removing any cost rows it injected">Un-approve</button>' },
      delete: { label: 'Delete', tab: 'pending', need: 'payroll.approve', claim: 'onclick="deleteEntry(\'${e.id}\')">Delete</button>' },
      inject: { label: 'Approve & Inject', tab: 'pending', need: 'payroll.approve', claim: 'onclick="splitSave()">Approve &amp; Inject</button>' },
      edit_split: { label: 'Edit Split', tab: 'approved', need: 'payroll.approve', claim: 'title="Edit the cost tracking split injected from this entry">Edit Split</button>' },
      refresh_rates: { label: 'Refresh Rates', tab: 'approved', need: 'payroll.approve', claim: 'onclick="refreshRates()">Refresh Rates</button>' },
      'rpt.employees': { label: 'Employees', tab: 'reports', need: 'payroll.approve', claim: 'onclick="setReportSubTab(\'employees\')"' },
      'rpt.projects': { label: 'Projects', tab: 'reports', need: 'payroll.approve', claim: 'onclick="setReportSubTab(\'projects\')"' },
      'rpt.overtime': { label: 'Overtime', tab: 'reports', need: 'payroll.approve', claim: 'onclick="setReportSubTab(\'overtime\')"' },
      'rpt.excel': { label: 'Export to Excel', tab: 'reports', need: 'payroll.approve', claim: 'onclick="exportReportExcel()"' },
      'rpt.print': { label: 'Print / Save PDF', tab: 'reports', need: 'payroll.approve', claim: 'onclick="printReport()">Print / Save PDF</button>' },
      'audit.csv': { label: 'Export CSV', tab: 'auditlog', need: 'payroll.approve', claim: 'onclick="exportAuditCsv()">Export CSV</button>' },
    },
    gates: { 'can.prices': 'cost' },
    topics: {
      review_queue: {
        summary: 'the review queue, and what happens to time once it is through',
        claims: ['Rates and equipment costs are copied onto cost tracking when time is approved.'],
        sentences: [
          { text: 'Submitted time waits on {tab.pending}. {approve_one} on a row approves it, or tick rows and use {approve_selected}; {approve_all} approves every submitted entry the filters show.' },
          { text: 'Approving is what puts the time into cost tracking: an entry that needs splitting across jobs or cost codes opens a window first, and {inject} saves the split and approves it.' },
          { text: '{edit} on a row changes the entry, and {delete} removes it.' },
          { text: 'Approved time is on {tab.approved}: {unapprove} puts an entry back into Pending and takes out the cost rows it made, {edit_split} changes an approved split, and {refresh_rates} copies today\'s rates onto the cost rows already made.' },
          { text: 'Haul prices in the approve windows take {level:can.prices}: below that each price box reads "Not shown at your level", and the server prices the haul as level 3 would.', uses: ['tab.pending'], unless: ['can.prices'] },
        ],
      },
      reports: {
        summary: 'the Reports, Analytics and Audit Log tabs',
        claims: ['This Cycle</button>'],
        sentences: [
          { text: '{tab.reports} groups the hours for the dates and filters chosen three ways, {rpt.employees}, {rpt.projects} and {rpt.overtime}; the week and payroll-cycle buttons above it set the dates.' },
          { text: '{rpt.excel} downloads a report as an Excel workbook, and {rpt.print} prints it.' },
          { text: '{tab.auditlog} lists every approval, change and delete, and {audit.csv} downloads it; {tab.analytics} charts the hours.' },
        ],
      },
      finding_things: {
        summary: 'the layout of the Payroll page',
        claims: [],
        sentences: [
          { text: 'The tabs are {list:tab.pending,tab.approved,tab.reports,tab.auditlog,tab.analytics}, with the filters above them.', uses: ['can.view'] },
          { text: 'Payroll coders do not use this page: they code their crew\'s days on the coding page, which Payroll sends them to.', uses: ['can.view'] },
        ],
      },
    },
    tabTopic: { pending: 'review_queue', approved: 'review_queue', reports: 'reports', auditlog: 'reports', analytics: 'reports' },
    limit: 'It describes the Payroll page only. Do not describe any other division\'s screen from it.',
  },

  // ── Timesheet (a person's own) ──────────────────────────────────────────
  timesheet: {
    page: 'timesheet.html',
    name: 'Timesheet',
    tabs: [],
    controls: {
      daily: { label: 'Daily', need: 'view', claim: 'onclick="setType(\'daily\')">Daily</button>' },
      time_off: { label: 'Time Off', need: 'view', claim: 'onclick="setType(\'time_off\')">Time Off</button>' },
      save: { label: 'Save Draft', need: 'view', claim: 'onclick="saveDraft()">Save Draft</button>' },
      submit: { label: 'Submit', need: 'view', claim: 'onclick="submitEntry()">Submit</button>' },
      delete_draft: { label: 'Delete Draft', need: 'view', claim: 'onclick="deleteDraft()">Delete Draft</button>' },
    },
    gates: {},
    topics: {
      daily_form: {
        summary: 'the daily form, its drafts and your recent entries',
        claims: ['<label for="f-start">Site Start Time</label>', '<label for="f-supervisor">Supervisor</label>', 'My Recent Entries'],
        sentences: [
          { text: 'A day\'s work is a {daily} entry: the date, the division and job, the site start and end times, any travel time, the lunch break and the supervisor.' },
          { text: '{save} keeps it to finish later, {submit} sends it to Payroll for approval, and {delete_draft} throws away a draft.' },
          { text: 'Your recent entries are listed under the form; a submitted entry is approved in Payroll, not here.', uses: ['submit'] },
        ],
      },
      time_off: {
        summary: 'the time off form',
        claims: ['<label for="f-off-hours">Hours</label>'],
        sentences: [
          { text: '{time_off} at the top of the form asks for time off: a full day, a half day or a date range, and the supervisor.' },
        ],
      },
    },
    tabTopic: {},
    limit: 'It describes the Timesheet page only. Do not describe any other screen from it.',
  },

  // ── Executive ───────────────────────────────────────────────────────────
  executive: {
    page: 'executive.html',
    name: 'Executive',
    tabs: [
      ['report', 'Report', 'class="exec-tab active" data-view="report" aria-current="page">Report</button>', 'view'],
      ['equipment', 'Equipment', 'class="exec-tab" data-view="equipment">Equipment</button>', 'view'],
      ['labor', 'Labor', 'class="exec-tab" data-view="labor">Labor</button>', 'view'],
    ],
    controls: {
      pdf: { label: 'Generate Report (PDF)', tab: 'report', need: 'view', claim: 'Generate Report (PDF)\n      </button>' },
      email: { label: 'Email Report', tab: 'report', need: 'view', claim: 'Email Report\n      </button>' },
    },
    gates: {},
    topics: {
      finding_things: {
        summary: 'the layout of the Executive page and its report',
        claims: [],
        sentences: [
          { text: 'The page has three views, {tab.report}, {tab.equipment} and {tab.labor}, chosen from the bar under the header.' },
          { text: '{pdf} asks which sections go in, then prints the report or saves it as a PDF, and {email} asks the same before sending it.' },
          { text: '{tab.equipment} and {tab.labor} show equipment and labor across the divisions.' },
        ],
      },
    },
    tabTopic: { report: 'finding_things', equipment: 'finding_things', labor: 'finding_things' },
    limit: 'It describes the Executive page only. Do not describe any other division\'s screen from it.',
  },

  // ── Scheduler ───────────────────────────────────────────────────────────
  // Every level that holds the Scheduler books crews and machines; a haul
  // sent from Trucking's board follows the haul rule (haulInReach: level 2
  // today and later, level 3 and admin any day; api/lib/dispatch-entries.js
  // reachOf 'call').
  scheduler: {
    page: 'scheduler.html',
    name: 'Scheduler',
    tabs: [
      ['job', 'By Job', 'data-view="job" id="tab-job">By Job</button>', 'view'],
      ['crew', 'By Crew', 'data-view="crew" id="tab-crew">By Crew</button>', 'view'],
      ['attention', 'Attention', 'data-view="attention" id="tab-attention">Attention</button>', 'view'],
      ['ai', 'AI Insights', 'data-view="ai" id="tab-ai">AI Insights</button>', 'view'],
    ],
    controls: {
      today: { label: 'Today', need: 'view', claim: '\'Jump back so today is the first column\')+\'">Today</button>' },
      day: { label: 'Day', need: 'view', claim: 'id="spanDay" title="One day at a time' },
      week: { label: 'Week', need: 'view', claim: 'id="spanWeek" title="Seven days, starting from the day shown">Week</button>' },
      pdf: { label: 'PDF', need: 'view', claim: 'title="Print or email the dispatch schedule as a PDF">\\ud83d\\udcc4 PDF</button>' },
      needs_crew: { label: 'Needs crew', tab: 'job', need: 'view', claim: 'title="Only show sub-codes that are behind or at risk">Needs crew</button>' },
      new_crew: { label: '＋ New crew', need: 'view', claim: 'onclick="newCrew()">＋ New crew</button>' },
      fill: { label: '⚡ Fill', tab: 'attention', need: 'view', claim: 'onclick="autoFill(' },
      staff: { label: 'Staff…', tab: 'attention', need: 'view', claim: '\')">Staff…</button>' },
      insights: { label: 'Generate insights', tab: 'ai', need: 'view', claim: '\'Regenerate insights\':\'Generate insights\'' },
    },
    gates: { 'can.haul': 'scheduler.haul:today', 'can.haul_earlier': 'scheduler.haul:earlier' },
    topics: {
      booking: {
        summary: 'the By Job and By Crew boards, and saved crews',
        claims: ['Copy the 7 days shown into the following week', 'Saved crews\\u2026'],
        sentences: [
          { text: '{tab.job} lists the jobs and their cost codes against the days, and {tab.crew} lists the people and machines; booking someone on either puts them on that job for that day.' },
          { text: '{today}, {day} and {week} move the board; {needs_crew} on By Job shows only the cost codes that are behind or at risk.', uses: ['tab.job'] },
          { text: 'A saved crew is a team booked in one go: {new_crew} builds one, from Saved crews in the More menu or the crew panel.' },
          { text: '{pdf} prints or emails the dispatch schedule.' },
        ],
      },
      hauls: {
        summary: 'hauls from Trucking on the board',
        claims: ['Your level changes hauls dated today or later.'],
        sentences: [
          { text: 'Hauls booked on Trucking\'s board show on this board too.', uses: ['can.view'] },
          { text: 'Your level moves and changes hauls on any day.', uses: ['can.haul', 'can.haul_earlier'] },
          { text: 'Changing hauls dated today or later takes {level:can.haul}; a haul on an earlier day takes {level:can.haul_earlier}.', uses: ['can.haul'], unless: ['can.haul_earlier'] },
          { text: 'The hauls show at every level; changing them takes {level:can.haul} for today and later days, and {level:can.haul_earlier} for an earlier day. Crew and machine bookings of the board\'s own change at any level.', uses: ['can.view'], unless: ['can.haul'] },
        ],
      },
      attention: {
        summary: 'the Attention and AI Insights tabs',
        claims: [],
        sentences: [
          { text: '{tab.attention} lists the jobs short of crew and the crew left idle for the days shown: {fill} puts idle crew on a job for the rest of the week, and {staff} opens the job to book it by hand.' },
          { text: '{tab.ai} reviews conflicts, work running behind and capacity across all jobs when you use {insights}.' },
        ],
      },
      finding_things: {
        summary: 'the layout of the Scheduler page',
        claims: [],
        sentences: [
          { text: 'The tabs in the header are {list:tab.job,tab.crew,tab.attention,tab.ai}; the toolbar under them changes with the tab.', uses: ['can.view'] },
        ],
      },
    },
    tabTopic: { job: 'booking', crew: 'booking', attention: 'attention', ai: 'attention' },
    limit: 'It describes the Scheduler page only. Do not describe any other division\'s screen from it.',
  },

  // ── Fuel (a person's own fill-ups) ──────────────────────────────────────
  fuel: {
    page: 'fuel.html',
    name: 'Fuel',
    tabs: [],
    controls: {
      save: { label: 'Save Draft', need: 'view', claim: 'id="btn-save"   onclick="saveDraft()">Save Draft</button>' },
      submit: { label: 'Submit', need: 'view', claim: 'id="btn-submit" onclick="submitEntry()">Submit</button>' },
      delete_draft: { label: 'Delete Draft', need: 'view', claim: 'onclick="deleteDraft()">Delete Draft</button>' },
    },
    gates: {},
    topics: {
      fill_ups: {
        summary: 'the fill-up form and its drafts',
        claims: ['<label for="f-tank-number">Tank Number</label>'],
        sentences: [
          { text: 'Each fill-up is one form: fill it in, then {save} to finish it later or {submit} to send it to Fuel Admin; {delete_draft} throws away a draft.' },
          { text: 'A submitted fill-up is approved on the Fuel Admin page, not here.', uses: ['submit'] },
        ],
      },
    },
    tabTopic: {},
    limit: 'It describes the Fuel page only. Do not describe any other screen from it.',
  },

  // ── Fuel Admin ──────────────────────────────────────────────────────────
  // fuel-admin.html lets in whoever holds the grant (hasFuelAdmin), with
  // the same controls for all of them.
  fuel_admin: {
    page: 'fuel-admin.html',
    name: 'Fuel Admin',
    tabs: [
      ['pending', 'Pending Review', 'data-tab="pending" onclick="switchTab(\'pending\')">', 'fuel_admin'],
      ['approved', 'Approved', 'data-tab="approved" onclick="switchTab(\'approved\')">', 'fuel_admin'],
      ['balancing', 'Balancing', 'data-tab="balancing" onclick="switchTab(\'balancing\')">', 'fuel_admin'],
      ['reports', 'Reports', 'data-tab="reports" onclick="switchTab(\'reports\')">', 'fuel_admin'],
      ['vehicles', 'Vehicles', 'data-tab="vehicles" onclick="switchTab(\'vehicles\')">', 'fuel_admin'],
      ['import', 'Import', 'data-tab="import" onclick="switchTab(\'import\')">', 'fuel_admin'],
      ['auditlog', 'Audit Log', 'data-tab="auditlog" onclick="switchTab(\'auditlog\')">', 'fuel_admin'],
    ],
    controls: {
      approve_selected: { label: 'Approve Selected', tab: 'pending', need: 'fuel_admin', claim: 'onclick="bulkApprove()">Approve Selected</button>',
        gate: /const hasFuelAdmin {5}= isPlatformAdmin \|\| allowedDivisions\.includes\('fuel_admin'\);/ },
      approve_all: { label: 'Approve All Submitted', tab: 'pending', need: 'fuel_admin', claim: 'onclick="approveAllSubmitted()">Approve All Submitted</button>' },
      approve_one: { label: 'Approve', tab: 'pending', need: 'fuel_admin', claim: 'onclick="approveOne(\'${escJsAttr(e.id)}\')">Approve</button>' },
      unapprove: { label: 'Un-approve', tab: 'approved', need: 'fuel_admin', claim: 'onclick="unapproveOne(\'${escJsAttr(e.id)}\')">Un-approve</button>' },
      edit: { label: 'Edit', tab: 'pending', need: 'fuel_admin', claim: 'onclick="openEdit(\'${escJsAttr(e.id)}\')">Edit</button>' },
      delete: { label: 'Delete', tab: 'pending', need: 'fuel_admin', claim: 'onclick="deleteEntry(\'${escJsAttr(e.id)}\')">Delete</button>' },
      mark_balanced: { label: 'Mark Balanced', tab: 'balancing', need: 'fuel_admin', claim: 'onclick="bulkBalance(\'balanced\')">Mark Balanced</button>' },
      flag_issue: { label: 'Flag Issue', tab: 'balancing', need: 'fuel_admin', claim: 'onclick="bulkBalance(\'issue\')">Flag Issue</button>' },
      match: { label: 'Match', tab: 'balancing', need: 'fuel_admin', claim: 'onclick="runStatementMatch()">Match</button>' },
      add_vehicle: { label: 'Add Vehicle', tab: 'vehicles', need: 'fuel_admin', claim: 'onclick="saveVehicle()">Add Vehicle</button>' },
      export: { label: 'Export CSV', need: 'fuel_admin', claim: 'onclick="exportCsv()">Export CSV</button>' },
    },
    gates: {},
    topics: {
      review_queue: {
        summary: 'the review queue for fill-ups',
        claims: [],
        sentences: [
          { text: 'Submitted fill-ups wait on {tab.pending}: {approve_one} on a row approves it, or tick rows and use {approve_selected}; {approve_all} approves every submitted one the filters show.' },
          { text: '{edit} on a row changes the fill-up, and {delete} removes it.' },
          { text: 'Approved fill-ups are on {tab.approved}, where {unapprove} sends one back to Pending.' },
          { text: '{export} downloads the rows the table shows.' },
        ],
      },
      balancing: {
        summary: 'balancing fill-ups against the fuel account statement',
        claims: ['Match a Fuel Account Statement'],
        sentences: [
          { text: 'On {tab.balancing}, tick fill-ups and use {mark_balanced} once they agree with the fuel account, or {flag_issue} where they do not.' },
          { text: 'Load the fuel account\'s statement into Match a Fuel Account Statement and use {match} to line its rows up with the fill-ups.' },
        ],
      },
      vehicles_and_import: {
        summary: 'the Vehicles, Import, Reports and Audit Log tabs',
        claims: [],
        sentences: [
          { text: '{tab.vehicles} is the fleet list: fill in the form and use {add_vehicle}.' },
          { text: '{tab.import} brings fill-ups in from a file, {tab.reports} totals them for a period, and {tab.auditlog} lists every change.' },
        ],
      },
      finding_things: {
        summary: 'the layout of the Fuel Admin page',
        claims: [],
        sentences: [
          { text: 'The tabs are {list:tab.pending,tab.approved,tab.balancing,tab.reports,tab.vehicles,tab.import,tab.auditlog}, with the filters above them.', uses: ['can.view'] },
          { text: 'Everyone who opens Fuel Admin has the same tabs and buttons.', uses: ['can.view'] },
        ],
      },
    },
    tabTopic: { pending: 'review_queue', approved: 'review_queue', balancing: 'balancing', vehicles: 'vehicles_and_import', import: 'vehicles_and_import',
      reports: 'vehicles_and_import', auditlog: 'vehicles_and_import' },
    limit: 'It describes the Fuel Admin page only. Do not describe any other division\'s screen from it.',
  },

  // ── Driver (a driver's own day) ─────────────────────────────────────────
  driver: {
    page: 'driver.html',
    name: 'Driver',
    tabs: [],
    controls: {
      prev: { label: 'previous day', need: 'view', claim: 'onclick="step(-1)" aria-label="Previous day"' },
      next: { label: 'next day', need: 'view', claim: 'onclick="step(1)" aria-label="Next day"' },
    },
    gates: {},
    topics: {
      my_day: {
        summary: 'the hauls assigned to this driver, day by day',
        claims: ['Tap for today'],
        sentences: [
          { text: 'The page shows the hauls the dispatcher has given you for one day; the arrows either side of the date step to the {prev} or the {next}, and tapping the date goes back to today.' },
          { text: 'Hauls are booked and changed on Trucking\'s board, not here.', uses: ['prev'] },
        ],
      },
    },
    tabTopic: {},
    limit: 'It describes the Driver page only. Do not describe any other screen from it.',
  },

  // ── Quarry Sales (a scale-house login's own loads) ──────────────────────
  quarry_sales: {
    page: 'quarry-sales.html',
    name: 'Quarry Sales',
    tabs: [],
    controls: {
      save: { label: 'Save Draft', need: 'view', claim: 'onclick="saveDraft()">Save Draft</button>' },
      submit: { label: 'Submit', need: 'view', claim: 'onclick="submitEntry()">Submit</button>' },
      delete_draft: { label: 'Delete Draft', need: 'view', claim: 'onclick="deleteDraft()">Delete Draft</button>' },
      // Shown only to a login that also holds Quarry (canSeeCompany).
      everyone: { label: 'Everyone\'s', need: 'div:quarry', claim: 'onclick="setWho(false)" aria-pressed="false">Everyone\'s</button>',
        gate: /const canSeeCompany {4}= isPlatformAdmin \|\| allowedDivisions\.includes\('quarry'\);[\s\S]{0,25000}wrap\.hidden = !canSeeCompany;/ },
    },
    gates: {},
    topics: {
      loads: {
        summary: 'the load form, its drafts and your recent sales',
        claims: ['My Recent Sales'],
        sentences: [
          { text: 'Each load sold is one form: fill it in, then {save} to finish it later or {submit} to send it; {delete_draft} throws away a draft.' },
          { text: 'My Recent Sales under the form lists the loads you recorded.', uses: ['submit'] },
          { text: 'Its {everyone} button shows the loads everyone recorded, beside Mine.' },
        ],
      },
    },
    tabTopic: {},
    limit: 'It describes the Quarry Sales page only. Do not describe any other screen from it.',
  },

  // ── Safety Center ───────────────────────────────────────────────────────
  // Two sides by level (api/lib/safety.js safetyCapabilities): the crew
  // opens and signs; a supervisor (level 3 or admin in the Safety Center)
  // also posts, archives, and opens the three report tabs, which the page
  // draws only for canManage.
  safety: {
    page: 'safety.html',
    name: 'the Safety Center',
    tabs: [
      ['docs', 'Documents', 'id="tabDocs" onclick="switchTab(\'docs\')">Documents</button>', 'view'],
      ['report', 'Sign-Off Report', 'id="tabReport" style="display:none" onclick="switchTab(\'report\')">Sign-Off Report</button>', 'safety.manage'],
      ['rate', 'Sign Rate', 'id="tabRate" style="display:none" onclick="switchTab(\'rate\')">', 'safety.manage'],
      ['hours', 'Safety Hours', 'id="tabHours" style="display:none" onclick="switchTab(\'hours\')">', 'safety.manage'],
    ],
    controls: {
      sign: { label: 'Sign & submit', tab: 'docs', need: 'view', claim: 'onclick="submitSignature()" disabled>Sign &amp; submit</button>' },
      post: { label: 'Post document', tab: 'docs', need: 'safety.manage', claim: 'id="upBtn" onclick="uploadDocument()">Post document</button>',
        gate: /if \(canManage\) \{\n\s*if \(!state\.storageConfigured\) \{[\s\S]{0,400}html \+= uploadFormHTML\(\);/ },
      archive: { label: 'Archive', tab: 'docs', need: 'safety.manage', claim: '${d.archivedAt ? \'Restore\' : \'Archive\'}',
        gate: /const manage = canManage \? `\n\s*<div[^\n]*\n\s*<button class="btn btn-ghost" data-act="archive"/ },
      'rpt.csv': { label: 'Export CSV', tab: 'report', need: 'safety.manage', claim: 'onclick="exportReportCsv()">Export CSV</button>' },
      'rate.xlsx': { label: 'Download Excel', tab: 'rate', need: 'safety.manage', claim: 'onclick="downloadRateXlsx()">Download Excel</button>' },
      'hours.csv': { label: 'Export CSV', tab: 'hours', need: 'safety.manage', claim: 'onclick="exportHoursCsv()">Export CSV</button>' },
    },
    gates: {},
    topics: {
      documents: {
        summary: 'the week\'s safety documents, and signing them',
        claims: ['Signature needed'],
        sentences: [
          { text: 'The week\'s safety forms are on {tab.docs}; one marked "Signature needed" is yours to read and sign.' },
          { text: 'Open the form, read it, sign in the box and use {sign}; your signature is kept with the statement you agreed to.' },
          { text: 'To post this week\'s form, fill in its title and week, choose the PDF and use {post}; it is filed to the Monday of the week you pick.' },
          { text: '{archive} on a form takes it off the list, and the same button restores it.' },
          { text: 'Posting and archiving forms take {level:post}.', uses: ['tab.docs'], unless: ['post'] },
        ],
      },
      reports: {
        summary: 'the supervisor\'s Sign-Off Report, Sign Rate and Safety Hours tabs',
        claims: [],
        sentences: [
          { text: '{tab.report} lists who has signed each form and who has not, and {rpt.csv} downloads it.' },
          { text: '{tab.rate} shows each employee\'s sign rate across the forms, and {rate.xlsx} downloads it.' },
          { text: '{tab.hours} totals the safety time the crew filed on the Timesheet once Payroll approves it, and {hours.csv} downloads it.' },
        ],
      },
    },
    tabTopic: { docs: 'documents', report: 'reports', rate: 'reports', hours: 'reports' },
    limit: 'It describes the Safety Center page only. Do not describe any other screen from it.',
  },
};

module.exports = { PAGES };
