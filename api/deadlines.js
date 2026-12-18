'use strict';

const { neon }            = require('@neondatabase/serverless');
const { requireDivision, levelFor } = require('./lib/auth');

// Who may post a deadline, by division: whoever the division's page shows its
// Home tab to, where the only composer is (renderHomeTab). The pages hide
// Home by level (perm.visibleTabs): Turf from level 1, level 2 and sales
// (tracker.html), Paving from level 1 and sales (paving.html), Kiewit
// Pinetree and Kiewit Mansio from every level but admin, level 3 and level 2
// (their pages read any other level as level 1). No other division's page
// posts one. Read per division (levelFor), as the pages do; a platform admin
// is admin.
const MAY_POST = {
  turf:   level => !['level1', 'level2', 'sales'].includes(level),
  paving: level => !['level1', 'sales'].includes(level),
  kiewit: level => ['admin', 'level3', 'level2'].includes(level),
  mansio: level => ['admin', 'level3', 'level2'].includes(level),
};

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const guard = await requireDivision(req, res);
  if (!guard) return;
  const { payload, division } = guard;
  const companyCode = payload.companyCode;
  const sql = neon(process.env.DATABASE_URL);

  try {
    if (req.method === 'GET') {
      const rows = await sql`
        SELECT id, message, deadline_date, project_name, author_user, created_at
        FROM deadlines
        WHERE company_code = ${companyCode} AND division = ${division}
        ORDER BY deadline_date ASC NULLS LAST, created_at DESC
      `;
      return res.json({ deadlines: rows });
    }

    if (req.method === 'POST') {
      const mayPost = MAY_POST[division];
      if (!mayPost || !mayPost(levelFor(payload, division))) {
        return res.status(403).json({ error: 'Your level in this division cannot post deadlines.' });
      }
      const { message, deadline_date, project_name } = req.body || {};
      if (!message || !message.trim()) return res.status(400).json({ error: 'message required' });

      const [row] = await sql`
        INSERT INTO deadlines (company_code, division, message, deadline_date, project_name, author_user)
        VALUES (
          ${companyCode}, ${division},
          ${message.trim()},
          ${deadline_date || null},
          ${(project_name || '').trim()},
          ${payload.username || ''}
        )
        RETURNING id, message, deadline_date, project_name, author_user, created_at
      `;
      return res.status(201).json({ deadline: row });
    }

    if (req.method === 'DELETE') {
      // An admin OF THIS DIVISION, as the page offers the delete (perm.isAdmin
      // there is the division's own level). payload.role is the Turf role: it
      // refused a Paving admin who is not a Turf admin, and let a Turf admin
      // delete Paving's deadlines, which Paving's page does not offer him.
      if (levelFor(payload, division) !== 'admin') return res.status(403).json({ error: 'Admins only' });
      const { id } = req.query;
      if (!id) return res.status(400).json({ error: 'id required' });
      // A deadline's id is a whole number (SERIAL), as the page sends it. Any
      // other went to the database as NaN and came back a 500.
      const deadlineId = /^\d{1,10}$/.test(String(id)) ? Number(id) : NaN;
      if (!(deadlineId >= 1 && deadlineId <= 2147483647)) {
        return res.status(400).json({ error: 'id must be a deadline\'s number' });
      }

      await sql`
        DELETE FROM deadlines
        WHERE id = ${deadlineId}
          AND company_code = ${companyCode}
          AND division     = ${division}
      `;
      return res.json({ ok: true });
    }

    res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('[deadlines] error:', err.message);
    res.status(500).json({ error: 'Database error', detail: err.message });
  }
};
