'use strict';
/**
 * Every change Mathis can propose, by kind (PLAN 1.3, 1.5, 3 "registry.js").
 *
 * PR 1 holds the purchase-order kinds, all but the receipt-scan paths
 * (po.scan.*):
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
 * A card never carries job money (projected cost or profit, bid budgets, bid
 * unit costs, daily-entry costs), pay rates or labor dollars, at any tier.
 */

const policy = require('./policy');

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
    description: 'Prepare a NEW purchase order for the user to confirm. Nothing is saved until they press Confirm on the card. Give only what the user asked for, in their words; the server resolves the job, codes and number and may ask a question back.',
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

const BY_NAME = new Map(TOOLS.map(t => [t.name, t]));
const DELETE_TOOLS = TOOLS.filter(t => t.danger).map(t => t.name);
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

const KINDS = Object.keys(TOOL_FOR_KIND);
const VERB = {
  'po.create': 'create', 'po.create.from_daily': 'create', 'po.edit': 'edit', 'po.delivery': 'edit',
  'po.move': 'move', 'po.delete': 'delete', 'po.delivery.delete': 'delete', 'po.restore': 'restore',
  'po.delivery.restore': 'restore',
};
const DANGER = new Set(['po.delete', 'po.delivery.delete']);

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

/**
 * Does this tier see items tagged `tag` in `division`? 'procurement' follows
 * the page tabs (Turf level 1 and level 2 open Procurement); everything else
 * follows TAGS.
 */
function tierSeesTag(authz, division, tier, tag) {
  if (tag === 'procurement') return policy.seesProcurement(authz, division);
  if (tag === 'vendors') return policy.seesVendors(authz, division);
  return (TAGS[tier] || []).includes(tag);
}

/**
 * The tool definitions this turn offers the model: only divisions this login
 * may write, only the kinds the gate allows, delete tools only when allowed.
 * The `ledger` key stays here; the API gets name, description, input_schema.
 */
function toolsFor(authz, { del, kinds } = {}) {
  const divs = policy.writableDivisions(authz);
  if (!divs.length) return [];
  const want = Array.isArray(kinds) ? new Set(kinds.map(k => TOOL_FOR_KIND[k]).filter(Boolean)) : null;
  return TOOLS
    .filter(t => !t.danger || del)
    .filter(t => !want || want.has(t.name))
    .map(t => ({ name: t.name, description: t.description, input_schema: t.schema(divs) }));
}

function isActionTool(name) {
  return BY_NAME.has(name);
}

/** Strict input check: unknown fields refused, strings capped. Returns an error sentence or null. */
function checkInput(name, input, authz) {
  const t = BY_NAME.get(name);
  if (!t) return 'There is no such tool.';
  const schema = t.schema(policy.PO_STORABLE);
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
  return `${path} has the wrong type.`;
}

module.exports = {
  TOOLS, BY_NAME, DELETE_TOOLS, TOOL_FOR_KIND, KINDS, VERB, DANGER,
  TIERS, PO_ROWS, PO_SECTIONS, TAGS, CARD_FIELDS, tierSeesTag,
  toolsFor, isActionTool, checkInput,
};
