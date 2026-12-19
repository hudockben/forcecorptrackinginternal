'use strict';
/**
 * The company's hours a work day (PR 3, G2): what Equipment Utilization
 * counts a machine's available day as, on every division's Equipment
 * Utilization tab and the Executive division's Equipment tab.
 *
 *   equipment.hours-per-day   PUT /api/equipment-utilization { hoursPerDay }
 *                             (0.5 to 24; the page's "Change hours a day")
 *
 * Who: a company admin (users.role admin, or a platform admin), as the
 * handler; and, as the page, one who can open the Executive division, where
 * the only editor is (equipment-cost.js executive(): the Equipment tab reads
 * ?division=all, which needs Executive access). A division admin who is not a
 * company admin is refused, as the handler refuses them.
 *
 * Filed under the division 'company'. The card holds the hours alone: no
 * cost, no machine.
 */

const auth = require('../../auth');
const M = require('../../equipment-metrics');
const policy = require('../policy');
const R = require('../resolve');
const { invoke } = require('../invoke');
const C = require('./common');

const DIVISION = 'company';
const KIND = 'equipment.hours-per-day';
const MIN = 0.5;
const MAX = 24;

const TOOLS = [
  {
    name: 'propose_hours_per_work_day',
    kind: KIND,
    family: 'equipment-hours',
    verb: 'edit',
    danger: false,
    ledger: 'only:owner',
    home: DIVISION,
    description: 'Prepare a change to the company\'s hours a work day (the hours Equipment Utilization counts as one available day for a machine) for the user to confirm. A company setting: company admins only.',
    schema: () => ({
      type: 'object', additionalProperties: false,
      properties: { hours_per_day: { type: 'number', description: 'The new hours a work day, exactly as the user typed it (0.5 to 24).' } },
      required: ['hours_per_day'],
    }),
  },
];

// ── Policy ──────────────────────────────────────────────────────────────────

function hoursPolicy(authz, division) {
  if (!authz) return { ok: false, tier: 'none', reason: 'Your access could not be verified.' };
  if (division !== DIVISION) return { ok: false, tier: 'none', reason: 'The hours a work day is a company setting.' };
  if (authz.isPlatformAdmin) return { ok: true, tier: 'platform' };
  if (!policy.companyAdmin(authz)) {
    return { ok: false, tier: 'none', reason: 'Only a company admin can change the hours a work day.' };
  }
  // The page's editor is on the Executive division's Equipment tab only.
  if (!auth.hasDivisionAccess(authz, 'executive')) {
    return { ok: false, tier: 'admin', reason: 'The hours a work day is changed on the Executive division\'s Equipment tab, and your login does not open the Executive division.' };
  }
  return { ok: true, tier: 'admin' };
}

// ── Reading ─────────────────────────────────────────────────────────────────

/** The stored setting, read directly (the handler's own GET is a whole report): { hoursPerDay, stored, updatedAt, rowAt }. */
async function readHours(sql, co) {
  const key = `${co}:${M.SETTINGS_KEY}`;
  const r = await sql`SELECT value, updated_at FROM app_data WHERE key = ${key}`;
  const row = (Array.isArray(r) ? r : (r && r.rows) || [])[0] || null;
  const v = row && row.value && typeof row.value === 'object' ? row.value : {};
  const n = Number(v.hoursPerDay);
  const stored = Number.isFinite(n) && n > 0 && n <= MAX ? n : null;
  return {
    hoursPerDay: stored == null ? M.DEFAULT_HOURS_PER_DAY : stored,
    stored,
    updatedAt: C.txt(v.updatedAt) || null,
    rowAt: row && row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

function hoursPrint(h) {
  return C.printOf(h ? { hoursPerDay: h.hoursPerDay, stored: h.stored, updatedAt: h.updatedAt, rowAt: h.rowAt } : null);
}

const hoursText = n => `${R.qtyText(n)} ${Number(n) === 1 ? 'hour' : 'hours'}`;

// ── Building the card ───────────────────────────────────────────────────────

async function buildHours(b, input, preset) {
  const kind = KIND;
  const P = C.preview();
  const pol = hoursPolicy(b.authz, DIVISION);
  if (!pol.ok) return { refused: pol.reason, kind, division: DIVISION };
  let want;
  if (preset) want = preset.hours;
  else {
    const raw = input && input.hours_per_day;
    if (raw == null || raw === '') return Object.assign(P.needs('hours_per_day', 'How many hours a work day?', []), { kind, division: DIVISION });
    want = Number(raw);
    if (!Number.isFinite(want)) return { error: 'The hours a work day must be a number.' };
    if (!R.anchoredNumber(want, b.typed)) return { error: `Use the user's own number: ${String(raw).slice(0, 20)} is not in what they typed.` };
  }
  if (!(want >= MIN && want <= MAX)) return { refused: `The hours a work day must be from ${MIN} to ${MAX}.`, kind, division: DIVISION };
  want = Math.round(want * 100) / 100;
  const cur = preset && preset.current ? preset.current : await readHours(b.sql, b.co);
  if (cur.hoursPerDay === want) return { error: `The hours a work day is already ${hoursText(want)}. Nothing was prepared.` };
  const undoOk = hoursPolicy(b.authz, DIVISION).ok;
  const card = P.baseCard(b, { kind, division: DIVISION, title: 'Change the hours a work day', record: 'Hours a work day',
    summary: `${hoursText(cur.hoursPerDay)} \u2192 ${hoursText(want)}` });
  card.blocks.push({ heading: 'Hours a work day', rows: [P.row('hours', 'Hours a work day', hoursText(want), { before: hoursText(cur.hoursPerDay) })] });
  P.section(card, 'afterwards', 'Afterwards', [
    'Equipment utilization and cost recovery are figured on it for every division and on the Executive Equipment tab',
    undoOk ? `Undo (company admins, for 24 hours while no one changes it) sets it back to ${hoursText(cur.hoursPerDay)}` : null,
  ]);
  return {
    kind, verb: 'edit', division: DIVISION, record: 'Hours a work day', card,
    items: [{ kind, division: DIVISION, recordId: 'hours-per-day', basePrint: hoursPrint(cur), before: C.clone(cur), after: { hoursPerDay: want },
      request: { call: { handler: 'equipment-utilization', method: 'PUT', query: {}, body: { hoursPerDay: want } } } }],
  };
}

// ── Execution ───────────────────────────────────────────────────────────────

const done = (item, after) => `Set the company's hours a work day to ${hoursText(after.hoursPerDay)} (it was ${hoursText(item.before && item.before.hoursPerDay)}).`;

const run = {
  async preflight(ctx, row, item) {
    const cur = await readHours(ctx.sql, ctx.authz.companyCode);
    if (hoursPrint(cur) !== item.base_print) {
      return { stale: true, why: `The hours a work day changed since this card was made (it is ${hoursText(cur.hoursPerDay)} now). Nothing was changed.` };
    }
    return { ok: true, current: cur };
  },
  async run(ctx, row, item) {
    const call = item.request.call;
    const a = await invoke(call.handler, { method: call.method, query: call.query, body: call.body, authorization: ctx.authorization });
    if (a.status === 200 && a.body && a.body.ok) {
      const after = await readHours(ctx.sql, ctx.authz.companyCode);
      return { outcome: 'landed', answer: a, after, afterPrint: hoursPrint(after), message: done(item, after) };
    }
    if (a.status >= 500 || !a.status) return { outcome: 'error', answer: a };
    return { outcome: 'refused', answer: a, message: C.answerWords(a.body) };
  },
  async landed(sql, row, item) {
    const cur = await readHours(sql, row.company_code);
    const want = item.request && item.request.call && item.request.call.body ? item.request.call.body.hoursPerDay : null;
    if (cur.stored == null || cur.stored !== want || hoursPrint(cur) === item.base_print) return { landed: false };
    return { landed: true, after: cur, afterPrint: hoursPrint(cur), message: done(item, cur) };
  },
};

// ── Undo ────────────────────────────────────────────────────────────────────

async function undoCheck(ctx, row, item) {
  const cur = await readHours(ctx.sql, ctx.authz.companyCode);
  if (hoursPrint(cur) !== item.after_print) {
    return { reason: 'The hours a work day changed since, so Undo is no longer offered. Ask for the change you want instead.' };
  }
  return { ok: true, current: cur };
}

async function buildUndo(b, row, item, check) {
  const was = item.before && Number(item.before.hoursPerDay);
  if (!Number.isFinite(was)) return { error: 'An undo card could not be made.' };
  return buildHours(b, null, { hours: was, current: check.current });
}

// ── The registry entry ──────────────────────────────────────────────────────

const SEES = { rows: ['hours'], sections: ['afterwards'] };
const FIELDS = C.cardFields({ admin: SEES, platform: SEES });

const KINDS = {
  [KIND]: Object.assign({
    key: KIND, family: 'equipment-hours', records: 'equipment-hours', verb: 'edit', danger: false, tool: 'propose_hours_per_work_day',
    policy: hoursPolicy, cardFields: FIELDS,
    inverse: () => KIND,
    noUndoAtLevel: () => 'Undo is not available at your level. A company admin can change the hours a work day on the Executive Equipment tab.',
    confirmText: null,
    touched: () => ({ kind: 'equipment-hours', divisions: [DIVISION], ids: [] }),
    undoCheck, buildUndo,
  }, run),
};

const BUILDERS = { propose_hours_per_work_day: buildHours };

module.exports = { DIVISION, TOOLS, KINDS, BUILDERS, hoursPolicy, _test: { readHours, hoursPrint } };
