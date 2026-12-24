'use strict';
/**
 * Money a page's level is not shown, for the records /api/data serves whole
 * (api/data/[key].js calls each of these at one spot):
 *
 *   forCaller(key, value, payload)        a single GET: the value as this
 *                                         caller is sent it, and whether it
 *                                         says money was held (`moneyHidden`,
 *                                         on every answer below the level
 *                                         that sees it, even an empty one);
 *                                         `applies` for the keys this module
 *                                         answers, which are never kept by
 *                                         the browser (no-store)
 *   batchHide(keys, result, payload, res) the same for a batch read, in place;
 *                                         returns the keys to name under the
 *                                         answer's `moneyHidden`
 *   keepOnSave(sql, key, sent, payload, body)
 *                                         a whole save: { value } to store;
 *                                         with `kept` where money was kept,
 *                                         and then `stamp`, the stored value's
 *                                         updated_at (as text, null for none)
 *                                         the write is to be made on, so a
 *                                         save landing in between is never
 *                                         written over with the money this one
 *                                         read (and `stamp` on a { value } with
 *                                         nothing kept, for a retry's write);
 *                                         { same: true, updated_at } when
 *                                         that is what is stored already
 *                                         (nothing is written); { status: 503 }
 *                                         when what is stored could not be
 *                                         read, or { status: 403, detail } for
 *                                         a save that would drop money this
 *                                         caller is not sent (nothing is
 *                                         written either). `payKept` on the
 *                                         first two: a rate this caller typed
 *                                         was not stored (a login moved below
 *                                         level 3 while its page was open)
 *   refusesWrite(key, method, payload)    a write this caller may not make
 *                                         (403)
 *
 * Quarry pay (api/lib/quarry-pay.js): employees' rates, Daily and Crushing
 * rows' rates and the labor benchmark, level 3 and admin in Quarry only.
 */

const QP = require('./quarry-pay');
const { stable } = require('./wipe-guard');
const { noStore } = require('./money-redact');

const applies = key => QP.isPayKey(key);

function forCaller(key, value, payload) {
  if (!applies(key)) return { applies: false, value, moneyHidden: false };
  const r = QP.forCaller(key, value, payload);
  return { applies: true, value: r.value, moneyHidden: r.moneyHidden };
}

function batchHide(keys, result, payload, res) {
  const mine = (keys || []).filter(applies);
  if (mine.length && res && typeof res.setHeader === 'function') noStore(res);
  const hidden = [];
  mine.forEach(k => {
    const has = Object.prototype.hasOwnProperty.call(result, k);
    const r = QP.forCaller(k, has ? result[k] : null, payload);
    if (has) result[k] = r.value;
    if (r.moneyHidden) hidden.push(k);
  });
  return hidden;
}

async function keepOnSave(sql, key, sent, payload, body) {
  if (!applies(key)) return { value: sent };
  let stored = null, updatedAt = null, stamp = null, lists = null;
  try {
    const scoped = `${payload.companyCode}:${key}`;
    const rows = await sql`SELECT value, updated_at, updated_at::text AS stamp FROM app_data WHERE key = ${scoped}`;
    if (rows.length) { stored = rows[0].value; updatedAt = rows[0].updated_at; stamp = rows[0].stamp; }
    // A Daily or Crushing row given an employee takes that employee's rate
    // from the list as stored.
    if (QP.ROW_RATE_FIELD[key]) {
      const l = await sql`SELECT value FROM app_data WHERE key = ${`${payload.companyCode}:fct_quarry_lists`}`;
      lists = l.length ? l[0].value : null;
    }
  } catch (err) {
    console.error(`[page-money] ${key}: what is stored could not be read:`, err.message);
    return { status: 503 };
  }
  const r = QP.keepOnSave(key, sent, stored, lists, payload, body);
  if (r.refuse) {
    console.warn(`[page-money] ${payload.companyCode}/${key}: a save below level 3 would drop the stored pay; refused`);
    return { status: 403, detail: 'Pay rates are level 3 and admin only, so this was not saved.' };
  }
  // Nothing kept: stored as sent. The stamp read goes with it, so a retry of
  // a save that kept money the first time and no longer needs to (a level 3
  // save in between cleared the rate it kept) is still written on the value
  // read, never as a create-only insert that cannot land (api/data/[key].js
  // keptWrite).
  if (!r.mode) return { value: sent, stamp };
  if (r.mode === 'blanks') {
    console.warn(`[page-money] ${payload.companyCode}/${key}: a level 3 save from a page that does not say how it read the pay sent ${r.kept} stored rate(s) blank; kept as stored`);
  }
  const payKept = r.payKept ? { payKept: true } : {};
  if (stored !== null && stored !== undefined && stable(r.value) === stable(stored)) {
    return Object.assign({ same: true, updated_at: updatedAt ? new Date(updatedAt).toISOString() : null }, payKept);
  }
  return Object.assign({ value: r.value, kept: true, stamp }, payKept);
}

function refusesWrite(key, method, payload) {
  return method === 'PATCH' && QP.refusesPatch(key, payload);
}

module.exports = { applies, forCaller, batchHide, keepOnSave, refusesWrite };
