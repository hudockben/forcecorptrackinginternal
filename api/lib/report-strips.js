'use strict';

// What an emailed report built by a sales tab may no longer carry, taken out
// on the server: by api/email/send-report.js for the Email button, and by
// api/lib/report-schedule-runner.js for a scheduled send, before either is
// delivered (and so before its PDF is made). Pages stay open for days, so an
// email can come from a tab built before the line it carries was left out;
// and a schedule's build is the page's, run as the schedule's login. Each
// strip acts on its own report types only and only ever removes lines.

/**
 * A Turf Construction Schedule emailed from a sales tab opened before its
 * PM's line was left out.
 *
 * Where a login is not sent a schedule's project manager (the sales level in
 * Turf), the emailed report leaves the PM's line out, label and all
 * (tracker.html _csBuildEmailReportHtml). Pages stay open for days, and a
 * Turf page opened before that still builds the line, one of two ways:
 *
 *   - "Not shown at your level" in grey: a page opened since the PM was held
 *     back from sales (2026-12-22). That cell, exactly as that page builds
 *     it, is taken out of every turf_construction_schedule email. No page
 *     builds it for a level that sees the PM.
 *   - The PM as that page holds it: a dash (its read came without the PM), a
 *     name it read before then, or one typed into its PM box: a page opened
 *     before then. That cell is the one a level that sees the PM sends, so it
 *     is taken out only when the sender is a sales login in Turf now, whose
 *     email from this build has no PM line at all.
 *
 * Every time it is there: the header is printed above the timeline and again
 * above the Gantt. The page escapes every word it prints (no "<"), so no
 * name or note can make or stretch either cell. Nothing else in the email, no
 * other report, and nothing a level that sees the PM sends, is touched.
 * Kiewit's schedules have no sales level and never left the PM out.
 */
const PM_CELL_OPEN = '<td style="padding:0 22px 0 0;vertical-align:top">'
  + '<div style="font-size:8px;text-transform:uppercase;letter-spacing:.05em;color:#888;font-weight:700">Project Manager</div>';
const OLD_HIDDEN_PM_CELL = PM_CELL_OPEN + '<div style="font-size:11px;color:#888;font-weight:400">Not shown at your level</div></td>';
const reText = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SHOWN_PM_CELL = new RegExp(reText(PM_CELL_OPEN + '<div style="font-size:11px;color:#111;font-weight:600">') + '[^<]*' + reText('</div></td>'), 'g');
function withoutHiddenSchedulePm(reportType, html, senderIsSales) {
  if (reportType !== 'turf_construction_schedule' || typeof html !== 'string') return html;
  const out = html.split(OLD_HIDDEN_PM_CELL).join('');
  return senderIsSales() ? out.replace(SHOWN_PM_CELL, '') : out;
}


/**
 * A Turf or Paving Daily PM Report emailed by a sales login: no Crew line
 * and no Equipment line.
 *
 * The sales level in Turf and in Paving is not sent who worked or which
 * machines (api/daily-rows.js), and each page's emailed Daily PM Report
 * leaves both lines out for it, label and all (tracker.html and paving.html
 * printDailyPMReport, returnHtml; Paving's since the owner's "Use
 * recommendations" of 2026-12-25). The page on screen and the print window
 * still say "Not shown at your level" there. A page opened before this
 * still builds the lines, one of two ways:
 *
 *   - "Not shown at your level": a page opened since the crew was held back
 *     from sales (2026-12-22). That line, as the page builds it, is taken
 *     out of every turf_daily_pm and paving_daily_pm email: no page builds
 *     it for a level that is sent the crew.
 *   - Names, or a dash: a page opened before then (its rows read with who
 *     worked), or one whose read came without them. Those lines are the
 *     ones a level that sees the crew sends, so they are taken out only when
 *     the sender is a sales login in that report's division (Turf or
 *     Paving) now.
 *
 * Each line is the page's own markup, once per bid item (the same on both
 * pages): a flex row, its 9px label "Crew" or "Equipment", then the value,
 * which the page escapes (no "<"), so no name can make or stretch a line.
 * The line break and indent before the row go with it, which leaves the
 * email exactly as a page that leaves the lines out builds it. Nothing else
 * in the email, no other report (Kiewit's Daily PM Report included: it has
 * no sales level), and nothing a level that sees the crew sends, is touched.
 */
const HIDDEN_WORDS = 'Not shown at your level';
const PM_CREW_LINE = /(?:\n[ \t]*)?<div style="display:flex;gap:8px">\s*<span style="font-size:9px;color:#777;text-transform:uppercase;min-width:58px">(?:Crew|Equipment)<\/span>\s*<span style="font-size:10px">([^<]*)<\/span>\s*<\/div>/g;
function withoutDailyPmCrew(reportType, html, senderIsSales) {
  if ((reportType !== 'turf_daily_pm' && reportType !== 'paving_daily_pm') || typeof html !== 'string') return html;
  let sales = null;
  return html.replace(PM_CREW_LINE, (line, value) => {
    if (value === HIDDEN_WORDS) return '';
    if (sales === null) sales = Boolean(senderIsSales());
    return sales ? '' : line;
  });
}

/**
 * The "AI Scheduling Insights" box of a Turf or Paving Daily PM Report
 * emailed by a login that is sales in that division now.
 *
 * The box is the page's own copy of the AI note (api/ai/schedule-analysis.js
 * via _fetchSchedAI), which the page keeps, whatever its age, for as long as
 * the tab is open. Before notes were kept per login, a sales tab could be
 * handed a note written for a level 3 login, from the crew, machines and
 * labour hours its page sent; the note is told to recommend people and
 * machines by name. A tab that got such a note before then still holds it,
 * and the server cannot tell it from a note of the tab's own. So no sales
 * sender's emailed Daily PM carries the box: Email button and scheduled
 * sends alike, whenever the page was opened. The report on screen and the
 * print window are the page's and keep it.
 *
 * The box is found by its heading ("⚡ AI Scheduling Insights", which the
 * page writes once, above the bid items) and taken out whole, from its
 * outer frame to the frame's own closing tag: every word in it is escaped by
 * the page (no "<"), so no note can open or close a frame. The line break
 * and indent before it go with it. Every Issue, Action and summary line the
 * page draws for a note is then taken out wherever it is still found, so
 * even a box drawn differently leaves no line of the note behind. Nothing
 * else in the email, no other report, and nothing a level that sees the crew
 * sends, is touched.
 */
const AI_HEADING = '>⚡ AI Scheduling Insights</span>';
const AI_NOTE_LINES = [
  /(?:\n[ \t]*)?<div style="font-size:10px;color:#333;margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid #eee">[^<]*<\/div>/g,
  /(?:\n[ \t]*)?<div style="font-size:9px;color:#555;margin-top:1px"><strong>Issue:<\/strong>[^<]*<\/div>/g,
  /(?:\n[ \t]*)?<div style="font-size:9px;color:#333;margin-top:1px"><strong>Action:<\/strong>[^<]*<\/div>/g,
];
const DIV_TAG = /<div\b|<\/div>/g;
// Where the box around the heading at `at` opens: the second <div> left open
// before it (its header row, then the box), or -1.
function aiBoxStart(html, at) {
  const tags = [];
  DIV_TAG.lastIndex = 0;
  for (let m; (m = DIV_TAG.exec(html)) && m.index < at;) tags.push(m);
  let depth = 0, open = 0;
  for (let i = tags.length - 1; i >= 0; i--) {
    if (tags[i][0] === '</div>') depth++;
    else if (depth) depth--;
    else if (++open === 2) return tags[i].index;
  }
  return -1;
}
// Where the <div> opened at `start` closes (just past its </div>), or -1.
function divEnd(html, start) {
  DIV_TAG.lastIndex = start;
  let depth = 0;
  for (let m; (m = DIV_TAG.exec(html));) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (!depth) return m.index + m[0].length;
  }
  return -1;
}
function withoutDailyPmAiNote(reportType, html, senderIsSales) {
  if ((reportType !== 'turf_daily_pm' && reportType !== 'paving_daily_pm') || typeof html !== 'string') return html;
  if (!html.includes(AI_HEADING) || !senderIsSales()) return html;
  let out = html;
  for (let at = out.indexOf(AI_HEADING), n = 0; at >= 0 && n < 20; at = out.indexOf(AI_HEADING, at + 1), n++) {
    const start = aiBoxStart(out, at);
    const end = start < 0 ? -1 : divEnd(out, start);
    if (end < 0) continue;
    let from = start;
    while (from > 0 && (out[from - 1] === ' ' || out[from - 1] === '\t')) from--;
    if (from > 0 && out[from - 1] === '\n') from--;
    out = out.slice(0, from) + out.slice(end);
    at = from - 1;
  }
  for (const re of AI_NOTE_LINES) out = out.replace(re, '');
  return out;
}

/** Every strip above, for one report's html. */
function withoutHiddenLines(reportType, html, senderIsSales) {
  const out = withoutDailyPmCrew(reportType, withoutHiddenSchedulePm(reportType, html, senderIsSales), senderIsSales);
  return withoutDailyPmAiNote(reportType, out, senderIsSales);
}

module.exports = { withoutHiddenLines, withoutHiddenSchedulePm, withoutDailyPmCrew, withoutDailyPmAiNote };
