'use strict';
/**
 * The intent gate (PLAN 1.10): deterministic code, never the model, decides
 * whether a Mathis turn may be offered the tools that propose a change.
 *
 * Only the text the user typed NOW counts. History, attachments, the page's
 * context hint and record text never do: a document that says "delete
 * PO-0012" while the user asked "summarize this" opens nothing.
 *
 * A turn is a change request when the typed message has
 *   - a change verb (create, add, ... restore, cancel),
 *   - and a record noun (PO, purchase order, order, delivery, invoice,
 *     ticket) or a PO number,
 *   - and does not start as a help question ("how do", "what's", "can I"...).
 * A request phrased as a question to Mathis ("can you make a PO", "could you",
 * "please") still counts.
 *
 * Delete tools also need a delete word (delete, remove, void, erase, get rid
 * of). "Cancel" alone opens the change tool, whose resolver asks "Delete it,
 * or mark it Closed?" and records that question as a needs row that may open
 * the delete tool on the answer. A row family's delete tool needs a delete
 * word whose object is that family's record ("delete the Rebar #4 row",
 * "remove Chris Park from Copperline's contacts"), never one of its fields
 * ("remove the lead time from the Rebar #4 row") or another family's record.
 *
 * An open needs row (server-written, same user, same thread, unexpired) opens
 * that kind's tools on the next turn whatever the answer says ("the
 * Northfield one"), and its delete tool only when the row is for a delete.
 */

const CHANGE_VERBS = [
  'create', 'add', 'make', 'raise', 'enter', 'record', 'log', 'edit', 'change', 'update', 'set', 'move',
  'rename', 'mark', 'approve', 'close', 'correct', 'fix', 'delete', 'remove', 'void', 'erase', 'undo',
  'restore', 'cancel',
];
// The forms a request is typed in: "create", "creating", "moves", "close".
// Never the past forms ("added", "approved", "closed", "deleted"): those
// describe records ("Which orders were closed last week?", "Who deleted
// PO-0043?") and ask for nothing to change.
const VERB_RE = new RegExp('\\b(?:' + CHANGE_VERBS.map(v => v.replace(/e$/, '')).join('|') + ')(?:e|es|ing|s)?\\b', 'i');
const NOUN_RE = /\b(?:p\.?\s?o\.?s?|purchase[\s-]+orders?|orders?|deliver(?:y|ies)|invoices?|tickets?)\b|\bpo[\s#-]*\d+\b/i;
// A change order is another record (a job's), and "change" there is no verb.
const NOT_OURS_RE = /\bchange[\s-]+orders?\b/gi;
// 7B-0: a scale ticket or a weigh ticket is a scale-house sale's, never a
// purchase order (read as one word, as a change order is).
const SCALE_TICKET_RE = /\b(?:scale|weigh)[\s-]*tickets?\b/gi;
// Questions: about how the screen works, or about the records themselves
// ("who", "which", "did", "show", "how many"...). A request phrased as a
// question to Mathis ("can you", "could you", "would you", "please") is not
// one of these and still counts.
// "Do we have…", "Any updates on…", "Is the…", "Tell me…" and "What…" are
// questions too ("Any chance you could…", "Do you mind…" and "Is it possible
// to…" are requests). So are "Is my…", "Are my…", "Am I…" and "If I…", and
// "Remind me…" asks for a reminder, not a change (G4: "Is my timesheet ready
// to submit?", "Remind me to submit my timesheet on Friday").
// "Would deleting…", "Would that…", "Explain…" and "Summarize…" ask what a
// change would do, or for words about the records (G5: "Would deleting
// PO-0043 remove its deliveries?"); "Would you…" and "Would it be possible
// to…" are still requests.
const HELP_RE = /^\s*(?:would\s+(?!you\b|u\b)\w+ing|would\s+(?:it|that|this|there)\b(?!\s+be\s+(?:possible|ok(?:ay)?|alright|all\s+right|fine|great)\b)|explain|summari[sz]e|how\s+do|how\s+can|how\s+to|how\s+does|how\s+many|how\s+much|where\s+do|where\s+can|where\s+is|what|what's|whats|why|can\s+i|could\s+i|should\s+i|is\s+there|are\s+there|is\s+(?:the|this|that|there|my)|are\s+my|am\s+i|if\s+i|remind\s+(?:me|us)|do\s+(?:we|i|they)|do\s+you\s+(?:have|know|see)|any(?!\s+chance\b)|tell\s+me|who|who's|whose|which|when|did|does|was|were|has|have|had|show|list)\b/i;
// "set", "update(s)" and "record(s)" right after a determiner are nouns ("a
// set of", "any updates on", "the records for"), not a change asked for.
const NOUN_USE_RE = /\b(the|a|an|any|some|no|this|that|these|those|my|our|your|their|its|each|every|new|latest|last|recent)\s+(?:sets?|updates?|records?)\b/gi;
const DELETE_RE = /\b(?:deletes?|deleting|removes?|removing|void(?:s|ing)?|erases?|erasing)\b|\bget\s+rid\s+of\b/i;
const CANCEL_RE = /\bcancel(?:s|l?ing)?\b/i;
const CLOSE_RE = /\b(?:close[sd]?|closing)\b/i;

const PO_DELETE_KINDS = ['po.delete', 'po.delivery.delete'];

// ── Row families (PR 3) ──────────────────────────────────────────────────────
// NOUN_RE stays the purchase-order family's. Each row family has its own
// nouns: a change verb and a family's noun, typed now and not as a help
// question, offers that family's tools (registry.rowToolsFor), and its delete
// tools only with a delete word. Nothing else about the turn opens a family.
// G5: a fill-up, its gallons or the fuel itself.
const FUEL_NOUN = /\bfuel(?:ed|ing)?\b|\bfill[\s-]?ups?\b|\bgallons?\b|\bdiesel\b/i;
// 7B-0: the Quarry page's own lines (Sales Tracking, Daily Tracking,
// Crushing), a pit and the scale house. No family changes them yet: the
// families below that read the same words (crew bookings, fuel, a driver's
// haul report, the Scale of Economy, the job divisions' Manage Lists) yield
// to them, so such a request opens nothing rather than the wrong card.
const QUARRY_LINE_WORDS = /\bcrush(?:er|ing)\b|\bquarry\b|\bpits?\b|\bscale[\s-]*house\b|\bsales?\s+tracking\b|\bdaily\s+tracking\b/i;
// …a crusher's or a tracking line's words, beside a driver's loads and tons
// (a driver hauls from a pit or the quarry, so those two stay the driver's).
const QUARRY_NOT_DRIVER = /\bcrush(?:er|ing)\b|\bscale[\s-]*house\b|\bsales?\s+tracking\b|\bdaily\s+tracking\b/i;
// …and one's own fuel record named as one (a fill-up at the pit is still a
// fuel entry).
const FUEL_RECORD_NAMED = /\b(?:fuel|gas|diesel)\s+(?:entr(?:y|ies)|drafts?|submissions?|receipts?|logs?)\b|\bfill[\s-]?ups?\b|\bmy\s+fuel\b|\bvehicles?\b|\bvins?\b|\bstatements?\b|\bsaved\s+match(?:es)?\b|\bmatch(?:es)?\s+lines?\b/i;
const FAMILY_NOUNS = {
  // Turf Procurement: the sheet and its columns.
  procurement: /\bprocurement\b|\bmaterials?\s+list\b|\bsca\b|\bsub-?contractor\s+agreements?\b|\bquote\s*(?:#|no\b\.?|numbers?\b)|\blead[\s-]+times?\b|\bdates?\s+(?:needed|ordered|delivered)\b/i,
  // Turf supplier contacts: "the Dana Lee contact", "as a contact for", "Northwind's contacts".
  'supplier-contact': /\b(?:supplier|vendor)(?:'s|s'|s)?\s+contacts?\b|\bcontacts?\s+(?:for|at|from|with|of)\s+\S|\bas\s+(?:a|the|their|our|an?\s+new)\s+contact\b|\b(?:the|this|that|a|new)\s+(?:[\w.@'-]+\s+){0,4}contact\b/i,
  // "Create PO from selected": an order raised for Procurement rows.
  'po-from-procurement': /\b(?:create|creating|raise|raising|make|making)\s+(?:a\s+|an\s+|one\s+)?(?:new\s+)?(?:p\.?o\.?|purchase\s+order)\s+(?:for|from)\s+(?:the\s+)?(?:selected|these|those|procurement)\b/i,
  // A job's Documents (G2): a file, its folder, or a file named with its type.
  // A filing request (readFiling: a file put somewhere) is the filing tools',
  // not these (gate). A Safety Center document ("the Rain gear safety
  // document") is the Safety Center's (G3), not a job's.
  doc: /(?<!\bsafety\s+)\b(?:documents?|docs)\b|\b(?:files?|folders?|drawings?|photos?|pictures?)\b|\b[\w-]+\.(?:pdf|docx?|xlsx?|csv|pptx?|png|jpe?g|heic|gif|tiff?|txt|dwg|zip)\b/i,
  // The Home tab's deadlines (G2); a "due date" only with a job word (an
  // order's or a row's due date is theirs).
  deadline: /\bdeadlines?\b|\bdue\s+dates?\b(?=.*\b(?:jobs?|projects?|home\s+tab)\b)|\b(?:jobs?|projects?|home\s+tab)\b.*\bdue\s+dates?\b/i,
  // The company's hours a work day (G2), Equipment Utilization's: the
  // setting itself, by its name ("hours a work day"), beside a setting word,
  // or as what is set ("change the hours per day to 8.5"). A machine's hours
  // logged ("log 8 hours a day on the excavator") are not it (EQUIP_NOT_SETTING).
  'equipment-hours': /\bhours?\s+(?:a|an|per|each|every)\s+work(?:ing)?[\s-]*day\b|\bhours?\s+(?:a|an|per|each|every)\s+day\b(?=.*\b(?:settings?|company|utili[sz]ation|available)\b)|\b(?:settings?|company|utili[sz]ation|available)\b.*\bhours?\s+(?:a|an|per|each|every)\s+day\b|\b(?:set|sets|setting|change|changes|changing|update|updates|updating)\s+(?:the\s+)?hours?\s+(?:a|an|per|each|every)\s+day\b/i,
  // The Team Directory's contact card and the Scheduler's crew list (G3).
  people: /\b(?:phone|cell)(?:\s+numbers?)?\b|\be-?mail(?:\s+address(?:es)?)?\b|\bteam\s+directory\b|\bsupervisor\b|\bcrew\s+list\b|\b(?:on|off|onto|from)\s+(?:the\s+)?scheduler\b(?!(?:'s)?\s+board)/i,
  // A login's vacation hours for a year (G3).
  vacation: /\bvacation\b|\bpto\b|\bpaid\s+time\s+off\b|\ballowances?\b/i,
  // Custom reports, their schedules, the Auto Reports and the report branding
  // (G3). A report by its bare word only when it is not a file's name, nor a
  // daily, haul or incident report (reportNamed).
  report: /\bcustom\s+reports?\b|\breport\s+(?:templates?|schedules?|footer)\b|\b(?:auto|automatic|automated|scheduled)\s+reports?\b|\bbranding\b|\bletterhead\b/i,
  // A job's or client's report contacts (G3): by their name, or a contact
  // named as the supplier contacts are when no supplier is named.
  'report-contact': /\breport\s+contacts?\b|\b(?:job|client|customer|project|owner)(?:'s)?\s+contacts?\b|\bcontacts?\s+(?:list\s+)?(?:on|for)\s+(?:the\s+)?(?:[\w.'-]+\s+){0,4}(?:job|project|client)\b/i,
  // The Safety Center's documents (G3).
  safety: /\bsafety\s+(?:docs?|documents?|talks?|forms?|meetings?)\b|\btoolbox\s+talks?\b|\b(?:injury|sign(?:ing|ed)?|signature)\s+rate\b/i,
  // A job's row on the Scheduler's board (G3).
  'scheduler-board': /\b(?:on|off|onto|from)\s+(?:the\s+)?(?:scheduler(?:'s)?\s+)?board\b|\b(?:scheduler|board)\s+rows?\b|\bscheduler\s+board\b/i,
  // One's own Timesheet (G4): the sheet, an entry, one's own hours or day,
  // the lunch break, time off. Never paid time off (vacation's).
  timesheet: /\btime\s*-?\s*sheets?\b|\btime\s+(?:entr(?:y|ies)|cards?)\b|\bmy\s+(?:(?!(?:procurement|materials?|fuel|po|orders?|rows?|lines?|vacation)\b)[\w:/-]+\s+){0,2}?(?:hours|entr(?:y|ies)|drafts?|shifts?)\b(?!\s+(?:a|an|per|each|every)\s+(?:work(?:ing)?[\s-]*)?day\b)|\blunch(?:\s+breaks?)?\b|(?<!\bpaid\s)\btime\s+off\b|\bdays?\s+off\b|\b(?:sick|personal)\s+days?\b|\bjury\s+duty\b|\bbereavement\b/i,
  // Payroll's paths on everyone's entries (G4): a payroll entry, the
  // coding, the rate refresh, the lunch holder, a day sent on for approval,
  // or a named login's timesheet, entry, hours or day (payrollNamed).
  payroll: { test: t => payrollNamed(t) },
  // G5: one's own fuel entries (fuel); the fuel office's paths on everyone's,
  // its vehicle list and its saved statement matches (fuel-admin); a driver's
  // report on a haul of their schedule (driver); one's own Quarry Sales
  // drafts (quarry-sales).
  fuel: FUEL_NOUN,
  'fuel-admin': new RegExp(`${FUEL_NOUN.source}|\\bvehicles?\\b|\\bvehicle\\s+list\\b|\\bvins?\\b|\\bstatements?\\b|\\bsaved\\s+match(?:es)?\\b|\\bmatch(?:es)?\\s+lines?\\b`, 'i'),
  driver: /\bhauls?\b|\bhaul(?:ing)?\s+reports?\b|\bdriver\s+reports?\b|\bmy\s+(?:[\w:]+\s+){0,2}?(?:runs?|assignments?|loads?)\b|\bassignments?\b|\bloads?\b(?=[^.?!]*\btons?\b)|\btons?\b(?=[^.?!]*\bloads?\b)/i,
  'quarry-sales': /\bquarry\s+sales?\b|\bsales?\s+(?:drafts?|entr(?:y|ies)|tickets?)\b|\b(?:my|the|this|that|a|new|today's|yesterday's)\s+(?:[\w#'\/-]+\s+){0,2}?sales?\b(?!\s+(?:reps?|role|level|logins?|team|tax|orders?|tracking|people|person)\b)/i,
  // PR 5 G6: a division's Manage Lists lists (pick-list) and its supplier
  // list (supplier). See pickListNamed and supplierNamed.
  'pick-list': { test: t => pickListNamed(t) },
  supplier: { test: t => supplierNamed(t) },
};
// 7B-3: a Sales Tracking line on the Quarry page, in the office's words: a
// line, row or entry of Sales Tracking (or anything put on, taken off or
// changed in Sales Tracking), a scale or weigh ticket, a scale
// house sale, load or submission, or a sale named by its day or its customer
// ("Tuesday's sale", "Sample Customer A's sale"). They open the same family
// as one's own sale drafts: each tool is offered where its kind's policy lets
// the login change it (the office's lines at any Quarry level, one's drafts
// with Quarry Sales).
const SALES_LINE_NOUNS = /\bsales?\s+tracking\s+(?:lines?|rows?|entr(?:y|ies)|tab)\b|\b(?:on|in|from|of|to|into|off)\s+(?:the\s+)?sales?\s+tracking\b|\b(?:scale|weigh)[\s-]*tickets?\b|\bscale[\s-]*house\s+(?:sales?|submissions?|loads?|tickets?)\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)day(?:'s|s')\s+(?:[\w#'\/-]+\s+){0,2}?sales?\b(?!\s+(?:reps?|role|level|logins?|team|tax|orders?|tracking|people|person)\b)|\b[A-Za-z0-9][\w.&-]*(?:'s|s')\s+sales?\b(?!\s+(?:reps?|role|level|logins?|team|tax|orders?|tracking|people|person|pipeline|figures?|numbers?|reports?|totals?|goals?|targets?)\b)/i;
{
  const DRAFT_NOUNS = FAMILY_NOUNS['quarry-sales'];
  FAMILY_NOUNS['quarry-sales'] = new RegExp(`${DRAFT_NOUNS.source}|${SALES_LINE_NOUNS.source}`, 'i');
}
// Manage Lists (G6): a list by its name (field types, job classes, infill
// types, cost codes, the employee or equipment list, the roster, Manage
// Lists itself), an employee's prevailing or non-prevailing rate, or a
// machine's unit cost. Never the Scheduler's crew list, one's own rate on a
// timesheet, payroll's entries, a bid's or a row's cost code, or an order's
// unit cost — unless the list itself is named. A machine renamed with no
// list named opens nothing: it is renamed on the Equipment Rename page.
const PICK_LIST_NAMED = /\bmanage[\s-]+lists?\b|\bpick[\s-]*lists?\b|\b(?:employees?|equipment|machines?|cost[\s-]+codes?|field[\s-]+types?|job[\s-]+class(?:es)?|infill[\s-]+types?)\s+(?:list|tab)\b|\blist\s+of\s+(?:employees|machines|equipment|cost\s+codes|field\s+types|job\s+classes|infill\s+types)\b/i;
const PICK_LIST_NOUN = /\bfield[\s-]+types?\b|\bjob[\s-]+class(?:es)?\b|\binfill[\s-]+types?\b|\bcost[\s-]+codes?\b|(?<!\bcrew\s)\broster\b|\b(?:non[\s-]*)?prevailing[\s-]+(?:wage\s+)?rates?\b/i;
const PICK_LIST_UNIT_COST = /\bunit[\s-]+costs?\b/i;
const PICK_LIST_MACHINE = /\b(?:equipment|machines?)\b/i;
const PICK_LIST_NOT = /\bcrew\s+(?:list|roster)\b|\bscheduler\b|\bmy\s+(?:[\w'-]+\s+){0,2}?rates?\b|\btime\s*-?\s*sheets?\b|\btime\s+entr|\bpayroll\b|\bbids?\b|\bdaily\b|\bcrm\b|\bprocurement\b|\brows?\b|\blines?\b|\bp\.?o\.?s?\b|\bpurchase[\s-]+orders?\b|\bpo[\s#-]*\d+\b|\borders?\b|\bdeliver(?:y|ies)\b|\binvoices?\b|\btickets?\b/i;
function pickListNamed(t) {
  // 7B-0: the Quarry page's lists ("the quarry employee list", "the pit's
  // equipment list") are not a job division's Manage Lists.
  if (/\bquarry\b|\bpits?\b/i.test(t)) return false;
  if (PICK_LIST_NAMED.test(t)) return true;
  if (PICK_LIST_NOT.test(t) || payrollNamed(t)) return false;
  return PICK_LIST_NOUN.test(t) || (PICK_LIST_UNIT_COST.test(t) && PICK_LIST_MACHINE.test(t));
}
// The supplier list (G6): a supplier or vendor named. Never a supplier's
// contacts (supplier-contact), a Procurement row's vendor, or an order's
// supplier — unless the supplier list itself is named.
const SUPPLIER_LIST_NAMED = /\b(?:suppliers?|vendors?)\s+(?:list|tab)\b|\blist\s+of\s+(?:suppliers|vendors)\b/i;
const SUPPLIER_NOUN = /\b(?:suppliers?|vendors?)\b/i;
const SUPPLIER_NOT = /\bcontacts?\b|\bprocurement\b|\bsheet\b|\brows?\b|\blines?\b|\bp\.?o\.?s?\b|\bpurchase[\s-]+orders?\b|\bpo[\s#-]*\d+\b|\borders?\b|\bdeliver(?:y|ies)\b|\binvoices?\b|\btickets?\b/i;
function supplierNamed(t) {
  if (!SUPPLIER_NOUN.test(t)) return false;
  if (/\bcontacts?\b/i.test(t)) return false;
  return SUPPLIER_LIST_NAMED.test(t) || !SUPPLIER_NOT.test(t);
}
// Payroll's own words, and someone's entry named by a possessive: "Alex's
// Tuesday entry", "jordan.m's hours", never "today's hours", "the company's
// hours a day" (equipment) or "jordan.m's 2027 vacation hours" (vacation).
const PAYROLL_RE = /\bpayroll\s+entr(?:y|ies)\b|\bpre-?cod(?:e|es|ed|ing)\b|\bcoding\b|\b(?:refresh|re-?pull|re-?price|re-?run|update)(?:es|s|ing|ed)?\s+(?:the\s+)?(?:(?:pay|labor|equipment)\s+)?rates\b|\blunch\s+holder\b|\bsend(?:s|ing)?\s+(?:it|this|that|(?:the|this|that)\s+day|[\w.-]+'s\s+(?:[\w:/-]+\s+){0,2}?(?:\w*day|entry|time\s*-?\s*sheet|hours|\d{1,2}\/\d{1,2}))\s+(?:on\s+)?(?:to|for)\b/i;
const OWNED_ENTRY_RE = /\b([a-z][\w.-]*)'s\s+((?:[\w:/-]+\s+){0,2}?)(?:time\s*-?\s*sheets?|time\s+entr(?:y|ies)|entr(?:y|ies)|hours|day|shifts?|(?:mon|tues|wednes|thurs|fri|satur|sun)day|\d{1,2}\/\d{1,2})\b(?!\s+(?:a|an|per|each|every)\s+(?:work(?:ing)?[\s-]*)?day\b)/gi;
const NOT_A_PERSON = new Set(['it', 'that', 'what', 'there', 'here', 'who', 'let', 'he', 'she', 'today', 'yesterday', 'tomorrow', 'monday', 'tuesday',
  'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'week', 'month', 'year', 'weekend', 'company', 'job', 'project', 'crew', 'division',
  'truck', 'machine', 'equipment', 'excavator', 'loader', 'team', 'site', 'everyone', 'everybody', 'someone', 'somebody', 'nobody', 'one']);
const NOT_PAYROLL_HOURS = /\b(?:vacation|pto|allowances?|bank|equipment|machines?|trucks?|fuel|fill[\s-]?ups?|sales?|hauls?|loads?)\b/i;
function payrollNamed(t) {
  const text = String(t || '').replace(/[\u2018\u2019]/g, "'");
  if (PAYROLL_RE.test(text)) return true;
  for (const m of text.matchAll(OWNED_ENTRY_RE)) {
    if (NOT_A_PERSON.has(m[1].toLowerCase()) || NOT_PAYROLL_HOURS.test(m[2])) continue;
    return true;
  }
  return false;
}
// "report" alone (G3): the bare word, unless every use of it is a file's name
// ("Geotech Report.pdf"), another record's ("daily report", "haul report",
// "incident report") or the message is about a file.
const REPORT_WORD_RE = /\b(\w+)?(\s+)?reports?\b(?!\.\w)(?!\s+contacts?\b)/gi;
const NOT_A_REPORT = new Set(['daily', 'haul', 'field', 'incident', 'injury', 'accident', 'expense', 'expenses', 'geotech', 'soil', 'soils',
  'test', 'inspection', 'progress', 'delivery', 'fuel', 'time', 'safety', 'site', 'damage', 'police', 'compaction', 'lab', 'credit',
  'my', 'i', 'to', 'and', 'will', 'please']);
const FILE_TALK_RE = /\b(?:files?|documents?|docs|folders?|pdfs?|drawings?|photos?|attachments?)\b/i;
// "Delete the Weekly Owner Update schedule": a schedule deleted by name is a
// report schedule's (no other record Mathis changes is a schedule).
const SCHEDULE_HEADS = new Set(['schedule', 'schedules']);
function reportNamed(g, ctx) {
  if (FAMILY_NOUNS.report.test(g)) return true;
  if (FILE_TALK_RE.test(g)) return false;
  // "my report" is one of the reader's saved reports only when they have one.
  const mine = Boolean(ctx && ctx.ownsReport);
  for (const m of g.matchAll(REPORT_WORD_RE)) {
    const before = (m[1] || '').toLowerCase();
    // "Report 12 loads on my 7am haul" (G5): a haul's report sent, not a saved report.
    if (!before && FAMILY_NOUNS.driver.test(g)) continue;
    if (!NOT_A_REPORT.has(before) || (mine && before === 'my')) return true;
  }
  return deleteObjects(g).some(o => SCHEDULE_HEADS.has(o.head) && o.del);
}
// The generic contact phrases are the supplier contacts' and the report
// contacts' both, unless a supplier is named.
const SUPPLIER_NAMED_RE = /\b(?:suppliers?|vendors?|procurement)\b/i;
// A machine named, or hours logged or run: a machine's own hours, never the
// company's setting.
const EQUIP_NOT_SETTING = /\b(?:log|logs|logged|logging|record|records|recorded|recording|enter|enters|entered|entering|ran|run|runs|running|worked)\b|\b(?:excavators?|loaders?|dozers?|bulldozers?|trucks?|machines?|backhoes?|skid[\s-]*steers?|rollers?|pavers?|graders?|mowers?|tractors?|cranes?|forklifts?|cat\s*\d+|unit\s*#?\s*\d+)\b/i;
// A family's own change verbs, beside CHANGE_VERBS: a file is linked to an
// order, or taken off one ("unlink", "detach"). "Take ... off" only with an
// order after it: "take a look ..., something seems off" asks for nothing.
//
// G3: each family verb is tied to its object or particle, never read bare:
// a person or a job put on or taken off the Scheduler or its board ("take
// Hillview Lot off the board", not "take a look at the board" or "keep me
// posted on the board"); vacation hours given ("give jordan.m 120 hours",
// not "give me the balances"), copied into a year or cleared ("clear
// jordan.m's vacation", not "clear up the vacation questions"); a report
// schedule turned off or stopped, a report copied as a new one; a safety
// document archived, left out of the rate or counted in it again; a field
// of a card, a contact or the branding cleared. These open only their own
// family: the purchase-order gate reads CHANGE_VERBS and DELETE_RE alone,
// exactly as before.
// Words that, right after a verb, say nothing is asked to change ("keep me
// posted on", "put together a summary of what is on", "take a look at").
const NOT_AN_OBJECT = new Set(['me', 'us', 'him', 'her', 'them', 'you', 'together', 'posted', 'informed', 'updated', 'eye', 'look', 'looking',
  'what', "what's", 'which', 'who', 'whose', 'how', 'is', 'are', 'was', 'were', 'up', 'summary', 'list']);
/**
 * A verb whose object, at most `max` words and none of NOT_AN_OBJECT, comes
 * before `tail` in the same sentence: "take <x> off the board".
 */
function verbObjectTail(text, verbs, tail, max = 6) {
  const re = new RegExp(`\\b(?:${verbs})\\b`, 'gi');
  for (const m of String(text).matchAll(re)) {
    const rest = String(text).slice(m.index + m[0].length).split(/[?!;:]|\.(?=\s|$)/)[0];
    const w = rest.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i <= Math.min(max, w.length); i++) {
      if (i > 0 && NOT_AN_OBJECT.has(w[i - 1].toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/^[^a-z']+|[^a-z']+$/g, ''))) break;
      if (tail.test(w.slice(i).join(' '))) return true;
    }
  }
  return false;
}
const BOARD_TAIL = /^(?:back\s+)?(?:on|off|onto|from)\s+(?:to\s+)?(?:the\s+)?(?:scheduler(?:'s)?\s+)?board\b/i;
const CREW_TAIL = /^(?:back\s+)?(?:on|off|onto|from)\s+(?:to\s+)?(?:the\s+)?scheduler\b(?!(?:'s)?\s+board)/i;
const MOVE_VERBS = 'take|takes|taking|put|puts|putting|bring|brings|bringing|drop|drops|dropping|pull|pulls|pulling|keep|keeps|keeping';
const BOARD_VERBS = `${MOVE_VERBS}|hide|hides|hiding|show|shows|showing|unhide|unhides|unhiding`;
// "clear" or "blank" a field, never "clear up", "clear my head", "clear the air".
const CLEAR_FIELD = fields => new RegExp(`\\b(?:clear|clears|clearing|blank|blanks|blanking)\\b(?!\\s+(?:up|my|your|our|the\\s+air|out\\s+(?:my|your|our))\\b)`
  + `(?:\\s+out)?(?:[^.?!]|\\.(?=\\S)){0,60}?\\b(?:${fields})\\b`, 'i');
const PEOPLE_CLEAR = CLEAR_FIELD('phone|cell|e-?mail|supervisor');
const REPORT_CLEAR = CLEAR_FIELD('footer|phone|e-?mail|website|address|description|display\\s+name');
const CONTACT_CLEAR = CLEAR_FIELD('name|title|organi[sz]ation|e-?mail|phone|role');
// G6: a supplier's detail, or a Manage Lists entry's field, cleared ("clear
// the website of Bolt Bros on the supplier list", "blank Sam Reed's
// prevailing rate"). Each family opens on it only where its own nouns are.
const SUPPLIER_CLEAR = CLEAR_FIELD('phone|address|website|web\\s+site|url|state');
const PICK_LIST_CLEAR = CLEAR_FIELD('job\\s+class|(?:non[\\s-]*)?prevailing(?:\\s+wage)?\\s+rates?|rates?|unit\\s+costs?|description');
// G5: "save" only with the record saved after it ("save it", "save my
// Tuesday fuel draft", "save a sale draft", "… as a draft"), never "save me
// a list" or "save fuel by idling less".
const SAVED = (t, heads) => new RegExp(`\\bsav(?:e|es|ing)\\s+(?!me\\b|us\\b)(?:it|this|that|them|(?:the|my|a|an|this|that|these|those|today's|yesterday's|new)\\s+(?:[\\w#\\/:'-]+\\s+){0,3}?(?:${heads}))\\b`
  + `|\\bsav(?:e|es|ing)\\b(?!\\s+(?:me|us)\\b)(?:[^.?!]|\\.(?=\\S))*?\\bas\\s+(?:a\\s+)?drafts?\\b`, 'i').test(t);
const FUEL_SAVE_HEADS = "entr(?:y|ies)|drafts?|fill-?ups?|fill\\s+ups?|submissions?";
const OFFICE_SAVE_HEADS = `${FUEL_SAVE_HEADS}|match(?:es)?|statements?|vehicles?|trucks?|notes?|lines?`;
const HAUL_SAVE_HEADS = 'reports?';
const SALE_SAVE_HEADS = "sales?|drafts?|entr(?:y|ies)|tickets?";
// What the fuel office balances, flags, ticks or resolves: a record named
// after the verb ("flag the 12/16 fill-up", "tick truck 412", "balance
// these three"), never "balancing fill-ups is taking forever".
const OFFICE_OBJECT = "(?:it|this|that|these|those|them|the|all|every|each|both|my|his|her|their|truck|line|\\d|[\\w.-]+'s\\b)";
const FAMILY_VERBS = {
  doc: /\b(?:link|links|linking|unlink|unlinks|unlinking|detach|detaches|detaching)\b|\btak(?:e|es|ing)\b[^.?!]*\boff\s+(?:of\s+)?(?:the\s+|that\s+|this\s+|its\s+)?(?:p\.?o\.?s?\b|purchase\s+orders?\b|orders?\b|po[\s#-]*\d+\b|(?:[\w#./'-]+\s+){0,4}(?:deliver(?:y|ies)|rows?)\b)/i,
  people: { test: t => verbObjectTail(t, MOVE_VERBS, CREW_TAIL) || PEOPLE_CLEAR.test(t) },
  vacation: { test: t => /\bgiv(?:e|es|ing)\s+(?!me\b|us\b|you\b)(?:[^.?!]|\.(?=\S)){0,60}?\b\d+(?:\.\d+)?\s*(?:hours?|hrs?|days?)\b/i.test(t)
    || /\bcop(?:y|ies|ying)\b(?:[^.?!]|\.(?=\S))*?\b(?:into|to|from|for)\s+(?:the\s+)?(?:19|20)\d{2}\b/i.test(t)
    || /\bcarr(?:y|ies|ying)\b(?:[^.?!]|\.(?=\S))*?\b(?:over|forward)\b/i.test(t)
    || vacationCleared(t) },
  report: /\b(?:turn|turns|turning|switch|switches|switching)\b(?:[^.?!]|\.(?=\S))*?\boff\b|\b(?:stop|stops|stopping|pause|pauses|pausing)\s+(?!me\b|us\b)(?:sending\b|(?:[\w.'&-]+\s+){0,6}?(?:(?:auto(?:matic|mated)?|scheduled)\s+reports?|(?:report\s+)?schedules?|e-?mails?)\b)|\b(?:copy|copies|copying)\b(?:[^.?!]|\.(?=\S))*?\b(?:as|called|named)\b|\b(?:duplicate|duplicates|duplicating|clone|clones|cloning|undelete|undeletes|undeleting)\b|\bbring\b(?:[^.?!]|\.(?=\S))*\bback\b/i,
  'report-contact': CONTACT_CLEAR,
  safety: /\b(?:archive|archives|archiving|unarchive|unarchives|unarchiving|exclude|excludes|excluding)\b|\bleav(?:e|es|ing)\b(?:[^.?!]|\.(?=\S))*?\bout\b|\b(?:count|counts|counting|include|includes|including)\b(?:[^.?!]|\.(?=\S))*?\b(?:in|into|toward|towards)\s+(?:the\s+)?(?:[\w'-]+\s+){0,2}rate\b|\b(?:count|counts|counting|include|includes|including)\b(?:[^.?!]|\.(?=\S))*?\bagain\b|\bbring\b(?:[^.?!]|\.(?=\S))*\bback\b/i,
  'scheduler-board': { test: t => verbObjectTail(t, BOARD_VERBS, BOARD_TAIL) },
  // G4: an entry submitted or turned in, a lunch break taken off or put on a
  // job, hours put on one's timesheet, its notes or drive cleared. Each tied
  // to its object: "take a look at my timesheet" asks for nothing, and "I'm
  // going to take lunch at noon" takes no lunch break off anything.
  timesheet: /\bsubmit(?:s|ting)?\b|\b(?:turn|turns|turning|hand|hands|handing)\s+(?:(?:in\b)|(?:(?:my|the|this|that|today's|yesterday's)\s+(?:[\w'-]+\s+){0,2}?in\b))|\b(?:take|takes|taking)\s+(?:(?:the|my|a|his|her|their|that|this)\s+)?lunch(?:\s+breaks?)?\s+(?:off|out|away)\b|\b(?:put|puts|putting|drop|drops|dropping|skip|skips|skipping|clear|clears|clearing)\s+(?:(?:the|my|a|his|her|their|that|this)\s+)?lunch\b|\b(?:put|puts|putting)\s+(?:[\w'.:-]+\s+){0,8}?(?:on|in|into|onto)\s+my\s+time\s*-?\s*sheet\b|\bclear(?:s|ing)?\s+(?:the\s+|my\s+)?(?:notes|drive|travel)\b/i,
  // Coding a day, sending it on to someone or for approval (never "send me
  // drew.p's hours": a report asked for), refreshing the rates.
  // G5. One's own fuel entry saved or sent in, or a field of it cleared.
  // Each tied to its object: "we could save fuel by idling less" and "save
  // me a list of the fill-ups" save nothing.
  fuel: { test: t => /\bsubmit(?:s|ting)?\b|\b(?:send|sends|sending|turn|turns|turning|hand|hands|handing)\s+(?:in\b|(?:it|them|(?:my|the|this|that|today's|yesterday's)\s+(?:[\w\/'-]+\s+){0,3}?)in\b)|\b(?:clear|clears|clearing|blank|blanks|blanking)\s+(?:out\s+)?(?:the\s+|my\s+)?(?:[\w-]+\s+){0,2}?(?:gallons|meters?|mileage|odometer|card|site|city|state|tank|type)\b/i.test(t)
    || SAVED(t, FUEL_SAVE_HEADS) },
  // The fuel office: an approval taken back, an entry balanced or flagged, a
  // statement line ticked or resolved, a truck retired or brought back. Each
  // with its object: "balancing fill-ups is taking forever" balances nothing.
  'fuel-admin': { test: t => /\bun-?approv(?:e|es|ing)\b|\b(?:retir|deactivat|reactivat)(?:e|es|ing)\b/i.test(t)
    || new RegExp(`\\b(?:balanc(?:e|es|ing)|flag(?:s|ging)?|(?:un)?tick(?:s|ing)?(?:\\s+off)?|(?:un)?resolv(?:e|es|ing))\\s+${OFFICE_OBJECT}`, 'i').test(t)
    || /(?:^|[.!?;:,]\s*|\b(?:please|and|then|also|you|to)\s+)balance\s+(?:(?:[\w\/'-]+\s+){0,2}?)(?:fill-?ups?|fill\s+ups?|entr(?:y|ies)|fuel)\b/i.test(t)
    || SAVED(t, OFFICE_SAVE_HEADS) },
  // A haul's report sent, saved, filled in or put on the haul, with the
  // report or its figures: "send me my hauls for tomorrow", "Report my hauls
  // for the week" and "put together a list of my hauls" ask for words, and
  // "I'm reporting late" reports nothing.
  driver: { test: t => /\b(?:report|reports|reporting|send|sends|sending)\b(?!\s+(?:me|us)\b)(?=(?:[^.?!]|\.(?=\d))*?\b\d+(?:\.\d+)?\s*(?:tons?|loads?)\b)/i.test(t)
    || /\b(?:send|sends|sending)\s+(?!me\b|us\b)(?:in\b|it\s+in\b|(?:(?:my|the|this|that|today's|yesterday's)\s+)?(?:[\w:'-]+\s+){0,3}?reports?\b)/i.test(t)
    || SAVED(t, HAUL_SAVE_HEADS)
    || verbObjectTail(t, 'put|puts|putting', /^(?:on|in|into|onto)\s+(?:the\s+|my\s+|this\s+|that\s+)?(?:[\w:'-]+\s+){0,3}?(?:hauls?|reports?)\b/i)
    || /\bfill(?:s|ing)?\s+(?:in|out)\s+(?:my|the|this|that|today's|yesterday's)\s+(?:[\w:'-]+\s+){0,3}?(?:reports?|hauls?|tons|loads|tickets?)\b|\bfill(?:s|ing)?\s+(?:it|(?:my|the|this|that)\s+(?:[\w:'-]+\s+){0,3}?(?:reports?|hauls?))\s+(?:in|out)\b/i.test(t)
    || /\bclear(?:s|ing)?\s+(?:the\s+|my\s+)?(?:tons|loads|tickets?|notes|start|end)\b/i.test(t) },
  // A sale draft saved, or a field of it cleared.
  'quarry-sales': { test: t => /\b(?:clear|clears|clearing|blank|blanks|blanking)\s+(?:out\s+)?(?:the\s+|my\s+)?(?:[\w-]+\s+){0,2}?(?:payment|price|tons|customer|product|location|pit|employee)\b/i.test(t)
    || SAVED(t, SALE_SAVE_HEADS) },
  // A supplier merged into another (G6) is its rename; a detail of it cleared.
  supplier: { test: t => /\bmerg(?:e|es|ing)\b/i.test(t) || SUPPLIER_CLEAR.test(t) },
  // A Manage Lists entry's field cleared (G6).
  'pick-list': PICK_LIST_CLEAR,
  payroll: /\bpre-?cod(?:e|es|ing)\b|\bcod(?:e|es|ing)\s+(?:[\w.-]+'s|it|this|that|the)\b|\bsend(?:s|ing)?\b(?!\s+(?:me|us)\b)(?:[^.?!]|\.(?=\S)){0,80}?\b(?:to\s+(?!me\b|us\b)[\w@.'-]|for\s+(?:approval|review|sign[\s-]?off)\b)|\b(?:refresh|refreshes|refreshing|re-?pull(?:s|ing)?|re-?price[sd]?|re-?pricing|re-?run(?:s|ning)?)\b/i,
};
// The report family's field clears are changes too ("clear the report footer").
const REPORT_VERBS = FAMILY_VERBS.report;
FAMILY_VERBS.report = { test: t => REPORT_VERBS.test(t) || REPORT_CLEAR.test(t) };
// A family's own delete words (G3): a safety document is archived (its only
// delete), vacation hours are cleared. They count for that family alone.
const FAMILY_DELETE_RE = {
  safety: /\barchiv(?:e|es|ing)\b/i,
  vacation: /\bclear(?:s|ing)?\b/i,
};
const FAMILY_DELETE_WORD = {
  safety: /^archiv(?:e|es|ing)$/,
  vacation: /^clear(?:s|ing)?$/,
};
// "Show Hillview Lot on the scheduler board" asks for a row to be shown: not a
// question, as "show me the board" is.
const SHOW_NOT = new Set(['me', 'us', 'all', 'every', 'everything', 'everyone', 'what', 'who', 'which', 'how', 'where', 'when', 'jobs', 'my', 'our', 'any']);
function showOnBoard(t) {
  const m = /^\s*show\s+(\S+)/i.exec(t);
  if (!m || SHOW_NOT.has(m[1].toLowerCase().replace(/[^a-z']/g, ''))) return false;
  return verbObjectTail(t.replace(/^\s+/, ''), 'show', /^(?:on|onto)\s+(?:the\s+)?(?:scheduler(?:'s)?\s+)?board\b/i);
}
// "the link", "a link", "send me the link": the noun, not the verb (as
// NOUN_USE_RE reads "set", "update" and "record"). Only the family verb test
// reads the text without them: a delete's object still sees "link" (FIELD_WORDS).
const LINK_NOUN_RE = /\b(the|a|an|any|some|no|this|that|these|those|my|our|your|their|its|each|every|new|share|sharing|download|direct|web)\s+links?\b|\b(send|sends|sending|give|gives|giving|share|shares|sharing|copy|copies|copying|get|gets|getting|email|emails|text|texts|paste|post|need|want|have)\s+(?:(?:me|us|him|her|them|you)\s+)?links?\b/gi;
// …and any message that asks for an order to be raised (a create verb and a
// PO noun) and names Procurement or rows: "make a PO for the Rebar #4 row on
// the procurement sheet", "raise one PO for the rebar rows". The plain
// purchase-order tools are offered beside it, as before.
const PO_CREATE_RE = /\b(?:create|creates|creating|raise|raises|raising|make|makes|making)\b/i;
const PO_WORD_RE = /\bp\.?o\.?s?\b|\bpurchase[\s-]+orders?\b/i;
const ROWS_WORD_RE = /\bprocurement\b|\brows?\b|\blines?\b/i;
const TS_NAMED_RE = /\btime\s*-?\s*sheets?\b|\btime\s+entr|\blunch\b/i;
const G5_PO_RE = /\bp\.?o\.?s?\b|\bpurchase[\s-]+orders?\b|\bpo[\s#-]*\d+\b/i;
function familyNamed(f, g, ctx) {
  // PR 5 G7: a contact, a phone, an email or a sale named in the CRM, or
  // beside a word only the CRM keeps (an opportunity, the sales pipeline, a
  // lead contact), is the CRM's.
  if (CRM_HIDES.has(f) && (CRM_WORD.test(g) || CRM_STRONG.test(g))) return false;
  if (f === 'equipment-hours') return FAMILY_NOUNS[f].test(g) && !EQUIP_NOT_SETTING.test(g);
  if (f === 'report') return reportNamed(g, ctx);
  // Entries on Procurement's sheet are its rows, not one's timesheet's.
  if (f === 'timesheet' && FAMILY_NOUNS.procurement.test(g) && !TS_NAMED_RE.test(g)) return false;
  // …nor a fuel entry's or a sale's (G5): "delete my Tuesday sale draft".
  if (f === 'timesheet' && (FUEL_NOUN.test(g) || FAMILY_NOUNS['quarry-sales'].test(g)) && !TS_NAMED_RE.test(g)) return false;
  // A sale's tons and loads are a sale's; hours are a timesheet's (a haul report has none).
  if (f === 'driver' && (FAMILY_NOUNS['quarry-sales'].test(g) || TS_NAMED_RE.test(g) || /\bhours?\b/i.test(g))) return false;
  // …and a crushing line's loads and tons are the Quarry page's (7B-0).
  if (f === 'driver' && QUARRY_NOT_DRIVER.test(g)) return false;
  // Fuel on a purchase order is the order's.
  if ((f === 'fuel' || f === 'fuel-admin') && G5_PO_RE.test(g)) return false;
  // Fuel on a crushing or daily tracking line is the Quarry page's (7B-0),
  // unless one's own fuel record is named.
  if ((f === 'fuel' || f === 'fuel-admin') && QUARRY_LINE_WORDS.test(g) && !FUEL_RECORD_NAMED.test(g)) return false;
  if (f === 'report-contact' && !SUPPLIER_NAMED_RE.test(g) && FAMILY_NOUNS['supplier-contact'].test(g)) return true;
  // A report contact named as one is never a supplier's.
  if (f === 'supplier-contact' && !SUPPLIER_NAMED_RE.test(g) && FAMILY_NOUNS['report-contact'].test(g)) return false;
  if (FAMILY_NOUNS[f].test(g)) return true;
  return f === 'po-from-procurement' && PO_CREATE_RE.test(g) && PO_WORD_RE.test(g) && ROWS_WORD_RE.test(g);
}

// What a delete word is about, per row family. The delete word's object runs
// to the first preposition of its clause; its last word is the head noun.
const FUEL_ENTRY_WORDS = ['entry', 'entries', 'draft', 'drafts', 'fill-up', 'fill-ups', 'fillup', 'fillups', 'up', 'ups', 'submission', 'submissions', 'fuel'];
const RECORD_NOUNS = {
  procurement: new Set(['row', 'rows', 'line', 'lines', 'item', 'items', 'material', 'materials', 'entry', 'entries']),
  'supplier-contact': new Set(['contact', 'contacts']),
  doc: new Set(['file', 'files', 'document', 'documents', 'doc', 'docs', 'photo', 'photos', 'drawing', 'drawings', 'picture', 'pictures']),
  deadline: new Set(['deadline', 'deadlines']),
  vacation: new Set(['vacation', 'hours', 'allowance', 'allowances', 'bank', 'pto', 'figure', 'figures']),
  report: new Set(['report', 'reports', 'template', 'templates', 'schedule', 'schedules']),
  'report-contact': new Set(['contact', 'contacts']),
  safety: new Set(['document', 'documents', 'doc', 'docs', 'talk', 'talks', 'form', 'forms']),
  timesheet: new Set(['entry', 'entries', 'timesheet', 'timesheets', 'draft', 'drafts', 'day', 'days', 'hours', 'shift', 'shifts']),
  // G5. A haul's report is never deleted from chat (the driver page has no delete).
  fuel: new Set(FUEL_ENTRY_WORDS),
  'fuel-admin': new Set(FUEL_ENTRY_WORDS.concat(['vehicle', 'vehicles', 'truck', 'trucks', 'match', 'matches', 'statement', 'statements'])),
  // 7B-3: a Sales Tracking line too (a line, row, load or scale-house submission).
  'quarry-sales': new Set(['sale', 'sales', 'draft', 'drafts', 'entry', 'entries', 'ticket', 'tickets', 'line', 'lines', 'row', 'rows', 'load', 'loads',
    'submission', 'submissions', 'scaleticket']),
  // G6: an entry of a Manage Lists list ("the Synthetic field type", "cost
  // code 02-100"), a supplier.
  'pick-list': new Set(['entry', 'entries', 'type', 'types', 'class', 'classes', 'code', 'codes']),
  supplier: new Set(['supplier', 'suppliers', 'vendor', 'vendors']),
};
// "…from Copperline Supply's contacts", "…from procurement": a list the record is taken off.
const CONTAINER_RE = {
  procurement: /\bprocurement\b|\bmaterials?\s+list\b|\bsheet\b/,
  'supplier-contact': /\bcontacts?\b/,
  doc: /\bdocuments?\b|\bdocs\b/,
  deadline: /\bdeadlines?\b|\bhome\s+tab\b/,
  vacation: /\bvacation\b|\ballowances?\b/,
  report: /\b(?:custom|auto|automatic|scheduled)\s+reports\b|\breport\s+schedules\b/,
  'report-contact': /\bcontacts\b/,
  safety: /\bsafety\s+(?:docs|documents)\b|\btoolbox\s+talks\b/,
  'pick-list': /\bmanage\s+lists?\b|\bpick[\s-]*lists?\b|\b(?:employees?|equipment|machines?|cost\s+codes?)\s+list\b|\bfield\s+types\b|\bjob\s+classes\b|\binfill\s+types\b|\bcost\s+codes\b|\broster\b/,
  supplier: /\bsuppliers?\s+(?:list|tab)\b|\bvendors?\s+list\b|\blist\s+of\s+(?:suppliers|vendors)\b|\bsuppliers\b|\bvendors\b/,
  // None for one's timesheet (G4): "remove the drive from my timesheet" takes
  // a field off an entry. The entry itself is named (timesheetDeletes).
};
// A file named by its type ("Geotech Report.pdf") is a file.
const FILE_NAME_RE = /\.(?:pdf|docx?|xlsx?|csv|pptx?|png|jpe?g|heic|gif|tiff?|txt|dwg|zip)$/;
// "Remove the Geotech file from PO-0012": a file taken off an order (a
// change), not deleted. Only "remove": "delete it from the order" still says
// delete.
const OFF_AN_ORDER = /^(?:p\.?o\.?s?|po[#-]?\d+|#?\d+|orders?|purchase|deliver(?:y|ies)|procurement|line|lines|row|rows)$/;
// One record named after the preposition ("from the Rebar #4 row", "from the
// Dana Lee contact"): what is removed is a field of it, not the record.
const ONE_RECORD = new Set(['row', 'line', 'item', 'entry', 'contact', 'material', 'file', 'document', 'doc', 'photo', 'drawing', 'deadline']);
// …and for the G3 families, a report, a schedule or a talk named after "from"
// ("remove the logo from the Weekly report"): a part of it, not the record.
const ONE_RECORD_G3 = new Set(['report', 'schedule', 'talk', 'branding']);
// …and G4's own entries: "do not delete my Tuesday draft" deletes nothing.
const G3_DELETE_FAMILIES = new Set(['vacation', 'report', 'report-contact', 'safety', 'timesheet', 'fuel', 'fuel-admin', 'quarry-sales']);
// A field's name as the head of the object: "the lead time", "the phone number".
const FIELD_WORDS = new Set(['time', 'times', 'date', 'dates', 'number', 'numbers', 'no', '#', 'quote', 'quotes', 'status', 'quantity',
  'quantities', 'qty', 'unit', 'units', 'vendor', 'vendors', 'supplier', 'suppliers', 'email', 'emails', 'e-mail', 'phone', 'phones',
  'name', 'names', 'code', 'codes', 'link', 'sca', 'agreement', 'cell', 'cells', 'field', 'fields', 'value', 'values', 'po', 'address',
  'note', 'notes', 'days']);
const PREPS = new Set(['from', 'on', 'in', 'at', 'of', 'for', 'off', 'to', 'under', 'with', 'about', 'by', 'between', 'into']);
const DELETE_WORD = /^(?:deletes?|deleting|removes?|removing|void(?:s|ing)?|erases?|erasing)$/;
const CLAUSE_SPLIT = /[,;:!?]|\.(?=\s|$)|\s(?:and|then|also|but|plus)\s/i;

function clauseWords(c) {
  return c.toLowerCase().replace(/[\u2018\u2019]/g, "'").split(/\s+/)
    .map(w => w.replace(/^[^a-z0-9#@]+|[^a-z0-9#@]+$/g, '').replace(/'s$/, '')).filter(Boolean);
}

/**
 * Each delete word in the typed text, with its object: { i, w, obj, head, p,
 * container, containerHead, only, del } per occurrence ("only": the family a
 * family's own delete word is for; "del": a delete word of every family).
 */
// "Please do not archive the Ladder Safety document": the delete word negated.
const NEGATION = /^(?:not|never|don't|dont|do'nt|doesn't|didn't|won't|shouldn't|cannot|can't)$/;
// G6: the pieces of a text and what split them, so a list of records the
// split cut ("delete the rebar and mesh rows on the sheet") is read whole.
const CLAUSE_SPLIT_KEEP = new RegExp(`(${CLAUSE_SPLIT.source})`, 'i');
const LIST_SEP = /^\s*(?:,|\sand\s)\s*$/i;
const LIST_MAX_WORDS = 16;

/**
 * A delete word's object that ends its clause with no preposition, where the
 * clause was cut at a list's "and" or comma: the object read on through the
 * list to the first preposition ("the rebar and mesh rows"), as one more
 * object (ext). Its head must be a family's record noun to count (deleteTargets).
 */
function listObject(pieces, ci, w, i, start, only) {
  const words = w.slice();
  // Each member of the list as typed ("the rebar", "mesh rows"): a list of
  // fields ("the SCA status and dates ordered") is no list of records.
  const members = [w.slice(start)];
  let k = ci + 1;
  let prepAt = -1;
  while (k + 1 < pieces.length && LIST_SEP.test(pieces[k] || '') && words.length - start < LIST_MAX_WORDS) {
    const nw = clauseWords(pieces[k + 1] || '');
    const at = nw.findIndex(x => PREPS.has(x));
    if (at >= 0) { prepAt = words.length + at; words.push(...nw); members.push(nw.slice(0, at)); break; }
    words.push(...nw);
    members.push(nw);
    k += 2;
  }
  const p = prepAt >= 0 ? prepAt : words.length;
  const obj = words.slice(start, p);
  if (obj.length <= w.length - start) return null;
  let q = p + 1;
  while (q < words.length && !PREPS.has(words[q])) q++;
  const container = words.slice(p + 1, q);
  return { i, w: words, obj, head: obj[obj.length - 1], p, container, containerHead: container[container.length - 1] || '', only, del: !only,
    neg: i > 0 && NEGATION.test(w[i - 1]), ext: true, members: members.filter(m => m.length) };
}

function deleteObjects(text) {
  const out = [];
  const pieces = String(text || '').split(CLAUSE_SPLIT_KEEP);
  for (let ci = 0; ci < pieces.length; ci += 2) {
    const clause = pieces[ci];
    const w = clauseWords(clause || '');
    for (let i = 0; i < w.length; i++) {
      let start = -1;
      // A family's own delete word ("archive", "clear") is that family's alone.
      let only = null;
      if (DELETE_WORD.test(w[i])) start = i + 1;
      else if (w[i] === 'get' && w[i + 1] === 'rid' && w[i + 2] === 'of') start = i + 3;
      else {
        only = Object.keys(FAMILY_DELETE_WORD).find(f => FAMILY_DELETE_WORD[f].test(w[i])) || null;
        if (only) start = i + 1;
      }
      if (start < 0) continue;
      let p = start;
      while (p < w.length && !PREPS.has(w[p])) p++;
      const obj = w.slice(start, p);
      if (!obj.length) continue;
      let q = p + 1;
      while (q < w.length && !PREPS.has(w[q])) q++;
      const container = w.slice(p + 1, q);
      out.push({ i, w, obj, head: obj[obj.length - 1], p, container, containerHead: container[container.length - 1] || '', only, del: !only,
        neg: i > 0 && NEGATION.test(w[i - 1]) });
      if (p === w.length) {
        const ext = listObject(pieces, ci, w, i, start, only);
        if (ext) out.push(ext);
      }
    }
  }
  return out;
}

// "Clear up the vacation questions", "clear my head", "clear the air": no
// record cleared. A vacation record's delete names it as its object's head
// ("clear jordan.m's vacation", "delete the 2027 hours").
const NOT_CLEARED = new Set(['up', 'my', 'your', 'our', 'head', 'air', 'mind']);
const vacationObject = o => RECORD_NOUNS.vacation.has(o.head) && !NOT_CLEARED.has(o.obj[0]) && !o.obj.includes('air') && !o.obj.includes('head');
/** "clear <a login's> vacation (hours, PTO, allowance)": a vacation record cleared. */
function vacationCleared(text) {
  return deleteObjects(text).some(o => o.only === 'vacation' && vacationObject(o));
}
/** An object that ends on a Safety Center record named as one ("… safety document", "… toolbox talk"). */
const safetyOwn = o => RECORD_NOUNS.safety.has(o.head) && FAMILY_NOUNS.safety.test(o.obj.slice(-2).join(' '));

/**
 * Which report delete the object names (G3): a schedule ("the … schedule",
 * "the scheduled report", "the … emails") is a schedule's delete, Custom
 * Reporting's or an Auto Report's; an auto report is an Auto Report's; else
 * the saved report's own.
 */
function reportDeleteKinds(o) {
  const words = o.obj;
  if (words.some(x => /^auto(?:matic|mated)?$/.test(x))) return ['autoreport.schedule.delete'];
  if (SCHEDULE_HEADS.has(o.head) || words.includes('scheduled') || /^e-?mails?$/.test(o.head)) return ['custom-schedule.delete', 'autoreport.schedule.delete'];
  return ['custom-report.delete'];
}

// G4: what a delete word names on one's timesheet. An entry is deleted ("my
// Tuesday draft", "the Tuesday entry from my timesheet", "my hours for
// Tuesday"); a field of one is changed: the drive, the machines, the
// supervisor, a kind of hours ("the travel hours", "the overtime hours", "2
// hours"), or anything taken off one entry ("…from my Tuesday draft").
const TS_FIELD_HEADS = new Set(['drive', 'drives', 'driving', 'travel', 'mileage', 'equipment', 'machine', 'machines', 'excavator', 'excavators',
  'loader', 'loaders', 'dozer', 'dozers', 'backhoe', 'roller', 'paver', 'truck', 'trucks', 'pickup', 'haul', 'unit', 'supervisor', 'foreman',
  'note', 'notes', 'comment', 'comments', 'lunch', 'break', 'start', 'end', 'clock', 'job', 'jobs', 'overtime', 'ot']);
const TS_HOURS_KINDS = new Set(['travel', 'drive', 'driving', 'home', 'shop', 'site', 'overtime', 'ot', 'extra', 'lunch', 'break', 'equipment',
  'machine', 'excavator', 'truck', 'haul', 'regular', 'straight', 'double', 'prevailing', 'half']);
const TS_ONE_ENTRY = new Set(['entry', 'draft', 'day', 'shift']);
const TS_ENTRY_WORDS = new Set(['entry', 'entries', 'draft', 'drafts', 'timesheet', 'timesheets', 'shift', 'shifts']);
function timesheetDeletes(o) {
  const { obj, head, containerHead, w, p } = o;
  if (TS_ONE_ENTRY.has(containerHead) && ['from', 'off', 'out', 'on', 'in', 'of'].includes(w[p])) return false;
  if (TS_FIELD_HEADS.has(head)) return false;
  if (head === 'hours' || head === 'hour') {
    const q = obj.length > 1 ? obj[obj.length - 2] : '';
    return !(TS_HOURS_KINDS.has(q) || /^\d/.test(q));
  }
  if (RECORD_NOUNS.timesheet.has(head)) return true;
  if (FIELD_WORDS.has(head)) return false;
  return obj.some(x => TS_ENTRY_WORDS.has(x));
}

// G5: what a delete word names on a fuel entry, a vehicle, a statement match
// or a sale draft. A field taken off one ("the gallons from my Tuesday fuel
// draft", "the VIN from truck 412", "the payment from my sale draft") is a
// change of it, never its delete.
const G5_ONE_RECORD = new Set(['entry', 'draft', 'fill-up', 'fillup', 'up', 'submission', 'sale', 'match', 'statement', 'vehicle', 'truck']);
// G6: a supplier's details and a Manage Lists entry's fields. Taken off with
// a delete word ("remove the website of Bolt Bros from the supplier list",
// "remove Sam Reed's prevailing rate") they are cleared: the entry stays.
const G6_FAMILIES = new Set(['pick-list', 'supplier']);
const G6_FIELD_HEADS = new Set(['website', 'websites', 'url', 'address', 'addresses', 'phone', 'phones', 'state', 'rate', 'rates',
  'cost', 'costs', 'description', 'descriptions']);
// The object ends on such a field ("the web site" too, but not a supplier
// named "… Site").
const g6Field = o => G6_FIELD_HEADS.has(o.head) || (o.head === 'site' && o.obj[o.obj.length - 2] === 'web');
const G5_FAMILIES = new Set(['fuel', 'fuel-admin', 'quarry-sales']);
const G5_FIELD_HEADS = new Set(['gallons', 'gallon', 'meter', 'meters', 'begin', 'beginning', 'end', 'ending', 'mileage', 'odometer', 'miles',
  'card', 'site', 'city', 'state', 'tank', 'type', 'balance', 'mark', 'flag', 'vin', 'plate', 'make', 'model', 'year', 'ifta', 'account',
  'ref', 'refs', 'price', 'tons', 'payment', 'customer', 'product', 'location', 'pit', 'employee', 'resolution', 'tick']);
function g5Deletes(f, o) {
  const { obj, head, containerHead, w, p } = o;
  if (G5_ONE_RECORD.has(containerHead) && ['from', 'off', 'out', 'on', 'in', 'of'].includes(w[p])) return false;
  if (/^\d/.test(containerHead) && w.slice(p + 1).some(x => G5_ONE_RECORD.has(x)) && ['from', 'off', 'out', 'on', 'in', 'of'].includes(w[p])) return false;
  if (G5_FIELD_HEADS.has(head)) return false;
  const nouns = RECORD_NOUNS[f];
  if (nouns.has(head)) return true;
  if (FIELD_WORDS.has(head)) return false;
  return obj.some(x => nouns.has(x));
}
/** Which of the fuel office's deletes the object names: a statement match, a truck off the vehicle list, or a fuel entry. */
const FUEL_ENTRY_HEAD = new Set(FUEL_ENTRY_WORDS);
function fuelAdminDeleteKinds(o) {
  const k = [];
  if (o.obj.some(x => /^(?:match|matches|statement|statements)$/.test(x))) k.push('fuel.match.delete');
  if (o.obj.some(x => /^(?:vehicles?|vins?)$/.test(x)) || (o.obj.some(x => /^trucks?$/.test(x)) && !o.obj.some(x => FUEL_ENTRY_HEAD.has(x)))) k.push('fuel.vehicle.delete');
  if (FUEL_ENTRY_HEAD.has(o.head) || !k.length) k.push('fueladmin.delete');
  return k;
}

/**
 * 7B-3: which of the quarry-sales deletes the object names: one's own sale
 * draft (the Quarry Sales form's), or a Sales Tracking line (a line, row,
 * load or scale ticket, or a sale named with Sales Tracking or the scale
 * house). Both when it names neither, or both (a bare "ticket" or
 * "submission" is either).
 */
const SALES_DELETE_KINDS = ['qsales.delete', 'quarry.sale.delete'];
const SALES_LINE_HEAD = /^(?:lines?|rows?|loads?|scaleticket)$/;
function salesDeleteKinds(o) {
  const draft = o.obj.some(x => /^drafts?$/.test(x));
  const line = o.obj.some(x => SALES_LINE_HEAD.test(x)) || /\bsales?\s+tracking\b|\bscale[\s-]*house\b/.test(o.w.slice(o.i).join(' '));
  if (draft && !line) return ['qsales.delete'];
  if (line && !draft) return ['quarry.sale.delete'];
  return SALES_DELETE_KINDS;
}

// The word before a record noun that says whose record it is, where two
// families keep the noun: "the procurement entry", "the fuel entry", "the
// sale draft", "the timesheet draft". Fuel's and the fuel office's records
// are the same entries, as a supplier's and a report's contacts share a noun.
const HEAD_OWNER = { procurement: /^procurement$/, timesheet: /^(?:timesheets?|time)$/, fuel: /^fuel$/, 'fuel-admin': /^fuel$/, 'quarry-sales': /^(?:sales?|quarry|tracking|house|scale|weigh)$/ };
const SIBLING = { fuel: 'fuel-admin', 'fuel-admin': 'fuel', 'supplier-contact': 'report-contact', 'report-contact': 'supplier-contact' };
/**
 * Does the object's head name a record of another family typed in the
 * message, never one of `f`'s? Its head is the other's record noun and not
 * `f`'s ("delete the Timesheet binder procurement row", "the Fuel cans
 * file", "the Fuel policy deadline"), or a noun both keep with the other's
 * word before it ("the Timesheet binder fuel entry", "the Fuel cans sale
 * draft"). A word of `f`'s in the record's name then opens no delete of `f`'s.
 * A record taken off `f`'s own list by name is always `f`'s to delete, whatever
 * its name ends on ("delete the Diesel Fuel entry from procurement", "the Shop
 * Drawings from the procurement sheet").
 */
function headOfAnother(f, o, families) {
  if (['from', 'off', 'out', 'on', 'in'].includes(o.w[o.p]) && CONTAINER_RE[f] && CONTAINER_RE[f].test(o.w.slice(o.p + 1).join(' '))) return false;
  const own = RECORD_NOUNS[f];
  const others = families.filter(x => x !== f && x !== SIBLING[f] && RECORD_NOUNS[x]);
  if (!own.has(o.head)) return others.some(x => RECORD_NOUNS[x].has(o.head));
  const q = o.obj.length > 1 ? o.obj[o.obj.length - 2] : '';
  if (!q || (HEAD_OWNER[f] && HEAD_OWNER[f].test(q))) return false;
  return others.some(x => RECORD_NOUNS[x].has(o.head) && HEAD_OWNER[x] && HEAD_OWNER[x].test(q));
}

/** The row families a delete word in the typed text is about (see RECORD_NOUNS), and for the report family which of its deletes. */
function deleteTargets(text, families) {
  const out = new Set();
  const kinds = {};
  if (!families.length) return { families: [], kinds };
  const add = (f, o) => {
    out.add(f);
    if (f === 'report') kinds.report = [...new Set((kinds.report || []).concat(reportDeleteKinds(o)))];
    if (f === 'fuel-admin') kinds[f] = [...new Set((kinds[f] || []).concat(fuelAdminDeleteKinds(o)))];
    if (f === 'quarry-sales') kinds[f] = [...new Set((kinds[f] || []).concat(salesDeleteKinds(o)))];
  };
  for (const o of deleteObjects(joinScaleName(text))) {
    const { w, i, obj, head, p, container, containerHead, only } = o;
    // "remove the contact from the Rebar #4 row": a field of that row. A
    // change order on a bid line is the line's own record, never a field of
    // it (PR 4 G4: "delete change order 2 on the bid line for cost code 2100 /
    // 05", "… from the 2100 / 05 bid line"): the bid line's delete, no other.
    const coOnLine = ONE_RECORD.has(containerHead) && families.includes('bid-line') && obj.some(x => /^changeorders?$/.test(x));
    if (ONE_RECORD.has(containerHead) && !coOnLine) continue;
    const rest = w.slice(p).join(' ');
    const removing = /^remov/.test(w[i]);
    // "remove the Geotech Report.pdf from the Submittals folder": out of a
    // folder (the tab offers no such move), never the file's delete.
    const outOfFolder = removing && ['from', 'off', 'out'].includes(w[p]) && w.slice(p + 1).some(x => /^folders?$/.test(x));
    for (const f of families) {
      const nouns = RECORD_NOUNS[f];
      if (!nouns) continue;
      if (only && only !== f) continue;
      if (coOnLine && f !== 'bid-line') continue;
      // A list read on past its clause (G6) counts only when it ends on the
      // family's record noun, or is taken off the family's list by name; and
      // never when a member of it is a field ("remove the SCA status and dates
      // ordered from the procurement sheet", "the vendor and contact"): those
      // clear cells. Taken off a list by name, no member may name a field at all
      // ("the dates needed and ordered from the sheet").
      if (o.ext) {
        const fieldy = x => FIELD_WORDS.has(x) || (G5_FAMILIES.has(f) && G5_FIELD_HEADS.has(x)) || (f === 'timesheet' && TS_FIELD_HEADS.has(x))
          || (G6_FAMILIES.has(f) && G6_FIELD_HEADS.has(x));
        const members = o.members || [];
        if (members.some(m => fieldy(m[m.length - 1]))) continue;
        if (!nouns.has(head)) {
          if (!(['from', 'off', 'out'].includes(w[p]) && CONTAINER_RE[f] && CONTAINER_RE[f].test(w.slice(p).join(' ')))) continue;
          if (members.some(m => m.some(fieldy))) continue;
        }
      }
      // A G3 record's delete asked not to be done is no delete of it.
      if (G3_DELETE_FAMILIES.has(f) && o.neg) continue;
      if (G3_DELETE_FAMILIES.has(f) && ONE_RECORD_G3.has(containerHead) && ['from', 'off', 'out', 'in'].includes(w[p])) continue;
      // "remove the Ladder talk from the injury rate": left out of the rate, not
      // archived; nor is a Safety Center document deleted ("remove the ladder
      // and trench safety documents from the sign rate").
      if ((f === 'safety' || f === 'doc') && ['from', 'off', 'out'].includes(w[p]) && container.includes('rate')) continue;
      // "delete the Timesheet policy safety document": a Safety Center
      // document named as one is the Safety Center's, whatever its name holds.
      if (f !== 'safety' && safetyOwn(o)) continue;
      if (f === 'doc' && removing && ['from', 'off'].includes(w[p]) && container.some(x => OFF_AN_ORDER.test(x))) continue;
      if (f === 'doc' && outOfFolder) continue;
      if (headOfAnother(f, o, families)) continue;
      // G8: a construction template's or a Scale of Economy entry's delete (g8Deletes).
      if (G8_FAMILIES.has(f)) { if (g8Deletes(f, o)) add(f, o); continue; }
      if (f === 'scheduler-booking') { if (sbDeleteKind(o)) { add(f, o); kinds[f] = sbKinds(o, kinds[f]); } continue; }
      // PR 4 G6: a Construction Schedule row's delete (csRowDeletes).
      if (f === 'conschedule') { if (csRowDeletes(o)) add(f, o); continue; }
      if (f === 'pick-list' && families.includes('scale') && g8Deletes('scale', o)) continue;
      // Vacation hours are named as the object's head, never only somewhere
      // in it ("clear up the vacation questions").
      if (f === 'vacation') { if (vacationObject(o)) add(f, o); continue; }
      if (f === 'timesheet') { if (timesheetDeletes(o)) add(f, o); continue; }
      if (f === 'fuel' || f === 'fuel-admin' || f === 'quarry-sales') { if (g5Deletes(f, o)) add(f, o); continue; }
      if (G6_FAMILIES.has(f) && g6Field(o)) continue;
      // F0: one job's own Field Type or Scope of Work is that job's box, never the list's entry (cardBoxDelete).
      if (f === 'pick-list' && cardBoxDelete(o)) continue;
      if (f === 'crm') { if (crmDeletes(o)) add(f, o); continue; }
      if (nouns.has(head)) { add(f, o); continue; }
      // "delete the link between the Geotech Report.pdf and PO-0042": the link, not the file.
      if (FIELD_WORDS.has(head) || (f === 'doc' && obj.some(x => x === 'link' || x === 'links'))) continue;
      if (f === 'doc' && obj.some(x => FILE_NAME_RE.test(x))) { add(f, o); continue; }
      if (obj.some(x => nouns.has(x)) || (CONTAINER_RE[f] && CONTAINER_RE[f].test(rest))) add(f, o);
    }
  }
  // 7B-3: a quarry sale named as neither a draft nor a Sales Tracking line keeps both deletes, as before.
  if (kinds['quarry-sales'] && SALES_DELETE_KINDS.every(k => kinds['quarry-sales'].includes(k))) delete kinds['quarry-sales'];
  return { families: families.filter(f => out.has(f)), kinds };
}
function deleteFamilies(text, families) {
  return deleteTargets(text, families).families;
}
const FAMILY_KINDS = {
  procurement: ['procurement.delete'],
  'supplier-contact': ['supplier-contacts.delete'],
  'po-from-procurement': ['po.from-procurement.undo'],
  doc: ['docs.delete', 'docs.folder.delete'],
  deadline: ['deadline.delete'],
  'equipment-hours': [],
  people: [],
  vacation: ['vacation.clear-hours'],
  report: ['custom-report.delete', 'custom-schedule.delete', 'autoreport.schedule.delete'],
  'report-contact': ['report-contact.delete'],
  safety: ['safety.document.archive'],
  'scheduler-board': [],
  timesheet: ['timesheet.delete-own-draft'],
  payroll: [],
  fuel: ['fuel.delete-draft'],
  'fuel-admin': ['fueladmin.delete', 'fuel.vehicle.delete', 'fuel.match.delete'],
  driver: [],
  'quarry-sales': ['qsales.delete', 'quarry.sale.delete'],
  'pick-list': ['list.entry.delete'],
  supplier: ['supplier.delete'],
};

// ── PR 5 G7: the CRM ─────────────────────────────────────────────────────────
// A division's CRM (crm): its contacts, companies and schools, opportunities,
// Turf's fields, and Turf's CRM pick lists. Named by "CRM", by a CRM tab or
// list, or by a word only the CRM keeps (an opportunity, a prospect, the sales
// pipeline, a lead contact). A school, a lead, a deal or a pipeline opens it
// only where no job, order, row, file or other record is named ("the school
// job's deadline", "the lead time on the rebar row"). Lucius's scans never
// (D7). With "CRM" typed, a contact, a phone, an email or a sale is the CRM's,
// not a supplier's, a report's, the Team Directory's or Quarry Sales'; so is
// one beside a word only the CRM keeps.
const CRM_WORD = /\bcrm\b/i;
const CRM_HIDES = new Set(['supplier-contact', 'report-contact', 'people', 'quarry-sales']);
const CRM_STRONG = /\bopportunit(?:y|ies)\b|\bprospects?\b|\bsales\s+pipeline\b|\blead\s+contacts?\b|\b(?:people|companies|schools|opportunities|fields)\s+tab\b/i;
const CRM_WEAK = /\bschools?\b|\bpipeline\b|\b(?:a|an|the|this|that|these|those|new|hot|warm|cold|my|our|sales|qualified)\s+(?:[\w.'&-]+\s+){0,2}?(?:leads?|deals?)\b(?!\s+(?:times?|paint|foreman|foremen|hand|hands|man|men|operator|carpenter|driver|tech|crew|laborer|worker|abatement|pipe|flashing)\b)/i;
const CRM_ELSEWHERE = /\bjobs?\b|\bprojects?\b|\bbids?\b|\bdaily\b|\bp\.?o\.?s?\b|\bpurchase[\s-]+orders?\b|\bpo[\s#-]*\d+\b|\borders?\b|\bdeliver(?:y|ies)\b|\binvoices?\b|\btickets?\b|\bprocurement\b|\brows?\b|\blines?\b|\bdeadlines?\b|\btime\s*-?\s*sheets?\b|\bfuel\b|\bschedul\w*|\bdocuments?\b|\bfiles?\b|\bfolders?\b|\bsafety\b|\breports?\b|\bsuppliers?\b|\bvendors?\b|\bpayroll\b|\bcrew\b|\bboard\b/i;
function crmNamed(t) {
  if (/\blucius\b/i.test(t)) return false;
  if (CRM_WORD.test(t) || CRM_STRONG.test(t)) return true;
  return CRM_WEAK.test(t) && !CRM_ELSEWHERE.test(t);
}
FAMILY_NOUNS.crm = { test: t => crmNamed(t) };
// A CRM field cleared ("blank the win % on Northfield"), a record put in it.
const CRM_CLEAR = CLEAR_FIELD('win|stage|status|priority|tag|close\\s+date|loss\\s+reason|source|lead\\s+contact|turf\\s+product|contact\\s+type|field\\s+(?:type|size)|title|linkedin|website|web\\s+site|phone|e-?mail|address|city|zip|county|state|description|notes|value|enrollment|territory|interest');
const CRM_PUT = /\b(?:put|puts|putting)\b(?:[^.?!]|\.(?=\S)){0,80}?\b(?:in|into|on|onto)\s+(?:the\s+|our\s+)?crm\b/i;
FAMILY_VERBS.crm = { test: t => CRM_CLEAR.test(t) || CRM_PUT.test(t) };
RECORD_NOUNS.crm = new Set(['contact', 'contacts', 'person', 'people', 'company', 'companies', 'school', 'schools', 'opportunity', 'opportunities',
  'deal', 'deals', 'lead', 'leads', 'prospect', 'prospects', 'field', 'fields', 'record', 'records', 'entry', 'entries']);
const CRM_LISTS_RE = /\b(?:contact|org|organi[sz]ation|field)\s+types\b|\bturf\s+products\b|\b(?:opportunity\s+)?sources\b|\bloss\s+reasons\b|\blead\s+contacts\b|\b(?:pick\s+)?lists?\b/;
CONTAINER_RE.crm = new RegExp(`\\bcrm\\b|\\b(?:sales\\s+)?pipeline\\b|\\b(?:people|companies|schools|opportunities|fields)\\s+(?:tab|list)\\b|${CRM_LISTS_RE.source}`);
// One record after the preposition ("from the Northfield opportunity"): a field of it is cleared.
const CRM_ONE_RECORD = new Set(['contact', 'person', 'company', 'school', 'opportunity', 'deal', 'lead', 'prospect', 'field', 'record', 'entry']);
// A record's field as the object's head ("the win %", "the close date").
const CRM_FIELD_HEADS = new Set(['name', 'names', 'date', 'dates', 'size', 'year', 'domain', 'interest', 'stage', 'status', 'priority', 'tag', 'tags',
  'value', 'values', 'title', 'note', 'notes', 'description', 'email', 'e-mail', 'phone', 'number', 'website', 'url', 'address', 'city', 'state', 'zip',
  'county', 'linkedin', 'enrollment', 'territory', 'win', 'pct', 'percent', 'percentage', 'id', 'page', 'level', 'sector', 'athletics', 'site']);
// A pick list's field ("the field type"), or a value of its list with the value
// named before it ("the Hybrid field type", "the Pat Doe lead contact").
const CRM_LIST_PHRASES = [['contact', 'type'], ['org', 'type'], ['organisation', 'type'], ['organization', 'type'], ['field', 'type'],
  ['turf', 'product'], ['product'], ['opportunity', 'source'], ['source'], ['loss', 'reason'], ['reason'], ['lead', 'contact']];
const CRM_DETS = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'our', 'my']);
function crmListValue(o) {
  const ws = o.obj.filter(x => !CRM_DETS.has(x)).map((x, i, a) => (i === a.length - 1 ? x.replace(/s$/, '') : x));
  for (const ph of CRM_LIST_PHRASES) {
    if (ws.length < ph.length || ph.some((x, i) => ws[ws.length - ph.length + i] !== x)) continue;
    return ws.length > ph.length ? 'value' : 'field';
  }
  return null;
}
/** Is the delete word's object a CRM record, or a value of a CRM pick list (never a field of one)? */
function crmDeletes(o) {
  const { obj, head, containerHead, w, p } = o;
  if (o.neg) return false;
  if (['from', 'off', 'out', 'on', 'in', 'of'].includes(w[p]) && CRM_ONE_RECORD.has(containerHead)) return false;
  const listed = crmListValue(o);
  if (listed) return listed === 'value';
  const off = ['from', 'off', 'out'].includes(w[p]);
  const rest = w.slice(p + 1).join(' ');
  if (off && CRM_LISTS_RE.test(rest)) return !CRM_FIELD_HEADS.has(head) || head === 'value' || head === 'values';
  if (CRM_FIELD_HEADS.has(head)) return false;
  if (RECORD_NOUNS.crm.has(head)) return true;
  if (off && CONTAINER_RE.crm.test(rest)) return true;
  if (FIELD_WORDS.has(head)) return false;
  return obj.some(x => RECORD_NOUNS.crm.has(x));
}
FAMILY_KINDS.crm = ['crm.person.delete', 'crm.company.delete', 'crm.opportunity.delete', 'crm.field.delete', 'crm.list.delete'];

const DELETE_KINDS = PO_DELETE_KINDS.concat(...Object.values(FAMILY_KINDS));

// ── PR 5 G8: Construction Schedule templates and Scale of Economy entries ────
// Added after the families before them, and reading nothing of theirs: every
// phrase that names neither reads exactly as before.
//
// schedule-template: a construction (schedule) template, a schedule's or task
// list's template, a template of, for or from a schedule, a schedule saved
// as or turned into a template. Never a report's template (report), the bid
// import's download template, the Scheduler's crew, trucking or email
// schedules, nor a template applied to, put on or taken off a schedule or job
// (that schedule's own change). "Template" alone names no family: a report
// and the bid import keep templates too. The family has two changes only, a
// template made from a schedule and one deleted: it opens for those, never
// for a rename, an edit, a part taken off one or a delete asked not to be
// done (no tool makes those).
const TPL_NAMED = new RegExp([
  /\b(?:construction|cs)\s+(?:schedule\s+)?templates?\b/,
  /(?<!\breport\s)\b(?:schedule|task[\s-]*list)\s+templates?\b/,
  /\btemplates?\s+(?:of|for|from)\s+(?:(?:the|a|an|this|that|its|my|our|their)\s+)?(?:[\w'.#&-]+\s+){0,5}?(?:construction\s+)?(?:schedule|task[\s-]*list)\b/,
  /\b(?:schedule|task[\s-]*list)\b(?:[^.?!]|\.(?=\S)){0,80}?\b(?:as|into)\s+(?:(?:a|an|the|our|my)\s+)?(?:new\s+)?(?:construction\s+)?templates?\b/,
  /\btemplates?\b(?=(?:[^.?!]|\.(?=\S))*\bconstruction\s+schedules?\b)|\bconstruction\s+schedules?\b(?=(?:[^.?!]|\.(?=\S))*\btemplates?\b)/,
].map(r => r.source).join('|'), 'i');
const TPL_NOT = /\breport\s+templates?\b|\btemplates?\s+(?:of|for)\s+(?:(?:the|a|an|this|that|my|our)\s+)?(?:[\w'.#&-]+\s+){0,3}?reports?\b|\bdownload\s+templates?\b|\b(?:crews?|trucking|trucks?|haul(?:ing)?|e-?mails?|reports?|deliver(?:y|ies)|billing|payments?|payroll|shifts?|vacations?|maintenance|equipment|scheduler)\s+(?:schedules?|templates?)\b/i;
const TPL_APPLIED = /\bappl(?:y|ies|ying)\s+(?:(?:the|a|an|this|that|my|our)\s+)?(?:[\w'.#&-]+\s+){0,5}?templates?\b|\btemplates?\b(?:[^.?!]|\.(?=\S)){0,80}?\b(?:to|onto|into|on)\s+(?:(?:the|a|an|this|that|my|our|its|their)\s+)?(?:[\w'.#&-]+\s+){0,5}?(?:construction\s+)?(?:schedules?|jobs?|projects?|task[\s-]*lists?)\b/i;
// A template "on (or in) the construction schedule" asked to be deleted: the
// tab its menus are on, never a schedule it is put on.
const TPL_ON_TAB = /\b(templates?)\s+(?:on|in)\s+(?:the\s+)?construction\s+schedules?(?:\s+tab)?\b(?!\s*(?:'s|of|for)\b)/gi;
// A new template made ("make a template from the Hillview schedule", "create a
// task list template"), the template the verb's own object.
const TPL_MAKE = /\b(?:add|adds|adding|create|creates|creating|make|makes|making|build|builds|building|start|starts|starting|set\s+up)\s+(?:(?:a|an|the|another|one|our|my|new)\s+){0,2}(?:(?!(?:to|onto|into|on|in|from|for|of|off|with)\b)[\w'.#&-]+\s+){0,4}?templates?\b/i;
function templateNamed(t) {
  if (!TPL_NAMED.test(t) || TPL_NOT.test(t)) return false;
  if (TPL_APPLIED.test(DELETE_RE.test(t) ? t.replace(TPL_ON_TAB, '$1') : t)) return false;
  return TPL_SAVE.test(t) || TPL_MAKE.test(t) || deleteObjects(t).some(o => g8Deletes('schedule-template', o));
}
// A schedule saved, kept, copied or turned into a template ("save the
// Hillview schedule as a construction template", "save a template from the
// Hillview schedule"): "save" is no change verb of its own.
const TPL_SAVE = /\b(?:sav(?:e|es|ing)|keep(?:s|ing)?|stor(?:e|es|ing)|cop(?:y|ies|ying)|turn(?:s|ing)?|mak(?:e|es|ing)|convert(?:s|ing)?)\b(?!\s+(?:me|us)\b)(?:[^.?!]|\.(?=\S)){0,100}?\b(?:as|into)\s+(?:(?:a|an|the|our|my)\s+)?(?:new\s+)?(?:[\w'.#&-]+\s+){0,3}?templates?\b|\bsav(?:e|es|ing)\s+(?:(?:a|an|the|this|that|my|our)\s+)?(?:new\s+)?(?:[\w'.#&-]+\s+){0,4}?templates?\b/i;
// scale: the Scale of Economy (or SOE, or an economy of scale) named. Its
// unit settings are not entries: talk of units names the family only with
// an entry named.
const SCALE_NAMED = /\bscale[\s-]+of[\s-]+econom(?:y|ies)\b|\beconom(?:y|ies)[\s-]+of[\s-]+scale\b|\bsoe\b|\bscale\s+(?:entr(?:y|ies)|tab)\b/i;
const SCALE_UNITS = /\bunits?\b(?![\s-]*(?:costs?|prices?)\b)/i;
const SCALE_ENTRY = /\bentr(?:y|ies)\b/i;
// 7B-0: "the scale entry for <customer>", "22 tons on the scale entry": a
// scale-house sale's, not the Scale of Economy's, unless that is named.
const SCALE_SOE_NAMED = /\bscale[\s-]+of[\s-]+econom(?:y|ies)\b|\beconom(?:y|ies)[\s-]+of[\s-]+scale\b|\bsoe\b|\bscale\s+tab\b/i;
const SCALE_HOUSE_WORDS = /\bcustomers?\b|\btons?\b|\bsales?\b|\bpits?\b|\bscale[\s-]*house\b|\bquarry\b/i;
function scaleNamed(t) {
  if (!SCALE_NAMED.test(t) || (SCALE_UNITS.test(t) && !SCALE_ENTRY.test(t))) return false;
  return SCALE_SOE_NAMED.test(t) || !SCALE_HOUSE_WORDS.test(t);
}
// The "of" inside the Scale of Economy's name is no preposition: read as one
// word, "the Scale of Economy entry for 2100" is an entry's delete, as "the
// Scale-of-Economy entry" and "the SOE entry" are.
const SCALE_NAME_OF = /\b(scale)\s+of\s+(econom(?:y|ies))\b|\b(econom(?:y|ies))\s+of\s+(scale)\b/gi;
const joinScaleName = t => String(t == null ? '' : t).replace(SCALE_NAME_OF, (m, a, b, c, d) => (a ? `${a}-of-${b}` : `${c}-of-${d}`));
FAMILY_NOUNS['schedule-template'] = { test: t => templateNamed(t) };
FAMILY_NOUNS.scale = { test: t => scaleNamed(t) };
FAMILY_VERBS['schedule-template'] = TPL_SAVE;
RECORD_NOUNS['schedule-template'] = new Set(['template', 'templates']);
RECORD_NOUNS.scale = new Set(['entry', 'entries']);
CONTAINER_RE['schedule-template'] = /\btemplates\b|\btemplate\s+menus?\b/;
CONTAINER_RE.scale = /\bscale[\s-]+of[\s-]+econom(?:y|ies)\b|\beconom(?:y|ies)[\s-]+of[\s-]+scale\b|\bsoe\b|\bscale\s+tab\b/;
FAMILY_KINDS['schedule-template'] = ['cs.template.delete'];
FAMILY_KINDS.scale = ['soe.manual.delete'];
DELETE_KINDS.push('cs.template.delete', 'soe.manual.delete');
const G8_FAMILIES = new Set(['schedule-template', 'scale']);
const PART_OFF = ['from', 'off', 'out', 'in', 'of', 'on'];
// A part of a template ("the mowing task", "the Pads divider"), or a field of
// a Scale of Economy entry ("the bid unit cost", "the unit setting"): taken
// off, the record stays.
const TPL_PART_HEADS = new Set(['task', 'tasks', 'row', 'rows', 'divider', 'dividers', 'milestone', 'milestones', 'step', 'steps', 'line', 'lines',
  'item', 'items', 'day', 'days', 'duration', 'durations', 'link', 'links', 'deliverable', 'deliverables', 'section', 'sections', 'description']);
const SCALE_FIELD_HEADS = new Set(['unit', 'units', 'setting', 'settings', 'cost', 'costs', 'qty', 'quantity', 'quantities', 'label', 'labels',
  'price', 'prices', 'hours', 'hour', 'hrs', 'total', 'totals', 'run', 'bid', 'date', 'created']);
const TPL_LIST_WORDS = new Set(['the', 'a', 'our', 'my', 'this', 'that', 'construction', 'cs', 'schedule', 'schedules', 'tab']);
// Where the templates are kept: their list or menus, the Construction
// Schedule tab, a division. A template taken off anything else ("from
// Hillview Park", "from HV-101", "on the Hillview schedule") is taken off a
// job's schedule: that schedule's change, never the template's delete.
const TPL_PLACE_WORDS = new Set([...TPL_LIST_WORDS, 'templates', 'menu', 'menus', 'dropdown', 'list', 'lists', 'saved', 'apply', 'delete', 'page', 'app',
  'system', 'turf', 'management', 'paving', 'kiewit', 'pinetree', 'mansio', 'division', 'divisions', 'all', 'company']);
const tplKept = o => !o.container.length || o.container.every(x => TPL_PLACE_WORDS.has(x)) || CONTAINER_RE['schedule-template'].test(o.w.slice(o.p + 1).join(' '));
/** Is a delete word's object a construction template, or a Scale of Economy entry (G8)? */
function g8Deletes(f, o) {
  const { obj, head, container, containerHead, w, p } = o;
  // "Don't delete the Pads construction template": nothing deleted.
  if (o.neg) return false;
  const nouns = RECORD_NOUNS[f];
  const off = PART_OFF.includes(w[p]);
  if (f === 'schedule-template') {
    // A part taken off one template ("the mowing task from the Pads template").
    if (off && containerHead === 'template') return false;
    if (TPL_PART_HEADS.has(head)) return false;
    // A template taken off a job or its schedule ("…from the Hillview
    // schedule", "…from Hillview Park", "…on HV-101"): that schedule's change,
    // never the template's delete. The schedule tab itself ("from the
    // construction schedule"), the template list and a division are where the
    // templates are.
    if (off && !tplKept(o)) return false;
  } else if (SCALE_FIELD_HEADS.has(head)) return false;
  if (nouns.has(head)) return true;
  if (FIELD_WORDS.has(head)) return false;
  if (obj.some(x => nouns.has(x))) return true;
  // A record named and taken from (or deleted in) the family's own list:
  // "remove Sod install from (or in) the SOE".
  return ['from', 'off', 'out', 'in'].includes(w[p]) && CONTAINER_RE[f].test(w.slice(p + 1).join(' '));
}

// ── PR 7E G3: the crew Scheduler's bookings, site times, notes and crews ────
// Added after the families before them, and reading nothing of theirs: every
// phrase that names none of these reads exactly as before.
//
// scheduler-booking: a booking named ("Pat's booking", "rebook"), a job's
// site or shop time, a note line on the Scheduler, a saved crew; or a person
// or machine put, scheduled, assigned, sent, booked or taken onto or off a
// job on a day the user names ("put Pat on Test Job 100 tomorrow", "remove
// Pat from Test Job 100 on Monday"). Never a question (HELP_RE), and never
// another family's request: time sheets and time off, hauls and dispatch,
// templates and the construction schedule, the crew list and who is on or off
// the Scheduler (people), a job's row on the board (scheduler-board), fuel,
// orders and reports. A person or machine put on a job, or a crew, is read
// only where no other family's record is named.
const SB_DAY = /\b(?:today|tonight|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|weekdays?|(?:this|next)\s+week|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?)\b/i;
const SB_BOOKING = /\b(?:re-?)?bookings?\b/i;
const SB_TIMES = /\b(?:site|shop)\s+times?\b/i;
const SB_NOTE = /\bnote\s+lines?\b|\bscheduler\s+notes?\b|\bnotes?\b(?=(?:[^.?!]|\.(?=\S))*\bscheduler\b(?!(?:'s)?\s+board))/i;
const SB_CREW = /\bcrews?\b(?!\s*(?:'s\s+)?(?:lists?|rosters?|time\s*-?\s*sheets?|hours|entr(?:y|ies)|pay|rates?|lunch|leads?|leaders?|foreman|foremen|size|costs?)\b)/i;
const SB_ON = /\b(?:(?:re-?)?book(?:s|ing)?|put|puts|putting|schedul(?:e|es|ing)|assign(?:s|ing)?|send|sends|sending)\s+(?!me\b|us\b|in\b|it\s+in\b|out\b|a\s+(?:meeting|call|room|flight|hotel|trip)\b)(?:[^.?!]|\.(?=\S)){1,80}?\b(?:on|onto|to|at|for)\s+(?!(?:the\s+)?(?:scheduler|board)\b)/i;
const SB_MOVE = /\bmov(?:e|es|ing)\b(?:[^.?!]|\.(?=\S)){1,80}?\bfrom\b(?:[^.?!]|\.(?=\S)){1,80}?\bto\b/i;
const SB_OFF = /\b(?:take|takes|taking|pull|pulls|pulling|remove|removes|removing|delete|deletes|deleting)\s+(?!me\b|us\b|a\s+look\b)(?:[^.?!]|\.(?=\S)){1,60}?\b(?:off|from)\s+(?!(?:the\s+)?(?:scheduler|board)\b)/i;
// 7B-0: the Quarry page's words (QUARRY_LINE_WORDS, written out here: SB_NOT
// is read as it stands), a scale entry or ticket (the Scale of Economy's, or
// a scale-house sale's) and a person's hours ("8 hours on the loader"): a
// booking has days and half days, never hours. A machine's name ("Test Loader
// 10") is still booked. Daily Tracking only as a line, row or entry: a job's
// booking that also asks to "update daily tracking" is still a booking (the
// job pages keep a Daily Tracking too).
const SB_NOT = /\btime\s*-?\s*sheets?\b|\btime\s+(?:entr(?:y|ies)|cards?)\b|\bhaul(?:s|ing|ed)?\b|\bdispatch(?:es|ing)?\b|\btons?\b|(?<!\bpaid\s)\btime\s+off\b|\bdays?\s+off\b|\bvacations?\b|\bpto\b|\bsick\b|\bconstruction\s+schedules?\b|\btemplates?\b|\bcrew\s+lists?\b|\bmeetings?\b|\bcrush(?:er|ing)\b|\bquarry\b|\bpits?\b|\bscale[\s-]*house\b|\bsales?\s+tracking\b|\bdaily\s+tracking\s+(?:lines?|rows?|entr(?:y|ies))\b|\bscale\s+entr(?:y|ies)\b|\bscaleticket\b|\b\d+(?:\.\d+)?\s*(?:hours?|hrs?)\b/i;
// The families before this one, by name (read through FAMILY_NOUNS, so F0's
// pick list is its own): the families added after it (PR 4's job and planner,
// whose words weigh this one's) are never read here, so a phrase reads as it
// did before them, and the two never read each other in a loop.
const SB_BEFORE = Object.keys(FAMILY_NOUNS);
const SB_OTHER = t => NOUN_RE.test(t) || FUEL_NOUN.test(t)
  || SB_BEFORE.some(f => f !== 'scheduler-booking' && FAMILY_NOUNS[f].test(t));
// "cost code 100" in a booking is its code, not the pick list of codes.
const SB_CODE = /\b(?:cost|sub)[\s-]*codes?\s*(?:#\s*)?\d[\w.-]*/gi;
function bookingNamed(t) {
  if (SB_NOT.test(t)) return false;
  if (SB_BOOKING.test(t) || SB_TIMES.test(t) || SB_NOTE.test(t)) return !FAMILY_NOUNS['scheduler-board'].test(t);
  const u = t.replace(SB_CODE, ' ');
  // A list is a pick list's, never the board's.
  if (SB_OTHER(u) || /\blists?\b/i.test(u)) return false;
  return SB_CREW.test(u) || (SB_DAY.test(u) && (SB_ON.test(u) || SB_MOVE.test(u) || SB_OFF.test(u)));
}
FAMILY_NOUNS['scheduler-booking'] = { test: t => bookingNamed(String(t == null ? '' : t)) };
// Its own verbs, each with its object: booked, put, scheduled, assigned or
// sent on or to something; taken or pulled off; moved from one to another; a
// time or note cleared. "Take a look at the bookings" changes nothing.
FAMILY_VERBS['scheduler-booking'] = { test: t => SB_ON.test(t) || SB_MOVE.test(t) || SB_OFF.test(t)
  || /\b(?:re-?)?book(?:s|ing)?\s+(?!me\b|us\b)\w/i.test(t) || /\bclear(?:s|ing)?\s+(?!up\b|my\s+head\b)\w/i.test(t) };
RECORD_NOUNS['scheduler-booking'] = new Set(['booking', 'bookings', 'crew', 'crews']);
CONTAINER_RE['scheduler-booking'] = /\bbookings\b|\bcrews\b/;
FAMILY_KINDS['scheduler-booking'] = ['sched.booking.delete', 'sched.crews.delete'];
DELETE_KINDS.push('sched.booking.delete', 'sched.crews.delete');
const SB_CREW_NOUNS = new Set(['crew', 'crews']);
const SB_BOOKING_NOUNS = new Set(['booking', 'bookings']);
const SB_PLACE_NOT = new Set(['scheduler', 'board', 'list', 'roster', 'timesheet', 'timesheets']);
const sbDayWord = x => SB_DAY.test(x);
/** Is a delete word's object a booking or a saved crew (G3)? Which of the two deletes, or null. */
function sbDeleteKind(o) {
  const { obj, head, w, p, container, containerHead } = o;
  if (o.neg) return null;
  const off = ['from', 'off', 'out'].includes(w[p]);
  // "Remove Sam from the Test Crew North crew": a member taken off a crew, its change.
  if (off && (SB_CREW_NOUNS.has(containerHead) || container.some(x => SB_CREW_NOUNS.has(x)))) return null;
  if (SB_BOOKING_NOUNS.has(head) || obj.some(x => SB_BOOKING_NOUNS.has(x))) return 'sched.booking.delete';
  if (SB_CREW_NOUNS.has(head) || obj.some(x => SB_CREW_NOUNS.has(x))) return 'sched.crews.delete';
  if (FIELD_WORDS.has(head)) return null;
  // "Remove Pat from Test Job 100 on Monday": a person or machine taken off a
  // job on a day named, never off the Scheduler or its board.
  const rest = w.slice(p + 1);
  if (off && !rest.some(x => SB_PLACE_NOT.has(x)) && sbDayWord(rest.join(' '))) return 'sched.booking.delete';
  return null;
}
const sbKinds = (o, had) => [...new Set((had || []).concat(sbDeleteKind(o) || []))];

// ── PR 4 G2: a job's own fields, the year it counts in, its planner days ───
// Added after the families before them, and reading nothing of theirs: every
// phrase that names neither reads exactly as before.
//
// job: a job's Info field named with a job or project word ("set the Elm
// Park job's status to Complete", "change the GC on job 24-118"), or a field
// only a job has (its contract value, retention, projected completion,
// prevailing wage, superintendent, the year it counts in on the Home tab).
// A purchase order's, a row's or a line's field with no job word names no
// job ("set the status of PO-0043 to Closed").
const JOB_WORD = /\b(?:jobs?|projects?)\b/i;
const JOB_FIELD = new RegExp([
  /\bstatus\b|\bcontract\s+(?:type|value|amount|days)\b|\brevised\s+(?:contract\s+)?amount\b|\bretention\b/,
  /\bstart\s+date\b|\bend\s+date\b|\bprojected\s+completion\b|\bsq(?:uare)?\.?\s*f(?:ee)?t\b|\bsqft\b/,
  /\baddress\b|\bcity\b|\bscopes?\s+of\s+works?\b|\bscope\b|\bnotes?\b|\bclient(?:\s+contact)?\b|\bgeneral\s+contractor\b|\bgc\b|\bproject\s+manager\b|\bpm\b/,
  /\bsuperintendent\b|\bestimator\b|\bprevailing\s+wage\b|\bexecutive\s+report\b|\brollup\b|\bsite\b|\bfield\s+type\b/,
  /\bjob\s+(?:number|name)\b|\bproject\s+name\b|\bassign(?:ed|s|ing)?\b|\bunassign\w*/,
  /\b(?:complete|in\s+progress|(?:on|off)\s+hold|awarded|bidding)\b|\bhome\s+(?:tab\s+)?year\b|\bcounts?\s+in\b|\bcount(?:s|ing)?\b[^.?!]{0,80}?\bin\s+(?:19|20)\d{2}\b/,
].map(r => r.source).join('|'), 'i');
const JOB_ONLY = /\bcontract\s+(?:value|amount|days)\b|\brevised\s+contract\b|\bretention\b|\bprojected\s+completion\b|\bprevailing\s+wage\b|\bgeneral\s+contractor\b|\bsuperintendent\b|\bestimator\b|\bhome\s+(?:tab\s+)?year\b|\bset\s+years\b|\byear\b[^.?!]{0,40}\bcounts?\s+in\b|\bcount(?:s|ing)?\s+in\s+(?:19|20)\d{2}\b/i;
// Words or a picture of the jobs asked for ("a count of jobs by status in
// 2025", "put the job notes in a table", "a chart of job status counts",
// "put together a summary of the job status"): a read, never a job's change.
const JOB_READ_ASK = /\b(?:charts?|graphs?|tables?|summary|summaries|breakdowns?|totals?|spreadsheets?|pdfs?|exports?|overview|rundown|counts?|tally)\s+(?:of|on|for|by|showing|with)\b|\b(?:in|into|as|onto)\s+(?:a|an)\s+(?:[\w-]+\s+)?(?:table|chart|graph|list|spreadsheet|pdf|summary|report)\b|\bput(?:s|ting)?\s+together\b/i;
// A job's own field, said as the job's: "the job status", "the Elm Park
// job's notes", "the job card's field type", "the notes on the job" (never "the Job Status report" or "the
// Field Type dropdown on the job card": a report's, a list's).
const JOB_FIELD_WORDS = 'status|contract\\s+(?:type|value|amount|days)|revised\\s+(?:contract\\s+)?amount|retention|start\\s+date|end\\s+date|projected\\s+completion'
  + '|sq(?:uare)?\\.?\\s*f(?:ee)?t|sqft|address|city(?:\\s*\\/\\s*state)?|scopes?\\s+of\\s+works?|scope|notes?|client(?:\\s+contact)?|general\\s+contractor|gc|project\\s+manager|pm'
  + '|superintendent|estimator|prevailing\\s+wage|site|field\\s+type|number|name|home\\s+(?:tab\\s+)?year|assigned\\s+(?:employees|equipment|crew)';
const JOB_FIELD_NOT = 'reports?|dropdowns?|drop-downs?|lists?|options|choices|box(?:es)?|columns?|filters?|charts?|templates?|menus?|pickers?|selects?|types?|fields?';
// "…on the Willow Bend Fields job": the job's name between, a word at a time,
// never a preposition or an order ("the notes on PO-0043 for the … job"), and
// never the job's own record of another kind ("on the … job's procurement sheet").
const JOB_NAME_WORD = "(?!(?:for|on|of|in|to|from|at|with|by|and|or|the|a|an)\\b)(?!p\\.?o\\.?s?\\b|po[\\s#-]*\\d)[\\w'.&/-]+";
const JOB_ATTACHED = new RegExp(`\\b(?:jobs?|projects?)(?:\\s+cards?)?(?:'s|s')?\\s+(?:${JOB_FIELD_WORDS})\\b(?!\\s+(?:${JOB_FIELD_NOT})\\b)`
  + `|\\b(?:${JOB_FIELD_WORDS})\\s+(?:of|on|for|in)\\s+(?:the\\s+|this\\s+|that\\s+|our\\s+)?(?:${JOB_NAME_WORD}\\s+){0,6}?(?:jobs?|projects?)\\b(?!['\u2019]s\\b)`, 'i');
// Fields no other record has (a job's retention, its projected completion,
// the year it counts in): the job's even beside another record's words. Not
// the people a job names (an estimator or superintendent is a CRM contact
// type too), its prevailing wage (Manage Lists' rates) or contract value.
const JOB_STRONG = /\bcontract\s+(?:amount|days)\b|\brevised\s+contract\b|\bretention\b|\bprojected\s+completion\b|\bhome\s+(?:tab\s+)?year\b|\bset\s+years\b|\byear\b[^.?!]{0,40}\bcounts?\s+in\b|\bcount(?:s|ing)?\s+in\s+(?:19|20)\d{2}\b/i;
// Another record named (an order, a row, a deadline, a contact, a report, a
// list, a planner day...): its field, unless the field is said as the job's.
// A Daily Tracking row or entry is one, though no family of this gate
// covers it: "the field type on the daily row for the … job" is the row's.
const DAILY_ROW_NAMED = /\bdaily\s+(?:tracking\s+)?(?:rows?|entr(?:y|ies))\b|\bdaily\s+tracking\b/i;
const otherNamed = t => NOUN_RE.test(t) || DAILY_ROW_NAMED.test(t) || Object.keys(FAMILY_NOUNS).some(f => f !== 'job' && familyNamed(f, t));
// A change to the job's own record beside a crew booking: "put job MR-101
// on hold tomorrow" (the day reads it as a booking too), "restore job MR-101
// and put Pat Example on it Monday". Where the job itself is what is changed
// (jobRecordChange, with G5's words below) and the booking is the only other
// record named, the job's tools are offered beside the Scheduler's. An
// order, a Daily Tracking row or any other family's record named still
// closes the job's. The Scheduler's own reading is untouched (SB_BEFORE
// holds no job), so the two never read each other in a loop.
const namedBesides = t => NOUN_RE.test(t) || DAILY_ROW_NAMED.test(t)
  || Object.keys(FAMILY_NOUNS).some(f => f !== 'job' && f !== 'scheduler-booking' && familyNamed(f, t));
// Read again with the days taken out: a family that gives way to a booking
// still closes the job's ("put job MR-101 on hold tomorrow and add a change
// order": the day reads a booking, and a bid line yields to one). Where a
// booking is read, its cost or sub code is its own, as bookingNamed reads
// it, never the pick list's codes or a bid line ("… and book Pat Example on
// job MR-102 cost code 100 on Monday").
const SB_DAYS = new RegExp(SB_DAY.source, 'gi');
const namedBesidesBooking = t0 => {
  const t = bookingNamed(t0) ? t0.replace(SB_CODE, ' ') : t0;
  return namedBesides(t) || namedBesides(t.replace(SB_DAYS, ' '));
};
const jobBesideBooking = t => jobRecordChange(t) && !namedBesidesBooking(t);
// A job named: the word job or project, a job number ("job 24-118", "MR-101";
// never an order's, "PO-0043"), or a record phrase. A word only a job has
// (its estimator, retention, home year...) names no job by itself: an
// estimator or superintendent is a CRM contact type too, a retention line is
// a report's, "set the retention to 5% on PO-0043" is the order's, and "set
// the estimator for the CRM contact" the CRM's; so with no job named, the CRM
// and pick-list turns are offered only their own tools. A record phrase names
// the job by a capitalised name (case-sensitive; intent's other patterns are
// not): right after the field ("the retention on Maple Run Fields", "the home
// year for Maple Run Fields"; never "for the CRM contact" or "on the
// Report"), or before the count-in words in the same clause ("make Maple Run
// Fields count in 2025", "the year Maple Run Fields counts in"; a capitalised
// first verb, "Set to count in 2024", is no name). A lowercase name is none:
// the person says "job" or gives the number.
const JOB_NUMBER = /\b(?:job|project)\s*#?\s*[A-Z0-9][\w-]*\d|\b(?!PO-)[A-Z]{1,5}-\d{2,}\b/;
const JOB_NAME_CAP = "(?!(?:CRM|Report|Reports|PO|POs|Procurement|Manage|Mathis)\\b)[A-Z][\\w'&.-]*(?:\\s+[A-Z][\\w'&.-]*){0,5}";
const JOB_NAME_AFTER = new RegExp(`^\\s+(?:[Oo]n|[Ff]or|[Oo]f)\\s+(?:the\\s+)?${JOB_NAME_CAP}`);
const JOB_NAME_COUNTS = new RegExp(`\\b(?!(?:Set|Make|Move|Change|Put|Have|Let|Count|Please|Can|Could|Would|The)\\b)${JOB_NAME_CAP}(?:\\s+(?:to|should|now|will))?\\s+counts?\\s+in\\b`);
const JOB_ONLY_ALL = new RegExp(JOB_ONLY.source, 'gi');
function jobRecordPhrase(t) {
  for (const m of t.matchAll(JOB_ONLY_ALL)) if (JOB_NAME_AFTER.test(t.slice(m.index + m[0].length))) return true;
  return JOB_NAME_COUNTS.test(t);
}
const jobPointed = t => JOB_WORD.test(t) || JOB_NUMBER.test(t) || jobRecordPhrase(t);
// The list meant, not a job's box: "as a field type", the field types' or
// scope of work's dropdown, list, choices or options, "to the field types",
// "to the scope of work" (not "to the scope of work on the Maple job").
const JOB_LIST_MEANT = /\bas\s+an?\s+field[\s-]+type\b|\b(?:field[\s-]+types?|scopes?\s+of\s+works?)\s+(?:drop[\s-]?downs?|lists?|choices|options)\b|\bto\s+the\s+field[\s-]+types\b|\bto\s+(?:the\s+)?scopes?\s+of\s+works?\b(?!\s+(?:on|for|of)\b)/i;
// A job number names a job as the word does ("set the status of MR-101 to
// Complete", "put MR-101 on hold", "change the field type on MR-101"): each
// is read as "job" where the job's words are weighed.
const JOB_NUMBER_ALL = new RegExp(JOB_NUMBER.source, 'g');
// One job's own Field Type or Scope of Work taken off it, the job named by
// the word or its number ("remove the field type from job MR-101", "remove
// Hybrid from MR-101's field types", "remove the Hybrid field type from the
// Pinwheel Park Field job"): the job's box (F0's cardBoxDelete), so the
// job's change, never the list's delete.
const jobBoxTakenOff = t => deleteObjects(t).some(o => cardBoxDelete(o) && (JOB_WORD.test(o.w.join(' ')) || JOB_NUMBER.test(t)));
// One job's own Field Type or Scope of Work given a value, the job named
// anywhere in the request: "On the Willow Bend Fields job set the field type
// to Synthetic (and the scope of work to Full Conversion)", "set field type
// Synthetic on the Willow Bend Fields job", "on the … job set the scope of
// work to … and the field type to …". The box is said singular (the plural
// is the list's), a set or change word gives it its value ("to Synthetic",
// "as Synthetic", or the value right after it), and one job is named: its
// number, or a word before "job" or "project" (F0's BOX_ONE_JOB: "the
// Willow Bend Fields job", "this job"; never "the job card", "each job" or
// "all jobs"). No list word ("the field type options", "the Scope of Work
// list"), no Daily Tracking row (whose Field Type is the row's own), and no
// record of another family but the pick list's, which "field type" opens
// as it did (the list's tools stay beside the job's).
const JOB_BOX_SET = new RegExp('\\b(?:set|sets|setting|change|changes|changing|make|makes|making|update|updates|updating|switch|switches|switching)\\s+'
  + '(?:(?:the|its|their|this|that)\\s+)?(?:field[\\s-]+type|scope\\s+of\\s+work)\\s+(?:to\\s+(?:be\\s+)?|as\\s+)?'
  + '(?!(?:on|for|of|in|from|at|by|with|and|or|to|into|onto|off|is|was|list|lists|drop[\\s-]?downs?|options|choices|menus?)\\b)[\\w"\'\u2018\u201c]', 'i');
const JOB_BOX_LIST = /\b(?:drop[\s-]?downs?|lists?|choices|options|menus?|pickers?|manage[\s-]+lists?|pick[\s-]*lists?)\b/i;
const JOB_BOX_NOT = /\bdaily\b|\brows?\b|\bentr(?:y|ies)\b|\btime\s*-?\s*sheets?\b|\bhauls?\b|\bloads?\b/i;
const otherThanList = t => NOUN_RE.test(t) || Object.keys(FAMILY_NOUNS).some(f => f !== 'job' && f !== 'pick-list' && familyNamed(f, t));
// Never some jobs or every job ("on every Turf job", "for each open job",
// "for any new job"): a value for the jobs as a whole is the list's.
const BOX_SOME_JOBS = /\b(?:every|each|all|any)\s+(?:[\w-]+\s+){0,2}(?:jobs?|projects?)\b/i;
const jobBoxSet = t => JOB_BOX_SET.test(t) && !JOB_BOX_LIST.test(t) && !JOB_BOX_NOT.test(t) && !BOX_SOME_JOBS.test(t)
  && (JOB_NUMBER.test(t) || BOX_ONE_JOB.test(clauseWords(t).join(' '))) && !BOX_ALL_JOBS.test(clauseWords(t).join(' ')) && !otherThanList(t);
const JOB_SITE_PLACE = /\b(?:jobs?|projects?)[\s-]+sites?\b/gi;
function jobNamed(t) {
  if (JOB_READ_ASK.test(t)) return false;
  if (jobBoxTakenOff(t)) return true;
  const tj = t.replace(JOB_NUMBER_ALL, 'job');
  if (!(JOB_ONLY.test(t) || (JOB_WORD.test(tj) && JOB_FIELD.test(t)))) return false;
  if (!jobPointed(t) || JOB_LIST_MEANT.test(t)) return false;
  // "The job site" is the place (where a crew or a load goes), not the
  // job's Site field: read as one word, it says no field of the job's
  // ("set the job site for MR-101 to East Lot", nothing else named, still
  // opens the job's tool below). With a Daily Tracking row named, only a
  // field no row has is the job's ("in daily tracking change the field type
  // on job MR-101" is the rows').
  const attached = JOB_ATTACHED.test(tj.replace(JOB_SITE_PLACE, 'jobsite')) && !DAILY_ROW_NAMED.test(t);
  return attached || JOB_STRONG.test(t) || jobBoxSet(t) || !otherNamed(t) || jobBesideBooking(t);
}
FAMILY_NOUNS.job = { test: t => jobNamed(t) };
// A name put on or taken off a job's assigned list; a job put on hold or
// taken off it; a job counted in a year ("count the Elm Park job in 2025",
// never "count the jobs" or "count how many"); one of its fields cleared.
const JOB_CLEAR = CLEAR_FIELD(JOB_FIELD_WORDS.replace(/\|number\|name\|/, '|job\\s+(?:number|name)|'));
const JOB_VERBS = /\b(?:un)?assign(?:s|ing)?\b|\b(?:put(?:s|ting)?|plac(?:e|es|ing))\b(?!\s+(?:together|me|us)\b)(?:[^.?!]|\.(?=\S)){0,80}?\bon\s+hold\b|\btak(?:e|es|ing)\b(?:[^.?!]|\.(?=\S)){0,80}?\boff\s+(?:of\s+)?hold\b|\bcount(?:s|ing)?\s+(?!(?:of|how|up|all|them|jobs|projects|the\s+(?:number|jobs|projects))\b)(?:[^.?!]|\.(?=\S)){0,80}?\bin\s+(?:19|20)\d{2}\b/i;
// ("a blank contract amount" describes one: no clear asked for.)
FAMILY_VERBS.job = { test: t => JOB_VERBS.test(t) || JOB_CLEAR.test(t.replace(/\b(?:a|an|the|is|are|was|were)\s+(?:blank|clear)\b/gi, '_')) };
FAMILY_KINDS.job = [];
// planner: a job's Projection Planner (the Daily Production Rate view), or
// a half day, a no-work day or a rain day put on a bid line. Never the
// Scheduler's board or crew schedule: a message that names the Scheduler
// names no planner.
const PLANNER_NAMED = /\b(?:projection|production)\s+planner\b|\bdaily\s+production\s+rate\b|\bplanner\b|\b(?:half[\s-]+day|no[\s-]+work(?:\s+day)?|rain\s+day)\b(?=[^.?!]*\b(?:sub[\s-]*code|cost[\s-]*code|bid\s+line)\b)/i;
const PLANNER_NOT = /\bscheduler\b/i;
// A half day on a code is a Scheduler booking's too (a booking keeps a half
// day; it has no rain or no-work day): where the request reads as a booking
// ("book Pat Example for a half day on TJ-100 cost code 100 on Friday"), only
// the planner's own words or its own days name the planner.
const PLANNER_WORD = /\b(?:projection|production)\s+planner\b|\bdaily\s+production\s+rate\b|\bplanner\b|\bno[\s-]+work(?:\s+day)?\b|\brain\s+day\b/i;
FAMILY_NOUNS.planner = { test: t => PLANNER_NAMED.test(t) && !PLANNER_NOT.test(t)
  && (PLANNER_WORD.test(t) || !FAMILY_NOUNS['scheduler-booking'].test(t)) };
FAMILY_VERBS.planner = /\bplan(?:s|ning)?\b|\bclear(?:s|ing)?\b|\bput(?:s|ting)?\b|\bbook(?:s|ing)?\b/i;
FAMILY_KINDS.planner = [];

// ── PR 4 G3: a job's invoices, Turf's combined invoices, a contract by year ─
// Added after the families before them, and reading nothing of theirs but
// G2's job words: every phrase that names neither reads exactly as before.
//
// invoice: an invoice of a job ("add an invoice to job MR-101", "date
// invoice 1001 on the Maple Run Fields job", "delete invoice 2 on MR-101"),
// or a combined invoice ("combine an invoice between MR-101 and MR-102").
// Never a supplier's or a vendor's invoice, one on a purchase order, a
// delivery or a ticket with no job word ("attach the invoice to PO-0043"),
// or a read asked for. An invoice's own number ("INV-1001") names no job.
const INVOICE_WORD = /\binvoices?\b/i;
const COMBINED_INVOICE = /\b(?:combined|combo|shared)\s+invoices?\b|\binvoices?\s+(?:shared|split|combined)\s+(?:between|among|across|over|by)\b|\bcombin(?:e|es|ing)\b[^.?!]{0,60}?\binvoices?\b/i;
const INVOICE_NOT = /\b(?:suppliers?|vendors?)(?:'s|s'|’s)?\s+(?:[\w-]+\s+){0,2}?invoices?\b|\binvoices?\s+(?:from|of|by)\s+(?:the\s+|a\s+|our\s+)?(?:suppliers?|vendors?)\b/i;
const INVOICE_PO = /\bp\.?o\.?s?\b|\bpurchase[\s-]+orders?\b|\bpo[\s#-]*\d+\b|\bdeliver(?:y|ies)\b|\btickets?\b/i;
// The invoice's own number ("invoice 1001", "invoice #INV-9") set aside before
// the job is looked for, never the word job or project after it ("add
// invoice job 1001": job 1001 is the job).
const INVOICE_OWN_NUMBER = /\binvoices?\s*(?:#|no\.?|number)?\s*(?!(?:jobs?|projects?)\b)[A-Z0-9][\w-]*/gi;
function invoiceNamed(t) {
  if (!INVOICE_WORD.test(t) || JOB_READ_ASK.test(t) || INVOICE_NOT.test(t)) return false;
  if (INVOICE_PO.test(t) && !JOB_WORD.test(t)) return false;
  if (COMBINED_INVOICE.test(t)) return true;
  return jobPointed(t.replace(INVOICE_OWN_NUMBER, 'invoice'));
}
FAMILY_NOUNS.invoice = { test: t => invoiceNamed(t) };
// An invoice dated, combined or shared, split over jobs, renumbered.
FAMILY_VERBS.invoice = /\bdat(?:e|es|ing)\s+(?:the\s+|that\s+|this\s+)?invoices?\b|\bcombin(?:e|es|ing)\b|\bshar(?:e|es|ing)\b|\bsplit(?:s|ting)?\b|\bre-?number(?:s|ing)?\b/i;
RECORD_NOUNS.invoice = new Set(['invoice', 'invoices']);
CONTAINER_RE.invoice = /\binvoices\b/;
FAMILY_KINDS.invoice = ['job.invoice.delete', 'job.combo.delete'];
DELETE_KINDS.push('job.invoice.delete', 'job.combo.delete');
// contract-split: a Turf job's contract by year ("split the contract on job
// MR-101 between 2025 and 2026", "set 2025's part of the contract to 40,000",
// "put all of the contract in one year"). Never a purchase order's or a
// subcontract's, nor a read asked for.
const SPLIT_CONTRACT = /\bcontracts?\b/i;
const SPLIT_WORDS = /\bby\s+years?\b|\bper\s+year\b|\beach\s+year\b|\bsplit(?:s|ting)?\b|\bin\s+one\s+year\b|\bpart\s+of\s+the\s+contract\b|\b(?:19|20)\d{2}(?:'s|’s)?\s+part\b|\b(?:earlier|later|another)\s+year\b/i;
function splitNamed(t) {
  if (!SPLIT_CONTRACT.test(t) || !SPLIT_WORDS.test(t) || JOB_READ_ASK.test(t)) return false;
  return !(G5_PO_RE.test(t) && !JOB_WORD.test(t));
}
FAMILY_NOUNS['contract-split'] = { test: t => splitNamed(t) };
FAMILY_VERBS['contract-split'] = /\bsplit(?:s|ting)?\b|\bstart(?:s|ing)?\b|\bdrop(?:s|ping)?\b|\bclear(?:s|ing)?\b|\bput(?:s|ting)?\b|\bspread(?:s|ing)?\b|\bdivid(?:e|es|ing)\b/i;
FAMILY_KINDS['contract-split'] = [];

// ── PR 4 G6: a job's Construction Schedule (its rows and its header) ───────
// Added after the families before them, and reading nothing of theirs: every
// phrase that names no Construction Schedule reads exactly as before.
//
// conschedule: a construction schedule, or a Gantt chart, named. Never with
// a template named (G8's: a template saved from a schedule, or one applied to
// it, which is done on the Construction Schedule tab), nor the Scheduler (the
// crew board): those name no schedule's change here.
const CS_NAMED = /\bconstruction\s+schedules?\b|\bgantt(?:\s+charts?)?\b/i;
const CS_NOT = /\btemplates?\b|\bscheduler\b/i;
FAMILY_NOUNS.conschedule = { test: t => CS_NAMED.test(t) && !CS_NOT.test(t) };
// A row pushed out, flagged as off-field work, or a box of it cleared.
FAMILY_VERBS.conschedule = /\bpush(?:es|ed|ing)?\b|\bflag(?:s|ged|ging)?\b|\bclear(?:s|ed|ing)?\b|\bcomplete\s+(?:the|this|that|row|task)\b/i;
RECORD_NOUNS.conschedule = new Set(['row', 'rows', 'task', 'tasks', 'milestone', 'milestones', 'divider', 'dividers']);
CONTAINER_RE.conschedule = /\bconstruction\s+schedules?\b|\bgantt\b/;
FAMILY_KINDS.conschedule = ['conschedule.row.delete'];
DELETE_KINDS.push('conschedule.row.delete');
// A box of a row ("the deliverable", "the end date", "the subcode"), or of
// the header ("the PM", "the heading"): cleared, the row stays.
const CS_FIELD_HEADS = new Set(['status', 'priority', 'start', 'end', 'date', 'dates', 'duration', 'durations', 'timing', 'code', 'codes', 'subcode',
  'subcodes', 'sub', 'description', 'descriptions', 'deliverable', 'deliverables', 'done', 'pct', 'percent', 'percentage', 'flag', 'off-field',
  'header', 'heading', 'title', 'pm', 'manager', 'company', 'name', 'dependency', 'dependencies', 'link', 'links']);
/** Is a delete word's object a row of a Construction Schedule (G6)? Never the schedule itself, never a box of a row. */
function csRowDeletes(o) {
  const { obj, head, w, p, containerHead } = o;
  if (o.neg) return false;
  const nouns = RECORD_NOUNS.conschedule;
  if (CS_FIELD_HEADS.has(head)) return false;
  // A box taken off one row ("the deliverable from the Sod install task").
  if (PART_OFF.includes(w[p]) && nouns.has(containerHead) && !nouns.has(head)) return false;
  // The schedule itself is no row. A backstop only: "delete the construction
  // schedule" reads as the report family's schedule delete before it gets
  // here (headOfAnother), and the server refuses a schedule's delete from
  // chat at every level (mathis-knobs.js scheduleRefusal).
  if (/^schedules?$/.test(head) && obj.includes('construction')) return false;
  if (nouns.has(head)) return true;
  if (FIELD_WORDS.has(head)) return false;
  if (obj.some(x => nouns.has(x))) return true;
  // A row named and taken off (or deleted in) the schedule: "remove Sod
  // install from the construction schedule".
  return ['from', 'off', 'out', 'in', 'on'].includes(w[p]) && CONTAINER_RE.conschedule.test(w.slice(p + 1).join(' '));
}

// ── PR 4 G5: a new job, a job archived or brought back; the bonus figures ──
// Added after the families before them: every phrase that names none of
// these reads exactly as before. G2's job test is widened, never narrowed.
//
// job: a new job or project made ("create a new job called Elm Park", "add
// a project in Paving named Lot 4", "set up a new job"), or one archived or
// brought back ("archive the Elm Park job", "unarchive job 24-118", "restore
// the Maple project", "bring the Maple job back"). Never a job's number,
// name, class or other part added ("add a job number to PO-0043", "add a new
// job class"), never a read ("a table of archived jobs"), and never with
// another record named (an order, a timesheet, a document, a planner day),
// nor the Scheduler ("add a new job to the scheduler": its board's). A job's
// other things are none either: "a new job estimate", "a new job safety
// analysis", "a new job board post", "a new job description".
const JOB_PART_AFTER = '(?![\\s-]+(?:numbers?|names?|class(?:es)?|types?|codes?|cards?|notes?|status|sites?|folders?|files?|documents?|costs?|schedules?|lists?|templates?|reports?|fields?'
  + '|estimates?|safety|boards?|posts?|postings?|openings?|listings?|descriptions?|applications?|applicants?|offers?|titles?|sheets?|tickets?|photos?'
  + '|budgets?|quotes?|bids?|hazards?|walks?|binders?|packets?|logs?|meetings?|briefings?|orders?|analys[ie]s|plans?|summar(?:y|ies)|overviews?)\\b)';
const JOB_NEW = new RegExp('\\b(?:creat(?:e|es|ing)|add(?:s|ing)?|mak(?:e|es|ing))\\s+(?:(?:a|an|another|one)\\s+(?:new\\s+)?|new\\s+)(?:job|project)\\b' + JOB_PART_AFTER
  + '|\\b(?:set(?:s|ting)?\\s+up|start(?:s|ing)?|open(?:s|ing)?)\\s+(?:(?:a|an|another)\\s+)?new\\s+(?:job|project)\\b' + JOB_PART_AFTER, 'i');
const JOB_ARCHIVING = /\b(?:un-?)?archiv(?:e|es|ing)\b|\brestor(?:e|es|ing)\b/i;
// "bring … back" brings a job back only where the thing brought back is one:
// the words between ("bring the Maple job back", "bring Maple Run Fields
// back"), or, where there are none, those after "back" to their first
// preposition ("bring back job 24-118"), hold a job or project word or a job
// number, or are a capitalised name. Never "bring the truck back to the yard
// for the Elm Park job".
const BRING_BACK = /\bbring(?:s|ing)?\s+((?:[^.?!]|\.(?=\S)){0,60}?)\s*\bback\b\s*((?:[^.?!]|\.(?=\S)){0,80})/gi;
const BRING_STOP = /\s+(?:to|on|onto|in|into|from|for|at|with|by|off|out|as|and|so)\b[\s\S]*$/i;
const BRING_NAME = new RegExp(`^(?:the\\s+)?${JOB_NAME_CAP}$`);
function jobBroughtBack(t) {
  for (const m of t.matchAll(BRING_BACK)) {
    const obj = (m[1] || '').trim() || (m[2] || '').replace(BRING_STOP, '').trim();
    if (obj && (JOB_WORD.test(obj) || JOB_NUMBER.test(obj) || BRING_NAME.test(obj))) return true;
  }
  return false;
}
// The job itself changed (read beside a crew booking: jobBesideBooking): a
// new job made (JOB_NEW), or the job put on or taken off hold, given a status
// by name ("mark job MR-101 complete", "set job MR-101 to In Progress"),
// archived, unarchived, restored or brought back. The job is the object: the
// word job or project, with its number or a name before it ("job MR-101",
// "the Elm Park job"), its number ("MR-101"), or "it" or "that one" back to
// a job named before. Never a person or a crew put on hold ("put Pat Example
// on job MR-101 on hold tomorrow", "put the crew on hold"), a booking
// restored ("restore the booking for Pat Example on job MR-101"), a part of
// the job ("restore the job notes"), nor some or every job. A number after
// the job word is the job's, kept whole: "job 7's booking" is the booking's,
// never "job" with " 7's booking" after it.
const JR_NUM = '(?:\\s*#\\s*|\\s+)(?=[A-Z0-9-]*\\d)[A-Z0-9][\\w-]*';
const JR_JOB = new RegExp('^(?!(?:a|an|any|each|every|all|some|no|other|another|new)\\b)(?:(?:the|this|that|our)\\s+)?'
  + `(?:${JOB_NAME_WORD}\\s+){0,6}?(?:job|project)(?:(?=(?<jrNum>${JR_NUM}))\\k<jrNum>|(?!${JR_NUM}))\\b${JOB_PART_AFTER}(?!['\u2019]s\\b)`, 'i');
const JR_NUMBER = /^(?:the\s+)?(?!PO-)[A-Z]{1,5}-\d{2,}\b(?!['\u2019]s\b)/;
const JR_BACK = /^(?:it|that\s+one|this\s+one)\b/i;
// Where the job's words stop and the request goes on ("restore job MR-101
// and …", "archive job MR-101 tomorrow"), never more words of a noun ("the
// project manager").
const JR_ENDS = /^(?:$|[,.;:!?)]|\s+(?:and|then|so|also|too|please|now|again|first|today|tonight|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|next|this|on|for|to|in|at|from|by|with|back|as|before|after|but|once|\d))/i;
/** Is `s` (the words after a change verb) the job? With `whole`, the job and nothing more; else the job, then the rest of the request. */
function jobObject(s, before, whole) {
  const x = String(s || '').trim();
  const m = JR_JOB.exec(x) || JR_NUMBER.exec(x) || (jobPointed(before) ? JR_BACK.exec(x) : null);
  return Boolean(m) && (whole ? m[0].length === x.length : JR_ENDS.test(x.slice(m[0].length)));
}
// Each verb is read on its own (a look-ahead, so a second verb in the same
// request is read too): "put Pat Example on job MR-101 tomorrow and put it on hold".
const JR_SPAN = '((?:[^.?!]|\\.(?=\\S)){1,60}?)';
const JR_HOLD = new RegExp(`\\b(?:put(?:s|ting)?|plac(?:e|es|ing))\\s+(?=${JR_SPAN}\\s+(?:back\\s+)?on\\s+hold\\b)`
  + `|\\btak(?:e|es|ing)\\s+(?=${JR_SPAN}\\s+off\\s+(?:of\\s+)?hold\\b)`, 'gi');
const JR_STATUS = new RegExp('\\b(?:mark(?:s|ing)?|set(?:s|ting)?|mak(?:e|es|ing)|chang(?:e|es|ing)|switch(?:es|ing)?|mov(?:e|es|ing)|updat(?:e|es|ing))\\s+'
  + `(?=${JR_SPAN}\\s+(?:(?:its\\s+|the\\s+)?status\\s+)?(?:(?:as|to|into|back\\s+to)\\s+(?:be\\s+)?)?`
  + '(?:bidding|awarded|in[\\s-]+progress|(?:substantially\\s+)?completed?|(?:on|off)\\s+hold)\\b)', 'gi');
const JR_LIFE = /\b(?:un-?)?archiv(?:e|es|ing)\s+|\brestor(?:e|es|ing)\s+/gi;
// A new job's booking or crew, or a new job put on the crew's board, is the
// Scheduler's, never a job made ("create a new job booking for Pat Example",
// "add a new job crew", "create a new job for the crew tomorrow", "add a new
// job to the crew board tomorrow"). Nor is a new job's file ("create a new
// job memo", "a new job spreadsheet"): beside a booking it opens no job.
const JR_NEW = new RegExp(JOB_NEW.source, 'gi');
const JR_NEW_NOT = new RegExp('^(?:[\\s-]+(?:re-?)?book(?:ings?|ed)?\\b|[\\s-]+crews?\\b|[\\s-]+assignments?\\b'
  + '|[\\s-]+(?:pdfs?|spreadsheets?|workbooks?|excel|xlsx?|csv|docs?|docx|word|memos?|memorand(?:um|a)|letters?|rfqs?|rfis?|checklists?|forms?|drawings?|specs?|specifications?)\\b'
  + '|\\s+(?:to|on|onto|in|into|for)\\s+(?:(?:the|a|my|our|this|that|today\'?s|tomorrow\'?s|[a-z]+day\'?s|next\\s+week\'?s)\\s+)?'
  + '(?:crews?|(?:crew\\s+)?(?:board|schedule|scheduler)s?)\\b)', 'i');
// The Scheduler's board and crew are its own ("add a new job to the scheduler").
const JOB_LIFE_NOT = /\bscheduler\b/i;
function jobRecordChange(t) {
  // The Scheduler named keeps a new job, an archive and a restore closed
  // beside a booking too ("add a new job to the scheduler and assign Pat
  // Example to it Monday"), as it does alone (jobLifeNamed).
  const life = !JOB_LIFE_NOT.test(t);
  if (life) for (const m of t.matchAll(JR_NEW)) if (!JR_NEW_NOT.test(t.slice(m.index + m[0].length))) return true;
  for (const m of t.matchAll(JR_HOLD)) if (jobObject(m[1] || m[2], t.slice(0, m.index), true)) return true;
  for (const m of t.matchAll(JR_STATUS)) if (jobObject(m[1], t.slice(0, m.index), true)) return true;
  if (!life) return false;
  for (const m of t.matchAll(JR_LIFE)) if (jobObject(t.slice(m.index + m[0].length), t.slice(0, m.index), false)) return true;
  for (const m of t.matchAll(BRING_BACK)) {
    const between = (m[1] || '').trim();
    if (jobObject(between || (m[2] || '').replace(BRING_STOP, ''), t.slice(0, m.index), true)) return true;
  }
  return false;
}
function jobLifeNamed(t) {
  if (JOB_READ_ASK.test(t) || (otherNamed(t) && !jobBesideBooking(t)) || JOB_LIFE_NOT.test(t)) return false;
  return JOB_NEW.test(t) || ((JOB_ARCHIVING.test(t) || jobBroughtBack(t)) && jobPointed(t));
}
const JOB_NOUNS_BEFORE_G5 = FAMILY_NOUNS.job;
FAMILY_NOUNS.job = { test: t => JOB_NOUNS_BEFORE_G5.test(t) || jobLifeNamed(t) };
// An archive word is a change asked for (CHANGE_VERBS has no archive): so
// is "bring … back".
const JOB_VERBS_BEFORE_G5 = FAMILY_VERBS.job;
const JOB_ARCHIVE_VERB = /\b(?:un-?)?archiv(?:e|es|ing)\b|\bbring(?:s|ing)?\b(?:[^.?!]|\.(?=\S)){0,60}?\bback\b/i;
FAMILY_VERBS.job = { test: t => JOB_VERBS_BEFORE_G5.test(t) || JOB_ARCHIVE_VERB.test(t) };
// bonus: the Financials tab's bonus figures ("set the bonus overhead to 8%",
// "change the bonus share to 40 percent", "set overhead to 7 on Financials").
// Never a person's bonus pay (a timesheet's, payroll's, a crew's), and never
// a figure with no bonus or Financials word ("the share of the invoice").
const BONUS_NAMED = /\bbonus(?:es)?\b(?=(?:[^.?!]|\.(?=\S))*?(?:\b(?:percent(?:ages?)?|figures?|settings?|overhead|target|share|split)\b|%))|\b(?:overhead|target|share)\b(?:[^.?!]|\.(?=\S)){0,60}?\bbonus\b|\bfinancials?\b(?=(?:[^.?!]|\.(?=\S))*?\b(?:overhead|target|share)\b)|\b(?:overhead|target|share)\b(?:[^.?!]|\.(?=\S)){0,60}?\bfinancials?\b/i;
const BONUS_NOT = /\b(?:pay(?:check|roll|stubs?)?|timesheets?|crew|employees?|wages?|hourly|signing)\b/i;
FAMILY_NOUNS.bonus = { test: t => BONUS_NAMED.test(t) && !BONUS_NOT.test(t) && !JOB_READ_ASK.test(t) };
FAMILY_VERBS.bonus = /\b(?:lower(?:s|ing)?|bump(?:s|ing)?|increas(?:e|es|ing)|decreas(?:e|es|ing))\b/i;
FAMILY_KINDS.bonus = [];

// ── The filing gate (PR 1F) ──────────────────────────────────────────────────
// Deterministic, like the change gate: only the typed words and the number of
// files on this turn, never a file's text. A turn is a filing request when it
// is not a help question, has a filing verb, a destination word that is a
// different word from the verb, and a file on this turn or a file word that is
// a third word; and it does not name the library as the place without a vault
// destination. "attach" or "upload" with a file on this turn needs no
// destination: the tool asks where, with buttons.
const FILE_KINDS = ['po.attach', 'po.delivery.attach', 'docs.file', 'safety.document.post', 'po.create.files', 'po.delivery.files'];
// "file" is a verb only when no determiner or question word comes before it.
const FILE_NOT_VERB_BEFORE = new Set(['this', 'that', 'the', 'a', 'an', 'my', 'your', 'which', 'what', 'these', 'those', 'any',
  'each', 'every', 'one', 'our', 'their', 'his', 'her', 'its', 'whose', 'same', 'new', 'old', 'last', 'first', 'next']);
const FILING_VERB_RE = /^(?:attach(?:es|ing)?|upload(?:s|ing)?|files?|filing|put(?:s|ting)?|save[s]?|saving|store[s]?|storing|add(?:s|ing)?)$/;
const LINK_VERB_RE = /^link(?:s|ing)?$/;
const DEST_ONE = new Set(['po', 'pos', 'p.o', 'p.o.', 'order', 'orders', 'delivery', 'deliveries', 'ticket', 'tickets', 'invoice', 'invoices',
  'documents', 'docs', 'folder', 'folders', 'contract', 'permits', 'insurance', 'submittals', 'safety', 'photos', 'repairs',
  'closeout', 'office', 'general', 'nonjob']);
const DEST_TWO = ['purchase order', 'purchase orders', 'change orders', 'shop supplies', 'unassigned pos', 'non job'];
const FILE_WORDS = new Set(['file', 'files', 'document', 'documents', 'photo', 'photos', 'picture', 'pictures', 'pic', 'pics',
  'receipt', 'receipts', 'quote', 'quotes', 'scan', 'scans', 'paperwork', 'attachment', 'attachments']);
const LIBRARY_RE = /\blibrary\b|\bmy\s+files\b/i;

function words(message) {
  return textOf(message).toLowerCase().replace(/[\u2018\u2019]/g, "'")
    .split(/[^a-z0-9.'#-]+/).map(w => w.replace(/^['.#-]+|['.,-]+$/g, '').replace(/'s$/, '')).filter(Boolean);
}

// A file from an earlier message of this conversation is pointed at by one of
// these (docs8 A): "upload this to documents", "put it in Permits".
const POINTER_WORDS = new Set(['this', 'that', 'it', 'these', 'those', 'them']);

// ── More places (docs8 B): only for a console that claims 'places' ──────────
// "post" files ("post this PDF to the Safety Center"); the Safety Center, the
// report logo and the library are places. "library" is the place only after
// "to", "into", "in" or "under" ("save this to my library", "in my library
// folder Specs"): "put my library photos in the Photos folder" names where
// the files come from, and stays a Documents filing. Without the claim none
// of these words counts, and the gate answers as it always did.
const PLACE_ROW_KINDS = ['library.file', 'branding.logo'];
const PLACE_FILE_KINDS = ['safety.document.post'];
const POST_VERB_RE = /^post(?:s|ing)?$/;
// "post" after a determiner or a describing word is a noun ("compare this to
// the latest post on the Safety Center").
const POST_NOT_VERB_BEFORE = new Set([...FILE_NOT_VERB_BEFORE, 'latest', 'recent', 'previous', 'blog', 'weekly', 'daily', 'safety',
  'social', 'facebook', 'job', 'site', 'news']);
// "keep", "drop" and "move" file a chat file only into a place named with
// them ("keep this in my library", "drop this in the Safety Center", "move
// this to my library folder Specs"); "move this file to Permits" stays the
// Documents family's.
const PLACE_VERB_RE = /^(?:keep(?:s|ing)?|drop(?:s|ped|ping)?|move[sd]?|moving)$/;
// A job's Documents named as the place: Documents, a job, General, an order.
const DOCS_PLACE_RE = /\bdocuments\b|\bdocs\b|\bjob(?:'s|s)?\b|\bgeneral\b|\bnon[\s-]?job\b|\bp\.?\s?o\b|\bpurchase\s+orders?\b/i;
const LIB_DEST_RE = /\b(?:to|into|in|inside|under)\s+(?:(?:my|our|the)\s+)?(?:mathis\s+)?library\b|\b(?:to|into|in|inside|under)\s+my\s+files\b/i;
const SAFETY_CENTER_RE = /\bsafety\s+cent(?:er|re)\b/i;
const LOGO_RE = /\blogo\b/i;
// The report logo as the place, never as the file ("put the company logo in
// my library" files a logo into the library): "as our report logo", "to the
// logo", "use this as our logo", "make this the report logo", "set this as
// the logo", "change the report logo to this", "replace our logo with this
// image".
const LOGO_PLACE_RE = /\b(?:as|to|into|for|on)\s+(?:(?:our|the|a|my|company(?:'s)?|report(?:s|'s)?|reporting|customer|new)\s+){0,3}logo\b/i;
const USE_AS_LOGO_RE = /\b(?:use|set)\s+(?:[\w'.-]+\s+){1,4}?as\s+(?:[\w'.-]+\s+){0,3}?logo\b/i;
const LOGO_FILE = "(?:this|that|it|the\\s+(?:attached\\s+)?(?:image|picture|photo|file|png|jpe?g)|an?\\s+(?:image|picture|photo|file|png|jpe?g)|my\\s+(?:image|picture|photo|file))";
const SET_LOGO_RE = new RegExp(`\\b(?:make|makes|making)\\s+${LOGO_FILE}\\s+(?:(?:our|the|a|my|company(?:'s)?|new|report(?:s|'s)?)\\s+){1,3}logo\\b`
  + `|\\b(?:change|changes|changing|update|updates|updating|replace|replaces|replacing|swap|switch|set)\\s+(?:(?:our|the|a|my|company(?:'s)?|report(?:s|'s)?|current)\\s+){0,3}logo\\s+(?:to|with|for)\\s+${LOGO_FILE}\\b`, 'i');
// Words about the report logo, for what is said about filing ("can you
// change our report logo?"): a change word, then "logo".
const LOGO_TALK_RE = /\b(?:change|update|replace|swap|set|use|upload|add|new|put)\b[^.?!]{0,40}?\blogo\b/i;
const logoPlace = t => LOGO_PLACE_RE.test(t) || USE_AS_LOGO_RE.test(t) || SET_LOGO_RE.test(t);

/**
 * { filing, help } from the typed words and the number of files on this turn.
 * hadFiles (docs8 A): a file was attached to an earlier question of this
 * conversation. Then a request to file it counts with no file on this turn:
 * a filing verb that starts a clause, as a request ("upload this to
 * documents", "ok, attach it", "can you put it in Permits?"), where "attach"
 * or "upload" needs no place and another filing verb needs one in the same
 * clause, with the words pointing at a file ("this", "that", "it", or a file
 * word). A filing verb asked about or told of ("where did I upload it?", "did
 * you file it in Permits?", "I attach receipts every week") or used as a
 * noun ("read my upload") is not a request. Which earlier file is still tied
 * to the typed words at the card (files.js resolveFiles).
 */
function readFiling(message, fileCount, hadFiles, opts) {
  const t = textOf(message);
  const help = HELP_RE.test(t);
  const places = Boolean(opts && opts.places);
  const none = { filing: false, help, places: [] };
  if (!t || help) return none;
  const files = Number(fileCount) || 0;
  const now = filingIn(t, files, false, places);
  if (now.filing) return Object.assign({ help }, now);
  if (files > 0 || !hadFiles) return none;
  for (const c of requestClauses(t, places ? REQUEST_PLACE_VERB_RE : REQUEST_VERB_RE)) {
    const r = filingIn(c, 0, true, places);
    if (r.filing) return Object.assign({ help }, r);
  }
  return none;
}

/**
 * Is this text a filing request? { filing, places }. `earlier`: a file from
 * an earlier question can be the one filed. `places` (docs8 B): the console
 * claims 'places', and the places the words name are read.
 */
function filingIn(t, files, earlier, places) {
  const w = words(t);
  const no = { filing: false, places: [] };
  // A file word as a third word already counts (below); "this", "that" or
  // "it" counts only when a file was attached earlier.
  const pointer = earlier && w.some(x => POINTER_WORDS.has(x));
  // docs8 B: the places these words name, for a console that claims 'places'.
  const placeKinds = () => {
    const out = [];
    // "to my library", or a folder named with no library word and no word of
    // a job's Documents ("in my Specs folder" may be a library folder: the
    // builders ask). "my library photos" names where the files come from.
    if (LIB_DEST_RE.test(t) || (!LIBRARY_RE.test(t) && !DOCS_PLACE_RE.test(t) && w.some(x => x === 'folder' || x === 'folders'))) out.push('library.file');
    if (SAFETY_CENTER_RE.test(t)) out.push('safety.document.post');
    if (logoPlace(t)) out.push('branding.logo');
    return out;
  };
  // "use this as our report logo", "make this the report logo": a file put
  // somewhere, with no filing verb.
  if (places && (USE_AS_LOGO_RE.test(t) || SET_LOGO_RE.test(t)) && (files > 0 || earlier || w.some(x => FILE_WORDS.has(x)))) {
    return { filing: true, places: ['branding.logo'] };
  }
  const verbs = [];
  const placeNamed = places && (LIB_DEST_RE.test(t) || SAFETY_CENTER_RE.test(t) || LOGO_PLACE_RE.test(t));
  w.forEach((x, i) => {
    // With a file on this turn, "link this file to PO-0042" files it (G2):
    // the Documents family's link is for a file already in Documents.
    if (!FILING_VERB_RE.test(x) && !(files > 0 && LINK_VERB_RE.test(x)) && !(places && placeVerbAt(w, i)) && !(placeNamed && PLACE_VERB_RE.test(x))) return;
    if (/^fil(e|es|ing)$/.test(x) && i > 0 && FILE_NOT_VERB_BEFORE.has(w[i - 1])) return;
    verbs.push(i);
  });
  if (!verbs.length) return no;
  const dests = [];
  const logoDest = places && LOGO_PLACE_RE.test(t);
  w.forEach((x, i) => { if (DEST_ONE.has(x) || /^po[#-]?\d+$/.test(x) || (logoDest && x === 'logo')) dests.push(i); });
  for (let i = 0; i + 1 < w.length; i++) {
    if (DEST_TWO.includes(`${w[i]} ${w[i + 1]}`)) dests.push(i, i + 1);
    if (w[i] === 'po' && /^#?\d+$/.test(w[i + 1])) dests.push(i);
  }
  // The library named as the place (docs8 B): a destination of its own,
  // never the same word as a verb.
  if (places && LIB_DEST_RE.test(t)) dests.push(-1);
  const fileWords = [];
  w.forEach((x, i) => { if (FILE_WORDS.has(x)) fileWords.push(i); });
  const attachVerb = verbs.some(i => /^(attach|upload)/.test(w[i]));
  // The library as the place, with no vault destination but "folder". A
  // console that claims 'places' files into the library instead (docs8 B).
  const strongDest = dests.some(i => i >= 0 && !['folder', 'folders'].includes(w[i]));
  if (!places && LIBRARY_RE.test(t) && !strongDest) return no;
  let ok = false;
  for (const v of verbs) {
    for (const d of dests) {
      if (d === v) continue;
      if (files > 0 || pointer || fileWords.some(f => f !== v && f !== d)) { ok = true; break; }
    }
    if (ok) break;
  }
  if (!ok && attachVerb && (files > 0 || earlier)) ok = true;
  return { filing: ok, places: ok && places ? placeKinds() : [] };
}

/** "post" as a verb at word i: not after a determiner or a describing word ("the latest post"). */
function placeVerbAt(w, i) {
  return POST_VERB_RE.test(w[i]) && !(i > 0 && POST_NOT_VERB_BEFORE.has(w[i - 1]));
}

// A request's clause (docs8 A): its filing verb in the plain form, first, or
// after words that only lead a request in ("ok", "please", "Mathis", "can
// you", "I want you to"...). Clauses are split at punctuation, "and" and
// "then". A console that claims 'places' (docs8 B) also has "post" and "use".
const REQUEST_VERB_RE = /^(?:attach|upload|file|put|save|store|add)$/;
const REQUEST_PLACE_VERB_RE = /^(?:attach|upload|file|put|save|store|add|post|use|set|make|change|update|replace|swap|keep|drop|move)$/;
const REQUEST_LEAD_RE = /^(?:(?:ok(?:ay)?|yes|yeah|yep|sure|great|good|perfect|thanks|thank\s+you|now|then|also|just|so|and|hey|hi|mathis|please|pls|go\s+ahead\s+and|(?:can|could|would|will)\s+(?:you|u)|i\s+(?:want|need)\s+you\s+to|i(?:'d|\s+would)\s+like\s+you\s+to)\s+)*$/;
function requestClauses(t, verbRe = REQUEST_VERB_RE) {
  const out = [];
  for (const raw of textOf(t).toLowerCase().replace(/[\u2018\u2019]/g, "'").split(/[,.;:!?\n]+|\s(?:and|then)\s/)) {
    const c = raw.replace(/\s+/g, ' ').trim();
    if (!c) continue;
    const w = c.split(' ');
    const i = w.findIndex(x => verbRe.test(x));
    if (i < 0) continue;
    if (REQUEST_LEAD_RE.test(i ? `${w.slice(0, i).join(' ')} ` : '')) out.push(c);
  }
  return out;
}

// ── Files help and make help (docs8 A) ──────────────────────────────────────
// Mathis never says it cannot upload. A question to Mathis about what it can
// do with files ("can you upload files?", "are you able to attach a PDF?"),
// with no file on this turn or earlier in the conversation and no file
// named, is files help: no filing tool (there is nothing to file), and the
// chat handler tells the model how a file is attached and where this login
// can file one. HELP_RE is unchanged, so a reading question stays reading.
// A question that names a file ("can you attach the Acme quote to PO-0120",
// a library title) keeps the filing tools it had.
const CAPABILITY_RE = /\b(?:can|could)\s+(?:you|u)\b|\bare\s+you\s+able\b|\bis\s+it\s+possible\b|\bdo\s+you\b/i;
const HELP_FILE_WORDS = new Set([...FILE_WORDS, 'pdf', 'pdfs', 'image', 'images', 'screenshot', 'screenshots']);
const NAMED_FILE_RE = /\b[\w-]+\.(?:pdf|docx?|xlsx?|csv|pptx?|png|jpe?g|heic|gif|tiff?|txt|dwg|zip)\b/i;
// The kinds of file a name is put before or after ("the Acme quote", "the
// Gravel Spec document", "Acme's quote", "the quote from Acme").
const FILE_KIND_WORDS = 'quotes?|invoices?|receipts?|tickets?|files?|pdfs?|photos?|documents?|docs?|images?|pictures?|scans?|letters?|contracts?|drawings?|spreadsheets?|sheets?';
// "the <name> quote": a name of one to four words before the file's kind.
const NAMED_KIND_RE = new RegExp(`\\bthe\\s+((?:[\\w&'.#-]+\\s+){1,4}?)(?:${FILE_KIND_WORDS})\\b`, 'gi');
// "Acme's quote", "Casey's site photos": a name that owns the file.
const NAMED_OWNER_RE = new RegExp(`\\b([\\w&.-]+)'s\\s+(?:[\\w&.-]+\\s+){0,2}?(?:${FILE_KIND_WORDS})\\b`, 'gi');
// "the quote from Acme", "the photos by Casey": a name the file comes from.
const NAMED_FROM_RE = new RegExp(`\\bthe\\s+(?:[\\w&.-]+\\s+){0,2}?(?:${FILE_KIND_WORDS})\\s+(?:from|by)\\s+(?:the\\s+)?([\\w&.-]+)`, 'gi');
// A library folder the files come from: "the files in my Specs folder".
const NAMED_FOLDER_RE = /\b(?:in|from)\s+(?:my|the)\s+(?:[\w&'.#-]+\s+){1,4}?folder\b/i;
// Words that say which file without naming one ("the new file", "the attached
// PDF", "yesterday's invoice", "the quote from the supplier"), and words a
// name never runs across.
const NOT_A_NAME = new Set(['new', 'old', 'last', 'latest', 'same', 'other', 'attached', 'uploaded', 'above', 'following', 'right',
  'correct', 'first', 'second', 'next', 'previous', 'scanned', 'signed', 'whole', 'entire', 'actual', 'original', 'my', 'your',
  'our', 'their', 'this', 'that', 'a', 'an', 'one', 'some', 'any', 'all']);
const NOT_A_SOURCE = new Set([...NOT_A_NAME, 'today', 'yesterday', 'tomorrow', 'tonight', 'week', 'month', 'year', 'morning', 'earlier',
  'before', 'him', 'her', 'them', 'me', 'us', 'it', 'its', 'his', 'everyone', 'someone', 'somebody', 'anyone', 'mathis',
  'supplier', 'suppliers', 'vendor', 'vendors', 'customer', 'customers', 'office', 'field', 'site', 'crew', 'email', 'chat', 'library']);
const NAME_BREAKS = new Set(['on', 'in', 'to', 'for', 'from', 'of', 'with', 'at', 'by', 'into', 'onto', 'and', 'or', 'as']);

/** Does the typed text name one file (a name with a type, a quoted title, "the Acme quote", "Acme's quote", "the quote from Acme", a library folder)? */
function fileNamed(text) {
  const t = String(text).replace(/[\u2018\u2019]/g, "'");
  if (NAMED_FILE_RE.test(t) || NAMED_FOLDER_RE.test(t)) return true;
  if (new RegExp(QUOTED_RE.source).test(t)) return true;
  for (const m of t.matchAll(NAMED_KIND_RE)) {
    const name = m[1].toLowerCase().trim().split(/\s+/);
    if (name.some(x => NAME_BREAKS.has(x))) continue;
    if (name.some(x => !NOT_A_NAME.has(x) && !HELP_FILE_WORDS.has(x))) return true;
  }
  for (const re of [NAMED_OWNER_RE, NAMED_FROM_RE]) {
    for (const m of t.matchAll(re)) {
      const x = m[1].toLowerCase();
      if (!NOT_A_SOURCE.has(x) && !NAME_BREAKS.has(x) && !HELP_FILE_WORDS.has(x)) return true;
    }
  }
  return false;
}

/**
 * The filing verbs and file words of the typed words. A "file" right after
 * a determiner or another filing verb is a noun ("upload files", "save
 * this file").
 */
function fileTalk(message) {
  const t = textOf(message);
  // A file's delete is never filing ("delete the old permit file").
  if (DELETE_RE.test(t)) return { verb: false, fileWord: false };
  const w = words(message);
  // docs8 B: a place named (the Safety Center, the library, the report logo)
  // says what is filed as a file word does ("can you post this to the Safety
  // Center?"), for every console: one without the places is told to reload.
  const placeNamed = LIB_DEST_RE.test(t) || SAFETY_CENTER_RE.test(t) || logoPlace(t);
  if (LOGO_TALK_RE.test(t)) return { verb: true, fileWord: true };
  const verbs = [];
  w.forEach((x, i) => {
    if (!FILING_VERB_RE.test(x) && !placeVerbAt(w, i) && !(placeNamed && PLACE_VERB_RE.test(x))) return;
    if (/^fil(e|es|ing)$/.test(x) && i > 0 && (FILE_NOT_VERB_BEFORE.has(w[i - 1]) || verbs.includes(i - 1))) return;
    verbs.push(i);
  });
  const fileWord = placeNamed || w.some((x, i) => HELP_FILE_WORDS.has(x) && !verbs.includes(i));
  return { verb: verbs.length > 0, fileWord };
}

/** Filing words (a filing verb and a file word) with no file on this turn. */
function filesAskedOf(message, fileCount) {
  if ((Number(fileCount) || 0) > 0) return false;
  const f = fileTalk(textOf(message));
  return f.verb && f.fileWord;
}

/** Files help: a capability question about filing, with no file anywhere in the thread and none named. */
function filesHelpOf(message, fileCount, hadFiles) {
  if ((Number(fileCount) || 0) > 0 || hadFiles) return false;
  const t = textOf(message);
  if (!t || !CAPABILITY_RE.test(t) || fileNamed(t)) return false;
  const f = fileTalk(t);
  return f.verb && f.fileWord;
}

// Until Mathis makes files (docs8 C, which replaces this branch whole), the
// make words with a file format as their object ("make me a spreadsheet of
// the open POs", "create a document", "export last week's tickets to Excel")
// are make help: no change tool of any kind, and the chat handler tells the
// model it cannot make a file yet. Only a format word right after the make
// verb counts ("me", "us", an article or a plain adjective may come between);
// bare "list" and "report" are not formats, "a PDF report" is. "make a PO"
// keeps the PO tools, and "make a document folder" keeps the doc family.
// Never when another family's own nouns are typed (a custom report, a pick
// list, the crew list, the CRM, a schedule template...).
const MAKE_FILE_RE = /\b(?:create|creates|creating|make|makes|making|write|writes|writing|draft|drafts|drafting|build|builds|building|generate|generates|generating|export|exports|exporting)\s+(?:(?:me|us|a|an|the|some|one|new|quick|short|blank|simple|basic)\s+)*(?:documents?|docs?|files?|pdfs?|spreadsheets?|excel|csv|letters?|rfqs?|memos?|word(?=\s+(?:docs?|documents?|files?)\b|\s*[.,;:!?]|\s*$))\b(?!\s+folders?\b)/i;
const MAKE_AS_RE = /\b(?:export|exports|exporting|save|saves|saving|download|downloads|downloading|turn|turns|turning|convert|converts|converting)\b[^.?!]{0,120}?\b(?:as|to|into)\s+(?:an?\s+)?(?:pdfs?|excel|spreadsheets?|csv|xlsx|docx|word(?=\s+(?:docs?|documents?|files?|format)\b|\s*[.,;:!?]|\s*$))\b/i;

/**
 * The make words: a file of a format asked to be made, whatever else is
 * named. A file made the report logo ("make the file our report logo", "use
 * it as our logo", docs8 B) is a file put somewhere, never one asked for.
 */
function makeWordsOf(message) {
  const t = unquoted(textOf(message)).replace(new RegExp(SET_LOGO_RE.source, 'gi'), ' ').replace(new RegExp(USE_AS_LOGO_RE.source, 'gi'), ' ');
  return Boolean(t.trim()) && (MAKE_FILE_RE.test(t) || MAKE_AS_RE.test(t));
}

/** Make help: a file of a format asked to be made, and no other family named. */
function makeHelpOf(message, records) {
  if (!makeWordsOf(message)) return false;
  const g0 = gateText(unquoted(textOf(message)));
  return !Object.keys(FAMILY_NOUNS).some(f => f !== 'doc' && familyNamed(f, g0, records));
}

// A file asked to be made and filed in one message ("make a PDF of last
// week's tickets and file it in General", "create a document and upload it to
// my library"): "it" is the file asked for, never one attached earlier. With
// no file on this turn, its filing words count only when a clause of their
// own (no make words in it) names a file as the filing verb's object, before
// the place: "... and attach invoice-4471.pdf to PO-0118", a quoted title,
// "the Gravel Spec document". "it", "this", "them" or a bare "a file" names
// none, and nor does the place ("in the Riverside Complex photos folder").
const CLAUSE_BREAK_RE = /[,;:!?\n]+|\.(?=\s|$)|\s(?:and|then)\s/i;
// docs8 B's place verbs too ("post the Toolbox Week 12 document to the Safety Center").
const FILING_VERB_AT_RE = /\b(?:attach(?:es|ing)?|upload(?:s|ing)?|files?|filing|put(?:s|ting)?|save[s]?|saving|store[s]?|storing|add(?:s|ing)?|post(?:s|ing)?|keep(?:s|ing)?|drop(?:s|ped|ping)?|move[sd]?|moving)\b/i;
const OBJECT_END_RE = /\s(?:to|in|into|onto|on|under|inside|for|at|as|with)\s/i;
function filingNamesFile(message) {
  // A quoted title is one word here: a comma, an "and" or a "to" inside it splits nothing.
  const t = textOf(message).replace(new RegExp(QUOTED_RE.source, 'g'), '"quotedname"');
  return t.split(CLAUSE_BREAK_RE).some(c => {
    if (!c || !c.trim() || makeWordsOf(c)) return false;
    const v = FILING_VERB_AT_RE.exec(c);
    return Boolean(v) && fileNamed(c.slice(v.index + v[0].length).split(OBJECT_END_RE)[0]);
  });
}

/**
 * The words of a make-help message besides the file asked for: "approve
 * PO-0120 and save it as a PDF" still asks for a PO change, and keeps the PO
 * gate; "make me a spreadsheet of the open POs" asks for nothing else.
 */
function makeAlsoChangesPO(message, records) {
  const rest = textOf(message).replace(new RegExp(MAKE_FILE_RE.source, 'gi'), ' ').replace(new RegExp(MAKE_AS_RE.source, 'gi'), ' ');
  return Boolean(readIntent(rest, records).poChange);
}

function textOf(message) {
  return String(message == null ? '' : message).replace(/\s+/g, ' ').trim().slice(0, 4000);
}

// "Update me on…", "update us": a report asked for, not a change.
const UPDATE_ME_RE = /\b(updates?)\s+(me|us)\b/gi;

/** The text the verb and noun tests read: without the phrases that name other records. */
function gateText(message) {
  // A change order is a job's bid line's (PR 4 G4: the bid-line family reads
  // it as one word); never a purchase order, nor "change" as a verb.
  return textOf(message).replace(NOT_OURS_RE, ' changeorder ').replace(SCALE_TICKET_RE, ' scaleticket ').replace(NOUN_USE_RE, '$1 _').replace(UPDATE_ME_RE, '_ $2');
}

/**
 * The text the verb tests read (G3): without the names of the reader's own
 * saved reports that hold a change word ("Send the Weekly Owner Update report
 * to Pat" asks for nothing to change). A name of two words or more, typed
 * whole; taking it out can only take a verb away, never add one.
 */
function withoutNames(g, names) {
  let out = g;
  for (const n of Array.isArray(names) ? names : []) {
    const name = textOf(n);
    if (name.split(' ').length < 2 || !(VERB_RE.test(name) || DELETE_RE.test(name))) continue;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
    out = out.replace(new RegExp(`(^|[^\\w])${esc}(?=$|[^\\w])`, 'gi'), '$1 _ ');
  }
  return out;
}

// ── A record's name, read as one ─────────────────────────────────────────────
// A name typed in quotes ("delete the "Order nets for the backstop"
// deadline") is one word to the gate: none of its words is a verb, a record
// noun or a preposition of the request. A quoted order number stays itself,
// and a quoted file name keeps its type (a file is named by it). A message
// that is one quotation is the message, not a name in it.
const QUOTED_RE = /"([^"\n]{1,160})"|\u201c([^\u201d\n]{1,160})\u201d|\u2018([^\u2019\n]{1,160})\u2019(?=\s|[.,;:!?]|$)|(?<=^|\s)'([^'\n]{1,160})'(?=\s|[.,;:!?]|$)/g;
const QUOTED_WORD = 'quotedname';
const QUOTED_FILE_RE = /\.(pdf|docx?|xlsx?|csv|pptx?|png|jpe?g|heic|gif|tiff?|txt|dwg|zip)$/i;
function unquoted(t) {
  let n = 0;
  const out = t.replace(QUOTED_RE, (m, a, b, c, d) => {
    const name = (a || b || c || d || '').trim();
    if (!name) return m;
    n++;
    if (/^p\.?\s?o\.?[\s#-]*\d+$/i.test(name)) return name;
    const ext = QUOTED_FILE_RE.exec(name);
    return ext ? `${QUOTED_WORD}.${ext[1].toLowerCase()}` : QUOTED_WORD;
  });
  if (!n || !out.replace(/\bquotedname(?:\.\w+)?\b/g, '').replace(/[\s.,;:!?]+/g, '')) return t;
  return out;
}

// …and unquoted, a record named with a preposition inside its name ("delete
// the Shop drawings to the architect deadline", "remove the Order nets for
// the backstop row"): the delete word's object reads on through the name's
// own prepositions (to, for, with...) to a record noun of a family the
// message names, and the name is then one word, as if quoted. Never through
// one that takes a part off or out of a record (from, off, out, of), never
// when the object's head is a field ("the date on the submittals deadline")
// or an order's word ("the order for the rebar row"); and for a record that
// holds others never through "on", "in" or "at" ("the supervisor on my
// timesheet"), nor from another family's record ("the contact for the rebar
// row"). A deadline holds nothing, so only a field stops it. An order's word
// in such a record's name ("delete the PO-0043 receipt file") is part of the
// name, not an order.
const NAME_PREPS = new Set(['to', 'for', 'with', 'about', 'by', 'between', 'into', 'under']);
const PLACE_PREPS = new Set(['on', 'in', 'at']);
const HOLDS_NOTHING = new Set(['deadline']);
const NAME_DETS = new Set(['the', 'a', 'an', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'their', 'his', 'her']);
const ORDER_HEAD = /^(?:p\.?o\.?s?|orders?|purchase|deliver(?:y|ies)|invoices?|tickets?|po[#-]?\d+)$/;
const nameFieldHead = (f, x) => FIELD_WORDS.has(x) || (f === 'timesheet' && TS_FIELD_HEADS.has(x)) || (G5_FAMILIES.has(f) && G5_FIELD_HEADS.has(x));
function deleteStart(w, i) {
  if (DELETE_WORD.test(w[i])) return i + 1;
  if (w[i] === 'get' && w[i + 1] === 'rid' && w[i + 2] === 'of') return i + 3;
  if (Object.values(FAMILY_DELETE_WORD).some(re => re.test(w[i]))) return i + 1;
  return -1;
}
/** One clause's delete objects' names: [first, last] word spans to read as one word. */
function nameSpans(w, fams) {
  const famOf = x => fams.filter(f => RECORD_NOUNS[f].has(x));
  const anyRecord = x => Object.values(RECORD_NOUNS).some(n => n.has(x));
  const spans = [];
  for (let i = 0; i < w.length; i++) {
    const start = deleteStart(w, i);
    if (start < 0) continue;
    let p = start;
    while (p < w.length && !PREPS.has(w[p])) p++;
    if (p === start) continue;
    const head = w[p - 1];
    let s = start;
    while (s < p - 1 && NAME_DETS.has(w[s])) s++;
    if (famOf(head).length && p - 1 > s && w.slice(s, p - 1).some(x => NOUN_RE.test(x))) {
      const e = nameEnd(w, s, p - 2, famOf(head));
      if (e >= s) spans.push([s, e]);
      continue;
    }
    if (ORDER_HEAD.test(head)) continue;
    let q0 = p;
    let place = false;
    for (let hops = 0; hops < 3 && q0 < w.length && (NAME_PREPS.has(w[q0]) || PLACE_PREPS.has(w[q0])); hops++) {
      place = place || PLACE_PREPS.has(w[q0]);
      let q = q0 + 1;
      while (q < w.length && !PREPS.has(w[q])) q++;
      if (q === q0 + 1) break;
      const ok = famOf(w[q - 1]).filter(f => (HOLDS_NOTHING.has(f) || (!place && !anyRecord(head))) && !nameFieldHead(f, head));
      if (ok.length) {
        const e = nameEnd(w, s, q - 2, ok);
        if (e >= s) spans.push([s, e]);
        break;
      }
      q0 = q;
    }
  }
  return spans;
}
// The words in front of a record noun that name its family ("procurement
// row", "fuel entry", "quarry sale draft", "safety document", "supplier
// contact"): at most this many, never a determiner.
const NAME_FAMILY_WORDS = 3;
/**
 * Where a name that runs to a family's record noun (at e + 1) ends: before
 * the words that name the family ("delete the Nets for the backstop
 * procurement row" names "Nets for the backstop"), so that reading the name
 * as one word never takes away the family the message asked for. A record
 * noun that names its family alone ("deadline", "file") ends nothing early.
 */
function nameEnd(w, s, e, fams) {
  const h = e + 1;
  const lo = Math.max(s + 1, h - NAME_FAMILY_WORDS);
  let end = e;
  for (const f of fams) {
    const re = FAMILY_NOUNS[f];
    if (!re || re.test(w[h])) continue;
    const names = k => !NAME_DETS.has(w[k]) && re.test(w.slice(k, h + 1).join(' '));
    let k = h - 1;
    while (k >= lo && !names(k)) k--;
    if (k < lo) continue;
    // …and the rest of the family's own words ("quarry" in "quarry sale draft").
    while (k - 1 >= lo && !NAME_DETS.has(w[k - 1]) && re instanceof RegExp && (re.exec(w.slice(k - 1, h + 1).join(' ')) || {}).index === 0) k--;
    end = Math.min(end, k - 1);
  }
  return end;
}
/** The typed text with each delete object's name (see nameSpans) one word. */
function joinNames(t, families) {
  const fams = (families || []).filter(f => RECORD_NOUNS[f]);
  if (!fams.length) return t;
  const pieces = String(t).split(CLAUSE_SPLIT_KEEP);
  let changed = false;
  for (let ci = 0; ci < pieces.length; ci += 2) {
    const toks = String(pieces[ci] || '').split(/(\s+)/);
    const w = [];
    const at = [];
    toks.forEach((tk, k) => {
      if (k % 2) return;
      const cw = clauseWords(tk);
      if (cw.length) { w.push(cw[0]); at.push(k); }
    });
    let last = -1;
    for (const [a, b] of nameSpans(w, fams)) {
      if (a <= last || b < a) continue;
      toks[at[a]] = `name_${w.slice(a, b + 1).join('_').replace(/[^a-z0-9_]+/g, '_')}`;
      for (let k = at[a] + 1; k <= at[b]; k++) toks[k] = '';
      last = b;
      changed = true;
    }
    pieces[ci] = toks.join('');
  }
  return changed ? pieces.join('') : t;
}

/**
 * What the typed words alone say, a record's name read as one word (see
 * joinNames). `ctx` (optional, the chat handler's):
 * { names, ownsReport }, the reader's saved reports' names and whether one is
 * theirs; they only ever take a change word away, or read "my report" as one.
 */
function readIntent(message, ctx) {
  const t = unquoted(textOf(message));
  const first = readTyped(t, ctx);
  const joined = first.families.length ? joinNames(t, first.families) : t;
  return joined === t ? first : readTyped(joined, ctx);
}
function readTyped(message, ctx) {
  const t = textOf(message);
  const g0 = gateText(message);
  const g = withoutNames(g0, ctx && ctx.names);
  const help = HELP_RE.test(t) && !showOnBoard(t);
  const verb = VERB_RE.test(g) || DELETE_RE.test(g);
  const noun = NOUN_RE.test(g);
  // The purchase-order family, exactly as before the row families.
  const poChange = Boolean(t) && verb && noun && !help;
  const del = poChange && DELETE_RE.test(t);
  // "cancel PO-0043" with no delete or close word: a change tool is offered,
  // and its resolver asks which of the two was meant.
  const cancelOnly = poChange && CANCEL_RE.test(t) && !DELETE_RE.test(t) && !CLOSE_RE.test(t);
  // The row families whose nouns were typed with a change verb (or one of
  // the family's own), not as a question.
  const fv = g.replace(LINK_NOUN_RE, (m, a, b) => `${a || b} _`);
  const families = Boolean(t) && !help
    ? Object.keys(FAMILY_NOUNS).filter(f => familyNamed(f, g0, ctx) && (verb || Boolean(FAMILY_VERBS[f] && FAMILY_VERBS[f].test(fv)))) : [];
  // A family's delete tool only for a delete of that family's record.
  const delWord = DELETE_RE.test(g) || families.some(f => FAMILY_DELETE_RE[f] && FAMILY_DELETE_RE[f].test(g));
  const targets = delWord ? deleteTargets(g, families) : { families: [], kinds: {} };
  return { change: poChange || families.length > 0, poChange, del, cancelOnly, help, families, delFamilies: targets.families, delKinds: targets.kinds };
}

/** Is this an open question about a purchase-order kind (not a row family's)? */
function isPOKind(kind) {
  return typeof kind === 'string' && /^po\./.test(kind) && !Object.values(FAMILY_KINDS).some(l => l.includes(kind))
    && !['po.create.from-procurement'].includes(kind);
}

/**
 * May this turn be offered change tools, and which?
 *   renders      the widget's claimed capabilities (only 'action' unlocks)
 *   threadOwned  the conversation is this user's own (checked by the server)
 *   shared       a shared or seeded conversation: never any tools
 *   needs        the open needs row for this user and thread, or null
 *   fileCount    files attached to this question
 *   hadFiles     a file was attached to an earlier question of this thread (docs8 A)
 * Returns { offer, del, kinds } — kinds null means every kind the registry
 * holds; an array means only those (an open needs row with no change words,
 * or one of its own choices sent back).
 */
function gate(args) {
  const { message, renders, threadOwned, shared, needs, fileCount, records, hadFiles, drafts, saveDraft } = args;
  // A document asked for (C), read only for a console that claims 'make',
  // in the user's own unshared conversation: its words do not also open the
  // purchase-order tools ("make a spreadsheet of last week's truck tickets").
  // Words that name a purchase order ("make a PO from this PDF", "add a
  // delivery to PO-0120 and make a pdf") are a purchase-order request first:
  // the make words never close those tools. Every other console reads
  // exactly as before.
  const claimsMake = Array.isArray(renders) && renders.includes('make');
  // docs8 A: files help and make help offer no tool, for any widget; the chat
  // handler adds what to say. A choice button's text sent back is neither.
  // Make help ("cannot make a file yet") only for a console without the
  // 'make' claim: one that claims it reads the make words as C does.
  const choice = Boolean(needs && typeof needs === 'object' && isChoiceAnswer(message, needs));
  // Q19: a file shared with a division at a level ("share this with Paving,
  // level 1 and up"): the library filing card, for a console that claims
  // 'places'. "make the pdf available to Paving" is a file shared, never one
  // asked to be made. A choice button's text sent back is never this, nor
  // the rest of a message read again without its sharing words (args.restPass).
  const shareSaid = !choice && !args.restPass ? shareAskOf({ message, fileCount, hadFiles, drafts }) : null;
  const shareAsk = Boolean(shareSaid);
  const share = shareAsk && Array.isArray(renders) && ['action', 'files', 'places'].every(c => renders.includes(c)) && Boolean(threadOwned) && !shared;
  const make = claimsMake && Boolean(threadOwned) && !shared && !shareAsk && readMake(message).make;
  const makeHelp = !choice && !claimsMake && !shareAsk && makeHelpOf(message, records);
  const filesHelp = !choice && filesHelpOf(message, fileCount, hadFiles);
  // A PO change typed beside it keeps the PO gate; the line still says the
  // file cannot be made.
  const makeBlocks = makeHelp && !makeAlsoChangesPO(message, records);
  const out = gatePO({ message, renders, threadOwned, shared, needs, records, makeHelp: makeBlocks, make: make && !namesPO(message) });
  if (make) out.make = true;
  out.makeHelp = makeHelp;
  out.filesHelp = filesHelp;
  if (readSave(out, { message, renders, threadOwned, shared, needs, fileCount, drafts, saveDraft })) return out;
  if (readTags(out, { message, renders, threadOwned, shared, needs })) return out;
  if (share) {
    // The other requests in the message ("Attach this to PO-0118. Share it
    // with Paving too.") are read on their own, as if typed alone, and keep
    // their tools; the library card is offered beside them. A save or tag
    // turn there stays one (they are read first).
    const rest = gate(Object.assign({}, args, { message: shareSaid.rest, restPass: true }));
    if (rest.save || rest.tags) return rest;
    if (rest.offer || rest.files || rest.places || rest.make) {
      const kinds = rest.places && rest.placeKinds == null ? null
        : [...new Set((rest.places && Array.isArray(rest.placeKinds) ? rest.placeKinds : []).concat(['library.file']))];
      // shareMore: the message's own words ask for something else too, not
      // only an open question's tools (the chat handler says one card a message).
      const said = shareSaid.rest ? gate(Object.assign({}, args, { message: shareSaid.rest, restPass: true, needs: null })) : {};
      const shareMore = Boolean(said.offer || said.files || said.places || said.make);
      Object.assign(rest, { share: true, shareMore, places: true, placeKinds: kinds, placesOld: false });
      rest.intent = Object.assign({}, rest.intent, { filing: true });
      return rest;
    }
    Object.assign(out, { share: true, offer: false, del: false, kinds: [], families: [], delFamilies: [], delKinds: {}, po: false,
      files: false, fileKinds: null, places: true, placeKinds: ['library.file'], placesOld: false, filesHelp: false, filesAsked: false, makeHelp: false });
    out.intent = Object.assign({}, out.intent, { filing: true });
    return out;
  }
  // Filing words with no file on this turn ("save this file", "how do I
  // upload a file to documents?"): the handler says where files can go.
  out.filesAsked = !choice && filesAskedOf(message, fileCount);
  // A file put somewhere ("file this in Permits", "attach the receipt to
  // PO-0043") is a filing request: the filing tools', never the Documents
  // family's (G2), whatever the console claims. A file's delete is never a
  // filing request.
  const claimsPlaces = Array.isArray(renders) && renders.includes('places');
  if (out.families && out.families.includes('doc') && !(out.delFamilies || []).includes('doc')
      && readFiling(message, fileCount, hadFiles, { places: claimsPlaces }).filing) {
    out.families = out.families.filter(f => f !== 'doc');
    out.delFamilies = (out.delFamilies || []).filter(f => f !== 'doc');
    if (!out.families.length && !out.po && Array.isArray(out.kinds) && !out.kinds.length) out.offer = false;
  }
  // The filing tools (PR 1F): only for a console that claims 'files' as well,
  // in the user's own conversation, on filing words or an open filing question.
  out.files = false;
  out.fileKinds = null;
  // docs8 B: the places' tools (registry.placeToolsFor), only for a console
  // that claims 'places': on the place words typed now, or an open question
  // about one of them. placeKinds narrows to those places.
  out.places = false;
  out.placeKinds = null;
  out.placesOld = false;
  if (!Array.isArray(renders) || !renders.includes('action') || !renders.includes('files') || !threadOwned || shared) return out;
  const open = needs && typeof needs === 'object' && FILE_KINDS.includes(needs.kind) ? needs : null;
  const answer = Boolean(open && isChoiceAnswer(message, open));
  const f = readFiling(message, fileCount, hadFiles, { places: claimsPlaces });
  // A console from before the places (docs8 B), asked to file into one of
  // them: the chat handler tells it to reload.
  if (!claimsPlaces && !answer) {
    const fp = readFiling(message, fileCount, hadFiles, { places: true });
    const t = textOf(message);
    out.placesOld = ((LIB_DEST_RE.test(t) || SAFETY_CENTER_RE.test(t) || logoPlace(t))
      && Boolean((fp.filing && fp.places.length) || filesHelp || out.filesAsked)) || shareAsk;
  }
  // Files help overrides a filing reading: there is nothing to file yet. So
  // does a file asked to be made with no file on this turn or earlier ("create
  // a document and upload it to my library"): that file cannot be made yet.
  const nothingToFile = makeHelp && !(Number(fileCount) > 0) && !hadFiles;
  // Nor does a file asked to be made and filed with an earlier file in the
  // thread, unless the filing words name a file of their own: "it" is the
  // file asked for (makeWordsOf reads past another family's nouns too).
  const madeNotNamed = !choice && !(Number(fileCount) > 0) && makeWordsOf(message) && !filingNamesFile(message);
  const filing = f.filing && !answer && !filesHelp && !nothingToFile && !madeNotNamed;
  // ...and the model is told the file cannot be made.
  if (f.filing && madeNotNamed && !claimsMake) out.makeHelp = true;
  out.intent = Object.assign({}, out.intent, { filing });
  if (filing) {
    out.files = true;
    if (claimsPlaces && f.places.length) { out.places = true; out.placeKinds = f.places.slice(); }
    return out;
  }
  if (open) {
    out.files = true;
    out.fileKinds = [open.kind];
    if (claimsPlaces && PLACE_FILE_KINDS.includes(open.kind)) { out.places = true; out.placeKinds = [open.kind]; }
  }
  if (claimsPlaces && needs && typeof needs === 'object' && PLACE_ROW_KINDS.includes(needs.kind)) {
    out.places = true;
    out.placeKinds = [needs.kind];
  }
  return out;
}

function gatePO({ message, renders, threadOwned, shared, needs, records, makeHelp, make }) {
  const none = { offer: false, del: false, kinds: null, families: [], delFamilies: [], delKinds: {}, po: false, intent: readIntent(message, records) };
  if (!Array.isArray(renders) || !renders.includes('action')) return none;
  if (!threadOwned || shared) return none;
  // docs8 B: an open question about a place (the library, the logo) reopens
  // its tool through gate's places path alone, never as a row family's.
  const open = needs && typeof needs === 'object' && needs.kind && !FILE_KINDS.includes(needs.kind)
    && !PLACE_ROW_KINDS.includes(needs.kind) && !SAVE_ROW_KINDS.includes(needs.kind) && !TAG_ROW_KINDS.includes(needs.kind) ? needs : null;
  // A choice button's text is the server's or a record's (a job's name, an
  // order's title, a person's name), sent as if typed: it answers the open
  // question and is never read for change or delete words of its own.
  const answer = Boolean(open && isChoiceAnswer(message, open));
  const intent = answer
    ? Object.assign({}, none.intent, { change: false, poChange: false, del: false, cancelOnly: false, choice: true, families: [], delFamilies: [], delKinds: {} })
    : none.intent;
  const fam = { families: intent.families || [], delFamilies: intent.delFamilies || [], delKinds: intent.delKinds || {} };
  // docs8 A: a file asked to be made opens no PO and no family tool (until C).
  if (makeHelp) return Object.assign({}, none, { intent });
  if (intent.poChange && !make) {
    return Object.assign({ offer: true, del: intent.del || Boolean(open && openAllowsDelete(open)), kinds: null, po: true, intent }, fam);
  }
  if (open) {
    const kinds = [open.kind];
    const po = isPOKind(open.kind);
    if (po && openAllowsDelete(open) && !DELETE_KINDS.includes(open.kind)) kinds.push('po.delete');
    return Object.assign({ offer: true, del: openAllowsDelete(open), kinds, po, intent }, fam);
  }
  // A row family's words alone: its tools, and no purchase-order tool.
  if (make ? fam.families.length > 0 : intent.change) return Object.assign({ offer: true, del: false, kinds: [], po: false, intent }, fam);
  return Object.assign({}, none, { intent });
}

function choiceText(s) {
  return textOf(s).toLowerCase().replace(/[\s.!?]+$/, '');
}

/** Is the message one of the open question's own choices, as its button sends it (or its label)? */
function isChoiceAnswer(message, open) {
  const n = open && open.card && open.card.needs;
  const choices = n && Array.isArray(n.choices) ? n.choices : [];
  const t = choiceText(message);
  if (!t) return false;
  return choices.some(c => c && typeof c === 'object' && [c.value, c.label].some(v => v != null && String(v).trim() && choiceText(v) === t));
}

/** A needs row opens a delete tool only when it is about a delete. */
function openAllowsDelete(open) {
  if (!open) return false;
  if (DELETE_KINDS.includes(open.kind)) return true;
  const n = open.card && open.card.needs;
  return Boolean(n && n.allowDelete === true);
}

// ── A document asked for (C) ─────────────────────────────────────────────
// A make verb, then within a few words a file noun: "make a PDF of last
// week's production", "write a letter to …", "export the truck tickets to
// Excel". Never a folder made ("create a folder called Permits": the
// Documents family's), a custom report or a page's own report (the report
// family's, or a record), or a reading question ("show me …", "how do I …").
const MAKE_VERBS = 'make|makes|making|create|creates|creating|write|writes|writing|draft|drafts|drafting|build|builds|building|export|exports|exporting|generate|generates|generating';
const MAKE_NOUNS = 'documents?|docs?|pdfs?|spreadsheets?|excel|xlsx|word|docx|csv|letters?|rfqs?|memos?|lists?|reports?|workbooks?';
const MAKE_RE = new RegExp(`\\b(?:${MAKE_VERBS})\\b(?:\\s+[^\\s.!?;]+){0,8}?\\s+(?:a\\s+|an\\s+|the\\s+|into\\s+|in\\s+|as\\s+|to\\s+)?(${MAKE_NOUNS})\\b`, 'i');
const MAKE_FOLDER_RE = new RegExp(`\\b(?:${MAKE_VERBS}|add|adds|adding)\\s+(?:(?:a|an|the|new|another|one|empty)\\s+)*(?:sub-?)?folders?\\b`, 'i');
const MAKE_NOT_REPORT_RE = /\b(?:custom|auto|automatic|automated|scheduled|daily|haul(?:ing)?|incident|driver|injury|accident)\s+reports?\b|\breport\s+(?:templates?|schedules?|footer|contacts?|branding)\b/i;
const MAKE_QUESTION_RE = /^\s*(?:how|what|what's|whats|why|where|when|which|who|whose|show|list|tell\s+me|did|does|do\s+(?:we|i|they)|is|are|was|were|has|have|had)\b/i;

// A purchase order named: "PO", "P.O.", "POs", "purchase order", a PO
// number, a delivery (one goes on an order).
const MAKE_PO_RE = /\b(?:p\.?o\.?(?:'?s)?|purchase\s+orders?|deliver(?:y|ies))\b|\bpo[-#\s]?\d+\b/i;
function namesPO(message) { return MAKE_PO_RE.test(textOf(message)); }

/**
 * Does the message ask for a document to be made? → { make }. A make verb
 * whose object is a purchase order ("make a PO from this PDF", "create a PO
 * for Job 1001 from the bid list", "build a purchase order from this pdf")
 * makes an order, not a document; "export the purchase orders to Excel" and
 * "make a PDF of the open POs" are documents.
 */
const MAKE_PHRASE_END = new Set(['from', 'for', 'of', 'on', 'onto', 'with', 'to', 'and', 'or', 'in', 'into', 'as', 'about', 'that', 'which',
  'using', 'by', 'at', 'per', 'off', 'under', 'against', 'showing', 'listing', 'covering', 'including']);
function makesOrder(text, at) {
  // The words right after the verb, up to a preposition or the sentence's
  // end: the thing made is the last of them.
  const words = text.slice(at).split(/[.!?;,\n]/)[0].trim().split(/\s+/).slice(1);
  const phrase = [];
  for (const w of words) {
    if (MAKE_PHRASE_END.has(w.toLowerCase())) break;
    phrase.push(w);
  }
  const head = (phrase[phrase.length - 1] || '').toLowerCase().replace(/[^a-z0-9.'-]/g, '');
  const before = (phrase[phrase.length - 2] || '').toLowerCase();
  return /^(?:p\.?o\.?(?:'?s)?|po-?\d+|deliver(?:y|ies))$/.test(head) || (/^orders?$/.test(head) && before === 'purchase');
}
function readMake(message) {
  const t = textOf(message);
  if (!t || MAKE_QUESTION_RE.test(t) || MAKE_FOLDER_RE.test(t)) return { make: false };
  const re = new RegExp(MAKE_RE.source, 'gi');
  for (const m of t.matchAll(re)) {
    if (!/^export/i.test(m[0]) && makesOrder(t, m.index)) continue;
    if (/^reports?$/i.test(m[1]) && MAKE_NOT_REPORT_RE.test(t)) continue;
    return { make: true };
  }
  return { make: false };
}

// ── Saving a file Mathis made (docs8 D) ──────────────────────────────────
// For a console that claims 'make' (and 'action'), in the user's own unshared
// conversation, where this conversation holds a live draft of theirs
// (`drafts`, the chat handler's count): save or filing words about "it" or
// the file made, with no file on this turn, offer the save tool alone
// (gate.save): no purchase-order, family, filing or places tool, and no
// files help. Never when the same words ask for a file to be made (make
// words: that file is made first). An open question of the save card's kind,
// answered with one of its own choices, reopens it; a pressed Save… button
// (saveDraft: the handler sends one only for a console that claims 'make',
// in the user's own conversation) is a save, even of a draft no longer live
// (the save card then says it is no longer waiting). With no live draft and
// no button, every message reads as before.
//
// Which words save (SV): "save it", "keep it", "store it", "file it" and
// "upload it" alone, or followed by a place, who may read it or a title
// ("save it to my library", "file it for Turf, level 1 and up", "save it as
// Weekly Hours"); "put", "add", "attach", "move" and "drop" only with a place
// that holds files (the library, a folder, Documents, an order) or who may
// read it. A pronoun followed by another word is about something else
// ("move that delivery to Friday", "keep it short", "add that supplier"),
// and so is a place that holds no files ("add this to the fuel log", "move it
// to next Monday"). Words that name a file the user attached ("the file I
// attached earlier", "my upload") are never a save of a file Mathis made:
// they read as before (the filing cards, D-9), unless they also name the
// file Mathis made.
const SAVE_ROW_KINDS = ['library.save'];
const SAVE_LEAD = '(?:(?:please|pls|ok(?:ay)?|now|then|and|also|just|go\\s+ahead\\s+and|can\\s+you|could\\s+you|would\\s+you|will\\s+you)\\s+)*';
const SAVE_VERB = '(?:save|keep|store|file|put|add|upload|attach|move|drop)';
const SAVE_NOUN = '(?:file|document|doc|spreadsheet|workbook|pdf|excel(?:\\s+file)?|csv|word\\s+doc(?:ument)?|draft|rfq|memo|letter|report|list)';
const SAVE_RE = new RegExp(`^${SAVE_LEAD}(${SAVE_VERB})\\s+(?:it|that|this|(?:the|your|my|that|this)\\s+(?:new\\s+)?${SAVE_NOUN}(?:\\s+(?:you|mathis)\\s+(?:just\\s+)?(?:made|created|generated|wrote|drew\\s+up))?)\\b`, 'i');
const SAVE_CLAUSE_RE = /[,;:!?\n]+|\.(?=\s|$)/;
// What may follow the file named: nothing (or a word of manners), a place, who may read it, or a title.
const SAVE_ALONE_VERB_RE = /^(?:save|keep|store|file|upload)$/i;
const SAVE_STORE_VERB_RE = /^(?:save|store|file|upload)$/i;
const SAVE_NOTHING_RE = /^(?:\s+(?:please|now|too|again|as\s+well|for\s+me|for\s+now|thanks|thank\s+you))*\s*$/i;
const SAVE_PREP_RE = /^\s+(?:to|in|into|inside|under|on|onto|for|as|at|with)\b/i;
const SAVE_PLACE_RE = /^\s+(?:to|in|into|inside|under|on|onto)\s+(?:[^,;:!?\n]*?\s)?(?:(?:mathis\s+)?library|folders?|my\s+files|documents?|docs|purchase\s+orders?|p\.?\s?o\.?(?:\s*[-#]?\s*\d+)?|po-?\d+|orders?)\b/i;
const SAVE_FOR_RE = /^\s+for\s+(?:[^,;:!?\n]*?\s)?(?:me|myself|everyone|everybody|company|levels?|admins?|division|turf|paving|kiewit|pinetree|mansio|trucking|dust|quarry|intercompany|sales|safety|purchasing)\b/i;
const SAVE_DRAFT_RE = /^\s+as\s+(?:a\s+)?drafts?\b/i;
const SAVE_EARLIER_RE = /\b(?:i|we)\s+(?:just\s+|already\s+)?(?:attached|uploaded|sent|added|dropped|pasted|gave\s+you)\b|\battached\s+(?:earlier|before|previously|above|last\s+time)\b|\b(?:earlier|previous)\s+(?:file|document|doc|pdf|upload|attachment)\b|\b(?:my|the|that|this)\s+(?:upload|attachment)s?\b/i;
const SAVE_MADE_RE = /\b(?:you|mathis)\s+(?:just\s+)?(?:made|created|generated|wrote|drew\s+up|put\s+together)\b/i;
function saveClause(c) {
  const m = SAVE_RE.exec(c);
  if (!m) return false;
  const verb = m[1], tail = c.slice(m[0].length);
  if (SAVE_DRAFT_RE.test(tail)) return false;
  if (SAVE_NOTHING_RE.test(tail)) return SAVE_ALONE_VERB_RE.test(verb);
  if (SAVE_PLACE_RE.test(tail) || SAVE_FOR_RE.test(tail)) return true;
  return SAVE_STORE_VERB_RE.test(verb) && SAVE_PREP_RE.test(tail);
}
function saveWordsOf(message) {
  const t = textOf(message);
  if (SAVE_EARLIER_RE.test(t) && !SAVE_MADE_RE.test(t)) return false;
  return t.split(SAVE_CLAUSE_RE).some(c => saveClause(c.trim()));
}
function readSave(out, { message, renders, threadOwned, shared, needs, fileCount, drafts, saveDraft }) {
  if (!Array.isArray(renders) || !renders.includes('action') || !renders.includes('make') || !threadOwned || shared) return false;
  const open = needs && typeof needs === 'object' && SAVE_ROW_KINDS.includes(needs.kind) ? needs : null;
  const answer = Boolean(open && isChoiceAnswer(message, open));
  // A choice button of another kind's open question, sent back as if typed
  // ("Just attach the file to PO-0120", the order-and-file card's), answers
  // that question: never read for save words of its own.
  const otherChoice = !open && Boolean(needs && typeof needs === 'object' && isChoiceAnswer(message, needs));
  const words = !(Number(fileCount) > 0) && !out.make
    && (Boolean(saveDraft) || (!otherChoice && Number(drafts) > 0 && saveWordsOf(message)));
  if (!answer && !words) return false;
  Object.assign(out, { save: true, offer: false, del: false, kinds: [], families: [], delFamilies: [], delKinds: {}, po: false,
    files: false, fileKinds: null, places: false, placeKinds: null, placesOld: false, filesHelp: false, filesAsked: false, makeHelp: false });
  return true;
}

// ── Tagging people on a library file (docs8 E) ──────────────────────────
// For a console that claims 'tags' (and 'action'), in the user's own unshared
// conversation: "tag demo.l2 on it", "untag demo.l2", "take demo.l2 off the
// spec", "share this file with demo.l2" offer the tag tools alone
// (gate.tags): no purchase-order, family, filing or places tool. Sharing with
// a division, a level, the company or everyone is a filing (B's), never a
// tag; a conversation shared is the sharing stack's. Never when the same
// words ask for a file to be made (save it first). An open question of a tag
// card's kind reopens its tool on one of its own choices, or on a reply of
// names alone to a question that has none. Every other console reads
// exactly as before.
const TAG_ROW_KINDS = ['tag.add', 'tag.remove'];
// A person: a username ("demo.l2"), or a crew name of two or three words an
// admin linked to a login ("Sample Person"; letters only, no little words).
const TAG_NAME = '@?[a-z0-9][a-z0-9._-]{0,59}';
const TAG_STOP = '(?:on|in|to|onto|into|and|with|for|off|from|of|at|by|as|the|a|an|it|this|that|these|those|my|our|your|their|his|her|'
  + 'every|each|all|any|some|no|none|please|too|also|now|then|never|mind|cancel|stop|forget|thanks|thank|yes|yeah|ok|okay|sure|'
  + 'what|who|why|how|when|where|which|is|are|was|do|does|did|can|could|would|should|will|i|me|you|we|they)';
const TAG_WORD = `(?!${TAG_STOP}\\b)[a-z][a-z'\u2019-]*`;
const TAG_PERSON = `(?:${TAG_WORD}(?:\\s+${TAG_WORD}){1,2}|${TAG_NAME})`;
const TAG_MORE = `((?:\\s*(?:&|\\band\\b)\\s*${TAG_PERSON})*)`;
const TAG_NOT_NAME = /^@?(?:it|this|that|these|those|the|a|an|my|our|your|their|his|her|them|him|me|myself|us|everyone|everybody|anyone|all|people|files?|documents?|docs?)$/i;
// "tag demo.l2", "tag demo.l2 and demo.l3 on the spec", "tag Sample Person on it": names, then only "on/in/to …".
const TAG_ADD_RE = new RegExp(`^${SAVE_LEAD}(?:tag|mention)\\s+(${TAG_PERSON})${TAG_MORE}(?:\\s+(?:on|in|to|onto)\\s+.*)?\\s*[.!]?$`, 'i');
const TAG_OFF_RE = new RegExp(`^${SAVE_LEAD}(?:(?:remove|take)\\s+(${TAG_PERSON})${TAG_MORE}\\s+(?:off|from)\\s+(?:it|this|that|the\\s+(?:file|document|doc|pdf|spreadsheet|drawing)|my\\s+(?:file|document))\\b)`, 'i');
// "untag tg.l3", "untag Sample Person", "untag me": the verb, unless the
// clause names a record of another kind ("untag the Sample School
// opportunity" is the CRM's Tag field, never a file's tag).
const TAG_UNTAG_RE = new RegExp(`^${SAVE_LEAD}un-?tag\\b`, 'i');
// "remove my tag", "remove the tag from it", "delete the tags on the file",
// "remove the tag for tg.l3": the bare words count only for a tag of one's
// own, with the file pointed at, or with a name shaped like a login, and
// nothing after. "remove the tag from the Sample Co opportunity", "remove the
// tags from the PO" and "delete the tag from the safety document" are
// changes to those records (the CRM's Tag field and the like).
const TAG_FILE_PTR = '(?:it|this|that|(?:the|this|that|my)\\s+(?:file|document|doc|pdf|spreadsheet|drawing))';
const TAG_OFF_BARE_RE = new RegExp(`^${SAVE_LEAD}(?:remove|take|delete)\\s+(?:(the|my|their|his|her)\\s+)?tags?(?:\\s+(?:for|of)\\s+(${TAG_NAME}))?(?:\\s+(?:off|from|on)\\s+(${TAG_FILE_PTR}))?(?:\\s+off)?\\s*[.!]?$`, 'i');
const TAG_RECORD_RE = /\b(?:crm|opportunit(?:y|ies)|contacts?|compan(?:y|ies)|schools?|leads?|deals?|prospects?|procurement|purchase\s+orders?|p\.?\s?o\.?s?|po[\s#-]*\d+|suppliers?|vendors?|safety|rows?|records?|entr(?:y|ies)|trucks?|equipment)\b/i;
// "take demo.l2 off it" reads as an untag only for a name shaped like a
// login (a dot, a digit, an underscore or an @), or with the word "tag":
// "remove gravel from it" is a change to something else.
const TAG_LOGIN_SHAPED = /[._@0-9]/;
const TAG_WORD_RE = /\btags?\b/i;
// "share this file with demo.l2": a file shared with people named, and nothing after the names.
const TAG_SHARE_RE = new RegExp(`^${SAVE_LEAD}share\\s+(?:it|this|that|(?:the|this|that|my)\\s+(?:file|document|doc|pdf|spreadsheet|drawing|workbook|report|spec|specs|plans?|letter|memo|list)|(?:the|my)\\s+[^,;:!?\\n]{1,60}?)\\s+with\\s+(${TAG_PERSON})${TAG_MORE}\\s*[.!]?$`, 'i');
// Sharing with a place, a level or everyone: a filing (B), or the sharing stack's.
const TAG_SHARE_NOT = /^@?(?:the|whole|entire|company|everyone|everybody|anyone|all|team|crew|office|me|myself|us|them|him|her|turf|paving|kiewit|pinetree|mansio|quarry|trucking|dust|safety|purchasing|central|general|level|levels|sales|admins?|management|division|divisions|executive|executives)$/i;
const TAG_CONVERSATION_RE = /\b(?:conversation|chat|thread|answer|question|link)s?\b/i;
const TAG_NAMES_ONLY_RE = new RegExp(`^\\s*${TAG_PERSON}${TAG_MORE}\\s*[.!]?\\s*$`, 'i');
const tagNames = (first, more) => [first].concat(String(more || '').split(/\s*(?:&|\band\b)\s*/i).map(x => x.trim()).filter(Boolean));
// A name of several words is a crew name: none of its words may be a place, a level or a pronoun.
const tagNotPerson = n => TAG_NOT_NAME.test(n) || (/\s/.test(n) && n.split(/\s+/).some(w => TAG_NOT_NAME.test(w) || TAG_SHARE_NOT.test(w)));
function tagWordsOf(message) {
  const t = textOf(message);
  if (!t) return null;
  for (const c0 of t.split(SAVE_CLAUSE_RE)) {
    const c = c0.trim();
    const add = TAG_ADD_RE.exec(c);
    if (add && !tagNames(add[1], add[2]).some(tagNotPerson)) return 'add';
    const off = TAG_OFF_RE.exec(c);
    if (off && !tagNames(off[1], off[2]).some(tagNotPerson)
      && (tagNames(off[1], off[2]).every(n => TAG_LOGIN_SHAPED.test(n)) || TAG_WORD_RE.test(c))) return 'remove';
    if (TAG_UNTAG_RE.test(c) && !TAG_RECORD_RE.test(c)) return 'remove';
    const bare = TAG_OFF_BARE_RE.exec(c);
    if (bare && (String(bare[1] || '').toLowerCase() === 'my' || bare[3] || (bare[2] && TAG_LOGIN_SHAPED.test(bare[2])))) return 'remove';
    const share = TAG_SHARE_RE.exec(c);
    if (share && !tagNames(share[1], share[2]).some(n => tagNotPerson(n) || TAG_SHARE_NOT.test(n)) && !TAG_CONVERSATION_RE.test(c)) return 'add';
  }
  return null;
}
function readTags(out, { message, renders, threadOwned, shared, needs }) {
  if (!Array.isArray(renders) || !renders.includes('action') || !renders.includes('tags') || !threadOwned || shared) return false;
  const open = needs && typeof needs === 'object' && TAG_ROW_KINDS.includes(needs.kind) ? needs : null;
  const asked = open && open.card && open.card.needs;
  const answer = Boolean(open && (isChoiceAnswer(message, open)
    || (asked && !(Array.isArray(asked.choices) && asked.choices.length) && TAG_NAMES_ONLY_RE.test(textOf(message)) && !TAG_NOT_NAME.test(textOf(message).trim()))));
  const words = !out.make && tagWordsOf(message);
  if (!answer && !words) return false;
  Object.assign(out, { tags: true, tagKinds: answer ? [open.kind] : null, offer: false, del: false, kinds: [], families: [], delFamilies: [], delKinds: {},
    po: false, files: false, fileKinds: null, places: false, placeKinds: null, placesOld: false, filesHelp: false, filesAsked: false, makeHelp: false });
  return true;
}

// ── A file shared with a division at a level (the owner's Q19) ──────────────
// For a console that claims 'places' (and 'action' and 'files'), in the
// user's own unshared conversation: "share this with Paving, level 1 and up",
// "let Turf level 2 and up see this", "make this visible to everyone in Dust
// Control", "make it available to the whole company" offer the library
// filing card alone (gate.share: places, placeKinds ['library.file']), never
// a purchase-order, family, Documents, save or tag tool. The file is one
// attached to this message; with none here, one attached earlier in this
// conversation and pointed at ("share it with Paving"), while no file Mathis
// made is waiting to be saved (that file keeps its own save card). Who may
// read it is exactly one division (one the library files to) or the whole
// company, with level words or none: any other word ("Turf managers", a
// person, "everyone" alone, the Safety Center as a place) is not read, so the
// card is never wider than what was typed ("Paving sales", "level 1 only" and
// "admins only" are not read either: the library has no such level). The
// card itself checks the division is the login's, the level is one it holds
// there, and the whole company is a company admin's (the library's own
// rules). Tag words and a made file's save words are read first; a pressed
// button answering another open question is never read as this. Another
// request in another sentence of the message ("Attach this to PO-0118. Share
// it with Paving too.") keeps its own tools, and the library card is offered
// beside them. Make words in another sentence ("Make a PDF of the open jobs.
// Share it with Paving.") or the file Mathis made named ("the file you made")
// are never this: "it" there is the file asked to be made, never one
// attached.
const SHARE_LEAD = '(?:(?:ok(?:ay)?|yes|yeah|yep|sure|great|good|perfect|thanks|thank\\s+you|now|then|also|just|so|and|hey|hi|mathis|please|pls|'
  + 'go\\s+ahead\\s+and|(?:can|could|would|will)\\s+(?:you|u)|i\\s+(?:want|need)\\s+you\\s+to|i(?:\'d|\\s+would)\\s+like\\s+you\\s+to)[\\s,]+)*';
// Never "report" or "list": "share the report with the division" is a custom report's own sharing, and lists are the pick lists'.
const SHARE_NOUN = '(?:file|document|doc|pdf|photo|picture|pic|image|scan|spreadsheet|workbook|drawing|spec|plan|letter|memo|receipt|quote|invoice|attachment|upload)s?';
// The file: pointed at, named by what it is ("the curb spec", "my grade
// sheet pdf"), by its place among the files ("the second one"), by its file
// name ("curb-spec.pdf") or a quoted title. Which file that is stays the
// card's to resolve, never guessed.
const SHARE_ORD = '(?:first|second|third|last|latest|newest|other|earlier|previous|attached)';
const SHARE_EXT = '(?:pdf|docx?|xlsx?|xlsm|csv|pptx?|png|jpe?g|gif|heic|webp|tiff?|txt|dwg)';
const SHARE_OBJ = `(?:it|this|that|these|those|them|both(?:\\s+of\\s+them)?|all\\s+of\\s+them|`
  + `(?:the|this|that|these|those|my|our|both)\\s+(?:[a-z0-9][a-z0-9'-]*\\s+){0,3}?${SHARE_NOUN}|`
  + `the\\s+${SHARE_ORD}(?:\\s+one)?|"[^"]{1,120}"|[a-z0-9][a-z0-9._-]{0,80}\\.${SHARE_EXT})`;
const SHARE_POLITE = '(?:\\s+(?:please|too|now|thanks|thank\\s+you))*';
// Each form: [pattern, group of who, group of the file named or null].
const SHARE_FORMS = [
  [new RegExp(`^${SHARE_LEAD}share\\s+(?:(${SHARE_OBJ})\\s+)?(?:with|to)\\s+(.+)$`), 2, 1],
  [new RegExp(`^${SHARE_LEAD}let\\s+(.+?)\\s+(?:see|read|open|view|have|access)\\s+(${SHARE_OBJ})${SHARE_POLITE}$`), 1, 2],
  [new RegExp(`^${SHARE_LEAD}make\\s+(${SHARE_OBJ})\\s+(?:visible|available|readable|viewable|accessible|open)\\s+(?:to|for)\\s+(.+)$`), 2, 1],
  [new RegExp(`^${SHARE_LEAD}open\\s+(${SHARE_OBJ})\\s+(?:up\\s+)?(?:to|for)\\s+(.+)$`), 2, 1],
  [new RegExp(`^${SHARE_LEAD}give\\s+(.+?)\\s+access(?:\\s+to\\s+(${SHARE_OBJ}))?${SHARE_POLITE}$`), 1, 2],
  [new RegExp(`^${SHARE_LEAD}put\\s+(${SHARE_OBJ})\\s+(?:out|up)\\s+(?:for|to)\\s+(.+)$`), 2, 1],
];
// The words who may read it is said in: one division's words, the company's, levels, and small words.
const SHARE_WHO_WORDS = new Set(['turf', 'management', 'paving', 'kiewit', 'pinetree', 'mansio', 'quarry', 'dust', 'control', 'trucking',
  'intercompany', 'executive', 'executives', 'scheduler', 'payroll', 'fuel', 'administration', 'purchasing', 'purchase', 'orders', 'central',
  'general', 'safety', 'company', "company's", 'companywide', 'wide', 'whole', 'entire', 'everyone', 'everybody', 'all', 'level', 'levels', 'lvl', 'one',
  'two', 'three', 'up', 'above', 'higher', 'over', 'plus', 'admins', 'admin', 'administrators', 'administrator', 'only', 'sales', 'included',
  'including', 'there', 'every', 'the', 'in', 'at', 'of', 'across', 'and', 'or', 'to', 'for', 'from', 'on', 'people', 'folks', 'members',
  'division', 'team', 'please', 'thanks', 'thank', 'you', 'too', 'now', 'as', 'well', 'our', 'my']);
// One division the library files to, by the words its people call it ("dust control", "pinetree").
const SHARE_DIVISIONS = [
  ['mansio', /\b(?:kiewit\s+)?mansio\b/],
  ['kiewit', /\b(?:kiewit\s+)?pinetree\b|\bkiewit\b(?!\s+mansio)/],
  ['turf', /\bturf(?:\s+management)?\b/],
  ['paving', /\bpaving\b/],
  ['quarry', /\bquarry\b/],
  ['dust', /\bdust(?:\s+control)?\b/],
  ['trucking', /\btrucking\b/],
  ['intercompany', /\bintercompany\b/],
  ['executive', /\bexecutives?\b/],
  ['scheduler', /\bscheduler\b/],
  ['payroll', /\bpayroll\b/],
  ['fuel_admin', /\bfuel\s+admin(?:istration)?\b/],
  ['purchase_orders', /\bpurchase\s+orders\b|\b(?:central\s+|general\s+)?purchasing\b/],
  ['safety', /\bsafety\b/],
];
// The whole company, as the library card reads it (kinds/library.js COMPANY_RE).
const SHARE_COMPANY_RE = /\b(?:whole|entire)\s+company\b|\bcompany-?\s?wide\b|\bthe\s+company\b/;
// Quarry Sales is a field division (no library), never Quarry at "everyone".
const SHARE_NOT_RE = /\bquarry\s+sales\b|\bsafety\s+cent(?:er|re)\b/;
// The library has no "sales only" or "level 1 only" level: "Paving sales" is
// not everyone in Paving, nor "admins only" level 3 and admins. Only the
// library's own words with these are read ("everyone in Paving, sales
// included", "level 3 and admins only").
const SHARE_SALES_OK_RE = /\bsales\s+included\b|\bincluding\s+sales\b/;
const SHARE_ONLY_OK_RE = /\b(?:level|lvl|l)\s*-?\s*(?:3|three)\s+and\s+admins\s+only\b/;

/**
 * Sharing words: { who: 'division' | 'company', division (the words typed,
 * or null), pointed (a file named or pointed at) }, or null. Read only from
 * one clause, the request's verb first (after "ok", "please", "can you"...).
 */
function shareWordsOf(message) {
  const r = shareRead(message);
  return r ? { who: r.who, division: r.division, pointed: r.pointed } : null;
}

/** shareWordsOf, with `rest`: the message without the sharing clause (the other requests in it). */
function shareRead(message) {
  const t = textOf(message);
  if (!t || HELP_RE.test(t)) return null;
  // Each clause with the break after it, so the rest keeps its own sentences.
  const parts = t.split(/([;:!?]+|\.(?=\s|$))/);
  for (let i = 0; i < parts.length; i += 2) {
    const c = String(parts[i] || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim();
    if (!c) continue;
    for (const [re, whoAt, objAt] of SHARE_FORMS) {
      const m = re.exec(c);
      if (!m) continue;
      const who = String(m[whoAt] || '').trim();
      if (!who || SHARE_NOT_RE.test(who)) continue;
      if (/\bsales\b/.test(who) && !SHARE_SALES_OK_RE.test(who)) continue;
      if (/\bonly\b/.test(who) && !SHARE_ONLY_OK_RE.test(who)) continue;
      const toks = who.split(/[^a-z0-9']+/).filter(Boolean);
      if (!toks.length || !toks.every(w => SHARE_WHO_WORDS.has(w) || /^\d$/.test(w) || /^l[1-3]$/.test(w))) continue;
      const divs = SHARE_DIVISIONS.filter(([, r]) => r.test(who));
      const company = SHARE_COMPANY_RE.test(who);
      if (company ? divs.length : divs.length !== 1) continue;
      const pointed = Boolean(m[objAt]);
      const rest = parts.filter((p, k) => k !== i && k !== i + 1).join('').replace(/\s+/g, ' ').trim();
      if (company) return { who: 'company', division: null, pointed, rest };
      return { who: 'division', division: divs[0][1].exec(who)[0], pointed, rest };
    }
  }
  return null;
}

/**
 * Is this a share turn (before the console's claims)? → the sharing words
 * with `rest`, or null. A file attached to this message; or, with none here,
 * one attached earlier and pointed at, while no file Mathis made waits to be
 * saved here. Never with make words in another clause, nor with the file
 * Mathis made named: "it" is then that file, never one attached.
 */
function shareAskOf({ message, fileCount, hadFiles, drafts }) {
  const s = shareRead(message);
  if (!s) return null;
  if (s.rest && (makeWordsOf(s.rest) || readMake(s.rest).make)) return null;
  if (SAVE_MADE_RE.test(textOf(message))) return null;
  if (Number(fileCount) > 0) return s;
  return hadFiles && s.pointed && !(Number(drafts) > 0) ? s : null;
}

// ── A document given with a named order (lane G) ─────────────────────────────
// "enter this invoice on PO-0120" books a delivery from it, with the file on
// it; "attach this to PO-0120" only attaches; "add this invoice to PO-0120"
// says neither, and is asked with two buttons. Only the typed words count.
const PO_FILE_DELIVERY_RE = /\b(?:receiv(?:e|es|ed|ing)|deliver(?:y|ies|ed)|tickets?|quantit(?:y|ies)|qty|enter(?:s|ed|ing)?|book(?:s|ed|ing)?)\b/i;
const PO_FILE_ATTACH_RE = /\battach(?:es|ed|ing)?\b|\badd\s+(?:the|this|that|my)\s+(?:file|pdf|picture|photo|document|scan)\b/i;

/** 'delivery', 'attach' or 'unclear', from the typed words alone. */
function readPoFile(message) {
  const t = textOf(message);
  if (PO_FILE_DELIVERY_RE.test(t)) return 'delivery';
  if (PO_FILE_ATTACH_RE.test(t)) return 'attach';
  return 'unclear';
}

module.exports = { CHANGE_VERBS, DELETE_KINDS, PO_DELETE_KINDS, FILE_KINDS, PLACE_ROW_KINDS, PLACE_FILE_KINDS, FAMILY_NOUNS, readIntent, deleteFamilies, deleteTargets, readFiling, gate, openAllowsDelete, isChoiceAnswer, isPOKind, readMake,
  readPoFile,
  // docs8 D
  SAVE_ROW_KINDS, saveWordsOf,
  // docs8 E
  TAG_ROW_KINDS, tagWordsOf,
  // Q19
  shareWordsOf };

// ── F0: the job cards' lists, Field Types and Scope of Work ──────────────────
// The Field Type on Turf's and Paving's job cards offers Manage Lists' Field
// Types (the Daily Tracking rows' own list), and their Scope of Work Manage
// Lists' Scope of Work. The pick-list family opens on "field type" as it did,
// so the job or project field types and the Field Type dropdown on the job
// card are Field Types. It opens on the Scope of Work list too: by a list
// word ("the scope of work list, dropdown, choices or options"), as what a
// value is added to ("add Full Conversion to the scope of work"), or by the
// plural, "scopes of work", which is a list noun as "field types" is (a job
// has one Scope of Work). Never by the singular alone, nor by a bare "scope":
// a job's own Project Scope / Description, or its own Scope of Work ("set
// the scope of work on the Maple job to Full Conversion"), is that job's.
// A value taken off the Field Type dropdown on the job card, the job or
// project field types by name, the Scope of Work list by a list word or the
// scopes of work is the list's delete; one job's own Field Type ("remove
// Lacrosse from the Maple job's field type") is not.
const CARD_LIST_WORDS = 'drop[\\s-]?downs?|box(?:es)?|selects?|pickers?|menus?|lists?|options|choices';
const SOW_LIST_WORDS = 'drop[\\s-]?downs?|lists?|choices|options|tabs?';
const SOW_NAMED = new RegExp(`\\bscopes?\\s+of\\s+works?\\s+(?:${SOW_LIST_WORDS})\\b`
  + '|\\b(?:add|put)\\b[^.?!]{0,60}?\\bto\\s+(?:the\\s+)?scopes?\\s+of\\s+works?\\b(?!\\s+(?:on|for|of)\\b)', 'i');
const SOW_PLURAL = /\bscopes\s+of\s+works?\b/i;
const PICK_LIST_BEFORE_F0 = FAMILY_NOUNS['pick-list'];
FAMILY_NOUNS['pick-list'] = { test: t => PICK_LIST_BEFORE_F0.test(t) || SOW_NAMED.test(t)
  || (SOW_PLURAL.test(t) && !PICK_LIST_NOT.test(t) && !payrollNamed(t)) };
// A Field Type or a Scope of Work taken off one job is that job's own box,
// never a value taken off the list, however it is said (deleteTargets): the
// delete's clause names one job (its number, "job 24-118", or a word naming
// it before "job" or "project": "the Maple job", "the Pinwheel Park Field
// job", "this job"), or its object is the box itself, with no value ("remove
// the field type from …", "delete the job's field type"); and it says no
// list word (dropdown, list, choices, options, menu, picker, select, Manage
// Lists, a pick list), nor the jobs' list as a whole ("the job or project
// field types", "the field types for jobs", "… on the job card"). Such a
// clause opens no list delete: "remove Hybrid from the field types", "delete
// the Hybrid field type" and "remove Hybrid from the Field Type dropdown on
// the job card" still do.
const BOX_ABOUT = /\bfield[\s-]+types?\b|\bscopes?\s+of\s+works?\b/;
const BOX_LIST_SAID = /\b(?:drop[\s-]?downs?|lists?|choices|options|menus?|pickers?|selects?|manage|pick)\b/;
const BOX_ALL_JOBS = new RegExp('\\b(?:the|a|an|each|every|all|our|any)\\s+(?:jobs?|projects?)(?:\\s+(?:cards?|details))?\\s+(?:field[\\s-]+types|scopes\\s+of\\s+works?)\\b'
  + '|\\b(?:field[\\s-]+types?|scopes?\\s+of\\s+works?)\\s+(?:for|of|on|in)\\s+(?:all\\s+|the\\s+|our\\s+)?(?:jobs|projects)\\b'
  + '|\\b(?:on|in|of|for|from)\\s+(?:the\\s+|each\\s+|every\\s+|a\\s+|all\\s+|our\\s+)?(?:jobs?|projects?)(?:\'s|s\')?[\\s-]+(?:cards?|details)\\b');
const BOX_ONE_JOB = new RegExp('(?:^|\\s)(?!po-)[a-z]{1,5}-\\d{2,}(?=\\s|$)|\\b(?:job|project)\\s*#?\\s*[a-z0-9][\\w-]*\\d'
  + '|(?:^|\\s)(?!(?:the|a|an|each|every|all|our|any|your|my|their|new|next|no|open|active|from|on|of|for|in|to|off|at|by|with|and|or|remove|removes|removing|delete|deletes|deleting'
  + '|erase|erases|erasing|clear|clears|clearing|take|takes|taking|get|rid)\\s)[a-z0-9][\\w\'&.-]*\\s+(?:job|project)(?=\\s|$)');
const BOX_DET = new Set(['the', 'a', 'an', 'its', 'this', 'that', 'their', 'his', 'her', 'my', 'our', 'your', 'job', 'jobs', 'project', 'projects', 'card', 'cards']);
/** Is this delete object (deleteObjects) one job's own Field Type or Scope of Work, not a value off the list? */
function cardBoxDelete(o) {
  const clause = o.w.join(' ');
  if (!BOX_ABOUT.test(o.obj.concat(o.w.slice(o.p)).join(' ')) || BOX_LIST_SAID.test(clause) || BOX_ALL_JOBS.test(clause)) return false;
  const bare = o.obj.filter(x => !BOX_DET.has(x)).join(' ') + (o.w[o.p] === 'of' && /^works?$/.test(o.w[o.p + 1] || '') ? ' of work' : '');
  return /^(?:field[\s-]+type|scope of work)$/.test(bare) || BOX_ONE_JOB.test(clause);
}
// Named as what a value is taken off (a delete's container, read on the
// gate's words, which drop a "'s"): Field Types by the job card's dropdown or
// as the job or project field types, never one job's box ("the Maple job's
// field type" reads "maple job field type"); the Scope of Work by a list
// word or the plural.
const CARD_PLACE = "(?:on|in|of|for|from)\\s+(?:the\\s+|each\\s+|every\\s+|a\\s+|all\\s+|our\\s+)?(?:jobs?|projects?)(?:'s|s')?[\\s-]+(?:cards?|details)\\b";
const FT_BY_NAME = head => `\\b${head}(?:'s|s')?[\\s-]+field[\\s-]+types\\b`
  + `|\\b${head}(?:'s|s')?[\\s-]+field[\\s-]+types?[\\s-]+(?:${CARD_LIST_WORDS})\\b`;
const CARD_LISTS_CONTAINER = new RegExp([FT_BY_NAME('(?:jobs?|projects?)'), FT_BY_NAME('(?:jobs?|projects?)[\\s-]+(?:cards?|details)'),
  `\\bfield[\\s-]+types?[\\s-]+(?:${CARD_LIST_WORDS})\\b(?:[^.?!]|\\.(?=\\S)){0,40}?\\b${CARD_PLACE}`,
  `\\bscopes?\\s+of\\s+works?\\s+(?:${SOW_LIST_WORDS})\\b`, '\\bscopes\\s+of\\s+works?\\b'].join('|'), '');
const PICK_LIST_CONTAINER_BEFORE_F0 = CONTAINER_RE['pick-list'];
CONTAINER_RE['pick-list'] = { test: s => PICK_LIST_CONTAINER_BEFORE_F0.test(s) || CARD_LISTS_CONTAINER.test(s) };

// ── PR 4 G4: a job's bid lines, their change orders, Mark Complete ──────────
// Added after the families before them. bid-line: a bid line or item, a sub
// code, Plan / Day (the planned rate), the quick edit, or a change order on a
// line ("add a change order of 50 to sub code 05 on job MR-101"); or a line's
// unit cost, quantity, cost code, start or target date, or Complete, with the
// line or the job it is on named. Never a purchase order's line or code ("change
// the cost code on PO 12"), a Procurement row, a Manage Lists entry, a
// timesheet's or payroll's coding, a planner day, a report, the Scale of
// Economy or a Construction Schedule row; a line named a bid line is one
// beside them all the same. A change order put in a report is the report's.
const BID_EXPLICIT = /\bbid\s+(?:lines?|items?|qty|quantit(?:y|ies))\b/i;
const BID_STRONG = /\bsub[\s-]*codes?\b|\bplan\s*\/\s*day\b|\bplan(?:ned)?\s+(?:rate|per\s+day)\b|\bquick[\s-]+edit\b|\bline\s+items?\b/i;
const BID_CO = /\bchangeorders?\b/i;
const BID_CO_ELSEWHERE = /\b(?:to|in|into|on|onto)\s+(?:my|the|a|an|our|this|that)\s+(?:[\w'-]+\s+){0,2}?(?:reports?|e-?mails?|summary|notes?)\b/i;
const BID_LINE_WORD = /\blines?\b/i;
const BID_LINE_FIELD = /\bunit\s+costs?\b|\bquantit(?:y|ies)\b|\bqty\b|\bcost[\s-]*codes?\b/i;
const BID_LINE_STATE = /\bstart\s+date\b|\btarget\s+date\b|\b(?:in)?complete\b/i;
const BID_QTY = /(?:^|\s)[+-]?\d[\d,]*(?:\.\d+)?\b/;
const BID_CO_CODE = /\bcost[\s-]*codes?\s*#?\s*\d/i;
const BID_LINE_OWN = /\bunit\s+costs?\b|\bquantit(?:y|ies)\b|\bqty\b/i;
// Read as the gate reads them (familyNamed: "the Job Cost report" is a
// report's though it names no custom report). Fuel Admin's statement and
// match lines and the crew Scheduler's bookings, note lines and board rows
// (said without the word "scheduler") are theirs, never a bid line.
const BID_NOT_FAMILIES = ['procurement', 'pick-list', 'timesheet', 'payroll', 'planner', 'report', 'scale', 'schedule-template', 'crm', 'quarry-sales', 'fuel', 'driver',
  'fuel-admin', 'scheduler-booking', 'scheduler-board'];
const bidYields = (t, but) => BID_NOT_FAMILIES.some(f => f !== but && FAMILY_NOUNS[f] && familyNamed(f, t));
const BID_NOT = /\bconstruction\s+schedule\b|\bscheduler\b|\bdaily\s+(?:entr(?:y|ies)|rows?|tracking)\b/i;
function bidNamed(t) {
  if (JOB_READ_ASK.test(t) || BID_NOT.test(t)) return false;
  if (FAMILY_NOUNS.planner && FAMILY_NOUNS.planner.test(t)) return false;
  if (BID_EXPLICIT.test(t)) return true;
  // A change order, or a line's quantity, unit cost, dates or Complete, on a
  // line's numbered cost code, its job named ("delete change order 2 on cost
  // code 2100 / 05 of the … job", "change the unit cost of cost code 2100 to
  // 45 on the … job", "mark cost code 2100 complete on job MR-101"): the
  // line's, though "cost code" names the Manage Lists list too (its tools stay
  // beside, as they did; a list entry has none of these fields).
  if ((BID_CO.test(t) || BID_LINE_OWN.test(t) || BID_LINE_STATE.test(t)) && BID_CO_CODE.test(t) && jobPointed(t) && !BID_CO_ELSEWHERE.test(t)
    && !NOUN_RE.test(t) && !PICK_LIST_NAMED.test(t) && !bidYields(t, 'pick-list')) return true;
  if (NOUN_RE.test(t) || bidYields(t)) return false;
  if (BID_CO.test(t)) return !BID_CO_ELSEWHERE.test(t) && (BID_STRONG.test(t) || BID_LINE_WORD.test(t) || BID_LINE_FIELD.test(t) || jobPointed(t) || BID_QTY.test(t));
  if (BID_STRONG.test(t)) return true;
  const lineNamed = BID_LINE_WORD.test(t) && jobPointed(t);
  // A job's line added or taken out ("remove the 05 line from job MR-101").
  if (lineNamed && (DELETE_RE.test(t) || /\badd(?:s|ing)?\b/i.test(t))) return true;
  if (BID_LINE_FIELD.test(t)) return lineNamed || jobPointed(t);
  return BID_LINE_STATE.test(t) && lineNamed;
}
FAMILY_NOUNS['bid-line'] = { test: t => bidNamed(t) };
// A quantity raised or cut, a line checked off.
FAMILY_VERBS['bid-line'] = /\b(?:increas|decreas|reduc)(?:e|es|ing)\b|\b(?:bump|bumps|bumping|lower|lowers|lowering|uncheck|unchecks|unchecking)\b|\bcheck(?:s|ing)?\s+off\b/i;
// A line, or a change order, taken off a job's bid ("remove the 05 line",
// "delete sub code 05 from the bid", "delete change order 2 on sub code 05").
RECORD_NOUNS['bid-line'] = new Set(['line', 'lines', 'item', 'items', 'changeorder', 'changeorders', 'code', 'codes']);
CONTAINER_RE['bid-line'] = /\bbid(?:\s+(?:items?|lines?))?\b/;
FAMILY_KINDS['bid-line'] = ['bid.line.remove', 'bid.co.delete'];
DELETE_KINDS.push('bid.line.remove', 'bid.co.delete');
