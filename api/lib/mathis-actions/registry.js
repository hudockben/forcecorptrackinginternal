'use strict';
/**
 * Every change Mathis can propose, by kind (PLAN 1.3, 1.5, 3 "registry.js").
 *
 * PR 1 holds the purchase-order kinds. A receipt or invoice is read inside
 * po.create and po.delivery (lane G: po.create.files and po.delivery.files
 * make the order or delivery and attach the document in one Confirm):
 *   po.create, po.create.from_daily, po.edit (header, status, splits),
 *   po.move, po.delivery (add, edit, Daily Tracking line figures, divided
 *   across jobs), po.delete, po.delivery.delete, po.restore,
 *   po.delivery.restore.
 *
 * Each tool's schema is strict: unknown fields are refused (here, and by
 * additionalProperties:false in the definition the model gets) and every
 * string is capped. The model gives names and numbers as the user said them;
 * ids never come from it.
 *
 * `ledger: 'only:owner'` is the sharing ledger's key (PLAN-share.md 11): a turn
 * that ran one of these tools is the asker's alone. It is never sent to the
 * API.
 *
 * CARD_FIELDS is the allow-list of what a card may carry, per kind and tier.
 * A row or item not on the list for the reader's tier at that moment is left
 * out of the card object itself (preview.filterCard), so it is also absent
 * from the model's copy, the stored card and the audit read-back. Purchase
 * order fields are visible at every level (owner: PO line unit costs at every
 * level, sales included); what differs by tier is tagged on the item:
 *   'procurement'  Procurement statements: Turf level 1 and up, level 3 and
 *                  up elsewhere (tabVisible)
 *   'vendors'      names from the supplier list: level 3 and up only
 *   'daily_money'  the price of a Daily Tracking row a from-Daily-Tracking
 *                  card lists (the rows its order is made from): level 3 and
 *                  up in the division itself, as /api/daily-rows sends it;
 *                  below that the item's `alt` (date and quantity) is shown
 * A card never carries job money (projected cost or profit, bid budgets, bid
 * unit costs, daily-entry costs), pay rates or labor dollars, at any tier,
 * beyond those 'daily_money' prices at level 3 and up.
 */

const policy = require('./policy');
// The row kinds (PR 3): Procurement, supplier contacts, and each later
// group's families. Their tools, kinds and card lists join the ones below
// without changing a purchase-order entry.
const rowKinds = require('./kinds');

const S = (max, description) => ({ type: 'string', maxLength: max, description });
const N = description => ({ type: ['number', 'string'], description });

const DELIVERY_PROPS = {
  date:        S(40, 'The delivery date as the user or the attached document gives it (for example 12/21, Dec 21, today).'),
  invoice_num: S(60, 'The invoice or ticket number, if given.'),
  qty:         N('Quantity, as given.'),
  unit_cost:   N('Unit cost in dollars, as given.'),
  tax_pct:     N('Tax as a percentage, if given.'),
  employee:    S(80, 'Who received it, if the user named them.'),
  job:         S(120, 'Which of the order\'s jobs it is for, when the order is split across jobs, as the user named it.'),
  cost_code:   S(60, 'Which of that job\'s cost codes it is charged to, as the user said it, when the order books the job under several sub codes.'),
  sub_code:    S(60, 'Which of that job\'s sub codes it is charged to, as the user said it, when the order books the job under several sub codes.'),
};
const SOURCES_PROP = {
  type: 'object',
  description: 'Which fields you took from a document attached to this message: field path (title, supplier, deliveries.0.qty, deliveries.0.unit_cost, deliveries.0.date, deliveries.0.invoice_num, deliveries.0.tax_pct) to the document id.',
  additionalProperties: { type: 'string', maxLength: 64 },
};
const JOB_REF = {
  type: 'object',
  additionalProperties: false,
  properties: {
    job:       S(120, 'The job, by its name or number as the user said it.'),
    cost_code: S(60, 'Cost code or its description, as the user said it.'),
    sub_code:  S(60, 'Sub code, as the user said it.'),
  },
  required: ['job'],
};

function divisionProp(divisions) {
  return {
    type: 'string',
    enum: divisions.slice(),
    description: 'The purchase-order list: the division the user named. Never from a document.',
  };
}

const TOOLS = [
  {
    name: 'propose_purchase_order',
    kind: 'po.create',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    description: 'Prepare a NEW purchase order for the user to confirm. Nothing is saved until they press Confirm on the card. Give only what the user asked for, in their words; the server resolves the job, codes and number and may ask a question back. For rows of a Turf job\'s Procurement sheet, use propose_purchase_order_from_procurement when it is offered: it links the rows and asks about rows already on an order.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: {
        division:   divisionProp(divs),
        job:        S(120, 'The job, by its name or number as the user said it.'),
        cost_code:  S(60, 'Cost code or its description, as the user said it.'),
        sub_code:   S(60, 'Sub code, as the user said it.'),
        title:      S(200, 'What is being ordered (the PO description).'),
        supplier:   S(120, 'The supplier, as the user said it.'),
        notes:      S(2000, 'Notes, only if the user gave some.'),
        splits:     { type: 'array', maxItems: 10, items: JOB_REF, description: 'Other jobs this one order also books to, or other sub codes of its own job (one invoice charged to several of a job\'s sub codes): each job with its codes.' },
        deliveries: {
          type: 'array', maxItems: 25,
          items: { type: 'object', additionalProperties: false, properties: DELIVERY_PROPS, required: ['date', 'qty', 'unit_cost'] },
        },
        sources:    SOURCES_PROP,
      },
      required: ['division'],
    }),
  },
  {
    name: 'propose_purchase_order_from_daily',
    kind: 'po.create.from_daily',
    verb: 'create',
    danger: false,
    ledger: 'only:owner',
    description: 'Prepare a purchase order for Daily Tracking rows on a job that name a PO number no order carries yet (the job page\'s "Create PO-0043"). The user confirms the card.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: {
        division:  divisionProp(divs),
        job:       S(120, 'The job, by its name or number as the user said it.'),
        po_number: S(30, 'The PO number the rows carry, as the user said it.'),
      },
      required: ['division', 'job', 'po_number'],
    }),
  },
  {
    name: 'propose_purchase_order_change',
    kind: 'po.edit',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    description: 'Prepare a change to an existing purchase order for the user to confirm: its fields or status, its jobs and the sub codes it books a job under, its deliveries (add, edit, divide one across jobs or sub codes), or a move to another division (a move is a card of its own). Give only what the user asked to change.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: {
        division: divisionProp(divs),
        po:       S(120, 'The order: its PO number or title as the user said it.'),
        set: {
          type: 'object', additionalProperties: false,
          properties: {
            title: S(200, 'New description.'), supplier: S(120, 'New supplier.'), notes: S(2000, 'New notes.'),
            status: { type: 'string', maxLength: 20, description: 'pending, approved or closed.' },
            job: S(120, 'New job.'), cost_code: S(60, 'New cost code.'), sub_code: S(60, 'New sub code.'),
          },
        },
        move_to_division: { type: 'string', enum: divs.slice(), description: 'Move the order to this division\'s list (renumbered there). A move is its own card.' },
        move_job: JOB_REF,
        splits: {
          type: 'object', additionalProperties: false,
          properties: {
            add:    { type: 'array', maxItems: 10, items: JOB_REF },
            change: {
              type: 'array', maxItems: 10,
              items: {
                type: 'object', additionalProperties: false,
                properties: {
                  job: S(120, 'The split job as it is now.'),
                  current_cost_code: S(60, 'Its cost code as it is now, as the user said it, when the order books that job under several sub codes.'),
                  current_sub_code: S(60, 'Its sub code as it is now, as the user said it, when the order books that job under several sub codes.'),
                  to_job: S(120, 'Its new job.'), cost_code: S(60, 'Its new cost code.'), sub_code: S(60, 'Its new sub code.'),
                },
                required: ['job'],
              },
            },
            remove: {
              type: 'array', maxItems: 10,
              items: {
                type: 'object', additionalProperties: false,
                properties: {
                  job: S(120, 'The split job.'),
                  cost_code: S(60, 'Its cost code, as the user said it, when the order books that job under several sub codes.'),
                  sub_code: S(60, 'Its sub code, as the user said it, when the order books that job under several sub codes.'),
                },
                required: ['job'],
              },
            },
          },
        },
        deliveries: {
          type: 'object', additionalProperties: false,
          properties: {
            add: {
              type: 'array', maxItems: 25,
              items: { type: 'object', additionalProperties: false, properties: DELIVERY_PROPS, required: ['date', 'qty', 'unit_cost'] },
            },
            edit: {
              type: 'array', maxItems: 25,
              items: {
                type: 'object', additionalProperties: false,
                properties: Object.assign({
                  delivery: S(120, 'Which delivery: its invoice number, or its date (and quantity), as the user said it.'),
                  current_cost_code: S(60, 'The cost code the delivery is charged to now, as the user said it, to tell apart deliveries of one date on several of a job\'s sub codes.'),
                  current_sub_code: S(60, 'The sub code the delivery is charged to now, as the user said it, to tell apart deliveries of one date on several of a job\'s sub codes.'),
                  divide: {
                    type: 'array', minItems: 2, maxItems: 10,
                    description: 'Divide this delivery across the order\'s jobs and sub codes: each part\'s job (and sub code, where the order books the job under several) and quantity. The parts must add up to the delivery\'s quantity.',
                    items: {
                      type: 'object', additionalProperties: false,
                      properties: {
                        job: S(120, 'One of the order\'s jobs.'),
                        cost_code: S(60, 'Its cost code, as the user said it, when the order books that job under several sub codes.'),
                        sub_code: S(60, 'Its sub code, as the user said it, when the order books that job under several sub codes.'),
                        qty: N('Its quantity.'),
                      },
                      required: ['job', 'qty'],
                    },
                  },
                }, DELIVERY_PROPS),
                required: ['delivery'],
              },
            },
          },
        },
        sources: SOURCES_PROP,
      },
      required: ['division', 'po'],
    }),
  },
  {
    name: 'propose_purchase_order_delete',
    kind: 'po.delete',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    description: 'Prepare the DELETE of a whole purchase order for the user to confirm. Only when the user asked to delete it. The card lists everything that goes and stays; the user types the PO number to confirm.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: { division: divisionProp(divs), po: S(120, 'The order: its PO number or title as the user said it.') },
      required: ['division', 'po'],
    }),
  },
  {
    name: 'propose_delivery_delete',
    kind: 'po.delivery.delete',
    verb: 'delete',
    danger: true,
    ledger: 'only:owner',
    description: 'Prepare the DELETE of one delivery from a purchase order for the user to confirm. Only when the user asked to delete it.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: {
        division: divisionProp(divs),
        po:       S(120, 'The order: its PO number or title as the user said it.'),
        delivery: S(120, 'Which delivery: its invoice number, or its date (and quantity), as the user said it.'),
        cost_code: S(60, 'The cost code the delivery is charged to, as the user said it, to tell apart deliveries of one date on several of a job\'s sub codes.'),
        sub_code:  S(60, 'The sub code the delivery is charged to, as the user said it, to tell apart deliveries of one date on several of a job\'s sub codes.'),
      },
      required: ['division', 'po', 'delivery'],
    }),
  },
  {
    name: 'propose_purchase_order_restore',
    kind: 'po.restore',
    verb: 'restore',
    danger: false,
    ledger: 'only:owner',
    description: 'Prepare bringing back a purchase order that was deleted (by Mathis or on a page), for the user to confirm.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: { division: divisionProp(divs), po: S(120, 'The deleted order: its old PO number or title as the user said it.') },
      required: ['division', 'po'],
    }),
  },
  {
    name: 'propose_delivery_restore',
    kind: 'po.delivery.restore',
    verb: 'restore',
    danger: false,
    ledger: 'only:owner',
    description: 'Prepare bringing back a delivery that was deleted from a purchase order, for the user to confirm.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: {
        division: divisionProp(divs),
        po:       S(120, 'The order: its PO number or title as the user said it.'),
        delivery: S(120, 'Which delivery: its invoice number, or its date (and quantity), as the user said it.'),
        cost_code: S(60, 'The cost code the delivery is charged to, as the user said it, to tell apart deliveries of one date on several of a job\'s sub codes.'),
        sub_code:  S(60, 'The sub code the delivery is charged to, as the user said it, to tell apart deliveries of one date on several of a job\'s sub codes.'),
      },
      required: ['division', 'po', 'delivery'],
    }),
  },
];

// ── Filing (PR 1F) ──────────────────────────────────────────────────────────
// Files given to Mathis go onto an order, one of its deliveries, or a job's
// (or the General area's) Documents folder: the pages' own three upload steps
// run as the user at the confirm (./files.js). A file is named by where the
// user put it, never by an id the model made up: its position on this
// message, a library title or folder the user typed, or an id a library tool
// showed on this turn.

const FILE_REF = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attached:       N('A file attached to THIS message, by its position: 1, 2 or 3.'),
    library_id:     N('A library document id, only one shown to you on this turn: an attached file, a library search or read result, or a choice the user picked.'),
    title:          S(200, 'A library document by its title or file name, exactly as the user typed it.'),
    library_folder: S(120, 'Every file in one of the user\'s library folders, by the folder\'s name or its place ("Jobs 2026 \u203a Receipts") as the user typed it, or "folder #<id>" exactly as the user sent it back from a question.'),
    earlier:        S(200, 'A file the user attached to an earlier message of this conversation, by its title or what it is (for example "receipt"), as the user said it, or "file #<id>" exactly as the user sent it back from a question.'),
  },
};
const FILES_PROP = { type: 'array', minItems: 1, maxItems: 10, items: FILE_REF, description: 'The files to file, in the order the user gave them.' };
const NAME_PROP = S(120, 'The name to file it under, only when the user typed one (one file only).');
const NOTE_PROP = S(500, 'A note for the file, only when the user typed one.');

// Lane G: a new order, or a delivery on a named order, read from a document
// the user gave, with that document attached in the same Confirm. Offered
// only to a console that draws such a card (it claims 'po-file'); every other
// console's schema stays exactly as it was.
const PO_FILE_CAP = 'po-file';
const ATTACH_MAX = 3;
const PO_FILE_TOOLS = ['propose_purchase_order', 'propose_purchase_order_change'];
const PO_FILE_REF = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attached: FILE_REF.properties.attached,
    library_id: FILE_REF.properties.library_id,
    title: FILE_REF.properties.title,
    earlier: FILE_REF.properties.earlier,
  },
};
const PO_FILE_PROPS = {
  document: Object.assign({}, PO_FILE_REF, { description: 'The document (invoice, receipt, ticket or quote) the order or delivery is read from. It is attached to the order (and the delivery) on the same card unless `attach` says otherwise.' }),
  attach: { type: 'array', minItems: 1, maxItems: ATTACH_MAX, items: PO_FILE_REF, description: `The files to attach on the same card, when the user named others than the document (at most ${ATTACH_MAX}).` },
  invoice_total: N('The invoice total printed on the document, tax included, exactly as printed. Never worked out. Give its document id as sources.invoice_total.'),
};
/** A PO tool's schema for this console: the document properties only where it claims 'po-file'. */
function poFileSchema(t, schema, caps) {
  if (!PO_FILE_TOOLS.includes(t.name) || !Array.isArray(caps) || !caps.includes(PO_FILE_CAP)) return schema;
  return Object.assign({}, schema, { properties: Object.assign({}, schema.properties, PO_FILE_PROPS) });
}

const FILE_TOOLS = [
  {
    name: 'propose_attach_to_purchase_order',
    kind: 'po.attach',
    verb: 'attach',
    danger: false,
    ledger: 'only:owner',
    description: 'Prepare attaching files to an existing purchase order, or to one of its deliveries, for the user to confirm: files the user attached (now or earlier in this conversation) or library files they can read. If no file is attached or named, do not call this: say how to attach one (paperclip, paste or drop). The files are stored on the order\'s paperclip and in its folder in Documents. Nothing is stored until they press Confirm on the card. Name the order and the delivery only as the user typed them; never from a document. The server checks who may attach and may ask a question back.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: {
        division: divisionProp(divs),
        po:       S(120, 'The order: its PO number or title as the user typed it.'),
        delivery: S(120, 'One delivery of the order, only when the user named one: its invoice or ticket number, or its date (and quantity), as they typed it.'),
        files:    FILES_PROP,
        name:     NAME_PROP,
        note:     NOTE_PROP,
      },
      required: ['files'],
    }),
  },
  {
    name: 'propose_file_to_documents',
    kind: 'docs.file',
    verb: 'file',
    danger: false,
    ledger: 'only:owner',
    description: 'Prepare filing files into a folder of a job\'s Documents tab, or of the division\'s General / Non-Job area, for the user to confirm (Turf, Paving, Kiewit Pinetree and Kiewit Mansio only): files the user attached (now or earlier in this conversation) or library files they can read. If no file is attached or named, do not call this: say how to attach one (paperclip, paste or drop). Nothing is stored until they press Confirm. Name the job and the folder only as the user typed them; the server asks which folder when they did not say. Never pick a folder yourself.',
    schema: divs => ({
      type: 'object',
      additionalProperties: false,
      properties: {
        division: {
          type: 'string',
          enum: divs.filter(d => policy.DOCS_DIVISIONS.includes(d)),
          description: 'The division whose Documents tab the user named. Never from a document.',
        },
        job:     S(120, 'The job, by its name or number as the user typed it.'),
        general: { type: 'boolean', description: 'True when the user asked for the General / Non-Job area (no job).' },
        folder:  S(120, 'The folder, as the user typed it (for example Photos, Contract, Office).'),
        files:   FILES_PROP,
        name:    NAME_PROP,
        note:    NOTE_PROP,
      },
      required: ['files'],
    }),
  },
];

// ── More places for a chat file (docs8 B) ──────────────────────────────────
// The Safety Center's post: a file kind, run by the file runner (./files.js)
// through the Safety Center's own upload steps. Its two siblings, a library
// filing and the report logo, are row kinds (kinds/library.js,
// kinds/reports.js). All three are offered only to a console that claims
// 'places' (placeToolsFor), each by its own page's gate, never by family words.
const PLACE_FILE_TOOLS = [
  {
    name: 'propose_safety_document',
    kind: 'safety.document.post',
    verb: 'post',
    danger: false,
    ledger: 'only:owner',
    places: true,
    description: 'Prepare posting a PDF to the Safety Center as the document for one week, for the user to confirm (safety supervisors only): a file the user attached (now or earlier in this conversation) or a library PDF they can read. The title and the week come only from the user\'s typed words or their answer, never from what the file says: leave them out and the tool asks. Nothing is posted until they press Confirm.',
    schema: () => ({
      type: 'object',
      additionalProperties: false,
      properties: {
        file:  require('./kinds/library').FILE_ONE_REF,
        title: S(160, 'The title the crew will see, exactly as the user typed it.'),
        week:  S(60, 'The week it is for, as the user typed it ("the week of 1/4", "this week", a date).'),
      },
      required: ['file'],
    }),
  },
];

const FILE_KINDS = new Set(['po.attach', 'po.delivery.attach', 'docs.file', 'po.attach.unlink', 'docs.trash', 'safety.document.post',
  // Lane G: an order (or a delivery) made and its document attached in one Confirm.
  'po.create.files', 'po.delivery.files']);
// The kinds whose confirm stores files (the runner's), and the take-back kinds
// a done file card offers (Undo to the trash, and "Take off the order").
const FILING_KINDS = ['po.attach', 'po.delivery.attach', 'docs.file', 'safety.document.post', 'po.create.files', 'po.delivery.files'];
const TAKEBACK_KINDS = ['po.attach.unlink', 'docs.trash'];
const FILE_TOOL_FOR_KIND = {
  'po.attach': 'propose_attach_to_purchase_order',
  'po.delivery.attach': 'propose_attach_to_purchase_order',
  'docs.file': 'propose_file_to_documents',
  'safety.document.post': 'propose_safety_document',
  'po.create.files': 'propose_purchase_order',
  'po.delivery.files': 'propose_purchase_order_change',
};

/** Is this card the file runner's (./files.js)? A filing kind or a take-back, by its kind alone. */
function isFileCard(kind) {
  return FILE_KINDS.has(kind);
}

// The cards that make a purchase order (or a delivery on a named order) and
// attach the document it was read from, in one Confirm. Names only here: the
// change layer routes them by kind (execute.js's composite table), never by
// what their items carry.
const COMPOSITE_KINDS = ['po.create.files', 'po.delivery.files'];
function isComposite(kind) {
  return COMPOSITE_KINDS.includes(kind);
}

const ROW_TOOLS = rowKinds.TOOLS;
const BY_NAME = new Map(TOOLS.concat(FILE_TOOLS, ROW_TOOLS, PLACE_FILE_TOOLS).map(t => [t.name, t]));
// docs8 B: the tools of the places, each offered by placeToolsFor alone.
const PLACE_TOOLS = PLACE_FILE_TOOLS.concat(ROW_TOOLS.filter(t => t.places));
const PLACE_KINDS = PLACE_TOOLS.map(t => t.kind);
const DELETE_TOOLS = TOOLS.concat(ROW_TOOLS).filter(t => t.danger).map(t => t.name);
// Which tool a needs row for a kind reopens.
const TOOL_FOR_KIND = {
  'po.create': 'propose_purchase_order',
  'po.create.from_daily': 'propose_purchase_order_from_daily',
  'po.edit': 'propose_purchase_order_change',
  'po.move': 'propose_purchase_order_change',
  'po.delivery': 'propose_purchase_order_change',
  'po.delete': 'propose_purchase_order_delete',
  'po.delivery.delete': 'propose_delivery_delete',
  'po.restore': 'propose_purchase_order_restore',
  'po.delivery.restore': 'propose_delivery_restore',
};

const KINDS = Object.keys(TOOL_FOR_KIND);   // the purchase-order kinds (taken before the row kinds join TOOL_FOR_KIND)
const VERB = {
  'po.create': 'create', 'po.create.from_daily': 'create', 'po.edit': 'edit', 'po.delivery': 'edit',
  'po.move': 'move', 'po.delete': 'delete', 'po.delivery.delete': 'delete', 'po.restore': 'restore',
  'po.delivery.restore': 'restore',
  'po.attach': 'attach', 'po.delivery.attach': 'attach', 'docs.file': 'file', 'po.attach.unlink': 'unlink', 'docs.trash': 'delete',
  'safety.document.post': 'post',
  'po.create.files': 'create', 'po.delivery.files': 'edit',
};
// docs.trash is a delete card: the user types the file name (owner's rule: a
// typed record for every delete).
const DANGER = new Set(['po.delete', 'po.delivery.delete', 'docs.trash']);

// The row kinds: each one's verb and danger, and the tool an open question
// about it reopens. KINDS stays the purchase-order list; ROW_KINDS is theirs.
const ROW_KINDS = Object.keys(rowKinds.KINDS);
for (const k of ROW_KINDS) {
  const spec = rowKinds.KINDS[k];
  VERB[k] = spec.verb;
  if (spec.danger) DANGER.add(k);
  if (spec.tool) TOOL_FOR_KIND[k] = spec.tool;
}

// ── The card allow-list ─────────────────────────────────────────────────────
const TIERS = ['sales', 'level1', 'level2', 'level3', 'admin', 'platform'];
const PO_ROWS = ['po_number', 'division', 'job', 'codes', 'supplier', 'title', 'status', 'notes', 'date_created',
  'split', 'delivery', 'move_to'];
const PO_SECTIONS = ['also', 'deleted', 'stays', 'afterwards', 'returns', 'not_returning', 'late_edits'];
// Item tags each tier may see. Untagged items are on every PO card.
const TAGS = {
  sales: [], level1: [], level2: [],
  level3: ['vendors', 'procurement'], admin: ['vendors', 'procurement'], platform: ['vendors', 'procurement'],
};

const CARD_FIELDS = {};
for (const k of KINDS) {
  CARD_FIELDS[k] = {};
  for (const t of TIERS) CARD_FIELDS[k][t] = { rows: PO_ROWS.slice(), sections: PO_SECTIONS.slice(), tags: TAGS[t].slice() };
}
// A file card carries no money and no supplier at any tier: the order's
// number, title, job and status, the delivery's date, ticket and quantity, and
// the folder. Nothing tagged.
const FILE_ROWS = ['po_number', 'title', 'job', 'status', 'delivery', 'folder', 'file'];
const FILE_SECTIONS = ['where', 'audience', 'afterwards', 'not_included'];
for (const k of FILE_KINDS) {
  CARD_FIELDS[k] = {};
  for (const t of TIERS) CARD_FIELDS[k][t] = { rows: FILE_ROWS.slice(), sections: FILE_SECTIONS.slice(), tags: [] };
}
// docs8 B: a Safety Center post is read at the Safety Center's own level
// (preview.cardAllow: level3 for a supervisor, else none), with its week.
for (const t of TIERS) {
  CARD_FIELDS['safety.document.post'][t] = ['level3', 'admin', 'platform'].includes(t)
    ? { rows: FILE_ROWS.concat(['week']), sections: FILE_SECTIONS.slice(), tags: [] } : { rows: [], sections: [], tags: [] };
}
// Lane G's cards are purchase-order cards with a file: the order's rows at the
// reader's tier (the supplier list stays level 3, PO line unit costs show at
// every level), the file, the invoice total read and an invoice already
// booked; the order's sections and the file's. Set after the loop above, or
// they would get the file allow-list.
const PO_FILE_ROWS = ['file', 'invoice_total', 'already'];
for (const k of ['po.create.files', 'po.delivery.files']) {
  CARD_FIELDS[k] = {};
  for (const t of TIERS) {
    CARD_FIELDS[k][t] = { rows: PO_ROWS.concat(PO_FILE_ROWS), sections: PO_SECTIONS.concat(FILE_SECTIONS), tags: TAGS[t].slice() };
  }
}

// A row kind's list is its own (kinds/*.js cardFields): per tier, the rows
// and sections it may carry; a tier not listed sees an empty card.
for (const k of ROW_KINDS) CARD_FIELDS[k] = rowKinds.KINDS[k].cardFields;

// The 'fct-records' kinds (G7): what a change announces to the open pages
// (touched.kind), and what a page under the floating panel lists in
// FCT_RECORDS_LISTENS as the records it reads again. A purchase-order change
// announces 'po'; a row kind its own `records`.
const RECORDS_KINDS = [...new Set(['po'].concat(ROW_KINDS.map(k => rowKinds.KINDS[k].records).filter(Boolean)))];
/** The 'fct-records' kind a change tool's card announces, or null for none. */
function recordsOfTool(t) {
  if (!t) return null;
  if (TOOLS.includes(t)) return 'po';
  const spec = t.kind ? rowKinds.KINDS[t.kind] : null;
  return spec && spec.records ? spec.records : null;
}

/**
 * Does this tier see items tagged `tag` in `division`? 'procurement' follows
 * the page tabs (Turf level 1 and level 2 open Procurement); 'daily_money'
 * follows /api/daily-rows (level 3 and up in the division itself);
 * everything else follows TAGS.
 */
function tierSeesTag(authz, division, tier, tag) {
  if (tag === 'procurement') return policy.seesProcurement(authz, division);
  if (tag === 'vendors') return policy.seesVendors(authz, division);
  if (tag === 'daily_money') return policy.seesDailyMoney(authz, division);
  // A line said by the reader's level (PR 4 G2: who may mark Cost Tracking
  // rows): level 3, admin and platform; any other tier reads its `alt`.
  if (tag === 'level3') return ['level3', 'admin', 'platform'].includes(tier);
  return (TAGS[tier] || []).includes(tag);
}

/**
 * The tool definitions this turn offers the model: only divisions this login
 * may write, only the kinds the gate allows, delete tools only when allowed.
 * The `ledger` key stays here; the API gets name, description, input_schema.
 *
 * `listens` (G7): on a floating panel's turn, the 'fct-records' kinds the
 * page under it reads again (FCT_RECORDS_LISTENS): a tool is offered only
 * when the kind its card announces is one of them, so the page re-reads the
 * moment the change lands. Absent (the console, and every older widget) it
 * narrows nothing.
 */
function toolsFor(authz, { del, kinds, families, delFamilies, delKinds, po, multi, listens, renders } = {}) {
  const want = Array.isArray(kinds) ? new Set(kinds.map(k => TOOL_FOR_KIND[k]).filter(Boolean)) : null;
  const divs = policy.writableDivisions(authz);
  const heard = Array.isArray(listens) ? new Set(listens) : null;
  // The purchase-order tools, exactly as before the row kinds: unless the
  // gate matched only a row family (po === false), or the page under the
  // panel does not read orders again.
  const out = po === false || !divs.length || (heard && !heard.has('po')) ? [] : TOOLS
    .filter(t => !t.danger || del)
    .filter(t => !want || want.has(t.name))
    .map(t => ({ name: t.name, description: t.description, input_schema: poFileSchema(t, t.schema(divs), renders) }));
  return out.concat(rowToolsFor(authz, { del, want, families, delFamilies, delKinds, multi, listens }));
}

/**
 * The row-kind tools this turn offers: a tool only when its family's words
 * were typed now (intent.js families) or an open question about its kind is
 * answered (kinds), a delete tool only with a delete word for its family (or
 * a question about a delete), and only where the kind's policy lets this
 * login make that change now.
 */
function rowToolsFor(authz, { del, want, families, delFamilies, delKinds, multi, listens }) {
  const heard = Array.isArray(listens) ? new Set(listens) : null;
  const fam = new Set(Array.isArray(families) ? families : []);
  const delFam = new Set(Array.isArray(delFamilies) ? delFamilies : []);
  // A family whose delete words named one kind of its records (G3: "delete
  // the … schedule" is not "delete the … report") offers that kind's delete
  // tool only.
  const only = delKinds && typeof delKinds === 'object' ? delKinds : {};
  const out = [];
  for (const t of ROW_TOOLS) {
    // A place's tool (docs8 B) is placeToolsFor's alone: never by family
    // words, nor by an open question on a console that does not claim 'places'.
    if (t.places) continue;
    // A tool a console claims on its own (docs8 D: 'make') is its own
    // offering line's alone (makeToolsFor).
    if (t.own) continue;
    const kindOk = !Array.isArray(only[t.family]) || only[t.family].includes(t.kind);
    const byFamily = fam.has(t.family) && (!t.danger || (delFam.has(t.family) && kindOk));
    const byQuestion = Boolean(want && want.has(t.name)) && (!t.danger || del);
    if (!byFamily && !byQuestion) continue;
    const spec = rowKinds.KINDS[t.kind];
    // A panel's turn: only a kind the page under it reads again (G7).
    if (heard && !(spec && heard.has(spec.records))) continue;
    // A tool kept in several divisions (a job's Documents, the Home tab's
    // deadlines) is offered where the login may make the change in one.
    const homes = Array.isArray(t.homes) ? t.homes : [t.home];
    if (!spec || !homes.some(d => spec.policy(authz, d).ok)) continue;
    // An older console gets the one-record schema and the tool's one-record
    // words (oneDescription), never words that name a list it is not given.
    const single = !multi && spec.multi && spec.multi.list;
    out.push({ name: t.name, description: single && t.oneDescription ? t.oneDescription : t.description,
      input_schema: multi ? t.schema() : oneAtATime(t.schema(), spec) });
  }
  return out;
}

/**
 * G6: a tool's list of records (rows, entries, documents) is offered only to
 * a console that draws a card of several records (it claims 'multi'); an
 * older open tab is offered the one-record form it always had.
 */
function oneAtATime(schema, spec) {
  const list = spec && spec.multi && spec.multi.list;
  if (!list || !schema || !schema.properties || !schema.properties[list]) return schema;
  const properties = Object.assign({}, schema.properties);
  delete properties[list];
  const single = spec.multi.single;
  const required = single ? [...new Set((schema.required || []).concat(single))] : schema.required;
  return Object.assign({}, schema, { properties }, required ? { required } : {});
}

/**
 * The filing tools this turn offers (PR 1F): the attach tool where this login
 * may attach to some order (its own level 2 and up, or central purchasing's
 * carve-out), the Documents tool where it may upload in a division with a
 * Documents tab. `kinds` narrows to an open question's kind.
 */
function fileToolsFor(authz, { kinds } = {}) {
  const want = Array.isArray(kinds) ? new Set(kinds.map(k => FILE_TOOL_FOR_KIND[k]).filter(Boolean)) : null;
  const out = [];
  for (const t of FILE_TOOLS) {
    if (want && !want.has(t.name)) continue;
    const divs = t.kind === 'docs.file' ? policy.docsDivisions(authz) : policy.attachDivisions(authz);
    if (!divs.length) continue;
    out.push({ name: t.name, description: t.description, input_schema: t.schema(divs) });
  }
  return out;
}

/**
 * docs8 B: the tools of the places a chat file can go besides orders and
 * Documents, for a console that claims 'places' (the chat handler asks only
 * then): each by its own page's gate, and only with a Mathis library to take
 * the file from. `kinds` narrows to the place words typed, or an open
 * question's kind.
 */
const PLACE_GATES = {
  'library.file': () => true,
  'safety.document.post': authz => require('../safety').safetyCapabilities(authz).canManage,
  'branding.logo': authz => policy.companyAdmin(authz),
};
function placeToolsFor(authz, { kinds } = {}) {
  if (!authz || !require('../mathis-library').hasLibrary(authz)) return [];
  const want = Array.isArray(kinds) ? new Set(kinds) : null;
  return PLACE_TOOLS.filter(t => (!want || want.has(t.kind)) && PLACE_GATES[t.kind] && PLACE_GATES[t.kind](authz))
    .map(t => ({ name: t.name, description: t.description, input_schema: t.schema() }));
}

/**
 * docs8 D: the tools a console offers on its own claim (a tool's `own`):
 * 'make', saving a file Mathis made, only with a Mathis library to save it
 * in. Never by family words, never in placeToolsFor. The chat handler asks
 * only for a console that claims it, on the gate's save turn.
 */
function makeToolsFor(authz) {
  if (!authz || !require('../mathis-library').hasLibrary(authz)) return [];
  return ROW_TOOLS.filter(t => t.own === 'make')
    .map(t => ({ name: t.name, description: t.description, input_schema: t.schema() }));
}

/**
 * docs8 E: tagging people on a library file and taking tags off ('tags'),
 * only with a Mathis library. Never by family words, never in placeToolsFor
 * or makeToolsFor. The chat handler asks only for a console that claims it,
 * on the gate's tag turn; `kinds` narrows to an open question's own kind.
 */
function tagToolsFor(authz, { kinds } = {}) {
  if (!authz || !require('../mathis-library').hasLibrary(authz)) return [];
  const want = Array.isArray(kinds) ? new Set(kinds) : null;
  return ROW_TOOLS.filter(t => t.own === 'tags' && (!want || want.has(t.kind)))
    .map(t => ({ name: t.name, description: t.description, input_schema: t.schema() }));
}

function isActionTool(name) {
  return BY_NAME.has(name);
}

function isRowTool(name) {
  return ROW_TOOLS.some(t => t.name === name);
}

/** Strict input check: unknown fields refused, strings capped. Returns an error sentence or null. */
function checkInput(name, input, authz, caps) {
  const t = BY_NAME.get(name);
  if (!t) return 'There is no such tool.';
  const schema = poFileSchema(t, t.schema(policy.PO_STORABLE), caps);
  return checkValue(schema, input, 'input');
}

function checkValue(schema, v, path) {
  if (!schema) return null;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (v === undefined || v === null) return null;
  if (types.includes('object') && v && typeof v === 'object' && !Array.isArray(v)) {
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(v)) {
        if (!schema.properties || !(k in schema.properties)) return `${path} has an unknown field "${String(k).slice(0, 40)}".`;
      }
    }
    for (const r of (schema.required || [])) {
      if (v[r] === undefined || v[r] === null || v[r] === '') return `${path}.${r} is required.`;
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      const e = checkValue(sub, v[k], `${path}.${k}`);
      if (e) return e;
    }
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const [k, sub] of Object.entries(v)) {
        if (String(k).length > 80) return `${path} has a field name that is too long.`;
        const e = checkValue(schema.additionalProperties, sub, `${path}.${k}`);
        if (e) return e;
      }
    }
    return null;
  }
  if (types.includes('array') && Array.isArray(v)) {
    if (schema.maxItems && v.length > schema.maxItems) return `${path} has more than ${schema.maxItems} entries.`;
    if (schema.minItems && v.length < schema.minItems) return `${path} needs at least ${schema.minItems} entries.`;
    for (let i = 0; i < v.length; i++) {
      const e = checkValue(schema.items, v[i], `${path}.${i}`);
      if (e) return e;
    }
    return null;
  }
  if (types.includes('string') && typeof v === 'string') {
    if (schema.maxLength && v.length > schema.maxLength) return `${path} is longer than ${schema.maxLength} characters.`;
    if (schema.enum && !schema.enum.includes(v)) return `${path} is not one of the allowed values.`;
    return null;
  }
  if (types.includes('number') && typeof v === 'number' && Number.isFinite(v)) return null;
  if (types.includes('boolean') && typeof v === 'boolean') return null;
  return `${path} has the wrong type.`;
}

module.exports = {
  TOOLS, BY_NAME, DELETE_TOOLS, TOOL_FOR_KIND, KINDS, VERB, DANGER,
  TIERS, PO_ROWS, PO_SECTIONS, TAGS, CARD_FIELDS, tierSeesTag,
  toolsFor, isActionTool, checkInput,
  FILE_TOOLS, FILE_KINDS, FILING_KINDS, TAKEBACK_KINDS, FILE_TOOL_FOR_KIND, isFileCard, fileToolsFor,
  PLACE_FILE_TOOLS, PLACE_TOOLS, PLACE_KINDS, placeToolsFor,
  COMPOSITE_KINDS, isComposite,
  PO_FILE_CAP, ATTACH_MAX, PO_FILE_TOOLS, poFileSchema,
  ROW_TOOLS, ROW_KINDS, isRowTool, rowToolsFor,
  RECORDS_KINDS, recordsOfTool,
  makeToolsFor,
  // docs8 E
  tagToolsFor,
};
