/*
 * mathis-neurons.js — the neuron map behind the Mathis console (v3, white).
 *
 *   var map = window.MathisNeurons.mount(document.body, options);
 *
 * A network of neurons fills the page behind the conversation. Mathis is the
 * core ("Everything"), drawn as a brain (drawBrain) wherever the map shows
 * it, and the Mathis mark's dot in a conversation; Documents, History and
 * one neuron per division THIS LOGIN HOLDS are wired to it, their wires
 * ending on its outline. Choosing a division (or Documents) narrows the
 * next questions to it. The focus is a selector, never a permission: the
 * server re-reads the login's levels on every request and narrows inside them.
 *
 * What it draws comes only from what the page hands it:
 *   setCatalog(c, o)     the ?catalog=1 answer; one neuron per entry of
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
 *
 * The look (v3, the white page): crisp line art on white, like a scientific
 * illustration. Dendrites and axons are solid green ink (the app's own
 * green, never purple: the owner, 2026-12-18, "Make them green") that tapers
 * to a hairline, somas are pale division-tinted cells with an ink outline
 * and a nucleus in the division's colour. Normal compositing throughout ('lighter'
 * vanishes on white); the only soft light is a tight halo UNDER each soma
 * (the glow elements sit below a transparent scene, so no glow ever lies over
 * a line). No depth layer: the reading column is plain white.
 *
 * Sharpness. The scene is drawn at the device's own pixel ratio, up to 2
 * (MAX_PX bounds it on very large screens), so every line maps 1:1 onto
 * device pixels; the drift moves it in whole device pixels only, never a
 * fraction that would resample it. The signals (moving dots) are drawn at
 * CSS-pixel resolution (FX_SCALE).
 *
 * Frame cost. Nothing static is drawn per frame. The scene is rendered once per
 * layout off screen and handed to an on-screen canvas as ONE finished bitmap
 * (bitmaprenderer; a single drawImage where that is missing), which drifts by
 * a transform the loop sets once a second; a layout that only drifted by a
 * pixel or so reuses it. The veil is a static canvas scaled by CSS; the
 * somas breathe through the opacity of glow elements, set by the loop on the
 * frames it draws anyway — never an endless CSS animation, which would have
 * the compositor redraw the whole screen 60 times a second. Only event
 * signals (a question's pulses, the finish ring, a focused path's slow flow,
 * ambient sparks on the empty console) are drawn, on a transparent canvas,
 * clearing only what the last frame touched; with none of those in flight
 * there is no animation frame at all. While someone types, the sparks, the
 * drift and the breathing hold still; after a minute with no input
 * everything pauses. The budget is measured on the achieved interval.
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
  // a neuron whose card fitted beside the column still shows one.
  var CARD_GAP = 6;
  // The names over the page (DOM, above the band) are cut off LABEL_GAP px
  // outside the column while a conversation is open. A name or figure line
  // is laid out clear of the gutter too; only one wider than its margin,
  // on the narrowest desks, uses the gutter, never this last 4 px.
  var LABEL_GAP = 4;
  function colEdge(side) { return 'calc(50% ' + (side < 0 ? '-' : '+') + ' ' + (COLUMN / 2 + LABEL_GAP) + 'px)'; }
  var SIDE_MIN = 120;      // narrower side margins cannot hold a neuron and its label
  var FPS = 30, FPS_AMBIENT = 15;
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
  var DRIFT_PAD = 4;       // CSS px around the base, so its drift never shows an edge
  var VEIL_SCALE = 1;      // the veil only lightens what is under it: CSS pixels are plenty
  var IDLE_MS = 60000;
  var FOCUS_MAX = 3;
  var TIPS_MAX = 4;
  var STEP_MIN = 84;       // vertical room a neuron, its name and its figure line need
  var RING_MIN = 230;      // the free band a narrow screen needs above the greeting for a ring
  var STALE_MS = 15 * 60 * 1000;
  var BG = '#ffffff';

  /* Division hues. They colour only the nucleus, the dot by the name, a
   * focused or hovered neuron's halo and a question's pulse; dendrites and
   * axons are the network's green ink, so the picture is one family. Deep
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
  // History is drawn like Executive: a slate cell, filled, never hollow.
  // Mathis itself (the brain, "Everything") is the app's green.
  var CORE_TINT = '#15803d', DOCS_TINT = '#b7791f', CHATS_TINT = '#64748b';
  /* The interface's own accent: the app's green, in the shades that read on
   * white (ACCENT 5.0:1 against white, with white text on it 5.0:1). Every
   * focus ring, the card's primary button, the sheet's Done and the Library
   * chip; the neurons are drawn in the same green, with the division colours. */
  var ACCENT = '#15803d', ACCENT_HOVER = '#166534', ACCENT_SOFT = '#16a34a';
  /* The ink, one family of lines (round 2; green since 2026-12-18, the
   * owner: "Make them green"): every dendrite is #15803d at .9, every wire
   * between cells #22c55e at .7, both laid down as SOLID colours (the ink
   * mixed toward white, about the weight the violet had), both tapering to
   * a hairline. A cell's outline is its own division's colour, darkened. */
  var INK = [21, 128, 61], DENDRITE_A = 0.9;
  var WIRE = [34, 197, 94], WIRE_A = 0.7;
  var INK_DEEP = [20, 83, 45];      // the head of a moving signal (#14532d)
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
  function dist2seg(px, py, a, b) {
    var dx = b.x - a.x, dy = b.y - a.y, l = dx * dx + dy * dy || 1;
    var t = clamp(((px - a.x) * dx + (py - a.y) * dy) / l, 0, 1);
    return Math.hypot(px - (a.x + dx * t), py - (a.y + dy * t));
  }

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
    // A halo under a cell, BELOW the scene (a transparent canvas), so the
    // light never lies over a line. On white a cell at rest has none (round
    // 2): only a hovered or chosen one, and the core while an answer comes.
    '.mn-glow{position:absolute;left:0;top:0;border-radius:50%;--g:var(--h);',
    'opacity:0;will-change:opacity;transition:opacity .3s,transform .6s cubic-bezier(.2,.7,.2,1)}',
    '.mn-glow>i{position:absolute;left:0;top:0;width:100%;height:100%;border-radius:50%;opacity:1;',
    'background:radial-gradient(closest-side,rgba(var(--g),.24),rgba(var(--g),.1) 55%,rgba(var(--g),0))}',
    // Round the brain the halo's strongest part would lie under the brain
    // itself (it is opaque), so its light starts at the brain's edge.
    '.mn-glow.brain>i{background:radial-gradient(closest-side,rgba(var(--g),.3) 58%,rgba(var(--g),.15) 76%,rgba(var(--g),0))}',
    '.mn-glow.hot{opacity:.9}',
    '.mn-glow.on{opacity:1}',
    '.mn-glow.core.flare{opacity:.5}',
    '.mn-glow.core.busy{opacity:.75}',
    '.mn-motion .mn-glow.core.busy{opacity:.9}',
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
    // A round target on a cell; an oval over the whole brain (--hitw/--hith),
    // its name 5 px under it (BRAIN_NAME_GAP), clear of the focus ring.
    '.mn-hit{display:block;width:var(--hitw,var(--hit,40px));height:var(--hith,var(--hit,40px));border-radius:50%}',
    '.mn-node.brain .mn-label{margin-top:5px}',
    '.mn-node:focus-visible .mn-hit{box-shadow:0 0 0 2px ' + BG + ',0 0 0 4px ' + ACCENT + '}',
    // Dark words on a white chip, so a wire passing behind never cuts a letter.
    // Nothing is drawn under a name (the picture keeps KEEP px clear of it);
    // the chip is white all the same, so nothing could ever cross a letter.
    '.mn-label{display:inline-flex;align-items:center;gap:6px;margin-top:1px;padding:2px 8px 3px;border-radius:8px;white-space:nowrap;',
    'background:#fff;letter-spacing:-.005em}',
    '.mn-label i{width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:rgb(var(--h));box-shadow:0 0 0 1px rgba(255,255,255,.9),0 0 0 2px rgba(var(--h),.28)}',
    '.mn-label b{width:6px;height:6px;border-radius:50%;flex:0 0 auto;background:#f59e0b;box-shadow:0 0 0 2px rgba(245,158,11,.22)}',
    '.mn-node:hover .mn-label,.mn-node:focus-visible .mn-label{color:#070c14;background:#fff;box-shadow:0 1px 2px rgba(12,24,41,.06),0 0 0 1px rgba(20,34,54,.08)}',
    '.mn-node[aria-pressed=true] .mn-label{color:#070c14;background:rgba(var(--h),.1);box-shadow:inset 0 0 0 1px rgba(var(--h),.7)}',
    '.mn-node.core[aria-pressed=true] .mn-label{background:rgba(255,255,255,.92);box-shadow:inset 0 0 0 1px rgba(21,128,61,.45)}',
    '.mn-line{margin-top:1px;padding:0 6px;border-radius:6px;background:#fff;box-shadow:0 -2px 0 #fff;font:400 11px/1.35 ' + F + ';color:#555e6b;',
    'white-space:nowrap;font-variant-numeric:tabular-nums}',
    '.mn-line:empty{display:none}',
    '.mn-line.warn{color:#b45309}',
    '.mn-node.more .mn-label{background:#fff;box-shadow:inset 0 0 0 1px #d4dae3;color:#424b58}',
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
    '.mn-card-h i{width:8px;height:8px;border-radius:50%;flex:0 0 auto}',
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
    '.mn-sheet-head button{background:' + ACCENT + ';border:1px solid ' + ACCENT + ';color:#fff;border-radius:8px;padding:8px 16px;font:500 13px ' + F + ';cursor:pointer;min-height:36px}',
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

  // ── Geometry ─────────────────────────────────────────────────────────────
  /* One neuron around (0,0): primary dendrites wander out from the soma, taper
   * and fork; `targets` make some end exactly on a point (branch nodes).
   * `avoid(x, y)` (world space) ends a branch where it would enter a place the
   * picture must keep clear (the reading column, the greeting, another label).
   * No branch, fork included, starts within ±0.9 rad of straight down: that is
   * where the name hangs. */
  var DOWN = Math.PI / 2, CONE = 0.9;
  function offCone(a) {
    var d = Math.atan2(Math.sin(a - DOWN), Math.cos(a - DOWN));
    if (Math.abs(d) >= CONE) return a;
    return DOWN + (d < 0 ? -CONE : CONE);
  }
  function grow(seed, o) {
    var R = rng(seed);
    var r = o.r, reach = o.reach, out = [];
    var targets = o.targets || [];
    var nPrim = o.primaries || (5 + Math.floor(R() * 3));
    var base = R() * Math.PI * 2;
    var avoid = o.avoid || null, ox = o.ox || 0, oy = o.oy || 0;

    function branch(x, y, ang, len, w0, depth, target) {
      var pts = [{ x: x, y: y, w: w0 }];
      var d = 0, step = 4.5, curl = (R() - 0.5) * 0.06, phase = R() * 6.28;
      var forkAt = depth < o.depth ? [0.3 + R() * 0.2, 0.58 + R() * 0.2] : [];
      var total = target ? Math.hypot(target.x - x, target.y - y) * 1.08 : len;
      var cut = false, mark = out.length;      // forks of this branch land after mark
      while (d < total) {
        if (target) {
          var want = Math.atan2(target.y - y, target.x - x);
          var diff = Math.atan2(Math.sin(want - ang), Math.cos(want - ang));
          ang += diff * clamp(0.08 + d / total * 0.5, 0, 0.6) + Math.sin(phase + d * 0.06) * 0.05;
          if (Math.hypot(target.x - x, target.y - y) < step) { pts.push({ x: target.x, y: target.y, w: 0.7 }); break; }
        } else {
          ang += curl + Math.sin(phase + d * 0.05) * 0.06 + (R() - 0.5) * 0.08;
        }
        var nx = x + Math.cos(ang) * step, ny = y + Math.sin(ang) * step;
        if (!target && avoid && avoid(nx + ox, ny + oy)) { cut = true; break; }
        x = nx; y = ny; d += step;
        var f = clamp(d / total, 0, 1);
        pts.push({ x: x, y: y, w: Math.max(0.35, w0 * Math.pow(1 - f, 0.8) + (target ? 0.5 : 0.2)) });
        if (forkAt.length && f > forkAt[0]) {
          forkAt.shift();
          var side = R() < 0.5 ? -1 : 1;
          var cur = pts[pts.length - 1].w;
          branch(x, y, offCone(ang + side * (0.4 + R() * 0.5)), (total - d) * (0.6 + R() * 0.35), cur * 0.7, depth + 1, null);
          if (!target) ang -= side * (0.1 + R() * 0.15);
        }
      }
      // A branch the keep-out stopped short still tapers to a point, as a
      // drawn dendrite does; one stopped almost at once is left out (in ink
      // it read as a blunt stub under the cell).
      if (cut) {
        if (pts.length < 7) { out.length = mark; return; }   // and its forks with it: none floats free
        // Tapered over the length it got, not just at the tip, and thinner
        // when none of its forks survived: a primary stopped early otherwise
        // reads as a thick bare wedge.
        var n1 = pts.length - 1, wb = out.length > mark ? w0 : w0 * 0.5;
        for (var j = 0; j <= n1; j++) {
          var q = pts[j];
          q.w = Math.min(q.w, Math.max(0.35, wb * Math.pow(1 - j / n1, 0.8) + 0.2));
        }
      }
      if (pts.length > 2) out.push(pts);
    }

    var used = [];
    targets.forEach(function (t) {
      var a = Math.atan2(t.y, t.x);
      used.push(a);
      branch(Math.cos(a) * r * 0.85, Math.sin(a) * r * 0.85, a, 0, Math.min(2.6, r * 0.2), o.depth, t);
    });
    for (var i = 0; i < nPrim; i++) {
      var a = base + (i / nPrim) * Math.PI * 2 + (R() - 0.5) * 0.7;
      if (used.some(function (u) { return Math.abs(Math.atan2(Math.sin(a - u), Math.cos(a - u))) < 0.35; })) continue;
      if (o.clearBelow) a = offCone(a);
      var len = reach * (0.5 + R() * 0.6);
      // A primary heading for the top bar is grown only as long as the room
      // up to it, so it ends in its own taper, not cut flat at the bar.
      if (o.room) len = Math.min(len, o.room(a));
      branch(Math.cos(a) * r * 0.85, Math.sin(a) * r * 0.85, a, len, Math.min(4.6, r * 0.3) * (0.75 + R() * 0.4), 0, null);
    }
    var blob = [], k = 28, ph = R() * 6.28, ph2 = R() * 6.28;
    for (var j = 0; j < k; j++) {
      var t = j / k * Math.PI * 2;
      var rr = r * (1 + 0.12 * Math.sin(t * 3 + ph) + 0.07 * Math.sin(t * 5 + ph2));
      blob.push({ x: Math.cos(t) * rr, y: Math.sin(t) * rr * 0.9 });
    }
    return { branches: out, blob: blob, nucleus: { x: (R() - 0.5) * r * 0.45, y: (R() - 0.5) * r * 0.4 } };
  }

  /* A smooth path through waypoints (Catmull-Rom), with a slow wobble and a
   * taper from w0 to w1. Kept as points with cumulative lengths so a signal
   * can ride it. */
  function through(seed, way, w0, w1, wob) {
    var R = rng(seed), pts = [], ph = R() * 6.28;
    var total = 0;
    for (var i = 1; i < way.length; i++) total += Math.hypot(way[i].x - way[i - 1].x, way[i].y - way[i - 1].y);
    var acc = 0;
    for (i = 0; i < way.length - 1; i++) {
      var p0 = way[Math.max(0, i - 1)], p1 = way[i], p2 = way[i + 1], p3 = way[Math.min(way.length - 1, i + 2)];
      var seg = Math.hypot(p2.x - p1.x, p2.y - p1.y), n = Math.max(4, Math.round(seg / 5));
      for (var j = (i ? 1 : 0); j <= n; j++) {
        var t = j / n, t2 = t * t, t3 = t2 * t;
        var x = 0.5 * ((2 * p1.x) + (-p0.x + p2.x) * t + (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 + (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3);
        var y = 0.5 * ((2 * p1.y) + (-p0.y + p2.y) * t + (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 + (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);
        var f = clamp((acc + seg * t) / (total || 1), 0, 1);
        pts.push({ x: x, y: y, w: w0 + (w1 - w0) * f, f: f });
      }
      acc += seg;
    }
    // A slow wobble across the path, none at its ends.
    for (i = 1; i < pts.length - 1; i++) {
      var a = pts[i - 1], b = pts[i + 1], dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1;
      var wv = Math.sin(ph + pts[i].f * total * 0.03) * (wob || 2) * Math.sin(Math.PI * pts[i].f);
      pts[i].x += -dy / l * wv; pts[i].y += dx / l * wv;
    }
    return pathOf(pts);
  }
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

  /* An ink line: one filled outline that tapers with the points' widths, in
   * one SOLID colour (the ink mixed toward white by `alpha`), so where two
   * branches meet or cross nothing is drawn twice as dark — a pen line, not a
   * stack of translucent ones. Never thinner than LINE_MIN (set per render
   * from the pixel ratio), so a hairline still reads as a line. */
  var LINE_MIN = 0.8, LINE_W = 0.9;
  function tube(c, pts, ox, oy, rgb, alpha, scale) {
    if (pts.length < 2) return;
    scale = scale || 1;
    var L = [], Rr = [], hmin = LINE_MIN / 2;
    for (var i = 0; i < pts.length; i++) {
      var a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      var dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1;
      var hw = Math.max(hmin, pts[i].w * LINE_W * scale / 2);
      var nx = -dy / l * hw, ny = dx / l * hw;
      L.push(pts[i].x + ox + nx, pts[i].y + oy + ny);
      Rr.push(pts[i].x + ox - nx, pts[i].y + oy - ny);
    }
    c.beginPath();
    c.moveTo(L[0], L[1]);
    for (i = 2; i < L.length; i += 2) c.lineTo(L[i], L[i + 1]);
    for (i = Rr.length - 2; i >= 0; i -= 2) c.lineTo(Rr[i], Rr[i + 1]);
    c.closePath();
    c.fillStyle = css(mix(WHITE_RGB, rgb, alpha), 1);
    c.fill();
  }
  /* A cell as a textbook draws one: a pale wash of its colour (opaque, so the
   * roots of its dendrites end cleanly under it), a fine outline in its own
   * colour darkened by about a third, and one solid nucleus in that colour.
   * `wash` overrides the fill (History: the slate wash Executive has). */
  var BLACK_RGB = [0, 0, 0];
  function drawSoma(c, n, geo, x, y, scale) {
    scale = scale || 1;
    var r = n.r * scale;
    c.beginPath();
    geo.blob.forEach(function (p, i) { if (i) c.lineTo(x + p.x * scale, y + p.y * scale); else c.moveTo(x + p.x * scale, y + p.y * scale); });
    c.closePath();
    c.fillStyle = n.wash ? css(n.wash, 1) : css(mix(WHITE_RGB, n.hue, 0.17), 1);
    c.fill();
    c.lineJoin = 'round';
    c.lineWidth = Math.max(LINE_MIN, 1.25 * scale);
    c.strokeStyle = css(mix(n.hue, BLACK_RGB, 0.3), 1);
    c.stroke();
    var nx = x + geo.nucleus.x * scale * 0.6, ny = y + geo.nucleus.y * scale * 0.6;
    c.fillStyle = css(n.hue, 1);
    c.beginPath(); c.arc(nx, ny, Math.max(1.2, r * 0.34), 0, Math.PI * 2); c.fill();
  }
  /* ── The brain ── Mathis's own cell, "Everything", is drawn as a brain in
   * profile (the left side, facing left), in the neurons' line art (the
   * owner, 2026-12-17: "where the everything neuron on, make that a
   * brain"): the cerebrum with its lateral fissure, central sulcus and a
   * few long, rounded sulci, the cerebellum with its parallel folia, and
   * the brain stem. One fixed drawing (nothing random: it is a portrait,
   * not a cell grown from a seed), in units of half its width, centred on
   * its box. */
  function spline(ctrl, closed, step) {
    var out = [], n = ctrl.length, segs = closed ? n : n - 1;
    for (var i = 0; i < segs; i++) {
      var p0 = ctrl[closed ? (i - 1 + n) % n : Math.max(0, i - 1)], p1 = ctrl[i], p2 = ctrl[(i + 1) % n];
      var p3 = ctrl[closed ? (i + 2) % n : Math.min(n - 1, i + 2)];
      var m = Math.max(3, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / step));
      for (var j = 0; j < m; j++) {
        var t = j / m, t2 = t * t, t3 = t2 * t;
        out.push({
          x: 0.5 * (2 * p1[0] + (p2[0] - p0[0]) * t + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 + (3 * p1[0] - p0[0] - 3 * p2[0] + p3[0]) * t3),
          y: 0.5 * (2 * p1[1] + (p2[1] - p0[1]) * t + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 + (3 * p1[1] - p0[1] - 3 * p2[1] + p3[1]) * t3)
        });
      }
    }
    if (!closed) out.push({ x: ctrl[n - 1][0], y: ctrl[n - 1][1] });
    return out;
  }
  // Below this half-width (CSS px) a brain keeps its deep sulci and three
  // folia only: the fine creases crowd a brain of 100 px or less (a short
  // window, a phone's ring).
  var BRAIN_FINE = 60;
  // The button's target round the brain, in half widths: an oval that holds
  // all of it, the cerebellum and the stem included. Its name sits
  // BRAIN_NAME_GAP px under that oval, clear of the 4 px focus ring round
  // it (a cell's name sits 1 px under its small round target; under the
  // brain's wide oval the ring's whole lower edge would be behind the
  // name). BRAIN_NAME: that gap and the name's 20 px chip.
  var BRAIN_HIT_W = 2.3, BRAIN_HIT_H = 1.76, BRAIN_NAME_GAP = 5, BRAIN_NAME = BRAIN_NAME_GAP + 20;
  // On a phone's faded backdrop: how far over the greeting's heading the
  // brain keeps its lowest line, where the room under the bar allows.
  var BACKDROP_CLEAR = 8;
  var BRAIN = (function () {
    var DY = 0.052;            // centres the drawing's box (top -0.83, stem's end 0.725) on 0
    function at(list) { return list.map(function (q) { return [q[0], q[1] + DY]; }); }
    var cerebrum = at([[-0.985, -0.10], [-0.93, -0.36], [-0.80, -0.56], [-0.60, -0.715], [-0.34, -0.805], [-0.05, -0.83],
      [0.25, -0.79], [0.52, -0.68], [0.75, -0.51], [0.91, -0.30], [0.99, -0.08], [0.985, 0.08], [0.92, 0.165], [0.78, 0.20],
      [0.60, 0.245], [0.42, 0.295], [0.22, 0.375], [0.0, 0.43], [-0.20, 0.445], [-0.36, 0.405], [-0.455, 0.315],
      [-0.48, 0.225], [-0.52, 0.165], [-0.64, 0.16], [-0.80, 0.135], [-0.92, 0.075], [-0.975, 0.0]]);
    var cerebellum = at([[0.28, 0.26], [0.46, 0.18], [0.68, 0.15], [0.88, 0.19], [0.98, 0.30], [0.95, 0.43], [0.83, 0.53],
      [0.64, 0.57], [0.46, 0.54], [0.33, 0.46], [0.27, 0.36]]);
    var stem = at([[0.14, 0.34], [0.11, 0.47], [0.14, 0.57], [0.20, 0.645], [0.23, 0.71], [0.285, 0.725], [0.335, 0.71],
      [0.33, 0.62], [0.35, 0.48], [0.35, 0.34]]);
    // Sulci: ink for the deep ones, the wires' paler green for the long
    // creases of the gyri. w: width in CSS px on a 150 px brain; tail: thick
    // at its mouth; wob, fr: how far and how often it meanders (local units),
    // gently, as a drawn sulcus does: never ruled, never a zigzag.
    function S(kind, w, pts, o) { o = o || {}; return { kind: kind, w: w, pts: at(pts), tail: Boolean(o.tail), wob: o.wob == null ? (kind === 'ink' ? 0.015 : 0.01) : o.wob, fr: o.fr || 2, ph: o.ph || 0 }; }
    var sulci = [
      // The lateral (Sylvian) fissure, from its notch back and up.
      S('ink', 2.1, [[-0.505, 0.165], [-0.30, 0.10], [-0.06, 0.035], [0.17, -0.03], [0.33, -0.095], [0.42, -0.18], [0.45, -0.28]], { tail: true, wob: 0.009 }),
      // The central sulcus, top to the fissure, with its double bend.
      S('ink', 1.75, [[0.06, -0.82], [0.03, -0.68], [-0.04, -0.57], [-0.05, -0.45], [-0.11, -0.33], [-0.14, -0.21], [-0.20, -0.07]], { wob: 0.012, fr: 2.5 }),
      // The precentral sulcus, running with it in front, and the superior
      // and inferior frontal sulci leaving it for the front of the brain.
      S('ink', 1.35, [[-0.21, -0.785], [-0.255, -0.64], [-0.30, -0.49], [-0.345, -0.33], [-0.40, -0.12]], { ph: 1 }),
      S('ink', 1.35, [[-0.29, -0.55], [-0.45, -0.575], [-0.61, -0.52], [-0.78, -0.43]], { ph: 1 }),
      S('ink', 1.35, [[-0.35, -0.29], [-0.53, -0.29], [-0.69, -0.235], [-0.88, -0.15]], { ph: 2 }),
      // Postcentral, turning back into the intraparietal sulcus, and its
      // lower half down toward the fissure.
      S('ink', 1.45, [[0.25, -0.76], [0.20, -0.61], [0.16, -0.48], [0.27, -0.43], [0.45, -0.41], [0.62, -0.34], [0.78, -0.23]], { fr: 2.5 }),
      S('ink', 1.25, [[0.13, -0.37], [0.09, -0.23], [0.04, -0.10]]),
      // Superior temporal, rising into the angular gyrus.
      S('ink', 1.45, [[-0.43, 0.25], [-0.17, 0.205], [0.10, 0.15], [0.34, 0.075], [0.50, -0.03], [0.56, -0.16]], { fr: 2.5, ph: 0.5 }),
      // The finer creases: the ascending ramus of the fissure, the inferior
      // temporal sulcus, a crease along each frontal gyrus, the superior
      // parietal lobule's, the occipital pole's and the orbital surface's.
      S('fine', 1.0, [[-0.37, 0.11], [-0.395, 0.02], [-0.44, -0.08]]),
      S('fine', 1.1, [[-0.33, 0.35], [-0.06, 0.33], [0.22, 0.27], [0.47, 0.20], [0.66, 0.16]]),
      S('fine', 1.0, [[-0.37, -0.705], [-0.53, -0.69], [-0.67, -0.625], [-0.79, -0.54]]),
      S('fine', 1.0, [[-0.43, -0.43], [-0.57, -0.405], [-0.71, -0.37], [-0.84, -0.30]]),
      S('fine', 1.0, [[0.33, -0.63], [0.47, -0.585], [0.62, -0.52]]),
      S('fine', 1.0, [[0.64, -0.12], [0.77, -0.065], [0.92, -0.07]]),
      S('fine', 1.0, [[-0.58, 0.05], [-0.73, 0.075], [-0.88, 0.035]])
    ];
    // Folia: the cerebellum's lower contour drawn again higher and higher,
    // parallel lines from edge to edge (clipped to it), as a cerebellum's
    // folia run; the deeper horizontal fissure in ink. A small brain keeps
    // that and the two either side of it a little apart (keep).
    var lower = [[0.25, 0.40], [0.33, 0.495], [0.47, 0.56], [0.64, 0.58], [0.82, 0.54], [0.94, 0.445], [0.99, 0.33]];
    var folia = [];
    for (var i = 1; i <= 7; i++) {
      folia.push({ kind: i === 3 ? 'ink' : 'fine', w: i === 3 ? 1.25 : 0.9, wob: 0.004, fr: 3, ph: i, tail: false, keep: i === 1 || i === 5,
        pts: at(lower.map(function (q) { return [0.64 + (q[0] - 0.64) * (1 - 0.025 * i), q[1] - 0.05 * i]; })) });
    }
    var ponsLine = at([[0.115, 0.55], [0.20, 0.575], [0.30, 0.57]]);
    var STEP = 0.02;
    function line(s) {
      var pts = spline(s.pts, false, STEP), n = pts.length - 1;
      var tot = 0;
      for (var j = 1; j <= n; j++) tot += Math.hypot(pts[j].x - pts[j - 1].x, pts[j].y - pts[j - 1].y);
      var out = pts.map(function (q, i) {
        var f = i / (n || 1);
        var a = pts[Math.max(0, i - 1)], b = pts[Math.min(n, i + 1)], dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1;
        var wv = (s.wob || 0) * Math.sin(s.ph + f * tot * s.fr * 6.283) * Math.sin(Math.PI * f);
        return { x: q.x - dy / l * wv, y: q.y + dx / l * wv,
          k: s.tail ? Math.max(0.25, Math.pow(1 - f, 0.7)) : Math.max(0.2, Math.pow(Math.sin(Math.PI * f), 0.55)) };
      });
      return { kind: s.kind, w: s.w, keep: Boolean(s.keep), pts: out };
    }
    var model = {
      cerebrum: spline(cerebrum, true, STEP), cerebellum: spline(cerebellum, true, STEP), stem: spline(stem, true, STEP),
      sulci: sulci.map(line), folia: folia.map(line), pons: line({ kind: 'fine', w: 0.9, pts: ponsLine, wob: 0, fr: 1, ph: 0 }),
      top: -0.83 + DY, bottom: 0.725 + DY
    };
    model.aspect = (model.bottom - model.top) / 2;
    return model;
  })();
  /* The outline point a wire arriving from direction `a` (radians, from the
   * brain's centre) ends on: the cerebrum, the cerebellum or the stem,
   * whichever reaches furthest that way, with the outline's outward normal
   * there. Local units. */
  function brainPort(a) {
    var best = null, bd = -1, ca = Math.cos(a), sa = Math.sin(a);
    [BRAIN.cerebrum, BRAIN.cerebellum, BRAIN.stem].forEach(function (shape) {
      shape.forEach(function (q, i) {
        var off = Math.abs(Math.atan2(q.y * ca - q.x * sa, q.x * ca + q.y * sa));
        if (off > 0.12) return;
        var d = q.x * ca + q.y * sa;
        if (d > bd) { bd = d; best = { x: q.x, y: q.y, i: i, shape: shape }; }
      });
    });
    if (!best) return { x: ca, y: sa * BRAIN.aspect, nx: ca, ny: sa };
    var sh = best.shape, n = sh.length, A = sh[(best.i - 1 + n) % n], B = sh[(best.i + 1) % n];
    var tx = B.x - A.x, ty = B.y - A.y, tl = Math.hypot(tx, ty) || 1;
    // Clockwise outline on screen: the outward normal is (ty, -tx).
    return { x: best.x, y: best.y, nx: ty / tl, ny: -tx / tl };
  }
  /* Draws the brain centred at (x, y), `s` CSS px to half its width. */
  function drawBrain(c, x, y, s, hue) {
    var k = s / 75;                              // 1 on a 150 px brain
    var lk = clamp(Math.sqrt(k), 0.72, 1.15);    // line weights scale more gently
    var fill = css(mix(WHITE_RGB, hue, 0.1), 1);
    var ink = css(INK, 1);
    function shape(pts) {
      c.beginPath();
      pts.forEach(function (q, i) { if (i) c.lineTo(x + q.x * s, y + q.y * s); else c.moveTo(x + q.x * s, y + q.y * s); });
      c.closePath();
    }
    function outline(pts, w) {
      shape(pts);
      c.fillStyle = fill; c.fill();
      c.lineJoin = 'round';
      c.lineWidth = Math.max(LINE_MIN, w * lk);
      c.strokeStyle = ink; c.stroke();
    }
    function fold(l) {
      if (s < BRAIN_FINE && l.kind === 'fine' && !l.keep) return;
      var pts = l.pts.map(function (q) { return { x: x + q.x * s, y: y + q.y * s, w: Math.max(0.35, l.w * (l.kind === 'ink' ? 1.1 : 1) * lk * q.k) }; });
      if (l.kind === 'ink') tube(c, pts, 0, 0, INK, DENDRITE_A, 1 / LINE_W);
      else tube(c, pts, 0, 0, WIRE, 0.95, 1 / LINE_W);
    }
    // Back to front: the stem, the cerebellum (its top under the cerebrum),
    // then the cerebrum.
    outline(BRAIN.stem, 1.35);
    c.save(); shape(BRAIN.stem); c.clip(); fold(BRAIN.pons); c.restore();
    outline(BRAIN.cerebellum, 1.35);
    c.save(); shape(BRAIN.cerebellum); c.clip(); BRAIN.folia.forEach(fold); c.restore();
    outline(BRAIN.cerebrum, 1.75);
    c.save(); shape(BRAIN.cerebrum); c.clip(); BRAIN.sulci.forEach(fold); c.restore();
    // The outline again over the folds' ends, so every fold meets a clean edge.
    shape(BRAIN.cerebrum);
    c.lineWidth = Math.max(LINE_MIN, 1.75 * lk); c.strokeStyle = ink; c.stroke();
  }
  /* Where the brain sits for a core position p carrying its width (p.bw):
   * centred on p, on whole CSS pixels (its outline lands on the same device
   * pixels every time), s: half its width, h: its height, and its button's
   * target round it (hitW x hitH). A position without bw (the Mathis mark's
   * dot in a conversation) is no brain. */
  function brainBox(p) {
    if (!p || !p.bw) return null;
    var s = p.bw / 2;
    return { s: s, w: p.bw, h: p.bw * BRAIN.aspect, cx: Math.round(p.x), cy: Math.round(p.y),
      hitW: Math.round(s * BRAIN_HIT_W), hitH: Math.round(s * BRAIN_HIT_H) };
  }
  /* The brain's deep sulci, in CSS px from the core's position: the paths a
   * question's signals ride while an answer comes (a brain has no
   * dendrites to carry them). */
  function brainFolds(bb, p) {
    return BRAIN.sulci.filter(function (l) { return l.kind === 'ink'; }).map(function (l) {
      return l.pts.map(function (q) { return { x: bb.cx + q.x * bb.s - p.x, y: bb.cy + q.y * bb.s - p.y, w: 1 }; });
    });
  }
  /* A signal: a crisp dot of deep colour with a short, faint halo of its own
   * hue around it, drawn with normal compositing (additive light vanishes on
   * white). */
  function sprite(rgb, size) {
    var s = document.createElement('canvas');
    s.width = s.height = size;
    var c = s.getContext('2d'), h = size / 2;
    var deep = mix(rgb, INK_DEEP, 0.2);
    var g = c.createRadialGradient(h, h, 0, h, h, h);
    g.addColorStop(0, css(deep, 1));
    g.addColorStop(0.17, css(deep, 0.96));
    g.addColorStop(0.25, css(rgb, 0.42));
    g.addColorStop(0.55, css(rgb, 0.1));
    g.addColorStop(1, css(rgb, 0));
    c.fillStyle = g;
    c.fillRect(0, 0, size, size);
    return s;
  }
  var WHITE_RGB = [255, 255, 255];

  var measureCtx = null;
  function textW(s, px, weight) {
    if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
    measureCtx.font = (weight || 500) + ' ' + px + 'px ' + F;
    return measureCtx.measureText(String(s)).width;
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
    var glows = el('div', 'mn-glows');
    var fx = el('canvas', 'mn-fx'), fxCtx = fx.getContext('2d');
    var band = el('div', 'mn-band');
    // The halos under the scene, the scene (transparent), the veil, the
    // signals, and over them all the column's band.
    stage.appendChild(glows); stage.appendChild(drifter); stage.appendChild(veil); stage.appendChild(fx); stage.appendChild(band);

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
    var spriteCache = {};
    function spr(rgb) { var k = rgb.join(','); return spriteCache[k] || (spriteCache[k] = sprite(rgb, 64)); }
    var WHITE = [255, 255, 255];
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
            name: String(d.name || key).slice(0, 60), short: SHORT[key] || String(d.name || key).slice(0, 14),
            level: d.level || null, means: d.means ? String(d.means) : '', narrows: d.narrows !== false,
            tint: TINTS[key] || OTHER_TINTS[(other++) % OTHER_TINTS.length]
          });
        });
      }
      list.push({ id: 'more', kind: 'more', name: 'More', short: 'More', tint: CORE_TINT });
      list.forEach(function (n) {
        n.hue = rgbOf(n.tint);
        // The dendrites: the one ink, the faintest trace of the cell's hue.
        n.body = mix(n.hue, INK, 0.92);
        n.rest = n.kind === 'core' ? n.hue : mix(n.hue, INK, 0.55);
        if (n.kind === 'chats') n.wash = [237, 241, 246];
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
    function sats() { return S.nodes.filter(function (n) { return n.kind !== 'core' && n.kind !== 'more'; }); }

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
      layer.appendChild(sheetHead);       // last in tab order: after the neurons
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
    /* Arrows move to the nearest neuron in that direction (columns, rings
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
    sheetHead.addEventListener('keydown', function (e) { if (e.key === 'Tab' && S.sheet) trapTab(e); });
    // A wheel over a neuron in a margin still scrolls the conversation.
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
        return typeof k === 'string' && keys[k] !== undefined && a.indexOf(k) === i;   // only neurons this login has
      }).slice(0, FOCUS_MAX);
      var before = JSON.stringify(S.focus);
      S.focus = { divisions: divs, library: Boolean(f && f.library) && Boolean(S.byId.docs) && canFocus };
      S.nodes.forEach(function (n) {
        if (n.el && n.el.hasAttribute('aria-pressed')) n.el.setAttribute('aria-pressed', String(n.kind === 'core' ? !anyFocus() : isFocused(n)));
        if (n.glowEl) n.glowEl.classList.toggle('on', isFocused(n));
      });
      glows.classList.toggle('mn-focusing', anyFocus());
      refreshDescriptions();
      if (before !== JSON.stringify(S.focus)) { if (S.plan) renderVeil(S.plan); S.flowAt = 0; }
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
    function restingLine(n) {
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
    function refreshDescriptions() {
      S.nodes.forEach(function (n) {
        if (n.descEl) n.descEl.textContent = describe(n);
        if (n.lineEl) {
          var l = restingLine(n);
          n.lineEl.textContent = l.t;
          n.lineEl.classList.toggle('warn', Boolean(l.warn));
        }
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
     * neuron's own line and its description carry the figures). */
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
      if (S.plan && S.plan.tiles) {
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
      }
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
     * column while a conversation is open, the prompt, the bar, the neuron's
     * own name. Soft: other neurons (covered only when nothing else fits). */
    function nodeRect(n) {
      if (!n.el) return null;
      var r = n.el.getBoundingClientRect();
      if (!r.width) return null;
      return r;
    }
    /* What of the greeting a card must not cover: its words and its starting
     * questions, not the empty sides of its block, which spans the whole
     * 760 px reading column. A card beside a margin neuron (one with a few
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
      // With a conversation open it stays in the neuron's own margin, clear
      // of the column and its gutter (narrower, its title wrapping, where
      // the margin is narrow).
      var P = S.plan, lo = 8, hi = S.w - 8;
      if (P && !P.compact && P.mode === 'talk') { if (n.x < S.w / 2) hi = P.margin - GUTTER; else lo = S.w - P.margin + GUTTER; }
      tipCard.style.maxWidth = Math.max(80, Math.min(260, hi - lo)) + 'px';
      var tw = tipCard.offsetWidth || 200, th = tipCard.offsetHeight || 40;
      // Above the branch node, away from the neuron's own name below it.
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
      return {
        top: bar ? bar.bottom : 52, bar: bar && bar.height ? bar : null,
        footTop: foot && foot.top > S.h * 0.3 ? foot.top : S.h - 96, foot: foot && foot.height ? foot : null,
        hello: hello && hello.height > 0 ? hello : null, mark: mark && mark.width > 0 ? mark : null,
        scope: scope && scope.height > 0 ? scope : null, log: log && log.height > 0 ? log : null
      };
    }
    function labelFor(n, room, px) {
      var full = textW(n.name, px) + (n.kind === 'div' ? 32 : 20);
      return full <= room ? 'name' : 'short';
    }
    // Which divisions get a neuron when there is no room for all: focused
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
      var margin = (S.w - COLUMN) / 2;
      if (sheet || margin < SIDE_MIN) return planCompact(mode, sheet, live);
      if (live) host.classList.remove('mn-has-ring');
      return planDesk(mode);
    }
    function planDesk(mode) {
      var R = rects(), w = S.w, h = S.h, talk = mode === 'talk';
      var margin = (w - COLUMN) / 2;
      var P = { key: '', mode: mode, compact: false, sheet: false, ring: false, list: false, margin: margin, R: R,
        pos: Object.create(null), label: Object.create(null), shown: [], more: 0, links: [], routes: Object.create(null), tips: Object.create(null), geo: Object.create(null) };
      var helloTop = R.hello ? R.hello.top : h * 0.38;
      // With a conversation open the core is the dot of the Mathis mark.
      // On the empty console it is the brain, top centre: about 8.4 % of the
      // window's width (121 px at 1440, 154 at 1834), never taller than the
      // room between the bar and the greeting leaves for it and its name
      // (14 px under the bar, its name under it, 40 px clear of the greeting).
      var core;
      if (talk) core = R.mark ? { x: R.mark.left + 4, y: R.mark.top + R.mark.height / 2, r: 5 } : { x: 18, y: R.top / 2, r: 5 };
      else {
        var bw = clamp(Math.round(w * 0.084), 108, 156);
        var fitH = helloTop - R.top - 14 - BRAIN_NAME - 40;
        bw = Math.max(64, Math.min(bw, Math.floor(fitH * 2 / BRAIN_HIT_H)));
        var bh = brainBox({ x: 0, y: 0, bw: bw }).hitH / 2;
        core = { x: Math.round(w / 2), y: Math.round(clamp(R.top + (helloTop - R.top) * 0.5, R.top + 14 + bh, Math.max(R.top + 14 + bh, helloTop - bh - BRAIN_NAME - 40))), r: 21, bw: bw };
      }
      P.pos.core = core;
      var y0 = R.top + 52, y1 = R.footTop - 50;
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
      var room = margin - 12, px = 12.5;
      [left, right].forEach(function (col, side) {
        var cx = side === 0 ? margin / 2 : w - margin / 2;
        var n = col.length, step = n > 1 ? Math.min(124, (y1 - y0) / (n - 1)) : 0;
        var block = step * (n - 1), start = y0 + ((y1 - y0) - block) * (talk ? 0.5 : 0.4);
        var jitter = Math.max(0, Math.min(34, margin / 2 - 92));
        col.forEach(function (m, i) {
          var R2 = rng(hash(m.id) ^ 0x9e37);
          var r = talk ? (m.kind === 'div' ? 11 : 10) : (m.kind === 'div' ? 14 : m.kind === 'more' ? 9 : 13);
          P.pos[m.id] = { x: cx + (i % 2 ? 1 : -1) * jitter * 0.6 + (R2() - 0.5) * jitter * 0.5, y: start + i * step, r: r };
          P.label[m.id] = labelFor(m, room, px);
          P.pos[m.id].lw = lw(m, P);
          // A name and its figure line never reach into the column (and its
          // gutter): the labels are over the page, the column's band is not.
          // One wider than that room ("300 loads this week" on a 1000 px
          // desk) goes to the screen's edge (2 px) and into the gutter as
          // far as it must, never within LABEL_GAP of the column, where a
          // conversation's layer is cut off: centred, it was cut by it.
          var hw = P.pos[m.id].lw / 2, lo = side === 0 ? 8 + hw : w - margin + GUTTER + hw, hi = side === 0 ? margin - GUTTER - hw : w - 8 - hw;
          P.pos[m.id].x = lo <= hi ? clamp(P.pos[m.id].x, lo, hi)
            : side === 0 ? Math.min(2 + hw, margin - LABEL_GAP - hw) : Math.max(w - 2 - hw, w - margin + LABEL_GAP + hw);
          P.shown.push(m.id);
        });
        // A column is a chain: each neuron wired to the one above it, the top
        // one to the core. Pulses ride the chain.
        // With a conversation open the chains stop at their top neuron: no
        // wire runs into the bar or along the top edge to the Mathis mark.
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
        pos: Object.create(null), label: Object.create(null), shown: [], more: 0, links: [], routes: Object.create(null), tips: Object.create(null), geo: Object.create(null) };
      var region;
      if (sheet) {
        var side = w > h * 1.3 && w >= 640;
        P.dock = side ? 'side' : 'bottom';
        // The docked card's room is fixed per screen (it scrolls inside when
        // a card is longer), so tapping another neuron never re-lays the map.
        var dockH = side ? 0 : Math.min(360, Math.round(h * 0.42));
        P.dockH = dockH;
        region = { x0: 12, y0: 58, x1: side ? w - 330 : w - 12, y1: h - dockH - 22 };
        P.list = region.y1 - region.y0 < 230 || region.x1 - region.x0 < 280;
        /* A phone: the chooser is a sheet of tiles (dot, name, figure), two
         * across, with the card of the one tapped right under them. Sixteen
         * neurons with their names and figures do not fit legibly in a
         * phone's width (round 2: labels sat on each other's cells). A tap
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
        if (live) { host.classList.toggle('mn-has-ring', P.ring); R = rects(); P.R = R; }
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
      // The brain at the ring's centre, sized to the ring (about 60 px on a phone).
      core.bw = clamp(Math.round(Math.min(rx, ry * 1.3) * 0.42), 52, 76);
      // The backdrop (a short phone, a phone on its side: no ring, no sheet,
      // the map a faded picture behind the greeting): the region's centre
      // can put the brain behind the heading's words, or wholly under them
      // on its side. The brain alone rises, as far as the region's top
      // allows, to keep BACKDROP_CLEAR px over them; the neurons keep their
      // places round the region's centre (cy) and stay clear of it (relax).
      var cy = core.y;
      if (!sheet && !P.ring && mode === 'home') {
        var ink = helloInk();
        if (ink) {
          var half = core.bw * BRAIN.aspect / 2;
          core.y = Math.max(Math.ceil(region.y0 + 4 + half), Math.floor(Math.min(core.y, ink.top - BACKDROP_CLEAR - half)));
        }
      }
      var n = order.length, tree = n >= 5;
      order.forEach(function (m, i) {
        var a = -Math.PI * 0.72 + (i / n) * Math.PI * 2;
        var f = tree ? (i % 2 ? 1 : 0.62) : 0.92;
        if (n > 10) f = i % 2 ? 1 : 0.55;
        P.pos[m.id] = { x: core.x + Math.cos(a) * rx * f, y: cy + Math.sin(a) * ry * f, r: m.kind === 'more' ? 7 : sheet ? 10 : 8.5, a: a, inner: !tree || i % 2 === 0 };
        P.label[m.id] = P.tiles ? 'name' : sheet && w >= 640 ? labelFor(m, 170, 12.5) : 'short';
        P.shown.push(m.id);
      });
      relax(P, order, region);
      // A tree, not a star: the inner neurons wire to the core, each outer one
      // to its nearest inner neighbour. So does an inner one right under the
      // brain's name with no way up beside the name (a phone's crowded ring):
      // its wire to the brain would run behind the name.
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
    function lw(m, P) {
      var px = P.compact && !P.sheet ? 11.5 : 12.5;
      var t = P.label[m.id] === 'short' ? m.short : m.name;
      var line = restingLine(m).t;
      return Math.max(textW(t, px) + (m.kind === 'div' ? 30 : 18), line ? textW(line, 11, 400) + 14 : 0);
    }
    /* Where a neuron's name and figure line sit (what placeDom puts there:
     * the hit circle, then the name chip, then the line), in CSS px. The
     * picture keeps KEEP px clear of these, of the Library chip and of the
     * core's own "Everything": no branch or wire touches a word. */
    var KEEP = 6;
    function hitOf(p) { return Math.max(36, Math.round(p.r * 2 + 12)); }
    // The button's target: a circle on a cell, an oval over the brain; and
    // how far under it the name begins.
    function hitDims(p) {
      var b = brainBox(p);
      return b ? { w: b.hitW, h: b.hitH, gap: BRAIN_NAME_GAP } : { w: hitOf(p), h: hitOf(p), gap: 1 };
    }
    function coreButton(P) {
      return Boolean(P.pos.core) && ((canFocus && S.nodes.some(focusable)) || S.catalogError) &&
        (P.sheet || (P.mode === 'home' && (!P.compact || P.ring)));
    }
    function labelBox(P, id) {
      var p = P.pos[id], m = S.byId[id];
      if (!p || !m) return null;
      var dims = hitDims(p), small = P.compact && !P.sheet, top = p.y + dims.h / 2 + dims.gap;
      var line = restingLine(m).t;
      var w = id === 'core' ? Math.max(textW('Everything', small ? 11.5 : 12.5) + 18, line ? textW(line, 11, 400) + 14 : 0) : (p.lw || 90);
      return { l: p.x - w / 2, r: p.x + w / 2, t: top, b: top + (small ? 19 : 20) + (line ? 16 : 0) };
    }
    /* The way up beside the brain's name (its box cl) for a wire from below
     * it, on side sd (-1 left, 1 right): the x it climbs at, or null where
     * the screen's edge or another neuron's name (not the wire's own, `id`)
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
    // Whether the straight way from a to b passes over box (its KEEP margin included).
    function crosses(a, b, box) {
      for (var i = 0; i <= 16; i++) {
        var x = a.x + (b.x - a.x) * i / 16, y = a.y + (b.y - a.y) * i / 16;
        if (x > box.l - KEEP && x < box.r + KEEP && y > box.t - KEEP && y < box.b + KEEP) return true;
      }
      return false;
    }
    function subBox(P, id) {
      var p = P.pos[id], n = S.byId[id];
      if (!p || !n || n.kind !== 'docs' || typeof opts.onOpenLibrary !== 'function' || P.compact) return null;
      var sx = p.x + (p.lw || 90) / 2 + 8;
      if ((P.mode === 'talk' ? P.margin - GUTTER : S.w / 2 - 60) - sx < 80) return null;
      var top = p.y + hitOf(p) / 2 + 1;
      return { l: sx, r: sx + textW('Library \u203a', 11, 500) + 22, t: top, b: top + 23 };
    }
    function keepouts(P) {
      var out = [];
      function add(b, w) { if (b) out.push({ l: b.l - KEEP, r: b.r + KEEP, t: b.t - KEEP, b: b.b + KEEP, w: w || 1 }); }
      P.shown.forEach(function (id) {
        if (id === 'core' && !coreButton(P)) return;
        // A wire behind the brain's own name weighs three times another
        // name's (a ring's short wires may pass behind a neuron's plate).
        add(labelBox(P, id), id === 'core' ? 3 : 1);
        add(subBox(P, id));
      });
      return out;
    }
    function drawn(P, id) {
      // No cell for "+n more" (a chip, not a neuron), and none at the Mathis
      // mark with a conversation open: nothing is drawn in the top bar.
      return id !== 'more' && !(id === 'core' && P.mode === 'talk' && !P.compact);
    }

    /* Push apart neurons whose names would overlap, inside the region. */
    function relax(P, order, reg) {
      var core = P.pos.core, near = Math.max(70, (core.bw || 0) / 2 + 40);
      var cb = brainBox(core), cl = cb && labelBox(P, 'core');
      var bbx = cb && { l: cb.cx - cb.s - 6, r: cb.cx + cb.s + 6, t: cb.cy - cb.h / 2 - 6, b: Math.max(cb.cy + cb.h / 2, cl ? cl.b : 0) + 6 };
      order.forEach(function (m) { P.pos[m.id].lw = lw(m, P); });
      for (var it = 0; it < 90; it++) {
        var moved = false;
        for (var i = 0; i < order.length; i++) for (var j = i + 1; j < order.length; j++) {
          var a = P.pos[order[i].id], b = P.pos[order[j].id];
          var ox = (a.lw + b.lw) / 2 + 8 - Math.abs(a.x - b.x);
          var oy = 58 - Math.abs(a.y - b.y);
          if (ox > 0 && oy > 0) {
            moved = true;
            if (ox < oy * 1.6) { var sx = (a.x < b.x ? -1 : 1) * ox / 2; a.x += sx; b.x -= sx; }
            else { var sy = (a.y < b.y ? -1 : 1) * oy / 2; a.y += sy; b.y -= sy; }
          }
        }
        order.forEach(function (m) {
          var p = P.pos[m.id];
          var d = Math.hypot(p.x - core.x, p.y - core.y);
          if (d < near) { var k = near / (d || 1); p.x = core.x + (p.x - core.x) * k; p.y = core.y + (p.y - core.y) * k; moved = true; }
          // Nor may a cell, its name or its figure line touch the brain or
          // the brain's own name: out from the core until clear.
          else if (bbx) {
            var lb = labelBox(P, m.id), l = Math.min(p.x - p.r, lb ? lb.l : p.x), r = Math.max(p.x + p.r, lb ? lb.r : p.x);
            if (l < bbx.r && r > bbx.l && p.y - p.r - 4 < bbx.b && (lb ? lb.b : p.y + p.r) > bbx.t) {
              var u = 5 / (d || 1); p.x += (p.x - core.x) * u; p.y += (p.y - core.y) * u; moved = true;
            }
          }
          p.x = clamp(p.x, reg.x0 + p.lw / 2, reg.x1 - p.lw / 2);
          p.y = clamp(p.y, reg.y0 + 24, reg.y1 - 40);
        });
        if (!moved) break;
      }
    }
    /* Branch nodes: the newest few items, on dendrites pointing outward (and
     * up, away from the name below the soma), inside the screen. */
    function tipsInto(P) {
      ['chats', 'docs'].forEach(function (id) {
        var n = S.byId[id], p = P.pos[id];
        if (!n || !p) return;
        var items = id === 'chats' ? S.threads : (S.docs || []);
        var list = items.slice(0, P.compact ? 3 : TIPS_MAX);
        var core = P.pos.core;
        var away = P.compact ? Math.atan2(p.y - core.y, p.x - core.x) : (p.x < S.w / 2 ? Math.PI : 0);
        var centre = Math.atan2(Math.sin(away) - 1.2, Math.cos(away));
        var spread = Math.min(1.7, 0.5 * list.length);
        P.tips[id] = list.map(function (item, i) {
          var a = centre + (list.length > 1 ? (i / (list.length - 1) - 0.5) * spread : 0);
          var d = (P.compact ? 34 : 44) + (i % 2) * (P.compact ? 10 : 14);
          var x = Math.cos(a) * d, y = Math.sin(a) * d;
          if (p.y + y < P.R.top + 14) y = Math.abs(y) * 0.5 - 6;
          var lo = 12, hi = S.w - 12;
          if (!P.compact && P.mode === 'talk') { if (p.x < S.w / 2) hi = P.margin - GUTTER - 12; else lo = S.w - P.margin + GUTTER + 12; }
          x = clamp(p.x + x, lo, hi) - p.x;
          // A tip pushed back onto its own neuron or name by the screen edge
          // is left out rather than drawn over them.
          if (Math.hypot(x, y) < p.r + 26) return null;
          if (y > -4 && Math.abs(x) < (p.lw || 90) / 2 + 12) return null;
          return { x: x, y: y, item: item, hot: false };
        }).filter(Boolean);
      });
    }
    /* The wires and the path a signal takes from each neuron into the core.
     * With a conversation open, nothing crosses the reading column below the
     * bar: the core sits on the Mathis mark, the left chain climbs the left
     * margin to it, the right chain climbs the right margin and crosses along
     * the very top edge, above the bar's words. */
    function routesInto(P) {
      var paths = Object.create(null);
      var obstacles = [];
      P.keep = keepouts(P);
      P.shown.forEach(function (id) {
        if (!P.pos[id] || !drawn(P, id)) return;
        // The brain is an obstacle as big as it is drawn, not a cell's 40 px.
        obstacles.push({ id: id, p: P.pos[id], brain: id === 'core' ? brainBox(P.pos[id]) : null });
      });
      P.links.forEach(function (L) {
        var a = P.pos[L.a], b = P.pos[L.b];
        if (!a || !b) return;
        var seed = hash(L.a + '>' + L.b + (P.compact ? 'c' : '') + P.mode), way;
        // An axon: 1.5 px where it leaves its cell, a hairline where it
        // arrives, in the dendrites' own family.
        var w0 = 1.5, w1 = 0.85;
        // Wander between the two ends; re-rolled when it passes too close to
        // another soma or the greeting, or (with a conversation open) leaves
        // the margin.
        var best = null;
        for (var k = 0; k < 7; k++) {
          var R = rng(seed + k * 7919);
          var dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, px = -dy / d, py = dx / d;
          var side = (k % 2 ? -1 : 1) * (R() < 0.5 ? -1 : 1);
          // With a conversation open a chain bows toward the screen edge.
          if (!P.compact && P.mode === 'talk') side = (L.side === 0 ? -1 : 1) * (px >= 0 ? 1 : -1);
          var bend = side * d * (0.06 + R() * 0.12) * (1 + k * 0.25);
          // A wire climbing to a neuron goes round that neuron's name, not
          // through it, and comes into the cell from the side.
          // (A phone's ring keeps its short direct wires: there, routed round
          // the names, they looped about the small map; they pass behind the
          // opaque name plates instead.)
          var into = !P.compact && L.b !== 'core' ? beside(P, L.b, L.side, k) : null;
          if (into) {
            // One arc up to the outside of the name, then straight past it:
            // a bowed approach doubled back on itself just under the name.
            var J = { x: into[0].x, y: Math.max(into[0].y, (a.y + into[0].y) / 2) };
            way = [a, J].concat(into.slice(1), [b]);
          } else {
            // Out of a column's top neuron toward the core: away above its
            // name (and the Library chip), then the wander.
            var out = !P.compact && L.b === 'core' ? leave(P, L.a, b, k) : [];
            var s0 = out.length ? out[out.length - 1] : a;
            // Into the brain: the wire ends ON its outline, at the point
            // facing where it comes from, arriving square to the outline.
            var cb = L.b === 'core' ? brainBox(b) : null, end = b, lead = [], past = null;
            if (cb) {
              var cl = coreButton(P) ? labelBox(P, 'core') : null, li = Math.min(18, cb.s * 0.35);
              var dock = function (from) {
                var port = brainPort(from);
                end = { x: cb.cx + port.x * cb.s, y: cb.cy + port.y * cb.s };
                lead = [{ x: end.x + port.nx * li, y: end.y + port.ny * li }];
              };
              dock(Math.atan2(s0.y - cb.cy, s0.x - cb.cx));
              // From below the brain's name (a ring's lower neurons), where
              // the way in would pass behind the name: in at the brain's
              // lower side instead, left or right, up beside the name (a
              // late try takes the other side).
              if (cl && s0.y > cl.t && crosses(s0, lead[0], cl)) {
                var sd = s0.x < cb.cx - 4 ? -1 : s0.x > cb.cx + 4 ? 1 : (k % 2 ? 1 : -1);
                if ((besideName(P, cl, sd, L.a) == null && besideName(P, cl, -sd, L.a) != null) !== (k >= 4)) sd = -sd;
                dock(Math.PI / 2 - sd * (Math.PI / 2 - 0.75));
                var bx = sd < 0 ? cl.l - KEEP - 10 : cl.r + KEEP + 10;
                past = (sd < 0 ? s0.x > bx - 12 : s0.x < bx + 12) ? [{ x: bx, y: cl.b + KEEP }] : [];
                past.push({ x: bx, y: cl.t - KEEP });
              }
            }
            var edx = end.x - s0.x, edy = end.y - s0.y;
            way = past ? [a].concat(out, past, lead, [end]) : [a].concat(out, [
              { x: s0.x + edx * 0.33 + px * bend + (R() - 0.5) * 10, y: s0.y + edy * 0.33 + py * bend + (R() - 0.5) * 10 },
              { x: s0.x + edx * 0.68 + px * bend * 0.6 + (R() - 0.5) * 10, y: s0.y + edy * 0.68 + py * bend * 0.6 + (R() - 0.5) * 10 }], lead, [end]);
          }
          var path = through(seed + k, way, w0, w1, 2.4);
          var bad = clearance(path, L, P, obstacles);
          if (!best || bad < best.bad) best = { path: path, bad: bad };
          if (!bad) break;
        }
        paths[L.a] = best.path;
      });
      P.paths = paths;
      // Each neuron's route to the core: its own wire, then its parent's.
      var parent = Object.create(null);
      P.links.forEach(function (L) { parent[L.a] = L.b; });
      P.shown.forEach(function (id) {
        if (id === 'core') return;
        var chain = [], at = id, guard = 0;
        while (at && at !== 'core' && paths[at] && guard++ < 20) { chain.push(paths[at]); at = parent[at]; }
        if (chain.length) P.routes[id] = joinPaths(chain);
      });
    }
    /* A wire climbing to a neuron passes its name on the outside, clear of
     * the name's box, and turns in to the cell above the name. */
    function beside(P, id, colSide, k) {
      var b = P.pos[id], lb = labelBox(P, id), talk = P.mode === 'talk';
      var half = (lb ? Math.max(b.x - lb.l, lb.r - b.x) : (b.lw || 90) / 2) + KEEP + 8;
      var outer = colSide === 0 ? -1 : 1;
      var lo = 10, hi = S.w - 10;
      if (talk) { if (colSide === 0) hi = P.margin - GUTTER - 8; else lo = S.w - P.margin + GUTTER + 8; }
      var s = outer;
      if (b.x + s * half < lo || b.x + s * half > hi) s = -s;
      if (k >= 4 && b.x - s * half >= lo && b.x - s * half <= hi) s = -s;
      var x = clamp(b.x + s * half, lo, hi);
      var below = lb ? lb.b + 4 : b.y + b.r + 40;
      var yIn = Math.min(b.y + 3, (lb ? lb.t : b.y + b.r + 8) - KEEP - 6);
      return [{ x: x, y: below }, { x: x, y: yIn + 5 }, { x: clamp(b.x + s * (b.r + 12), lo, hi), y: yIn }];
    }
    function leave(P, id, to, k) {
      var p = P.pos[id], s = to.x >= p.x ? 1 : -1, lb = labelBox(P, id), sb = subBox(P, id);
      function farOn(s) {
        return (s > 0 ? Math.max(lb ? lb.r : p.x, sb ? sb.r : p.x) : Math.min(lb ? lb.l : p.x, sb ? sb.l : p.x)) + s * (KEEP + 12);
      }
      // The far side when the near one runs off the screen, or on a late try.
      var fits = function (s) { var f = farOn(s); return f > 6 && f < S.w - 6; };
      if (!fits(s) || (k >= 4 && fits(-s))) s = -s;
      var far = clamp(farOn(s), 6, S.w - 6);
      return [{ x: p.x + s * (p.r + 12), y: p.y - 2 }, { x: far, y: p.y - 6 }];
    }
    function clearance(path, L, P, obstacles) {
      var bad = 0, R = P.R, keep = P.keep || [];
      var hello = P.mode === 'home' && R.hello ? grow1(R.hello, 16) : null;
      for (var i = 2; i < path.pts.length - 2; i += 2) {
        var q = path.pts[i];
        for (var o = 0; o < obstacles.length; o++) {
          var ob = obstacles[o];
          if (ob.id === L.a || ob.id === L.b) continue;
          if (ob.brain) { var ex = (q.x - ob.brain.cx) / (ob.brain.s + 12), ey = (q.y - ob.brain.cy) / (ob.brain.h / 2 + 12); if (ex * ex + ey * ey < 1) bad += 2; }
          else if (Math.hypot(q.x - ob.p.x, q.y - ob.p.y) < 40) bad++;
        }
        // Under a name, a figure line or the Library chip: never.
        for (var j = 0; j < keep.length; j++) { var K = keep[j]; if (q.x > K.l && q.x < K.r && q.y > K.t && q.y < K.b) bad += 4 * K.w; }
        // Clear of the bar: not hugging its rule.
        if (!P.sheet && q.y < R.top + (P.compact ? 6 : 22)) bad += 4;
        if (hello && q.x > hello.left && q.x < hello.right && q.y > hello.top && q.y < hello.bottom) bad += 3;
        if (!P.compact && P.mode === 'talk' && q.x > P.margin - GUTTER && q.x < S.w - P.margin + GUTTER && q.y > R.top) bad += 5;
      }
      return bad;
    }

    // ── Pre-rendered layers ──
    /* The base: wires, dendrites, somas, at the device's own resolution,
     * padded for the drift, on a transparent canvas (the page's white and the
     * halos under it show through). Rendered once per layout; then the
     * compositor moves it, in whole device pixels. There is no depth layer:
     * the dark page drew one small and scaled it up, a deliberate blur behind
     * the reading column; this page keeps the column plain white. */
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
    var scratch = null;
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
      // A hairline is never under ~1.6 device pixels at 2x, or 1.1 at 1x.
      LINE_MIN = Math.max(0.8, 1.1 / S.dpr);
      var R = P.R, talk = P.mode === 'talk';
      var colRect = !P.compact && talk ? { l: P.margin - GUTTER - 4, r: S.w - P.margin + GUTTER + 4, t: R.top } : null;
      var hello = !talk && R.hello && !P.sheet ? grow1(R.hello, 8) : null;
      var keep = P.keep || keepouts(P), top = R.top + 4;
      var brain = drawn(P, 'core') ? brainBox(P.pos.core) : null;
      function avoid(x, y) {
        if (x < -2 || y < -2 || x > S.w + 2 || y > S.h + 2) return true;
        // Nothing enters the top bar.
        if (!P.sheet && y < top) return true;
        if (colRect && x > colRect.l && x < colRect.r && y > colRect.t) return true;
        if (hello && x > hello.left && x < hello.right && y > hello.top && y < hello.bottom) return true;
        if (!P.sheet && R.footTop && y > R.footTop - 4 && !P.compact) return true;
        for (var i = 0; i < keep.length; i++) { var K = keep[i]; if (x > K.l && x < K.r && y > K.t && y < K.b) return true; }
        // No dendrite grows over the brain (much bigger than the cell it replaced).
        if (brain) { var bx = (x - brain.cx) / (brain.s + 10), by = (y - brain.cy) / (brain.h / 2 + 10); if (bx * bx + by * by < 1) return true; }
        return false;
      }
      // Wires: one pale family with the dendrites, a hairline at the far end.
      P.links.forEach(function (L) {
        var path = P.paths[L.a];
        if (!S.byId[L.a] || !S.byId[L.b] || !path) return;
        tube(c, path.pts, 0, 0, WIRE, WIRE_A, 1 / LINE_W);
      });
      // Dendrites, then somas.
      P.shown.forEach(function (id) {
        var n = S.byId[id], p = P.pos[id];
        if (!n || !p || !drawn(P, id)) return;
        // The core is the brain: no dendrites. Its deep sulci stand for its
        // branches (an answer's signals run along them).
        if (n.kind === 'core' && brain) { P.geo[id] = { branches: brainFolds(brain, p), blob: [], nucleus: { x: 0, y: 0 }, brain: brain }; return; }
        var reach = n.kind === 'core' ? (P.compact ? 84 : 150) : (P.compact ? 40 : talk ? 52 : n.kind === 'div' ? 78 : 60);
        var targets = (P.tips[id] || []).map(function (t) { return { x: t.x, y: t.y }; });
        var geo = P.geo[id] = grow(hash(n.id) ^ (P.compact ? 0x55 : 0) ^ (talk ? 0x77 : 0), {
          r: p.r, reach: reach, depth: n.kind === 'core' ? 3 : 2, ox: p.x, oy: p.y, avoid: avoid,
          room: P.sheet ? null : function (a) { var up = -Math.sin(a); return up > 0.15 ? Math.max(10, (p.y - top - p.r) / up - 6) : 1e9; },
          primaries: n.kind === 'core' ? 9 : (P.compact ? 4 : 6), targets: targets,
          clearBelow: n.kind !== 'core' || coreButton(P)
        });
        geo.branches.forEach(function (br) { tube(c, br, p.x, p.y, n.body, DENDRITE_A); });
      });
      P.shown.forEach(function (id) {
        var n = S.byId[id], p = P.pos[id];
        if (!n || !p || !P.geo[id]) return;
        if (P.geo[id].brain) drawBrain(c, brain.cx, brain.cy, brain.s, n.hue);
        else drawSoma(c, { r: p.r, hue: n.hue, wash: n.wash }, P.geo[id], p.x, p.y, 1);
      });
      // Where a wire meets the brain it ends in a small bulb on the outline,
      // as an axon ends at the cell it feeds: the chains read as wired into
      // it. Each at its drawn wire's own last point, so none sits off it.
      if (brain) {
        var bk = clamp(brain.s / 75, 0.7, 1);
        P.links.forEach(function (L) {
          var path = P.paths[L.a];
          if (L.b !== 'core' || !path || !S.byId[L.a]) return;
          var e = path.pts[path.pts.length - 1];
          c.beginPath(); c.arc(e.x, e.y, Math.max(LINE_MIN, 2.3 * bk), 0, Math.PI * 2);
          c.fillStyle = css(WIRE, 1); c.fill();
          c.lineWidth = Math.max(LINE_MIN, 1.1 * bk); c.strokeStyle = css(INK, 1); c.stroke();
        });
      }
      presentBase(cv, scratch);
      S.renders++;
    }

    /* The veil: white laid over the scene, so it only ever lightens a line,
     * never softens one. On a wide screen the map already keeps out of the
     * reading column, the greeting and the prompt, so the veil is drawn only
     * to dim the neurons a focus leaves out; with no focus its canvas holds
     * no pixels at all (round 2: it was a full canvas, and its soft edges
     * showed as faint bands beside the column). A phone keeps it: its ring
     * sits behind the greeting, and its sheet's dock fades. CSS-pixel
     * resolution: smooth gradients, scaled by CSS. */
    function renderVeil(P) {
      var c = veilCtx, bg = rgbOf(BG), R = P.R, talk = P.mode === 'talk';
      var dims = anyFocus() && !(P.compact && talk && !P.sheet) && !P.tiles && !P.list;
      var phone = P.compact && !P.tiles && !P.list && !(talk && !P.sheet);
      if (!dims && !phone) {
        if (veil.width) { veil.width = 0; veil.height = 0; }
        return;
      }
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
      // A focus dims every neuron (and wire) it leaves out, so the narrowed
      // path reads from across the room.
      if (dims) {
        P.shown.forEach(function (id) {
          var n = S.byId[id], p = P.pos[id];
          if (!n || !p || n.kind === 'core' || n.kind === 'more' || isFocused(n)) return;
          var onRoute = S.nodes.some(function (m) { return isFocused(m) && P.routes[m.id] && routeHas(P, m.id, id); });
          if (onRoute) return;
          var rr = p.r * 6.5;
          var d = c.createRadialGradient(p.x, p.y, 0, p.x, p.y, rr);
          d.addColorStop(0, css(bg, 0.7)); d.addColorStop(0.6, css(bg, 0.55)); d.addColorStop(1, css(bg, 0));
          c.fillStyle = d; c.fillRect(p.x - rr, p.y - rr, rr * 2, rr * 2);
          var path = P.paths[id];
          if (path) {
            c.beginPath();
            path.pts.forEach(function (q, i) { if (i) c.lineTo(q.x, q.y); else c.moveTo(q.x, q.y); });
            c.lineWidth = 9; c.lineCap = 'round'; c.lineJoin = 'round';
            c.strokeStyle = css(bg, 0.55); c.stroke();
          }
        });
      }
    }
    function routeHas(P, from, id) {
      var parent = Object.create(null);
      P.links.forEach(function (L) { parent[L.a] = L.b; });
      var at = parent[from], guard = 0;
      while (at && at !== 'core' && guard++ < 20) { if (at === id) return true; at = parent[at]; }
      return false;
    }

    // ── Positions of the DOM parts ──
    function placeDom(P) {
      var compactLabels = P.compact;
      layer.classList.toggle('mn-compact', compactLabels);
      layer.classList.toggle('mn-list', Boolean(P.list));
      layer.classList.toggle('mn-tiles', Boolean(P.tiles));
      S.nodes.forEach(function (n) {
        var p = P.pos[n.id];
        n.shown = Boolean(p);
        // The core is a button ("Everything") where there is something to
        // narrow, or to say the divisions could not be read; not on the mark.
        if (n.kind === 'core') n.shown = coreButton(P);
        if (n.kind === 'more') { n.name = n.short = '+' + P.more + ' more'; }
        if (p) { n.x = p.x; n.y = p.y; n.r = p.r; }
        n.tips = P.tips[n.id] || [];
        var bb = n.kind === 'core' ? brainBox(p) : null;
        if (n.glowEl) {
          var g = n.glowEl;
          // Only a hovered, chosen or (the core) busy cell has a halo, and a
          // tight one: it ends above the name, so no label box cuts it.
          var size = Math.round((p ? p.r : 10) * (n.kind === 'core' ? (P.mode === 'talk' && !P.sheet ? 7 : 3.6) : 3.4));
          g.style.display = p && (n.kind !== 'more') && !P.tiles && !P.list ? '' : 'none';
          // The brain's halo: an oval a little wider and taller than it.
          var gw = bb ? Math.round(bb.w * 1.55) : size, gh = bb ? Math.round(bb.h * 1.4) : size;
          g.style.width = gw + 'px'; g.style.height = gh + 'px';
          g.classList.toggle('brain', Boolean(bb));
          if (p) g.style.transform = 'translate(' + Math.round((bb ? bb.cx : p.x) - gw / 2) + 'px,' + Math.round((bb ? bb.cy : p.y) - gh / 2) + 'px)';
        }
        if (!n.el) return;
        n.el.hidden = !n.shown;
        if (!p) return;
        var useShort = P.label[n.id] === 'short';
        n.nameEl.textContent = useShort ? n.short : n.name;
        if (useShort && n.short !== n.name) n.el.setAttribute('aria-label', n.name); else n.el.removeAttribute('aria-label');
        var hitSize = Math.max(36, Math.round(p.r * 2 + 12)), dims = hitDims(p);
        n.el.style.setProperty('--hit', hitSize + 'px');
        if (bb) { n.el.style.setProperty('--hitw', dims.w + 'px'); n.el.style.setProperty('--hith', dims.h + 'px'); }
        else { n.el.style.removeProperty('--hitw'); n.el.style.removeProperty('--hith'); }
        // Its name clear of the oval's focus ring; not in a list or tiles,
        // which draw no target.
        n.el.classList.toggle('brain', Boolean(bb) && !P.list && !P.tiles);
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
      layer.classList.toggle('mn-quiet', P.compact && !P.sheet && !P.ring);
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
     * neurons) is reused without drawing anything. */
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
    function sigOf() {
      return S.nodes.map(function (n) { return n.id + (n.level || ''); }).join('|');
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
      P.shown.forEach(function (id) { var p = P.pos[id]; parts.push(id + '@' + Math.round(p.x) + ',' + Math.round(p.y) + ',' + p.r + (p.bw ? 'b' + p.bw : '')); });
      Object.keys(P.tips).forEach(function (id) { parts.push(id + ':' + P.tips[id].map(function (t) { return t.item.id; }).join(',')); });
      if (P.R.hello && P.mode === 'home') parts.push('h' + Math.round(P.R.hello.top) + ',' + Math.round(P.R.hello.height));
      return parts.join('|');
    }
    /* Two plans that differ only by sub-pixel drift (a textarea settling
     * its height, a scrollbar) are the same picture: the scene drawn for
     * one serves the other, so typing never re-renders the background. */
    function structKey(P) {
      return [P.mode, P.sheet ? 's' : '', P.compact ? 'c' : '', P.ring ? 'r' : '', P.list ? 'l' : '', P.tiles ? 't' : '', S.w, S.h, S.dpr, S.nodeSig, P.shown.join(','),
        Object.keys(P.tips).map(function (id) { return id + ':' + P.tips[id].map(function (t) { return t.item.id; }).join(','); }).join(';')].join('|');
    }
    function samePicture(P, Q) {
      if (!P || !Q || structKey(P) !== structKey(Q)) return false;
      for (var i = 0; i < P.shown.length; i++) {
        var a = P.pos[P.shown[i]], b = Q.pos[P.shown[i]];
        if (!a || !b || Math.abs(a.x - b.x) > 3 || Math.abs(a.y - b.y) > 3 || a.r !== b.r || (a.bw || 0) !== (b.bw || 0)) return false;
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
      S.fxDpr = Math.min(dpr, S.fxCap);
      fx.width = Math.round(w * S.fxDpr); fx.height = Math.round(h * S.fxDpr);
      fx.style.width = w + 'px'; fx.style.height = h + 'px';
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
      return ambient() || (anyFocus() && !typing() && !(S.plan && S.plan.compact && !S.plan.ring && !S.sheet)) || S.busy;
    }
    function tick(now) {
      if (!S.running) return;
      if (!wantLoop(now)) { S.running = false; clearFx(true); stage.classList.toggle('mn-paused', now - S.lastInput > IDLE_MS && !S.busy); return; }
      S.raf = requestAnimationFrame(tick);
      var cap = (S.pulses.length || S.rings.length) ? S.frameCap : Math.max(S.frameCap, 1000 / FPS_AMBIENT);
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
      S.fxDpr = Math.min(S.dpr, S.fxCap);
      fx.width = Math.round(S.w * S.fxDpr); fx.height = Math.round(S.h * S.fxDpr);
      S.dirty = [];
    }
    function clearFx(all) {
      var c = fxCtx;
      c.setTransform(1, 0, 0, 1, 0, 0);
      if (all) { c.clearRect(0, 0, fx.width, fx.height); S.dirty = []; return; }
      var k = S.fxDpr;
      S.dirty.forEach(function (r) { c.clearRect(Math.floor(r[0] * k) - 1, Math.floor(r[1] * k) - 1, Math.ceil(r[2] * k) + 2, Math.ceil(r[3] * k) + 2); });
      S.dirty = [];
    }
    function stamp(c, rgb, x, y, s, a) {
      if (a <= 0.004) return;
      c.globalAlpha = a;
      c.drawImage(spr(rgb), x - s / 2, y - s / 2, s, s);
      S.dirty.push([x - s / 2, y - s / 2, s, s]);
    }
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
      c.setTransform(S.fxDpr, 0, 0, S.fxDpr, 0, 0);
      c.globalCompositeOperation = 'source-over';
      var clipped = clipTalk(c);
      // Ambient sparks: faint, outward along a division's dendrites, at a
      // rate set by its activity (never its brightness).
      if (ambient()) {
        S.nodes.forEach(function (n) {
          if (!n.shown || n.kind === 'core' || !n.geo || !n.geo.branches.length) return;
          var act = n.kind === 'div' ? activityOf(n) : 0.3;
          var every = 9500 - act * 6500;
          if (!n.lastSpark || now - n.lastSpark > every) {
            n.lastSpark = now + Math.random() * 900;
            var b = n.geo.branches[Math.floor(Math.random() * n.geo.branches.length)];
            if (b && b.length > 4) S.sparks.push({ path: b.path || (b.path = pathOf(b)), ox: n.x, oy: n.y, t0: now, dur: 1700 + Math.random() * 1100, rgb: n.rest, out: true, a: 0.6, s: 8 });
          }
        });
      }
      // A focus: a slow, steady flow along each focused neuron's route.
      if (anyFocus() && (!S.flowAt || now - S.flowAt > 2200)) {
        S.flowAt = now;
        S.nodes.forEach(function (n) {
          if (n.shown && isFocused(n) && P.routes[n.id]) S.sparks.push({ path: P.routes[n.id], ox: 0, oy: 0, t0: now, dur: 2600, rgb: n.hue, out: true, a: 0.7, s: 12 });
        });
      }
      if (S.busy && S.core && S.core.geo && (!S.core.lastSpark || now - S.core.lastSpark > 300) && S.core.shown) {
        S.core.lastSpark = now;
        var cb = S.core.geo.branches[Math.floor(Math.random() * S.core.geo.branches.length)];
        if (cb && cb.length > 4) S.sparks.push({ path: cb.path || (cb.path = pathOf(cb)), ox: S.core.x, oy: S.core.y, t0: now, dur: 1100, rgb: S.core.hue, out: false, a: 0.7, s: 9 });
      }
      S.sparks = S.sparks.filter(function (s) {
        var f = (now - s.t0) / s.dur;
        if (f >= 1) return false;
        var p = pointAt(s.path, s.out ? f : 1 - f);
        stamp(c, s.rgb, p.x + s.ox, p.y + s.oy, s.s, s.a * Math.sin(Math.PI * f));
        return true;
      });
      // Event pulses: bright, along the route into the core.
      S.pulses = S.pulses.filter(function (p) {
        var f = (now - p.t0) / p.dur;
        if (f < 0) return true;
        if (f >= 1) { flare(p.bright ? 0.25 : 0.1); return false; }
        var e = f < 0.5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2;
        var fade = Math.min(1, f * 8);
        for (var k = 4; k >= 0; k--) {
          var q = pointAt(p.path, e - k * 0.012);
          stamp(c, p.rgb, q.x, q.y, (p.bright ? 22 : 12) * (1 - k * 0.15), (p.bright ? 0.95 : 0.55) * (1 - k * 0.2) * fade);
        }
        if (p.bright) { var hq = pointAt(p.path, e); stamp(c, mix(p.rgb, INK_DEEP, 0.35), hq.x, hq.y, 11, 0.9 * fade); }
        return true;
      });
      // An answer finished: one soft ring from the core.
      S.rings = S.rings.filter(function (r) {
        var f = (now - r.t0) / 1400;
        if (f >= 1 || !S.core) return false;
        // Round a cell; an oval round the brain, from its outline out.
        var bb = brainBox(P.pos.core), cx = bb ? bb.cx : S.core.x, cy = bb ? bb.cy : S.core.y;
        var rad = (bb ? bb.s : S.core.r || 8) + 8 + f * 60, radY = bb ? bb.h / 2 + 8 + f * 60 : rad;
        c.globalAlpha = 0.55 * (1 - f);
        c.strokeStyle = css(S.core.hue, 1);
        c.lineWidth = 1.25;
        c.beginPath(); c.ellipse(cx, cy, rad, radY, 0, 0, Math.PI * 2); c.stroke();
        S.dirty.push([cx - rad - 2, cy - radY - 2, rad * 2 + 4, radY * 2 + 4]);
        return true;
      });
      if (clipped) c.restore();
      c.globalAlpha = 1;
      S.coreFlare *= 0.94;
      if (S.core && S.core.glowEl) S.core.glowEl.classList.toggle('flare', S.coreFlare > 0.15);
    }
    /* The breathing and the drift, set here on the loop's own frames (15 a
     * second on the empty console). Only on the empty console, never while
     * someone types or in a conversation — except the core's quick pulse
     * while an answer arrives. Elsewhere they hold where they are. */
    function breathe(now) {
      if (S.reduced) return;
      var t = now / 1000, amb = ambient();
      // Only the core breathes, while an answer is coming: on white a cell at
      // rest has no halo to breathe.
      var light = S.busy && S.core && S.core.glowEl && S.core.glowEl.firstChild;
      if (light) {
        var v = Math.round((0.38 / 0.9 + (1 - 0.38 / 0.9) * wave(t, 1.3, 0)) * 100) / 100;
        if (S.core.breathV !== v) { S.core.breathV = v; light.style.opacity = String(v); }
      }
      if (amb && !(now - S.driftAt < 1000)) {
        S.driftAt = now;
        // Whole device pixels only: a fractional offset has the compositor
        // resample the whole scene, which softens every line in it.
        var d = driftAt(t), k = S.dpr || 1;
        var dx = Math.round(d[0] * k) / k, dy = Math.round(d[1] * k) / k;
        if (dx !== S.driftX || dy !== S.driftY) {
          S.driftX = dx; S.driftY = dy;
          drifter.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
        }
      }
    }
    /* 0 → 1 → 0 over twice `period` seconds, eased in and out at each end. */
    function wave(t, period, phase) {
      var x = ((t + phase) / period) % 2;
      if (x > 1) x = 2 - x;
      return easeInOut(x);
    }
    function easeInOut(x) { return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2; }
    /* The drift: (-2,1) → (1.5,-2) → (2,1.5) px and back, 46 s each way. */
    var DRIFT = [[-2, 1], [1.5, -2], [2, 1.5]];
    function driftAt(t) {
      var x = (t / 46) % 2;
      if (x > 1) x = 2 - x;
      var k = x < 0.5 ? 0 : 1, e = easeInOut(x < 0.5 ? x * 2 : (x - 0.5) * 2);
      return [DRIFT[k][0] + (DRIFT[k + 1][0] - DRIFT[k][0]) * e, DRIFT[k][1] + (DRIFT[k + 1][1] - DRIFT[k][1]) * e];
    }
    function still() {
      // Reduced motion: no loop; the scene is already a still picture. Only
      // the glows' state classes change, without animation.
      clearFx(true);
    }
    function flare(v) { S.coreFlare = Math.min(1, S.coreFlare + v); }
    function activityOf(n) {
      var f = figuresFresh() ? figuresFor(n) : null;
      return f && num(f.activity) ? clamp(f.activity, 0, 1) : 0.3;   // no activity at this level: a neutral rate
    }

    function addPulse(n, bright, delay) {
      var P = S.plan;
      if (!n || !P || !P.routes[n.id] || S.reduced) return;
      S.pulses.push({ path: P.routes[n.id], t0: performance.now() + (delay || 0), dur: Math.min(2600, 900 + P.routes[n.id].total * 1.4) + Math.random() * 200,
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
      if (!S.reduced) S.rings.push({ t0: performance.now() });
      flare(0.2);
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
        nodesForDigest(d).forEach(function (n, i) { if (n.shown) { addPulse(n, true, i * 120); addPulse(n, true, i * 120 + 220); } });
        kick();
      });
    }

    // ── Modes and the sheet ──
    function setMode(m) {
      m = m === 'talk' ? 'talk' : 'home';
      if (m === S.mode) return;
      S.mode = m;
      modeMarks();
      if (m === 'talk' && !S.sheet) hideBase();
      hideCard(); hideTip();
      schedule(true);
    }
    /* Into a conversation, the empty console's picture goes at once, with
     * the band: left up while the conversation's picture faded in (.6 s),
     * its wires stopped sharp at the band's edge and its cells lay beside
     * the new ones. The margins clear, and the conversation's picture fades
     * in on white. New needs none of this (no band: the brain fades in over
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
     * console's brain and its wires showed over the first question and its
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
      // picture cut off at the old height, names on neurons not drawn.
      var resized = window.innerWidth !== S.w || window.innerHeight !== S.h;
      if (resized) {
        clearTimeout(resizeT);
        resize();
        // A new picture for the new window is on its way, laid out from
        // the page as it is now.
        if (want) return;
      }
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
        inerted.forEach(function (c) { c.inert = false; });
        own.forEach(function (e) { if (e.parentNode) e.parentNode.removeChild(e); });
        host.classList.remove('mn-has-ring');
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

  window.MathisNeurons = { mount: mount, version: 3, tints: TINTS };
})();
