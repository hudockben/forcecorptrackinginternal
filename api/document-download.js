'use strict';
/**
 * Hands back a short-lived signed URL for one stored document.
 *
 * GET /api/document-download?division=turf&id=X            — download
 * GET /api/document-download?division=turf&id=X&inline=1   — preview in place
 * GET /api/document-download?division=paving&id=X&poId=Y   — central purchasing
 *   → { url, filename, contentType, expiresIn }
 *
 * Returns JSON rather than a 302 on purpose. A redirect cannot carry the
 * Authorization header an <img src> or <a href> would need, and putting the
 * JWT in a query string would leak it into logs and referrers. The browser
 * fetches this with its token, then points the tag at the signed URL — which
 * authenticates itself, expires in minutes, and never exposes the bucket
 * credentials.
 *
 * This is also the gate that keeps company_code scoping intact: object storage
 * has no idea who is asking, so the check has to live here.
 */
const { neon } = require('@neondatabase/serverless');
const { requireAuth, normalizeDivision } = require('./lib/auth');
// Who may open which file: one rule, shared with Mathis's reader
// (api/lib/mathis-vault.js), so the two can never disagree.
const vaultGate           = require('./lib/vault-gate');
const storage             = require('./lib/storage');

const DOWNLOAD_WINDOW_SECONDS = 300; // 5 minutes

// Types safe to render in place. Anything else downloads, so a stored .html
// or .svg can never execute against a URL the user might trust.
const INLINE_SAFE = new Set([
  'application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain',
]);

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const payload = await requireAuth(req, res);
  if (!payload) return;
  const { companyCode } = payload;
  const division = normalizeDivision(req.query.division) || 'turf';

  const id = req.query.id ? String(req.query.id) : null;
  if (!id) return res.status(400).json({ error: 'id is required' });

  if (!storage.isConfigured()) {
    return res.status(503).json({ error: 'Document storage is not configured on this deployment' });
  }

  const sql = neon(process.env.DATABASE_URL);

  // The two-stage check /api/documents applies, then the document itself —
  // both in ./lib/vault-gate.js, which says why each refusal reads as it does.
  // The division stage stays outside the try below and the document stage
  // inside it, as they always were.
  const scope = await vaultGate.divisionGate(sql, payload, {
    division, companyCode, id, poId: req.query.poId || null,
  });
  if (!scope.ok) return res.status(scope.status).json({ error: scope.error });
  const { poScope } = scope;

  try {
    const found = await vaultGate.findDocument(sql, payload, { id, companyCode, division, poScope });
    if (!found.ok) return res.status(found.status).json({ error: found.error });
    const doc = found.doc;

    const inline = Boolean(req.query.inline) && INLINE_SAFE.has(doc.content_type);
    // contentType pins what the store serves. Without it the object replays
    // whatever Content-Type was sent on the unsigned PUT, so a file registered
    // as a PDF could come back as text/html and render in the preview frame.
    const url = storage.presignDownload(doc.storage_key, {
      filename: doc.filename,
      contentType: doc.content_type,
      inline,
      expiresIn: DOWNLOAD_WINDOW_SECONDS,
    });

    return res.json({
      url,
      filename: doc.filename,
      contentType: doc.content_type,
      inline,
      expiresIn: DOWNLOAD_WINDOW_SECONDS,
    });
  } catch (err) {
    console.error('[document-download]', err);
    return res.status(500).json({ error: 'Database error', detail: err.message });
  }
};
