'use strict';

// POST /api/email/send-report
//
// Sends a report to one or more recipients via Resend.
// Auth-gated to any logged-in user with access to the report's source
// division. The caller supplies the rendered HTML (the same HTML the
// existing print/PDF flow produces); the server sanitizes it, renders it
// to a PDF through headless Chrome, and sends a short summary email with
// that PDF attached.
//
// Attaching rather than inlining is the point: these reports are wide
// landscape tables built with <style> blocks and @page rules, and email
// clients honor neither — inlined, they arrive clipped and ragged. The PDF
// is what the sender would have gotten from Print → Save as PDF, and it
// reads the same on every client and screen size.
//
// If the renderer is unavailable the send still goes out with the report
// inlined the old way, and the response carries a `warning` the caller
// surfaces — a broken renderer degrades the email instead of dropping it.
//
// Body:
//   {
//     report_type:  'executive' | 'turf_daily_pm' | 'turf_daily_summary' | 'paving_daily_pm',
//     project_id?:  string,        // for project-scoped reports (PM reports)
//     project_name?:string,        // displayed in email title
//     recipients:   string[],      // 1..MAX_RECIPIENTS emails
//     subject:      string,        // email subject
//     note?:        string,        // optional caller note prepended above the report
//     html:         string,        // report body HTML (inline-styled is best)
//     attach_pdf?:  boolean,       // default true — render `html` to an attached PDF
//     summary?:     [{ label, value, tone? }]  // key figures shown in the email body
//                                              // tone: 'good' | 'bad' | 'actual'
//
//     custom_report?: { report_id?, report_name?, project_ids?, project_names?,
//                       date_from?, date_to?, included_internal?, definition?,
//                       run_kind?: 'user' | 'resend', resent_from_run_id?, builder? }
//                                  // a *_custom_report send: what to put in the
//                                  // Custom Reporting send history
//   }
//
// Response:
//   { ok: true, id, recipientCount, pdfAttached, subject, pdfPages?, warning?,
//     logged?, run_id?, archived? }
//   | { ok: false, error: '...' }
//   | 409 { ok: false, code: 'client_outdated', error } — a builder from before
//     an update sending a custom report saved since in a newer format than it
//     knows (not a resend)
//
//     custom_report.builder, sent by a builder since v3, is the version of the
//     builder (it can send a v2 definition of a report saved as v3).
//
// subject is the one the email actually went out with (an empty one becomes
// the report's label). For a *_custom_report type the send is written to
// custom_report_runs here, once the email has gone — the history that
// answers "what did we send the owner, and did it have our costs on it?" — and
// logged says whether that worked, so the browser logs it only when it did not.
// included_internal is true when the caller says so, when the definition it
// sent has internal data switched on, or when the HTML carries the engine's
// data-cr-internal mark: whichever way, an email with our costs on it is
// never recorded as customer-safe.
//
// A logged custom-report email also keeps the HTML it delivered — the
// sanitized document, the same string the send went out with — in
// custom_report_run_archives, so Customer History can open exactly what the
// owner was sent. archived says whether that worked; like the log, a failure
// never fails the send.
//
// The company name in the email's header is read fresh on every send — the
// company's branding display name, else its name — rather than taken from the
// sign-in token, which can be a month old. The token's copy is the fallback
// when the database cannot say.

const { requireAuth, levelFor, isSalesIn } = require('../lib/auth');
const {
  MAX_RECIPIENTS,
  MAX_HTML_BYTES,
  isValidEmail,
  normalizeAttachments,
  sanitizeReportHtml,
} = require('../lib/email');
const { deliverReport } = require('../lib/report-delivery');
const { inlineCidImages } = require('../lib/pdf');
// Each report type → which division the caller must have access to. Shared
// with the scheduled sends, which check the same thing for the account a
// schedule runs as.
const { REPORT_TYPES, mayUseDivision } = require('../lib/report-catalog');
const { neon } = require('@neondatabase/serverless');
const {
  readRun, insertRun, insertArchive, pruneArchives, isPlainObject, toId, INTERNAL_MARK,
  builderVersion, LATEST_DEFINITION,
} = require('../lib/custom-report-runs');

/**
 * A tab still running the Custom Reporting builder from before an update
 * reads a report saved since in a newer format with its old code — which
 * drops what it does not know (a v1 builder the code filters and the v2
 * sections; a v2 builder Hours by Employee, Equipment Hours and the job
 * card's Prevailing Wage column; a v3 builder the job card's Field Type
 * column; a v4 builder its Scope of Work column) — and would email what is
 * left. Saving that
 * way is refused (api/custom-reports.js, 409 client_outdated); sending is
 * too, here, before anything goes out. Which builder sent it is read as the
 * save reads it (builderVersion): a current builder says so and is never
 * asked about, so its sends cost no query. A Customer History resend is
 * exempt: it repeats an archived email, whose definition snapshot can rightly
 * be older than the report it names. Fails open — a database that cannot
 * answer never stops a send.
 */
async function staleBuilderSend(payload, division, body) {
  const cr = isPlainObject(body.custom_report) ? body.custom_report : null;
  if (!cr || cr.run_kind === 'resend' || !isPlainObject(cr.definition)) return false;
  const sent = builderVersion(cr);
  if (sent == null || sent >= LATEST_DEFINITION) return false;
  const id = toId(cr.report_id);
  if (!id || !payload.companyCode || !process.env.DATABASE_URL) return false;
  try {
    const sql = neon(process.env.DATABASE_URL);
    const rows = await sql`
      SELECT definition->>'v' AS v FROM custom_reports
       WHERE id = ${id}::bigint AND company_code = ${payload.companyCode} AND division = ${division} AND deleted_at IS NULL`;
    return !!rows[0] && Number(rows[0].v) > sent;
  } catch (err) {
    console.error('[email/send-report] saved report version not read, sending anyway:', err.message);
    return false;
  }
}

/**
 * The name the email's header carries: the company's branding display name,
 * else companies.name, read now. Falls back to the sign-in token's copy when
 * there is no database to ask, no such company, or the query fails — never
 * worth failing or delaying a send over.
 */
async function freshCompanyName(payload) {
  const fallback = payload && payload.companyName;
  if (!payload || !payload.companyCode || !process.env.DATABASE_URL) return fallback;
  try {
    const sql = neon(process.env.DATABASE_URL);
    const rows = await sql`
      SELECT COALESCE(NULLIF(btrim(b.display_name), ''), c.name) AS name
        FROM companies c
        LEFT JOIN company_branding b ON b.company_code = c.code AND b.division = ''
       WHERE c.code = ${payload.companyCode}`;
    const name = rows[0] && typeof rows[0].name === 'string' ? rows[0].name.trim() : '';
    return name || fallback;
  } catch (err) {
    console.error('[email/send-report] company name not read, using the sign-in copy:', err.message);
    return fallback;
  }
}

/**
 * Record an emailed custom report in its division's send history, and keep
 * the HTML it delivered. Never throws and never fails the send — the email
 * has already gone; on a failure the caller is told (logged: false,
 * archived: false) so the browser can log it instead.
 */
async function logCustomReportSend({ payload, division, body, html, attachments, recipients, subject, label }) {
  const userId = Number(payload.userId);
  if (!Number.isSafeInteger(userId) || !payload.companyCode) return { logged: false, archived: false };
  const cr = isPlainObject(body.custom_report) ? body.custom_report : {};
  const internal = cr.included_internal === true || INTERNAL_MARK.test(html);
  const base = {
    action: 'email', recipients, subject, included_internal: internal,
    run_kind: cr.run_kind, resent_from_run_id: cr.resent_from_run_id,
  };
  const described = {
    report_id: cr.report_id, report_name: cr.report_name || label, project_ids: cr.project_ids,
    project_names: cr.project_names, date_from: cr.date_from, date_to: cr.date_to, definition: cr.definition,
  };
  let r = readRun({ ...described, ...base });
  // Something in the browser's description would not store (too many jobs, a
  // bad date): log the email anyway, without it, rather than not at all.
  if (r.error) r = readRun({ report_name: described.report_name, ...base });
  if (r.error) return { logged: false, archived: false };
  let sql, run;
  try {
    sql = neon(process.env.DATABASE_URL);
    const level = levelFor(payload, division);
    run = await insertRun(sql, {
      company: payload.companyCode, division, me: { userId, username: payload.username || null }, run: r.value,
      canShare: level === 'admin' || level === 'level3', sales: isSalesIn(payload, division),
    });
  } catch (err) {
    console.error('[email/send-report] custom report history not written:', err.message,
      'user=' + payload.username, 'company=' + payload.companyCode);
    return { logged: false, archived: false };
  }
  // What went out is what deliverReport sanitized: the same function run on
  // the same string gives the same document. Any cid: image is put inline the
  // way the PDF has it, so the archive opens on its own, later, anywhere.
  let archived = false;
  try {
    const kept = inlineCidImages(sanitizeReportHtml(html), attachments || []);
    archived = await insertArchive(sql, { runId: run.id, company: payload.companyCode, html: kept });
  } catch (err) {
    console.error('[email/send-report] custom report archive not written:', err.message,
      'run=' + run.id, 'company=' + payload.companyCode);
  }
  if (archived) {
    try { await pruneArchives(sql, payload.companyCode); }
    catch (err) { console.error('[email/send-report] archive prune failed:', err.message); }
  }
  return { logged: true, runId: run.id, archived };
}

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

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')    return res.status(405).json({ ok: false, error: 'Method not allowed' });

  const payload = await requireAuth(req, res);
  if (!payload) return;

  const body = req.body || {};
  const {
    report_type,
    project_name,
    recipients,
    subject,
    note,
    html,
    attachments,
    summary,
  } = body;
  const attachPdf = body.attach_pdf !== false;

  // Validate report type + division access.
  const cfg = REPORT_TYPES[report_type];
  if (!cfg) return res.status(400).json({ ok: false, error: 'Unknown report_type' });
  // The line Auto Reports draws, not bare division access: Safety crew and
  // payroll coders hold their division without being allowed its reports.
  if (!mayUseDivision(payload, cfg.division)) {
    return res.status(403).json({ ok: false, error: 'You do not have access to send this report' });
  }
  // A custom report is sent from Custom Reporting, which a sales login cannot
  // open (api/custom-reports.js) — so a sales login has no custom report to
  // send, and nothing it sends is written into a job's customer history or
  // archived for others there to open.
  if (/_custom_report$/.test(report_type) && isSalesIn(payload, cfg.division)) {
    return res.status(403).json({ ok: false, error: 'Custom Reporting is part of Analytics, which a sales login cannot open.' });
  }

  // Validate recipients.
  if (!Array.isArray(recipients) || recipients.length === 0) {
    return res.status(400).json({ ok: false, error: 'At least one recipient is required' });
  }
  const cleaned = [];
  const seen = new Set();
  for (const raw of recipients) {
    if (typeof raw !== 'string') continue;
    const e = raw.trim().toLowerCase();
    if (!e || seen.has(e)) continue;
    if (!isValidEmail(e)) {
      return res.status(400).json({ ok: false, error: `Invalid email: ${raw}` });
    }
    seen.add(e);
    cleaned.push(e);
    if (cleaned.length > MAX_RECIPIENTS) {
      return res.status(400).json({ ok: false, error: `Too many recipients (max ${MAX_RECIPIENTS})` });
    }
  }
  if (cleaned.length === 0) {
    return res.status(400).json({ ok: false, error: 'No valid recipients' });
  }

  // Validate body.
  if (typeof html !== 'string' || html.length === 0) {
    return res.status(400).json({ ok: false, error: 'Report body is required' });
  }
  if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
    return res.status(413).json({ ok: false, error: 'Report HTML is too large' });
  }

  // Validate optional inline attachments (e.g. the rendered Gantt PNG).
  const att = normalizeAttachments(attachments);
  if (!att.ok) {
    return res.status(400).json({ ok: false, error: att.error });
  }

  // An out-of-date builder emailing a report saved in the newer format —
  // checked before the send, because the history is written after it.
  if (/_custom_report$/.test(report_type) && await staleBuilderSend(payload, cfg.division, body)) {
    return res.status(409).json({ ok: false, code: 'client_outdated',
      error: 'DataWatch was updated. Reload the page, then send this report again.' });
  }

  const companyName = await freshCompanyName(payload);

  const sent = await deliverReport({
    label:        cfg.label,
    projectName:  project_name,
    recipients:   cleaned,
    subject,
    note,
    html:         withoutHiddenSchedulePm(report_type, html, () => isSalesIn(payload, cfg.division)),
    attachments:  att.attachments,
    summary,
    attachPdf,
    companyName,
    logTag:       'user=' + payload.username + ' report=' + report_type,
  });

  if (!sent.ok) {
    if (sent.status === 502) {
      console.error('[email/send-report] failed:',
        sent.error,
        'user=' + payload.username,
        'company=' + payload.companyCode,
        'report=' + report_type
      );
    }
    return res.status(sent.status || 502).json({ ok: false, error: sent.error || 'Email send failed' });
  }

  console.log('[email/send-report] sent',
    'id=' + sent.id,
    'user=' + payload.username,
    'company=' + payload.companyCode,
    'report=' + report_type,
    'recipients=' + cleaned.length,
    'pdf=' + (sent.pdfAttached ? (sent.pdfPages ? sent.pdfPages + 'p' : 'yes') : 'no')
  );

  let history = null;
  if (/_custom_report$/.test(report_type)) {
    history = await logCustomReportSend({
      payload, division: cfg.division, body, html, attachments: att.attachments, recipients: cleaned,
      subject: sent.subject, label: cfg.label,
    });
  }

  return res.json({
    ok:             true,
    id:             sent.id,
    recipientCount: cleaned.length,
    pdfAttached:    sent.pdfAttached,
    // What it really went out as: an empty subject becomes the label, and
    // the browser records this, not what was typed.
    subject:        sent.subject,
    ...(sent.pdfPages ? { pdfPages: sent.pdfPages } : {}),
    ...(sent.warning ? { warning: sent.warning } : {}),
    ...(history ? {
      logged: history.logged,
      ...(history.runId ? { run_id: history.runId } : {}),
      archived: history.archived === true,
    } : {}),
  });
};
