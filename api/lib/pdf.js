'use strict';

// Headless-Chrome HTML → PDF rendering for report emails.
//
// Every report page already builds a complete print document — inline
// <style>, @page rules, page-break hints — and hands that same string to
// both window.print() and the email modal. Email clients throw most of it
// away (no <style> blocks, no @page), which is why a wide landscape table
// arrives clipped. So for the email we run that HTML back through Chrome's
// own print engine and attach the result: the recipient gets exactly what
// the sender would have gotten from Print → Save as PDF.
//
// On Vercel the browser comes from @sparticuz/chromium, a Lambda-friendly
// Chromium build. Locally, point CHROME_EXECUTABLE_PATH at any Chrome or
// Chromium binary. Neither module is required at load time — a box without
// them reports a clean error and the caller falls back to the old inline
// HTML email instead of failing the send.

// These have to sum to less than the function's maxDuration in vercel.json
// (60s), or Vercel kills the invocation before the renderer can time out and
// hand back the inline-HTML fallback. Cold launch is ~5s, so: 5 + 15 + 30 = 50s,
// leaving room for the Resend call.
const NAV_TIMEOUT_MS    = 15_000;  // waiting for the document to settle
const RENDER_TIMEOUT_MS = 30_000;  // Chrome's own print step
const MAX_PDF_BYTES     = 8_000_000;

// Letter with a hair under a half-inch of margin. Only used for reports that
// don't declare their own @page box — preferCSSPageSize lets the ones that do
// (most of them: `@page{margin:1cm;size:landscape}`) keep their own geometry.
const DEFAULT_MARGIN = { top: '0.45in', right: '0.35in', bottom: '0.45in', left: '0.35in' };

// A report that asks for landscape in CSS gets it from preferCSSPageSize.
// This is the fallback for ones that only imply it by being very wide.
function wantsLandscape(html) {
  return /@page[^{]*\{[^}]*\blandscape\b/i.test(html) || /\bsize\s*:\s*landscape\b/i.test(html);
}

// Chrome resolves <img src="cid:...">/URLs against the network, and the HTML
// here is caller-supplied. Rather than trust it, we let through only what can
// carry no request: the inline document and data: URIs. Anything else — an
// http(s) tracking pixel, a link-local metadata address — is aborted, so the
// renderer can't be used to make the server fetch things on someone's behalf.
function isSafeRequestUrl(url) {
  return url.startsWith('data:') || url.startsWith('about:') || url.startsWith('blob:');
}

// Chrome (Skia) writes page objects as plain uncompressed dictionaries, so the
// count is greedily readable without a PDF parser. Used only to say "(4 pages)"
// in the email body — every caller treats null as "just don't mention it".
function pdfPageCount(buf) {
  try {
    const matches = buf.toString('latin1').match(/\/Type\s*\/Page[^s]/g);
    if (matches && matches.length > 0 && matches.length <= 2000) return matches.length;
  } catch { /* fall through */ }
  return null;
}

// Rewrite <img src="cid:foo"> to a data: URI using a matching attachment, so
// the same HTML that renders inline images in the email also renders them in
// the PDF (Chrome has no notion of cid:). Attachments are in the Resend shape
// produced by normalizeAttachments: { content (base64), contentType,
// inlineContentId }.
function inlineCidImages(html, attachments) {
  if (typeof html !== 'string' || !Array.isArray(attachments) || !attachments.length) return html;
  const byCid = new Map();
  for (const a of attachments) {
    if (a && a.inlineContentId && a.content) {
      byCid.set(a.inlineContentId, `data:${a.contentType || 'application/octet-stream'};base64,${a.content}`);
    }
  }
  if (!byCid.size) return html;
  return html.replace(/(\bsrc\s*=\s*)(["'])\s*cid:([^"']+?)\s*\2/gi, (m, pre, q, cid) => {
    const url = byCid.get(String(cid).trim());
    return url ? `${pre}${q}${url}${q}` : m;
  });
}

// Both puppeteer-core and @sparticuz/chromium ship as ESM ("type": "module"),
// so require() throws ERR_REQUIRE_ESM on the serverless Node runtime — even
// though it happens to succeed on a Node build with require(esm) enabled,
// which is why this only showed up in production. import() works from
// CommonJS either way. The namespace fallback covers a build that exposes the
// API directly rather than under .default.
//
// Each package is imported by its literal name, never through a variable: the
// bundler that decides what ships with a function (Vercel's file tracer) can
// only follow an import whose name it can read, and a package it cannot see is
// left out of the deploy.
const esmDefault = mod => mod.default ?? mod;
// `_deps` lets a test stand in for either package (to see what launch was
// asked for); left null, the real ones are imported.
const _deps = { puppeteer: null, chromium: null };
const loadPuppeteer = async () => _deps.puppeteer || esmDefault(await import('puppeteer-core'));
const loadChromium  = async () => _deps.chromium || esmDefault(await import('@sparticuz/chromium'));

// `timeoutMs` (optional) bounds Chrome's start: the chat's document maker
// gives 15 s, so a slow start costs a question that much at most. Callers
// that pass nothing launch exactly as before (puppeteer's own default).
async function launchBrowser(opts) {
  const puppeteer = await loadPuppeteer();
  const timeoutMs = opts && typeof opts === 'object' ? opts.timeoutMs : undefined;
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeout: timeoutMs } : {};

  // Local dev / self-hosted: use whatever Chrome the box already has.
  const localPath = process.env.CHROME_EXECUTABLE_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || '';
  if (localPath) {
    const args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'];
    // The serverless Chrome below runs single-process (it is in
    // @sparticuz/chromium's own flags), and some things a normal Chrome does
    // happily crash it — opening a second browser context, for one. This runs
    // a local Chrome the same way, so a test sees what production would.
    if (process.env.CHROME_SINGLE_PROCESS === '1') args.push('--single-process', '--no-zygote');
    return puppeteer.launch({
      executablePath: localPath,
      // chrome-headless-shell is what serverless runs; it takes the 'shell' mode.
      headless: /headless[-_]shell/.test(localPath) ? 'shell' : true,
      args,
      ...timeout,
    });
  }

  // Serverless: the bundled Chromium build.
  const chromium = await loadChromium();
  // Reports are text and tables — no WebGL, no canvas compositing. Skipping
  // the software GL stack cuts a noticeable chunk off cold start.
  chromium.setGraphicsMode = false;
  return puppeteer.launch({
    executablePath: await chromium.executablePath(),
    args: chromium.args,
    headless: chromium.headless ?? true,
    defaultViewport: { width: 1280, height: 1696, deviceScaleFactor: 1 },
    ...timeout,
  });
}

// Render a full HTML document to a PDF buffer.
//
//   renderHtmlToPdf(html) -> { ok: true, buffer, pageCount }
//                          | { ok: false, error }
//
// Never throws — the email path treats a failure as "send it inline instead",
// so a broken renderer degrades the email rather than dropping it.
//
// `opts.launchTimeoutMs` (optional) bounds Chrome's start when no browser is
// lent (see launchBrowser).
//
// `opts.browser` lends an already-running Chrome — the scheduled-report runner
// has one open to build the reports and renders each PDF in it rather than
// paying a cold launch per email. A lent browser is the lender's to close; only
// the page opened here is.
async function renderHtmlToPdf(html, opts = {}) {
  if (typeof html !== 'string' || !html.trim()) {
    return { ok: false, error: 'No HTML to render' };
  }

  const lent = opts.browser || null;
  let browser = lent;
  let page = null;
  try {
    if (!browser) {
      try {
        browser = await launchBrowser(opts.launchTimeoutMs ? { timeoutMs: opts.launchTimeoutMs } : {});
      } catch (err) {
        return { ok: false, error: `Could not start the PDF renderer: ${err.message}` };
      }
    }

    page = await browser.newPage();
    page.setDefaultTimeout(NAV_TIMEOUT_MS);

    // Reports are static print markup: the sanitizer already strips their
    // window.print() bootstrap and every author script, so the render needs
    // no JavaScript at all. Turning it off closes any handler the pattern
    // sanitizer missed (a comment / raw-text / CDATA context confusion can
    // smuggle one past it) — such a handler would otherwise run in this
    // server-side renderer and make blind outbound connections that request
    // interception cannot see (a WebSocket handshake, a popup navigation).
    try { await page.setJavaScriptEnabled(false); } catch { /* best effort */ }

    await page.setRequestInterception(true);
    // continue()/abort() answer with a promise that Puppeteer rejects when it
    // cannot apply them; unhandled, that ends the whole function on Vercel.
    page.on('request', req => {
      try {
        const answer = isSafeRequestUrl(req.url()) ? req.continue() : req.abort();
        if (answer && typeof answer.catch === 'function') answer.catch(() => {});
      } catch { /* request already handled */ }
    });

    // sanitizeReportHtml strips <meta>, so re-declare the encoding: the
    // reports are full of em dashes, middots and ✓/✗ glyphs.
    const doc = html.replace(/<head(\s[^>]*)?>/i, m => `${m}<meta charset="utf-8">`);

    // A blocked image leaves 'load' unreachable in some cases; render what we
    // have rather than failing the whole send over a decorative asset.
    try {
      await page.setContent(doc, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
    } catch { /* proceed with whatever rendered */ }

    // page.pdf() waits for document.fonts.ready on its own (waitForFonts
    // defaults true), so there's no separate font settle to do here.
    const raw = await page.pdf({
      printBackground:    true,
      preferCSSPageSize:  true,
      format:             'Letter',
      landscape:          opts.landscape ?? wantsLandscape(html),
      margin:             DEFAULT_MARGIN,
      timeout:            RENDER_TIMEOUT_MS,
    });

    const buffer = Buffer.from(raw);
    if (!buffer.length) return { ok: false, error: 'The renderer produced an empty PDF' };
    if (buffer.length > MAX_PDF_BYTES) {
      return { ok: false, error: 'The rendered PDF is too large to attach' };
    }

    return { ok: true, buffer, pageCount: pdfPageCount(buffer) };
  } catch (err) {
    return { ok: false, error: err.message || 'PDF rendering failed' };
  } finally {
    if (lent) {
      if (page) { try { await page.close(); } catch { /* already gone */ } }
    } else if (browser) {
      try { await browser.close(); } catch { /* already gone */ }
    }
  }
}

module.exports = {
  _deps,
  MAX_PDF_BYTES,
  inlineCidImages,
  launchBrowser,
  pdfPageCount,
  renderHtmlToPdf,
  wantsLandscape,
};
