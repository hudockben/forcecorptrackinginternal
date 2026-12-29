/*
 * mathis-neurons.js — the site plan behind the Mathis console (v4).
 * (The file and its global keep their old names, so nothing that loads
 * them changes; nothing a person sees or hears uses them.)
 *
 *   var map = window.MathisNeurons.mount(document.body, options);
 *
 * A construction site plan fills the page behind the conversation, drawn
 * as a set of plans is: line art on white over a faint survey grid. Mathis
 * is the site office ("Everything"): the job trailer in its fenced yard,
 * a green hard hat on its roof, wherever the plan shows it, and the bar's
 * hard hat in a conversation. Documents (a plan table), History (the daily
 * log) and one work area per division THIS LOGIN HOLDS (a field and track,
 * a street being paved, a pit and its benches, a building pad...) sit
 * round it, each on a haul road to the office. Choosing a division (or
 * Documents) narrows the next questions to it. The focus is a selector,
 * never a permission: the server re-reads the login's levels on every
 * request and narrows inside them.
 *
 * What it draws comes only from what the page hands it:
 *   setCatalog(c, o)     the ?catalog=1 answer; one work area per entry of
 *                        c.divisions, none for a field-only login. A division
 *                        not in it is never named. o.unreadable: the read failed.
 *   setThreads(l, o)     the conversation list; o.unreadable: the read failed
 *                        (l, if given, is the list read earlier).
 *   setDocuments(l, o)   the library's documents; null = this login has no
 *                        library; o.unreadable = it has one and the read failed.
 *   setFigures(p, o)     the ?pulse=1 answer; o.unreadable = the read failed.
 *   setFocus(f)          { divisions: [key | {key}], library } from the widget.
 *   setMode(m)           'home' (the empty conversation) | 'talk'.
 *   ask() / done()       a question went out / its answer finished.
 *   figures(digest)      an answer's figures arrived.
 *   openScope()          the "Change" button by the prompt: the sheet on narrow
 *                        screens, the map's own buttons on wide ones.
 *   openSheet() / closeSheet() / relayout() / stats() / destroy()
 *   remeasure()          measure the page again (a greeting moved, not resized),
 *                        coalesced and held while the prompt is typed in.
 *   officeRoom()         on the empty console of a desk: the room the office
 *                        needs between the bar's foot and the greeting's top,
 *                        { min, want, now, held } in CSS px (min: at the
 *                        smallest size it is drawn, want: at this layout's
 *                        own size, now: for the office as it is drawn now,
 *                        where it is; held: true while the prompt is typed
 *                        in, when the plan does not follow the greeting until
 *                        the typing stops); null elsewhere. The page places
 *                        the greeting and sizes the morning card from it.
 *
 * And it calls back:
 *   opts.onLayout()      after each new layout (the page measures again).
 *   opts.beforeMeasure() just before it measures the page to see whether
 *                        anything moved (the typing just stopped, say): the
 *                        page puts the greeting where it now belongs first.
 *
 * The look: slate and asphalt linework (no colour but where it means
 * something); a division's colour only tints what is its own (the turf, a
 * fresh mat, a pit floor, a footprint) and keys its name; the app's green
 * marks Mathis's office and whatever is chosen. A hovered work area shows a
 * flat frame in its colour, a chosen one a 2 px green frame and its road
 * lit in green to the office. No glow, no blur, normal compositing.
 *
 * Sharpness. The scene is drawn at the device's own pixel ratio, up to 2
 * (MAX_PX bounds it on very large screens), every line on whole device
 * pixels (snap()); it never moves. The trucks are drawn at CSS-pixel
 * resolution (FX_SCALE) on whole pixels, shown pixel for pixel where the
 * screen's ratio is a whole multiple of it, and at the screen's own ratio
 * where it is not (125 % and 150 % scaling, most Android phones), on whole
 * device pixels.
 *
 * Frame cost. Nothing static is drawn per frame. The scene is rendered once per
 * layout off screen and handed to an on-screen canvas as ONE finished bitmap
 * (bitmaprenderer; a single drawImage where that is missing). The veil is a
 * static canvas. Only what moves is drawn, on a transparent canvas, clearing
 * only what the last frame touched: a question's trucks, the finish line
 * stepping out of the yard, a chosen area's steady run of trucks, the
 * office pickup while an answer is worked out, and on the empty console a
 * haul truck now and then (three at most, 15 frames a second); with none
 * of those there is no animation frame at all. While someone types the
 * empty console's trucks hold; after a minute with no input everything
 * pauses; with reduced motion nothing moves. The budget is measured on the
 * achieved interval.
 *
 * Everything a colleague typed (titles, names) reaches the screen with
 * textContent, never innerHTML. The interactive parts are real buttons in one
 * roving-tabindex group, each described for screen readers.
 */
(function () {
  'use strict';
  if (window.MathisNeurons) return;

  // ── Tunables ─────────────────────────────────────────────────────────────
  var COLUMN = 760;        // the widget's reading column
  /* With a conversation open, the reading column and GUTTER px either side
   * are kept clear of the map: nothing is drawn there, and the stage lays a
   * white band over that strip (.mn-band), so no picture, halo or signal
   * can ever show through the chat, the change cards, the row by the prompt
   * or the prompt itself, whatever scene is still fading out. */
  var GUTTER = 12;
  // A division's card is not part of the picture (no band under it, not cut
  // with the layer): it keeps the 6 px it always kept from the column, so
  // a work area whose card fitted beside the column still shows one.
  var CARD_GAP = 6;
  // The names over the page (DOM, above the band) are cut off LABEL_GAP px
  // outside the column while a conversation is open. A name or figure line
  // is laid out clear of the gutter too; only one wider than its margin,
  // on the narrowest desks, uses the gutter, never this last 4 px.
  var LABEL_GAP = 4;
  function colEdge(side) { return 'calc(50% ' + (side < 0 ? '-' : '+') + ' ' + (COLUMN / 2 + LABEL_GAP) + 'px)'; }
  var SIDE_MIN = 120;      // narrower side margins cannot hold a work area and its label
  var FPS = 30, FPS_AMBIENT = 15;
  // The empty console's haul trucks: at most this many on the roads at once,
  // at this speed (CSS px a second).
  var AMBIENT_TRUCKS = 3, TRUCK_PX_S = 38;
  // The effects canvas (sparks, signals, rings): the most device pixels per
  // CSS pixel it is drawn at. 1, twice the dark page's 0.5: a moving dot is
  // sharp at it, and at 2 the canvas (6.3 Mpx at 1834x860) doubled the
  // compositing of the home screen's ambient sparks (70 % of a core against
  // 40 % where the page is composited in software). The budget steps it down
  // to 0.5 under load.
  var FX_SCALE = 1;
  // While someone types, the ambient life holds still (signals still run).
  var TYPING_MS = 2500;
  // The scene at the device's own ratio, up to 2x. MAX_PX (device pixels of
  // one scene) lets a 2560x1440 window draw at a full 2x (14.7 Mpx, 59 MB a
  // scene, two kept), so an iMac's or a 5K screen's lines stay sharp; at
  // 8.4e6 a 2240x1150 window drew at 1.81x and 2560x1300 at 1.59x, scaled
  // up and soft. A larger one steps down just enough to stay inside it.
  var DPR_CAP = 2, MAX_PX = 1.5e7;
  var DRIFT_PAD = 4;       // CSS px around the base (it drifted once; it sits still now)
  var VEIL_SCALE = 1;      // the veil only lightens what is under it: CSS pixels are plenty
  var IDLE_MS = 60000;
  var FOCUS_MAX = 3;
  var FOCUS_RUN = 3;       // trucks run in from a chosen work area, then it rests
  var TIPS_MAX = 4;
  var STEP_MIN = 84;       // vertical room a work area, its name and its figure line need
  var RING_MIN = 230;      // the free band a narrow screen needs above the greeting for a ring
  var STALE_MS = 15 * 60 * 1000;
  var BG = '#ffffff';

  /* Division hues. They tint only what is the division's own in its work
   * area, the key by its name, a hovered work area's frame and its trucks;
   * the linework is slate, so the picture is one family. Deep
   * enough to read on white (the dark page's lime, cream and near-white
   * vanished there). The name is always written, so a colour never
   * identifies a division alone. None is purple (the owner, 2026-12-18:
   * accents are green, never purple): Quarry, violet until then, is an
   * earth brown (the app's own Quarry is orange, which Mansio and Fuel
   * already hold here), and Purchase Orders, indigo until then, is cyan. */
  var TINTS = {
    turf: '#16a34a', paving: '#2563eb', kiewit: '#d89b00', mansio: '#ea580c',
    quarry: '#854d0e', dust: '#db2777', trucking: '#0d9488', intercompany: '#65a30d',
    payroll: '#e11d48', scheduler: '#0284c7', executive: '#475569', fuel_admin: '#c2410c',
    purchase_orders: '#0e7490'
  };
  // For a division this map has no colour of its own for: blue, olive, teal,
  // rose (no purple; olive, not a third gold beside Pinetree and Documents).
  var OTHER_TINTS = ['#3b82f6', '#6b7f1a', '#14b8a6', '#f43f5e'];
  var SHORT = {
    turf: 'Turf', paving: 'Paving', kiewit: 'Pinetree', mansio: 'Mansio', quarry: 'Quarry',
    dust: 'Dust', trucking: 'Trucking', intercompany: 'Intercompany', payroll: 'Payroll',
    scheduler: 'Scheduler', executive: 'Executive', fuel_admin: 'Fuel', purchase_orders: 'POs'
  };
  /* Shorter still, on the map alone (n9): for a work area whose name would
   * otherwise lie on the margin's road at the screen's edge ("Intercompany"
   * at 1000-1024 px holding all thirteen divisions). Its card, the chips by
   * the prompt and a screen reader keep the division's name. */
  var TIGHT = { intercompany: 'Interco' };
  // The name a work area's label shows, by how much room it was given.
  function nameOf(m, P) {
    var how = P.label[m.id];
    return how === 'tight' ? TIGHT[m.key] || m.short : how === 'short' ? m.short : m.name;
  }
  // History is drawn like Executive: a slate pad, filled, never hollow.
  // Mathis itself (the site office, "Everything") is the app's green.
  var CORE_TINT = '#15803d', DOCS_TINT = '#b7791f', CHATS_TINT = '#78716c';
  /* The interface's own accent: the app's green, in the shades that read on
   * white (ACCENT 5.0:1 against white, with white text on it 5.0:1). Every
   * focus ring, the card's primary button, the sheet's Done and the Library
   * chip; on the plan it marks Mathis's own office and whatever is chosen. */
  var ACCENT = '#15803d', ACCENT_HOVER = '#166534', ACCENT_SOFT = '#16a34a';
  /* Used only when the catalogue gives no `means`: the server's own words
   * for each level (TIER_WORDS in api/ai/mathis-module.js), so the map never
   * promises more or less than Mathis reads. Sales logins do see purchase-
   * order money, so nothing here says "no dollar figures". */
  var ACCESS = {
    full: 'everything, including job cost and profit, pay rates and labor cost',
    basic: 'the division\'s figures and production \u2014 no pay rates or labor cost',
    sales: 'job names and details \u2014 no contract values, job cost or profit'
  };

  // ── Small helpers ────────────────────────────────────────────────────────
  function hash(s) {
    var h = 2166136261;
    s = String(s);
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function rng(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function rgbOf(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    var n = m ? parseInt(m[1], 16) : 0x64748b;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function mix(a, b, t) { return [0, 1, 2].map(function (i) { return Math.round(a[i] + (b[i] - a[i]) * t); }); }
  function css(rgb, a) { return 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + a + ')'; }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = String(text);
    return e;
  }
  function ago(ts) {
    var d = new Date(ts);
    if (!ts || isNaN(d)) return '';
    var s = (Date.now() - d.getTime()) / 1000;
    if (s < 90) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    if (s < 172800) return 'yesterday';
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  function clock(ts) {
    var d = new Date(ts);
    return isNaN(d) ? '' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function num(v) { return typeof v === 'number' && isFinite(v); }
  function fmt(x) {
    if (!x || !num(x.value)) return '—';
    var s = x.value.toLocaleString('en-US');
    if (num(x.of)) s += '/' + x.of.toLocaleString('en-US');
    if (x.unit === '%') s += '%';
    return s;
  }
  function hit(a, b) { return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom; }
  function area(a, b) {
    var w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return w > 0 && h > 0 ? w * h : 0;
  }
  function box(l, t, w, h) { return { left: l, top: t, right: l + w, bottom: t + h, width: w, height: h }; }
  function grow1(r, d) { return r && box(r.left - d, r.top - d, r.width + d * 2, r.height + d * 2); }

  // ── Styles ───────────────────────────────────────────────────────────────
  var F = 'system-ui,-apple-system,"Segoe UI",sans-serif';
  var CSS = [
    '.mn-stage{position:fixed;inset:0;z-index:0;pointer-events:none;overflow:hidden;opacity:0;transition:opacity .6s ease}',
    '.mn-stage.mn-ready{opacity:1}',
    '.mn-stage.mn-sheet{z-index:15;background:' + BG + '}',
    '.mn-stage canvas{position:absolute;left:0;top:0;display:block}',
    // The column's white band (GUTTER): over every layer of the picture, under
    // the page. Only with a conversation open, never in the sheet (which is
    // the map itself, over the page).
    '.mn-band{position:absolute;top:0;bottom:0;left:50%;width:' + (COLUMN + GUTTER * 2) + 'px;margin-left:-' + (COLUMN / 2 + GUTTER) + 'px;background:' + BG + ';display:none}',
    '.mn-stage.mn-talk:not(.mn-sheet) .mn-band{display:block}',
    // No endless CSS animation anywhere on the map: one makes the compositor
    // redraw the whole screen at every frame, which takes most of a core
    // where it composites in software (a blocklisted GPU, a VM, a remote
    // desktop). The drift and the breathing are set by the map's own loop,
    // on the few frames a second it draws anyway (breathe()).
    '.mn-drifter{position:absolute;left:0;top:0;will-change:transform}',
    '.mn-stage:not(.mn-motion) .mn-drifter{transform:none!important}',
    '.mn-base{transition:opacity .6s ease}',
    // A work area's frame, BELOW the scene (a transparent canvas), so it
    // shows only as a flat band round the opaque drawing, never over a line:
    // a hovered one in its own colour, a chosen one (and the office while an
    // answer is worked out) in the app's green. Square, 1-2 px, no glow.
    '.mn-glow{position:absolute;left:0;top:0;--g:var(--h);',
    'opacity:0;will-change:opacity;transition:opacity .2s,transform .6s cubic-bezier(.2,.7,.2,1)}',
    '.mn-glow>i{position:absolute;left:0;top:0;width:100%;height:100%;box-sizing:border-box;border-radius:3px;opacity:1;',
    'border:1px solid rgba(var(--g),.6);background:rgba(var(--g),.07)}',
    // Chosen: survey brackets at the four corners in green over a pale
    // green wash, never a full ring: the full ring is the keyboard's focus
    // (round 2: two near-identical green boxes).
    '.mn-glow.on>i{border:0;border-radius:0;background:' + [[0, 0], [0, 0, 1], [1, 0], [1, 0, 1], [0, 1], [0, 1, 1], [1, 1], [1, 1, 1]].map(function (q) {
      return 'linear-gradient(' + ACCENT_SOFT + ',' + ACCENT_SOFT + ') ' + (q[0] ? 'right' : 'left') + ' ' + (q[1] ? 'bottom' : 'top') + '/' + (q[2] ? '2px 9px' : '9px 2px') + ' no-repeat';
    }).join(',') + ',rgba(22,163,74,.08)}',
    '.mn-glow.core>i{border:1px dashed ' + ACCENT_SOFT + ';background:rgba(22,163,74,.06)}',
    // ...and round the bar's hard hat in a conversation, a plain keyline.
    // The core's frame never glides: it moves from the office to the bar's
    // hard hat (and back) unseen, and fades in where it lands.
    '.mn-glow.core{transition:opacity .2s}',
    '.mn-glow.core.mn-moving{opacity:0!important;transition:none}',
    '.mn-glow.core:not(.office)>i{border-style:solid;border-radius:5px}',
    // Forced colours: the frame's border stays and its fill goes, so round
    // the bar's mark (whose dot an older page lets vanish) it was an empty box.
    '@media (forced-colors:active){.mn-glow.core:not(.office){display:none!important}}',
    '.mn-glow.hot{opacity:1}',
    '.mn-glow.on{opacity:1}',
    '.mn-glow.core.flare{opacity:.6}',
    '.mn-glow.core.busy{opacity:.8}',
    '.mn-motion .mn-glow.core.busy{opacity:1}',
    // Held, not breathing: a still map, the core at rest.
    '.mn-stage:not(.mn-motion) .mn-glow>i,.mn-glow.core:not(.busy)>i{opacity:1!important}',
    '.mn-glows,.mn-fx{transition:opacity .6s}',
    '.mn-hush .mn-glows,.mn-hush .mn-fx{opacity:0}',
    '.mn-blank .mn-drifter{visibility:hidden}',
    '.mn-layer{position:fixed;inset:0;z-index:5;pointer-events:none;opacity:0;transition:opacity .6s ease}',
    '.mn-layer.mn-ready{opacity:1}',
    '.mn-layer.mn-quiet .mn-node,.mn-layer.mn-quiet .mn-tip,.mn-layer.mn-quiet .mn-sub{visibility:hidden}',
    // "Everything" sits over the column on the empty console; the moment a
    // conversation opens it goes, before the new layout is drawn.
    '.mn-layer.mn-talk:not(.mn-sheet) .mn-node.core{visibility:hidden}',
    // ...and the names, dots and buttons over the page are cut off at the
    // column (and LABEL_GAP either side of it), so none shows over the chat
    // while it glides from the empty console's place to the conversation's
    // (a .6 s move).
    '.mn-layer.mn-talk:not(.mn-sheet){clip-path:polygon(0 0,' + colEdge(-1) + ' 0,' + colEdge(-1) + ' 100%,' + colEdge(1) + ' 100%,' + colEdge(1) + ' 0,100% 0,100% 100%,0 100%)}',
    '.mn-node{position:absolute;left:0;top:0;pointer-events:auto;background:none;border:0;padding:0;margin:0;cursor:pointer;',
    'color:#18202b;font:500 12.5px/1.2 ' + F + ';-webkit-tap-highlight-color:transparent;transition:transform .6s cubic-bezier(.2,.7,.2,1)}',
    '.mn-node:focus{outline:2px solid transparent;outline-offset:2px}',
    '.mn-in{display:flex;flex-direction:column;align-items:center}',
    // A square target over the whole work area or yard (--hitw/--hith), the
    // office's name 5 px under it (CORE_NAME_GAP), clear of the focus ring.
    '.mn-hit{display:block;width:var(--hitw,var(--hit,40px));height:var(--hith,var(--hit,40px));border-radius:4px}',
    '.mn-node.office .mn-label{margin-top:5px}',
    '.mn-node:focus-visible .mn-hit{box-shadow:0 0 0 2px ' + BG + ',0 0 0 4px ' + ACCENT + '}',
    // Dark words on a white chip, so a road passing behind never cuts a letter.
    // Nothing is drawn under a name (the picture keeps KEEP px clear of it);
    // the chip is white all the same, so nothing could ever cross a letter.
    '.mn-label{display:inline-flex;align-items:center;gap:6px;margin-top:1px;padding:2px 8px 3px;border-radius:8px;white-space:nowrap;',
    'background:#fff;letter-spacing:-.005em}',
    // The division's colour as a legend swatch: a small square key.
    '.mn-label i{width:7px;height:7px;border-radius:1.5px;flex:0 0 auto;background:rgb(var(--h));box-shadow:0 0 0 1px rgba(255,255,255,.9),0 0 0 2px rgba(var(--h),.24)}',
    '.mn-label b{width:6px;height:6px;border-radius:50%;flex:0 0 auto;background:#f59e0b;box-shadow:0 0 0 2px rgba(245,158,11,.22)}',
    '.mn-node:hover .mn-label,.mn-node:focus-visible .mn-label{color:#070c14;background:#fff;box-shadow:0 1px 2px rgba(12,24,41,.06),0 0 0 1px rgba(20,34,54,.08)}',
    '.mn-node[aria-pressed=true] .mn-label{color:#070c14;background:rgba(var(--h),.1);box-shadow:inset 0 0 0 1px rgba(var(--h),.7)}',
    '.mn-node.core[aria-pressed=true] .mn-label{background:rgba(255,255,255,.92);box-shadow:inset 0 0 0 1px rgba(21,128,61,.45)}',
    '.mn-line{margin-top:1px;padding:0 6px;border-radius:6px;background:#fff;box-shadow:0 -2px 0 #fff;font:400 11px/1.35 ' + F + ';color:#57534e;',
    'white-space:nowrap;font-variant-numeric:tabular-nums}',
    '.mn-line.mn-two{white-space:pre;text-align:center}',
    '.mn-line:empty{display:none}',
    '.mn-line.warn{color:#b45309}',
    '.mn-node.more .mn-label{background:#fff;box-shadow:inset 0 0 0 1px #d6d3d1;color:#44403c}',
    '.mn-compact .mn-node{font-size:11.5px}',
    '.mn-shake .mn-in{animation:mn-shake .34s}',
    '@keyframes mn-shake{20%{transform:translateX(-4px)}40%{transform:translateX(4px)}60%{transform:translateX(-3px)}80%{transform:translateX(2px)}}',
    '.mn-sub{position:absolute;left:0;top:0;pointer-events:auto;background:#fff;border:1px solid #cfe5d6;border-radius:999px;',
    'color:' + ACCENT + ';font:500 11px/1 ' + F + ';padding:5px 10px;cursor:pointer;white-space:nowrap;transition:transform .6s cubic-bezier(.2,.7,.2,1)}',
    '.mn-sub:hover,.mn-sub:focus-visible{color:' + ACCENT_HOVER + ';border-color:' + ACCENT_SOFT + ';background:#f3faf5;outline:2px solid transparent}',
    '.mn-sub:focus-visible{box-shadow:0 0 0 2px ' + BG + ',0 0 0 4px ' + ACCENT + '}',
    '.mn-tip{position:absolute;left:0;top:0;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;pointer-events:auto;',
    'background:none;border:0;padding:0;cursor:pointer}',
    '@media (pointer:coarse){.mn-tip{pointer-events:none}}',
    '.mn-card{position:fixed;left:0;top:0;z-index:6;width:280px;box-sizing:border-box;background:#fff;border:1px solid #e0e5ec;border-radius:14px;',
    'padding:14px 15px 13px;color:#18202b;font:12px/1.4 ' + F + ';box-shadow:0 1px 2px rgba(12,24,41,.05),0 16px 40px -8px rgba(12,24,41,.18);',
    'opacity:0;visibility:hidden;pointer-events:none;transition:opacity .14s,visibility .14s}',
    '.mn-card.on{opacity:1;visibility:visible;pointer-events:auto}',
    '.mn-card.dock{z-index:17;width:auto;max-width:520px;transform:none!important;left:12px;right:12px;bottom:12px;top:auto;margin:0 auto;overflow:auto;overscroll-behavior:contain}',
    '.mn-card.dock.side{left:auto;right:12px;top:58px;bottom:12px;width:300px;overflow:auto}',
    '.mn-card-h{display:flex;align-items:center;gap:7px;font-weight:600;font-size:13px;color:#070c14}',
    '.mn-card-h i{width:9px;height:9px;border-radius:2px;flex:0 0 auto}',
    '.mn-card-acc{margin-top:3px;font-size:11px;line-height:1.35;color:#626b79}',
    '.mn-figs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-top:10px}',
    '.mn-fig{display:block;text-align:left;background:#f7f9fb;border:1px solid #e8ecf2;border-radius:9px;padding:7px 9px 6px;color:inherit;font:inherit;min-width:0}',
    'button.mn-fig{cursor:pointer}',
    'button.mn-fig:hover,button.mn-fig:focus-visible{border-color:' + ACCENT_SOFT + ';background:#fff;outline:2px solid transparent}',
    'button.mn-fig:focus-visible{box-shadow:0 0 0 2px #fff,0 0 0 4px ' + ACCENT + '}',
    '.mn-fig b{display:block;font:600 17px/1.15 ' + F + ';font-variant-numeric:tabular-nums;color:#070c14}',
    '.mn-fig b small{display:block;margin:1px 0 1px;font-size:10.5px;line-height:1.25;font-weight:500;color:#626b79;white-space:nowrap}',
    '.mn-fig span{display:block;margin-top:2px;font-size:10.5px;line-height:1.25;color:#626b79}',
    '.mn-card-note{margin-top:8px;font-size:11px;color:#626b79}',
    '.mn-card-warn{margin-top:8px;font-size:11px;color:#b45309}',
    '.mn-card-list{list-style:none;margin:8px 0 0;padding:0}',
    '.mn-card-list button{display:flex;width:100%;gap:8px;align-items:center;min-height:30px;padding:4px 2px;background:none;border:0;',
    'border-top:1px solid #eceff4;color:#18202b;font:12px/1.3 ' + F + ';text-align:left;cursor:pointer}',
    '.mn-card-list button:hover,.mn-card-list button:focus-visible{background:#f4f7fa;outline:2px solid transparent}',
    '.mn-card-list button:focus-visible{box-shadow:inset 0 0 0 2px ' + ACCENT + '}',
    '.mn-card-list span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.mn-card-list em{flex:0 0 auto;font-style:normal;color:#626b79;font-size:10.5px}',
    // The card's action: the primary button, one line (an over-long name
    // ends in an ellipsis rather than wrapping), 38 px tall.
    '.mn-card-act{display:block;width:100%;min-height:38px;margin-top:12px;padding:9px 12px;border-radius:10px;background:' + ACCENT + ';border:1px solid ' + ACCENT + ';',
    'color:#fff;font:600 12.5px/1.3 ' + F + ';cursor:pointer;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.mn-card-act:hover{background:' + ACCENT_HOVER + ';border-color:' + ACCENT_HOVER + '}',
    '.mn-card-act:focus-visible{outline:2px solid transparent;box-shadow:0 0 0 2px #fff,0 0 0 4px ' + ACCENT + '}',
    '.mn-card-act[aria-pressed=true]{background:#fff;color:' + ACCENT_HOVER + ';border-color:rgba(22,163,74,.55)}',
    '.mn-card-act[aria-pressed=true]:hover{background:#f3faf5}',
    '.mn-card-act.quiet{background:#fff;color:#18202b;border-color:#e0e5ec;font-weight:500;min-height:34px;margin-top:6px}',
    '.mn-card-act.quiet:hover{background:#f4f7fa;border-color:#ccd5e1}',
    '.mn-card-foot{margin-top:8px;font-size:10.5px;color:#626b79}',
    '.mn-card-foot.warn{color:#b45309}',
    '@media (pointer:coarse){.mn-card-act,.mn-card-act.quiet,.mn-card-list button{min-height:44px}button.mn-fig{min-height:52px}}',
    '.mn-tipcard{position:fixed;left:0;top:0;z-index:6;pointer-events:none;max-width:260px;background:#fff;',
    'border:1px solid #e0e5ec;border-radius:8px;padding:6px 9px;color:#18202b;font:12px/1.35 ' + F + ';box-shadow:0 8px 24px -6px rgba(12,24,41,.16);',
    'opacity:0;visibility:hidden;transition:opacity .12s,visibility .12s}',
    '.mn-tipcard.on{opacity:1;visibility:visible}',
    '.mn-tipcard em{display:block;font-style:normal;color:#626b79;font-size:10.5px;margin-top:1px}',
    '.mn-sr{position:absolute!important;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;margin:-1px;padding:0;border:0}',
    '.mn-sheet-head{position:absolute;left:0;right:0;top:0;display:none;align-items:center;gap:8px;padding:12px 14px;pointer-events:auto;',
    'color:#424b58;font:13px ' + F + ';background:linear-gradient(' + BG + ' 70%,rgba(255,255,255,0))}',
    '.mn-sheet .mn-sheet-head{display:flex}',
    '.mn-sheet-head span{margin-right:auto}',
    '.mn-sheet-head button{background:' + ACCENT + ';border:1px solid ' + ACCENT + ';color:#fff;border-radius:8px;padding:8px 16px;font:500 13px ' + F + ';cursor:pointer;min-height:40px}',
    '.mn-sheet-head button:hover{background:' + ACCENT_HOVER + ';border-color:' + ACCENT_HOVER + '}',
    '.mn-sheet-head button:focus-visible{outline:2px solid transparent;box-shadow:0 0 0 2px ' + BG + ',0 0 0 4px ' + ACCENT + '}',
    '.mn-layer.mn-sheet{z-index:16}',
    /* Too small for a map (a short landscape phone, 400% zoom): a plain list
     * over a white sheet, one row per choice, each row the toggle itself. */
    '.mn-layer.mn-list{pointer-events:auto;overflow:auto;display:flex;flex-direction:column;gap:6px;padding:60px 12px 12px;background:rgba(255,255,255,.97)}',
    '.mn-list .mn-node{position:static;transform:none!important;transition:none;width:100%;flex:0 0 auto}',
    '.mn-list .mn-in{display:flex;flex-direction:row;align-items:center;justify-content:space-between;gap:10px;width:100%;min-height:44px;padding:0 12px;box-sizing:border-box;border:1px solid #e0e5ec;border-radius:10px;background:#fff}',
    '.mn-list .mn-hit{display:none}',
    '.mn-list .mn-label{padding:0;background:none;box-shadow:none}',
    '.mn-list .mn-line{background:none;margin:0;text-align:right;white-space:normal}',
    '.mn-list .mn-node[aria-pressed=true] .mn-in{border-color:rgba(var(--h),.8);background:rgba(var(--h),.08)}',
    '.mn-list .mn-node:focus-visible .mn-in{box-shadow:0 0 0 2px ' + ACCENT + '}',
    '.mn-list .mn-sub,.mn-list .mn-tip{display:none}',
    /* A phone's chooser: tiles, two across (dot and name, the figure under
     * them). The tile whose card is shown carries its colour's edge. */
    '.mn-layer.mn-tiles{pointer-events:auto;overflow:auto;overscroll-behavior:contain;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));',
    'align-content:start;gap:8px;padding:64px 14px 16px;background:#fff}',
    '.mn-tiles .mn-sheet-head{position:fixed}',
    // a phone on its side: the card docked at the right, the tiles left of it
    '.mn-layer.mn-tiles.mn-side{padding-right:326px}',
    '.mn-tiles .mn-node{position:static;transform:none!important;transition:none;min-width:0}',
    '.mn-tiles .mn-in{align-items:flex-start;justify-content:center;width:100%;min-height:50px;padding:8px 11px;box-sizing:border-box;',
    'border:1px solid #e6eaf0;border-radius:12px;background:#fff;text-align:left}',
    '.mn-tiles .mn-hit{display:none}',
    '.mn-tiles .mn-label{max-width:100%;padding:0;margin:0;background:none;box-shadow:none!important;font-size:13px}',
    '.mn-tiles .mn-label span{overflow:hidden;text-overflow:ellipsis}',
    '.mn-tiles .mn-line{max-width:100%;padding:0;margin-top:2px;background:none;overflow:hidden;text-overflow:ellipsis}',
    '.mn-tiles .mn-node:not(.div) .mn-label{padding-left:0}',
    '.mn-tiles .mn-node.mn-docked .mn-in{border-color:rgba(var(--h),.75);box-shadow:inset 0 0 0 1px rgba(var(--h),.75)}',
    '.mn-tiles .mn-node[aria-pressed=true] .mn-in{background:rgba(var(--h),.07);border-color:rgba(var(--h),.6)}',
    '.mn-tiles .mn-node[aria-pressed=true] .mn-label{background:none}',
    '.mn-tiles .mn-node:focus-visible .mn-in{box-shadow:0 0 0 2px #fff,0 0 0 4px ' + ACCENT + '}',
    '.mn-tiles .mn-sub,.mn-tiles .mn-tip{display:none}',
    '@media (forced-colors:active){.mn-node:focus-visible,.mn-sub:focus-visible,.mn-card button:focus-visible,.mn-sheet-head button:focus-visible{outline:2px solid CanvasText}',
    '.mn-node[aria-pressed=true] .mn-label{outline:2px solid Highlight}.mn-label i,.mn-label b{forced-color-adjust:none}}',
    '@media (prefers-reduced-motion:reduce){.mn-node,.mn-sub,.mn-glow,.mn-base,.mn-stage,.mn-layer,.mn-card,.mn-tipcard{transition:none}.mn-shake .mn-in{animation:none}}',
    '@media print{.mn-stage,.mn-layer,.mn-card,.mn-tipcard{display:none!important}}'
  ].join('');

  /* A path as points with cumulative lengths, so a truck can ride it. */
  function pathOf(pts) {
    var lens = [0];
    for (var i = 1; i < pts.length; i++) lens.push(lens[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
    return { pts: pts, lens: lens, total: lens[lens.length - 1] || 1 };
  }
  function joinPaths(list) {
    var pts = [];
    list.forEach(function (p, i) { (i ? p.pts.slice(1) : p.pts).forEach(function (q) { pts.push(q); }); });
    return pathOf(pts);
  }
  function pointAt(path, f) {
    var want = clamp(f, 0, 1) * path.total, lens = path.lens, lo = 0, hi = lens.length - 1;
    while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (lens[mid] < want) lo = mid; else hi = mid; }
    var seg = (lens[hi] - lens[lo]) || 1, t = (want - lens[lo]) / seg;
    var a = path.pts[lo], b = path.pts[hi];
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  }
  // ── Drawing: the site plan ───────────────────────────────────────────────
  /* Every line lands on whole device pixels. DPR is the scene's own ratio
   * (set when a plan is made and when it is drawn); dpx() rounds a width to
   * whole device pixels and snap() puts a line of that width where both its
   * edges fall on pixel boundaries, so a 1 px curb is one crisp row of
   * pixels at 1x and two at 2x, never a grey smear across three. */
  var DPR = 1;
  function dpx(lw) { return Math.max(1, Math.round(lw * DPR)) / DPR; }
  function snap(v, lw) { var o = Math.round(dpx(lw || 1) * DPR) % 2 ? 0.5 : 0; return (Math.round(v * DPR - o) + o) / DPR; }
  function edge(v) { return Math.round(v * DPR) / DPR; }
  var WHITE_RGB = [255, 255, 255];
  /* The linework: warm stone greys, as a site drawing is inked over dirt,
   * asphalt and stone (round 2: the slate blues read clinical). The
   * division colours only tint what is that division's own (a field's turf,
   * a fresh mat, a pit floor, a footprint); the app's green marks Mathis's
   * own office and whatever is chosen. */
  var LINE = [120, 113, 108];        // #78716c curbs, fences, pad edges
  var LINE_DEEP = [68, 64, 60];      // #44403c buildings, the trailer, equipment
  var LINE_FINE = [168, 162, 158];   // #a8a29e lane lines, contours, limits of work
  var LINE_HAIR = [231, 229, 228];   // #e7e5e4 ruled lines, roof seams, gravel
  var ROAD_RGB = [245, 245, 244];    // #f5f5f4 a paved road's surface
  var DIRT = [240, 232, 218];        // an unpaved haul road: packed tan
  var DIRT_EDGE = [196, 181, 159];   // its edge: no curb, a graded shoulder
  var GRAVEL = [250, 249, 247];      // a yard's gravel
  var ASPHALT = [87, 83, 78];        // fresh mat behind the paver
  var GREEN_SOFT = [22, 163, 74];    // #16a34a: a chosen road, the office pickup

  function trace(c, pts, ox, oy) {
    c.beginPath();
    pts.forEach(function (q, i) { if (i) c.lineTo(q.x + (ox || 0), q.y + (oy || 0)); else c.moveTo(q.x + (ox || 0), q.y + (oy || 0)); });
  }
  function ink(c, rgb, lw, dash) {
    c.lineWidth = dpx(lw || 1);
    c.strokeStyle = css(rgb, 1);
    c.setLineDash(dash || []);
    c.stroke();
    c.setLineDash([]);
  }
  /* A rectangle's outline inside its box (l, t, w, h), crisp. */
  function rectLine(c, l, t, w, h, rgb, lw, dash) {
    var q = dpx(lw || 1), a = snap(l + q / 2, lw), b = snap(t + q / 2, lw);
    var r = snap(l + w - q / 2, lw), d = snap(t + h - q / 2, lw);
    c.beginPath(); c.rect(a, b, r - a, d - b);
    ink(c, rgb, lw, dash);
  }
  function fillBox(c, l, t, w, h, rgb) {
    var a = edge(l), b = edge(t);
    c.fillStyle = css(rgb, 1);
    c.fillRect(a, b, edge(l + w) - a, edge(t + h) - b);
  }
  function hline(c, x0, x1, y, rgb, lw, dash) { c.beginPath(); y = snap(y, lw); c.moveTo(edge(x0), y); c.lineTo(edge(x1), y); ink(c, rgb, lw, dash); }
  function vline(c, x, y0, y1, rgb, lw, dash) { c.beginPath(); x = snap(x, lw); c.moveTo(x, edge(y0)); c.lineTo(x, edge(y1)); ink(c, rgb, lw, dash); }
  /* 45° hatching across a box, clipped to it (or to the current path). */
  function hatch(c, l, t, w, h, gap, rgb, lw) {
    c.beginPath();
    for (var k = -h; k < w; k += gap) { c.moveTo(l + k, t + h); c.lineTo(l + k + h, t); }
    c.lineWidth = lw || 1 / DPR; c.strokeStyle = css(rgb, 1); c.stroke();
  }
  /* Gravel: a sparse stipple of single device pixels, the same every time. */
  function stipple(c, l, t, w, h, seed, per, rgb) {
    var R = rng(seed), n = Math.round(w * h / per), d = 1 / DPR;
    c.fillStyle = css(rgb || LINE_HAIR, 1);
    for (var i = 0; i < n; i++) c.fillRect(edge(l + R() * w), edge(t + R() * h), d, d);
  }
  function stadium(c, hx, hy) {
    c.beginPath();
    c.moveTo(-hx + hy, -hy); c.lineTo(hx - hy, -hy);
    c.arc(hx - hy, 0, hy, -Math.PI / 2, Math.PI / 2);
    c.lineTo(-hx + hy, hy);
    c.arc(-hx + hy, 0, hy, Math.PI / 2, Math.PI * 1.5);
    c.closePath();
  }

  /* ── Roads ── A haul road through waypoints: straight legs (a pair not in
   * line is joined square, an L), each bend rounded to a radius of up to
   * `rad`, as a haul road is graded. Kept as points every few px (a truck
   * and the keep-outs follow them) with cumulative lengths. */
  function squareWay(way, hfirst) {
    var out = [way[0]];
    for (var i = 1; i < way.length; i++) {
      var a = out[out.length - 1], b = way[i];
      if (Math.abs(a.x - b.x) > 0.5 && Math.abs(a.y - b.y) > 0.5) out.push(hfirst ? { x: b.x, y: a.y } : { x: a.x, y: b.y });
      out.push({ x: b.x, y: b.y });
    }
    var clean = [out[0]];
    for (i = 1; i < out.length; i++) {
      var p = out[i], q = clean[clean.length - 1];
      if (Math.hypot(p.x - q.x, p.y - q.y) < 0.5) continue;
      if (clean.length >= 2) {
        var o = clean[clean.length - 2];
        var cr = (q.x - o.x) * (p.y - q.y) - (q.y - o.y) * (p.x - q.x), dot = (q.x - o.x) * (p.x - q.x) + (q.y - o.y) * (p.y - q.y);
        if (Math.abs(cr) < 0.01 && dot > 0) { clean[clean.length - 1] = p; continue; }
      }
      clean.push(p);
    }
    return clean;
  }
  function roadPath(c0, rad, step) {
    var pts = [];
    step = step || 5;
    function leg(a, b) {
      var d = Math.hypot(b.x - a.x, b.y - a.y), n = Math.max(1, Math.ceil(d / step));
      for (var j = pts.length ? 1 : 0; j <= n; j++) pts.push({ x: a.x + (b.x - a.x) * j / n, y: a.y + (b.y - a.y) * j / n, w: 1 });
    }
    var cur = c0[0];
    if (c0.length < 2) { pts.push({ x: cur.x, y: cur.y, w: 1 }); return pathOf(pts); }
    for (var i = 1; i < c0.length; i++) {
      var b = c0[i];
      if (i < c0.length - 1) {
        var a = c0[i - 1], n2 = c0[i + 1];
        var d1 = Math.hypot(b.x - a.x, b.y - a.y) || 1, d2 = Math.hypot(n2.x - b.x, n2.y - b.y) || 1;
        var r = Math.min(rad, d1 / 2, d2 / 2);
        var t1 = { x: b.x - (b.x - a.x) / d1 * r, y: b.y - (b.y - a.y) / d1 * r };
        var t2 = { x: b.x + (n2.x - b.x) / d2 * r, y: b.y + (n2.y - b.y) / d2 * r };
        leg(cur, t1);
        for (var k = 1; k <= 8; k++) {
          var t = k / 8, mt = 1 - t;
          pts.push({ x: mt * mt * t1.x + 2 * mt * t * b.x + t * t * t2.x, y: mt * mt * t1.y + 2 * mt * t * b.y + t * t * t2.y, w: 1 });
        }
        cur = t2;
      } else leg(cur, b);
    }
    return pathOf(pts);
  }
  /* The stretch of a path from d0 px after its start to d1 px before its end. */
  function subPts(path, d0, d1) {
    var lo = d0, hi = path.total - d1, out = [];
    if (hi - lo < 2) return out;
    out.push(pointAt(path, lo / path.total));
    for (var i = 0; i < path.pts.length; i++) if (path.lens[i] > lo && path.lens[i] < hi) out.push(path.pts[i]);
    out.push(pointAt(path, hi / path.total));
    return out;
  }
  /* Where a truck on a path is heading at f (radians), whichever way it drives. */
  function heading(path, f, dir) {
    var d = 3 / path.total, a = pointAt(path, f - d * dir), b = pointAt(path, f + d * dir);
    if (Math.hypot(b.x - a.x, b.y - a.y) < 0.01) return 0;
    return Math.atan2(b.y - a.y, b.x - a.x);
  }
  /* Curb to curb (o) and the surface between the curbs (i), in CSS px: odd,
   * so the road's centre sits on a half pixel and its curbs, surface and
   * 1 px centreline all land on whole device pixels at 1x and 2x. */
  function roadW(P) {
    // A desk's margin under 180 px (a window under 1120) takes a phone's
    // narrower road, so its lane beside the names stays clear (planDesk).
    if (P.compact || P.slim) return { o: 9, i: 7, dash: [3, 3] };
    return P.mode === 'talk' ? { o: 11, i: 9, dash: [4, 4] } : { o: 13, i: 11, dash: [5, 4] };
  }
  /* The roads: every curb band first, then every surface, then the
   * centrelines, so where two roads meet their curbs open into one another
   * as a junction does, and a road that ends inside a work area's or the
   * yard's edge cuts its gate through that edge. */
  function drawRoads(c, roads, W) {
    c.lineCap = 'butt'; c.lineJoin = 'round';
    function wo(r) { return r.wide ? W.o + 4 : W.o; }
    function wi(r) { return r.wide ? W.i + 4 : W.i; }
    roads.forEach(function (r) { trace(c, r.path.pts); c.lineWidth = wo(r); c.strokeStyle = css(r.dirt ? DIRT_EDGE : LINE, 1); c.stroke(); });
    roads.forEach(function (r) { trace(c, r.path.pts); c.lineWidth = wi(r); c.strokeStyle = css(r.dirt ? DIRT : ROAD_RGB, 1); c.stroke(); });
    roads.forEach(function (r) {
      if (r.dirt) return;                       // a haul road in the dirt has no centreline
      var s = subPts(r.path, r.cl0 == null ? 4 : r.cl0, r.cl1 == null ? 4 : r.cl1);
      if (s.length < 2) return;
      trace(c, s);
      c.lineWidth = 1; c.strokeStyle = css(LINE_FINE, 1); c.setLineDash(W.dash); c.lineDashOffset = 0; c.stroke(); c.setLineDash([]);
    });
  }

  /* ── The site office ── Mathis itself, "Everything": the job trailer in
   * its fenced yard, in plan, a green hard hat painted on its roof as the
   * mark; parking along the fence, a storage box in the corner. One fixed
   * drawing sized by its width (OFFICE_ASPECT high). The haul roads come in
   * at gates in the fence, either side of the drive aisle. */
  var OFFICE_ASPECT = 0.6;
  // The button's target round the yard, in half widths; its name sits
  // CORE_NAME_GAP px under it, clear of the 4 px focus ring round it.
  // CORE_NAME: that gap and the name's 20 px chip.
  var CORE_HIT_W = 2.16, CORE_HIT_H = 1.42, CORE_NAME_GAP = 5, CORE_NAME = CORE_NAME_GAP + 20;
  /* On a desk's empty console the office sits OFFICE_TOP px under the bar,
   * its name under it, OFFICE_CLEAR px clear of the greeting, never narrower
   * than OFFICE_MIN_BW. officeRoomFor(bw): the room all that takes between
   * the bar's foot and the greeting's top for an office bw wide. planDesk
   * fits the office into the room it finds; the page reads the same numbers
   * (officeRoom()) to leave that room when the morning card makes the
   * greeting taller, so the two never guess apart. */
  var OFFICE_TOP = 14, OFFICE_CLEAR = 40, OFFICE_MIN_BW = 64;
  function officeRoomFor(bw) { return Math.ceil(OFFICE_TOP + CORE_NAME + OFFICE_CLEAR + bw * CORE_HIT_H / 2); }
  // On a phone's faded backdrop: how far over the greeting's heading the
  // office keeps its lowest line, where the room under the bar allows.
  var BACKDROP_CLEAR = 8;
  var AISLE = 0.63;              // the drive aisle, down the yard (fraction of its height)
  /* Where the yard sits for a core position p carrying its width (p.bw), on
   * whole CSS pixels and even sizes (its fence lands on the same device
   * pixels every time), and its button's target round it. A position
   * without bw (the Mathis mark's dot in a conversation) is no office. */
  function coreBox(p) {
    if (!p || !p.bw) return null;
    var w = Math.round(p.bw / 2) * 2, h = Math.round(p.bw * OFFICE_ASPECT / 2) * 2, s = w / 2;
    var cx = Math.round(p.x), cy = Math.round(p.y);
    return { s: s, w: w, h: h, cx: cx, cy: cy, l: cx - s, r: cx + s, t: cy - h / 2, b: cy + h / 2,
      hitW: Math.round(s * CORE_HIT_W), hitH: Math.round(s * CORE_HIT_H) };
  }
  /* The gate a road comes in at: on the yard's left or right fence (`side`,
   * or the one facing `from`), at the drive aisle; nx: the way out. */
  function corePort(cb, from, side) {
    if (side !== 'l' && side !== 'r') side = from.x < cb.cx ? 'l' : 'r';
    return { x: side === 'l' ? cb.l : cb.r, y: cb.t + cb.h * AISLE, nx: side === 'l' ? -1 : 1, ny: 0, side: side };
  }
  /* The drive aisle, gate to gate, in CSS px from the core's position: the
   * way the office's own pickup takes while an answer is being worked out. */
  function coreYard(cb, p) {
    var y = cb.t + cb.h * AISLE - p.y, pts = [];
    for (var x = cb.l + 3; x <= cb.r - 3; x += 4) pts.push({ x: x - p.x, y: y, w: 1 });
    return [pts];
  }
  /* The hard hat, side on, on the bar mark's own 16 x 12 grid (page.css):
   * the dome down to y 8, a 2 px ridge cut down its middle, a clear row,
   * then the brim y 9-11. Drawn at k px per unit, its straight edges on
   * whole device pixels, centred on (x, y). */
  function hardHat(c, x, y, k, rgb) {
    var l = x - 8 * k, t = y - 6 * k;
    function X(u) { return edge(l + u * k); }
    function Y(v) { return edge(t + v * k); }
    c.beginPath();
    c.moveTo(X(3), Y(8));
    c.bezierCurveTo(X(3), Y(4.2), X(5.2), Y(2), X(8), Y(2));
    c.bezierCurveTo(X(10.8), Y(2), X(13), Y(4.2), X(13), Y(8));
    c.closePath();
    c.fillStyle = css(rgb, 1); c.fill();
    c.fillStyle = css(WHITE_RGB, 1); c.fillRect(X(7), Y(2) - 1, X(9) - X(7), Y(8) - Y(2) + 1);
    c.fillStyle = css(rgb, 1); c.fillRect(X(1), Y(9), X(15) - X(1), Y(11) - Y(9));
  }
  /* A pickup or a crew truck parked in plan, nose up (dir -1) or down: the
   * body, the cab's roof, the windscreen, the bed behind; wheel ticks
   * proud of its sides. On whole pixels. */
  function parked(c, cx, top, wd, len, nose) {
    var l = Math.round(cx - wd / 2), t = Math.round(top), cab = Math.round(len * 0.42);
    fillBox(c, l, t, wd, len, WHITE_RGB);
    var ct = nose < 0 ? t + 2 : t + len - 2 - cab, bt = nose < 0 ? t + cab + 3 : t + 2;
    fillBox(c, l + 1, ct, wd - 2, cab, [231, 229, 228]);
    hline(c, l + 1, l + wd - 1, nose < 0 ? ct : ct + cab, LINE_DEEP, 1);
    rectLine(c, l + 2, bt, wd - 4, len - cab - 5, LINE_FINE, 1);
    rectLine(c, l, t, wd, len, LINE_DEEP, 1);
    var wl = Math.max(2, Math.round(len * 0.18));
    [t + 2, t + len - 2 - wl].forEach(function (y) { fillBox(c, l - 1, y, 1, wl, LINE_DEEP); fillBox(c, l + wd, y, 1, wl, LINE_DEEP); });
  }
  function drawOffice(c, cb, hue, small) {
    var l = cb.l, t = cb.t, w = cb.w, h = cb.h;
    var fine = !small && w >= 120;
    // The yard: gravel inside a chain-link fence, its posts square on it.
    fillBox(c, l, t, w, h, GRAVEL);
    if (fine) stipple(c, l + 3, t + 3, w - 6, h - 6, 0x51e, 60, [222, 218, 214]);
    rectLine(c, l, t, w, h, LINE_DEEP, 1);
    var ps = small ? 2 : 3, step = small ? 12 : 16;
    c.fillStyle = css(LINE_DEEP, 1);
    for (var x = l + step / 2; x < l + w - 4; x += step) { c.fillRect(edge(x - ps / 2), edge(t - ps / 2 + 0.5), ps, ps); c.fillRect(edge(x - ps / 2), edge(t + h - ps / 2 - 0.5), ps, ps); }
    for (var y = t + step / 2; y < t + h - 4; y += step) {
      if (Math.abs(y - (t + h * AISLE)) < 12) continue;            // the gates
      c.fillRect(edge(l - ps / 2 + 0.5), edge(y - ps / 2), ps, ps); c.fillRect(edge(l + w - ps / 2 - 0.5), edge(y - ps / 2), ps, ps);
    }
    // The trailer: white, a green band along its roof's edge, the hard hat
    // painted on the roof; the landings at its doors.
    var tl = Math.round(l + w * 0.1), tw = Math.round(w * 0.6), tt = Math.round(t + h * (small ? 0.12 : 0.1)), th = Math.round(h * (small ? 0.42 : 0.36));
    fillBox(c, tl, tt, tw, th, WHITE_RGB);
    var band = Math.max(3, Math.round(th * 0.2));
    fillBox(c, tl, tt, tw, band, hue);
    if (fine) for (var sx = tl + 6; sx < tl + tw - 3; sx += 6) vline(c, sx, tt + band + 1, tt + th - 1, LINE_HAIR, 1);
    [0.2, 0.8].forEach(function (f) {
      var lw = Math.round(Math.max(5, w * 0.06)), lh = Math.round(Math.max(3, h * 0.07)), lx = Math.round(tl + tw * f - lw / 2);
      fillBox(c, lx, tt + th, lw, lh, WHITE_RGB);
      rectLine(c, lx, tt + th - 1, lw, lh + 1, LINE, 1);
    });
    rectLine(c, tl, tt, tw, th, LINE_DEEP, small ? 1 : 1.5);
    var k = small ? clamp(Math.floor((th - band - 4) / 12 * 2) / 2, 0.75, 1.25) : clamp(Math.floor((th - band - 6) / 12 * 4) / 4, 1, 1.75);
    fillBox(c, tl + tw / 2 - 9 * k, tt + band + 1, 18 * k, th - band - 2, WHITE_RGB);
    hardHat(c, Math.round(tl + tw / 2), tt + band + (th - band) / 2 + 0.5, k, hue);
    if (small) return;
    // The storage container off the trailer's end, its corrugations.
    var bl = Math.round(tl + tw + w * 0.06), bt = Math.round(tt + 2), bw = Math.round(l + w - 6 - bl), bh = Math.max(6, Math.round(th * 0.5));
    if (bw >= 10) {
      fillBox(c, bl, bt, bw, bh, WHITE_RGB);
      for (var cx1 = bl + 3; cx1 < bl + bw - 1; cx1 += 3) vline(c, cx1, bt + 1, bt + bh - 1, LINE_HAIR, 1);
      rectLine(c, bl, bt, bw, bh, LINE_DEEP, 1);
    }
    // Crew parking along the bottom fence, nose to it: stalls, two pickups.
    var py0 = Math.round(t + h * 0.74), sw = Math.max(9, Math.round(w * 0.075)), n = Math.min(8, Math.floor((w * 0.86) / sw));
    var x0 = Math.round(l + (w - n * sw) / 2);
    for (var i = 0; i <= n; i++) vline(c, x0 + i * sw, py0, t + h - 2, LINE_FINE, 1);
    if (fine) [1, 2, n - 2].forEach(function (s2) { parked(c, x0 + (s2 + 0.5) * sw, py0 + 2, sw - 4, t + h - 4 - py0 - 2, 1); });
  }

  /* ── Work areas ── each division's own work, drawn small in plan inside a
   * dashed limit-of-work line: a field and its track, a street being
   * paved, a pit and its benches, a building pad. Local units: the work
   * area is w x h around (0, 0), on whole device pixels. */
  function low(c, w, h) {
    fillBox(c, -w / 2, -h / 2, w, h, WHITE_RGB);
    rectLine(c, -w / 2, -h / 2, w, h, LINE_FINE, 1, [4, 2]);
  }
  function capsule(c, l, t, w, h) {
    var r = Math.min(w, h) / 2;
    c.beginPath();
    if (c.roundRect) c.roundRect(l, t, w, h, r); else c.rect(l, t, w, h);
  }
  /* A tree kept, in plan: its canopy a plain circle in pale sage. */
  function conifer(c, x, y, r) {
    c.beginPath(); c.arc(Math.round(x), Math.round(y), r, 0, Math.PI * 2);
    c.fillStyle = css([226, 232, 214], 1); c.fill();
    ink(c, LINE_FINE, 1);
  }
  function stalls(c, x0, x1, y0, y1, gap) {
    for (var x = x0; x <= x1 + 0.1; x += gap) vline(c, x, y0, y1, LINE_FINE, 1);
  }
  /* A tractor-trailer parked in plan, lying along x (nose to the right when
   * dir is 1): the cab with its windscreen, a gap at the fifth wheel, the
   * trailer in the division's tint; wheel ticks proud of its sides where
   * it is big enough to show them. (l, t) its top-left, on whole pixels. */
  function semi(c, l, t, len, wd, hue, dir) {
    l = Math.round(l); t = Math.round(t); len = Math.round(len); wd = Math.round(wd);
    var cab = Math.max(3, Math.round(wd * 1.3)), tr = len - cab - 1;
    var cl = dir > 0 ? l + len - cab : l, tl = dir > 0 ? l : l + cab + 1;
    fillBox(c, tl, t, tr, wd, mix(WHITE_RGB, hue, 0.3)); rectLine(c, tl, t, tr, wd, LINE_DEEP, 1);
    fillBox(c, cl, t, cab, wd, WHITE_RGB); rectLine(c, cl, t, cab, wd, LINE_DEEP, 1);
    if (cab >= 5) vline(c, dir > 0 ? cl + cab - 3 : cl + 2, t + 1, t + wd - 1, LINE_DEEP, 1);
    if (wd >= 6 && tr >= 16) {
      var ax = dir > 0 ? tl + 2 : tl + tr - 6;
      [ax, ax + 4].forEach(function (x) { fillBox(c, x - 0.5, t - 1, 2, 1, LINE_DEEP); fillBox(c, x - 0.5, t + wd, 2, 1, LINE_DEEP); });
    }
  }
  /* Machines in plan, nose to the right, in the division's paint: a dozer
   * (blade ahead), a loader (bucket ahead), an excavator (house, tracks,
   * the boom out to its bucket). (x, y) the machine's middle. */
  function machine(c, kind, x, y, sz, hue) {
    var paint = mix(WHITE_RGB, hue, 0.38), L = Math.round(sz * 1.5), W = Math.round(sz);
    var l = Math.round(x - L / 2), t = Math.round(y - W / 2);
    if (kind === 'excavator') {
      fillBox(c, l, t - 1, L, 2, LINE_DEEP); fillBox(c, l, t + W - 1, L, 2, LINE_DEEP);       // the tracks
      fillBox(c, l + 1, t + 1, L - 3, W - 2, paint); rectLine(c, l + 1, t + 1, L - 3, W - 2, LINE_DEEP, 1);
      var bx = l + L - 2, by = Math.round(y);
      hline(c, bx, bx + Math.round(sz * 0.9), by, LINE_DEEP, 2);
      fillBox(c, bx + Math.round(sz * 0.9), by - 2, 3, 4, LINE_DEEP);
      return;
    }
    fillBox(c, l, t, L, W, paint); rectLine(c, l, t, L, W, LINE_DEEP, 1);
    fillBox(c, l + Math.round(L * 0.25), t + 1, Math.round(L * 0.35), W - 2, WHITE_RGB);
    rectLine(c, l + Math.round(L * 0.25), t + 1, Math.round(L * 0.35), W - 2, LINE_FINE, 1);  // the cab's roof
    if (kind === 'dozer') fillBox(c, l + L + 1, t - 1, 2, W + 2, LINE_DEEP);
    else { rectLine(c, l + L + 1, t, 3, W, LINE_DEEP, 1); }
  }
  /* A chain-link fence round (l, t, w, h): the line, posts square on it. */
  function fence(c, l, t, w, h, step) {
    rectLine(c, l, t, w, h, LINE, 1);
    c.fillStyle = css(LINE, 1);
    for (var x = l + step; x < l + w - 2; x += step) { c.fillRect(edge(x - 1), edge(t - 0.5), 2, 2); c.fillRect(edge(x - 1), edge(t + h - 1.5), 2, 2); }
  }
  var ART = {
    // Turf: an athletic field inside its running track.
    turf: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var ox = w / 2 - 3.5, oy = h / 2 - 3.5, lanes = small ? 2 : 3, lane = small ? 2 : (h >= 44 ? 3 : 2);
      stadium(c, ox, oy); c.fillStyle = css([231, 225, 218], 1); c.fill();
      for (var i = 1; i < lanes; i++) { stadium(c, ox - i * lane, oy - i * lane); ink(c, LINE_HAIR, 1); }
      var ix = ox - lanes * lane, iy = oy - lanes * lane;
      stadium(c, ix, iy); c.fillStyle = css(mix(WHITE_RGB, hue, 0.16), 1); c.fill(); ink(c, LINE, 1);
      stadium(c, ox, oy); ink(c, LINE, 1);
      var fy = Math.floor(iy * 0.72), fx = Math.floor(ix - iy * 0.36);
      fillBox(c, -fx, -fy, fx * 2, fy * 2, mix(WHITE_RGB, hue, 0.34));
      var ez = Math.max(3, Math.round(fx * 0.17));
      fillBox(c, -fx, -fy, ez, fy * 2, mix(WHITE_RGB, hue, 0.46));
      fillBox(c, fx - ez, -fy, ez, fy * 2, mix(WHITE_RGB, hue, 0.46));
      var yl = small ? 4 : 10;
      for (var k = 1; k < yl; k++) vline(c, -fx + ez + (fx * 2 - ez * 2) * k / yl, -fy + 1, fy - 1, WHITE_RGB, k === yl / 2 ? 1 : 1 / DPR);
      rectLine(c, -fx, -fy, fx * 2, fy * 2, mix(hue, LINE_DEEP, 0.35), 1);
    },
    // Paving: a street, its curbs and sidewalks; behind the paver the new
    // mat is down (dark, fresh asphalt), the roller on it; ahead of the
    // paver the old base, the dump truck backed up to its hopper.
    paving: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var rh = Math.round(h * 0.2), x0 = Math.round(-w / 2 + 2), x1 = Math.round(w / 2 - 2);
      fillBox(c, x0, -rh, x1 - x0, rh * 2, ROAD_RGB);
      var mat0 = Math.round(-w * 0.08);
      fillBox(c, mat0, 1, x1 - mat0, rh - 1, ASPHALT);
      if (!small) for (var mx = mat0 + 6; mx < x1 - 2; mx += 9) vline(c, mx, 2, rh - 1, [110, 105, 99], 1);   // roller passes
      hline(c, x0, x1, -rh, LINE, 1); hline(c, x0, x1, rh, LINE, 1);
      var sw = Math.round(h * 0.13);
      hline(c, x0, x1, -rh - sw, LINE_FINE, 1); hline(c, x0, x1, rh + sw, LINE_FINE, 1);
      if (!small) for (var x = x0 + 5; x < x1; x += 7) { vline(c, x, -rh - sw, -rh, LINE_HAIR, 1); vline(c, x, rh, rh + sw, LINE_HAIR, 1); }
      hline(c, x0 + 2, mat0 - 4, 0, LINE_FINE, 1, [4, 3]);
      // the paver: its tractor in the division's paint, the hopper ahead
      // (a trapezoid), the screed behind across the lane
      var pw = small ? 7 : 10, pl = mat0 - pw - 4, pt = 2, ph = rh - 3;
      fillBox(c, pl, pt, pw, ph, mix(WHITE_RGB, hue, 0.35)); rectLine(c, pl, pt, pw, ph, LINE_DEEP, 1);
      c.beginPath(); c.moveTo(edge(pl) + 0.5, edge(pt) + 0.5); c.lineTo(edge(pl - 5) + 0.5, edge(pt - 1) + 0.5); c.lineTo(edge(pl - 5) + 0.5, edge(pt + ph + 1) - 0.5); c.lineTo(edge(pl) + 0.5, edge(pt + ph) - 0.5);
      c.fillStyle = css(WHITE_RGB, 1); c.fill(); ink(c, LINE_DEEP, 1);
      fillBox(c, pl + pw, pt - 1, 3, ph + 2, LINE_DEEP);
      // the roller on the mat: its frame between two drums, drum ticks
      if (!small) {
        var rl = Math.round(w * 0.2), rt = 3, rw = 8, rhh = rh - 5;
        fillBox(c, rl, rt, rw, rhh, mix(WHITE_RGB, hue, 0.35)); rectLine(c, rl, rt, rw, rhh, LINE_DEEP, 1);
        [rl - 4, rl + rw + 1].forEach(function (dx) {
          fillBox(c, dx, rt - 1, 3, rhh + 2, WHITE_RGB); rectLine(c, dx, rt - 1, 3, rhh + 2, LINE_DEEP, 1);
        });
        // the dump truck backed to the hopper, on the old lane
        semi(c, pl - 5 - 1 - 20, 2, 20, Math.min(6, ph), hue, -1);
      }
    },
    // Dust control: an unpaved haul road, the water truck on it, its spray
    // fanned out behind and the wetted stretch it leaves.
    dust: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var pts = [], rw = Math.round(h * 0.17), ph0 = R() * 6.28;
      for (var x = -w / 2 + 2; x <= w / 2 - 2; x += 2) pts.push({ x: x, y: Math.sin(x / w * Math.PI * 1.3 + ph0) * h * 0.13 });
      var path = pathOf(pts);
      c.lineCap = 'butt'; c.lineJoin = 'round';
      trace(c, pts); c.lineWidth = rw * 2; c.strokeStyle = css(DIRT, 1); c.stroke();
      var wet = subPts(path, path.total * 0.08, path.total * 0.5);
      trace(c, wet); c.lineWidth = rw * 2 - 2; c.strokeStyle = css(mix(WHITE_RGB, hue, 0.15), 1); c.stroke();
      [-1, 1].forEach(function (s) {
        var e = pts.map(function (q, i) {
          var a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)], dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1;
          return { x: q.x - dy / l * rw * s, y: q.y + dx / l * rw * s };
        });
        trace(c, e); ink(c, LINE_FINE, 1, [3, 2]);
      });
      // the truck at the head of the wet stretch, heading on along the road
      var f = 0.5, at = pointAt(path, f), ang = heading(path, f, 1);
      c.save(); c.translate(at.x, at.y); c.rotate(ang);
      var tl = small ? 10 : 14, tw = small ? 5 : 6.5;
      // the spray: arcs of drops fanned out behind the spray bar
      if (!small) {
        c.fillStyle = css(mix(hue, WHITE_RGB, 0.25), 1);
        for (var j = 1; j <= 3; j++) {
          var d = tl / 2 + 2 + j * 2.6, spread = tw / 2 + j * 1.6;
          for (var yy = -spread; yy <= spread + 0.01; yy += 2.2) c.fillRect(-d - 0.6, yy - 0.6, 1.2, 1.2);
        }
      }
      c.beginPath(); c.rect(-tl / 2, -tw / 2, tl * 0.72, tw); c.fillStyle = css(WHITE_RGB, 1); c.fill(); ink(c, LINE_DEEP, 1);
      c.beginPath(); c.moveTo(-tl / 2 + tl * 0.24, -tw / 2); c.lineTo(-tl / 2 + tl * 0.24, tw / 2); c.moveTo(-tl / 2 + tl * 0.48, -tw / 2); c.lineTo(-tl / 2 + tl * 0.48, tw / 2); ink(c, LINE_FINE, 1 / DPR);
      c.fillStyle = css(LINE_DEEP, 1); c.fillRect(-tl / 2 + tl * 0.76, -tw / 2 + 0.5, tl * 0.24, tw - 1);
      c.restore();
    },
    // Quarry: the pit's benches, straight-cut and stepping in (top of the
    // cut ticked), the floor deepest in colour, a straight haul ramp down
    // into it; stockpiles beside it, each a plain circle hachured on its
    // downhill side.
    quarry: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var cx = Math.round(-w * 0.1), cy = 0, rx = w * 0.36, ry = h * 0.4;
      var shape = [[-1, -0.35], [-0.55, -1], [0.35, -0.92], [1, -0.3], [0.82, 0.62], [0.1, 1], [-0.78, 0.8]];
      var lv = small ? [1, 0.62, 0.3] : [1, 0.76, 0.52, 0.28];
      function ring(sc, k) {
        c.beginPath();
        shape.forEach(function (q, i) {
          var x = Math.round(cx + w * 0.03 * k + q[0] * rx * sc) + 0.5, y = Math.round(cy + h * 0.02 * k + q[1] * ry * sc) + 0.5;
          if (i) c.lineTo(x, y); else c.moveTo(x, y);
        });
        c.closePath();
      }
      lv.forEach(function (sc, i) {
        var k = i / (lv.length - 1);
        ring(sc, k);
        c.fillStyle = css(mix(WHITE_RGB, hue, 0.06 + k * 0.2), 1); c.fill();
        c.lineJoin = 'miter'; ink(c, i === 0 ? LINE : LINE_FINE, 1);
      });
      // the top of the cut: short ticks off each straight rim, down the slope
      if (!small) {
        c.beginPath();
        shape.forEach(function (q, i) {
          var n2 = shape[(i + 1) % shape.length];
          var ax = cx + q[0] * rx, ay = cy + q[1] * ry, bx = cx + n2[0] * rx, by = cy + n2[1] * ry;
          var len = Math.hypot(bx - ax, by - ay), ux = (bx - ax) / len, uy = (by - ay) / len, nxx = cx - (ax + bx) / 2, nyy = cy - (ay + by) / 2, nl = Math.hypot(nxx, nyy) || 1;
          for (var d = 3; d < len - 2; d += 4) { var px = ax + ux * d, py = ay + uy * d; c.moveTo(px, py); c.lineTo(px + nxx / nl * 3, py + nyy / nl * 3); }
        });
        ink(c, LINE_FINE, 1);
      }
      // the haul ramp: straight in from the rim on the stockpile side, down
      // across the benches to the floor
      var ry0 = snap(cy + h * 0.06, 1), r0 = { x: w / 2 - 3, y: ry0 }, r1 = { x: cx + w * 0.06, y: ry0 };
      c.lineCap = 'butt';
      trace(c, [r0, r1]); c.lineWidth = small ? 4 : 5; c.strokeStyle = css(DIRT_EDGE, 1); c.stroke();
      trace(c, [r0, r1]); c.lineWidth = small ? 2 : 3; c.strokeStyle = css(DIRT, 1); c.stroke();
      // stockpiles
      [[w * 0.38, -h * 0.22, h * 0.15], [w * 0.38, h * 0.3, h * 0.11]].forEach(function (p3, i) {
        if (small && i) return;
        var x = Math.round(p3[0]), y = Math.round(p3[1]), r = Math.max(2.5, p3[2]);
        c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2);
        c.fillStyle = css(mix(WHITE_RGB, hue, 0.12), 1); c.fill(); ink(c, LINE, 1);
        if (!small) {
          c.beginPath();
          for (var a2 = 0.15; a2 < 1.4; a2 += 0.4) { c.moveTo(x + Math.cos(a2) * r * 0.45, y + Math.sin(a2) * r * 0.45); c.lineTo(x + Math.cos(a2) * r, y + Math.sin(a2) * r); }
          ink(c, LINE_FINE, 1);
        }
      });
    },
    // Kiewit Pinetree: a graded building pad, the footprint hatched, its
    // parking, pines kept along the edge.
    kiewit: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var l = -w / 2 + 4, t = -h / 2 + 4, pw = w - 8, ph = h - 8;
      fillBox(c, l, t, pw, ph, mix(WHITE_RGB, hue, 0.05)); rectLine(c, l, t, pw, ph, LINE_FINE, 1);
      var bw = Math.round(w * 0.4), bh = Math.round(h * 0.5), bl = l + 4, bt = t + 4;
      fillBox(c, bl, bt, bw, bh, mix(WHITE_RGB, hue, 0.24));
      c.save(); c.beginPath(); c.rect(bl, bt, bw, bh); c.clip(); hatch(c, bl, bt, bw, bh, 3, mix(hue, WHITE_RGB, 0.25)); c.restore();
      rectLine(c, bl, bt, bw, bh, LINE_DEEP, 1.25);
      var sx0 = bl + bw + 6, sd = Math.round(h * 0.2);
      if (!small) stalls(c, sx0, l + pw - 4, t, t + sd, 5);
      hline(c, sx0, l + pw - 1, t + sd, LINE_FINE, 1);
      var trees = small ? 2 : 4;
      for (var i = 0; i < trees; i++) conifer(c, sx0 + 3 + i * ((l + pw - 8 - sx0) / Math.max(1, trees - 1)), h / 2 - 9 - (i % 2) * 3, small ? 3 : 4);
      fillBox(c, bl + bw / 2 - 3, bt + bh, 6, t + ph - bt - bh, ROAD_RGB);
      vline(c, bl + bw / 2 - 3, bt + bh, t + ph, LINE_FINE, 1); vline(c, bl + bw / 2 + 3, bt + bh, t + ph, LINE_FINE, 1);
    },
    // Kiewit Mansio: a pad with an L-shaped footprint and its detention
    // basin: straight banks chamfered at the corners, slope ticks down to
    // its floor, riprap at the outlet, the outlet pipe out to the ditch.
    mansio: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var l = -w / 2 + 4, t = -h / 2 + 4, pw = w - 8, ph = h - 8;
      fillBox(c, l, t, pw, ph, mix(WHITE_RGB, hue, 0.04)); rectLine(c, l, t, pw, ph, LINE_FINE, 1);
      var x0 = Math.round(l + 4) + 0.5, y0 = Math.round(t + 4) + 0.5, a = Math.round(w * 0.44), b = Math.round(h * 0.28), cw = Math.round(w * 0.22), chh = Math.round(h * 0.6);
      function L() { c.beginPath(); c.moveTo(x0, y0); c.lineTo(x0 + a, y0); c.lineTo(x0 + a, y0 + b); c.lineTo(x0 + cw, y0 + b); c.lineTo(x0 + cw, y0 + chh); c.lineTo(x0, y0 + chh); c.closePath(); }
      L(); c.fillStyle = css(mix(WHITE_RGB, hue, 0.22), 1); c.fill();
      c.save(); L(); c.clip(); hatch(c, x0, y0, a, chh, 3, mix(hue, WHITE_RGB, 0.3)); c.restore();
      L(); c.lineJoin = 'miter'; ink(c, LINE_DEEP, 1.25);
      // the basin, top of bank (bl..br, bt..bb) and its floor inside
      var br = Math.round(l + pw - 3), bl = Math.round(br - w * 0.36), bt = Math.round(t + ph * 0.36), bb = Math.round(t + ph - 3);
      var ins = small ? 3 : 5, ch = small ? 2 : 4;
      function oct(L0, T0, R0, B0, k) {
        c.beginPath();
        c.moveTo(L0 + k + 0.5, T0 + 0.5); c.lineTo(R0 - k + 0.5, T0 + 0.5); c.lineTo(R0 + 0.5, T0 + k + 0.5); c.lineTo(R0 + 0.5, B0 - k + 0.5);
        c.lineTo(R0 - k + 0.5, B0 + 0.5); c.lineTo(L0 + k + 0.5, B0 + 0.5); c.lineTo(L0 + 0.5, B0 - k + 0.5); c.lineTo(L0 + 0.5, T0 + k + 0.5); c.closePath();
      }
      oct(bl, bt, br, bb, ch); c.fillStyle = css(WHITE_RGB, 1); c.fill(); c.lineJoin = 'miter'; ink(c, LINE, 1);
      oct(bl + ins, bt + ins, br - ins, bb - ins, Math.max(1, ch - 2)); c.fillStyle = css([236, 233, 228], 1); c.fill(); ink(c, LINE_FINE, 1);
      if (!small) {
        // slope ticks, top of bank down toward the floor
        for (var x = bl + 6; x < br - 5; x += 4) { vline(c, x, bt + 1, bt + (x % 8 < 4 ? ins : ins - 2), LINE_FINE, 1); vline(c, x, bb - (x % 8 < 4 ? ins : ins - 2), bb, LINE_FINE, 1); }
        for (var y = bt + 6; y < bb - 5; y += 4) { hline(c, bl + 1, bl + (y % 8 < 4 ? ins : ins - 2), y, LINE_FINE, 1); hline(c, br - (y % 8 < 4 ? ins : ins - 2), br, y, LINE_FINE, 1); }
        // the outlet pipe out under the bank to the pad's edge, its headwall and riprap
        var oy = Math.round((bt + bb) / 2);
        hline(c, br - ins, l + pw - 1, oy, LINE_DEEP, 1);
        fillBox(c, br - ins - 1, oy - 2, 2, 5, LINE_DEEP);
        stipple(c, br - ins - 6, oy - 3, 5, 7, 0x2a7, 4, LINE);
      }
    },
    // Trucking: a gravel yard; tractor-trailers parked in pull-through
    // stalls (lying along the yard, nose out); the truck scale and its
    // house in the yard's other end where there is room. Laid out by parts
    // of the yard that never overlap.
    trucking: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var l = Math.round(-w / 2 + 3), t = Math.round(-h / 2 + 3), yw = w - 6, yh = h - 6;
      fillBox(c, l, t, yw, yh, GRAVEL);
      if (!small) stipple(c, l, t, yw, yh, 0x7a11, 40, [222, 218, 214]);
      var roomy = !small && w >= 70;
      var sl = roomy ? Math.round(l + yw * 0.36) : l + 2, sr = l + yw - 2;
      var tw = small || h < 40 ? 4 : 6, gap = tw + (small ? 2 : 3);
      var rows = Math.max(1, Math.min(4, Math.floor((yh - 3) / gap)));
      var top = Math.round(t + (yh - rows * gap) / 2) + 1;
      for (var i = 0; i <= rows; i++) hline(c, sl, sr, top + i * gap - 1, LINE_FINE, 1);
      for (i = 0; i < rows; i++) {
        if (rows > 2 && i === 1) continue;                    // one stall empty
        semi(c, sl + 2, top + i * gap + Math.floor((gap - 1 - tw) / 2), Math.min(sr - sl - 4, tw * 8), tw, hue, 1);
      }
      if (!roomy) return;
      // the scale: a deck across the yard's other end, its house beside it
      var dl = l + 3, dw = Math.round(sl - l - 8), dh = 7, dt = Math.round(t + yh * 0.58);
      fillBox(c, dl, dt, dw, dh, WHITE_RGB); rectLine(c, dl, dt, dw, dh, LINE, 1);
      for (var q = 1; q < 4; q++) vline(c, dl + Math.round(dw * q / 4), dt + 1, dt + dh - 1, LINE_FINE, 1);
      fillBox(c, dl + 2, dt - 9, 8, 6, WHITE_RGB); rectLine(c, dl + 2, dt - 9, 8, 6, LINE_DEEP, 1);
    },
    // Executive: the main office, its courtyard and entry, staff parking.
    executive: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var bl = -w / 2 + 5, bt = -h / 2 + 5, bw = Math.round(w * 0.46), bh = h - 10;
      fillBox(c, bl, bt, bw, bh, mix(WHITE_RGB, hue, 0.12));
      rectLine(c, bl + bw * 0.3, bt + bh * 0.28, bw * 0.4, bh * 0.44, LINE_FINE, 1);
      rectLine(c, bl, bt, bw, bh, LINE_DEEP, 1.25);
      fillBox(c, bl + bw, bt + bh / 2 - 3, 3, 6, LINE_FINE);
      var x0 = bl + bw + 8, x1 = w / 2 - 4, gap = 5;
      stalls(c, x0, x1, -h / 2 + 4, -h / 2 + 4 + h * 0.26, gap);
      stalls(c, x0, x1, h / 2 - 4 - h * 0.26, h / 2 - 4, gap);
      hline(c, x0, x1, -h / 2 + 4 + h * 0.26, LINE_FINE, 1); hline(c, x0, x1, h / 2 - 4 - h * 0.26, LINE_FINE, 1);
    },
    // Fuel: the canopy over two pump islands; the tank in its containment berm.
    fuel_admin: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var cl = -w / 2 + 5, ct = -h / 2 + 5, cw = Math.round(w * 0.5), chh = h - 10;
      fillBox(c, cl, ct, cw, chh, [246, 247, 249]);
      rectLine(c, cl, ct, cw, chh, LINE_FINE, 1, [3, 2]);
      [0.33, 0.67].forEach(function (f) {
        var il = Math.round(cl + cw * 0.2), iw = Math.round(cw * 0.6), it = Math.round(ct + chh * f - 2);
        fillBox(c, il, it, iw, 4, WHITE_RGB); rectLine(c, il, it, iw, 4, LINE_DEEP, 1);
        fillBox(c, il + Math.round(iw * 0.3) - 1, it + 1, 2, 2, LINE_DEEP); fillBox(c, il + Math.round(iw * 0.7) - 1, it + 1, 2, 2, LINE_DEEP);
      });
      var bl = Math.round(w * 0.1), bt = -h / 2 + 6, bw = Math.round(w * 0.32), bh = h - 12;
      rectLine(c, bl, bt, bw, bh, LINE, 1); rectLine(c, bl + 2, bt + 2, bw - 4, bh - 4, LINE_FINE, 1);
      // the tank in its bund, lying flat: square-ended in plan (a rounded
      // capsule read as a pill), its heads ticked, the fill point on top
      var tl = bl + 4, tw = Math.max(4, bw - 8), tt = -4, th = 8;
      fillBox(c, tl, tt, tw, th, mix(WHITE_RGB, hue, 0.26)); rectLine(c, tl, tt, tw, th, LINE_DEEP, 1);
      if (tw >= 10) { vline(c, tl + 2, tt + 1, tt + th - 1, LINE, 1); vline(c, tl + tw - 3, tt + 1, tt + th - 1, LINE, 1); }
      fillBox(c, Math.round(tl + tw / 2) - 1, tt + 3, 2, 2, LINE_DEEP);
    },
    // Purchase orders: the laydown yard where what was bought is set down:
    // a shipping container, a pipe rack, pallets of material set down where
    // they came off the truck, a forklift among them.
    purchase_orders: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var l = Math.round(-w / 2 + 3), t = Math.round(-h / 2 + 3), yw = w - 6, yh = h - 6;
      fillBox(c, l, t, yw, yh, GRAVEL);
      if (!small) stipple(c, l, t, yw, yh, 0x90d, 45, [222, 218, 214]);
      // the container along the top
      var bl = l + 3, bt = t + 3, bw = Math.round(yw * 0.46), bh = small ? 5 : 8;
      fillBox(c, bl, bt, bw, bh, mix(WHITE_RGB, hue, 0.3));
      for (var x2 = bl + 3; x2 < bl + bw - 1; x2 += 3) vline(c, x2, bt + 1, bt + bh - 1, mix(hue, WHITE_RGB, 0.45), 1);
      rectLine(c, bl, bt, bw, bh, LINE_DEEP, 1);
      // the pipe rack: lengths of pipe on their sleepers
      var py = Math.round(t + yh * 0.62), pl = l + 3, pr = Math.round(pl + yw * 0.5);
      for (var j = 0; j < (small ? 2 : 4); j++) hline(c, pl, pr, py + j * 2, LINE_DEEP, 1);
      vline(c, pl + 3, py - 2, py + 8, LINE, 1); vline(c, pr - 3, py - 2, py + 8, LINE, 1);
      if (small) return;
      // pallets of material, a stack set down where it came off the truck:
      // timber decks, slatted
      var px0 = Math.round(l + yw * 0.6), py0 = Math.round(t + yh * 0.12);
      [[0, 0, 8, 7], [9, 0, 7, 7], [0, 8, 8, 6], [9, 9, 9, 7], [19, 2, 6, 8]].forEach(function (q) {
        var x = px0 + q[0], y = py0 + q[1];
        if (x + q[2] > l + yw - 2) return;
        fillBox(c, x, y, q[2], q[3], [236, 224, 202]);
        for (var k2 = 2; k2 < q[3] - 1; k2 += 2) hline(c, x + 1, x + q[2] - 1, y + k2, [196, 181, 159], 1);
        rectLine(c, x, y, q[2], q[3], LINE, 1);
      });
      // the forklift, its forks out toward a pallet
      var fx = Math.round(l + yw * 0.6), fy = Math.round(t + yh * 0.72);
      fillBox(c, fx, fy, 6, 5, mix(WHITE_RGB, hue, 0.4)); rectLine(c, fx, fy, 6, 5, LINE_DEEP, 1);
      hline(c, fx + 6, fx + 10, fy + 1, LINE_DEEP, 1); hline(c, fx + 6, fx + 10, fy + 3, LINE_DEEP, 1);
    },
    // Intercompany: two yards, each its own fence, joined by a road with a
    // gate across it: work passed from one company to the other.
    intercompany: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var t = Math.round(-h / 2 + 4), yh = h - 8, yw = Math.round(w * 0.32);
      var a = Math.round(-w / 2 + 4), b = Math.round(w / 2 - 4 - yw);
      [a, b].forEach(function (x, i) {
        fillBox(c, x, t, yw, yh, i ? mix(WHITE_RGB, hue, 0.12) : GRAVEL);
        fence(c, x, t, yw, yh, small ? 6 : 8);
        var sh = Math.round(yh * 0.34);
        fillBox(c, x + 3, t + 3, Math.round(yw * 0.5), sh, WHITE_RGB); rectLine(c, x + 3, t + 3, Math.round(yw * 0.5), sh, LINE_DEEP, 1);
      });
      var ry = Math.round(h * 0.12), rw = small ? 4 : 6;
      fillBox(c, a + yw, ry - rw / 2, b - a - yw, rw, ROAD_RGB);
      hline(c, a + yw, b, ry - rw / 2, LINE, 1); hline(c, a + yw, b, ry + rw / 2, LINE, 1);
      // the gate: a swing gate half across the road, its post
      var gx = Math.round((a + yw + b) / 2);
      fillBox(c, gx - 1, ry - rw / 2 - 2, 2, 2, LINE_DEEP);
      vline(c, gx, ry - rw / 2, ry + rw / 2 - 1, LINE_DEEP, 2);
    },
    // Payroll: the crew's way in: a gate house by the entry road, its boom
    // across the lane, crew parking with the day's trucks in it.
    payroll: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var l = Math.round(-w / 2 + 3), t = Math.round(-h / 2 + 3), yw = w - 6, yh = h - 6;
      var rw = small ? 6 : 9, ry = Math.round(t + yh * 0.28);
      fillBox(c, l, ry, yw, rw, ROAD_RGB); hline(c, l, l + yw, ry, LINE, 1); hline(c, l, l + yw, ry + rw, LINE, 1);
      var gl = Math.round(l + yw * 0.18), gw = small ? 5 : 8;
      fillBox(c, gl, t + 1, gw, ry - t - 2, mix(WHITE_RGB, hue, 0.3)); rectLine(c, gl, t + 1, gw, ry - t - 2, LINE_DEEP, 1);
      hline(c, gl + gw, gl + gw + rw + 4, ry + Math.round(rw / 2), LINE_DEEP, 2);         // the boom
      // crew parking under the road: stalls, nose to the road
      var pt = ry + rw + 3, pb = t + yh - 1, sw = small ? 5 : 7, x0 = Math.round(l + yw * 0.1), x1 = Math.round(l + yw * 0.94);
      stalls(c, x0, x1, pt, pb, sw);
      if (!small && pb - pt >= 10) for (var i = 0; x0 + (i + 1) * sw <= x1; i++) if ((i * 7 + 3) % 5 < 3) parked(c, x0 + (i + 0.5) * sw, pt + 1, sw - 3, pb - pt - 2, -1);
    },
    // Scheduler: the morning line-up: the machines set out in a row on
    // the staging ground, ready to be sent to their jobs.
    scheduler: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var l = Math.round(-w / 2 + 3), t = Math.round(-h / 2 + 3), yw = w - 6, yh = h - 6;
      fillBox(c, l, t, yw, yh, GRAVEL);
      var sz = small ? 4 : clamp(Math.round(h * 0.16), 5, 9), kinds = ['excavator', 'dozer', 'loader', 'dozer', 'excavator'];
      var step = sz * 1.5 + sz * 1.2 + 4, n = clamp(Math.floor((yw - 4) / step), 1, 5), rows = !small && yh >= sz * 4 ? 2 : 1;
      for (var r = 0; r < rows; r++) {
        var y = Math.round(t + yh * (rows === 1 ? 0.5 : r ? 0.72 : 0.28));
        hline(c, l + 2, l + yw - 2, y + Math.round(sz / 2) + 2, LINE_HAIR, 1);
        for (var i = 0; i < n; i++) machine(c, kinds[(i + r * 2) % kinds.length], l + 3 + step * i + sz * 0.75, y, sz, hue);
      }
    },
    // Any other division: a graded pad, its ridge and falls drawn, a
    // building's footprint staked out on it (dashed: still to be built).
    pad: function (c, w, h, hue, R, small) {
      low(c, w, h);
      var l = Math.round(-w / 2 + 6), t = Math.round(-h / 2 + 6), pw = w - 12, ph = h - 12;
      fillBox(c, l, t, pw, ph, mix(WHITE_RGB, hue, 0.08));
      rectLine(c, l, t, pw, ph, LINE, 1);
      hline(c, l + 2, l + pw - 2, Math.round(t + ph * 0.3), LINE_FINE, 1, [2, 2]);
      var fl = Math.round(l + pw * 0.45), fw = Math.round(pw * 0.42), ft = Math.round(t + ph * 0.46), fh = Math.round(ph * 0.42);
      rectLine(c, fl, ft, fw, fh, LINE_DEEP, 1, [3, 2]);
      if (!small) {
        // the falls: short arrows off the ridge, down to the edges
        [l + pw * 0.15, l + pw * 0.3].forEach(function (x) {
          x = Math.round(x);
          vline(c, x, t + ph * 0.3 + 2, t + ph - 4, LINE_FINE, 1);
          fillBox(c, x - 1, t + ph - 5, 3, 1, LINE_FINE);
        });
      }
    },
    // Documents: the plan table, a stack of drawings, one rolled set.
    docs: function (c, w, h, hue, R, small) {
      var sw = Math.round(w * 0.74), sh = Math.round(h * 0.74), l = -sw / 2 - 3, t = -sh / 2 + 1;
      [[6, -6], [3, -3]].forEach(function (o) { fillBox(c, l + o[0], t + o[1], sw, sh, WHITE_RGB); rectLine(c, l + o[0], t + o[1], sw, sh, LINE_FINE, 1); });
      fillBox(c, l, t, sw, sh, WHITE_RGB); rectLine(c, l, t, sw, sh, LINE, 1);
      rectLine(c, l + 2, t + 2, sw - 4, sh - 4, LINE_HAIR, 1);
      var tb = Math.round(sw * 0.22);
      fillBox(c, l + sw - 2 - tb, t + 2, tb, sh - 4, mix(WHITE_RGB, hue, 0.2));
      vline(c, l + sw - 2 - tb, t + 2, t + sh - 2, LINE_FINE, 1);
      if (!small) for (var i = 1; i < 4; i++) hline(c, l + sw - tb, l + sw - 4, t + sh - 3 - i * 4, mix(hue, WHITE_RGB, 0.35), 1 / DPR);
      // the drawing on it: a footprint, a road, a north arrow
      var dl = l + 6, dt = t + 6, dw = sw - tb - 12, dh = sh - 12;
      rectLine(c, dl + dw * 0.08, dt + dh * 0.12, dw * 0.38, dh * 0.42, LINE_FINE, 1);
      c.beginPath(); c.moveTo(dl, dt + dh * 0.82); c.quadraticCurveTo(dl + dw * 0.6, dt + dh * 0.82, dl + dw * 0.9, dt + dh * 0.2);
      c.moveTo(dl, dt + dh * 0.98); c.quadraticCurveTo(dl + dw * 0.68, dt + dh * 0.98, dl + dw, dt + dh * 0.34);
      ink(c, LINE_FINE, 1);
      if (!small) { c.beginPath(); c.moveTo(dl + dw * 0.75, dt + dh * 0.62); c.lineTo(dl + dw * 0.75, dt + dh * 0.38); c.lineTo(dl + dw * 0.71, dt + dh * 0.48); ink(c, LINE_FINE, 1 / DPR); }
      // a rolled set across the near corner
      if (!small) {
        var rl = l - 4, rt = t + sh - 3, rw = Math.round(sw * 0.56);
        capsule(c, rl, rt, rw, 5); c.fillStyle = css(WHITE_RGB, 1); c.fill(); ink(c, LINE, 1);
        c.beginPath(); c.ellipse(rl + rw - 2.5, rt + 2.5, 1.4, 2.5, 0, 0, Math.PI * 2); ink(c, LINE_FINE, 1 / DPR);
      }
    },
    // History: the daily log, open: ruled pages, a dated entry, its ribbon.
    chats: function (c, w, h, hue, R, small) {
      var bw = Math.round(w * 0.82 / 2) * 2, bh = Math.round(h * 0.84), l = -bw / 2, t = -bh / 2;
      fillBox(c, l - 2, t - 2, bw + 4, bh + 4, mix(WHITE_RGB, hue, 0.3)); rectLine(c, l - 2, t - 2, bw + 4, bh + 4, LINE, 1);
      fillBox(c, l, t, bw, bh, WHITE_RGB);
      fillBox(c, -3, t, 6, bh, [245, 243, 240]);
      var gap = small ? 3 : 4;
      for (var y = t + gap * 2; y < t + bh - 2; y += gap) { hline(c, l + 3, -4, y, LINE_HAIR, 1 / DPR); hline(c, 4, l + bw - 3, y, LINE_HAIR, 1 / DPR); }
      if (!small) {
        fillBox(c, l + 3, t + 2, bw * 0.16, 3, mix(hue, WHITE_RGB, 0.2));
        var R2 = rng(0x10c);
        for (var yy = t + gap * 3; yy < t + bh - gap; yy += gap) {
          var a = l + 3 + (yy === t + gap * 3 ? 0 : 3), b = a + (bw / 2 - 10) * (0.45 + R2() * 0.5);
          if (yy < t + bh * 0.8) hline(c, a, b, yy - 1, LINE_FINE, 1 / DPR);
          if (yy < t + bh * 0.5) hline(c, 7, 7 + (bw / 2 - 12) * (0.4 + R2() * 0.5), yy - 1, LINE_FINE, 1 / DPR);
        }
      }
      rectLine(c, l, t, bw / 2, bh, LINE_FINE, 1); rectLine(c, 0, t, bw / 2, bh, LINE_FINE, 1);
      vline(c, 0, t, t + bh, LINE, 1);
      fillBox(c, 4, t + bh - 1, 2, 5, mix(hue, LINE_DEEP, 0.2));
    }
  };
  /* A work area drawn for node n at p (p.pw x p.ph, its middle on a whole
   * pixel): its division's drawing, any other division a staked pad. */
  function drawPad(c, n, p, small) {
    var X = edge(Math.round(p.x)), Y = edge(Math.round(p.y));
    var art = n.kind === 'docs' ? ART.docs : n.kind === 'chats' ? ART.chats : (ART[n.key] || ART.pad);
    c.save(); c.translate(X, Y);
    art(c, p.pw, p.ph, n.hue, rng(hash(n.id) ^ 0x51ab), small);
    c.restore();
  }
  /* The newest drawings and log pages, laid flat beside their table and
   * book, in plan: a drawing sheet lying on the ground (its title block
   * down the right edge, a footprint on it, its shadow edge below and
   * right), and a foreman's clipboard (a tan board, its clip, a ruled log
   * page). No box drawn round either (round 2: four outlined boxes in a
   * grid read as app icons). */
  function drawTip(c, kind, x, y, hue) {
    var X = edge(Math.round(x)), Y = edge(Math.round(y));
    c.save(); c.translate(X, Y);
    if (kind === 'docs') {
      fillBox(c, -6, -4, 12, 9, WHITE_RGB);
      fillBox(c, 3, -4, 3, 9, mix(WHITE_RGB, hue, 0.3));
      hline(c, -6, 6, -4, LINE_HAIR, 1); vline(c, -6, -4, 5, LINE_HAIR, 1);
      hline(c, -6, 7, 5, LINE_FINE, 1); vline(c, 6, -4, 6, LINE_FINE, 1);
      rectLine(c, -4, -2, 5, 4, LINE_FINE, 1);
    } else {
      fillBox(c, -5, -6, 10, 12, [226, 214, 191]);
      fillBox(c, -4, -3, 8, 8, WHITE_RGB);
      hline(c, -3, 3, -1, LINE_HAIR, 1); hline(c, -3, 3, 1, LINE_HAIR, 1); hline(c, -3, 2, 3, LINE_HAIR, 1);
      fillBox(c, -2, -7, 4, 3, LINE_DEEP);
    }
    c.restore();
  }
  /* A truck in plan for the effects canvas: the bed in its colour, the cab
   * ahead in slate, outlined; crisp, no halo. len x wd CSS px. Square to a
   * road (nearly always) it is drawn on whole pixels, so nothing about it
   * is soft; only on a bend is it turned. */
  function truck(c, rgb, x, y, ang, len, wd, a, k) {
    if (a <= 0.004) return;
    c.globalAlpha = a;
    k = k || 1;
    var cab = Math.max(2, Math.round(len * 0.27)), bed = mix(WHITE_RGB, rgb, 0.55), dx = Math.cos(ang), dy = Math.sin(ang);
    var axis = Math.abs(dx) > 0.999 || Math.abs(dy) > 0.999;
    if (axis) {
      dx = Math.round(dx); dy = Math.round(dy);
      // a box from u0..u1 along the way and v0..v1 across it, on whole
      // pixels of the canvas (k of them to a CSS pixel)
      var px = function (v) { return Math.round(v * k) / k; };
      var box = function (u0, u1, v0, v1) {
        var xs = [x + u0 * dx - v0 * dy, x + u1 * dx - v1 * dy], ys = [y + u0 * dy + v0 * dx, y + u1 * dy + v1 * dx];
        var l = px(Math.min(xs[0], xs[1])), r = px(Math.max(xs[0], xs[1])), t = px(Math.min(ys[0], ys[1])), b = px(Math.max(ys[0], ys[1]));
        return { l: l, t: t, w: r - l, h: b - t };
      };
      var B = box(-len / 2, len / 2 - cab - 1, -wd / 2, wd / 2), C = box(len / 2 - cab, len / 2, -wd / 2, wd / 2);
      // its outline a whole number of canvas pixels wide (one at 1x)
      var lw = Math.max(1, Math.round(k)) / k;
      c.fillStyle = css(bed, 1); c.fillRect(B.l, B.t, B.w, B.h);
      c.lineWidth = lw; c.strokeStyle = css(LINE_DEEP, 1); c.strokeRect(B.l + lw / 2, B.t + lw / 2, B.w - lw, B.h - lw);
      c.fillStyle = css(LINE_DEEP, 1); c.fillRect(C.l, C.t, C.w, C.h);
      return;
    }
    c.save(); c.translate(x, y); c.rotate(ang);
    c.beginPath(); c.rect(-len / 2 + 0.5, -wd / 2 + 0.5, len - cab - 2, wd - 1);
    c.fillStyle = css(bed, 1); c.fill();
    c.lineWidth = 1; c.strokeStyle = css(LINE_DEEP, 1); c.stroke();
    c.fillStyle = css(LINE_DEEP, 1); c.fillRect(len / 2 - cab, -wd / 2, cab, wd);
    c.restore();
  }

  /* A division the map has no short name for: its name, or where that is
   * longer than 14 characters, its first words to 13 and an ellipsis
   * (round 2: cut at 14 mid-word with nothing to say so). */
  function shortName(s) {
    if (s.length <= 14) return s;
    var cut = s.slice(0, 13), sp = cut.lastIndexOf(' ');
    return (sp >= 5 ? cut.slice(0, sp) : cut).replace(/[\s,.&\/-]+$/, '') + '\u2026';
  }
  /* A figure line in two, at the space that leaves the longer half
   * shortest ("300 loads" / "this week"); null for one word. */
  function splitLine(s) {
    var words = String(s).split(' '), best = null;
    for (var i = 1; i < words.length; i++) {
      var a = words.slice(0, i).join(' '), b = words.slice(i).join(' '), m = Math.max(textW(a, 11, 400), textW(b, 11, 400));
      if (!best || m < best.m) best = { m: m, a: a, b: b };
    }
    return best && [best.a, best.b];
  }
  var measureCtx = null, measured = Object.create(null), nMeasured = 0;
  function textW(s, px, weight) {
    // the same few words are measured over and over while a plan is laid out
    var font = (weight || 500) + ' ' + px + 'px ' + F, k = font + '\u0001' + s;
    if (k in measured) return measured[k];
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = font;
    if (++nMeasured > 600) { measured = Object.create(null); nMeasured = 1; }
    return (measured[k] = measureCtx.measureText(String(s)).width);
  }

  // ── Mount ────────────────────────────────────────────────────────────────
  function mount(host, opts) {
    opts = opts || {};
    host = host || document.body;
    var doc = document;
    if (!doc.getElementById('mn-style')) {
      var st = el('style'); st.id = 'mn-style'; st.textContent = CSS; doc.head.appendChild(st);
    }

    // Background parts: a stacking context of its own, behind the page.
    var stage = el('div', 'mn-stage');
    stage.setAttribute('aria-hidden', 'true');
    var drifter = el('div', 'mn-drifter');
    var veil = el('canvas', 'mn-veil'), veilCtx = veil.getContext('2d');
    // A narrowed question's roads, drawn again in green over the veil: at the
    // device's ratio, only as big as those roads (round 2: the whole veil at
    // the device's ratio was composited again on every truck frame).
    var litCv = el('canvas', 'mn-lit'), litCtx = litCv.getContext('2d');
    var glows = el('div', 'mn-glows');
    var fx = el('canvas', 'mn-fx'), fxCtx = fx.getContext('2d');
    var band = el('div', 'mn-band');
    // The halos under the scene, the scene (transparent), the veil, the
    // signals, and over them all the column's band.
    stage.appendChild(glows); stage.appendChild(drifter); stage.appendChild(veil); stage.appendChild(litCv); stage.appendChild(fx); stage.appendChild(band);

    // Interactive parts.
    var layer = el('div', 'mn-layer');
    layer.setAttribute('role', 'group');
    layer.setAttribute('aria-label', 'Mathis map: choose what your questions are about');
    var sheetHead = el('div', 'mn-sheet-head');
    sheetHead.appendChild(el('span', '', 'Ask Mathis about…'));
    var sheetDone = el('button', '', 'Done');
    sheetDone.type = 'button';
    sheetHead.appendChild(sheetDone);
    var card = el('div', 'mn-card');
    var tipCard = el('div', 'mn-tipcard');
    tipCard.setAttribute('aria-hidden', 'true');
    var descBox = el('div');           // descriptions: read through aria-describedby only
    descBox.hidden = true;
    var live = el('div', 'mn-sr');
    live.setAttribute('aria-live', 'polite');
    host.insertBefore(stage, host.firstChild);
    host.appendChild(layer);
    host.appendChild(card);
    host.appendChild(tipCard);
    host.appendChild(descBox);
    host.appendChild(live);
    var own = [stage, layer, card, tipCard, descBox, live];

    var reducedQ = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    var coarseQ = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
    var S = {
      w: 0, h: 0, dpr: 1, fxDpr: 1, mode: opts.mode === 'talk' ? 'talk' : 'home', sheet: false, plan: null,
      catalog: null, catalogSet: false, catalogError: false,
      threads: [], threadsSet: false, threadsError: false,
      docs: null, docsPending: false, docsError: false,
      pulse: null, pulseAt: 0, pulseError: false, pulseNone: false,
      focus: { divisions: [], library: false },
      nodes: [], byId: Object.create(null), core: null, nodeSig: '',
      pulses: [], sparks: [], rings: [], dirty: [],
      hover: null, pinned: null, cardNode: null, docked: null,
      busy: false, busyTimer: 0, coreFlare: 0, lastAsk: -1e9,
      lastInput: performance.now(), running: false, raf: 0, lastFrame: 0, intervals: [],
      frameCap: 1000 / FPS, dprCap: DPR_CAP, fxCap: FX_SCALE, noAmbient: false, budgetAt: 0, typingAt: -1e9,
      reduced: Boolean(reducedQ && reducedQ.matches), ready: false, destroyed: false,
      scenes: {}, base: null, fading: [], driftAt: -1e9, rebuilds: 0, renders: 0, frames: [], lastPtr: '', lastPtrAt: 0
    };
    var canFocus = opts.canFocus !== false;
    function touchy() { return S.lastPtr === 'touch' && performance.now() - S.lastPtrAt < 1200; }

    // ── Node set ── built from what the page handed over, and nothing else.
    function nodeSet() {
      var list = [];
      list.push({ id: 'core', kind: 'core', name: 'Everything', short: 'Everything', tint: CORE_TINT });
      var c = S.catalog;
      var hasDivs = c && !c.fieldOnly && Array.isArray(c.divisions);
      // The Documents slot is held from the moment the catalogue says this
      // login may have a library, so the library's answer moves nothing.
      if (S.docs || S.docsPending) list.push({ id: 'docs', kind: 'docs', name: 'Documents', short: 'Docs', tint: DOCS_TINT });
      list.push({ id: 'chats', kind: 'chats', name: 'History', short: 'History', tint: CHATS_TINT });
      if (hasDivs) {
        var other = 0;
        c.divisions.forEach(function (d) {
          if (!d || typeof d.division !== 'string' || !/^[a-z_]{2,32}$/.test(d.division)) return;
          var key = d.division;
          list.push({
            id: 'div:' + key, kind: 'div', key: key,
            name: String(d.name || key).slice(0, 60), short: SHORT[key] || shortName(String(d.name || key)),
            level: d.level || null, means: d.means ? String(d.means) : '', narrows: d.narrows !== false,
            tint: TINTS[key] || OTHER_TINTS[(other++) % OTHER_TINTS.length]
          });
        });
      }
      list.push({ id: 'more', kind: 'more', name: 'More', short: 'More', tint: CORE_TINT });
      list.forEach(function (n) {
        n.hue = rgbOf(n.tint);
        // A work area's own colour: its tint and its trucks' beds.
        n.body = n.hue;
        n.rest = n.hue;
        if (n.kind === 'chats') n.wash = [241, 239, 236];
      });
      return list;
    }
    // Focus a click gave (not the keyboard's): it does not hold a card open.
    function byPointer(e) {
      e = e || doc.activeElement;
      try { if (e && e.matches) return !e.matches(':focus-visible'); } catch (x) {}
      return performance.now() - S.lastPtrAt < 800;
    }
    function focusable(n) { return canFocus && ((n.kind === 'div' && n.narrows) || n.kind === 'docs'); }

    // ── DOM: buttons, glows, descriptions ──
    function buildButtons() {
      Array.prototype.slice.call(layer.querySelectorAll('.mn-node,.mn-tip,.mn-sub')).forEach(function (e) { e.remove(); });
      glows.textContent = '';
      descBox.textContent = '';
      S.nodes.forEach(function (n, i) {
        var g = el('div', 'mn-glow' + (n.kind === 'core' ? ' core' : ''));
        g.style.setProperty('--rest', n.rest.join(','));
        g.style.setProperty('--h', n.hue.join(','));
        g.appendChild(el('i'));
        n.breathV = null;
        glows.appendChild(g);
        n.glowEl = g;

        var b = el('button', 'mn-node ' + n.kind);
        b.type = 'button';
        b.tabIndex = -1;
        b.style.setProperty('--h', n.hue.join(','));
        var inner = el('span', 'mn-in');
        inner.appendChild(el('span', 'mn-hit'));
        var lab = el('span', 'mn-label');
        if (n.kind === 'div') lab.appendChild(el('i'));
        var name = el('span', '', n.name);          // a name: text, never markup
        lab.appendChild(name);
        inner.appendChild(lab);
        var line = el('span', 'mn-line');
        inner.appendChild(line);
        b.appendChild(inner);
        var desc = el('span');
        desc.id = 'mn-d-' + n.id.replace(/[^a-z0-9_-]/gi, '-');
        descBox.appendChild(desc);
        b.setAttribute('aria-describedby', desc.id);
        if (focusable(n) || (n.kind === 'core' && canFocus)) b.setAttribute('aria-pressed', 'false');
        b.addEventListener('pointerdown', function (e) { S.lastPtr = e.pointerType; S.lastPtrAt = performance.now(); });
        b.addEventListener('click', function () { activate(n); });
        b.addEventListener('pointermove', function (e) { if (e.pointerType !== 'touch' && S.hover !== n && !S.sheet) showCard(n, 'hover'); });
        b.addEventListener('pointerleave', function (e) { if (e.pointerType !== 'touch') hideCardSoon(); });
        b.addEventListener('focus', function () {
          S.keyId = n.id;
          // A click focuses the button too; only keyboard focus holds the card open.
          if (S.sheet && S.plan && S.plan.list) return;
          if (S.sheet) dockCard(n); else if (!touchy() && !byPointer()) showCard(n, 'focus');
        });
        b.addEventListener('blur', function () { if (!S.sheet) hideCardSoon(); });
        layer.appendChild(b);
        n.el = b; n.labelEl = lab; n.nameEl = name; n.lineEl = line; n.descEl = desc; n.innerEl = inner;
        n.subEl = null;
        if (n.kind === 'docs' && typeof opts.onOpenLibrary === 'function') {
          var sub = el('button', 'mn-sub', 'Library ›');
          sub.type = 'button';
          sub.tabIndex = -1;
          sub.setAttribute('aria-label', 'Open the Library');
          sub.addEventListener('click', function () { if (S.sheet) closeSheet(); opts.onOpenLibrary(); });
          layer.appendChild(sub);
          n.subEl = sub;
        }
      });
      layer.appendChild(sheetHead);       // last in tab order: after the work areas
      rovingReset();
    }
    function focusables() {
      var out = [];
      S.nodes.forEach(function (n) {
        if (n.el && n.shown && !n.el.hidden) out.push(n.el);
        if (n.subEl && n.shown && !n.subEl.hidden) out.push(n.subEl);
      });
      return out;
    }
    function rovingReset() {
      var f = focusables();
      var keep = f.filter(function (b) { return b.tabIndex === 0; })[0];
      var want = keep || (S.keyId && S.byId[S.keyId] && S.byId[S.keyId].el) || f[0];
      if (f.indexOf(want) < 0) want = f[0];
      f.forEach(function (b) { b.tabIndex = b === want ? 0 : -1; });
      S.nodes.forEach(function (n) { if (n.el && f.indexOf(n.el) < 0) n.el.tabIndex = -1; });
    }
    function centreOf(e) {
      var n = S.nodes.filter(function (m) { return m.el === e || m.subEl === e; })[0];
      if (!n) return null;
      if (e === n.subEl || (S.plan && S.plan.tiles)) { var r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
      return { x: n.x, y: n.y };
    }
    /* Arrows move to the nearest work area in that direction (columns, rings
     * and lists alike); Home and End to the first and last. */
    layer.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (S.sheet) { e.preventDefault(); closeSheet(); return; }
        // A card shown by keyboard focus or hover goes too, not only a pinned
        // one: what focus opens can be dismissed without moving the focus.
        if (S.pinned || card.classList.contains('on')) { S.pinned = null; hideCard(); }
        return;
      }
      if (e.key === 'Tab' && S.sheet) { trapTab(e); return; }
      var f = focusables(), i = f.indexOf(doc.activeElement);
      if (i < 0) return;
      var j = -1;
      if (e.key === 'Home') j = 0;
      else if (e.key === 'End') j = f.length - 1;
      else if (/^Arrow/.test(e.key)) {
        var c = centreOf(f[i]), dir = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
        var best = 1e9;
        if (S.plan && S.plan.list) j = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? (i + 1) % f.length : (i - 1 + f.length) % f.length;
        else f.forEach(function (b, k) {
          if (k === i) return;
          var q = centreOf(b);
          if (!q || !c) return;
          var dx = q.x - c.x, dy = q.y - c.y;
          var along = dx * dir[0] + dy * dir[1], across = Math.abs(dx * dir[1] - dy * dir[0]);
          if (along <= 4) return;
          // Inside the arrow's 45° cone first; off-axis neighbours only when none is.
          var score = along + across * 2.2 + (across > along ? 1000 : 0);
          if (score < best) { best = score; j = k; }
        });
        if (j < 0) j = i;
      }
      if (j < 0) return;
      e.preventDefault();
      f[i].tabIndex = -1; f[j].tabIndex = 0; f[j].focus();
    });
    function tabbables() {
      var list = [];
      focusables().forEach(function (b) { if (b.tabIndex === 0) list.push(b); });
      if (card.classList.contains('on')) Array.prototype.forEach.call(card.querySelectorAll('button'), function (b) { list.push(b); });
      list.push(sheetDone);
      return list;
    }
    function trapTab(e) {
      var t = tabbables(), i = t.indexOf(doc.activeElement);
      e.preventDefault();
      var j = i < 0 ? 0 : (i + (e.shiftKey ? -1 : 1) + t.length) % t.length;
      t[j].focus();
    }
    card.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { if (S.sheet) { e.preventDefault(); closeSheet(); } else { S.pinned = null; hideCard(); } }
      else if (e.key === 'Tab' && S.sheet) trapTab(e);
    });
    // (Done is inside the layer, whose own listener holds Tab in the sheet:
    // one of its own as well moved the focus twice a press, round 6.)
    // A wheel over a work area in a margin still scrolls the conversation.
    layer.addEventListener('wheel', function (e) {
      var s = opts.scroller && opts.scroller();
      if (s && !S.sheet) s.scrollTop += e.deltaY;
    }, { passive: true });

    function buildTips() {
      Array.prototype.slice.call(layer.querySelectorAll('.mn-tip')).forEach(function (e) { e.remove(); });
      S.nodes.forEach(function (n) {
        (n.tips || []).forEach(function (t) {
          var b = el('button', 'mn-tip');
          b.type = 'button';
          b.tabIndex = -1;                       // pointer shortcuts: the card lists the same items as buttons
          b.setAttribute('aria-hidden', 'true');
          b.addEventListener('pointermove', function (e) { if (e.pointerType === 'touch' || t.hot) return; t.hot = true; showTip(n, t); });
          b.addEventListener('pointerleave', function () { t.hot = false; hideTip(); });
          b.addEventListener('click', function (e) { e.stopPropagation(); openItem(n, t.item); });
          layer.appendChild(b);
          t.el = b;
        });
      });
    }
    function openItem(n, item) {
      if (S.sheet) closeSheet();
      hideCard(); hideTip();
      if (n.kind === 'chats' && typeof opts.onOpenThread === 'function') opts.onOpenThread(item.id);
      else if (n.kind === 'docs' && typeof opts.onOpenDocument === 'function') opts.onOpenDocument(item.id);
      else if (n.kind === 'docs' && typeof opts.onOpenLibrary === 'function') opts.onOpenLibrary();
    }

    // ── What a click does ──
    // Mouse and keyboard: a click or Enter acts (focus, History, Everything).
    // Touch: the first tap only shows the card, whose buttons act — looking at
    // a division's figures must not change what the next question is about.
    function activate(n) {
      S.lastInput = performance.now();
      if (n.kind === 'more') { openSheet(null); return; }
      if (S.sheet && S.plan && S.plan.list) {
        // The list is the chooser: a row is the toggle, no card.
        if (n.kind === 'chats') { closeSheet(); if (typeof opts.onOpenHistory === 'function') opts.onOpenHistory(); return; }
        if (n.kind === 'core') { if (canFocus) setFocus({ divisions: [], library: false }, true); return; }
        if (focusable(n)) toggle(n);
        return;
      }
      if (touchy() || S.sheet) {
        if (S.sheet) { dockCard(n); return; }
        if ((S.plan && S.plan.compact) || !showCard(n, 'tap')) openSheet(n);
        return;
      }
      if (n.kind === 'chats') { if (typeof opts.onOpenHistory === 'function') opts.onOpenHistory(); return; }
      if (n.kind === 'core') { if (canFocus) setFocus({ divisions: [], library: false }, true); refreshCard(); return; }
      if (!focusable(n)) { showCard(n, 'focus'); return; }
      toggle(n);
    }
    function toggle(n) {
      var f = { divisions: S.focus.divisions.slice(), library: S.focus.library };
      if (n.kind === 'docs') f.library = !f.library;
      else {
        var at = f.divisions.indexOf(n.key);
        if (at >= 0) f.divisions.splice(at, 1);
        else if (f.divisions.length >= FOCUS_MAX) { refuse(n); return false; }
        else f.divisions.push(n.key);
      }
      setFocus(f, true);
      refreshCard();
      return true;
    }
    // A fourth division is refused, not swapped for the oldest: nothing the
    // user chose disappears without them doing it.
    function refuse(n) {
      S.refused = n.id;
      live.textContent = 'Up to ' + FOCUS_MAX + ' divisions at a time. Clear one first.';
      if (n.el && !S.reduced) { n.el.classList.remove('mn-shake'); void n.el.offsetWidth; n.el.classList.add('mn-shake'); }
      refreshCard();
    }

    function setFocus(f, fromMap) {
      var keys = Object.create(null);
      S.nodes.forEach(function (n) { if (n.kind === 'div' && focusable(n)) keys[n.key] = n; });
      var divs = (f && Array.isArray(f.divisions) ? f.divisions : []).filter(function (k, i, a) {
        return typeof k === 'string' && keys[k] !== undefined && a.indexOf(k) === i;   // only work areas this login has
      }).slice(0, FOCUS_MAX);
      var before = JSON.stringify(S.focus);
      S.focus = { divisions: divs, library: Boolean(f && f.library) && Boolean(S.byId.docs) && canFocus };
      S.nodes.forEach(function (n) {
        if (n.el && n.el.hasAttribute('aria-pressed')) n.el.setAttribute('aria-pressed', String(n.kind === 'core' ? !anyFocus() : isFocused(n)));
        if (n.glowEl) n.glowEl.classList.toggle('on', isFocused(n));
      });
      glows.classList.toggle('mn-focusing', anyFocus());
      refreshDescriptions();
      if (before !== JSON.stringify(S.focus)) { if (S.plan) renderVeil(S.plan); S.flowAt = 0; S.flowLeft = anyFocus() ? FOCUS_RUN : 0; }
      var names = divs.map(function (k) { return keys[k].name; });
      if (S.focus.library) names.unshift('your documents');
      if (fromMap) {
        S.refused = null;
        live.textContent = names.length ? 'Mathis will ask only about ' + names.join(', ') + '.' : 'Mathis will ask about everything you can see.';
        if (typeof opts.onFocus === 'function') {
          try {
            opts.onFocus({ divisions: divs.map(function (k) { return { key: k, name: keys[k].name, short: keys[k].short, color: keys[k].tint }; }), library: S.focus.library });
          } catch (e) {}
        }
      }
      kick();
    }
    function anyFocus() { return S.focus.divisions.length > 0 || S.focus.library; }
    function isFocused(n) {
      return n.kind === 'docs' ? S.focus.library : n.kind === 'div' ? S.focus.divisions.indexOf(n.key) >= 0 : false;
    }

    // ── Figures ──
    function figuresFor(n) {
      var p = S.pulse;
      if (!p || !Array.isArray(p.divisions) || n.kind !== 'div') return null;
      for (var i = 0; i < p.divisions.length; i++) if (p.divisions[i] && p.divisions[i].division === n.key) return p.divisions[i];
      return null;
    }
    function figuresFresh() { return S.pulse && Date.now() - S.pulseAt < STALE_MS; }
    // While a plan is laid out, each marker's line is read once (the
    // search for a phone's seating reads it thousands of times).
    var lineMemo = null;
    function restingLine(n) {
      if (lineMemo) { var k = n.id + '\u0001' + n.kind; return lineMemo[k] || (lineMemo[k] = lineOf(n)); }
      return lineOf(n);
    }
    function lineOf(n) {
      if (n.kind === 'docs') {
        if (S.docsError) return { t: 'could not read', warn: true };
        return S.docs ? { t: S.docs.length + (S.docs.length === 1 ? ' document' : ' documents') } : { t: '' };
      }
      if (n.kind === 'chats') {
        if (S.threadsError) return { t: 'could not read', warn: true };
        return S.threadsSet ? { t: S.threads.length + (S.threads.length === 1 ? ' conversation' : ' conversations') } : { t: '' };
      }
      if (n.kind === 'core') return S.catalogError ? { t: 'divisions unavailable', warn: true } : { t: '' };
      if (n.kind === 'more') return { t: '' };
      if (!figuresFresh()) return { t: '' };
      var f = figuresFor(n);
      if (!f) return { t: '' };
      var x = (f.figures || [])[0];
      if (x && num(x.value)) return { t: fmt(x) + ' ' + lowerFirst(x.short || x.label || '') };
      if (f.unreadable && f.unreadable.length) return { t: 'could not read', warn: true };
      return { t: '' };
    }
    // "Over budget" reads as "over budget" after a number; "POs" stays "POs".
    function lowerFirst(v) { v = String(v); return /^[A-Z]{2}/.test(v) ? v : v.charAt(0).toLowerCase() + v.slice(1); }
    function attentionOf(n) {
      var f = figuresFresh() && figuresFor(n);
      if (!f) return [];
      return (Array.isArray(f.attention) ? f.attention : []).map(String).slice(0, 3);
    }
    function accessLine(n) {
      if (n.means) return 'Your access: ' + n.means;
      return n.level ? 'Your access: ' + (ACCESS[n.level] || n.level) : '';
    }
    // The server gives the newest entry as a day (last.on, YYYY-MM-DD: no
    // dataset records a time of day), counted against the office day the
    // figures were read on (pulse.today; the browser's own day if absent).
    // A time (last.at) is still read as one. A day it cannot read: no line.
    function dayOf(d) {
      return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    }
    function onDay(on) {
      var ISO = /^\d{4}-\d{2}-\d{2}$/;
      if (typeof on !== 'string' || !ISO.test(on)) return '';
      var at = new Date(on + 'T12:00:00Z');
      if (isNaN(at) || at.toISOString().slice(0, 10) !== on) return '';
      var today = S.pulse && typeof S.pulse.today === 'string' && ISO.test(S.pulse.today) ? S.pulse.today : dayOf(new Date());
      var before = new Date(today + 'T12:00:00Z');
      before.setUTCDate(before.getUTCDate() - 1);
      if (on === today) return 'today';
      if (!isNaN(before) && on === before.toISOString().slice(0, 10)) return 'yesterday';
      // Noon UTC, shown in UTC: the day itself, in every time zone.
      return at.toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
    }
    function lastLine(f) {
      var l = f.last;
      var when = l ? (l.at ? ago(l.at) : onDay(l.on)) : '';
      if (when) return 'Last ' + lowerFirst(l.what || 'entry') + (l.where ? ': ' + String(l.where) : '') + ', ' + when;
      return f.lastActivity ? 'Last activity ' + ago(f.lastActivity) : '';
    }
    function asOfLine() {
      if (!S.pulse) return S.pulseError ? { t: 'Figures could not be read just now.', warn: true } : null;
      var t = 'Figures as of ' + clock(S.pulse.asOf || S.pulseAt);
      if (S.pulseError) return { t: t + '. Could not refresh them; they may be out of date.', warn: true };
      return { t: t };
    }
    function describe(n) {
      var parts = [n.name + '.'];
      if (n.kind === 'div') {
        var acc = accessLine(n);
        if (acc) parts.push(acc + '.');
        var f = figuresFresh() ? figuresFor(n) : null;
        if (f) {
          var figs = (f.figures || []).filter(function (x) { return num(x.value); }).map(function (x) { return fmt(x) + ' ' + x.label; });
          if (figs.length) parts.push(figs.join(', ') + '.');
          if (f.unreadable && f.unreadable.length) parts.push(f.unreadable.join(', ') + ' could not be read just now.');
          attentionOf(n).forEach(function (a) { parts.push('Needs attention: ' + a + '.'); });
          var l = lastLine(f); if (l) parts.push(l + '.');
        } else if (S.pulseError) parts.push('Figures could not be read just now.');
        if (focusable(n)) parts.push(isFocused(n) ? 'Questions are asked only about this. Press to ask about everything again.' : 'Press to ask only about ' + n.name + '.');
      } else if (n.kind === 'docs') {
        parts.push(S.docsError ? 'The library could not be read just now.' : S.docs ? S.docs.length + ' documents you can read.' : 'Reading the library.');
        if (focusable(n)) parts.push(isFocused(n) ? 'Mathis searches your documents first. Press to stop.' : 'Press to have Mathis search your documents first.');
      } else if (n.kind === 'chats') {
        parts.push(S.threadsError ? 'Your conversations could not be read just now.' : S.threadsSet ? S.threads.length + ' earlier conversations.' : '');
        parts.push('Press to open History.');
      } else if (n.kind === 'core') {
        if (S.catalogError) parts.push('Your divisions could not be read just now.');
        parts.push(anyFocus() ? 'Press to ask about everything you can see again.' : 'Questions are asked about everything you can see.');
      } else if (n.kind === 'more') {
        parts.push((S.plan ? S.plan.more : 0) + ' more divisions. Press to see them all.');
      }
      return parts.join(' ').replace(/\s+/g, ' ').trim();
    }
    // A marker's figure line, on two lines where the plan wrapped it.
    function showLine(n, P) {
      var l = restingLine(n), two = wrapOf(P, n.id, l.t);
      var t = two ? two.a + '\n' + two.b : l.t;
      if (n.lineEl.textContent !== t) n.lineEl.textContent = t;
      n.lineEl.classList.toggle('mn-two', Boolean(two));
      n.lineEl.classList.toggle('warn', Boolean(l.warn));
    }
    function refreshDescriptions() {
      S.nodes.forEach(function (n) {
        if (n.descEl) n.descEl.textContent = describe(n);
        if (n.lineEl) showLine(n, S.plan);
        if (n.labelEl) {
          var att = n.kind === 'div' && attentionOf(n).length > 0;
          var mark = n.labelEl.querySelector('b');
          if (att && !mark) { mark = el('b'); n.labelEl.appendChild(mark); }
          if (!att && mark) mark.remove();
        }
      });
    }

    // ── Cards ──
    var cardTimer = 0;
    card.addEventListener('pointerenter', function () { clearTimeout(cardTimer); });
    card.addEventListener('pointerleave', function (e) { if (e.pointerType !== 'touch' && !S.pinned && !S.sheet) hideCardSoon(); });
    function act(text, fn, pressed) {
      var b = el('button', 'mn-card-act', text);
      b.type = 'button';
      if (pressed != null) b.setAttribute('aria-pressed', String(pressed));
      b.addEventListener('click', function (e) { e.stopPropagation(); fn(); });
      return b;
    }
    function fillCard(n) {
      card.textContent = '';
      card.style.setProperty('--h', n.hue.join(','));
      var h = el('div', 'mn-card-h');
      var dot = el('i'); dot.style.background = n.tint;
      h.appendChild(dot);
      h.appendChild(el('span', '', n.kind === 'core' ? 'Everything' : n.name));
      card.appendChild(h);
      if (n.kind === 'div') {
        var acc = accessLine(n);
        if (acc) card.appendChild(el('div', 'mn-card-acc', acc));
        var f = figuresFresh() ? figuresFor(n) : null;
        if (f) {
          var figs = (f.figures || []).filter(function (x) { return num(x.value); }).slice(0, 4);
          if (figs.length) {
            var g = el('div', 'mn-figs');
            figs.forEach(function (x) {
              var asks = focusable(n) && x.ask && typeof opts.onPrompt === 'function';
              var c = el(asks ? 'button' : 'div', 'mn-fig');
              if (asks) {
                c.type = 'button';
                c.title = String(x.ask);
                c.addEventListener('click', function (e) {
                  e.stopPropagation();
                  if (!isFocused(n) && S.focus.divisions.length >= FOCUS_MAX) { refuse(n); return; }
                  if (!isFocused(n)) toggle(n);
                  if (S.sheet) closeSheet();
                  hideCard();
                  opts.onPrompt(String(x.ask));
                });
              }
              var v = el('b', '', fmt(x));
              if (num(x.prev) && num(x.value) && x.prev !== x.value) {
                v.appendChild(el('small', '', (x.value > x.prev ? '▲' : '▼') + Math.abs(x.value - x.prev).toLocaleString('en-US') + ' vs last wk'));
              }
              c.appendChild(v);
              c.appendChild(el('span', '', x.label));
              g.appendChild(c);
            });
            card.appendChild(g);
          } else if (!(f.unreadable && f.unreadable.length)) {
            // Executive (its level only) and any division the server gave no
            // figure for at this level. Nothing more is claimed about it.
            card.appendChild(el('div', 'mn-card-note', 'No figures for this division on the map.'));
          }
          // Unreadable is said as unreadable — never as a zero.
          if (f.unreadable && f.unreadable.length) card.appendChild(el('div', 'mn-card-warn', f.unreadable.join(', ') + ' could not be read just now.'));
          attentionOf(n).forEach(function (a) { card.appendChild(el('div', 'mn-card-warn', a)); });
          var l = lastLine(f); if (l) card.appendChild(el('div', 'mn-card-note', l));
        } else if (!S.pulse && !S.pulseError && !S.pulseNone) card.appendChild(el('div', 'mn-card-note', 'Reading this division’s figures…'));
        else if (S.pulse && !figuresFresh()) card.appendChild(el('div', 'mn-card-warn', 'These figures are too old to show. Reading them again…'));
        if (focusable(n)) {
          if (S.refused === n.id) card.appendChild(el('div', 'mn-card-warn', 'Up to ' + FOCUS_MAX + ' at a time — clear one first.'));
          card.appendChild(act(isFocused(n) ? 'Asking only about ' + n.name + ' · undo' : 'Ask only about ' + n.name, function () { toggle(n); }, isFocused(n)));
        } else if (canFocus && n.kind === 'div') {
          card.appendChild(el('div', 'mn-card-note', 'Questions cannot be narrowed to this one yet; Mathis reads it when a question needs it.'));
        }
        var ao = asOfLine();
        if (ao) card.appendChild(el('div', 'mn-card-foot' + (ao.warn ? ' warn' : ''), ao.t));
      } else if (n.kind === 'docs') {
        var docs = S.docs || [];
        if (S.docsError) card.appendChild(el('div', 'mn-card-warn', 'The library could not be read just now.'));
        else if (!S.docs) card.appendChild(el('div', 'mn-card-note', 'Reading the library…'));
        else card.appendChild(el('div', 'mn-card-note', docs.length ? docs.length + ' in the library you can read' : 'Nothing in the library yet.'));
        if (docs.length) card.appendChild(itemList(n, docs.slice(0, 3)));
        if (focusable(n)) card.appendChild(act(isFocused(n) ? 'Searching my documents first · undo' : 'Search my documents first', function () { toggle(n); }, isFocused(n)));
        if (typeof opts.onOpenLibrary === 'function') {
          var lib = act('Open the Library', function () { if (S.sheet) closeSheet(); hideCard(); opts.onOpenLibrary(); });
          lib.classList.add('quiet');
          card.appendChild(lib);
        }
      } else if (n.kind === 'chats') {
        if (S.threadsError) card.appendChild(el('div', 'mn-card-warn', S.threads.length
          ? 'Your conversations could not be read just now, so this list may be out of date.'
          : 'Your conversations could not be read just now.'));
        else if (S.threadsSet && !S.threads.length) card.appendChild(el('div', 'mn-card-note', 'Nothing yet. Questions you ask here are kept for you.'));
        if (S.threads.length) card.appendChild(itemList(n, S.threads.slice(0, 3)));
        card.appendChild(act('Open History', function () { if (S.sheet) closeSheet(); hideCard(); if (typeof opts.onOpenHistory === 'function') opts.onOpenHistory(); }));
      } else if (n.kind === 'core') {
        card.appendChild(el('div', 'mn-card-note', 'Mathis answers from every division you hold, at your own level in each.'));
        if (S.catalogError) card.appendChild(el('div', 'mn-card-warn', 'Your divisions could not be read just now. Trying again shortly.'));
        if (canFocus && anyFocus()) card.appendChild(act('Ask about everything again', function () { setFocus({ divisions: [], library: false }, true); refreshCard(); }));
      }
    }
    function itemList(n, items) {
      var ul = el('ul', 'mn-card-list');
      items.forEach(function (it) {
        var li = el('li');
        var b = el('button');
        b.type = 'button';
        b.appendChild(el('span', '', it.title));           // typed by a colleague: text only
        b.appendChild(el('em', '', ago(it.updatedAt || it.createdAt)));
        b.addEventListener('click', function (e) { e.stopPropagation(); openItem(n, it); });
        li.appendChild(b);
        ul.appendChild(li);
      });
      return ul;
    }
    /* Shows n's card beside it, where it covers no words. Returns false when
     * there is no such place: a hover or keyboard card then stays away (the
     * work area's own line and its description carry the figures). */
    function showCard(n, how) {
      clearTimeout(cardTimer);
      if (!n.shown) return false;
      fillCard(n);
      card.classList.remove('dock', 'side');
      card.style.top = card.style.bottom = card.style.width = '';
      // 280 px, so its action reads on one line; 236 where a margin is too
      // narrow for that.
      var spot = placeFor(n, card);
      if (!spot) { card.style.width = '236px'; spot = placeFor(n, card); }
      if (!spot) { hideCard(); return false; }
      card.style.transform = 'translate(' + Math.round(spot.left) + 'px,' + Math.round(spot.top) + 'px)';
      card.classList.add('on');
      setHot(n);
      S.cardNode = n; S.hover = n;
      S.pinned = how === 'tap' ? n : null;
      card.setAttribute('role', how === 'tap' ? 'dialog' : 'presentation');
      if (how === 'tap') card.setAttribute('aria-label', n.name); else card.removeAttribute('aria-label');
      return true;
    }
    function dockCard(n) {
      fillCard(n);
      card.style.transform = '';
      card.classList.add('dock', 'on');
      card.classList.toggle('side', S.plan && S.plan.dock === 'side');
      card.style.maxHeight = S.plan && S.plan.dock === 'bottom' && S.plan.dockH ? S.plan.dockH + 'px' : '';
      card.style.top = card.style.bottom = card.style.width = '';
      S.nodes.forEach(function (m) { if (m.el) m.el.classList.toggle('mn-docked', m === n && Boolean(S.plan && S.plan.tiles)); });
      if (S.plan && S.plan.tiles && S.plan.dock !== 'side') {
        // Right under the tiles, not at the foot of the screen with a gap
        // above it; it scrolls inside when it is longer than the room left.
        var bottom = 0;
        S.nodes.forEach(function (m) { if (m.el && !m.el.hidden) bottom = Math.max(bottom, m.el.getBoundingClientRect().bottom); });
        var top = Math.round(bottom + 12);
        if (bottom && S.h - top - 12 >= 180) {
          card.style.top = top + 'px'; card.style.bottom = 'auto';
          card.style.maxHeight = (S.h - top - 12) + 'px';
          layer.style.paddingBottom = '';
        } else layer.style.paddingBottom = ((S.plan.dockH || 300) + 24) + 'px';   // the tiles scroll clear of it
      } else layer.style.paddingBottom = '';
      card.setAttribute('role', 'region');
      card.setAttribute('aria-label', n.kind === 'core' ? 'Everything' : n.name);
      setHot(n);
      S.cardNode = n; S.docked = n;
    }
    function refreshCard() {
      refreshDescriptions();
      var n = S.cardNode;
      if (!n || !card.classList.contains('on')) return;
      var had = card.contains(doc.activeElement) ? Array.prototype.indexOf.call(card.querySelectorAll('button'), doc.activeElement) : -1;
      if (S.sheet && card.classList.contains('dock')) dockCard(n);
      else {
        fillCard(n);
        var spot = placeFor(n, card);
        if (spot) card.style.transform = 'translate(' + Math.round(spot.left) + 'px,' + Math.round(spot.top) + 'px)';
      }
      if (had >= 0) { var bs = card.querySelectorAll('button'); if (bs[had]) bs[had].focus(); }
    }
    function setHot(n) {
      S.nodes.forEach(function (m) { if (m.glowEl) m.glowEl.classList.toggle('hot', m === n); });
    }
    function hideCardSoon() {
      clearTimeout(cardTimer);
      cardTimer = setTimeout(function () {
        if (S.pinned || S.sheet) return;
        if (card.matches(':hover') || card.contains(doc.activeElement)) return;
        var a = doc.activeElement;
        if (a && S.cardNode && a === S.cardNode.el && !touchy() && !byPointer()) return;
        hideCard();
      }, 160);
    }
    function hideCard() {
      card.classList.remove('on', 'dock', 'side');
      card.style.maxHeight = '';
      card.style.top = card.style.bottom = card.style.width = '';
      layer.style.paddingBottom = '';
      S.nodes.forEach(function (m) { if (m.el) m.el.classList.remove('mn-docked'); });
      S.hover = null; S.pinned = null; S.cardNode = null; S.docked = null;
      setHot(null);
    }
    /* Keep-out placement. Hard: the greeting and its suggestions, the reading
     * column while a conversation is open, the prompt, the bar, the work area's
     * own name. Soft: other work areas (covered only when nothing else fits). */
    function nodeRect(n) {
      if (!n.el) return null;
      var r = n.el.getBoundingClientRect();
      if (!r.width) return null;
      return r;
    }
    /* What of the greeting a card must not cover: its words and its starting
     * questions, not the empty sides of its block, which spans the whole
     * 760 px reading column. A card beside a margin work area (one with a few
     * figures, a failed read and the last entry is ~360 px tall) has nowhere
     * else to go between the bar and the prompt. */
    function helloInk() {
      var e = null;
      try { e = opts.hello && opts.hello(); } catch (x) { e = null; }
      if (!e || !e.children) return null;
      var u = null;
      function add(r) {
        if (!r || !r.width || !r.height) return;
        if (!u) { u = box(r.left, r.top, r.width, r.height); return; }
        var l = Math.min(u.left, r.left), t = Math.min(u.top, r.top);
        u = box(l, t, Math.max(u.right, r.right) - l, Math.max(u.bottom, r.bottom) - t);
      }
      Array.prototype.forEach.call(e.children, function (c) {
        // A list of starting questions: its own (narrower) box. A line of
        // text: the box of its words, not of its full-width block.
        if (c.children.length) { add(c.getBoundingClientRect()); return; }
        try { var rg = doc.createRange(); rg.selectNodeContents(c); add(rg.getBoundingClientRect()); }
        catch (x) { add(c.getBoundingClientRect()); }
      });
      return u;
    }
    function placeFor(n, box_) {
      var P = S.plan;
      if (!P) return null;
      var cw = box_.offsetWidth || 236, ch = box_.offsetHeight || 150;
      var R = rects(), w = S.w, h = S.h;
      var hard = [];
      if (R.bar) hard.push(grow1(R.bar, 0));
      if (R.foot) hard.push(grow1(R.foot, 4));
      if (R.scope) hard.push(grow1(R.scope, 2));
      if (S.mode === 'home' && R.hello) hard.push(grow1(helloInk() || R.hello, 10));
      if (S.mode === 'talk' && !P.compact) hard.push(box(P.margin - CARD_GAP, R.top, COLUMN + CARD_GAP * 2, h - R.top));
      var mine = nodeRect(n);
      if (mine) hard.push(grow1(mine, 6));
      var soft = [];
      S.nodes.forEach(function (m) { if (m !== n && m.shown) { var r = nodeRect(m); if (r) soft.push(r); } if (m.subEl && m.shown) { var s = m.subEl.getBoundingClientRect(); if (s.width) soft.push(s); } });
      var a = mine || box(n.x - 20, n.y - 20, 40, 40);
      var cy = clamp(n.y - ch / 2, 8, h - ch - 8), cx = clamp(n.x - cw / 2, 8, w - cw - 8);
      var outward = n.x < w / 2 ? -1 : 1;
      var cands = [
        box(outward < 0 ? a.left - 10 - cw : a.right + 10, cy, cw, ch),
        box(outward < 0 ? a.right + 10 : a.left - 10 - cw, cy, cw, ch),
        box(cx, a.bottom + 8, cw, ch),
        box(cx, a.top - 8 - ch, cw, ch),
        box(outward < 0 ? a.left - 10 - cw : a.right + 10, a.top, cw, ch),
        box(outward < 0 ? a.right + 10 : a.left - 10 - cw, a.top, cw, ch),
        box(outward < 0 ? a.right + 10 : a.left - 10 - cw, a.bottom - ch, cw, ch)
      ];
      var best = null, bestScore = 1e12;
      cands.forEach(function (c, i) {
        if (c.left < 6 || c.top < 6 || c.right > w - 6 || c.bottom > h - 6) return;
        if (hard.some(function (r) { return r && hit(c, r); })) return;
        var score = soft.reduce(function (s, r) { return s + area(c, r); }, 0) + i * 40;
        if (score < bestScore) { bestScore = score; best = c; }
      });
      return best;
    }
    function showTip(n, t) {
      tipCard.textContent = '';
      tipCard.appendChild(el('div', '', t.item.title));
      tipCard.appendChild(el('em', '', (n.kind === 'chats' ? 'Open this conversation · ' : 'Open · ') + ago(t.item.updatedAt || t.item.createdAt)));
      var x = n.x + t.x, y = n.y + t.y;
      // With a conversation open it stays in the work area's own margin, clear
      // of the column and its gutter (narrower, its title wrapping, where
      // the margin is narrow).
      var P = S.plan, lo = 8, hi = S.w - 8;
      if (P && !P.compact && P.mode === 'talk') { if (n.x < S.w / 2) hi = P.margin - GUTTER; else lo = S.w - P.margin + GUTTER; }
      tipCard.style.maxWidth = Math.max(80, Math.min(260, hi - lo)) + 'px';
      var tw = tipCard.offsetWidth || 200, th = tipCard.offsetHeight || 40;
      // Above the branch node, away from the work area's own name below it.
      var left = clamp(x - tw / 2, lo, Math.max(lo, hi - tw)), top = y - 16 - th;
      if (top < 8) top = y + 16;
      tipCard.style.transform = 'translate(' + Math.round(left) + 'px,' + Math.round(top) + 'px)';
      tipCard.classList.add('on');
    }
    function hideTip() { tipCard.classList.remove('on'); }
    function onDocDown(e) {
      if ((S.pinned || S.docked) && !layer.contains(e.target) && !card.contains(e.target)) { if (!S.sheet) hideCard(); }
    }
    doc.addEventListener('pointerdown', onDocDown);

    // ── Layout ──
    function rects() {
      function r(fn) { try { var e = fn && fn(); return e && e.getBoundingClientRect ? e.getBoundingClientRect() : null; } catch (x) { return null; } }
      var bar = r(opts.bar), hello = r(opts.hello), foot = r(opts.foot), mark = r(opts.mark), scope = r(opts.scope), log = r(opts.scroller);
      // The mark's own sign (the hard hat, an <i> in it), wherever it sits
      // and whatever its size.
      var sign = r(function () { var m = opts.mark && opts.mark(); return m && m.querySelector ? m.querySelector('i') : null; });
      // And where the mark's word ("Mathis") begins: the frame round the
      // hat while an answer comes keeps clear of it.
      var word = r(function () {
        var m = opts.mark && opts.mark();
        if (!m || !doc.createRange) return null;
        for (var c = m.lastChild; c; c = c.previousSibling) if (c.nodeType === 3 && c.textContent.trim()) { var rg = doc.createRange(); rg.selectNodeContents(c); return rg; }
        return null;
      });
      return {
        top: bar ? bar.bottom : 52, bar: bar && bar.height ? bar : null,
        footTop: foot && foot.top > S.h * 0.3 ? foot.top : S.h - 96, foot: foot && foot.height ? foot : null,
        hello: hello && hello.height > 0 ? hello : null, mark: mark && mark.width > 0 ? mark : null, sign: sign && sign.width > 0 ? sign : null,
        word: word && word.width > 0 ? word : null,
        scope: scope && scope.height > 0 ? scope : null, log: log && log.height > 0 ? log : null
      };
    }
    function labelFor(n, room, px) {
      var full = textW(n.name, px) + (n.kind === 'div' ? 32 + (attentionOf(n).length ? 12 : 0) : 20);
      return full <= room ? 'name' : 'short';
    }
    // Which divisions get a work area when there is no room for all: focused
    // ones first, then the busiest, shown in the catalogue's own order.
    function pickDivisions(divs, room) {
      if (divs.length <= room) return { shown: divs, more: 0 };
      var keep = room - 1;
      var ranked = divs.slice().sort(function (a, b) {
        var fa = isFocused(a) ? 1 : 0, fb = isFocused(b) ? 1 : 0;
        if (fa !== fb) return fb - fa;
        var aa = activityOf(a), ab = activityOf(b);
        if (aa !== ab) return ab - aa;
        return divs.indexOf(a) - divs.indexOf(b);
      }).slice(0, keep);
      return { shown: divs.filter(function (d) { return ranked.indexOf(d) >= 0; }), more: divs.length - keep };
    }

    function plan(mode, sheet, live) {
      DPR = S.dpr || 1;
      var margin = (S.w - COLUMN) / 2;
      lineMemo = Object.create(null);
      try {
        if (sheet || margin < SIDE_MIN) return planCompact(mode, sheet, live);
        if (live) { host.classList.remove('mn-has-ring'); oldHint(); }
        return planDesk(mode);
      } finally { lineMemo = null; }
    }
    function planDesk(mode) {
      var R = rects(), w = S.w, h = S.h, talk = mode === 'talk';
      var margin = (w - COLUMN) / 2;
      var P = { key: '', mode: mode, compact: false, sheet: false, ring: false, list: false, margin: margin, R: R, slim: margin < 180,
        pos: Object.create(null), label: Object.create(null), wrap: Object.create(null), shown: [], more: 0, links: [], routes: Object.create(null), tips: Object.create(null), geo: Object.create(null) };
      var helloTop = R.hello ? R.hello.top : h * 0.38;
      var y0 = R.top + 52, y1 = R.footTop - 50;
      /* The haul road down each margin keeps its own lane at the screen's
       * edge (deskRoads): every name, figure line and drawing is laid beside
       * it, out of the column's gutter, never on it (round 3: at 1000-1100
       * px the road fell back to the edge under "300 loads this week" and
       * beside "Turf Management"). A name too long for the room left goes
       * short; a figure line too long goes onto two lines. */
      // laneW keeps KEEP px between the road and the names; laneMin, for a
      // name that cannot have that, 4 px (deskRoads takes the tighter lane).
      var laneW = roadW(P).o + 10, laneMin = roadW(P).o + 7, outRoom = margin - GUTTER - laneW;
      var cap = Math.max(2, Math.floor((y1 - y0) / STEP_MIN) + 1);
      var divs = S.nodes.filter(function (n) { return n.kind === 'div'; });
      var hubs = (S.byId.docs ? 1 : 0) + 1;
      var pick = pickDivisions(divs, cap * 2 - hubs);
      var left = [], right = [];
      if (S.byId.docs) left.push(S.byId.docs);
      right.push(S.byId.chats);
      var half = Math.ceil((pick.shown.length + hubs + (pick.more ? 1 : 0)) / 2) - left.length;
      pick.shown.forEach(function (n, i) { (i < half ? left : right).push(n); });
      if (pick.more) { right.push(S.byId.more); P.more = pick.more; }
      var room = Math.min(margin - 12, margin - GUTTER - laneMin), px = 12.5, twoLines = false;
      [left, right].forEach(function (col) {
        col.forEach(function (m) {
          P.label[m.id] = labelFor(m, room, px);
          var line = restingLine(m).t;
          if (line && textW(line, 11, 400) + 14 > outRoom) {
            var two = splitLine(line);
            if (two && Math.max(textW(two[0], 11, 400), textW(two[1], 11, 400)) + 14 <= outRoom) { P.wrap[m.id] = { t: line, a: two[0], b: two[1] }; twoLines = true; }
          }
        });
      });
      /* Each work area's drawing: as tall as the column's step leaves room
       * for, with its name, its figure line (two lines where it wraps) and a
       * road's width clear between one and the next (58 px on a roomy desk,
       * 26 when all thirteen divisions share the margins), 1.76 times as
       * wide. On the empty console the top work areas sit low enough for
       * the road to the office to pass over them 12 px clear of the bar
       * (round 3: at 1280 x 720 it ran 2 px under the bar's rule). */
      var stepMin, padH, padW;
      function pads() {
        stepMin = 124;
        [left, right].forEach(function (col) { if (col.length > 1) stepMin = Math.min(stepMin, (y1 - y0) / (col.length - 1)); });
        padH = 2 * Math.round(clamp(stepMin - 66 - (twoLines ? 15 : 0), 26, talk ? 46 : 58) / 2);
        padW = 2 * Math.round(Math.min(padH * 1.76, margin - 2 * KEEP - 40) / 2);
      }
      pads();
      var lift = talk ? 0 : Math.ceil(R.top + 25 + roadW(P).o + padH / 2 - y0);
      if (lift > 0) { y0 += lift; pads(); }
      // With a conversation open the core is the hard hat of the Mathis
      // mark. On the empty console it is the site office, top centre: the
      // hub of the plan, about 1.7 times a work area's width (170 px at
      // 1440), never taller than the room between the bar and the greeting
      // leaves for it and its name (14 px under the bar, its name under it,
      // 40 px clear of the greeting).
      var core;
      if (talk) core = R.sign ? { x: R.sign.left + R.sign.width / 2, y: R.sign.top + R.sign.height / 2, r: 5, sw: R.sign.width, sh: R.sign.height, wl: R.word && R.word.left > R.sign.left ? R.word.left : null }
        : R.mark ? { x: R.mark.left + 4, y: R.mark.top + R.mark.height / 2, r: 5 } : { x: 18, y: R.top / 2, r: 5 };
      else {
        var bw = clamp(Math.round(padW * 1.7), 120, 196);
        // The size this layout would draw it at with room to spare (what
        // officeRoom() offers the page as `want`).
        P.officeWant = bw;
        var fitH = helloTop - R.top - OFFICE_TOP - CORE_NAME - OFFICE_CLEAR;
        bw = Math.max(OFFICE_MIN_BW, Math.min(bw, Math.floor(fitH * 2 / CORE_HIT_H)));
        var bh = coreBox({ x: 0, y: 0, bw: bw }).hitH / 2;
        core = { x: Math.round(w / 2), y: Math.round(clamp(R.top + (helloTop - R.top) * 0.5, R.top + OFFICE_TOP + bh, Math.max(R.top + OFFICE_TOP + bh, helloTop - bh - CORE_NAME - OFFICE_CLEAR))), r: 21, bw: bw };
      }
      P.pos.core = core;
      [left, right].forEach(function (col, side) {
        var cx = side === 0 ? margin / 2 : w - margin / 2;
        var n = col.length, step = n > 1 ? Math.min(124, (y1 - y0) / (n - 1)) : 0;
        var block = step * (n - 1), start = y0 + ((y1 - y0) - block) * (talk ? 0.5 : 0.4);
        var jitter = Math.max(0, Math.min(34, margin / 2 - 92));
        col.forEach(function (m, i) {
          var R2 = rng(hash(m.id) ^ 0x9e37);
          var r = talk ? (m.kind === 'div' ? 11 : 10) : (m.kind === 'div' ? 14 : m.kind === 'more' ? 9 : 13);
          P.pos[m.id] = { x: cx + (i % 2 ? 1 : -1) * jitter * 0.6 + (R2() - 0.5) * jitter * 0.5, y: start + i * step, r: r };
          if (m.kind !== 'more') { P.pos[m.id].pw = padW; P.pos[m.id].ph = padH; }
          P.pos[m.id].lw = lw(m, P);
          // A name and its figure line never reach into the column (and its
          // gutter): the labels are over the page, the column's band is not.
          // One wider than that room ("300 loads this week" on a 1000 px
          // desk) goes to the screen's edge (2 px) and into the gutter as
          // far as it must, never within LABEL_GAP of the column, where a
          // conversation's layer is cut off: centred, it was cut by it.
          // Beside the road's lane, out of the gutter; else (wider than
          // its whole margin) beside the lane and into the gutter; else,
          // as before the lanes, at the screen's edge.
          // At the screen's edge a name lies on the margin's road: one with a
          // name shorter still (TIGHT) takes it there instead (n9).
          for (var tries = 0; tries < 2; tries++) {
            var hw = Math.max(P.pos[m.id].lw, (P.pos[m.id].pw || 0) + 8) / 2, lo = side === 0 ? laneW + hw : w - margin + GUTTER + hw, hi = side === 0 ? margin - GUTTER - hw : w - laneW - hw;
            var loT = side === 0 ? laneMin + hw : lo, hiT = side === 0 ? hi : w - laneMin - hw;
            var wide = hw * 2 > margin - 20, lo2 = side === 0 ? laneMin + hw : w - margin + LABEL_GAP + hw, hi2 = side === 0 ? margin - LABEL_GAP - hw : w - laneMin - hw;
            var edge = !(lo <= hi) && !(loT <= hiT) && !(wide && lo2 <= hi2);
            if (edge && !tries && m.kind === 'div' && TIGHT[m.key] && P.label[m.id] !== 'tight') {
              P.label[m.id] = 'tight';
              P.pos[m.id].lw = lw(m, P);
              continue;
            }
            P.pos[m.id].x = lo <= hi ? clamp(P.pos[m.id].x, lo, hi)
              : loT <= hiT ? (side === 0 ? hiT : loT)
              : wide && lo2 <= hi2 ? (side === 0 ? hi2 : lo2)
              : side === 0 ? Math.min(2 + hw, margin - LABEL_GAP - hw) : Math.max(w - 2 - hw, w - margin + LABEL_GAP + hw);
            break;
          }
          P.shown.push(m.id);
        });
        // A column is a chain: each work area joined to the one above it, the top
        // one to the core. Pulses ride the chain.
        // With a conversation open the chains stop at their top work area: no
        // road runs into the bar or along the top edge to the Mathis mark.
        col.forEach(function (m, i) {
          if (m.kind === 'more' || (talk && !i)) return;
          P.links.push({ a: m.id, b: i ? col[i - 1].id : 'core', side: side, talk: talk, top: i === 0 });
        });
      });
      P.shown.push('core');
      P.cols = [left.map(function (m) { return m.id; }), right.map(function (m) { return m.id; })];
      tipsInto(P);
      routesInto(P);
      return P;
    }
    function planCompact(mode, sheet, live) {
      var R = rects(), w = S.w, h = S.h;
      var P = { key: '', mode: mode, compact: true, sheet: Boolean(sheet), ring: false, list: false, margin: Math.max(16, (w - COLUMN) / 2), R: R,
        pos: Object.create(null), label: Object.create(null), wrap: Object.create(null), shown: [], more: 0, links: [], routes: Object.create(null), tips: Object.create(null), geo: Object.create(null) };
      var region;
      if (sheet) {
        var side = w > h * 1.3 && w >= 640;
        P.dock = side ? 'side' : 'bottom';
        // The docked card's room is fixed per screen (it scrolls inside when
        // a card is longer), so tapping another work area never re-lays the map.
        var dockH = side ? 0 : Math.min(360, Math.round(h * 0.42));
        P.dockH = dockH;
        region = { x0: 12, y0: 58, x1: side ? w - 330 : w - 12, y1: h - dockH - 22 };
        P.list = region.y1 - region.y0 < 230 || region.x1 - region.x0 < 280;
        /* A phone: the chooser is a sheet of tiles (dot, name, figure), two
         * across, with the card of the one tapped right under them. Sixteen
         * work areas with their names and figures do not fit legibly in a
         * phone's width (round 2: labels sat on each other's work areas). A tap
         * still shows the card first, as on the map. */
        P.tiles = !P.list && !side && w < 600;
      } else {
        // Room above the greeting once it sits at the foot of the column.
        var helloH = R.hello ? R.hello.height : 0;
        var logBottom = R.log ? R.log.bottom : R.footTop;
        var band = logBottom - 12 - helloH - R.top - 8;
        P.ring = mode === 'home' && band >= RING_MIN;
        // The page sets the greeting at the foot of the column under a ring;
        // read it again where it now is.
        if (live) { host.classList.toggle('mn-has-ring', P.ring); R = rects(); P.R = R; oldHint(); }
        var y1 = R.top + 4 + Math.min(band, Math.round(h * 0.46));
        region = { x0: 10, y0: R.top + 4, x1: w - 10, y1: P.ring ? y1 : Math.max(y1, R.top + 4 + h * 0.4) };
      }
      P.region = region;
      var core = { x: Math.round((region.x0 + region.x1) / 2), y: Math.round(region.y0 + (region.y1 - region.y0) * 0.5), r: sheet ? 17 : 14 };
      P.pos.core = core;
      var divs = S.nodes.filter(function (n) { return n.kind === 'div'; });
      var hubs = [];
      if (S.byId.docs) hubs.push(S.byId.docs);
      hubs.push(S.byId.chats);
      var pick = sheet ? { shown: divs, more: 0 } : pickDivisions(divs, 10 - hubs.length);
      var order = hubs.concat(pick.shown);
      if (pick.more) { order.push(S.byId.more); P.more = pick.more; }
      var rx = Math.min((region.x1 - region.x0) / 2 - 44, 360), ry = Math.min((region.y1 - region.y0) / 2 - 34, 300);
      // The office at the ring's centre, sized to the ring (about 70 px on a phone).
      core.bw = clamp(Math.round(Math.min(rx, ry * 1.3) * 0.5), 60, 84);
      // The backdrop (a short phone, a phone on its side: no ring, no sheet,
      // the map a faded picture behind the greeting): laid out on its own,
      // above the greeting's heading only (round 2: pads sat behind its words).
      if (!sheet && !P.ring && mode === 'home') {
        planBackdrop(P, order, region);
        tipsInto(P);
        routesInto(P);
        return P;
      }
      var cy = core.y;
      var n = order.length, tree = n >= 5, shortAll = false;
      function seat(turn) {
        order.forEach(function (m, i) {
          var a = -Math.PI * 0.72 + (turn || 0) + (i / n) * Math.PI * 2;
          var f = tree ? (i % 2 ? 1 : 0.62) : 0.92;
          if (n > 10) f = i % 2 ? 1 : 0.55;
          P.pos[m.id] = { x: core.x + Math.cos(a) * rx * f, y: cy + Math.sin(a) * ry * f, r: m.kind === 'more' ? 7 : sheet ? 10 : 8.5, a: a, inner: !tree || i % 2 === 0 };
          // A small work area: 46 x 28 in a phone's ring, 52 x 30 in a wide sheet.
          if (m.kind !== 'more') { P.pos[m.id].pw = sheet ? 52 : P.ring ? 46 : 40; P.pos[m.id].ph = sheet ? 30 : P.ring ? 28 : 24; }
          P.label[m.id] = P.tiles ? 'name' : sheet && w >= 640 && !shortAll ? labelFor(m, 170, 12.5) : 'short';
        });
      }
      seat();
      relax(P, order, region);
      // The office is never covered, nor one marker by another: where a
      // name or a figure line still lies on the yard, on "Everything" or on
      // another marker (a 360-393 px Android ring holds ten work areas
      // badly), the ring is turned a little and laid again, the office drawn
      // a little smaller, and only then does it hold one work area fewer
      // ("+n more" takes the rest, as on a crowded desk), until it is clear
      // (round 2: Docs' and Turf's figure lines sat on the trailer and took a
      // third of its target).
      // How far this seating is from clear: its roads' flaws (planCompact's
      // probe in ringRoads: ten for a work area with no road, round 3, one
      // for a road with a name's edge on it, or over a drawing or a button),
      // counted no further than `cap`; Infinity where a marker lies on
      // another or on the office.
      var lastClean = null, lastOvers = 0, lastLines = [];
      function flawsOf(cap) {
        lastClean = null; lastOvers = 0; lastLines = [];
        if (crowded(P, order)) return Infinity;
        var was = { roads: P.roads, pieces: P.pieces, paths: P.paths, routes: P.routes, links: P.links, keep: P.keep };
        P.shown = order.map(function (m) { return m.id; }).concat('core');
        P.probe = { cap: cap };
        routesInto(P);
        P.probe = null;
        var f = P.flaws;
        lastOvers = P.overs || 0;
        lastLines = (P.overLines || []).slice();
        // A clear seating's roads, kept: the one chosen is not laid twice.
        if (!f) lastClean = { key: seatKey(P), roads: P.roads, pieces: P.pieces, paths: P.paths, routes: P.routes, links: P.links, keep: P.keep };
        // (and the plan as it was: nothing is added to a probe's roads)
        for (var k in was) P[k] = was[k];
        P.shown = [];
        return f;
      }
      // The same room and the same work areas give the same answer: the
      // search is kept (a window settling lays the plan out again).
      var memoKey = [sheet ? 's' + P.dock : 'r', w, Math.round(region.x1), Math.round(region.y0), Math.round(region.y1), core.bw, divs.map(function (m) { return m.id + ':' + Math.round(lw(m, P)); }).join(','), hubs.map(function (m) { return m.id + ':' + Math.round(lw(m, P)); }).join(',')].join('|');
      // A phone's ring, and a sheet that is a map (a phone on its side, a
      // tablet): seated until every road is clear.
      var search = (P.ring && !sheet) || (sheet && !P.tiles && !P.list);
      var memo = search && S.ringMemo && S.ringMemo[memoKey];
      var rx0 = region.x0, rx1 = region.x1;
      var bw0 = core.bw, turns = [0, 0.09, -0.09, 0.18, -0.18, 0.27, -0.27, 0.36, -0.36, 0.45, -0.45, 0.54, -0.54, 0.63, -0.63];
      var lay = function (c) {
        pick = pickDivisions(divs, c[0]);
        order.forEach(function (m) { delete P.pos[m.id]; delete P.label[m.id]; });
        order = hubs.concat(pick.shown);
        P.more = 0;
        if (pick.more) { order.push(S.byId.more); P.more = pick.more; }
        n = order.length; tree = n >= 5;
        core.bw = Math.round(bw0 * [1, 0.84, 0.7][c[1]]);
        shortAll = Boolean(c[3]);
        // (c[4]: the names and figure lines kept that much further in from
        // the screen's sides, a road's width for the way round outside them)
        region.x0 = rx0 + (c[4] || 0); region.x1 = rx1 - (c[4] || 0);
        // (c[5]: the work areas whose figure lines go on two lines)
        P.wrap = Object.create(null);
        (c[5] || []).forEach(function (id) {
          var wm = S.byId[id], line = wm && restingLine(wm).t, two = line && splitLine(line);
          if (two) P.wrap[id] = { t: line, a: two[0], b: two[1] };
        });
        seat(turns[c[2]]);
        relax(P, order, region);
      };
      // (the seating first laid, the search's first candidate)
      var first = [sheet ? divs.length : 10 - hubs.length, 0, 0, 0];
      // A seating kept from before is checked again, for what the key does
      // not hold (the "+n more" chip's own line, round 5: at 412 x 915 a
      // seating found clear was laid again with that chip wider, and Turf's
      // name sat on a road): searched afresh if it is no longer clear. The
      // check's roads are the ones drawn, so a clear one costs nothing more.
      if (memo && memo.c !== 'tiles') {
        if (memo.c) lay(memo.c);
        if (flawsOf(0) > 0) { memo = null; if (S.ringMemo) delete S.ringMemo[memoKey]; lay(first); }
        else P.clean = lastClean;
      }
      if (search && !memo) { P.clean = null; var f0 = flawsOf(0), o0 = lastOvers, l0 = lastLines; P.clean = lastClean; }
      if (search && (memo ? memo.c : f0 > 0 || o0 > 0)) {
        var cands = [], found = null, fewest = Infinity, fewestO = Infinity;
        // The ring: turned a little (5 degrees a step), the office smaller,
        // then one work area fewer ("+n more" takes the rest, as on a
        // crowded desk). A sheet keeps every work area (it is the only way
        // to choose on a phone on its side): turned, the office smaller,
        // the names short.
        if (sheet) { for (var lb = 0; lb < 2; lb++) for (var sz = 0; sz < 3; sz++) for (var ti = 0; ti < turns.length; ti++) cands.push([divs.length, sz, ti, lb]); }
        else { for (var rm = 10 - hubs.length; rm >= 3; rm--) for (sz = 0; sz < 3; sz++) for (ti = 0; ti < turns.length; ti++) cands.push([rm, sz, ti, 0]); }
        if (memo) found = memo.c === 'tiles' ? null : memo.c;
        else {
          // (the first is the seating already tried) Fewest flaws first,
          // then fewest roads under a plate (n9), and never a work area
          // fewer on the ring for a road under a plate alone.
          var lines = [];
          if (f0 < Infinity) { fewest = f0; fewestO = o0; found = cands[0]; lines = l0; }
          for (var ci = 1; ci < cands.length && (fewest > 0 || fewestO > 0); ci++) {
            if (!sheet && !fewest && cands[ci][0] < cands[0][0]) break;
            lay(cands[ci]);
            var f = flawsOf(fewestO > 0 && fewest < Infinity ? fewest : fewest - 1);
            if (f < fewest || (f === fewest && f < Infinity && lastOvers < fewestO)) { fewest = f; fewestO = lastOvers; found = cands[ci]; P.clean = lastClean; lines = lastLines; }
          }
          // Still a road under a name or a figure line in the best clear
          // seating: the seatings tried again with every name and figure line
          // further in from the screen's sides, where the way round the ring
          // runs: 5 px, then 10 and 15 (n9: at 390 x 844 a busier login's
          // "50 POs awaiting" lay across the road round the left of every
          // seating with all its work areas; at 430 x 932 5 px was not
          // enough).
          // Then, where it is a figure line the road runs under (Docs' "4
          // documents" at 393 x 851 with a busier login's figures, where no
          // seating moved in is clear), the seatings tried with that line on
          // two lines, narrower, as a desk's margin has it. (At 375 x 812,
          // and at 393 x 851 with fewer figures, no seating with every work
          // area is clear even so: one road stays under "50 POs awaiting"
          // there rather than a work area going to "+n more".)
          if (found && !fewest && fewestO > 0) {
            var kept = P.clean, insets = [5, 10, 15];
            var tryAll = function (extra) {
              for (var ii = 0; ii < insets.length && fewestO > 0; ii++) {
                for (var wi = 0; wi < cands.length && fewestO > 0; wi++) {
                  if (!sheet && cands[wi][0] < cands[0][0]) break;
                  var wc = cands[wi].slice(0, 4).concat([insets[ii]], extra);
                  lay(wc);
                  if (!flawsOf(0) && lastOvers < fewestO) { fewestO = lastOvers; found = wc; kept = lastClean; lines = lastLines; }
                }
              }
            };
            tryAll([]);
            var twoIds = lines.filter(function (id) { var wm = S.byId[id], line = wm && restingLine(wm).t; return Boolean(line && splitLine(line)); });
            if (fewestO > 0 && twoIds.length) { insets = [0, 5, 10]; tryAll([twoIds]); }
            P.clean = kept;
          }
          // A ring with nothing clear: the seating with the fewest flaws,
          // else (nothing even uncrowded) the fewest work areas.
          if (!found && !sheet) found = cands[cands.length - 1];
          if (sheet && fewest > 0) found = null;
        }
        if (found) lay(found);
        else {
          // A sheet with no clear seating (a phone on its side holding ten or
          // more work areas, round 5: names on each other's drawings, work
          // areas with no road): the phone's chooser, its tiles, with the
          // card docked beside them.
          P.tiles = true;
          lay([divs.length, 0, 0, 0]);
          order.forEach(function (m) { P.label[m.id] = 'name'; });
        }
        if (!memo) {
          S.ringMemo = S.ringMemo || Object.create(null);
          var keys = Object.keys(S.ringMemo);
          if (keys.length > 8) delete S.ringMemo[keys[0]];
          S.ringMemo[memoKey] = { c: found || 'tiles' };
        }
      } else if (search && !memo) {
        S.ringMemo = S.ringMemo || Object.create(null);
        S.ringMemo[memoKey] = { c: null };
      }
      order.forEach(function (m) { P.shown.push(m.id); });
      if (P.tiles) {
        // Tiles draw no plan: no roads to lay.
        P.shown.push('core');
        P.roads = []; P.pieces = []; P.paths = Object.create(null); P.keep = [];
        return P;
      }
      // A tree, not a star: the inner work areas road to the core, each outer one
      // to its nearest inner neighbour. So does an inner one right under the
      // office's name with no way up beside the name (a phone's crowded ring):
      // its road to the office would run behind the name.
      var cl = coreButton(P) ? labelBox(P, 'core') : null;
      var under = Object.create(null);
      if (cl) order.forEach(function (m) {
        var p = P.pos[m.id];
        if (p.inner && p.y > cl.b && Math.abs(p.x - core.x) < (cl.r - cl.l) / 2 + 24 &&
          besideName(P, cl, -1, m.id) == null && besideName(P, cl, 1, m.id) == null) under[m.id] = true;
      });
      order.forEach(function (m) {
        if (m.kind === 'more') return;
        var p = P.pos[m.id];
        var to = 'core';
        if (!p.inner || under[m.id]) {
          var best = 1e9;
          order.forEach(function (o) {
            var q = P.pos[o.id];
            if (!q.inner || o === m || under[o.id]) return;
            var d = Math.hypot(q.x - p.x, q.y - p.y);
            if (d < best) { best = d; to = o.id; }
          });
        }
        P.links.push({ a: m.id, b: to });
      });
      P.shown.push('core');
      tipsInto(P);
      routesInto(P);
      return P;
    }
    /* The phone's faded backdrop: the office in the room between the bar and
     * the greeting's heading (8 px clear of it), its work areas in a row or
     * two either side of it off one haul road through the office's gates,
     * each on a short stub. Nothing behind the heading or the line under it;
     * a work area with no room left is not drawn. */
    function planBackdrop(P, order, region) {
      var core = P.pos.core, w = S.w, ink = helloInk();
      var top = region.y0 + 6, bot = Math.min(region.y1, ink ? ink.top - BACKDROP_CLEAR : region.y1);
      var band = bot - top, pw = 40, ph = 24, rh = roadW(P).o / 2;
      P.backdrop = true;
      core.bw = Math.min(core.bw, Math.floor((band - 6) / OFFICE_ASPECT / 2) * 2);
      var two = band >= ph * 2 + rh * 2 + 10, one = band >= ph + 8;
      var office = core.bw >= 44;
      if (!office) delete core.bw;
      var oh = office ? Math.round(core.bw * OFFICE_ASPECT / 2) * 2 : 0;
      // the road through the gates (at the drive aisle) at the band's middle
      var ry = Math.round(top + band / 2);
      core.x = Math.round(w / 2);
      core.y = office ? Math.round(ry - oh * (AISLE - 0.5)) : ry;
      if (office) {
        var cb = coreBox(core);
        if (cb.t < top) core.y += top - cb.t;
        else if (cb.b > bot) core.y -= cb.b - bot;
        ry = snap(coreBox(core).t + oh * AISLE, 1);
      }
      var rows = two ? [-1, 1] : one ? [0] : [];
      var dy = two ? ph / 2 + rh + 3 : 0;
      var ohw = office ? core.bw / 2 : 0, slots = [];
      for (var k = 0; ; k++) {
        var off = ohw + 12 + pw / 2 + k * (pw + 10);
        if (core.x - off - pw / 2 < 8) break;
        rows.forEach(function (r) { slots.push({ x: core.x - off, y: ry + r * dy, r: r }); slots.push({ x: core.x + off, y: ry + r * dy, r: r }); });
      }
      var used = [];
      order.forEach(function (m, i) {
        var sl = m.kind !== 'more' && slots[used.length];
        P.pos[m.id] = { x: sl ? sl.x : core.x, y: sl ? sl.y : ry, r: m.kind === 'more' ? 7 : 8.5, inner: true };
        if (sl) { P.pos[m.id].pw = pw; P.pos[m.id].ph = ph; P.pos[m.id].row = sl.r; used.push(m.id); }
        P.label[m.id] = 'short';
        P.shown.push(m.id);
        P.links.push({ a: m.id, b: 'core' });
      });
      P.bdRoad = used.length ? ry : null;
      P.shown.push('core');
    }
    /* Its roads: the haul road through the office's gates as far as the
     * outermost work areas' middles, and a stub from each work area to it. */
    function backdropRoads(P) {
      var ry = P.bdRoad, cb = coreBox(P.pos.core), core = P.pos.core;
      if (ry == null) return;
      var ids = P.shown.filter(function (id) { var p = P.pos[id]; return id !== 'core' && p && p.pw; });
      [-1, 1].forEach(function (sd) {
        var mine = ids.filter(function (id) { return (P.pos[id].x - core.x) * sd > 0; });
        if (!mine.length) return;
        var far = Math.max.apply(null, mine.map(function (id) { return Math.abs(P.pos[id].x - core.x); }));
        var gx = cb ? (sd < 0 ? cb.l + 1.5 : cb.r - 1.5) : core.x;
        var trunk = roadPath([{ x: snap(core.x + sd * far, 1), y: ry }, { x: gx, y: ry }], 1, 4);
        P.roads.push({ path: trunk, cl0: 4, cl1: 3 });
        P.pieces.push({ pts: trunk.pts, users: mine.slice() });
        mine.forEach(function (id) {
          var p = P.pos[id], x = snap(Math.round(p.x), 1), stub;
          if (p.row === 0) stub = null;
          else stub = pathOf([{ x: x, y: Math.round(p.y) - p.row * (p.ph / 2 - 1.5) }, { x: x, y: ry }]);
          if (stub) { P.roads.push({ path: stub, cl0: 2, cl1: roadW(P).o / 2 + 1, dirt: isDirt(id) }); P.pieces.push({ pts: stub.pts, users: [id] }); }
          P.paths[id] = stub || pathOf([{ x: x, y: ry }, { x: x + 1, y: ry }]);
          var along = roadPath([{ x: x, y: ry }, { x: gx, y: ry }], 1, 4);
          P.routes[id] = stub ? joinPaths([stub, along]) : along;
        });
      });
    }
    /* A marker's whole button (its target over the drawing, its name and its
     * figure line, as wide as the widest of them), for the ring's checks. */
    function buttonBox(P, id) {
      var p = P.pos[id], lb = labelBox(P, id), d = hitDims(p);
      var hw = Math.max(d.w, lb ? lb.r - lb.l : 0) / 2;
      return { l: p.x - hw, r: p.x + hw, t: p.y - d.h / 2, b: lb ? lb.b : p.y + d.h / 2 };
    }
    function crowded(P, order) {
      if (officeCovered(P, order)) return true;
      var bx = order.map(function (m) { return buttonBox(P, m.id); });
      for (var i = 0; i < order.length; i++) for (var j = i + 1; j < order.length; j++) {
        var a = bx[i], b = bx[j];
        if (a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1) return true;
      }
      return false;
    }
    /* Whether any marker's drawing, name or figure line lies on the office's
     * yard or its "Everything". */
    function officeCovered(P, order) {
      var cb = coreBox(P.pos.core);
      if (!cb) return false;
      var cl = coreButton(P) ? labelBox(P, 'core') : null;
      var hw = Math.max(cb.hitW, cb.w) / 2, hh = Math.max(cb.hitH, cb.h) / 2;
      var o = { l: Math.min(cb.cx - hw, cl ? cl.l : 1e9) - 2, r: Math.max(cb.cx + hw, cl ? cl.r : -1e9) + 2, t: cb.cy - hh - 2, b: (cl ? cl.b : cb.cy + hh) + 2 };
      return order.some(function (m) {
        var b = buttonBox(P, m.id);
        return b.l < o.r && b.r > o.l && b.t < o.b && b.b > o.t;
      });
    }
    function lw(m, P) {
      // (a compact plan's names, the sheet's too, are 11.5 px: .mn-compact)
      var px = P.compact ? 11.5 : 12.5;
      var t = nameOf(m, P);
      var line = restingLine(m).t, two = wrapOf(P, m.id, line);
      // the amber dot after a name that needs attention: 6 px and its gap
      var dot = m.kind === 'div' && attentionOf(m).length ? 12 : 0;
      return Math.max(textW(t, px) + (m.kind === 'div' ? 30 : 18) + dot, two ? Math.max(textW(two.a, 11, 400), textW(two.b, 11, 400)) + 14 : line ? textW(line, 11, 400) + 14 : 0);
    }
    // A figure line laid on two lines in this plan (planDesk), while it
    // still reads the same.
    function wrapOf(P, id, line) { var wr = P && P.wrap && P.wrap[id]; return wr && line && wr.t === line ? wr : null; }
    /* Where a marker's name and figure line sit (what placeDom puts there:
     * the target, then the name chip, then the line), in CSS px. The
     * picture keeps KEEP px clear of these, of the Library chip and of the
     * core's own "Everything": no road touches a word. */
    var KEEP = 6;
    function hitOf(p) { return Math.max(36, Math.round(p.r * 2 + 12)); }
    // The button's target: the whole work area (4 px round it) or the whole
    // yard; a plain square for "+n more"; and how far under it the name begins.
    function hitDims(p) {
      var b = coreBox(p);
      if (b) return { w: b.hitW, h: b.hitH, gap: CORE_NAME_GAP };
      if (p && p.pw) return { w: p.pw + 8, h: p.ph + 8, gap: 1 };
      return { w: hitOf(p), h: hitOf(p), gap: 1 };
    }
    function coreButton(P) {
      return Boolean(P.pos.core) && ((canFocus && S.nodes.some(focusable)) || S.catalogError) &&
        (P.sheet || (P.mode === 'home' && (!P.compact || P.ring)));
    }
    function labelBox(P, id) {
      var p = P.pos[id], m = S.byId[id];
      if (!p || !m) return null;
      var dims = hitDims(p), small = P.compact, top = p.y + dims.h / 2 + dims.gap;
      var line = restingLine(m).t;
      var w = id === 'core' ? Math.max(textW('Everything', small ? 11.5 : 12.5) + 18, line ? textW(line, 11, 400) + 14 : 0) : (p.lw || 90);
      return { l: p.x - w / 2, r: p.x + w / 2, t: top, b: top + (small ? 19 : 20) + (line ? (wrapOf(P, id, line) ? 31 : 16) : 0) };
    }
    /* The way up beside the office's name (its box cl) for a road from below
     * it, on side sd (-1 left, 1 right): the x it climbs at, or null where
     * the screen's edge or another marker's name (not the road's own, `id`)
     * is in the way. */
    function besideName(P, cl, sd, id) {
      var x = sd < 0 ? cl.l - KEEP - 10 : cl.r + KEEP + 10;
      if (x < 8 || x > S.w - 8) return null;
      for (var i = 0; i < P.shown.length; i++) {
        var o = P.shown[i], b = o !== 'core' && o !== id && labelBox(P, o);
        if (b && x > b.l - KEEP - 3 && x < b.r + KEEP + 3 && b.b > cl.t - KEEP * 2 && b.t < cl.b + KEEP * 2) return null;
      }
      return x;
    }
    function subBox(P, id) {
      var p = P.pos[id], n = S.byId[id];
      if (!p || !n || n.kind !== 'docs' || typeof opts.onOpenLibrary !== 'function' || P.compact) return null;
      var sx = p.x + (p.lw || 90) / 2 + 8;
      if ((P.mode === 'talk' ? P.margin - GUTTER : S.w / 2 - 60) - sx < 80) return null;
      var top = p.y + hitDims(p).h / 2 + 1;
      return { l: sx, r: sx + textW('Library \u203a', 11, 500) + 22, t: top, b: top + 23 };
    }
    function keepouts(P) {
      var out = [];
      function add(b, w) { if (b) out.push({ l: b.l - KEEP, r: b.r + KEEP, t: b.t - KEEP, b: b.b + KEEP, w: w || 1 }); }
      P.shown.forEach(function (id) {
        if (id === 'core' && !coreButton(P)) return;
        // A road behind the office's own name weighs three times another
        // name's (a ring's short roads may pass behind a marker's plate).
        add(labelBox(P, id), id === 'core' ? 3 : 1);
        add(subBox(P, id));
      });
      return out;
    }
    // The quarry, the dust road and the truck yard are reached on dirt.
    function isDirt(id) { var n = S.byId[id]; return Boolean(n && n.kind === 'div' && /^(quarry|dust|trucking)$/.test(n.key)); }
    function drawn(P, id) {
      // No drawing for "+n more" (a chip, not a work area), and no office at
      // the Mathis mark with a conversation open: nothing is drawn in the bar.
      return id !== 'more' && !(id === 'core' && P.mode === 'talk' && !P.compact);
    }

    /* Push apart work areas whose drawings or names would overlap, inside the region. */
    function relax(P, order, reg) {
      var core = P.pos.core, near = Math.max(70, (core.bw || 0) / 2 + 40);
      var cb = coreBox(core), cl = cb && labelBox(P, 'core');
      var bbx = cb && { l: cb.cx - cb.s - 6, r: cb.cx + cb.s + 6, t: cb.cy - cb.h / 2 - 6, b: Math.max(cb.cy + cb.h / 2, cl ? cl.b : 0) + 6 };
      order.forEach(function (m) { P.pos[m.id].lw = lw(m, P); });
      // Each marker's whole button, as offsets from its centre (they do not
      // change as it moves): measured once, not on every pass.
      var off = Object.create(null);
      order.forEach(function (m) {
        var p = P.pos[m.id], q = buttonBox(P, m.id);
        off[m.id] = { l: q.l - p.x, r: q.r - p.x, t: q.t - p.y, b: q.b - p.y };
      });
      // The office's whole target and its "Everything", as the ring's check
      // (officeCovered) sees them.
      if (cb) {
        var ohw = Math.max(cb.hitW, cb.w) / 2 + 3, ohh = Math.max(cb.hitH, cb.h) / 2 + 3;
        bbx = { l: Math.min(cb.cx - ohw, cl ? cl.l - 3 : 1e9), r: Math.max(cb.cx + ohw, cl ? cl.r + 3 : -1e9), t: cb.cy - ohh, b: Math.max(cb.cy + ohh, cl ? cl.b + 3 : 0) };
      }
      // (each marker's position and sizes looked up once: the search for a
      // phone's seating runs this hundreds of times)
      var N = order.length, ps = [], wd = [], ht = [], offs = [], hws = [], foots = [];
      for (var q0 = 0; q0 < N; q0++) {
        var pq = P.pos[order[q0].id];
        ps.push(pq); wd.push(Math.max(pq.lw, (pq.pw || 0) + 8)); ht.push(pq.ph || 12);
        offs.push(off[order[q0].id]); hws.push(Math.max(pq.lw, (pq.pw || 0) + 8) / 2);
        foots.push(P.ring ? Math.max(40, off[order[q0].id].b + 6) : 40);
      }
      for (var it = 0; it < 160; it++) {
        var moved = false;
        for (var i = 0; i < N; i++) for (var j = i + 1; j < N; j++) {
          var a = ps[i], b = ps[j];
          // A work area's drawing, its name and its figure line take about
          // its height and 46 px, one above the next.
          var ox = (wd[i] + wd[j]) / 2 + 8 - Math.abs(a.x - b.x);
          var oy = Math.max(ht[i], ht[j]) + 46 - Math.abs(a.y - b.y);
          if (ox > 0 && oy > 0) {
            moved = true;
            if (ox < oy * 1.6) { var sx = (a.x < b.x ? -1 : 1) * ox / 2; a.x += sx; b.x -= sx; }
            else { var sy = (a.y < b.y ? -1 : 1) * oy / 2; a.y += sy; b.y -= sy; }
          }
        }
        for (var mi = 0; mi < N; mi++) {
          var p = ps[mi];
          var d = Math.hypot(p.x - core.x, p.y - core.y);
          if (d < near) { var k = near / (d || 1); p.x = core.x + (p.x - core.x) * k; p.y = core.y + (p.y - core.y) * k; moved = true; }
          // Nor may a work area, its name or its figure line touch the yard
          // or the office's own name: out from the core until clear.
          else if (bbx) {
            var o = offs[mi], l = p.x + o.l, r = p.x + o.r, tt = p.y + o.t, bb = p.y + o.b;
            if (l < bbx.r && r > bbx.l && tt < bbx.b && bb > bbx.t) {
              // out the shortest way that stays on the map, away from the office
              var mx = p.x < core.x ? -(r - bbx.l + 1) : bbx.r - l + 1, my = p.y < core.y ? -(bb - bbx.t + 1) : bbx.b - tt + 1;
              var hw0 = (r - l) / 2, okx = p.x + mx >= reg.x0 + hw0 && p.x + mx <= reg.x1 - hw0;
              var oky = p.y + my >= reg.y0 + 24 && p.y + my <= reg.y1 - 40;
              if (okx && (!oky || Math.abs(mx) <= Math.abs(my))) p.x += mx; else p.y += my;
              moved = true;
            }
          }
          var hw = hws[mi];
          p.x = clamp(p.x, reg.x0 + hw, reg.x1 - hw);
          // A ring's names and figure lines stay above the greeting's heading
          // (round 3: a figure line touched it).
          p.y = clamp(p.y, reg.y0 + 24, reg.y1 - foots[mi]);
        }
        if (!moved) break;
      }
    }
    /* The newest few drawings and log pages, as small sheets laid beside the
     * plan table and the daily log (pointer shortcuts; the card lists them). */
    function tipsInto(P) {
      ['chats', 'docs'].forEach(function (id) {
        var n = S.byId[id], p = P.pos[id];
        if (!n || !p) return;
        var items = id === 'chats' ? S.threads : (S.docs || []);
        // None on a phone: its ring has no room beside a work area that a road
        // may not need, and a finger cannot open one there anyway.
        var list = items.slice(0, P.compact ? 0 : TIPS_MAX);
        var core = P.pos.core;
        // Beside the table or the book, on the side away from its road: the
        // column's side on a desk (the haul road runs down the outer edge),
        // away from the office on a phone. Two to a column, the newest first.
        var sd = P.compact ? (p.x < core.x ? -1 : 1) : (p.x < S.w / 2 ? 1 : -1);
        var hw = (p.pw || p.r * 2) / 2, gx = P.compact ? 15 : 18, gy = P.compact ? 15 : 18;
        var lo = 10, hi = S.w - 10;
        if (!P.compact && P.mode === 'talk') { if (p.x < S.w / 2) hi = P.margin - GUTTER - 10; else lo = S.w - P.margin + GUTTER + 10; }
        P.tips[id] = list.map(function (item, i) {
          var col = Math.floor(i / 2), row = i % 2, rows = Math.min(2, list.length - col * 2);
          var x = sd * (hw + 12 + col * gx), y = rows > 1 ? (row - 0.5) * gy : 0;
          x = clamp(p.x + x, lo, hi) - p.x;
          // One the screen's edge pushes back onto its own drawing is left out.
          if (Math.abs(x) < hw + 9) return null;
          if (p.y + y < P.R.top + 12) return null;
          return { x: x, y: y, item: item, hot: false };
        }).filter(Boolean);
      });
    }
    /* The haul roads, and the way each work area's trucks drive to the
     * office. P.roads: what is drawn, each stretch once (a centreline's
     * dashes never double where two roads share it); P.pieces: the same
     * stretches with the work areas whose way uses them (a narrowed
     * question dims the rest); P.routes: each work area's way in to the
     * office (on a desk with a conversation open, to its column's top work
     * area); P.paths: its own spur. */
    function routesInto(P) {
      // the roads of a clear seating the search laid already
      var C = P.clean;
      if (C && P.compact && !P.backdrop && !P.probe && C.key === seatKey(P)) {
        P.roads = C.roads; P.pieces = C.pieces; P.paths = C.paths; P.routes = C.routes; P.links = C.links; P.keep = C.keep; P.flaws = 0;
        return;
      }
      P.roads = []; P.pieces = []; P.paths = Object.create(null); P.routes = Object.create(null);
      P.keep = keepouts(P);
      if (P.backdrop) backdropRoads(P); else if (P.compact) ringRoads(P); else deskRoads(P);
    }
    // A seating as the roads see it: what is shown, where, under what name.
    function seatKey(P) {
      return P.shown.map(function (id) { var q = P.pos[id] || {}; return id + ':' + (q.x || 0).toFixed(2) + ',' + (q.y || 0).toFixed(2) + ',' + (P.label[id] || '') + ',' + Math.round((q.lw || 0) * 100); }).join('|') + '|' + P.more + '|' + (P.pos.core && P.pos.core.bw || 0);
    }
    function padBox(p, m) {
      var hw = (p.pw || p.r * 2) / 2 + (m || 0), hh = (p.ph || p.r * 2) / 2 + (m || 0), x = Math.round(p.x), y = Math.round(p.y);
      return { l: x - hw, r: x + hw, t: y - hh, b: y + hh };
    }
    /* A wide screen. Down each margin, outside its work areas, their names
     * and chips, runs a haul road, a short spur into the side of each work
     * area at its middle. On the empty console it turns in above the top
     * work area and runs to a gate in the office's fence; with a
     * conversation open it stops at the top work area, so nothing runs into
     * the bar. Where the screen's edge leaves no room outside the column,
     * the road takes the column's inner side (never the reading column). */
    function deskRoads(P) {
      var talk = P.mode === 'talk', W = roadW(P), half = W.o / 2, w = S.w, R = P.R;
      var cb = talk ? null : coreBox(P.pos.core), cramped = false;
      function road(pts, cl0, cl1, users, rad, wide) {
        var path = roadPath(squareWay(pts), rad == null ? 12 : rad);
        P.roads.push({ path: path, cl0: cl0, cl1: cl1, wide: Boolean(wide) });
        if (users) P.pieces.push({ pts: path.pts, users: users });
        return path;
      }
      function piece(pts, users) { P.pieces.push({ pts: pts, users: users }); }
      (P.cols || []).forEach(function (ids, side) {
        var col = ids.filter(function (id) { return P.pos[id] && P.pos[id].pw && drawn(P, id); })
          .sort(function (a, b) { return P.pos[a].y - P.pos[b].y; });
        if (!col.length) return;
        // A column of one under the office's gate (a login with only its
        // History, say): one road, out of the gate and down into its top.
        if (col.length === 1 && cb) {
          var p1 = P.pos[col[0]], g1 = corePort(cb, null, side === 0 ? 'l' : 'r'), gy1 = snap(g1.y, 1);
          var tx = snap(Math.round(p1.x), 1), ty = Math.round(p1.y) - p1.ph / 2 + 1.5;
          if (ty > gy1 + 24 && (side === 0 ? tx < g1.x - 24 : tx > g1.x + 24)) {
            var one = road([{ x: tx, y: ty }, { x: tx, y: gy1 }, { x: g1.x - g1.nx * 1.5, y: gy1 }], 4, 3, [col[0]]);
            P.paths[col[0]] = one; P.routes[col[0]] = one;
            return;
          }
        }
        // How far the column reaches either way: drawings, names, figure
        // lines, the Library chip, the sheets beside the plan table.
        var L = 1e9, Rr = -1e9;
        col.forEach(function (id) {
          var p = P.pos[id], pb = padBox(p), lb = labelBox(P, id), sb = subBox(P, id);
          L = Math.min(L, pb.l, lb ? lb.l : 1e9, sb ? sb.l : 1e9);
          Rr = Math.max(Rr, pb.r, lb ? lb.r : -1e9, sb ? sb.r : -1e9);
          (P.tips[id] || []).forEach(function (t) { L = Math.min(L, p.x + t.x - 8); Rr = Math.max(Rr, p.x + t.x + 8); });
        });
        var out = side === 0 ? -1 : 1;
        var outer = side === 0 ? L - KEEP - half - 2 : Rr + KEEP + half + 2;
        var inner = side === 0 ? Rr + KEEP + half + 2 : L - KEEP - half - 2;
        var colEdge = side === 0 ? P.margin - GUTTER - half - 2 : w - P.margin + GUTTER + half + 2;
        var sx, dir;
        var tight = side === 0 ? L - 4 - half : Rr + 4 + half;
        if (side === 0 ? outer >= half + 2 : outer <= w - half - 2) { sx = outer; dir = out; }
        else if (side === 0 ? tight >= half + 2 : tight <= w - half - 2) { sx = side === 0 ? half + 2 : w - half - 2; dir = out; }
        else if (side === 0 ? inner <= colEdge : inner >= colEdge) { sx = inner; dir = -out; }
        else { sx = side === 0 ? half + 4 : w - half - 4; dir = out; cramped = true; }
        sx = snap(sx, 1);
        // Where each spur leaves its work area (just inside its edge, so the
        // road cuts a gate in it), and at what height.
        var at = {};
        col.forEach(function (id) {
          var p = P.pos[id];
          at[id] = { x: Math.round(p.x) + dir * (p.pw / 2 - 1.5), y: snap(Math.round(p.y), 1) };
        });
        var n = col.length, top = col[0], bot = col[n - 1];
        var yT = at[top].y, yB = at[bot].y;
        var office = null, mode_ = 'none', yM = null;
        if (cb) {
          var tp = P.pos[top], gate = corePort(cb, null, side === 0 ? 'l' : 'r');
          var gy = snap(gate.y, 1), gx = gate.x - gate.nx * 1.5;
          var jx = snap(((side === 0 ? Rr : L) + (side === 0 ? cb.l : cb.r)) / 2, 1);
          var yR = snap(Math.round(tp.y) - tp.ph / 2 - 12 - half, 1);
          // Short of room, the road may hug the top of the plan: 6 px over
          // the work area and 4 px under the bar (1280 x 720, 1366 x 768),
          // rather than run through the plan table (round 2: like a station).
          var yTight = snap(Math.round(tp.y) - tp.ph / 2 - 6 - half, 1), yHug = Math.max(yR, snap(R.top + 4 + half, 1));
          if (yR - half >= R.top + 12 || dir !== out || yHug <= yTight) {
            mode_ = 'above';
            yR = yR - half >= R.top + 12 ? yR : dir !== out ? Math.max(yR, snap(R.top + 12 + half, 1)) : yHug;
            office = [{ x: sx, y: yT }, { x: sx, y: yR }, { x: jx, y: yR }, { x: jx, y: gy }, { x: gx, y: gy }];
          } else {
            // No room above the top work area: the road to the office turns
            // off the spine under it, between its name and the next work
            // area (round 2: through the top one, a road ran in one side of
            // the plan table and out the other, like a station on a line).
            var nx = n > 1 ? P.pos[col[1]] : null, lbT = labelBox(P, top), sbT = subBox(P, top);
            var lo = Math.max(lbT ? lbT.b : tp.y + tp.ph / 2, sbT ? sbT.b : -1e9) + KEEP + half + 3;
            var hi = nx ? Math.round(nx.y) - nx.ph / 2 - KEEP - half - 3 : lo + 30;
            if (n > 1 && hi >= lo) {
              mode_ = 'under';
              yM = snap(Math.round((lo + hi) / 2), 1);
              office = [{ x: sx, y: yM }, { x: jx, y: yM }, { x: jx, y: gy }, { x: gx, y: gy }];
            } else {
              // Nor there: it leaves the top work area's other side.
              mode_ = 'through';
              office = [{ x: Math.round(tp.x) - dir * (tp.pw / 2 - 1.5), y: yT }, { x: jx, y: yT }, { x: jx, y: gy }, { x: gx, y: gy }];
              // The newest sheets beside the top work area sit on that road: they go.
              if (P.tips[top]) P.tips[top] = P.tips[top].filter(function (t) { return Math.abs(t.y) > half + 10; });
            }
          }
        }
        var viaTop = mode_ === 'through';
        // The spine between one spur and the next is used by every work area
        // at or below its lower end (above where the office's road leaves it,
        // under the top one, by the top one alone).
        for (var i = n - 1; i >= 1; i--) {
          var ya = at[col[i]].y, yb = at[col[i - 1]].y;
          if (mode_ === 'under' && i === 1) {
            piece([{ x: sx, y: ya }, { x: sx, y: yM }], col.slice(1));
            piece([{ x: sx, y: yM }, { x: sx, y: yb }], [top]);
          } else piece([{ x: sx, y: ya }, { x: sx, y: yb }], col.slice(i));
        }
        col.forEach(function (id) {
          P.paths[id] = pathOf([{ x: at[id].x, y: at[id].y }, { x: sx, y: at[id].y }]);
          piece(P.paths[id].pts, id === top && (!office || viaTop) ? col.slice() : [id]);
        });
        // Draw: the spine with the bottom spur and (above) the way to the
        // office as one road, its bends rounded; every other spur a straight
        // stub into it. The way into the office's gate is the main haul
        // road, a lane wider.
        var spine = [{ x: at[bot].x, y: yB }, { x: sx, y: yB }];
        var sg = jx > sx ? 1 : -1;
        // A spur that is part of the spine's own turn, to the quarry, the
        // dust road or the truck yard, is a dirt haul road: laid over the
        // spine's straight end (its centreline stops short of it).
        var topTurn = n > 1 && (talk || viaTop || mode_ === 'under');
        var dirtEnds = [];
        function dirtEnd(id) {
          var x1 = at[id].x, x0 = sx + (x1 > sx ? 1 : -1) * 13;
          if (!isDirt(id) || Math.abs(x1 - x0) < 4) return 4;
          dirtEnds.push({ path: pathOf([{ x: x0, y: at[id].y }, { x: x1, y: at[id].y }]), dirt: true });
          return Math.abs(x1 - x0) + 14;
        }
        var c0 = dirtEnd(bot), topDirt = false;
        if (mode_ === 'above') {
          if (n > 1) {
            // The main haul road begins where the top work area's spur meets
            // the spine, so its bend is drawn at its own width (begun just
            // past the narrow spine's bend, both curbs stepped 2 px there,
            // round 5). It sits 2 px towards the spurs: its outer curb runs
            // on from the spine's, and its wider side opens into the spur's
            // junction, where no curb shows.
            var ws = at[top].x > sx ? 1 : -1, wx = snap(sx + ws * 2, 1);
            if (isDirt(top)) {
              // a dirt spur, laid first: the paved surfaces cover its end
              topDirt = true;
              P.roads.unshift({ path: pathOf([{ x: at[top].x, y: at[top].y }, { x: wx - ws * 2, y: at[top].y }]), dirt: true });
            }
            road(spine.concat([{ x: sx, y: yT }]), c0, half + 2, null);
            road([{ x: wx, y: yT }, { x: wx, y: yR }].concat(office.slice(2)), half + 2, 3, null, 12, true);
          } else road(spine.concat(office.slice(1)), c0, 3, null, 12, true);
          piece(roadPath(squareWay(office), 12).pts, col.slice());
        } else {
          if (n > 1) road(spine.concat([{ x: sx, y: yT }, { x: at[top].x, y: yT }]), c0, topTurn ? dirtEnd(top) : 4, null);
          if (office) road(office, mode_ === 'under' ? half + 2 : 4, 3, col.slice(), 12, true);
        }
        dirtEnds.forEach(function (r) { P.roads.push(r); });
        col.forEach(function (id) {
          if (id === bot) return;
          if (id === top && (topTurn || topDirt)) return;       // part of the spine's own turn, or laid already
          if (!isDirt(id)) P.roads.push({ path: P.paths[id], cl0: 4, cl1: half + 2 });
          else {
            // dirt up to the paved spine's surface, never across it
            var e = at[id].x > sx ? 1 : -1;
            P.roads.push({ path: pathOf([{ x: at[id].x, y: at[id].y }, { x: sx + e * W.i / 2, y: at[id].y }]), dirt: true });
          }
        });
        // Each work area's way in.
        col.forEach(function (id) {
          var a = { x: at[id].x, y: at[id].y }, way;
          if (mode_ === 'above') way = roadPath(squareWay([a, { x: sx, y: a.y }].concat(office.slice(1))), 12);
          else if (mode_ === 'under') way = roadPath(squareWay([a, { x: sx, y: a.y }].concat(office)), 12);
          else {
            var legs = [];
            if (id !== top) legs.push(roadPath(squareWay([a, { x: sx, y: a.y }, { x: sx, y: yT }, { x: at[top].x, y: yT }]), 12));
            if (office) legs.push(roadPath(squareWay(office), 12));
            way = legs.length ? joinPaths(legs) : null;
          }
          if (way) P.routes[id] = way;
        });
      });
      // A margin too narrow for a spine clear of its names (a 1024 px
      // window): on the empty console the roads are searched out instead,
      // as on a phone, clear of every name, where that reaches every work
      // area; else the spine stays, at the screen's edge.
      if (cramped && cb) {
        var kept = { roads: P.roads, pieces: P.pieces, paths: P.paths, routes: P.routes, links: P.links };
        P.roads = []; P.pieces = []; P.paths = Object.create(null); P.routes = Object.create(null);
        ringRoads(P);
        var all = P.shown.filter(function (id) { return id !== 'core' && P.pos[id].pw && drawn(P, id); });
        if (all.some(function (id) { return !P.paths[id]; })) { P.roads = kept.roads; P.pieces = kept.pieces; P.paths = kept.paths; P.routes = kept.routes; P.links = kept.links; }
      }
    }
    /* A phone's ring (and a wide sheet): work areas nearest the office
     * first, each gets the clearest square road onto the network: to the
     * office's nearer gate, into the side of a work area already on it, or
     * square onto a road already laid (a T junction). A road leaves its
     * work area at either side or the top (the name is under it). Every way
     * is tried, its cross leg every few pixels, against the drawings, the
     * names, the greeting and the roads already laid; shorter and straighter
     * win a tie. Where only a way behind a name is left (a phone's ring can
     * close the office in with names), the road passes under that name's
     * white plate, as a map's label sits over its road. */
    function ringRoads(P) {
      var W = roadW(P), half = W.o / 2, cb = coreBox(P.pos.core), core = P.pos.core;
      var obstacles = [];
      P.shown.forEach(function (id) {
        var p = P.pos[id];
        if (!p || !drawn(P, id)) return;
        obstacles.push({ id: id, box: id === 'core' && cb ? { l: cb.l - 3, r: cb.r + 3, t: cb.t - 3, b: cb.b + 3 } : padBox(p, 3) });
      });
      // "+n more" is a button, not a map's label: no road passes under it
      // (round 5: one ran through "+4 more" on a 360 x 740 Android ring).
      var mb = P.pos.more && P.shown.indexOf('more') >= 0 ? labelBox(P, 'more') : null;
      if (mb) obstacles.push({ id: 'more', box: { l: mb.l - 3, r: mb.r + 3, t: mb.t - 3, b: mb.b + 3 } });
      var paths = Object.create(null), join = Object.create(null), ways = Object.create(null), plates = platesOf(P);
      var laid = laidGrid(W.o + 3);
      // A way to the office never crosses its yard to reach the far gate
      // (round 5: a road ran over the trailer at 360 x 740): the office is
      // left out of that way's obstacles, so its legs are held clear of the
      // yard here, all but the last, the drive into the gate.
      var yardOut = cb ? { l: cb.l - half + 1, r: cb.r + half - 1, t: cb.t - half + 1, b: cb.b + half - 1 } : null;
      function crossesYard(way) {
        if (!yardOut) return false;
        var lead = dense(way.slice(0, -1), 3), last = dense(way.slice(-2), 3), Y = yardOut;
        for (var i = 0; i < lead.length; i++) { var q = lead[i]; if (q.x > Y.l && q.x < Y.r && q.y > Y.t && q.y < Y.b) return true; }
        // (the gate's own point is 1.5 px in from the fence)
        for (i = 0; i < last.length; i++) { q = last[i]; if (q.x > cb.l + 4 && q.x < cb.r - 4 && q.y > cb.t + 1 && q.y < cb.b - 1) return true; }
        return false;
      }
      // Nor across a work area's own drawing, or the drawing of the work
      // area it runs to (round 6: on a 640 x 360 sheet Quarry's road left
      // the side of its pad, turned up and ran back along the pad's top,
      // over the pit, to a gate level with it). Both are left out of the
      // way's obstacles, so they are held clear here: its own for every leg
      // but the first, the drive out; the other's for every leg but the
      // last, the drive in, or every leg where it tees onto that one's road.
      var outs = Object.create(null);
      function padOut(pid) {
        if (pid in outs) return outs[pid];
        var p = P.pos[pid], B = p && p.pw ? padBox(p) : null;
        return (outs[pid] = B && { l: B.l - half + 1, r: B.r + half - 1, t: B.t - half + 1, b: B.b + half - 1 });
      }
      // (does any of the legs i0 .. i1 - 1 enter the open box? Liang-Barsky)
      function legsIn(way, i0, i1, B) {
        for (var i = i0; i < i1; i++) {
          var a = way[i], dx = way[i + 1].x - a.x, dy = way[i + 1].y - a.y, t0 = 0, t1 = 1, k, p, q, t;
          for (k = 0; k < 4; k++) {
            p = k === 0 ? -dx : k === 1 ? dx : k === 2 ? -dy : dy;
            q = k === 0 ? a.x - B.l : k === 1 ? B.r - a.x : k === 2 ? a.y - B.t : B.b - a.y;
            if (Math.abs(p) < 1e-9) { if (q <= 0) break; continue; }
            t = q / p;
            if (p < 0) { if (t > t0) t0 = t; } else if (t < t1) t1 = t;
            if (t0 >= t1) break;
          }
          if (k === 4) return true;
        }
        return false;
      }
      function crossesOwnPad(way, from, to, onto) {
        var mine = padOut(from), theirs = to !== 'core' ? padOut(to) : null, n = way.length;
        if (mine && legsIn(way, 1, n - 1, mine)) return true;
        return Boolean(theirs && legsIn(way, 0, onto ? n - 1 : n - 2, theirs));
      }
      var order = P.shown.filter(function (id) { var p = P.pos[id]; return id !== 'core' && p && p.pw && drawn(P, id); });
      function far(id) { var p = P.pos[id]; return Math.hypot(p.x - core.x, p.y - core.y); }
      order.sort(function (x, y) { return far(x) - far(y); });
      P.links = [];
      // A probe (a ring or a sheet being seated) stops at the first flaw
      // past its cap: a work area with no road (ten flaws), or a road with a
      // name's or a figure line's edge on it, or over a drawing or a button.
      var flaws = 0, cap = P.probe ? P.probe.cap : Infinity;
      P.flaws = 0; P.flawed = []; P.overs = 0; P.overLines = [];
      for (var oi = 0; oi < order.length; oi++) {
        var id = order[oi], a = P.pos[id], best = null;
        var consider = function (c) {
          var way = c.way, to = c.to, onto = c.onto, base = c.base;
          if (to === 'core' && crossesYard(way)) return;
          if (crossesOwnPad(way, id, to, onto)) return;
          var pts = dense(way, 4), L = { a: id, b: to }, tally = { hard: 0 };
          var bad = clearance({ pts: pts }, L, P, obstacles, half, best ? (best.score - base) / 40 : Infinity, tally);
          if (best && base + bad * 40 >= best.score) return;
          // A plate's end on the road (round 3: "50 POs awaiting" ended on
          // the road into the office's gate on a 390 x 844 ring) is worse
          // than the road passing wholly under it: on its straight legs,
          // then in its rounded bends (round 5: a bend sat under the end of
          // "50 POs awaiting", which the legs alone did not see). These go
          // first: they are cheaper than the crowding, and prune more.
          var edges = edgesOn(way, half, plates), score = base + bad * 40 + edges * 200;
          if (best && score >= best.score) return;
          // Wholly under a name or a figure line: allowed, as a map's label
          // sits across its road, but a way clear of every plate is taken
          // where there is one (n9).
          if (underPlate(way, half, plates)) { score += 150; if (best && score >= best.score) return; }
          if (way.length > 2) {
            var be = bendEdges(way, half, plates);
            edges += be; score += be * 200;
            if (best && score >= best.score) return;
          }
          score += laid.crowd(pts, best ? (best.score - score) / 3 : Infinity) * 3;
          if (!best || score < best.score) best = { way: way, score: score, bad: bad, to: to, onto: onto, edges: edges, hard: tally.hard };
        };
        // Every way: to the office's gates, to the sides of the work areas
        // already on, square onto a road already laid. Shortest and
        // straightest first, so once one is clear the rest, longer, are
        // not walked at all.
        var cands = [];
        var add = function (way, to, onto) {
          // no jog: a leg between two bends shorter than a road is wide
          for (var i = 2; i < way.length - 1; i++) if (Math.abs(way[i].x - way[i - 1].x) + Math.abs(way[i].y - way[i - 1].y) < 12) return;
          cands.push({ way: way, to: to, onto: onto, base: legsOf(way) * 0.15 + (way.length - 2) * 6 });
        };
        [{ id: 'core' }].concat(Object.keys(paths).map(function (k) { return { id: k }; })).forEach(function (t) {
          ringWays(P, { a: id, b: t.id }, a, P.pos[t.id], cb).forEach(function (way) { add(way, t.id, null); });
        });
        Object.keys(ways).forEach(function (owner) {
          teeWays(P, a, ways[owner]).forEach(function (w2) { add(w2, owner, w2[w2.length - 1]); });
        });
        cands.sort(function (x, y) { return x.base - y.base; });
        for (var ci = 0; ci < cands.length && !(best && cands[ci].base >= best.score); ci++) consider(cands[ci]);
        if (!best || best.bad >= 60) {               // only through a drawing: none
          flaws += 10; P.flawed.push(id);
          if (flaws > cap) break;
          continue;
        }
        if (best.edges || best.hard) { flaws++; P.flawed.push(id); if (flaws > cap) break; }
        // A road wholly under a name or a figure line is no flaw (a map's
        // label sits across its road), but the seating search takes one
        // with none where it finds one (n9: "50 POs awaiting" lay across
        // the left road on a 390 x 844 ring and an 844 x 390 sheet).
        // (and whose figure line it is, where it is one: the search may
        // put that line on two lines)
        var under = underPlate(best.way, half, plates);
        if (under) { P.overs++; if (under.line && P.overLines.indexOf(under.line) < 0) P.overLines.push(under.line); }
        paths[id] = roadPath(best.way, 7, 3);
        ways[id] = best.way;
        var at = null;
        if (best.onto) {
          var own = paths[best.to].pts, k = 0, d = Infinity;
          own.forEach(function (q, i) { var e = Math.hypot(q.x - best.onto.x, q.y - best.onto.y); if (e < d) { d = e; k = i; } });
          at = k;
        }
        join[id] = { to: best.to, idx: at };
        laid.add(dense(best.way, 3));
        P.links.push({ a: id, b: best.to });
      }
      P.flaws = flaws;
      P.paths = paths;
      if (P.probe && flaws) return;
      function up(o) { return join[o] && join[o].to; }
      Object.keys(paths).forEach(function (id) {
        var users = [];
        P.shown.forEach(function (o) { var at = o, g = 0; while (at && at !== 'core' && g++ < 20) { if (at === id) { users.push(o); break; } at = up(at); } });
        var j = join[id];
        var dirt = isDirt(id) && users.length === 1;
        // a dirt road onto a paved one stops at its surface
        var drawnPath = dirt && j.idx != null ? pathOf(subPts(paths[id], 0, W.i / 2)) : paths[id];
        P.roads.push({ path: drawnPath, cl0: 4, cl1: j.to === 'core' ? 3 : j.idx != null ? half + 1 : 4, dirt: dirt });
        P.pieces.push({ pts: paths[id].pts, users: users });
      });
      Object.keys(paths).forEach(function (id) {
        var parts = [paths[id]], j = join[id], guard = 0;
        while (j && j.to !== 'core' && paths[j.to] && guard++ < 20) {
          parts.push(j.idx == null ? paths[j.to] : pathOf(paths[j.to].pts.slice(j.idx)));
          j = join[j.to];
        }
        P.routes[id] = joinPaths(parts);
      });
    }
    /* The names' and figure lines' own plates, each as wide as its words
     * (as placeDom shows them), for where a road meets them. */
    function platesOf(P) {
      var out = [], small = P.compact;
      P.shown.forEach(function (id) {
        if (id === 'core' && !coreButton(P)) return;
        var p = P.pos[id], m = S.byId[id];
        if (!p || !m) return;
        var dims = hitDims(p), top = p.y + dims.h / 2 + dims.gap, nh = small ? 19 : 20;
        var name = id === 'core' ? 'Everything' : m.kind === 'more' ? '+' + P.more + ' more' : nameOf(m, P);
        // (the label's 8 px padding either side, a division's 7 px key and
        // its gap, an amber dot and its gap; a line's 6 px either side)
        var nw = textW(name, small ? 11.5 : 12.5) + (m.kind === 'div' ? 29 + (attentionOf(m).length ? 12 : 0) : 16);
        out.push({ l: p.x - nw / 2, r: p.x + nw / 2, t: top, b: top + nh });
        var line = restingLine(m).t, two = wrapOf(P, id, line);
        if (!line) return;
        var w2 = (two ? Math.max(textW(two.a, 11, 400), textW(two.b, 11, 400)) : textW(line, 11, 400)) + 12;
        out.push({ l: p.x - w2 / 2, r: p.x + w2 / 2, t: top + nh, b: top + nh + (two ? 31 : 16), line: id });
      });
      return out;
    }
    /* How many points (every 3 px) of a square way have a plate's edge
     * along the road, within 3 px of a curb: neither clear of the road nor
     * over the whole of it (a label over its road, as a map has it). */
    function edgesOn(way, half, plates) {
      var n = 0, g = 3, l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      way.forEach(function (q) { l = Math.min(l, q.x); r = Math.max(r, q.x); t = Math.min(t, q.y); b = Math.max(b, q.y); });
      // only the plates near the way
      plates = plates.filter(function (K) { return K.r >= l - half - g && K.l <= r + half + g && K.b >= t - half - g && K.t <= b + half + g; });
      if (!plates.length) return 0;
      for (var i = 1; i < way.length; i++) {
        var a = way[i - 1], b = way[i], vert = Math.abs(a.x - b.x) < 0.5, k = Math.max(1, Math.round((Math.abs(a.x - b.x) + Math.abs(a.y - b.y)) / 3));
        for (var j = i > 1 ? 1 : 0; j <= k; j++) {
          var x = a.x + (b.x - a.x) * j / k, y = a.y + (b.y - a.y) * j / k;
          for (var q = 0; q < plates.length; q++) {
            var K = plates[q], lo = (vert ? x : y) - half - g, hi = (vert ? x : y) + half + g;
            var s0 = vert ? K.l : K.t, s1 = vert ? K.r : K.b;
            if (vert ? (y < K.t || y > K.b) : (x < K.l || x > K.r)) continue;
            if (s1 <= lo || s0 >= hi || (s0 <= lo && s1 >= hi)) continue;
            n++; break;
          }
        }
      }
      return n;
    }
    /* The plate a square way runs under anywhere along its legs (the plate
     * over the road's whole width there and 2 px either side), or null. */
    function underPlate(way, half, plates) {
      var h = half + 2;
      for (var i = 1; i < way.length; i++) {
        var a = way[i - 1], b = way[i], vert = Math.abs(a.x - b.x) < 0.5;
        var x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
        for (var q = 0; q < plates.length; q++) {
          var K = plates[q];
          if (vert ? (K.b <= y0 || K.t >= y1 || K.l > a.x - h || K.r < a.x + h) : (K.r <= x0 || K.l >= x1 || K.t > a.y - h || K.b < a.y + h)) continue;
          return K;
        }
      }
      return null;
    }
    /* The same along a way's rounded bends (as roadPath draws them, radius
     * 7, eight steps): at each point the road's cross-section (its width
     * and 3 px either side, square to the road there) partly over a plate
     * is a plate's edge on the road. */
    function bendEdges(way, half, plates) {
      var n = 0, h = half + 3;
      for (var i = 1; i < way.length - 1; i++) {
        var a = way[i - 1], b = way[i], c = way[i + 1];
        var d1 = Math.hypot(b.x - a.x, b.y - a.y) || 1, d2 = Math.hypot(c.x - b.x, c.y - b.y) || 1, r = Math.min(7, d1 / 2, d2 / 2);
        var near = plates.filter(function (K) { return K.r >= b.x - r - h && K.l <= b.x + r + h && K.b >= b.y - r - h && K.t <= b.y + r + h; });
        if (!near.length) continue;
        var t1x = b.x - (b.x - a.x) / d1 * r, t1y = b.y - (b.y - a.y) / d1 * r, t2x = b.x + (c.x - b.x) / d2 * r, t2y = b.y + (c.y - b.y) / d2 * r;
        for (var k = 1; k < 8; k++) {
          var t = k / 8, mt = 1 - t;
          var x = mt * mt * t1x + 2 * mt * t * b.x + t * t * t2x, y = mt * mt * t1y + 2 * mt * t * b.y + t * t * t2y;
          var tx = 2 * mt * (b.x - t1x) + 2 * t * (t2x - b.x), ty = 2 * mt * (b.y - t1y) + 2 * t * (t2y - b.y), tl = Math.hypot(tx, ty) || 1;
          if (near.some(function (K) { return crossPart(x, y, -ty / tl, tx / tl, h, K); })) n++;
        }
      }
      return n;
    }
    // Whether the segment from (x,y) - (nx,ny)*h to (x,y) + (nx,ny)*h lies
    // partly, not wholly, in the box K (clipped, Liang-Barsky).
    function crossPart(x, y, nx, ny, h, K) {
      var x0 = x - nx * h, y0 = y - ny * h, dx = 2 * nx * h, dy = 2 * ny * h, t0 = 0, t1 = 1;
      var pp = [-dx, dx, -dy, dy], qq = [x0 - K.l, K.r - x0, y0 - K.t, K.b - y0];
      for (var i = 0; i < 4; i++) {
        if (Math.abs(pp[i]) < 1e-9) { if (qq[i] < 0) return false; continue; }
        var v = qq[i] / pp[i];
        if (pp[i] < 0) { if (v > t0) t0 = v; } else if (v < t1) t1 = v;
        if (t0 > t1) return false;
      }
      return t1 - t0 > 1e-6 && t1 - t0 < 0.999;
    }
    /* Square ways from work area a onto the road `way` (its corners): a
     * straight run into it where it passes level with a side (or over the
     * top), else one bend; never within 14 px of the road's own bends. */
    function teeWays(P, a, way) {
      var out = [], from = sidesOf(a), step = 6;
      function before(s, v, at) { return s === 'l' ? v <= at - 10 : v >= at + 10; }
      for (var i = 1; i < way.length; i++) {
        var p0 = way[i - 1], p1 = way[i], vert = Math.abs(p0.x - p1.x) < 0.5;
        var lo = vert ? Math.min(p0.y, p1.y) + 14 : Math.min(p0.x, p1.x) + 14, hi = vert ? Math.max(p0.y, p1.y) - 14 : Math.max(p0.x, p1.x) - 14;
        if (hi < lo) continue;
        from.forEach(function (e) {
          if (vert) {
            var sx = p0.x;
            if (e.s !== 't') {
              if (e.y >= lo && e.y <= hi && before(e.s, sx, e.x)) out.push([e, { x: sx, y: e.y }]);
            } else {
              for (var ty = lo; ty <= hi; ty += step) { var Ty = snap(ty, 1); if (Ty < e.y - 10) out.push([e, { x: e.x, y: Ty }, { x: sx, y: Ty }]); }
            }
          } else {
            var sy = p0.y;
            if (e.s === 't') {
              if (e.x >= lo && e.x <= hi && sy < e.y - 10) out.push([e, { x: e.x, y: sy }]);
            } else if (Math.abs(e.y - sy) > 10) {
              for (var tx = lo; tx <= hi; tx += step) { var Tx = snap(tx, 1); if (before(e.s, Tx, e.x)) out.push([e, { x: Tx, y: e.y }, { x: Tx, y: sy }]); }
            }
          }
        });
      }
      return out;
    }
    /* Where a road may leave (or come into) a work area: the middle of
     * either side, or of the top; s: the side. */
    function sidesOf(p) {
      var x = Math.round(p.x), y = snap(Math.round(p.y), 1), hw = p.pw / 2, hh = p.ph / 2;
      return [{ x: x - hw + 1.5, y: y, s: 'l' }, { x: x + hw - 1.5, y: y, s: 'r' }, { x: snap(x, 1), y: Math.round(p.y) - hh + 1.5, s: 't' }];
    }
    /* Every square way from work area a to b (or to the office's gates). */
    function ringWays(P, L, a, b, cb) {
      var out = [], from = sidesOf(a), to;
      if (L.b === 'core') {
        if (!cb) return out;
        to = ['l', 'r'].map(function (sd) { var g = corePort(cb, a, sd); return { x: g.x - g.nx * 1.5, y: snap(g.y, 1), s: sd }; });
      } else {
        if (!b.pw) return out;
        to = sidesOf(b);
      }
      var step = Math.max(5, Math.round(S.w / 80)), top = P.sheet ? 50 : P.R.top + 10;
      function before(s, v, at) { return s === 'l' ? v <= at - 10 : v >= at + 10; }   // v on side s of at
      from.forEach(function (e) {
        to.forEach(function (t) {
          if (e.s !== 't' && t.s !== 't') {
            if (Math.abs(e.y - t.y) < 3) {
              // level, or a pixel or two off: straight across
              if (e.s !== t.s && before(e.s, t.x, e.x) && before(t.s, e.x, t.x)) out.push([e, { x: t.x, y: e.y }]);
              return;
            }
            for (var X = 8; X < S.w - 8; X += step) {
              var X1 = snap(X, 1);
              if (before(e.s, X1, e.x) && before(t.s, X1, t.x)) out.push([e, { x: X1, y: e.y }, { x: X1, y: t.y }, t]);
            }
          } else if (e.s === 't' && t.s !== 't') {
            if (t.y <= e.y - 10 && before(t.s, e.x, t.x)) out.push([e, { x: e.x, y: t.y }, t]);
          } else if (e.s !== 't' && t.s === 't') {
            if (e.y <= t.y - 10 && before(e.s, t.x, e.x)) out.push([e, { x: t.x, y: e.y }, t]);
          } else {
            for (var Y = top; Y < Math.min(e.y, t.y) - 10; Y += step) {
              var Y1 = snap(Y, 1);
              out.push([e, { x: e.x, y: Y1 }, { x: t.x, y: Y1 }, t]);
            }
          }
        });
      });
      return out;
    }
    /* Points every `step` px along a square way. */
    function dense(way, step) {
      var pts = [way[0]];
      for (var i = 1; i < way.length; i++) {
        var a = way[i - 1], b = way[i], d = Math.hypot(b.x - a.x, b.y - a.y), n = Math.max(1, Math.round(d / step));
        for (var j = 1; j <= n; j++) pts.push({ x: a.x + (b.x - a.x) * j / n, y: a.y + (b.y - a.y) * j / n });
      }
      return pts;
    }
    function legsOf(way) { var d = 0; for (var i = 1; i < way.length; i++) d += Math.abs(way[i].x - way[i - 1].x) + Math.abs(way[i].y - way[i - 1].y); return d; }
    /* The roads already laid, their points kept in a grid of cells d px or
     * more across, so a point is checked only against those in its own and
     * the eight cells round it. crowd(): how much of a way runs on (or
     * across) them, its last stretch (where it joins) not counted, and no
     * further than `limit` (a way already worse than the best is not
     * counted to the end: every point against every laid point made a
     * phone's ring cost three times the neuron map's, round 5). */
    function laidGrid(d) {
      var C = Math.max(16, Math.ceil(d)), cells = Object.create(null), d2 = d * d;
      function key(cx, cy) { return (cx + 64) * 8192 + cy + 64; }
      return {
        add: function (pts) {
          pts.forEach(function (q) { var k = key(Math.floor(q.x / C), Math.floor(q.y / C)); (cells[k] || (cells[k] = [])).push(q); });
        },
        crowd: function (pts, limit) {
          var n = 0;
          for (var i = 0; i < pts.length - 8; i++) {
            var q = pts[i], cx = Math.floor(q.x / C), cy = Math.floor(q.y / C), hit = false;
            for (var gx = cx - 1; gx <= cx + 1 && !hit; gx++) for (var gy = cy - 1; gy <= cy + 1 && !hit; gy++) {
              var L = cells[key(gx, gy)];
              if (!L) continue;
              for (var j = 0; j < L.length; j++) { var dx = L[j].x - q.x, dy = L[j].y - q.y; if (dx * dx + dy * dy < d2) { hit = true; break; } }
            }
            if (hit && ++n > limit) return n;
          }
          return n;
        }
      };
    }
    function clearance(path, L, P, obstacles, half, limit, tally) {
      var bad = 0, R = P.R, keep = P.keep || [], m = half || 0;
      var hello = P.mode === 'home' && R.hello && !P.sheet ? grow1(R.hello, 10) : null;
      // only the drawings and names within reach of this way
      var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (var e = 1; e < path.pts.length - 1; e++) { var pe = path.pts[e]; if (pe.x < x0) x0 = pe.x; if (pe.x > x1) x1 = pe.x; if (pe.y < y0) y0 = pe.y; if (pe.y > y1) y1 = pe.y; }
      obstacles = obstacles.filter(function (ob) { var B = ob.box; return ob.id !== L.a && ob.id !== L.b && B.r + m > x0 && B.l - m < x1 && B.b + m > y0 && B.t - m < y1; });
      keep = keep.filter(function (K) { return K.r + m > x0 && K.l - m < x1 && K.b + m > y0 && K.t - m < y1; });
      for (var i = 1; i < path.pts.length - 1; i++) {
        var q = path.pts[i];
        for (var o = 0; o < obstacles.length; o++) {
          var B = obstacles[o].box;
          if (q.x > B.l - m && q.x < B.r + m && q.y > B.t - m && q.y < B.b + m) { bad += 12; if (tally) tally.hard++; }
        }
        // Under a name, a figure line or the Library chip: never.
        for (var j = 0; j < keep.length; j++) { var K = keep[j]; if (q.x > K.l - m && q.x < K.r + m && q.y > K.t - m && q.y < K.b + m) bad += 4 * K.w; }
        // Clear of the bar: not hugging its rule.
        if (!P.sheet && q.y < R.top + 6 + m) bad += 4;
        if (hello && q.x > hello.left && q.x < hello.right && q.y > hello.top && q.y < hello.bottom) bad += 6;
        if (q.x < m + 2 || q.x > S.w - m - 2) bad += 4;
        if (bad > limit) return bad;
      }
      return bad;
    }

    // ── Pre-rendered layers ──
    /* The base: the survey grid, the work areas, the office and the haul
     * roads, at the device's own resolution, on a transparent canvas (the
     * page's white and the frames under it show through). Rendered once per
     * layout; it sits still, as a drawing sheet does. The reading column is
     * plain white: nothing is drawn in it but the office above the greeting. */
    /* The base is drawn off screen and handed to the on-screen canvas as one
     * finished bitmap. A canvas drawn into directly keeps its thousands of
     * strokes as a list Chromium may replay whenever it re-rasters; a bitmap
     * it only composites. */
    var offOK = typeof OffscreenCanvas === 'function' && typeof window.ImageBitmapRenderingContext === 'function';
    function presentBase(cv, src) {
      if (offOK && src.transferToImageBitmap) {
        try {
          var br = cv.__br || (cv.__br = cv.getContext('bitmaprenderer'));
          if (br) { br.transferFromImageBitmap(src.transferToImageBitmap()); return; }
        } catch (e) { offOK = false; }
      }
      var c2 = cv.__2d || (cv.__2d = cv.getContext('2d'));
      if (c2) { c2.setTransform(1, 0, 0, 1, 0, 0); c2.clearRect(0, 0, cv.width, cv.height); c2.drawImage(src, 0, 0); }
    }
    /* Survey control: a benchmark (a triangle round a point) just off each
     * outer corner of the plan, where it lands clear of every name, work
     * area, road, the greeting, the prompt and the bar. Nothing repeats
     * across the white: four marks at most. */
    function controlMarks(c, P, colRect, hello, cb) {
      var R = P.R, keep = P.keep || [], top = P.sheet ? 56 : R.top + 14;
      var foot = R.foot && !P.sheet ? grow1(R.foot, 14) : null, scope = R.scope && !P.sheet ? grow1(R.scope, 10) : null;
      var boxes = [];
      P.shown.forEach(function (id) { var p = P.pos[id]; if (p && p.pw && drawn(P, id)) boxes.push(padBox(p)); });
      if (cb) boxes.push({ l: cb.l, r: cb.r, t: cb.t, b: cb.b });
      var pts = [];
      (P.roads || []).forEach(function (r) { r.path.pts.forEach(function (q) { pts.push(q); }); });
      if (!boxes.length) return;
      var half = roadW(P).o / 2 + 2, L = 1e9, T = 1e9, Rr = -1e9, B = -1e9;
      boxes.forEach(function (b) { L = Math.min(L, b.l); T = Math.min(T, b.t); Rr = Math.max(Rr, b.r); B = Math.max(B, b.b); });
      pts.forEach(function (q) { L = Math.min(L, q.x - half); T = Math.min(T, q.y - half); Rr = Math.max(Rr, q.x + half); B = Math.max(B, q.y + half); });
      var g = 16, s = 5;
      function clear(x, y) {
        var b = { l: x - s - 6, r: x + s + 6, t: y - s - 6, b: y + s + 6 };
        if (b.t < top || b.l < 4 || b.r > S.w - 4 || b.b > S.h - 4) return false;
        var over = function (o) { return o && b.l < o.r && b.r > o.l && b.t < o.b && b.b > o.t; };
        var overR = function (o) { return o && b.l < o.right && b.r > o.left && b.t < o.bottom && b.b > o.top; };
        if (colRect && b.r > colRect.l && b.l < colRect.r && b.b > colRect.t) return false;
        if (overR(hello) || overR(foot) || overR(scope)) return false;
        if (keep.some(over) || boxes.some(function (o) { return over({ l: o.l - 4, r: o.r + 4, t: o.t - 4, b: o.b + 4 }); })) return false;
        return !pts.some(function (q) { return q.x > b.l - half && q.x < b.r + half && q.y > b.t - half && q.y < b.b + half; });
      }
      [[L, T, -1, -1], [Rr, T, 1, -1], [L, B, -1, 1], [Rr, B, 1, 1]].forEach(function (k) {
        // just off the corner, else beside it (in under the bar), else below or above it
        var tries = [[k[0] + k[2] * g, k[1] + k[3] * g], [k[0] + k[2] * g, k[1] - k[3] * g], [k[0] - k[2] * g, k[1] + k[3] * g]];
        for (var i = 0; i < tries.length; i++) {
          var x = Math.round(tries[i][0]), y = Math.round(tries[i][1]);
          if (!clear(x, y)) continue;
          c.beginPath(); c.moveTo(x, y - s); c.lineTo(x + s * 0.92, y + s * 0.6); c.lineTo(x - s * 0.92, y + s * 0.6); c.closePath();
          c.fillStyle = css(WHITE_RGB, 1); c.fill(); c.lineJoin = 'miter'; ink(c, LINE, 1);
          fillBox(c, x - 1, y - 0.5, 2, 2, LINE_DEEP);
          return;
        }
      });
    }
    /* A north arrow and a scale bar in the left margin's foot, where it is
     * clear of every name, work area and road; none on a narrow margin. */
    function northArrow(c, P) {
      var x = 30, y = Math.round(S.h - 34);
      var B = { l: x - 14, r: x + 104, t: y - 30, b: y + 14 };
      if (B.r > P.margin - GUTTER - 8) return;
      var hit_ = function (b) { return b.l < B.r && b.r > B.l && b.t < B.b && b.b > B.t; };
      if ((P.keep || []).some(hit_)) return;
      if (P.shown.some(function (id) { var p = P.pos[id]; return p && p.pw && hit_(padBox(p, 6)); })) return;
      if ((P.roads || []).some(function (r) { return r.path.pts.some(function (q) { return q.x > B.l - 10 && q.x < B.r + 10 && q.y > B.t - 10 && q.y < B.b + 10; }); })) return;
      c.beginPath(); c.arc(x, y, 9.5, 0, Math.PI * 2); ink(c, LINE_FINE, 1);
      c.beginPath(); c.moveTo(x, y - 13); c.lineTo(x - 4.5, y + 6); c.lineTo(x, y + 2.5); c.closePath();
      c.fillStyle = css(LINE_DEEP, 1); c.fill();
      c.beginPath(); c.moveTo(x, y - 13); c.lineTo(x + 4.5, y + 6); c.lineTo(x, y + 2.5); c.closePath();
      c.fillStyle = css(WHITE_RGB, 1); c.fill(); c.lineJoin = 'miter'; ink(c, LINE_DEEP, 1);
      c.font = '600 9px ' + F; c.fillStyle = css(LINE_DEEP, 1); c.textAlign = 'center'; c.textBaseline = 'alphabetic';
      c.fillText('N', x, y - 16);
      var sx = x + 24, sy = y + 1, bw = 16;
      for (var i = 0; i < 4; i++) fillBox(c, sx + i * bw, sy, bw, 4, i % 2 ? WHITE_RGB : LINE_DEEP);
      rectLine(c, sx, sy, bw * 4, 4, LINE_DEEP, 1);
      c.font = '500 8.5px ' + F; c.fillStyle = css(LINE, 1);
      c.textAlign = 'left'; c.fillText('0', sx - 1, sy - 4);
      c.textAlign = 'right'; c.fillText('100 FT', sx + bw * 4 + 1, sy - 4);
    }
    var scratch = null, veilMask = null;
    function renderBase(P, cv) {
      if (P.tiles) {
        // The tiles sheet is plain white: no picture, no pixels held for one.
        if (cv.__2d) offOK = false;
        cv.width = cv.height = 1;
        S.renders++;
        return;
      }
      var pad = DRIFT_PAD;
      var pw = Math.round((S.w + pad * 2) * S.dpr), ph = Math.round((S.h + pad * 2) * S.dpr);
      // A canvas holds one kind of context: an older browser that drew in 2D
      // keeps 2D.
      if (cv.__2d) offOK = false;
      cv.width = pw; cv.height = ph;
      cv.style.width = (S.w + pad * 2) + 'px'; cv.style.height = (S.h + pad * 2) + 'px';
      if (!scratch || (offOK && !scratch.transferToImageBitmap)) scratch = offOK ? new OffscreenCanvas(pw, ph) : doc.createElement('canvas');
      scratch.width = pw; scratch.height = ph;
      var c = scratch.getContext('2d');
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, pw, ph);
      c.setTransform(S.dpr, 0, 0, S.dpr, pad * S.dpr, pad * S.dpr);
      c.globalCompositeOperation = 'source-over';
      DPR = S.dpr;
      var R = P.R, talk = P.mode === 'talk';
      var colRect = !P.compact && talk ? { l: P.margin - GUTTER - 36, r: S.w - P.margin + GUTTER + 36, t: R.top } : null;
      var hello = !talk && R.hello && !P.sheet ? grow1(R.hello, 14) : null;
      var cb = drawn(P, 'core') ? coreBox(P.pos.core) : null;
      // The work areas and the office, then the roads, which cut their gates.
      P.shown.forEach(function (id) {
        var n = S.byId[id], p = P.pos[id];
        if (!n || !p || !drawn(P, id)) return;
        if (n.kind === 'core') {
          // The office's drive aisle stands for its branches: the pickup
          // that runs it while an answer is worked out drives along it.
          if (cb) { P.geo[id] = { branches: coreYard(cb, p), yard: cb }; drawOffice(c, cb, n.hue, P.compact); }
          return;
        }
        if (!p.pw) return;
        P.geo[id] = { branches: [] };
        drawPad(c, n, p, P.compact);
      });
      drawRoads(c, P.roads || [], roadW(P));
      P.shown.forEach(function (id) {
        var n = S.byId[id], p = P.pos[id];
        if (!n || !p) return;
        (P.tips[id] || []).forEach(function (t) { drawTip(c, n.kind, p.x + t.x, p.y + t.y, n.hue); });
      });
      if (!P.compact) { controlMarks(c, P, colRect, hello, cb); northArrow(c, P); }
      presentBase(cv, scratch);
      S.renders++;
    }

    /* The veil: white laid over the scene, so it only ever lightens a line,
     * never softens one. On a wide screen the map already keeps out of the
     * reading column, the greeting and the prompt, so the veil is drawn only
     * to dim the work areas a focus leaves out; with no focus its canvas holds
     * no pixels at all (round 2: it was a full canvas, and its soft edges
     * showed as faint bands beside the column). A phone keeps it: its ring
     * sits behind the greeting, and its sheet's dock fades. CSS-pixel
     * resolution: smooth gradients, scaled by CSS. */
    function renderVeil(P) {
      var c = veilCtx, bg = rgbOf(BG), R = P.R, talk = P.mode === 'talk';
      var dims = anyFocus() && !(P.compact && talk && !P.sheet) && !P.tiles && !P.list;
      var phone = P.compact && !P.tiles && !P.list && !(talk && !P.sheet);
      if (!dims && litCv.width) { litCv.width = 0; litCv.height = 0; }
      if (!dims && !phone) {
        if (veil.width) { veil.width = 0; veil.height = 0; }
        return;
      }
      // The wash at CSS pixels (it only lightens); a narrowed question's
      // roads on their own canvas at the device's ratio, below.
      var sc = VEIL_SCALE, w = Math.ceil(S.w * sc), h = Math.ceil(S.h * sc);
      if (veil.width !== w || veil.height !== h) { veil.width = w; veil.height = h; }
      veil.style.width = S.w + 'px'; veil.style.height = S.h + 'px';
      c.setTransform(sc, 0, 0, sc, 0, 0);
      c.clearRect(0, 0, S.w, S.h);
      if (phone) {
        if (!P.ring && !P.sheet) { c.fillStyle = css(bg, 0.82); c.fillRect(0, 0, S.w, S.h); }
        else if (R.hello && !P.sheet) {
          var hb = R.hello, cx = hb.left + hb.width / 2, cy = hb.top + hb.height / 2;
          var rx = Math.min(hb.width, COLUMN) / 2 + 70, ry = hb.height / 2 + 50;
          c.save(); c.translate(cx, cy); c.scale(rx / ry, 1);
          var rg = c.createRadialGradient(0, 0, 0, 0, 0, ry);
          rg.addColorStop(0, css(bg, 0.88)); rg.addColorStop(0.7, css(bg, 0.72)); rg.addColorStop(1, css(bg, 0));
          c.fillStyle = rg; c.fillRect(-ry, -ry, ry * 2, ry * 2);
          c.restore();
        }
        if (P.sheet && P.dock === 'bottom') {
          var dy = P.region.y1 + 6;
          var dg = c.createLinearGradient(0, dy - 20, 0, dy + 20);
          dg.addColorStop(0, css(bg, 0)); dg.addColorStop(1, css(bg, 0.92));
          c.fillStyle = dg; c.fillRect(0, dy - 20, S.w, S.h - dy + 20);
        }
      }
      // A narrowed question washes out every work area and every stretch of
      // road it leaves out (one even wash: their union, laid once), and
      // draws the chosen work areas' ways in again on top, the surface
      // tinted and a solid green centreline: the route reads from across
      // the room.
      if (dims) {
        var W = roadW(P), hot = [];
        S.nodes.forEach(function (m) { if (m.shown && isFocused(m)) hot.push(m.id); });
        var mk = veilMask || (veilMask = doc.createElement('canvas'));
        if (mk.width !== w || mk.height !== h) { mk.width = w; mk.height = h; }
        var m2 = mk.getContext('2d');
        m2.setTransform(1, 0, 0, 1, 0, 0); m2.clearRect(0, 0, w, h); m2.setTransform(sc, 0, 0, sc, 0, 0);
        m2.fillStyle = '#fff'; m2.strokeStyle = '#fff';
        P.shown.forEach(function (id) {
          var n = S.byId[id], p = P.pos[id];
          if (!n || !p || !p.pw || n.kind === 'core' || n.kind === 'more' || isFocused(n)) return;
          var b = padBox(p, 5);
          m2.fillRect(b.l, b.t, b.r - b.l, b.b - b.t);
          (P.tips[id] || []).forEach(function (t) { m2.fillRect(Math.round(p.x + t.x) - 9, Math.round(p.y + t.y) - 8, 18, 16); });
        });
        m2.beginPath();
        (P.pieces || []).forEach(function (pc) {
          if (pc.users.some(function (u) { return hot.indexOf(u) >= 0; })) return;
          pc.pts.forEach(function (q, i) { if (i) m2.lineTo(q.x, q.y); else m2.moveTo(q.x, q.y); });
        });
        m2.lineWidth = W.o + 2; m2.lineCap = 'round'; m2.lineJoin = 'round'; m2.stroke();
        c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 0.66; c.drawImage(mk, 0, 0); c.globalAlpha = 1;
        var lit = hot.map(function (id) { return P.routes[id]; }).filter(Boolean);
        // ...the main haul road into the office's gate at its own width.
        var wide = (P.roads || []).filter(function (r) {
          if (!r.wide) return false;
          var e = r.path.pts[r.path.pts.length - 1];
          return lit.some(function (q) { var f = q.pts[q.pts.length - 1]; return Math.abs(f.x - e.x) < 2 && Math.abs(f.y - e.y) < 2; });
        });
        // Their canvas: the box round them, on whole CSS pixels, at the
        // device's ratio, so they are as crisp as the picture under them.
        var bx = { l: 1e9, t: 1e9, r: -1e9, b: -1e9 }, pad = W.o / 2 + 6;
        lit.concat(wide.map(function (r) { return r.path; })).forEach(function (q) {
          q.pts.forEach(function (pt) { bx.l = Math.min(bx.l, pt.x); bx.t = Math.min(bx.t, pt.y); bx.r = Math.max(bx.r, pt.x); bx.b = Math.max(bx.b, pt.y); });
        });
        if (bx.r < bx.l) { if (litCv.width) { litCv.width = 0; litCv.height = 0; } return; }
        var ll = Math.max(0, Math.floor(bx.l - pad)), lt = Math.max(0, Math.floor(bx.t - pad));
        var lw2 = Math.min(S.w, Math.ceil(bx.r + pad)) - ll, lh2 = Math.min(S.h, Math.ceil(bx.b + pad)) - lt, ds = S.dpr;
        if (litCv.width !== Math.ceil(lw2 * ds) || litCv.height !== Math.ceil(lh2 * ds)) { litCv.width = Math.ceil(lw2 * ds); litCv.height = Math.ceil(lh2 * ds); }
        litCv.style.left = ll + 'px'; litCv.style.top = lt + 'px'; litCv.style.width = lw2 + 'px'; litCv.style.height = lh2 + 'px';
        c = litCtx;
        c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, litCv.width, litCv.height);
        c.setTransform(ds, 0, 0, ds, -ll * ds, -lt * ds);
        DPR = ds;
        c.lineCap = 'butt'; c.lineJoin = 'round';
        wide.forEach(function (r) { trace(c, r.path.pts); c.lineWidth = W.o + 4; c.strokeStyle = css(LINE, 1); c.stroke(); });
        lit.forEach(function (r) { trace(c, r.pts); c.lineWidth = W.o; c.strokeStyle = css(LINE, 1); c.stroke(); });
        wide.forEach(function (r) { trace(c, r.path.pts); c.lineWidth = W.i + 4; c.strokeStyle = css(mix(ROAD_RGB, GREEN_SOFT, 0.09), 1); c.stroke(); });
        lit.forEach(function (r) { trace(c, r.pts); c.lineWidth = W.i; c.strokeStyle = css(mix(ROAD_RGB, GREEN_SOFT, 0.09), 1); c.stroke(); });
        lit.forEach(function (r) {
          var pts = subPts(r, 4, 3);
          if (pts.length < 2) return;
          trace(c, pts); c.lineWidth = 2; c.strokeStyle = css(GREEN_SOFT, 1); c.stroke();
        });
      }
    }

    // ── Positions of the DOM parts ──
    function placeDom(P) {
      var compactLabels = P.compact;
      layer.classList.toggle('mn-compact', compactLabels);
      layer.classList.toggle('mn-list', Boolean(P.list));
      layer.classList.toggle('mn-tiles', Boolean(P.tiles));
      layer.classList.toggle('mn-side', Boolean(P.tiles && P.dock === 'side'));
      S.nodes.forEach(function (n) {
        var p = P.pos[n.id];
        n.shown = Boolean(p);
        // The core is a button ("Everything") where there is something to
        // narrow, or to say the divisions could not be read; not on the mark.
        if (n.kind === 'core') n.shown = coreButton(P);
        if (n.kind === 'more') { n.name = n.short = '+' + P.more + ' more'; }
        if (p) { n.x = p.x; n.y = p.y; n.r = p.r; }
        n.tips = P.tips[n.id] || [];
        var bb = n.kind === 'core' ? coreBox(p) : null;
        if (n.glowEl) {
          var g = n.glowEl;
          // Only a hovered or chosen work area (and the office while an
          // answer is worked out) shows its frame: a flat band 5 px round the
          // drawing, under it, so it never crosses a line.
          g.style.display = p && (n.kind !== 'more') && !P.tiles && !P.list ? '' : 'none';
          var gw, gh, gx, gy;
          if (bb) { gw = bb.w + 12; gh = bb.h + 12; gx = bb.cx; gy = bb.cy; }
          else if (p && p.pw) { gw = p.pw + 10; gh = p.ph + 10; gx = Math.round(p.x); gy = Math.round(p.y); }
          else if (p && p.sw) {
            // Round the bar's hard hat, 3 px clear of its box and never
            // within 4 px of the word after it (at 5 px it touched the M).
            gw = Math.round(p.sw) + 6; gh = Math.round(p.sh) + 8; gx = p.x; gy = p.y;
            if (p.wl != null) gw = Math.max(Math.round(p.sw) + 2, Math.min(gw, 2 * Math.floor(p.wl - 4 - gx)));
          }
          else { gw = gh = Math.round((p ? p.r : 10) * 3.4); gx = p ? Math.round(p.x) : 0; gy = p ? Math.round(p.y) : 0; }
          g.style.width = gw + 'px'; g.style.height = gh + 'px';
          g.classList.toggle('office', Boolean(bb));
          if (p) g.style.transform = 'translate(' + Math.round(gx - gw / 2) + 'px,' + Math.round(gy - gh / 2) + 'px)';
        }
        if (!n.el) return;
        n.el.hidden = !n.shown;
        if (!p) return;
        var shown = nameOf(n, P);
        n.nameEl.textContent = shown;
        if (n.lineEl) showLine(n, P);
        if (shown !== n.name) n.el.setAttribute('aria-label', n.name); else n.el.removeAttribute('aria-label');
        var hitSize = Math.max(36, Math.round(p.r * 2 + 12)), dims = hitDims(p);
        n.el.style.setProperty('--hit', hitSize + 'px');
        if (bb || p.pw) { n.el.style.setProperty('--hitw', dims.w + 'px'); n.el.style.setProperty('--hith', dims.h + 'px'); }
        else { n.el.style.removeProperty('--hitw'); n.el.style.removeProperty('--hith'); }
        // The office's name clear of its focus ring; not in a list or
        // tiles, which draw no target.
        n.el.classList.toggle('office', Boolean(bb) && !P.list && !P.tiles);
        if (!P.list && !P.tiles) n.el.style.transform = 'translate(calc(' + Math.round(p.x) + 'px - 50%),' + Math.round(p.y - dims.h / 2) + 'px)';
        if (n.subEl) {
          // Beside the name, on the side away from the edge, when there is room.
          var lwid = p.lw || 90, sx = p.x + lwid / 2 + 8;
          var roomR = (P.mode === 'talk' ? P.margin - GUTTER : S.w / 2 - 60) - sx;
          n.subEl.hidden = !n.shown || P.compact || roomR < 80;
          n.subEl.style.transform = 'translate(' + Math.round(sx) + 'px,' + Math.round(p.y + hitSize / 2 + 1) + 'px)';
        }
        n.tips.forEach(function (t) { if (t.el) t.el.style.transform = 'translate(' + Math.round(p.x + t.x) + 'px,' + Math.round(p.y + t.y) + 'px)'; });
      });
      var cg = S.core && S.core.glowEl;
      if (cg && cg.classList.contains('mn-moving')) requestAnimationFrame(function () { requestAnimationFrame(function () { cg.classList.remove('mn-moving'); }); });
      layer.classList.toggle('mn-quiet', P.compact && !P.sheet && !P.ring);
      // The page's first-visit hint reads this: on the faded backdrop (a
      // short phone, one on its side) nothing on the map can be tapped.
      if (!P.sheet && host.classList.contains('mn-backdrop') !== Boolean(P.compact && !P.ring)) { host.classList.toggle('mn-backdrop', Boolean(P.compact && !P.ring)); oldHint(); }
      // A phone conversation: the map steps right back. Its glows and
      // signals would sit on the answer, so they go too.
      stage.classList.toggle('mn-hush', Boolean(P.tiles) || (P.compact && !P.sheet && (P.mode === 'talk' || !P.ring)));
      // ...and in a phone conversation the drawing too: the chat is white, with
      // nothing behind the words (the dark page left it at 14 %). The phone's
      // chooser is a sheet of tiles on white, with no drawing behind it.
      stage.classList.toggle('mn-blank', Boolean(P.tiles) || (P.compact && !P.sheet && P.mode === 'talk'));
      rovingReset();
    }

    /* A new layout. Coalesced and run just after the next paint, so a question
     * or a list update shows first and the background follows under its
     * cross-fade. A layout already rendered (this mode, this size, these
     * work areas) is reused without drawing anything. */
    var want = null, after = [];
    function schedule(fade, nodes) {
      var first = !want;
      want = want || { fade: false, nodes: false };
      want.fade = want.fade || Boolean(fade);
      want.nodes = want.nodes || Boolean(nodes);
      if (first) requestAnimationFrame(function () { setTimeout(flush, 0); });
    }
    function afterLayout(fn) { if (want) after.push(fn); else fn(); }
    function flush() {
      var w = want; want = null;
      if (!w || S.destroyed) return;
      if (!S.ready) { if (!isReady()) { after.forEach(function (fn) { try { fn(); } catch (e) {} }); after = []; return; } }
      rebuildNodes();
      paint(w.fade && S.ready);
      var fns = after; after = [];
      fns.forEach(function (fn) { try { fn(); } catch (e) {} });
      reveal();
    }
    function isReady() {
      if (S.ready) return true;
      if (!S.catalogSet) return false;
      if (S.forceReady) return true;
      return S.threadsSet && !S.docsPending;
    }
    function reveal() {
      if (S.ready || !isReady()) return;
      S.ready = true;
      stage.classList.add('mn-ready');
      layer.classList.add('mn-ready');
      kick();
    }
    function rebuildNodes() {
      var sig;
      var next = nodeSet();
      sig = next.map(function (n) { return n.id + ':' + (n.level || '') + ':' + n.name + ':' + (n.narrows === false ? 0 : 1); }).join('|');
      if (sig === S.nodeSig && S.nodes.length) return;
      var hadFocusId = doc.activeElement && S.nodes.filter(function (n) { return n.el === doc.activeElement; })[0];
      if (S.hover || S.pinned || S.docked) hideCard();
      hideTip();
      S.nodes = next;
      S.byId = Object.create(null);
      S.nodes.forEach(function (n) { S.byId[n.id] = n; });
      S.core = S.byId.core;
      S.nodeSig = sig;
      S.scenes = {};
      buildButtons();
      setFocus(S.focus, false);
      S.rebuilds++;
      if (hadFocusId && S.byId[hadFocusId.id] && S.byId[hadFocusId.id].el) { S.keyId = hadFocusId.id; S.refocusId = hadFocusId.id; }
    }
    function sceneKey(P) {
      var parts = [P.mode, P.sheet ? 's' : '', P.compact ? 'c' : '', P.ring ? 'r' : '', P.list ? 'l' : '', P.tiles ? 't' : '', S.w, S.h, S.dpr, S.nodeSig];
      // (and each name's width, its figure line's with it: the roads keep
      // clear of those, so a line that came after the picture is a new one)
      P.shown.forEach(function (id) { var p = P.pos[id]; parts.push(id + '@' + Math.round(p.x) + ',' + Math.round(p.y) + ',' + p.r + (p.bw ? 'b' + p.bw : '') + (p.lw != null ? 'w' + Math.round(p.lw) : '')); });
      Object.keys(P.tips).forEach(function (id) { parts.push(id + ':' + P.tips[id].map(function (t) { return t.item.id; }).join(',')); });
      if (P.R.hello && P.mode === 'home') parts.push('h' + Math.round(P.R.hello.top) + ',' + Math.round(P.R.hello.height));
      return parts.join('|');
    }
    /* Two plans that differ only by sub-pixel drift (a textarea settling
     * its height, a scrollbar) are the same picture: the scene drawn for
     * one serves the other, so typing never re-renders the background. */
    function structKey(P) {
      return [P.mode, P.sheet ? 's' : '', P.compact ? 'c' : '', P.ring ? 'r' : '', P.list ? 'l' : '', P.tiles ? 't' : '', S.w, S.h, S.dpr, S.nodeSig, P.shown.join(','),
        Object.keys(P.wrap || {}).join(','),
        Object.keys(P.tips).map(function (id) { return id + ':' + P.tips[id].map(function (t) { return t.item.id; }).join(','); }).join(';')].join('|');
    }
    function samePicture(P, Q) {
      if (!P || !Q || structKey(P) !== structKey(Q)) return false;
      for (var i = 0; i < P.shown.length; i++) {
        var a = P.pos[P.shown[i]], b = Q.pos[P.shown[i]];
        if (!a || !b || Math.abs(a.x - b.x) > 3 || Math.abs(a.y - b.y) > 3 || a.r !== b.r || (a.bw || 0) !== (b.bw || 0)) return false;
        // A name or figure line of another width (the figures read after
        // the plan was drawn, round 6: the 1366 x 768 road then ran along
        // the end of Quarry's "300 loads this week", laid out before it
        // came): its roads were laid for the old one.
        if (Math.abs((a.lw || 0) - (b.lw || 0)) > 0.5) return false;
      }
      var h1 = P.mode === 'home' && P.R.hello, h2 = Q.mode === 'home' && Q.R.hello;
      if (Boolean(h1) !== Boolean(h2)) return false;
      if (h1 && (Math.abs(h1.top - h2.top) > 4 || Math.abs(h1.height - h2.height) > 4)) return false;
      return true;
    }
    function sceneFor(P) {
      if (S.scenes[P.key]) return S.scenes[P.key];
      var ks = Object.keys(S.scenes);
      for (var i = 0; i < ks.length; i++) { var sc = S.scenes[ks[i]]; if (sc.plan && samePicture(P, sc.plan)) return sc; }
      return null;
    }
    function paint(fade) {
      if (!S.w || !S.nodes.length) return;
      var P = plan(S.mode, S.sheet, true);
      P.key = sceneKey(P);
      var near = sceneFor(P);
      // The picture already drawn for (almost) this layout: its plan, so the
      // buttons sit exactly on what is drawn.
      if (near && near.plan) { near.plan.R = P.R; P = near.plan; }
      S.plan = P;
      placeDom(P);
      buildTips();
      placeDom(P);
      // Reused scene, or a new one.
      var scene = sceneFor(P);
      if (!scene) {
        var cv = el('canvas', 'mn-base');
        renderBase(P, cv);
        scene = { key: P.key, cv: cv, mode: P.mode, geo: P.geo, plan: P, h: S.h };
        // At most one scene per mode is kept: the other mode's is what makes
        // the first question of a conversation free.
        Object.keys(S.scenes).forEach(function (k) {
          var s = S.scenes[k];
          if (s.mode === P.mode && s !== S.base) { s.cv.width = 0; delete S.scenes[k]; }
        });
        S.scenes[P.key] = scene;
      }
      P.geo = scene.geo;
      S.nodes.forEach(function (n) { n.geo = P.geo[n.id] || null; });
      show(scene, fade && !S.reduced);
      renderVeil(P);
      if (S.refocusId && S.byId[S.refocusId] && S.byId[S.refocusId].el && !S.byId[S.refocusId].el.hidden) { S.byId[S.refocusId].el.focus(); }
      S.refocusId = null;
      refreshDescriptions();
      S.pulses = []; S.sparks = []; clearFx(true);
      if (S.cardNode && !S.docked) hideCard();
      if (S.docked && S.sheet) dockCard(S.docked);
      kick();
      idleWork();
      // A greeting put in since (New conversation) is watched from now on.
      watchHello();
      if (typeof opts.onLayout === 'function') { try { opts.onLayout(); } catch (x) { setTimeout(function () { throw x; }); } }
    }
    function show(scene, fade) {
      var old = S.base;
      S.base = scene;
      if (old === scene) {
        // Shown again after hideBase() (back to the empty console before
        // the conversation's picture was up): bring it back.
        if (scene.cv.style.opacity !== '1') { scene.cv.style.transition = fade ? '' : 'none'; scene.cv.style.opacity = '1'; }
        return;
      }
      var cv = scene.cv;
      cv.style.transition = fade ? '' : 'none';
      cv.style.opacity = fade ? '0' : '1';
      if (cv.parentNode !== drifter) drifter.appendChild(cv); else drifter.appendChild(cv);
      drifter.style.left = drifter.style.top = (-DRIFT_PAD) + 'px';
      if (fade) { void cv.offsetWidth; cv.style.opacity = '1'; }
      var gone = old && old.cv;
      // Every picture shown before this one is taken away on its own timer.
      // One timer for all of them dropped the earlier removal whenever two
      // pictures came within the fade (a window being resized does that), and
      // each of those canvases stayed in the page with all its pixels.
      if (gone && gone !== cv) {
        var drop = function () {
          if (S.base && gone === S.base.cv) return;          // shown again since
          if (gone.parentNode) gone.parentNode.removeChild(gone);
          // Free a scene no longer cached.
          if (!Object.keys(S.scenes).some(function (k) { return S.scenes[k].cv === gone; })) gone.width = 0;
        };
        // With no fade, at once: a timer, even of 0, let a frame show the
        // old picture under the new one.
        if (!fade) drop();
        else {
          var t = setTimeout(function () {
            S.fading = S.fading.filter(function (x) { return x !== t; });
            drop();
          }, 680);
          S.fading.push(t);
        }
      }
    }
    /* In idle time, render the other mode's scene so a mode change (the first
     * question, New) only swaps canvases. */
    function idleWork() {
      if (S.sheet || S.destroyed) return;
      var other = S.mode === 'home' ? 'talk' : 'home';
      var ric = window.requestIdleCallback || function (fn) { return setTimeout(function () { fn({ timeRemaining: function () { return 50; } }); }, 400); };
      clearTimeout(S.idleT);
      S.idleT = setTimeout(function () {
        ric(function () {
          if (S.destroyed || S.sheet || want) return;
          // Never while someone is typing or an answer is arriving: a scene
          // render is one long task. Try again at the next quiet moment.
          if (typing() || S.busy || performance.now() - S.typingAt < TYPING_MS + 500) { idleWork(); return; }
          var P = plan(other, false);
          P.key = sceneKey(P);
          if (sceneFor(P)) return;
          var cv = el('canvas', 'mn-base');
          renderBase(P, cv);
          Object.keys(S.scenes).forEach(function (k) { var s = S.scenes[k]; if (s.mode === other && s !== S.base) { s.cv.width = 0; delete S.scenes[k]; } });
          S.scenes[P.key] = { key: P.key, cv: cv, mode: other, geo: P.geo, plan: P, h: S.h };
        }, { timeout: 6000 });
      }, 900);
    }
    function resize() {
      var w = window.innerWidth, h = window.innerHeight;
      var dpr = Math.min(window.devicePixelRatio || 1, S.dprCap, Math.sqrt(MAX_PX / Math.max(1, w * h)));
      dpr = Math.max(0.75, Math.round(dpr * 100) / 100);
      var onlyH = w === S.w && h !== S.h && dpr === S.dpr;
      var same = w === S.w && h === S.h && dpr === S.dpr;
      S.w = w; S.h = h; S.dpr = dpr;
      S.fxDpr = fxScale();
      fxWindow(null);
      fxPixels();
      if (same) return;
      // The on-screen keyboard opening or closing while typing changes the
      // height only: the picture stays, the buttons follow. Only while the
      // picture still covers the window, though: one made taller than its
      // picture (a desk window with the prompt focused, no keyboard at all)
      // is drawn again.
      var typing = doc.activeElement && /TEXTAREA|INPUT/.test(doc.activeElement.tagName);
      var covers = S.base && S.base.h >= h;
      if (onlyH && typing && S.plan && covers) { renderVeil(S.plan); return; }
      S.scenes = {};
      schedule(false);
    }

    // ── Signals ──
    function kick() {
      if (S.destroyed) return;
      if (S.reduced) { if (!S.stillQueued) { S.stillQueued = true; requestAnimationFrame(function () { S.stillQueued = false; still(); }); } return; }
      if (!S.running && !doc.hidden && wantLoop(performance.now())) { S.running = true; S.lastFrame = 0; S.raf = requestAnimationFrame(tick); }
    }
    function typing() { return performance.now() - S.typingAt < TYPING_MS; }
    function ambient() { return S.mode === 'home' && !S.sheet && S.plan && (!S.plan.compact || S.plan.ring) && !S.noAmbient && !typing() && performance.now() - S.lastInput <= IDLE_MS; }
    function wantLoop(now) {
      if (S.reduced || doc.hidden || S.destroyed || !S.ready) return false;
      if (S.pulses.length || S.rings.length || S.sparks.length || S.coreFlare > 0.03) return true;
      var idle = now - S.lastInput > IDLE_MS && !S.busy;
      if (idle) return false;
      return (ambient() && !anyFocus()) || (anyFocus() && S.flowLeft > 0 && !typing() && !(S.plan && S.plan.compact && !S.plan.ring && !S.sheet)) || S.busy;
    }
    function tick(now) {
      if (!S.running) return;
      if (!wantLoop(now)) { S.running = false; clearFx(true); stage.classList.toggle('mn-paused', now - S.lastInput > IDLE_MS && !S.busy); return; }
      S.raf = requestAnimationFrame(tick);
      // A truck moves a whole pixel at a time: 30 frames a second carry the
      // fastest one smoothly; the ambient ones need fewer.
      var cap = (S.pulses.length || S.rings.length) ? Math.max(S.frameCap, 1000 / 30) : Math.max(S.frameCap, 1000 / FPS_AMBIENT);
      if (S.lastFrame && now - S.lastFrame < cap - 2) return;
      if (S.lastFrame) budget(now - S.lastFrame, cap);
      S.lastFrame = now;
      var t0 = performance.now();
      frame(now);
      S.frames.push(performance.now() - t0);
      if (S.frames.length > 600) S.frames.shift();
    }
    /* Measured on the achieved frame interval, which counts the raster and
     * the compositing the draw call itself never sees. Over 1.5x the target
     * for two seconds: fewer frames, then a lower ratio for the signals, then
     * no ambient sparks at all. */
    function budget(dt, cap) {
      if (S.forceRun) return;
      S.intervals.push(dt / cap);
      if (S.intervals.length < 40) return;
      var a = S.intervals.slice().sort(function (x, y) { return x - y; });
      var med = a[a.length >> 1];
      S.intervals = [];
      if (med <= 1.5) return;
      if (S.frameCap < 1000 / 20) S.frameCap = 1000 / 20;
      else if (S.frameCap < 1000 / 12) S.frameCap = 1000 / 12;
      else if (S.fxCap > 0.5) { S.fxCap = 0.5; resizeFx(); }
      else S.noAmbient = true;
      S.stepDowns = (S.stepDowns || 0) + 1;
    }
    function resizeFx() {
      S.fxDpr = fxScale();
      fxWindow(null);
      fxPixels();
    }
    /* The effects canvas's scale: a CSS pixel where the screen's ratio is a
     * whole number (shown doubled or tripled, never smoothed); the screen's
     * own ratio where it is not (Windows at 125 % or 150 %, an Android
     * phone at 2.625), so a truck on whole device pixels is crisp: at 1 the
     * browser smoothed it there (round 5). Under load, half a CSS pixel. */
    function fxScale() {
      var d = window.devicePixelRatio || 1;
      if (S.fxCap < 1 || Math.abs(d - Math.round(d)) < 0.01) return Math.min(S.dpr, S.fxCap);
      return Math.round(Math.min(d, 3) * 1000) / 1000;
    }
    // The fewest CSS pixels that are a whole number of canvas pixels at
    // scale k (an even number: 2 at 1 and at 0.5, 4 at 1.25, 8 at 2.625);
    // 0 where none is (the canvas then covers the whole window).
    function fxAlign(k) {
      for (var m = 1; m <= 16; m++) { var v = m * k; if (Math.abs(v - Math.round(v)) < 0.001) return m % 2 ? m * 2 : m; }
      return 0;
    }
    /* The effects canvas covers only the part of the window where something
     * moves (the roads the trucks are on, the yard, the office's dashed
     * line), not the whole window: the browser copies all of a canvas each
     * frame it changes, and a whole 1440 x 900 one cost more than the
     * trucks (round 4: 16 % of a core after a pick, against today's 13 %).
     * `b` in CSS pixels, null for the whole window. On whole CSS pixels (and
     * even ones), so a truck drawn on whole pixels stays crisp. */
    function fxWindow(b) {
      var k = S.fxDpr;
      S.fxAlign = fxAlign(k);
      if (!b || !S.fxAlign) b = { x: 0, y: 0, w: S.w, h: S.h };
      S.fxBox = b;
      fx.width = Math.max(1, Math.round(b.w * k)); fx.height = Math.max(1, Math.round(b.h * k));
      fx.style.left = b.x + 'px'; fx.style.top = b.y + 'px';
      // exactly its pixels' size, so none is stretched over two
      fx.style.width = (fx.width / k) + 'px'; fx.style.height = (fx.height / k) + 'px';
      S.dirty = [];
    }
    function pathBox(path) {
      if (!path.bb) {
        var l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
        path.pts.forEach(function (q) { l = Math.min(l, q.x); r = Math.max(r, q.x); t = Math.min(t, q.y); b = Math.max(b, q.y); });
        path.bb = { l: l, t: t, r: r, b: b };
      }
      return path.bb;
    }
    // What this frame will draw on, and the canvas moved and sized to it
    // when it reaches outside, or covers more than twice as much.
    function fitFx() {
      var l = Infinity, t = Infinity, r = -Infinity, b = -Infinity, pad = 20;
      function add(bb, p) { l = Math.min(l, bb.l - p); t = Math.min(t, bb.t - p); r = Math.max(r, bb.r + p); b = Math.max(b, bb.b + p); }
      S.sparks.forEach(function (q) { add(pathBox(q.path), pad); });
      S.pulses.forEach(function (q) { add(pathBox(q.path), pad); });
      var cb = S.rings.length && S.plan ? coreBox(S.plan.pos.core) : null;
      if (cb) add({ l: cb.cx - cb.w / 2 - 54, t: cb.cy - cb.h / 2 - 54, r: cb.cx + cb.w / 2 + 54, b: cb.cy + cb.h / 2 + 54 }, 4);
      var A = S.fxAlign;
      if (l === Infinity || !A) return;
      // on whole canvas pixels, and so on whole device pixels
      var x0 = Math.max(0, Math.floor(l / A) * A), y0 = Math.max(0, Math.floor(t / A) * A);
      var x1 = Math.min(S.w, Math.ceil(r)), y1 = Math.min(S.h, Math.ceil(b));
      if (x1 <= x0 || y1 <= y0) return;
      var B = S.fxBox, need = { x: x0, y: y0, w: Math.ceil((x1 - x0) / A) * A, h: Math.ceil((y1 - y0) / A) * A };
      var inside = B && x0 >= B.x && y0 >= B.y && x1 <= B.x + B.w && y1 <= B.y + B.h;
      if (inside && B.w * B.h <= 2 * need.w * need.h) return;
      fxWindow(need);
    }
    function clearFx(all) {
      var c = fxCtx;
      c.setTransform(1, 0, 0, 1, 0, 0);
      if (all) { c.clearRect(0, 0, fx.width, fx.height); S.dirty = []; return; }
      var k = S.fxDpr, B = S.fxBox || { x: 0, y: 0 };
      S.dirty.forEach(function (r) { c.clearRect(Math.floor((r[0] - B.x) * k) - 1, Math.floor((r[1] - B.y) * k) - 1, Math.ceil(r[2] * k) + 2, Math.ceil(r[3] * k) + 2); });
      S.dirty = [];
    }
    /* A truck on the effects canvas, kept in its lane (right of the
     * centreline, the way it drives), its corners on whole pixels. */
    function haul(c, s, f, W) {
      var dir = s.out ? 1 : -1, at = s.out ? f : 1 - f;
      // Square to the road at all times: through a bend it turns at once,
      // half way round, so it is always drawn on whole pixels (round 2: soft
      // at 45 degrees).
      var p = pointAt(s.path, at), ang = Math.round(heading(s.path, at, dir) / (Math.PI / 2)) * (Math.PI / 2);
      // in its own lane, filling it from the centreline to the curb; longer
      // than it was (round 2: a 10 x 5 speck)
      var lane = s.lane == null ? (W.i + 1) / 4 : s.lane, wd = s.wd || (W.i - 1) / 2, len = s.s + (s.big ? 4 : 0);
      var x = p.x - Math.sin(ang) * lane, y = p.y + Math.cos(ang) * lane;
      var a = s.a * Math.min(1, f * 10, (1 - f) * 10);
      truck(c, s.rgb, x, y, ang, len, wd, a, S.fxDpr);
      if (a > 0.004) S.dirty.push([x - len, y - len, len * 2, len * 2]);
    }
    function truckLen(P) { return P.compact || P.slim ? 10 : P.mode === 'talk' ? 12 : 14; }
    // The effects canvas, drawn at CSS pixels, shown pixel for pixel
    // (doubled or tripled, never smoothed) where the screen's ratio is a
    // whole multiple of it: a truck drawn on whole pixels stays crisp.
    function fxPixels() {
      var k = (window.devicePixelRatio || 1) / S.fxDpr;
      fx.style.imageRendering = k > 1.01 && Math.abs(k - Math.round(k)) < 0.01 ? 'pixelated' : '';
    }
    // A line's width on the effects canvas (one canvas pixel at least, a
    // whole number of them), and where its centre goes to fill them.
    function fxLW() { var k = S.fxDpr || 1; return Math.max(1, Math.round(k)) / k; }
    function fxLine(v) { var k = S.fxDpr || 1, o = Math.max(1, Math.round(k)) % 2 ? 0.5 : 0; return (Math.round(v * k - o) + o) / k; }
    function clipTalk(c) {
      var P = S.plan;
      if (!P || P.compact || P.mode !== 'talk' || P.sheet) return false;
      c.save();
      c.beginPath();
      c.rect(0, 0, P.margin - GUTTER, S.h);
      c.rect(S.w - P.margin + GUTTER, 0, P.margin - GUTTER, S.h);
      c.rect(0, 0, S.w, P.R.top);
      c.clip();
      return true;
    }
    function frame(now) {
      var c = fxCtx, P = S.plan;
      clearFx(false);
      if (!P) return;
      breathe(now);
      var W = roadW(P), focus = anyFocus();
      // The empty console's life: now and then a haul truck runs a work
      // area's road, out from the yard or back to it, more often the busier
      // the division (never brighter). Three on the roads at most. With a
      // question narrowed, only on the chosen ones' roads.
      // A question narrowed: the empty console's trucks go home, the chosen
      // ones' too (at 38 px a second one on a long road kept the plan moving
      // for up to 20 s after the pick); the chosen work area's own run
      // below takes their place.
      if (focus) S.sparks = S.sparks.filter(function (s) { return !s.amb; });
      // With a question narrowed there are none: only the short run below
      // (round 2: trucks kept running a chosen road for a minute).
      if (ambient() && !focus) {
        var running = S.sparks.filter(function (s) { return s.amb; }).length;
        S.nodes.forEach(function (n) {
          if (running >= AMBIENT_TRUCKS || !n.shown || n.kind === 'core' || n.kind === 'more' || !P.routes[n.id]) return;
          if (focus && !isFocused(n)) return;
          var act = n.kind === 'div' ? activityOf(n) : 0.3, every = 14000 - act * 8000;
          if (!n.lastSpark) n.lastSpark = now - Math.random() * every;
          if (now - n.lastSpark > every) {
            n.lastSpark = now + Math.random() * 1500;
            var path = P.routes[n.id];
            S.sparks.push({ path: path, t0: now, dur: path.total / TRUCK_PX_S * 1000, rgb: n.hue, out: Math.random() < 0.5, a: 0.95, s: truckLen(P), amb: true, id: n.id });
            running++;
          }
        });
      }
      // A question narrowed: a short run of trucks in from each chosen work
      // area (FOCUS_RUN, one every 2.6 s), then the plan rests: the green
      // road and the brackets already say what is chosen.
      if (focus && S.flowLeft > 0 && (!S.flowAt || now - S.flowAt > 2600)) {
        S.flowAt = now;
        S.flowLeft--;
        S.nodes.forEach(function (n) {
          if (n.shown && isFocused(n) && P.routes[n.id]) S.sparks.push({ path: P.routes[n.id], t0: now, dur: clamp(P.routes[n.id].total * 9, 1800, 5200), rgb: n.hue, out: true, a: 0.95, s: truckLen(P) });
        });
      }
      // An answer being worked out: the office's pickup up and down the yard.
      if (S.busy && S.core && S.core.geo && S.core.shown && S.core.geo.branches.length && !S.sparks.some(function (s) { return s.yard; })) {
        var lane = S.core.geo.branches[0];
        if (lane && lane.length > 4) {
          var yard = lane.path || (lane.path = pathOf(lane.map(function (q) { return { x: q.x + S.core.x, y: q.y + S.core.y }; })));
          S.core.yardDir = !S.core.yardDir;
          S.sparks.push({ path: yard, t0: now, dur: 1500, rgb: GREEN_SOFT, out: S.core.yardDir, a: 1, s: truckLen(P) - 2, wd: P.compact ? 3 : 4, lane: 0, yard: true });
        }
      }
      // The canvas over what moves this frame, then the drawing.
      fitFx();
      var B = S.fxBox, k = S.fxDpr;
      c.setTransform(k, 0, 0, k, -B.x * k, -B.y * k);
      c.globalCompositeOperation = 'source-over';
      var clipped = clipTalk(c);
      S.sparks = S.sparks.filter(function (s) {
        var f = (now - s.t0) / s.dur;
        if (f >= 1) return false;
        haul(c, s, f, W);
        return true;
      });
      // An event: a truck in from its work area, a little quicker than the
      // rest, a larger one for a big event. No trail.
      S.pulses = S.pulses.filter(function (p) {
        var f = (now - p.t0) / p.dur;
        if (f < 0) return true;
        if (f >= 1) { flare(p.bright ? 0.25 : 0.1); return false; }
        var e = f < 0.5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2;
        haul(c, { path: p.path, out: true, rgb: p.rgb, a: 1, s: truckLen(P), big: p.bright }, e, W);
        return true;
      });
      // An answer finished: a dashed green line steps out once from the yard
      // (none where the plan has no yard: done() starts none, and one under
      // way when a conversation takes the office away stops).
      S.rings = S.rings.filter(function (r) {
        var f = (now - r.t0) / 1400, bb = coreBox(P.pos.core);
        if (f >= 1 || !S.core || !bb) return false;
        var cx = bb.cx, cy = bb.cy, hw = bb.w / 2 + 6 + f * 44, hh = bb.h / 2 + 6 + f * 44;
        var l = fxLine(cx - hw), t = fxLine(cy - hh), rr = fxLine(cx + hw), b = fxLine(cy + hh);
        c.globalAlpha = 0.75 * (1 - f);
        c.strokeStyle = css(GREEN_SOFT, 1);
        var fk = S.fxDpr || 1;
        c.lineWidth = fxLW(); c.setLineDash([Math.round(5 * fk) / fk, Math.round(4 * fk) / fk]);
        c.beginPath(); c.rect(l, t, rr - l, b - t); c.stroke(); c.setLineDash([]);
        S.dirty.push([l - 2, t - 2, rr - l + 4, b - t + 4]);
        return true;
      });
      if (clipped) c.restore();
      c.globalAlpha = 1;
      S.coreFlare *= 0.94;
      if (S.core && S.core.glowEl) S.core.glowEl.classList.toggle('flare', S.coreFlare > 0.15);
    }
    /* The office's frame pulsing while an answer arrives, set here on the
     * loop's own frames. Nothing else on the plan moves by itself: the
     * drawing sits still under the page. */
    function breathe(now) {
      if (S.reduced) return;
      var t = now / 1000;
      var light = S.busy && S.core && S.core.glowEl && S.core.glowEl.firstChild;
      if (light) {
        var v = Math.round((0.38 / 0.9 + (1 - 0.38 / 0.9) * wave(t, 1.3, 0)) * 100) / 100;
        if (S.core.breathV !== v) { S.core.breathV = v; light.style.opacity = String(v); }
      }
    }
    /* 0 → 1 → 0 over twice `period` seconds, eased in and out at each end. */
    function wave(t, period, phase) {
      var x = ((t + phase) / period) % 2;
      if (x > 1) x = 2 - x;
      return easeInOut(x);
    }
    function easeInOut(x) { return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2; }
    function still() {
      // Reduced motion: no loop; the scene is already a still picture. Only
      // the glows' state classes change, without animation.
      clearFx(true);
    }
    // The core's frame lights as trucks arrive: at the office, or round the
    // bar's hard hat only while an answer is being worked out (round 2: it
    // stayed lit round the hat for seconds after the answer).
    function flare(v) {
      var office = S.plan && coreBox(S.plan.pos.core);
      if (!S.busy && !office) return;
      S.coreFlare = Math.min(1, S.coreFlare + v);
    }
    function activityOf(n) {
      var f = figuresFresh() ? figuresFor(n) : null;
      return f && num(f.activity) ? clamp(f.activity, 0, 1) : 0.3;   // no activity at this level: a neutral rate
    }

    function addPulse(n, bright, delay) {
      var P = S.plan;
      if (!n || !P || !P.routes[n.id] || S.reduced) return;
      S.pulses.push({ path: P.routes[n.id], t0: performance.now() + (delay || 0), dur: Math.min(1600, 700 + P.routes[n.id].total * 0.9) + Math.random() * 150,
        rgb: n.hue, bright: bright });
    }
    function ask() {
      var now = performance.now();
      S.lastAsk = now;
      S.lastInput = now;
      hideCard(); hideTip();
      setBusy(true);
      if (S.mode !== 'talk') setMode('talk');
      afterLayout(function () {         // the pulses ride the new layout's routes
        var focused = S.nodes.filter(function (n) { return n.shown && isFocused(n); });
        if (focused.length) focused.forEach(function (n, i) { for (var k = 0; k < 3; k++) addPulse(n, true, i * 140 + k * 170); });
        else S.nodes.forEach(function (n, i) { if (n.kind === 'div' && n.shown) addPulse(n, false, i * 80); });
        flare(0.3);
        kick();
      });
    }
    function setBusy(b) {
      S.busy = b;
      clearTimeout(S.busyTimer);
      if (b) S.busyTimer = setTimeout(function () { setBusy(false); }, 120000);   // never stuck shimmering
      if (S.core && S.core.glowEl) S.core.glowEl.classList.toggle('busy', b);
    }
    function done() {
      if (!S.busy) return;
      setBusy(false);
      // The office's yard steps a dashed line out once (n9: only from a
      // yard in view: in a conversation the core is the bar's hard hat, and
      // the line stepped out over the bar, a faint dashed box at the top
      // left; a phone's conversation hides the effects, mn-hush).
      if (!S.reduced && S.plan && coreBox(S.plan.pos.core) && !stage.classList.contains('mn-hush')) S.rings.push({ t0: performance.now() });
      // Done: the hat is plain again at once.
      S.coreFlare = 0;
      if (S.core && S.core.glowEl) S.core.glowEl.classList.remove('flare');
      if (S.plan && coreBox(S.plan.pos.core)) flare(0.2);
      kick();
    }
    function nodesForDigest(d) {
      if (!d || typeof d !== 'object') return [];
      var out = [];
      var names = Array.isArray(d.focus) && d.focus.length ? d.focus : (Array.isArray(d.divisions) ? d.divisions : []);
      if (typeof d.division === 'string' && S.byId['div:' + d.division]) out.push(S.byId['div:' + d.division]);
      names.forEach(function (name) {
        S.nodes.forEach(function (n) { if (n.kind === 'div' && (n.name === name || n.key === name) && out.indexOf(n) < 0) out.push(n); });
      });
      return out;
    }
    function figures(d) {
      S.lastInput = performance.now();
      afterLayout(function () {
        // One truck out to each division the answer read (round 2: two each
        // kept the map drawing for 5 s after an answer).
        nodesForDigest(d).forEach(function (n, i) { if (n.shown) addPulse(n, true, i * 120); });
        kick();
      });
    }

    // ── Modes and the sheet ──
    function setMode(m) {
      m = m === 'talk' ? 'talk' : 'home';
      if (m === S.mode) return;
      S.mode = m;
      // The core's frame jumps to its new place (the office, or the bar's
      // hard hat) unseen, and shows again once it is there (placeDom).
      if (S.core && S.core.glowEl) S.core.glowEl.classList.add('mn-moving');
      modeMarks();
      if (m === 'talk' && !S.sheet) hideBase();
      hideCard(); hideTip();
      schedule(true);
    }
    /* Into a conversation, the empty console's picture goes at once, with
     * the band: left up while the conversation's picture faded in (.6 s),
     * its roads stopped sharp at the band's edge and its work areas lay beside
     * the new ones. The margins clear, and the conversation's picture fades
     * in on white. New needs none of this (no band: the office fades in over
     * the old picture), nor the sheet, which is the map itself. */
    function hideBase() {
      var cv = S.base && S.base.cv;
      if (!cv) return;
      cv.style.transition = 'none';
      cv.style.opacity = '0';
    }
    /* Set the moment the mode changes, before the new layout is drawn (a
     * frame later, and a scene render later still when none is ready): the
     * column's band (.mn-band) and "Everything" hidden. Until now the empty
     * console's office and its roads showed over the first question and its
     * answer while the conversation's picture faded in (build 1, a1). */
    function modeMarks() {
      stage.classList.toggle('mn-talk', S.mode === 'talk');
      layer.classList.toggle('mn-talk', S.mode === 'talk');
    }
    var sheetReturn = null, inerted = [];
    function pageEl(fn) { try { var e = fn && fn(); return e && e.nodeType === 1 && doc.contains(e) ? e : null; } catch (x) { return null; } }
    function openSheet(n) {
      if (S.sheet) { if (n) dockCard(n); return; }
      sheetReturn = doc.activeElement;
      S.sheet = true;
      hideCard(); hideTip();
      layer.classList.add('mn-sheet'); stage.classList.add('mn-sheet');
      layer.setAttribute('role', 'dialog'); layer.setAttribute('aria-modal', 'true');
      layer.setAttribute('aria-label', 'Ask Mathis about');
      // Everything behind the sheet is out of reach while it is open.
      inerted = [];
      Array.prototype.forEach.call(host.children, function (c) {
        if (own.indexOf(c) >= 0 || c.inert || c.tagName === 'SCRIPT' || c.tagName === 'STYLE') return;
        c.inert = true; inerted.push(c);
      });
      want = null;
      paint(false);
      var target = (n && n.el && n.shown) ? n : S.nodes.filter(function (m) { return m.shown && m.el; })[0];
      if (target) {
        focusables().forEach(function (b) { b.tabIndex = b === target.el ? 0 : -1; });
        if (!(S.plan && S.plan.list)) dockCard(target);
        target.el.focus();
      } else sheetDone.focus();
    }
    function closeSheet() {
      if (!S.sheet) return;
      S.sheet = false;
      layer.classList.remove('mn-sheet'); stage.classList.remove('mn-sheet');
      layer.setAttribute('role', 'group'); layer.removeAttribute('aria-modal');
      layer.setAttribute('aria-label', 'Mathis map: choose what your questions are about');
      inerted.forEach(function (c) { c.inert = false; });
      inerted = [];
      hideCard();
      want = null;
      paint(false);
      var back = sheetReturn;
      sheetReturn = null;
      // Choosing in the sheet redraws the row by the prompt, which can take
      // away the very button that opened it ("Change"): its new copy then,
      // else the prompt, never the page's <body>.
      if (!(back && back.focus && doc.contains(back))) {
        var row = pageEl(opts.scope), foot = pageEl(opts.foot);
        back = (row && row.querySelector('.mathis-scope')) || (foot && foot.querySelector('textarea,input:not([type=hidden])')) || null;
      }
      if (back && back.focus) try { back.focus(); } catch (e) {}
    }
    sheetDone.addEventListener('click', closeSheet);
    function openScope() {
      var P = S.plan;
      if (!P || P.compact || (P.mode === 'talk' && P.compact)) { openSheet(null); return; }
      var f = focusables();
      var b = f.filter(function (x) { return x.tabIndex === 0; })[0] || f[0];
      if (b) b.focus(); else openSheet(null);
    }

    // ── Wiring ──
    var resizeT = 0;
    function onResize() { clearTimeout(resizeT); resizeT = setTimeout(resize, 150); }
    /* A minute with no input: the CSS drift and breathing pause too, whether
     * or not the drawing loop happens to be running at that moment. */
    function idleCheck() {
      clearTimeout(S.idleT2);
      if (S.destroyed) return;
      var left = IDLE_MS - (performance.now() - S.lastInput);
      if (left <= 0 && !S.busy) { stage.classList.add('mn-paused'); if (S.sparks.length) { S.sparks = []; clearFx(true); } return; }
      S.idleT2 = setTimeout(idleCheck, Math.max(1000, left + 50));
    }
    function onInput(e) {
      S.lastInput = performance.now();
      if (stage.classList.contains('mn-paused') || !S.idleT2) { stage.classList.remove('mn-paused'); idleCheck(); }
      var t = e && e.type === 'keydown' && e.target;
      if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.isContentEditable)) {
        S.typingAt = S.lastInput;
        // The drift and breathing hold too, so no frame competes with the
        // letters appearing; all of it resumes once the typing stops.
        stage.classList.add('mn-typing');
        if (S.sparks.length) { S.sparks = []; clearFx(true); }
        clearTimeout(S.typingT);
        S.typingT = setTimeout(function () { if (S.destroyed) return; stage.classList.remove('mn-typing'); kick(); }, TYPING_MS + 50);
        return;
      }
      stage.classList.remove('mn-paused'); if (!S.running) kick();
    }
    function onVis() { if (doc.hidden) { S.running = false; cancelAnimationFrame(S.raf); } else kick(); }
    function onMotion() {
      S.reduced = Boolean(reducedQ && reducedQ.matches);
      stage.classList.toggle('mn-motion', !S.reduced);
      if (S.reduced) {
        S.running = false; cancelAnimationFrame(S.raf);
        S.pulses = []; S.sparks = []; S.rings = []; S.coreFlare = 0;
        clearFx(true);
      }
      kick();
    }
    stage.classList.toggle('mn-motion', !S.reduced);
    modeMarks();
    window.addEventListener('resize', onResize);
    ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (ev) { window.addEventListener(ev, onInput, { passive: true }); });
    idleCheck();
    doc.addEventListener('visibilitychange', onVis);
    if (reducedQ) { if (reducedQ.addEventListener) reducedQ.addEventListener('change', onMotion); else if (reducedQ.addListener) reducedQ.addListener(onMotion); }
    // The page moved what the layout avoids (the greeting, the prompt, a
    // wrapped row by the prompt): lay out again, coalesced.
    var ro = null, roT = 0;
    function relayoutIfMoved() {
      if (S.destroyed || !S.ready || S.sheet) return;
      // The prompt growing by a line as someone types waits until they stop:
      // a new scene is the one thing that would cost a frame mid-word (a
      // phone's prompt wraps early, beside the paperclip).
      if (typing()) { clearTimeout(roT); roT = setTimeout(relayoutIfMoved, Math.max(60, TYPING_MS - (performance.now() - S.typingAt) + 60)); return; }
      // A window resize moves what the layout avoids too, and this observer
      // fires before the window's own pass (onResize, 150 ms) has measured
      // the new size. That pass goes first, here: planned against the old
      // size, the scene was drawn for the old window and faded in over the
      // old picture (both shown for 0.7 s, names already moved), and with
      // the prompt focused it was kept, so a window made taller showed a
      // picture cut off at the old height, names on work areas not drawn.
      var resized = window.innerWidth !== S.w || window.innerHeight !== S.h;
      if (resized) {
        clearTimeout(resizeT);
        resize();
        // A new picture for the new window is on its way, laid out from
        // the page as it is now.
        if (want) return;
      }
      // The page first puts the greeting where it now belongs (while the
      // typing went on it was kept clear of the office as drawn).
      if (typeof opts.beforeMeasure === 'function') { try { opts.beforeMeasure(); } catch (x) { setTimeout(function () { throw x; }); } }
      if (S.destroyed || S.sheet) return;
      var P = plan(S.mode, false); P.key = sceneKey(P);
      // After a window resize the new picture replaces the old at once, as
      // resize's own does: no fade with the old one still under it.
      if (!samePicture(P, S.plan)) schedule(!resized); else if (S.plan) { S.plan.R = P.R; renderVeil(S.plan); }
    }
    if (window.ResizeObserver) {
      ro = new ResizeObserver(function () {
        clearTimeout(roT);
        roT = setTimeout(relayoutIfMoved, 120);
      });
      [opts.foot, opts.scroller, opts.scope].forEach(function (fn) { try { var e = fn && fn(); if (e) ro.observe(e); } catch (x) {} });
    }
    /* The greeting too: the morning card arrives after the first layout (it
     * is read on its own) and makes the greeting taller, opening it, closing
     * it or a Refresh changes it again, and the greeting grows up into the
     * room the office was laid out in. Watched as an element, so a greeting
     * put in afresh (the starting questions redrawn, New conversation) is
     * watched in its place: looked for after each layout and whenever the
     * column's own children change. */
    var helloSeen = null, helloMo = null;
    function watchHello() {
      if (!ro || S.destroyed) return;
      var e = null;
      try { e = opts.hello && opts.hello(); } catch (x) { e = null; }
      if (!e || !e.nodeType) e = null;
      if (e === helloSeen) return;
      if (helloSeen) { try { ro.unobserve(helloSeen); } catch (x) {} }
      helloSeen = e;
      if (e) ro.observe(e);
    }
    watchHello();
    if (ro && window.MutationObserver) {
      try {
        var col = opts.scroller && opts.scroller();
        if (col && col.nodeType) { helloMo = new MutationObserver(watchHello); helloMo.observe(col, { childList: true }); }
      } catch (x) { helloMo = null; }
    }
    // An older widget (mathis.js m16, still cached by a page loaded just
    // before this file changed) writes "· tap a neuron" by the prompt on a
    // narrow screen: said in this plan's words, as the current widget does.
    // On a phone on its side (600 px and wider) it writes the desk's "· pick
    // a division on the map…", and that plan is a faded backdrop with
    // nothing to tap (round 6): said as the current widget says it there.
    var hintMo = null;
    function oldHint() {
      var row = doc.getElementById('mathis-focus'), h = row && row.querySelector('.hint');
      if (!h || !(h.mnOld || /neuron/i.test(h.textContent) || (/pick a division on the map/.test(h.textContent) && host.classList.contains('mn-backdrop')))) return;
      h.mnOld = true;     // and again when a ring comes or goes
      var t = host.classList.contains('mn-has-ring') ? '\u00b7 tap a work area' : '\u00b7 to pick a division';
      if (h.textContent !== t) h.textContent = t;
    }
    if (window.MutationObserver && doc.getElementById('mathis-focus')) {
      hintMo = new MutationObserver(oldHint);
      hintMo.observe(doc.getElementById('mathis-focus'), { childList: true, subtree: true, characterData: true });
    }
    // Shown even if a read never answers.
    setTimeout(function () { S.forceReady = true; if (S.catalogSet && !S.ready) schedule(false, true); }, 700);

    resize();

    var ctl = {
      setCatalog: function (c, o) {
        S.catalogSet = true;
        S.catalogError = Boolean(o && o.unreadable);
        S.catalog = c && typeof c === 'object' && !S.catalogError ? c : null;
        var maybeLib = S.catalog && !S.catalog.fieldOnly;
        if (maybeLib && S.docs === null && !S.docsError) S.docsPending = true;
        if (!maybeLib) { S.docsPending = false; if (!S.catalogError) S.docs = null; }
        schedule(false, true);
      },
      setThreads: function (list, o) {
        S.threadsError = Boolean(o && o.unreadable);
        if (Array.isArray(list)) {
          S.threads = list.filter(function (t) { return t && t.id != null; })
            .map(function (t) { return { id: t.id, title: String(t.title || 'Conversation'), updatedAt: t.updatedAt }; });
        }
        var first = !S.threadsSet;
        S.threadsSet = true;
        var same = S.plan && S.plan.tips.chats && sameItems(S.plan.tips.chats, S.threads);
        if (!want && same && !first) { refreshDescriptions(); refreshCard(); }
        else schedule(false);
      },
      setDocuments: function (list, o) {
        var had = Boolean(S.byId.docs);
        S.docsError = Boolean(o && o.unreadable);
        S.docsPending = false;
        if (S.docsError && !Array.isArray(list)) list = S.docs || [];
        S.docs = Array.isArray(list) ? list.filter(function (d) { return d && d.id != null; })
          .map(function (d) { return { id: d.id, title: String(d.title || d.filename || 'Document'), createdAt: d.createdAt, updatedAt: d.updatedAt }; }) : null;
        var same = S.plan && S.plan.tips.docs && S.docs && sameItems(S.plan.tips.docs, S.docs);
        if (had !== Boolean(S.docs)) schedule(false, true);
        else if (!want && same) { refreshDescriptions(); refreshCard(); }
        else schedule(false);
      },
      /* o.unreadable: the read failed (figures read earlier stay, marked, until
       * STALE_MS). o.unavailable: this server has no figures to give (an older
       * one): none are shown and none are promised ("Reading…"). */
      setFigures: function (p, o) {
        if (o && o.unavailable) { S.pulse = null; S.pulseError = false; S.pulseNone = true; }
        else if (o && o.unreadable) S.pulseError = true;
        else if (p && typeof p === 'object') { S.pulse = p; S.pulseError = false; S.pulseNone = false; S.pulseAt = Date.now(); }
        refreshDescriptions(); refreshCard(); kick();
        // Figure lines that came after the layout, or changed width: laid
        // out again, so each keeps clear of its road (and wraps where it must).
        var P = S.plan;
        if (P && S.ready && !S.sheet && P.shown.some(function (id) { var m = S.byId[id], q = P.pos[id]; return m && q && q.lw != null && Math.abs(lw(m, P) - q.lw) > 0.5; })) schedule(true);
      },
      setFocus: function (f) {
        var keys = f && Array.isArray(f.divisions) ? f.divisions.map(function (d) { return typeof d === 'string' ? d : d && d.key; }) : [];
        afterLayout(function () { setFocus({ divisions: keys, library: f && f.library }, false); refreshCard(); });
      },
      getFocus: function () { return { divisions: S.focus.divisions.slice(), library: S.focus.library }; },
      setMode: setMode,
      mode: function () { return S.mode; },
      compact: function () { return Boolean(S.plan && S.plan.compact); },
      ask: function () { ask(); },
      done: function () { done(); },
      figures: function (d) { figures(d); },
      relayout: function () { schedule(true); },
      // Something the layout avoids moved without changing size (the page
      // set the greeting lower): measured again as the size watch does,
      // coalesced, and never mid-word while the prompt is being typed in.
      remeasure: function () { if (!ro) { schedule(true); return; } clearTimeout(roT); roT = setTimeout(relayoutIfMoved, 120); },
      officeRoom: function () {
        var P = S.plan, c = P && P.pos && P.pos.core;
        if (!P || P.compact || P.sheet || P.mode !== 'home' || !c || !c.bw) return null;
        // `now`: the room for the office at the size it is drawn, and as far
        // down as it is drawn (planDesk sets it lower than OFFICE_TOP under
        // the bar where the greeting leaves room to spare).
        var top = P.R && P.R.top != null ? P.R.top : 0;
        var drop = Math.max(0, Math.round(c.y - (top + OFFICE_TOP + coreBox(c).hitH / 2)));
        return { min: officeRoomFor(OFFICE_MIN_BW), want: officeRoomFor(Math.max(OFFICE_MIN_BW, P.officeWant || OFFICE_MIN_BW)),
          now: officeRoomFor(Math.max(OFFICE_MIN_BW, c.bw)) + drop, held: typing() };
      },
      openScope: openScope,
      openSheet: function () { openSheet(null); },
      closeSheet: closeSheet,
      stats: function () {
        var f = S.frames.slice().sort(function (a, b) { return a - b; });
        var sum = f.reduce(function (a, b) { return a + b; }, 0);
        return { frames: f.length, avg: f.length ? sum / f.length : 0, p50: f[Math.floor(f.length * 0.5)] || 0,
          p95: f[Math.floor(f.length * 0.95)] || 0, max: f[f.length - 1] || 0, dpr: S.dpr, fxDpr: S.fxDpr, fpsCap: Math.round(1000 / S.frameCap),
          canvas: (S.base ? S.base.cv.width + 'x' + S.base.cv.height : '-'), fx: fx.width + 'x' + fx.height, running: S.running, reduced: S.reduced,
          renders: S.renders, rebuilds: S.rebuilds, stepDowns: S.stepDowns || 0, noAmbient: S.noAmbient };
      },
      _debug: { state: S, idleCheck: idleCheck, draw: function () { frame(performance.now()); }, resize: function () { S.scenes = {}; want = null; paint(false); },
        resetFrames: function () { S.frames = []; },
        keepRunning: function (on) { S.forceRun = Boolean(on); S.lastInput = on ? 1e15 : performance.now(); kick(); } },
      destroy: function () {
        S.destroyed = true; S.running = false; cancelAnimationFrame(S.raf);
        window.removeEventListener('resize', onResize);
        ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart'].forEach(function (ev) { window.removeEventListener(ev, onInput); });
        clearTimeout(S.typingT); clearTimeout(S.idleT2); clearTimeout(roT);
        S.fading.forEach(clearTimeout); S.fading = [];
        doc.removeEventListener('visibilitychange', onVis);
        doc.removeEventListener('pointerdown', onDocDown);
        if (ro) ro.disconnect();
        if (helloMo) helloMo.disconnect();
        if (hintMo) hintMo.disconnect();
        inerted.forEach(function (c) { c.inert = false; });
        own.forEach(function (e) { if (e.parentNode) e.parentNode.removeChild(e); });
        host.classList.remove('mn-has-ring', 'mn-backdrop');
      }
    };
    function sameItems(tips, list) {
      var k = Math.min(list.length, S.plan && S.plan.compact ? 3 : TIPS_MAX);
      if (tips.length !== k) return false;
      for (var i = 0; i < k; i++) if (tips[i].item.id !== list[i].id) return false;
      for (i = 0; i < k; i++) tips[i].item = list[i];
      return true;
    }
    return ctl;
  }

  window.MathisNeurons = { mount: mount, version: 4, tints: TINTS };
})();
