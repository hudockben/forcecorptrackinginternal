'use strict';

// Every report that can be emailed, and what it takes to send one.
//
// REPORT_TYPES is the Email Report button's list: which division a sender
// needs access to, and the report's name. api/email/send-report.js refuses
// anything not in it.
//
// SCHEDULABLE is the subset Manage Users → Auto Reports can send on its own,
// with what the runner needs to build one without anybody at the keyboard:
// which page builds it, whether it is one job's report (and so one email per
// job) or the division's, and which settings the editor offers. Each entry's
// type is registered by its page in window.dwAutoReport (auto-report.js) —
// the page builds the report with the same function the button calls, which
// is the whole point: the 6:30 email is the report somebody would have sent.

const REPORT_TYPES = {
  executive:            { division: 'executive', label: 'Executive Report'                 },
  turf_daily_pm:        { division: 'turf',      label: 'Daily PM Report'                  },
  turf_daily_summary:   { division: 'turf',      label: 'Daily Summary Report'             },
  turf_bid_items:       { division: 'turf',      label: 'Bid Line Items vs Actuals — Turf' },
  turf_job_summary:     { division: 'turf',      label: 'Job Summary — Turf'               },
  turf_construction_schedule: { division: 'turf', label: 'Construction Schedule'           },
  paving_daily_pm:      { division: 'paving',    label: 'Daily PM Report'                    },
  paving_daily_summary: { division: 'paving',    label: 'Daily Summary Report'               },
  paving_bid_items:     { division: 'paving',    label: 'Bid Line Items vs Actuals — Paving' },
  paving_job_summary:   { division: 'paving',    label: 'Job Summary — Paving'                },
  kiewit_daily_pm:      { division: 'kiewit',    label: 'Daily PM Report'                            },
  kiewit_daily_summary: { division: 'kiewit',    label: 'Daily Summary Report'                       },
  kiewit_bid_items:     { division: 'kiewit',    label: 'Bid Line Items vs Actuals — Kiewit Pinetree' },
  kiewit_job_summary:   { division: 'kiewit',    label: 'Job Summary — Kiewit Pinetree'               },
  kiewit_construction_schedule: { division: 'kiewit', label: 'Construction Schedule'                  },
  mansio_daily_pm:      { division: 'mansio',    label: 'Daily PM Report'                            },
  mansio_daily_summary: { division: 'mansio',    label: 'Daily Summary Report'                       },
  mansio_bid_items:     { division: 'mansio',    label: 'Bid Line Items vs Actuals — Kiewit Mansio'  },
  mansio_job_summary:   { division: 'mansio',    label: 'Job Summary — Kiewit Mansio'                },
  mansio_construction_schedule: { division: 'mansio', label: 'Construction Schedule'                  },
  // Analytics → Custom Reporting: whatever report the user built and named,
  // emailed from the builder — and, customer-safe only, on a timetable (see
  // SCHEDULE_DEFS: each page registers a builder that runs the saved recipe
  // through the same engine the builder's Email button uses).
  turf_custom_report:   { division: 'turf',      label: 'Custom Report — Turf'                       },
  paving_custom_report: { division: 'paving',    label: 'Custom Report — Paving'                     },
  kiewit_custom_report: { division: 'kiewit',    label: 'Custom Report — Kiewit Pinetree'            },
  mansio_custom_report: { division: 'mansio',    label: 'Custom Report — Kiewit Mansio'              },
  quarry_breakeven:     { division: 'quarry',    label: 'Quarry Break-Even Analysis'          },
  dust_tracking_summary:{ division: 'dust',      label: 'Material Tracking Report'            },
  dust_other_billing_summary: { division: 'dust', label: 'Other Billing Report'               },
  scheduler_dispatch:   { division: 'scheduler', label: 'Crew Dispatch Schedule'              },
  trucking_dispatch:    { division: 'trucking',  label: 'Trucking Dispatch Schedule'          },
  // The Scheduler tab's second board. Same division — it is the trucking
  // office's own labor board — so the same access check applies.
  trucking_labor_dispatch: { division: 'trucking', label: 'Labor Dispatch Schedule'           },
  // The CRM lives in the Turf tab, so Turf access is what gates its reports.
  // The scheduled copy goes out from api/cron/crm-next-steps-email.js.
  crm_next_steps:       { division: 'turf',      label: 'Next Steps Due — CRM'                },
  // Payroll's Reports tab. There is no Email button on that page; these exist
  // for Auto Reports, which builds them from the tab's Print / Save PDF.
  payroll_hours:        { division: 'payroll',   label: 'Payroll Hours Report'                },
  payroll_projects:     { division: 'payroll',   label: 'Project Overtime Report'             },
  payroll_overtime:     { division: 'payroll',   label: 'Weekly Overtime Report'              },
  // The Safety Center's Sign-Off Report tab. No Email button there either;
  // Auto Reports builds it from the tab's Print all / PDF.
  safety_signoff:       { division: 'safety',    label: 'Safety Sign-Off Report'              },
};

// The divisions Auto Reports groups its schedules under, in the order the
// tab lists them, and the page that builds each one's reports.
const DIVISIONS = [
  { key: 'turf',      name: 'Turf Management', page: 'tracker.html'         },
  { key: 'paving',    name: 'Paving',          page: 'paving.html'          },
  { key: 'kiewit',    name: 'Kiewit Pinetree', page: 'kiewit-pinetree.html' },
  { key: 'mansio',    name: 'Kiewit Mansio',   page: 'kiewit-mansio.html'   },
  { key: 'dust',      name: 'Dust Control',    page: 'dust.html'            },
  { key: 'quarry',    name: 'Quarry',          page: 'quarry.html'          },
  { key: 'trucking',  name: 'Trucking',        page: 'trucking.html'        },
  { key: 'scheduler', name: 'Scheduler',       page: 'scheduler.html'       },
  { key: 'executive', name: 'Executive',       page: 'executive.html'       },
  { key: 'payroll',   name: 'Payroll',         page: 'payroll.html'         },
  { key: 'safety',    name: 'Safety Center',   page: 'safety.html'          },
];

// The ranges payroll's Reports tab offers, by the names of its own buttons.
// The page works the dates out itself (rangeFor in payroll.html), because a
// pay cycle is a fortnight counted from that page's anchor Sunday, and a copy
// of that arithmetic here would be one more thing to drift.
const PAY_RANGES = {
  last_week:          'Last week (Mon–Sun)',
  current_week:       'This week so far',
  last_and_this_week: 'Last week + this week',
  last_biweekly:      'Last pay cycle',
  current_biweekly:   'This pay cycle so far',
};

// scope:
//   'job'        — one job's report. The schedule names a job, or '*' for
//                  every job marked In Progress, one email each.
//   'job_or_all' — a job, or (no job) every job's activity in one report.
//   'division'   — the division's report; nothing to pick.
// period: the default stretch of days the report covers (see PERIODS in
//         report-schedule-time.js); the editor offers the rest.
// periods: the only PERIODS it offers, where some of them make no sense for
//         the report; periodHint, a line under the choice saying how it reads.
// sections: the parts of a division report a schedule may pick, as the
//         page's own Email checklist offers them. None picked is all of it.
// wholeFor: section keys the report had before, whose figures every section
//         now carries: a schedule saved with one of them is sent the whole
//         report (and the page says so of one that picked only others).
// day:    the default day a dispatch sheet is for — today, tomorrow or the
//         next workday.
// year:   offers "this year" or "all years": true starts on this year,
//         'all' on all years — for a schedule saved without one, too.
// payRange: the default PAY_RANGES entry a payroll report covers.
// customReport: a saved Custom Reporting report (scope 'custom'). Which one
//         is the schedule's custom_report_id; which jobs, its jobs_mode
//         (JOBS_MODES). No period: the dates are the definition's own preset,
//         worked out on the day it is sent. Set up and edited in Analytics →
//         Custom Reporting (api/custom-report-schedules.js), never in the
//         Auto Reports editor, and only ever sent customer-safe.
const JOB_REPORTS = (div, label) => ({
  [`${div}_daily_pm`]:      { name: 'Daily PM Report', scope: 'job',
    blurb: 'The day\'s field plan for a job: pace, required pace and status on every bid item.' },
  [`${div}_daily_summary`]: { name: 'Daily Summary', scope: 'job_or_all', period: 'prev_workday',
    blurb: 'Production, hours and cost booked over the period, job by job.' },
  [`${div}_bid_items`]:     { name: 'Bid Line Items vs Actuals', scope: 'job',
    blurb: `Every bid line against what has been booked to it — ${label}.` },
  [`${div}_job_summary`]:   { name: 'Job Summary', scope: 'job',
    blurb: 'Contract, budget, cost and schedule for a job on one page.' },
});

// The Executive Report's sections — the Turf and Paving Home tabs' tiers, a
// row a division under each — in the order it reads them (EXEC_TIERS in
// executive-tiers.js, where each is #tier-<key>).
const EXEC_SECTIONS = [
  { key: 'completed',        name: 'Completed'        },
  { key: 'in_progress',      name: 'In Progress'      },
  { key: 'awarded',          name: 'Awarded'          },
  { key: 'cost_booked',      name: 'Cost Booked'      },
  { key: 'invoiced_vs_cost', name: 'Invoiced vs Cost' },
];
// Its sections before it was tiers were divisions. Turf, Paving and Kiewit
// are a row in every tier now: a schedule that picked any of them is sent
// the whole report. Quarry, Dust Control, Trucking, Intercompany Billing,
// Payroll and Safety Sign-Off are not on it any more.
const EXEC_WHOLE_FOR = ['turf', 'paving', 'kiewit'];

// A saved custom report, as Auto Reports lists it.
const CUSTOM_REPORT = {
  name: 'Custom Report', scope: 'custom', customReport: true,
  blurb: 'A report saved in Analytics → Custom Reporting, built from its saved recipe and sent customer-safe.',
};

// Which jobs a scheduled custom report covers:
//   'saved'           the report's own saved jobs, one email (a saved-jobs report)
//   'each'            one email per job: every In Progress job, or the jobs
//                     picked on the schedule (a template)
//   'all_in_progress' every In Progress job in one report (a template)
const JOBS_MODES = ['saved', 'each', 'all_in_progress'];

const SCHEDULE_DEFS = {
  ...JOB_REPORTS('turf', 'Turf'),
  turf_construction_schedule:   { name: 'Construction Schedule', scope: 'job',
    blurb: 'The job\'s construction schedule and Gantt chart, as built in its tab.' },
  ...JOB_REPORTS('paving', 'Paving'),
  ...JOB_REPORTS('kiewit', 'Kiewit Pinetree'),
  kiewit_construction_schedule: { name: 'Construction Schedule', scope: 'job',
    blurb: 'The job\'s construction schedule and Gantt chart, as built in its tab.' },
  ...JOB_REPORTS('mansio', 'Kiewit Mansio'),
  mansio_construction_schedule: { name: 'Construction Schedule', scope: 'job',
    blurb: 'The job\'s construction schedule and Gantt chart, as built in its tab.' },
  dust_tracking_summary:  { name: 'Dust Control Tracking Report', scope: 'division', period: 'prev_week',
    blurb: 'Every dust entry over the period, all customers, with hours, gallons and totals.' },
  quarry_breakeven:       { name: 'Quarry Break-Even Analysis', scope: 'division', year: true,
    blurb: 'Break-even by month and pit, from sales, crushing, fixed costs and royalty.' },
  trucking_dispatch:      { name: 'Trucking Dispatch', scope: 'division', day: 'next_workday',
    blurb: 'The Trucking board for one day — who is hauling what, where.' },
  trucking_labor_dispatch:{ name: 'Labor Dispatch', scope: 'division', day: 'next_workday',
    blurb: 'The Labor board for one day.' },
  scheduler_dispatch:     { name: 'Crew Dispatch', scope: 'division', day: 'next_workday',
    blurb: 'The Scheduler board for one day, by job.' },
  executive:              { name: 'Executive Report', scope: 'division', sections: EXEC_SECTIONS,
    wholeFor: EXEC_WHOLE_FOR, year: 'all',
    blurb: 'The cross-division roll-up: Completed, In Progress, Awarded, Cost Booked and Invoiced vs Cost, a row a division — every section, or the ones you pick.' },
  payroll_hours:          { name: 'Payroll Hours Report', scope: 'division', payRange: 'last_week',
    blurb: 'Every employee: hours worked, regular and overtime, prevailing, time off, pending against approved.' },
  payroll_projects:       { name: 'Project Overtime Report', scope: 'division', payRange: 'last_week',
    blurb: 'Hours and overtime by job, the crew capacity board, and each job\'s crew.' },
  payroll_overtime:       { name: 'Weekly Overtime', scope: 'division',
    blurb: 'The week in progress so far: each man\'s hours against 40, who is in overtime and who is close, and who is on pace to pass 40 by Friday — with the day and half-day it happens. Best sent midweek.' },
  // Forms are filed under their week's Monday, and the tab's From week / To
  // week take whole weeks — so a period is the weeks its days fall in, which
  // leaves nothing a day-sized period would add.
  safety_signoff:         { name: 'Sign-Off Report', scope: 'division', period: 'prev_week',
    periods: ['prev_week', 'week_to_date', 'month_to_date', 'prev_month'],
    periodHint: 'Forms are filed by week — it takes every week these days fall in',
    blurb: 'Every safety form posted for those weeks: who signed it and when, with their drawn signature, and who still has not.' },
  turf_custom_report:     { ...CUSTOM_REPORT },
  paving_custom_report:   { ...CUSTOM_REPORT },
  kiewit_custom_report:   { ...CUSTOM_REPORT },
  mansio_custom_report:   { ...CUSTOM_REPORT },
};

// Each schedulable report with its division, label and page filled in from
// the two lists above, so a report can only be scheduled under the division
// its Email button checks.
const SCHEDULABLE = {};
for (const [type, def] of Object.entries(SCHEDULE_DEFS)) {
  const rt  = REPORT_TYPES[type];
  const div = rt && DIVISIONS.find(d => d.key === rt.division);
  if (!rt || !div) throw new Error(`report-catalog: ${type} has no division page`);
  if (def.periods && !def.periods.includes(def.period)) throw new Error(`report-catalog: ${type}'s default period is not one it offers`);
  SCHEDULABLE[type] = { ...def, type, division: rt.division, label: rt.label, page: div.page };
}

/**
 * May this account schedule — or have sent as it — reports from `division`?
 *
 * Holding the division is the rule everywhere but payroll. There, a coder
 * (payroll level2) holds the division so he can reach the timesheet endpoint,
 * but the payroll page sends him to coding.html and the server will not give
 * him the company's hours; a schedule running as him would only ever fail.
 * So payroll takes an approver, the same line payrollAccess draws.
 *
 * The Safety Center is the same shape: crew hold the division to sign, but
 * only a supervisor may read the sign-off report (safetyCapabilities).
 *
 * The Scheduler and the Executive Division (auth.js MAP_ONLY_DIVISIONS) are
 * held as their pages let in (mapOnlyHeld): an older account with no role map
 * is turned away there, so it has no such report to send, and a schedule run
 * as it opens a page that sends it back.
 */
function mayUseDivision(payload, division) {
  const { hasDivisionAccess, mapOnlyHeld, payrollAccess } = require('./auth');
  const held = division === 'scheduler' || division === 'executive' ? mapOnlyHeld(payload, division) : hasDivisionAccess(payload, division);
  if (!held) return false;
  if (division === 'payroll') return payrollAccess(payload).canApprove;
  if (division === 'safety') return require('./safety').safetyCapabilities(payload).canManage;
  return true;
}

/**
 * The sections a schedule asked for, as the report's own keys in the
 * report's own order; null for the whole report. Keys the report does not
 * have are dropped, so `unknown` says whether any were.
 */
function pickSections(def, raw) {
  if (!def || !Array.isArray(def.sections) || !Array.isArray(raw) || !raw.length) return { sections: null, unknown: false };
  const want = new Set(raw.map(String));
  const sections = def.sections.map(x => x.key).filter(k => want.has(k));
  return { sections: sections.length ? sections : null, unknown: sections.length < want.size };
}

/**
 * The year a report with a year choice is sent for: the schedule's own
 * ('current' or 'all'), else the report's default — 'all' where its `year`
 * says so, else this year.
 */
function yearChoice(def, saved) {
  if (saved === 'current' || saved === 'all') return saved;
  return def && def.year === 'all' ? 'all' : 'current';
}

/** The PERIODS a report offers: its own short list, or all of them. */
function periodsFor(def, all) {
  const keys = Object.keys(all || {});
  return def && Array.isArray(def.periods) ? def.periods.filter(k => keys.includes(k)) : keys;
}

/** Is `type` a scheduled custom report (managed in Custom Reporting)? */
function isCustomType(type) {
  const def = Object.prototype.hasOwnProperty.call(SCHEDULABLE, type) ? SCHEDULABLE[type] : null;
  return Boolean(def && def.customReport);
}

/** The custom-report schedule type for a division, or null. */
function customTypeFor(division) {
  const type = `${division}_custom_report`;
  return isCustomType(type) ? type : null;
}

module.exports = {
  REPORT_TYPES, DIVISIONS, SCHEDULABLE, PAY_RANGES, JOBS_MODES,
  mayUseDivision, periodsFor, pickSections, yearChoice, isCustomType, customTypeFor,
};
