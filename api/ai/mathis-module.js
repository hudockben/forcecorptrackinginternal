'use strict';
/**
 * /api/ai/mathis-module — what the Mathis page needs besides the questions.
 *
 *   GET                 the caller's own Mathis-page conversations, newest first
 *   GET    ?id=N        one of them: the words of each turn
 *   DELETE ?id=N        forget one of them
 *   GET    ?catalog=1   what this login can ask about, and at which level
 *                       (per division, and per dataset as bestTier)
 *
 * The questions themselves still go to /api/ai/mathis with division 'all'.
 *
 * Every conversation read here is the caller's own. A thread id from the
 * browser is a claim, checked against (company_code, user_id) in the same
 * statement that reads it — there is no path that reads a thread first and
 * checks whose it is afterwards, so there is no window in which somebody
 * else's words are in memory on this request.
 *
 * Only the words are kept and returned. Tables are never stored: a figure
 * from last Tuesday shown as today's would be a wrong figure. The page says
 * so beside an opened conversation.
 *
 * The catalogue is the same one the model is given (mathis-data catalogFor),
 * so what the page says Mathis can read and what Mathis can actually read
 * cannot drift apart. Levels are re-read from the account on this request,
 * like every other Mathis path: a token is 30 days old at worst.
 */

const { neon } = require('@neondatabase/serverless');
const { requireAuth } = require('../lib/auth');
const mathis = require('../lib/mathis-context');
const tools_ = require('../lib/mathis-tools');
const data   = require('../lib/mathis-data');

const LIST_LIMIT     = 60;    // conversations in the sidebar
const MESSAGE_LIMIT  = 200;   // turns replayed when one is opened
const TITLE_CHARS    = 90;

// What a level gives, in words, for a division with no job page (and the
// fallback for one). A job division's words are built from the tabs its page
// opens to the level (jobMeans): since the owner's "match the pages"
// (2026-12-16) level 1 and 2 there get no job money, which "job figures"
// said they did, and sales sees purchase-order values, which "no dollar
// figures" said it did not.
const TIER_WORDS = {
  sales: 'job names and details — no contract values, job cost or profit',
  basic: 'the division\'s figures and production — no pay rates or labor cost',
  full:  'everything, including job cost and profit, pay rates and labor cost',
};
const BEST_TIERS = Object.keys(TIER_WORDS);

const listWords = a => (a.length < 2 ? (a[0] || '') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);

/**
 * What one level gives in a job division, from the tabs that division's page
 * opens to it (mathis-context.js JOB_PAGE_TABS), so the panel says what the
 * data engine will actually read. Never names another division.
 */
function jobMeans(authz, d, tier) {
  const open = mathis.jobTabsFor(authz, d);
  if (tier === 'full' || !open) return TIER_WORDS[tier];
  const has = t => open.has(t);
  if (tier === 'sales') {
    const parts = ['job names and details'];
    if (has('crm')) parts.push('the CRM');
    if (has('schedule') || has('construction')) parts.push('the schedule');
    if (has('po')) parts.push('purchase orders');
    if (has('trucking')) parts.push('trucking');
    if (has('docs')) parts.push('documents');
    return `${listWords(parts)} — no contract values, job cost or profit`;
  }
  const parts = ['job details and contract values'];
  // The Schedule tab, or at level 1 the Job Summary Report on the Project
  // Dashboard: the bid lines' dates, plan and status, and the Construction
  // Schedule's tasks where the division keeps one.
  if (has('schedule') || has('info')) parts.push('the schedule');
  if (has('po')) parts.push('purchase orders');
  if (has('procurement')) parts.push('Procurement');
  if (has('trucking')) parts.push('trucking');
  if (has('docs')) parts.push('documents');
  if (has('mob-entry')) parts.push('production (daily-entry quantities and hours)');
  if (has('equip')) parts.push('equipment hours');
  return `${listWords(parts)} — no projected cost or profit, bid budgets, unit costs, daily-entry costs or pay rates`;
}

/**
 * The Executive division's words. Its level opens the roll-up and the
 * company-wide equipment view over the divisions this login holds; per-person
 * pay comes only from divisions it holds at level 3 or admin (laborTierIn),
 * so pay is promised only where the labor dataset will give it.
 */
function execMeans(authz, tier) {
  if (tier !== 'full') return TIER_WORDS[tier];
  const labor = data.registry.get('labor');
  const pay = !!labor && labor.divisions.some(d => labor.tierIn(authz, d));
  return pay
    ? 'everything, including job cost and profit; pay rates and labor cost where you also hold level 3 or admin in the division'
    : 'the roll-up and equipment, job cost and profit included — no pay rates or labor cost, which need level 3 or admin in the division';
}

function threadIdFrom(req) {
  const raw = req.query && req.query.id;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** One line for the sidebar, from the first question asked. */
function titleOf(first) {
  const s = String(first || '').replace(/\s+/g, ' ').trim();
  if (!s) return 'New conversation';
  return s.length > TITLE_CHARS ? s.slice(0, TITLE_CHARS - 1) + '…' : s;
}

/**
 * Per-division level, for the page's "what I can read" panel. Only divisions
 * this caller holds are named; one they do not hold is never mentioned.
 */
function levelsFor(authz, scope) {
  const out = [];
  for (const d of tools_.reachableDivisions(scope)) {
    const tier = data.engine.tierIn(authz, d);
    out.push({
      division: d,
      name: tools_.HUMAN[d] || d,
      // The engine's tier, as before: a cached page ranks starting questions
      // by it, and a level 1 or 2 job division is still 'basic' there — the
      // per-dataset bestTier is what keeps a money question off its list.
      level: tier,
      means: !tier ? null : mathis.isJobPage(d) ? jobMeans(authz, d, tier)
        : d === 'executive' ? execMeans(authz, tier) : TIER_WORDS[tier],
    });
  }
  return out;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET' && req.method !== 'DELETE') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const payload = await requireAuth(req, res);
  if (!payload) return;

  const authz = mathis.authzFrom(payload);
  if (!authz) return res.status(401).json({ error: 'Your access could not be verified — please log in again.' });

  const scope = mathis.divisionScope(authz);

  // ── What this login can ask about ─────────────────────────────────────────
  if (req.method === 'GET' && req.query && req.query.catalog) {
    const fieldOnly = !scope.length || mathis.isFieldOnly(scope);
    let datasets = [];
    if (!fieldOnly) {
      try {
        // bestTier is the highest level this login holds IN THAT DATASET's
        // reach, as the engine works it out, so the page never offers a
        // starting question this login could only be refused. Passed through
        // only when the engine gives a known one; the page falls back to the
        // login's best level anywhere when it is absent.
        datasets = data.catalogFor(authz).map(ds => Object.assign(
          { key: ds.key, label: ds.label, about: ds.about },
          BEST_TIERS.includes(ds.bestTier) ? { bestTier: ds.bestTier } : {}
        ));
      } catch (err) {
        console.error('[mathis-module] catalog failed:', err.message);
        return res.status(503).json({ error: 'Could not work out what you can see just now.' });
      }
    }
    return res.status(200).json({
      fieldOnly,
      divisions: fieldOnly ? [] : levelsFor(authz, scope),
      datasets,
    });
  }

  const sql = neon(process.env.DATABASE_URL);
  const id = threadIdFrom(req);

  // ── Forget one conversation ───────────────────────────────────────────────
  if (req.method === 'DELETE') {
    if (!id) return res.status(400).json({ error: 'id is required' });
    try {
      // Ownership is part of the WHERE: a thread that is not theirs is
      // indistinguishable from one that does not exist.
      const gone = await sql`
        DELETE FROM mathis_threads
        WHERE id = ${id} AND company_code = ${authz.companyCode} AND user_id = ${authz.userId}
        RETURNING id
      `;
      if (!gone.length) return res.status(404).json({ error: 'Conversation not found.' });
      return res.status(200).json({ ok: true, id });
    } catch (err) {
      console.error('[mathis-module] delete failed:', err.message);
      return res.status(503).json({ error: 'Could not delete that just now.' });
    }
  }

  // ── One conversation's words ──────────────────────────────────────────────
  if (id) {
    try {
      const own = await sql`
        SELECT id, division, created_at, updated_at FROM mathis_threads
        WHERE id = ${id} AND company_code = ${authz.companyCode} AND user_id = ${authz.userId}
        LIMIT 1
      `;
      if (!own.length) return res.status(404).json({ error: 'Conversation not found.' });
      // Joined back to the owner check rather than read by thread id alone,
      // so this statement can never return another user's words even if the
      // one above were removed.
      const msgs = await sql`
        SELECT m.role, m.content, m.created_at
        FROM mathis_messages m
        JOIN mathis_threads t ON t.id = m.thread_id
        WHERE m.thread_id = ${id}
          AND t.company_code = ${authz.companyCode} AND t.user_id = ${authz.userId}
        ORDER BY m.id DESC
        LIMIT ${MESSAGE_LIMIT}
      `;
      const t = own[0];
      return res.status(200).json({
        thread: { id: Number(t.id), division: t.division, createdAt: t.created_at, updatedAt: t.updated_at },
        messages: msgs.reverse().map(m => ({
          role: m.role === 'user' ? 'user' : 'assistant',
          content: String(m.content == null ? '' : m.content),
          createdAt: m.created_at,
        })),
        olderNotShown: msgs.length >= MESSAGE_LIMIT,
      });
    } catch (err) {
      console.error('[mathis-module] thread read failed:', err.message);
      return res.status(503).json({ error: 'Could not read that conversation just now.' });
    }
  }

  // ── The caller's conversations from the Mathis page ───────────────────────
  // Only 'all' threads: a conversation started on the paving page belongs to
  // the paving page's panel, and reopening it here would carry on a paving
  // conversation with the whole company in scope.
  try {
    const rows = await sql`
      SELECT t.id, t.updated_at,
             (SELECT m.content FROM mathis_messages m
               WHERE m.thread_id = t.id AND m.role = 'user'
               ORDER BY m.id ASC LIMIT 1) AS first_question,
             (SELECT COUNT(*) FROM mathis_messages m
               WHERE m.thread_id = t.id AND m.role = 'user') AS questions
      FROM mathis_threads t
      WHERE t.company_code = ${authz.companyCode} AND t.user_id = ${authz.userId}
        AND t.division = 'all'
      ORDER BY t.updated_at DESC, t.id DESC
      LIMIT ${LIST_LIMIT}
    `;
    return res.status(200).json({
      threads: rows
        // A thread whose first turn failed has no words; there is nothing to
        // reopen and nothing to name it by.
        .filter(r => Number(r.questions) > 0)
        .map(r => ({
          id: Number(r.id),
          title: titleOf(r.first_question),
          questions: Number(r.questions),
          updatedAt: r.updated_at,
        })),
    });
  } catch (err) {
    console.error('[mathis-module] list failed:', err.message);
    return res.status(503).json({ error: 'Could not read your conversations just now.' });
  }
};

module.exports.LIST_LIMIT    = LIST_LIMIT;
module.exports.MESSAGE_LIMIT = MESSAGE_LIMIT;
module.exports.titleOf       = titleOf;
module.exports.levelsFor     = levelsFor;
module.exports.TIER_WORDS    = TIER_WORDS;
module.exports.jobMeans      = jobMeans;
