/*!
 * YourCVy — app.js
 * The workspace controller for the home page: upload and reading pipeline, the
 * full-viewport editor (Design · Content · AI coach · live preview), the draft kept in
 * sessionStorage, the download / checkout flow, toasts and the landing-page hooks.
 *
 * Contracts (see _audit/SPEC.md):
 *   §4   window.CV (cv-core.js, loaded before this file), window.CVParse and window.CVPdf
 *        (lazy-loaded here), window.Coach (coach.js, loaded before this file),
 *        server endpoints /.netlify/functions/chat and /.netlify/functions/checkout.
 *   §5   hooks on index.html: #cvFile, [data-action], [data-dropzone], #resumeBanner,
 *        #coachLauncher, #appRoot, #templates filter chips, deep links.
 *   §5.1 workspace UX.
 *
 * Classic script, loaded with `defer` after site.js → cv-core.js → coach.js.
 * No inline handlers, no eval, no inline scripts (strict CSP). Everything heavy
 * (pdf.js, mammoth, the parser, the PDF engine) is loaded only when the user acts.
 *
 * Contents
 *   1.  Configuration
 *   2.  Small utilities
 *   3.  Script loader (SRI, once-only promises)
 *   4.  Network helpers (timeouts, abort)
 *   5.  State and the draft in sessionStorage
 *   6.  Live regions and toasts
 *   7.  Dialogs (native <dialog>)
 *   8.  Upload pipeline
 *   9.  Workspace shell (open/close, tabs, responsive)
 *   10. Live preview
 *   11. Design tab
 *   12. Content tab
 *   13. Download and checkout
 *   14. Coach glue
 *   15. Landing-page hooks
 *   16. Deep links, Stripe return, start-up
 *   17. Test hook (window.YourCVyApp)
 */
(function () {
  'use strict';

  var CV = window.CV;
  if (!CV || typeof CV.render !== 'function') {
    if (window.console) console.error('[app.js] cv-core.js must be loaded before app.js.');
    return;
  }
  if (window.YourCVyApp) return; // loaded twice: keep the first instance

  /* ==========================================================================
     1. Configuration
     ========================================================================== */

  /* Third-party libraries: exact versions, self-hosted in /assets/vendor/ (SPEC §9), each
     with its SRI hash. The production CSP is `script-src 'self'`, so nothing may come from a
     CDN. html2canvas and jsPDF are loaded by cv-pdf.js; getCVPdf() hands it these URLs.
     Nothing else in this file refers to library URLs. */
  var VENDOR_DIR = '/assets/vendor/';
  var VENDOR = {
    pdfjs: {
      src: VENDOR_DIR + 'pdfjs-3.11.174/pdf.min.js',
      integrity: 'sha512-q+4liFwdPC/bNdhUpZx6aXDx/h77yEQtn4I1slHydcbZK34nLaR3cAeYSJshoxIOq3mjEf7xJE8YWIUHMn+oCQ==',
      globalName: 'pdfjsLib',
      workerSrc: VENDOR_DIR + 'pdfjs-3.11.174/pdf.worker.min.js',
    },
    mammoth: {
      src: VENDOR_DIR + 'mammoth-1.13.0/mammoth.browser.min.js',
      integrity: 'sha512-5hAL8cCOeSztnaZ+3xjLAflXeSwJpGrdrH6McLq2Dtl0vfvCQw+jO9q652eMASTNAU8anRvrXnlW9QqzlfN2HA==',
      globalName: 'mammoth',
    },
    html2canvas: {
      src: VENDOR_DIR + 'html2canvas-1.4.1/html2canvas.min.js',
      integrity: 'sha512-BNaRQnYJYiPSqHHDb58B0yaPfCu+Wgds8Gp/gU33kqBtgNS4tSPHuGibyoeqMV/TJlSKda6FXzoEyYGjTe+vXA==',
    },
    jspdf: {
      src: VENDOR_DIR + 'jspdf-4.2.1/jspdf.umd.min.js',
      integrity: 'sha512-plOdviVmws4Y3JAvbnpfKb2hVxKM1lCwsi3vmElYRj+tiDLffZ4FVUj5a8vyKJ9pIgl8JCAHEJ4D1iUKBecswg==',
    },
  };

  /* Our own lazy modules inherit app.js's ?v= query so a deploy never mixes versions. */
  var OWN_QUERY = (function () {
    try {
      var s = document.currentScript && document.currentScript.src;
      return s ? new URL(s, location.href).search : '';
    } catch (e) { return ''; }
  })();
  var LOCAL = {
    cvParse: '/assets/js/cv-parse.js' + OWN_QUERY,
    cvPdf: '/assets/js/cv-pdf.js' + OWN_QUERY,
  };

  var API = {
    chat: '/.netlify/functions/chat',
    checkout: '/.netlify/functions/checkout',
  };

  var LIMIT = {
    upload: 10 * 1024 * 1024,     // SPEC §1: up to 10 MB
    aiPdf: 4 * 1024 * 1024,       // larger PDFs go to the AI as text (Netlify 6 MB body limit, PERF-09)
    aiText: 30000,                // server cap for parse_text
    timeout: 55000,               // client-side timeout for every server call (SPEC §4.5)
    photoSide: 480,
    photoQuality: 0.85,
    photoChars: 165000,           // ≈ 120 KB of JPEG as base64
    toastMin: 5000,
  };

  var KEYS = {
    draft: 'yourcvy:draft:v2',
    paid: 'yourcvy:paid:v2',
  };

  var IMG_SM = '/assets/img/templates/sm/';
  var SESSION_RX = /^cs_(test|live)_[A-Za-z0-9]{10,255}$/;
  var DEFAULT_FORMAT = { paper: 'A4', scale: 1, spacing: 'normal', font: '', lang: 'en' };
  var DESKTOP_QUERY = '(min-width: 1024px)';

  var FAMILY_LABEL = { light: 'Light', mid: 'Mid-tone', dark: 'Dark', bold: 'Bold' };
  var GROUP_LABEL = { simple: 'Simple', sidebar: 'Sidebar', design: 'Design-led' };
  var TIER_TEXT = {
    1: 'Single column: the safest choice for online job portals.',
    2: 'Clean multi-column layout: usually fine for job portals.',
    3: 'Design-first: best when you send your CV to a person.',
  };
  var SPACING_LABEL = { compact: 'Compact', normal: 'Normal', relaxed: 'Relaxed' };
  var SECTION_PRESETS = ['Projects', 'Volunteering', 'Certifications', 'Publications', 'Interests'];
  /* The section title a quick-add button inserts, in the CV's heading language (the
     buttons themselves stay in English, like the rest of the editor). */
  var PRESET_TITLES = {
    en: SECTION_PRESETS,
    de: ['Projekte', 'Ehrenamt', 'Zertifikate', 'Publikationen', 'Interessen'],
    fr: ['Projets', 'Bénévolat', 'Certifications', 'Publications', 'Centres d’intérêt'],
    es: ['Proyectos', 'Voluntariado', 'Certificaciones', 'Publicaciones', 'Intereses'],
    it: ['Progetti', 'Volontariato', 'Certificazioni', 'Pubblicazioni', 'Interessi'],
    nl: ['Projecten', 'Vrijwilligerswerk', 'Certificaten', 'Publicaties', 'Interesses'],
    pt: ['Projetos', 'Voluntariado', 'Certificações', 'Publicações', 'Interesses'],
  };

  var COPY = {
    ready: 'Your CV is ready — check the details, then pick a design.',
    basicReader: 'Our AI is unavailable, so we used the basic reader — please check the details.',
    basicReaderRate: 'You’ve uploaded several CVs in a short time, so the AI is paused for a few minutes. We used our basic reader for now — please check the details.',
    letter: 'This looks like a cover letter rather than a CV. We filled in what we could — for the best result, upload your CV.',
    docOld: 'Old .doc files can’t be read. In Word choose File › Save As › Word Document (.docx) or PDF, then upload that file.',
    wrongType: 'Please upload a PDF or a Word (.docx) file.',
    tooBig: 'This file is larger than 10 MB. Please upload a smaller PDF or .docx, for example one saved without large images.',
    empty: 'This file is empty. Please choose your CV file again.',
    unreadable: 'We couldn’t read this file. Try exporting it again as PDF from Word or Google Docs, or upload the .docx file.',
    loadFailed: 'We couldn’t load the file reader. Please check your connection and try again.',
    noText: 'We couldn’t find any text in this file. If it is a scan or a photo of your CV, please upload the original Word file or a PDF exported from Word or Google Docs.',
    scannedNoAi: 'This PDF looks like a scanned image, so it has no text we can read, and our AI (which can read scans) is unavailable right now. Please try again in a few minutes, or upload a PDF exported from Word or Google Docs.',
    scannedRate: 'This PDF looks like a scanned image, so it has no text we can read. Our AI can read scans, but it is paused for a few minutes because several CVs were uploaded in a short time. Please try again shortly, or upload a PDF exported from Word or Google Docs.',
    noTextRate: 'We couldn’t find enough text in this file, and our AI is paused for a few minutes because several CVs were uploaded in a short time. Please try again shortly.',
    scannedBig: 'This PDF looks like a scanned image. Our AI can read scans up to 4 MB, and this file is larger. Please upload a smaller PDF, or one exported from Word or Google Docs.',
    cancelled: 'Upload cancelled.',
    paymentsDown: 'Payments are temporarily unavailable. Please try again in a few minutes.',
    pdfFailed: 'We couldn’t create your PDF. Please try again. If it keeps happening, email hello@yourcvy.com.',
    pdfToolsFailed: 'The PDF tools couldn’t be loaded. Please check your connection and try again.',
  };

  /* ==========================================================================
     2. Small utilities
     ========================================================================== */

  var doc = document;
  var root = doc.documentElement;
  var esc = CV.esc;

  function $(sel, ctx) { return (ctx || doc).querySelector(sel); }
  function $$(sel, ctx) { return Array.prototype.slice.call((ctx || doc).querySelectorAll(sel)); }
  function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }
  function warn(msg, err) { if (window.console && console.warn) console.warn('[app.js] ' + msg, err || ''); }

  function onReady(fn) {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  /** Debounce with flush() (run now if pending) and cancel(). */
  function debounce(fn, ms) {
    var timer = 0, pending = false;
    function run() { timer = 0; if (pending) { pending = false; fn(); } }
    function d() { pending = true; clearTimeout(timer); timer = setTimeout(run, ms); }
    d.flush = function () { clearTimeout(timer); run(); };
    d.cancel = function () { clearTimeout(timer); timer = 0; pending = false; };
    return d;
  }

  /** Run fn on the next frame. requestAnimationFrame does not fire in hidden tabs (and
   *  sometimes not in hidden panes), so a timeout runs it anyway; whichever comes first wins. */
  function nextFrame(fn) {
    var done = false;
    function run() { if (!done) { done = true; fn(); } }
    if (doc.visibilityState === 'hidden' || typeof window.requestAnimationFrame !== 'function') {
      setTimeout(run, 16);
      return;
    }
    window.requestAnimationFrame(run);
    setTimeout(run, 120);
  }

  /** sessionStorage that never throws (private mode, blocked storage, quota). */
  var store = {
    get: function (k) { try { return window.sessionStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { window.sessionStorage.setItem(k, v); return true; } catch (e) { return false; } },
    remove: function (k) { try { window.sessionStorage.removeItem(k); } catch (e) { /* ignore */ } },
  };

  function readJSON(key) {
    var raw = store.get(key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  /** Lucide-style icons (1.75 stroke, currentColor, aria-hidden). */
  var ICONS = {
    back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
    design: '<circle cx="13.5" cy="6.5" r="1"/><circle cx="17.5" cy="10.5" r="1"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="6.5" cy="12.5" r="1"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2z"/>',
    content: '<path d="M12 20h9"/><path d="M16.38 3.62a1 1 0 0 1 3 3L7.37 18.64a2 2 0 0 1-.86.5l-2.87.84a.5.5 0 0 1-.62-.62l.84-2.87a2 2 0 0 1 .5-.86z"/>',
    coach: '<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96l-6.14 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/>',
    preview: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    up: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
    down: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
    file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    fit: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    spinner: '<path d="M21 12a9 9 0 1 1-6.22-8.56"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  };

  function icon(name, cls) {
    return '<svg class="icon' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + (ICONS[name] || '') + '</svg>';
  }

  /** "Lena Hoffmann" → "Lena-Hoffmann-CV.pdf"; accents transliterated (José Núñez → Jose-Nunez). */
  var TRANSLIT = { 'ß': 'ss', 'ẞ': 'SS', 'æ': 'ae', 'Æ': 'AE', 'ø': 'o', 'Ø': 'O', 'œ': 'oe', 'Œ': 'OE', 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D', 'ð': 'd', 'Ð': 'D', 'þ': 'th', 'Þ': 'Th', 'ı': 'i' };
  function asciiName(name) {
    var s = String(name || '').replace(/[ßẞæÆøØœŒłŁđĐðÐþÞı]/g, function (c) { return TRANSLIT[c]; });
    try { s = s.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (e) { /* old engines */ }
    return s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  }
  function pdfFileName(name) {
    var base = asciiName(name);
    return (base ? base + '-' : '') + 'CV.pdf';
  }
  /** Loose identity of a person's name (case, accents and punctuation ignored). */
  function nameKey(name) { return asciiName(name).toLowerCase().replace(/-/g, ''); }

  function formatBytes(n) {
    if (n < 1024) return n + ' bytes';
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

  function priceLabel(cfg) {
    var cents = cfg && cfg.amount > 0 ? cfg.amount : 500;
    return '€' + (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));
  }

  function fileExt(file) {
    var m = /\.([a-z0-9]+)$/i.exec((file && file.name) || '');
    return m ? m[1].toLowerCase() : '';
  }

  function isDesktop() {
    return !!(window.matchMedia && window.matchMedia(DESKTOP_QUERY).matches);
  }

  function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function focusEl(el) {
    if (!el) return;
    try { el.focus({ preventScroll: false }); } catch (e) { el.focus(); }
  }

  /* ==========================================================================
     3. Script loader — once-only promises, SRI for third-party files
     ========================================================================== */

  var scriptCache = {};

  /**
   * Load a classic script once. Resolves with window[globalName] (or true).
   * A failed load is forgotten so the next call can retry.
   * @param {string} src
   * @param {{integrity?:string, globalName?:string}} [opts]
   */
  function loadScript(src, opts) {
    opts = opts || {};
    var g = opts.globalName;
    if (g && window[g]) return Promise.resolve(window[g]);
    if (scriptCache[src]) return scriptCache[src];
    var p = new Promise(function (resolve, reject) {
      var s = doc.createElement('script');
      function fail(message) {
        delete scriptCache[src];
        if (s.parentNode) s.parentNode.removeChild(s);
        var err = new Error(message);
        err.kind = 'load';
        reject(err);
      }
      s.src = src;
      s.async = true;
      if (opts.integrity) {
        s.integrity = opts.integrity;
        s.crossOrigin = 'anonymous';
        s.referrerPolicy = 'no-referrer';
      }
      s.onload = function () {
        if (g && !window[g]) fail(g + ' is missing after loading ' + src);
        else resolve(g ? window[g] : true);
      };
      s.onerror = function () { fail('Could not load ' + src); };
      doc.head.appendChild(s);
    });
    scriptCache[src] = p;
    return p;
  }

  function getPdfjs() {
    return loadScript(VENDOR.pdfjs.src, VENDOR.pdfjs).then(function (lib) {
      // The worker must be configured before the first getDocument() call (SEO-03).
      if (lib && lib.GlobalWorkerOptions && !lib.GlobalWorkerOptions.workerSrc) {
        lib.GlobalWorkerOptions.workerSrc = VENDOR.pdfjs.workerSrc;
      }
      return lib;
    });
  }
  function getMammoth() { return loadScript(VENDOR.mammoth.src, VENDOR.mammoth); }
  function getCVParse() { return loadScript(LOCAL.cvParse, { globalName: 'CVParse' }); }

  /** cv-pdf.js, told once to load html2canvas and jsPDF from our own /assets/vendor/. */
  var pdfConfigured = false;
  function getCVPdf() {
    return loadScript(LOCAL.cvPdf, { globalName: 'CVPdf' }).then(function (lib) {
      if (!pdfConfigured && lib && typeof lib.configure === 'function') {
        pdfConfigured = true;
        try {
          lib.configure({ vendor: { html2canvas: VENDOR.html2canvas, jspdf: VENDOR.jspdf } });
        } catch (e) { warn('CVPdf.configure failed', e); }
      }
      return lib;
    });
  }

  /* ==========================================================================
     4. Network helpers
     ========================================================================== */

  /** An AbortSignal that follows `parent` and also aborts after `ms`. */
  function linkedSignal(parent, ms) {
    var ctl = new AbortController();
    var timedOut = false;
    var timer = ms ? setTimeout(function () { timedOut = true; ctl.abort(); }, ms) : 0;
    function onAbort() { ctl.abort(); }
    if (parent) {
      if (parent.aborted) ctl.abort();
      else parent.addEventListener('abort', onAbort, { once: true });
    }
    return {
      signal: ctl.signal,
      timedOut: function () { return timedOut; },
      done: function () { clearTimeout(timer); if (parent) parent.removeEventListener('abort', onAbort); },
    };
  }

  /**
   * fetch + JSON with a timeout. Resolves { ok, status, data } for any HTTP answer;
   * rejects with err.kind = 'timeout' | 'aborted' | 'network' when there is no answer.
   */
  function requestJSON(url, options) {
    var o = options || {};
    var link = linkedSignal(o.signal, o.timeout == null ? LIMIT.timeout : o.timeout);
    var init = {
      method: o.method || 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      signal: link.signal,
    };
    if (o.body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(o.body);
    }
    return fetch(url, init).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        return { ok: res.ok, status: res.status, data: data && typeof data === 'object' ? data : {} };
      });
    }).catch(function () {
      var err = new Error('request failed');
      err.kind = link.timedOut() ? 'timeout' : (o.signal && o.signal.aborted) ? 'aborted' : 'network';
      throw err;
    }).finally(link.done);
  }

  /** Ask the server's AI to read a CV. Never rejects: { cv, truncated } or { error }. */
  function aiParse(body, signal) {
    return requestJSON(API.chat, { method: 'POST', body: body, signal: signal }).then(function (r) {
      if (r.ok && r.data && r.data.cv && typeof r.data.cv === 'object') return { cv: r.data.cv, truncated: !!r.data.truncated };
      return { error: 'http', status: r.status };
    }, function (err) {
      return { error: err.kind || 'network' };
    });
  }

  function fileToBase64(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () {
        var s = String(fr.result || '');
        resolve(s.slice(s.indexOf(',') + 1));
      };
      fr.onerror = function () { reject(fr.error || new Error('read failed')); };
      fr.readAsDataURL(file);
    });
  }

  /* ==========================================================================
     5. State and the draft in sessionStorage
     ========================================================================== */

  var DEFAULT_LAYOUT = (CV.layout('sidebar-l') || CV.LAYOUTS[0]).id;

  /**
   * The single source of truth. `cv` is the editor's working copy: CV.normalize()
   * shape, but blank entries the user just added are kept (render() drops them).
   */
  var state = {
    cv: null,
    cvId: '',                      // random id of the CV that was uploaded / loaded (paid entitlement)
    isDemo: false,
    edited: false,                 // the user changed the content since it was uploaded / loaded
    layoutId: DEFAULT_LAYOUT,
    paletteId: CV.layout(DEFAULT_LAYOUT).defaultPalette,
    paletteChosen: false,          // false → switching layout also switches to its default palette
    format: clone(DEFAULT_FORMAT),
    title: '',                     // custom document title ('' = "<name> — CV")
    hidden: {},                    // sections kept in the editor but left off the CV: {summary:true, …}
  };

  /** Sections that can be hidden from the CV (their content stays in the editor). */
  var HIDEABLE = ['summary', 'experience', 'education', 'skills', 'languages', 'sections', 'photo'];

  var ID_RX = /^[a-z0-9]{6,32}$/;
  function newId() {
    try {
      var a = new Uint32Array(3);
      window.crypto.getRandomValues(a);
      return Array.prototype.map.call(a, function (n) { return n.toString(36); }).join('').slice(0, 24);
    } catch (e) {
      return (Date.now().toString(36) + Math.random().toString(36).slice(2, 10)).slice(0, 24);
    }
  }

  function validHidden(h) {
    var out = {};
    if (h && typeof h === 'object') HIDEABLE.forEach(function (k) { if (h[k] === true) out[k] = true; });
    return out;
  }

  function validFormat(f) {
    var o = f && typeof f === 'object' ? f : {};
    var scale = Number(o.scale);
    return {
      paper: o.paper === 'Letter' ? 'Letter' : 'A4',
      scale: isFinite(scale) ? Math.round(clamp(scale, 0.9, 1.15) * 20) / 20 : 1,
      spacing: SPACING_LABEL[o.spacing] ? o.spacing : 'normal',
      font: CV.FONTS.some(function (x) { return x.id === o.font; }) ? o.font : '',
      lang: CV.LANGS.some(function (x) { return x.code === o.lang; }) ? o.lang : 'en',
    };
  }

  function layoutObj() { return CV.layout(state.layoutId) || CV.layout(DEFAULT_LAYOUT); }
  function paletteObj() { return CV.palette(state.paletteId) || CV.palette(layoutObj().defaultPalette) || CV.PALETTES[0]; }

  function demoCv() {
    var cv = CV.normalize(clone(CV.DEMO));
    if (CV.DEMO_PHOTO) cv.photo = CV.DEMO_PHOTO; // illustrated avatar, so photo layouts look complete
    return cv;
  }

  function docTitle() {
    var t = (state.title || '').trim();
    if (t) return t;
    var name = state.cv && state.cv.name ? state.cv.name.trim() : '';
    return (name || 'Untitled') + ' — CV';
  }

  function renderOpts(extra) {
    var f = state.format;
    var o = { paper: f.paper, scale: f.scale, spacing: f.spacing, font: f.font, lang: f.lang };
    if (extra) Object.keys(extra).forEach(function (k) { o[k] = extra[k]; });
    return o;
  }

  /** The CV as it is printed: hidden sections are left out (they stay in the editor). */
  function printedCv() {
    var cv = clone(state.cv) || demoCv();
    cv.lang = state.format.lang;
    Object.keys(state.hidden).forEach(function (k) {
      if (!state.hidden[k]) return;
      cv[k] = typeof cv[k] === 'string' ? '' : Array.isArray(cv[k]) ? [] : cv[k];
    });
    return cv;
  }

  function currentHtml(extra) {
    return CV.render(state.layoutId, state.paletteId, printedCv(), renderOpts(extra));
  }

  /* ---- Draft persistence ---- */

  var draftStatus = 'idle'; // idle | saved | partial | failed
  var photoDropWarned = false;

  function draftPayload(withPhoto) {
    var cv = clone(state.cv);
    if (!withPhoto && cv) cv.photo = '';
    return JSON.stringify({
      v: 2, savedAt: Date.now(), cv: cv, cvId: state.cvId, isDemo: state.isDemo, edited: state.edited,
      layoutId: state.layoutId, paletteId: state.paletteId, paletteChosen: state.paletteChosen,
      format: state.format, title: state.title, hidden: state.hidden,
      photoDropped: !withPhoto && !!(state.cv && state.cv.photo),
    });
  }

  /** Save now. The photo is included only if it fits in the browser's quota. */
  function writeDraft() {
    saveDraftSoon.cancel();
    if (!state.cv) return 'idle';
    if (store.set(KEYS.draft, draftPayload(true))) draftStatus = 'saved';
    else if (state.cv.photo && store.set(KEYS.draft, draftPayload(false))) {
      draftStatus = 'partial';
      if (!photoDropWarned) {
        photoDropWarned = true;
        toast('Your photo is too large to keep in this tab’s draft. It stays while this page is open.', { type: 'warn' });
      }
    } else draftStatus = 'failed';
    updateDraftStatus();
    return draftStatus;
  }
  var saveDraftSoon = debounce(writeDraft, 400);

  function readDraft() {
    var d = readJSON(KEYS.draft);
    if (!d || d.v !== 2 || !d.cv || typeof d.cv !== 'object') return null;
    return {
      cv: CV.normalize(d.cv),
      cvId: typeof d.cvId === 'string' && ID_RX.test(d.cvId) ? d.cvId : newId(),
      isDemo: !!d.isDemo,
      edited: !!d.edited,
      layoutId: CV.layout(d.layoutId) ? d.layoutId : DEFAULT_LAYOUT,
      paletteId: CV.palette(d.paletteId) ? d.paletteId : null,
      paletteChosen: !!d.paletteChosen,
      format: validFormat(d.format),
      title: typeof d.title === 'string' ? d.title.slice(0, 120) : '',
      hidden: validHidden(d.hidden),
      photoDropped: !!d.photoDropped,
      savedAt: Number(d.savedAt) || 0,
    };
  }

  function applyDraft(d) {
    state.cv = d.cv;
    state.cvId = d.cvId || newId();
    state.isDemo = d.isDemo;
    state.edited = !!d.edited;
    state.layoutId = d.layoutId;
    state.paletteId = d.paletteId || CV.layout(d.layoutId).defaultPalette;
    state.paletteChosen = d.paletteChosen;
    state.format = d.format;
    state.title = d.title;
    state.hidden = validHidden(d.hidden);
  }

  function clearDraft() { store.remove(KEYS.draft); }

  /** Everything that makes up "the CV in this tab" (for undo after a replace). */
  function snapshot() {
    return clone({ cv: state.cv, cvId: state.cvId, isDemo: state.isDemo, edited: state.edited, title: state.title,
      format: state.format, layoutId: state.layoutId, paletteId: state.paletteId, paletteChosen: state.paletteChosen,
      hidden: state.hidden });
  }
  function restoreSnapshot(s) {
    Object.keys(s).forEach(function (k) { state[k] = clone(s[k]); });
  }

  /* ---- Paid entitlement (re-download for the rest of the tab session) ---- */

  function readPaid() { return readJSON(KEYS.paid); }
  function markPaid(sessionId) {
    store.set(KEYS.paid, JSON.stringify({
      sessionId: sessionId,
      cvId: state.cv ? state.cvId : '',
      name: state.cv ? nameKey(state.cv.name) : '',
      at: Date.now(),
    }));
  }
  /**
   * €5 once per CV: a payment in this tab covers the CV it was made for. That CV is
   * recognised by its id (so fixing a typo in the name after paying doesn't ask for money
   * again) or by the person's name (so uploading the same person's CV again works too).
   */
  function isPaidForCurrent() {
    var p = readPaid();
    if (!p || typeof p !== 'object' || !state.cv) return false;
    if (!p.name && !p.cvId) { // paid before the CV was back in this tab: bind it to this CV now
      p.cvId = state.cvId;
      p.name = nameKey(state.cv.name);
      store.set(KEYS.paid, JSON.stringify(p));
      return true;
    }
    if (p.cvId && p.cvId === state.cvId) return true;
    return !!p.name && p.name === nameKey(state.cv.name);
  }

  /* ---- Change propagation ---- */

  var renderSoon = debounce(function () { scheduleRender(); }, 180);
  var coachSoon = debounce(function () { updateCoachContext(); }, 700);

  /**
   * Something changed. kind: 'content' (typing; debounced), 'design' (instant),
   * 'replace' (a whole new CV: rebuild the form).
   */
  function changed(kind) {
    if (kind === 'content' && state.isDemo && state.cv && state.cv.name.trim() !== CV.DEMO.name) {
      state.isDemo = false; // the sample has become the user's own CV
    }
    if (!undoing && kind !== 'design') {
      if (kind === 'content') state.edited = true;
      dismissEditToasts();
      if (pendingUndo && (pendingUndo.untilEdit || kind === 'replace')) clearUndo();
    }
    if (!undoing) unsaved = true;
    if (kind === 'replace') aiSuggest.reset();
    if (kind === 'replace' && ws.built) buildContent();
    if (kind === 'content') renderSoon();
    else { renderSoon.cancel(); scheduleRender(); }
    if (ws.built) {
      if (kind !== 'content') syncDesign();
      else updatePhotoNotes();
      updateTitle();
    }
    saveDraftSoon();
    if (kind === 'content') coachSoon();
    else updateCoachContext();
  }

  /* ---- One-step undo: the last removal, replace or AI rewrite ----
     Reachable from the notification / inline "Undo" button and with Ctrl/Cmd+Z outside
     text fields (text fields keep the browser's own undo). An undo that would clash with
     newer edits (untilEdit) is withdrawn at the next edit. */

  var pendingUndo = null; // { run, done, untilEdit, cvId, toastRef, onClear }
  var undoing = false;
  var UNDO_KEY = (function () {
    var nav = window.navigator || {};
    var p = (nav.userAgentData && nav.userAgentData.platform) || nav.platform || '';
    return /Mac|iPhone|iPad|iPod/.test(p) ? 'Command+Z' : 'Ctrl+Z';
  })();
  var unsaved = false;    // edits since the last PDF download or draft-file save

  /**
   * @param {{run:function, done?:string, untilEdit?:boolean, toast?:{message:string, type?:string}, onClear?:function}} o
   */
  function offerUndo(o) {
    clearUndo();
    o.cvId = state.cvId;
    pendingUndo = o;
    if (o.toast) {
      o.toastRef = toast(o.toast.message, { type: o.toast.type || 'info', sticky: true, action: { label: 'Undo', onClick: runUndo } });
    }
    return o;
  }

  function clearUndo() {
    var u = pendingUndo;
    pendingUndo = null;
    if (!u) return;
    if (u.toastRef) u.toastRef.dismiss();
    if (typeof u.onClear === 'function') { try { u.onClear(); } catch (e) { /* ignore */ } }
  }

  function runUndo() {
    var u = pendingUndo;
    if (!u) return false;
    pendingUndo = null;
    if (u.toastRef) u.toastRef.dismiss();
    if (u.cvId !== state.cvId) return false; // a different CV has been loaded since
    undoing = true;
    try { u.run(); } catch (e) { warn('undo failed', e); } finally { undoing = false; }
    if (u.done) announce(u.done);
    return true;
  }

  /* ==========================================================================
     6. Live regions and toasts
     ========================================================================== */

  var editToasts = []; // toasts that go away at the user's next edit

  function dismissEditToasts() {
    var list = editToasts;
    editToasts = [];
    list.forEach(function (t) { t.dismiss(); });
  }

  var appRoot = null;
  var chrome = { stack: null, polite: null, assertive: null };

  function liveRegionsHTML() {
    return '<div class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-live="polite"></div>' +
      '<div class="sr-only" role="alert" aria-live="assertive" aria-atomic="true" data-live="assertive"></div>';
  }

  /** The open modal dialog, if any: everything outside it is inert, so toasts and
   *  announcements must live inside it. */
  function topModal() {
    var open = $$('dialog[open]');
    for (var i = open.length - 1; i >= 0; i--) {
      var isModal = true;
      try { isModal = open[i].matches(':modal'); } catch (e) { /* older engines */ }
      if (isModal) return open[i];
    }
    return null;
  }

  function announce(message, assertive) {
    var host = topModal() || appRoot;
    if (!host) return;
    var region = host.querySelector(assertive ? '[data-live="assertive"]' : '[data-live="polite"]');
    if (!region) region = assertive ? chrome.assertive : chrome.polite;
    if (!region) return;
    region.textContent = '';
    // A short delay makes screen readers announce repeated identical messages too.
    setTimeout(function () { region.textContent = message; }, 60);
  }

  function placeToastStack() {
    if (!chrome.stack) return;
    var host = topModal() || appRoot;
    if (chrome.stack.parentNode !== host) host.appendChild(chrome.stack);
  }

  /**
   * Show a toast (bottom centre, at least 5 s, paused while hovered or focused) and
   * announce it: role=status politely, errors via role=alert.
   * A toast with an action button never times out (keyboard and screen-reader users need
   * time to reach it): it stays until it is dismissed, its action runs or — with
   * untilEdit — the user's next edit makes it irrelevant.
   * @param {string} message
   * @param {{type?:'info'|'success'|'warn'|'error', duration?:number, sticky?:boolean, untilEdit?:boolean,
   *          action?:{label:string, onClick:function}, returnFocus?:Element}} [opts]
   */
  function toast(message, opts) {
    var o = opts || {};
    var type = o.type || 'info';
    var sticky = !!(o.sticky || o.action);
    ensureChrome();
    placeToastStack();
    var el = doc.createElement('div');
    el.className = 'toast toast--' + type;
    var iconName = type === 'error' || type === 'warn' ? 'alert' : type === 'success' ? 'check' : 'info';
    el.innerHTML = '<span class="toast__icon">' + icon(iconName) + '</span>' +
      '<p class="toast__msg">' + esc(message) + '</p>' +
      (o.action ? '<button type="button" class="toast__action">' + esc(o.action.label) + '</button>' : '') +
      '<button type="button" class="toast__close" aria-label="Dismiss notification">' + icon('x') + '</button>';
    chrome.stack.appendChild(el);
    while (chrome.stack.children.length > 3) {
      var oldest = chrome.stack.firstElementChild;
      if (oldest._ycDismiss) oldest._ycDismiss(); // so its own clean-up runs
      if (oldest.parentNode) oldest.parentNode.removeChild(oldest);
    }
    announce(o.action ? message + ' ' + o.action.label + ' is in the notification.' : message, type === 'error');

    var remaining = Math.max(LIMIT.toastMin, o.duration || (type === 'error' ? 9000 : type === 'warn' ? 8000 : 6000));
    var started = Date.now();
    var timer = sticky ? 0 : setTimeout(dismiss, remaining);
    function pause() { if (sticky) return; clearTimeout(timer); remaining -= Date.now() - started; }
    function resume() { if (sticky) return; started = Date.now(); clearTimeout(timer); timer = setTimeout(dismiss, Math.max(1500, remaining)); }
    var ref = { dismiss: dismiss, el: el };
    function dismiss() {
      clearTimeout(timer);
      el._ycDismiss = null;
      var i = editToasts.indexOf(ref);
      if (i !== -1) editToasts.splice(i, 1);
      if (!el.parentNode) return;
      var hadFocus = el.contains(doc.activeElement);
      el.classList.add('is-leaving');
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, prefersReducedMotion() ? 0 : 180);
      if (hadFocus) {
        if (o.returnFocus && o.returnFocus.isConnected) focusEl(o.returnFocus);
        else if (ws.open && !topModal()) focusEl(ws.tabs[ws.view] || ws.el);
      }
    }
    el._ycDismiss = dismiss;
    el.addEventListener('mouseenter', pause);
    el.addEventListener('mouseleave', resume);
    el.addEventListener('focusin', pause);
    el.addEventListener('focusout', function (e) { if (!el.contains(e.relatedTarget)) resume(); });
    el.querySelector('.toast__close').addEventListener('click', dismiss);
    if (o.action) {
      el.querySelector('.toast__action').addEventListener('click', function () {
        dismiss();
        try { o.action.onClick(); } catch (err) { warn('toast action failed', err); }
      });
    }
    if (o.untilEdit) editToasts.push(ref);
    return ref;
  }

  function ensureChrome() {
    if (chrome.stack) return;
    appRoot = appRoot || doc.getElementById('appRoot');
    if (!appRoot) {
      appRoot = doc.createElement('div');
      appRoot.id = 'appRoot';
      doc.body.appendChild(appRoot);
    }
    var live = doc.createElement('div');
    live.className = 'app-live';
    live.innerHTML = liveRegionsHTML();
    appRoot.appendChild(live);
    chrome.polite = live.querySelector('[data-live="polite"]');
    chrome.assertive = live.querySelector('[data-live="assertive"]');
    chrome.stack = doc.createElement('div');
    chrome.stack.className = 'toast-stack';
    appRoot.appendChild(chrome.stack);
  }

  /* ==========================================================================
     7. Dialogs (native <dialog>: top layer, inert background, Escape, focus return)
     ========================================================================== */

  /**
   * Create a dialog in #appRoot. Close buttons carry [data-dialog-close].
   * @param {{id:string, className?:string, labelledBy:string, describedBy?:string, html:string,
   *          onCancel?:function(Event):void, backdropClose?:boolean}} o
   */
  function createDialog(o) {
    ensureChrome();
    var d = doc.createElement('dialog');
    d.id = o.id;
    d.className = 'yc-dialog' + (o.className ? ' ' + o.className : '');
    d.setAttribute('aria-labelledby', o.labelledBy);
    if (o.describedBy) d.setAttribute('aria-describedby', o.describedBy);
    d.innerHTML = '<div class="yc-dialog__inner">' + o.html + '</div>' + liveRegionsHTML();
    appRoot.appendChild(d);
    d.addEventListener('cancel', function (e) { if (o.onCancel) o.onCancel(e); });
    // A click on the backdrop lands on the <dialog> element itself, outside its box. Only a
    // click that also STARTED there closes it: selecting text inside the dialog and letting
    // go over the backdrop fires a click on the dialog too.
    function outside(e) {
      var r = d.getBoundingClientRect();
      return e.target === d && !(e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);
    }
    var downOutside = false;
    d.addEventListener('pointerdown', function (e) { downOutside = outside(e); });
    d.addEventListener('click', function (e) {
      var closer = e.target.closest && e.target.closest('[data-dialog-close]');
      if (closer && d.contains(closer)) { e.preventDefault(); closeDialog(d); return; }
      var fromBackdrop = downOutside;
      downOutside = false;
      if (o.backdropClose && fromBackdrop && outside(e) && !(o.canClose && !o.canClose())) closeDialog(d);
    });
    d.addEventListener('close', function () {
      placeToastStack();
      var back = d._opener;
      d._opener = null;
      if (back && back.isConnected && !back.closest('[inert]') && !back.disabled) focusEl(back);
      else if (ws.open) focusEl(ws.tabs[ws.view] || ws.el);
      if (typeof d._onClose === 'function') { var fn = d._onClose; d._onClose = null; fn(); }
    });
    return d;
  }

  function openDialog(d, opener) {
    if (!d.open) {
      d._opener = opener || doc.activeElement;
      try { d.showModal(); } catch (e) { d.setAttribute('open', ''); }
    }
    placeToastStack();
  }

  function closeDialog(d) {
    if (!d || !d.open) return;
    try { d.close(); } catch (e) { d.removeAttribute('open'); }
  }

  /** A small confirm dialog. Resolves true (ok) or false. */
  var askDlg = null;
  function ask(o) {
    if (!askDlg) {
      askDlg = createDialog({
        id: 'ycAsk', className: 'yc-dialog--ask', labelledBy: 'ycAskTitle', describedBy: 'ycAskBody', backdropClose: true,
        html: '<h2 class="yc-dialog__title" id="ycAskTitle"></h2><p class="yc-dialog__text" id="ycAskBody"></p>' +
          '<div class="yc-dialog__actions"><button type="button" class="btn btn--ghost" data-ask="no"></button>' +
          '<button type="button" class="btn btn--primary" data-ask="yes"></button></div>',
      });
    }
    return new Promise(function (resolve) {
      var result = false;
      $('#ycAskTitle', askDlg).textContent = o.title;
      $('#ycAskBody', askDlg).textContent = o.body;
      var yes = $('[data-ask="yes"]', askDlg), no = $('[data-ask="no"]', askDlg);
      yes.textContent = o.ok;
      no.textContent = o.cancel || 'Cancel';
      yes.onclick = function () { result = true; closeDialog(askDlg); };
      no.onclick = function () { closeDialog(askDlg); };
      askDlg._onClose = function () { resolve(result); };
      openDialog(askDlg, o.opener);
      focusEl(o.focusOk ? yes : no);
    });
  }

  /* ==========================================================================
     8. Upload pipeline
     One run per selection; a new file aborts the previous run (JS-06/07, PERF-04).
     ========================================================================== */

  var runSeq = 0;
  var run = null; // { seq, ctl, file, promise }

  function validateFile(file) {
    var ext = fileExt(file);
    var type = (file.type || '').toLowerCase();
    if (ext === 'doc' || type === 'application/msword') return COPY.docOld;
    var ok = ext === 'pdf' || ext === 'docx' || type === 'application/pdf' ||
      type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (!ok) return COPY.wrongType;
    if (!file.size) return COPY.empty;
    if (file.size > LIMIT.upload) return COPY.tooBig;
    return '';
  }

  /**
   * Read a CV file into the editor. Resolves true when the workspace opened with the
   * new CV, false otherwise (invalid file, cancelled, superseded, failed).
   * @param {File} file
   */
  function handleFile(file) {
    if (!file) return Promise.resolve(false);
    if (run && run.file === file) return run.promise; // same selection: never run twice
    var problem = validateFile(file);
    if (problem) {
      toast(problem, { type: 'error' });
      return Promise.resolve(false);
    }
    if (run) run.ctl.abort();
    var r = { seq: ++runSeq, ctl: new AbortController(), file: file, promise: null };
    run = r;
    r.promise = processFile(r).catch(function (err) {
      warn('upload failed', err);
      return false;
    }).then(function (ok) {
      if (run === r) run = null;
      return ok;
    });
    return r.promise;
  }

  function friendlyError(err) {
    if (!err) return COPY.unreadable;
    if (err.userMessage) return err.userMessage;
    if (err.kind === 'load') return COPY.loadFailed;
    // cv-parse.js throws readable messages and keeps the technical error in `cause`.
    if (err.cause && typeof err.message === 'string' && err.message.length < 240) return err.message;
    return COPY.unreadable;
  }

  function userError(message) {
    var e = new Error(message);
    e.userMessage = message;
    return e;
  }

  function hasContent(cv) {
    return !!(cv && (cv.name || cv.title || cv.summary || (cv.experience && cv.experience.length) || (cv.education && cv.education.length)));
  }

  var STRING_FIELDS = ['name', 'title', 'email', 'phone', 'location', 'linkedin', 'website',
    'dateOfBirth', 'nationality', 'workPermit', 'availability', 'summary'];
  var LIST_FIELDS = ['experience', 'education', 'skills', 'languages', 'sections'];

  /** Field-wise merge: the AI result wins, the basic reader only fills gaps. Lists come
   *  from the basic reader when the AI returned none, or when the AI's answer was cut
   *  short and the basic reader found more (JS-16). */
  function mergeCv(ai, local, aiWasCut) {
    var out = CV.normalize(ai);
    if (!local) return out;
    var loc = CV.normalize(local);
    STRING_FIELDS.forEach(function (k) { if (!out[k] && loc[k]) out[k] = loc[k]; });
    LIST_FIELDS.forEach(function (k) {
      if (!out[k].length && loc[k].length) out[k] = loc[k];
      else if (aiWasCut && loc[k].length > out[k].length) out[k] = loc[k];
    });
    return out;
  }

  function droppedMessage(dropped) {
    var names = { experience: ['role', 'roles'], bullets: ['bullet point', 'bullet points'], education: ['education entry', 'education entries'],
      skills: ['skill', 'skills'], languages: ['language', 'languages'], sections: ['extra section', 'extra sections'], items: ['section item', 'section items'] };
    var parts = Object.keys(dropped || {}).filter(function (k) { return names[k] && dropped[k] > 0; }).map(function (k) {
      return plural(dropped[k], names[k][0], names[k][1]);
    });
    return parts.length ? 'Your CV is very long, so some content was left out: ' + parts.join(', ') + '. Please check the details.' : '';
  }

  async function processFile(r) {
    var file = r.file;
    var signal = r.ctl.signal;
    function alive() { return run === r && !signal.aborted; }
    var isPdf = fileExt(file) === 'pdf' || (file.type || '').toLowerCase() === 'application/pdf';

    progress.open(r);
    progress.step('read', 'active');
    try {
      var libsP = (isPdf ? Promise.all([getPdfjs(), getCVParse()]) : Promise.all([getMammoth(), getCVParse()]));
      libsP.catch(function () { /* handled below */ });
      var buf = await file.arrayBuffer();
      if (!alive()) return false;

      var text = '', pages = 1, localErr = null, aiP = null, textCut = false, CVParse = null;
      // The AI request has its own controller (child of the run), so it can be dropped alone.
      var aiCtl = new AbortController();
      signal.addEventListener('abort', function () { aiCtl.abort(); }, { once: true });

      // PDFs up to 4 MB: the AI reads the PDF itself (including scans), in parallel with pdf.js.
      if (isPdf && file.size <= LIMIT.aiPdf) {
        var b64 = await fileToBase64(file);
        if (!alive()) return false;
        aiP = progress.ai(aiParse({ task: 'parse_pdf', pdfBase64: b64 }, aiCtl.signal));
      }

      var libs = null;
      try { libs = await libsP; } catch (e) { localErr = e; }
      if (!alive()) return false;
      if (libs) {
        CVParse = libs[1];
        try {
          var out = isPdf ? await CVParse.pdfToText(libs[0], buf) : await CVParse.docxToText(libs[0], buf);
          text = String(out.text || '');
          pages = out.pages || 1;
        } catch (e) { localErr = e; }
      } else {
        try { CVParse = await getCVParse(); } catch (e) { CVParse = null; }
      }
      if (!alive()) return false;

      // A password-protected PDF can't be read by anyone: stop here.
      if (localErr && localErr.cause && localErr.cause.name === 'PasswordException') { aiCtl.abort(); throw localErr; }
      progress.step('read', localErr && !aiP ? 'failed' : 'done');

      var hasText = text.replace(/\s/g, '').length >= 40;
      var scanned = isPdf && CVParse && hasText ? CVParse.looksScanned(text, pages) : isPdf && !hasText;
      if (!aiP) {
        if (localErr && !hasText) throw localErr;               // reader failed to load or to read
        if (isPdf && scanned) throw userError(COPY.scannedBig); // only PDFs over 4 MB get here
        if (!hasText) throw userError(COPY.noText);
        textCut = text.length > LIMIT.aiText;
        aiP = progress.ai(aiParse({ task: 'parse_text', text: text.slice(0, LIMIT.aiText) }, aiCtl.signal));
      }

      var ai = await aiP;
      if (!alive()) return false;
      var aiCv = ai && ai.cv && hasContent(CV.normalize(ai.cv)) ? ai.cv : null;
      var rateLimited = !aiCv && ai && ai.status === 429;
      progress.step('ai', aiCv ? 'done' : 'failed', rateLimited ? 'AI paused for a few minutes — using our basic reader' : '');
      progress.step('check', 'active');

      var local = CVParse && hasText ? CVParse.parseWithReport(text) : null;
      var notices = [];
      var base;
      if (aiCv) {
        base = mergeCv(aiCv, local && local.cv, ai.truncated || textCut);
        if (ai.truncated || textCut) notices.push('Your CV is very long, so the AI read the first part and our basic reader filled in the rest. Please check the details.');
      } else {
        if (localErr && !hasText) throw localErr;
        if (scanned) throw userError(rateLimited ? COPY.scannedRate : COPY.scannedNoAi);
        if (!local || !hasContent(local.cv)) throw userError(rateLimited ? COPY.noTextRate : COPY.noText);
        base = local.cv;
      }

      var report = CV.normalizeReport(base);
      var cv = report.cv;
      var aiLang = aiCv && typeof aiCv.lang === 'string' ? aiCv.lang : '';
      var lang = aiLang && aiLang !== 'en' && CV.LANGS.some(function (l) { return l.code === aiLang; })
        ? aiLang : (CVParse && hasText ? CVParse.detectLang(text) : 'en');

      // Keep a photo the user already added, if this is the same person's CV.
      if (state.cv && !state.isDemo && state.cv.photo && nameKey(state.cv.name) && nameKey(state.cv.name) === nameKey(cv.name)) {
        cv.photo = state.cv.photo;
      }

      var dropped = droppedMessage(report.dropped);
      if (dropped) notices.push(dropped);
      if (local && local.kind === 'letter') notices.unshift(COPY.letter);
      if (local && local.truncated && !aiCv) notices.push('Your file is very long, so only its first part was read. Please check the details.');

      // Commit. The CV it replaces (the user's own, possibly edited) can be brought back.
      var prev = state.cv && !state.isDemo ? snapshot() : null;
      state.cv = cv;
      state.cv.lang = lang;
      state.cvId = newId();
      state.isDemo = false;
      state.edited = false;
      state.title = '';
      state.hidden = {};
      state.format.lang = lang;
      changed('replace');
      writeDraft();
      progress.step('check', 'done');
      progress.close();
      openWorkspace({ tab: 'content', opener: progress.opener });
      notices.forEach(function (n) { toast(n, { type: 'warn', duration: 9000 }); });
      if (!aiCv) {
        // The basic reader stood in: offer the AI again for this same file.
        toast('Your CV is ready. ' + (rateLimited ? COPY.basicReaderRate : COPY.basicReader), {
          type: 'warn', untilEdit: true,
          action: { label: 'Try the AI again', onClick: function () { handleFile(file); } },
        });
      }
      if (prev) {
        offerUndo({
          untilEdit: true,
          toast: { message: (aiCv ? COPY.ready : 'Your new CV replaced the one you had open.'), type: aiCv ? 'success' : 'info' },
          done: 'Your previous CV is back.',
          run: function () {
            restoreSnapshot(prev);
            changed('replace');
            writeDraft();
            toast('Your previous CV is back.', { type: 'success' });
          },
        });
      } else if (aiCv) toast(COPY.ready, { type: 'success' });
      return true;
    } catch (err) {
      if (!alive()) return false;
      progress.close();
      toast(friendlyError(err), { type: 'error' });
      return false;
    }
  }

  /* ---- Progress dialog: real stages, elapsed seconds, cancel ---- */

  var progress = (function () {
    var dlg = null, ticker = 0, startedAt = 0, current = null;
    var STEPS = {
      read: 'Reading your file…',
      ai: 'AI is reading your CV…',
      check: 'Checking the details…',
    };
    var STATE_TEXT = { pending: 'Waiting', active: 'In progress', done: 'Done', failed: 'Skipped' };

    function build() {
      dlg = createDialog({
        id: 'ycProgress', className: 'yc-dialog--progress', labelledBy: 'ycProgressTitle', describedBy: 'ycProgressFile',
        onCancel: function () { cancel(); },
        html:
          '<div class="up-head"><span class="up-head__icon">' + icon('file') + '</span>' +
          '<div><h2 class="yc-dialog__title" id="ycProgressTitle">Reading your CV</h2>' +
          '<p class="up-file" id="ycProgressFile"></p></div></div>' +
          '<ol class="up-steps" role="list">' +
          Object.keys(STEPS).map(function (k) {
            return '<li class="up-step" data-step="' + k + '" data-state="pending">' +
              '<span class="up-step__mark" aria-hidden="true">' + icon('check', 'up-step__check') + icon('spinner', 'up-step__spin') + '</span>' +
              '<span class="up-step__label"><span class="sr-only up-step__state">Waiting: </span>' + STEPS[k] +
              (k === 'ai' ? ' <span class="up-step__time" aria-hidden="true"></span>' : '') + '</span>' +
              (k === 'ai' ? '<span class="up-step__note"></span>' : '') +
              '</li>';
          }).join('') + '</ol>' +
          '<p class="up-privacy">' + icon('lock') + '<span>Your CV is sent securely to our AI provider, Anthropic, so it can be read. YourCVy doesn’t keep it.</span></p>' +
          '<div class="yc-dialog__actions"><button type="button" class="btn btn--ghost btn--sm" data-up="cancel">Cancel</button></div>',
      });
      dlg.querySelector('[data-up="cancel"]').addEventListener('click', cancel);
    }

    function cancel() {
      if (current) current.ctl.abort();
      if (run === current) run = null;
      close();
      toast(COPY.cancelled);
    }

    function open(r) {
      if (!dlg) build();
      current = r;
      api.opener = dlg.open ? api.opener : doc.activeElement;
      $('#ycProgressFile', dlg).textContent = (r.file.name || 'Your file') + ' · ' + formatBytes(r.file.size);
      $$('.up-step', dlg).forEach(function (li) { setStep(li, 'pending'); });
      $('.up-step__time', dlg).textContent = '';
      $('.up-step__note', dlg).textContent = '';
      stopTicker();
      openDialog(dlg, api.opener);
      focusEl(dlg.querySelector('[data-up="cancel"]'));
    }

    function setStep(li, st) {
      li.setAttribute('data-state', st);
      var s = li.querySelector('.up-step__state');
      if (s) s.textContent = STATE_TEXT[st] + ': ';
    }

    function step(name, st, note) {
      if (!dlg) return;
      var li = dlg.querySelector('.up-step[data-step="' + name + '"]');
      if (!li) return;
      setStep(li, st);
      if (name === 'ai' && st !== 'active') stopTicker();
      if (name === 'ai' && st === 'failed') li.querySelector('.up-step__note').textContent = note || 'AI unavailable — using our basic reader';
      if (st === 'active') announce(STEPS[name]);
    }

    /** Mark the AI stage as running while `p` is pending, with elapsed seconds. */
    function ai(p) {
      step('ai', 'active');
      startedAt = Date.now();
      stopTicker();
      var t = dlg && dlg.querySelector('.up-step__time');
      ticker = setInterval(function () {
        var s = Math.round((Date.now() - startedAt) / 1000);
        if (t) t.textContent = s + ' s';
      }, 1000);
      return p;
    }

    function stopTicker() { clearInterval(ticker); ticker = 0; }

    function close() {
      stopTicker();
      current = null;
      if (dlg) closeDialog(dlg);
    }

    var api = { open: open, step: step, ai: ai, close: close, opener: null, isOpen: function () { return !!(dlg && dlg.open); } };
    return api;
  })();

  /* ---- File input, picker and drag and drop ---- */

  function fileInput() {
    var input = doc.getElementById('cvFile');
    if (!input) {
      ensureChrome();
      input = doc.createElement('input');
      input.type = 'file';
      input.id = 'cvFile';
      input.hidden = true;
      input.accept = '.pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document';
      input.setAttribute('aria-label', 'Choose your CV file');
      appRoot.appendChild(input);
    }
    if (!input._ycBound) {
      input._ycBound = true;
      input.addEventListener('change', function () {
        var f = input.files && input.files[0];
        input.value = ''; // so choosing the same file again works (JS-06)
        if (f) handleFile(f);
      });
    }
    return input;
  }

  function openFilePicker() {
    var input = fileInput();
    try { input.click(); } catch (e) { warn('file picker blocked', e); }
  }

  function hasFiles(e) {
    var types = e.dataTransfer && e.dataTransfer.types;
    return !!types && Array.prototype.indexOf.call(types, 'Files') !== -1;
  }

  function clearDragover() {
    $$('[data-dropzone].is-dragover').forEach(function (z) { z.classList.remove('is-dragover'); });
    if (ws.el) ws.el.classList.remove('is-dragover');
  }

  function initDragAndDrop() {
    doc.addEventListener('dragover', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault(); // also stops the browser from opening a missed drop
      if (topModal()) { e.dataTransfer.dropEffect = 'none'; return; }
      e.dataTransfer.dropEffect = 'copy';
      var zone = e.target.closest && e.target.closest('[data-dropzone]');
      $$('[data-dropzone]').forEach(function (z) { z.classList.toggle('is-dragover', z === zone); });
      if (ws.open) ws.el.classList.add('is-dragover');
    });
    doc.addEventListener('dragleave', function (e) {
      if (!e.relatedTarget || e.relatedTarget === doc.documentElement) clearDragover();
    });
    doc.addEventListener('drop', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      clearDragover();
      if (topModal()) return;
      var f = e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      if (fileExt(f) === 'json') { openDraftFile(f); return; } // a saved draft file
      // The whole editor is a drop target, so a stray drag must not silently replace an
      // edited CV: ask first (the replace can be undone afterwards as well).
      if (ws.open && state.cv && !state.isDemo && state.edited && !validateFile(f)) {
        ask({
          title: 'Replace the CV you’re editing?',
          body: 'You’ve made changes to the CV that’s open. Reading “' + (f.name || 'this file') + '” will replace it. You can undo this straight afterwards.',
          ok: 'Read this file', cancel: 'Keep editing', focusOk: false,
        }).then(function (yes) { if (yes) handleFile(f); });
        return;
      }
      handleFile(f);
    });
    doc.addEventListener('dragend', clearDragover);
  }

  /* ==========================================================================
     9. Workspace shell
     ========================================================================== */

  var ws = {
    built: false, open: false, el: null, view: 'content', tabs: {}, panels: {},
    opener: null, inerted: [], historyPushed: false,
  };

  var TABS = [
    { id: 'design', label: 'Design', short: 'Design', icon: 'design' },
    { id: 'content', label: 'Content', short: 'Content', icon: 'content' },
    { id: 'coach', label: 'AI coach', short: 'Coach', icon: 'coach' },
    { id: 'preview', label: 'Preview', short: 'Preview', icon: 'preview' },
  ];

  function buildWorkspace() {
    if (ws.built) return;
    ensureChrome();
    var el = doc.createElement('section');
    el.className = 'ws';
    el.id = 'ycWorkspace';
    el.hidden = true;
    el.setAttribute('aria-label', 'CV editor');
    el.innerHTML =
      '<header class="ws-bar">' +
        '<button type="button" class="ws-bar__back btn btn--ghost btn--sm" data-ws="close">' + icon('back') + '<span class="ws-bar__back-label">Back to site</span></button>' +
        '<div class="ws-bar__doc">' +
          '<label class="sr-only" for="wsTitle">Document title</label>' +
          '<input class="ws-bar__title" id="wsTitle" type="text" maxlength="120" autocomplete="off" spellcheck="false">' +
          '<p class="ws-bar__status" id="wsDraftStatus">' + icon('check') + '<span>Draft kept in this tab</span></p>' +
        '</div>' +
        '<div class="ws-bar__actions">' +
          '<button type="button" class="btn btn--ghost btn--sm ws-bar__upload" data-action="upload">' + icon('upload') + '<span>Upload new CV</span></button>' +
          '<button type="button" class="btn btn--primary btn--sm ws-bar__download" data-ws="download">' + icon('download') +
            '<span>Download<span class="ws-bar__dl-pdf"> PDF</span></span></button>' +
        '</div>' +
      '</header>' +
      '<div class="ws-body">' +
        '<div class="ws-tabs" role="tablist" aria-label="Editor sections">' +
          TABS.map(function (t) {
            return '<button type="button" class="ws-tab" role="tab" id="wsTab-' + t.id + '" data-tab="' + t.id + '" aria-controls="wsPanel-' + t.id + '" aria-selected="false" tabindex="-1">' +
              // Exactly one of the two labels is displayed (CSS), so it alone names the tab.
              icon(t.icon) + '<span class="ws-tab__long">' + t.label + '</span><span class="ws-tab__short">' + t.short + '</span></button>';
          }).join('') +
        '</div>' +
        '<div class="ws-side">' +
          '<div class="ws-panel ws-panel--design" role="tabpanel" id="wsPanel-design" aria-labelledby="wsTab-design" hidden></div>' +
          '<div class="ws-panel ws-panel--content" role="tabpanel" id="wsPanel-content" aria-labelledby="wsTab-content" hidden></div>' +
          '<div class="ws-panel ws-panel--coach" role="tabpanel" id="wsPanel-coach" aria-labelledby="wsTab-coach" hidden><div class="ws-coach" data-coach-inline></div></div>' +
        '</div>' +
        '<div class="ws-stage" id="wsPanel-preview">' +
          '<div class="ws-stage__bar">' +
            '<div class="ws-zoom" role="group" aria-label="Zoom">' +
              '<button type="button" class="ws-zoom__btn" data-zoom="fit" aria-pressed="true" aria-describedby="wsZoomFitHint">' + icon('fit') + '<span>Fit</span></button>' +
              '<button type="button" class="ws-zoom__btn" data-zoom="100" aria-pressed="false"><span>100%</span></button>' +
              '<span class="sr-only" id="wsZoomFitHint">Shows the whole page</span>' +
            '</div>' +
            '<p class="ws-stage__info"><span id="wsPages">1 page</span><span class="ws-stage__sep" aria-hidden="true">·</span><span id="wsPaperInfo">A4</span><span class="ws-stage__sep" aria-hidden="true">·</span><span id="wsZoomInfo">100%</span></p>' +
            '<button type="button" class="btn btn--ghost btn--sm ws-fit1" data-fit-one hidden>' + icon('fit') + '<span>Fit to one page</span></button>' +
          '</div>' +
          '<div class="ws-stage__scroll" tabindex="0" aria-label="CV preview" aria-describedby="wsStageNote">' +
            '<div class="ws-frame">' +
              '<div class="ws-paper"><div class="ws-paper__doc"></div></div>' +
              '<div class="ws-guides" aria-hidden="true"></div>' +
            '</div>' +
          '</div>' +
          '<p class="ws-stage__note" id="wsStageNote">Click or tap any part of the CV to edit it.</p>' +
        '</div>' +
      '</div>';
    appRoot.insertBefore(el, appRoot.firstChild);
    ws.el = el;
    TABS.forEach(function (t) {
      ws.tabs[t.id] = $('#wsTab-' + t.id, el);
      ws.panels[t.id] = $('#wsPanel-' + t.id, el);
    });
    ws.stage = ws.panels.preview;
    ws.scroll = $('.ws-stage__scroll', el);
    ws.frame = $('.ws-frame', el);
    ws.paper = $('.ws-paper', el);
    ws.docHost = $('.ws-paper__doc', el);
    ws.guides = $('.ws-guides', el);
    ws.title = $('#wsTitle', el);
    ws.coachHost = $('.ws-coach', el);
    ws.built = true;

    buildDesign();
    buildContent();
    bindWorkspace();
    applyResponsive();
  }

  function bindWorkspace() {
    var el = ws.el;
    el.addEventListener('click', function (e) {
      var t = e.target.closest('[data-ws]');
      if (t) {
        var act = t.getAttribute('data-ws');
        if (act === 'close') closeWorkspace();
        else if (act === 'download') openDownload({ opener: t });
        return;
      }
      var tab = e.target.closest('[role="tab"][data-tab]');
      if (tab && el.contains(tab)) { selectTab(tab.getAttribute('data-tab')); return; }
      var z = e.target.closest('[data-zoom]');
      if (z) { preview.zoom = z.getAttribute('data-zoom'); layoutPreview(); return; }
      if (e.target.closest('[data-fit-one]')) { fitToOnePage(); return; }
      var go = e.target.closest('[data-ws-goto]');
      if (go) { gotoContent(go.getAttribute('data-ws-goto')); return; }
      // Links inside the rendered CV are for the PDF; don't follow them from the preview.
      if (e.target.closest('.ws-paper__doc a')) e.preventDefault();
      // Click to edit: jump to the field that holds the text that was clicked.
      if (e.target.closest('.ws-paper__doc .cv-doc')) editFromPreview(e.target);
    });

    // Ctrl/Cmd+Z outside text fields: undo the last removal, replace or AI rewrite.
    el.addEventListener('keydown', function (e) {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || (e.key !== 'z' && e.key !== 'Z')) return;
      var t = e.target;
      // An empty tag box has nothing of its own to undo, so a tag removed with Backspace comes back.
      var emptyTagBox = t && t.classList && t.classList.contains('ws-tags__input') && !t.value;
      var textField = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) &&
        t.type !== 'checkbox' && t.type !== 'radio' && t.type !== 'range';
      if (textField && !emptyTagBox) return;
      if (!pendingUndo) return;
      e.preventDefault();
      runUndo();
    });

    // Tabs: arrow keys, Home and End (automatic activation).
    $('.ws-tabs', el).addEventListener('keydown', function (e) {
      var keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
      if (keys.indexOf(e.key) === -1) return;
      var list = TABS.map(function (t) { return ws.tabs[t.id]; }).filter(function (b) { return !b.hidden; });
      var i = list.indexOf(doc.activeElement);
      if (i === -1) return;
      e.preventDefault();
      var n = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1
        : (i + (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1) + list.length) % list.length;
      selectTab(list[n].getAttribute('data-tab'), { focus: true });
    });

    ws.title.addEventListener('input', function () {
      var v = ws.title.value;
      var auto = ((state.cv && state.cv.name.trim()) || 'Untitled') + ' — CV';
      state.title = v.trim() === auto ? '' : v;
      saveDraftSoon();
    });
    ws.title.addEventListener('blur', function () { if (!ws.title.value.trim()) { state.title = ''; updateTitle(); } });
    ws.title.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); ws.title.blur(); } });

    if (window.ResizeObserver) {
      new ResizeObserver(function () { nextFrame(layoutPreview); }).observe(ws.scroll);
    }
    window.addEventListener('resize', function () { nextFrame(layoutPreview); });
    var mq = window.matchMedia ? window.matchMedia(DESKTOP_QUERY) : null;
    if (mq) {
      var onMq = function () { applyResponsive(); };
      if (mq.addEventListener) mq.addEventListener('change', onMq); else if (mq.addListener) mq.addListener(onMq);
    }
    if (doc.fonts && doc.fonts.addEventListener) {
      doc.fonts.addEventListener('loadingdone', function () { if (ws.open) nextFrame(measurePreview); });
    }
  }

  /** Desktop shows the preview beside the panel; phones and tablets get a Preview tab. */
  function applyResponsive() {
    if (!ws.built) return;
    var desk = isDesktop();
    ws.el.classList.toggle('ws--desktop', desk);
    ws.tabs.preview.hidden = desk;
    if (desk) {
      ws.stage.removeAttribute('role');
      ws.stage.removeAttribute('aria-labelledby');
      ws.stage.setAttribute('role', 'region');
      ws.stage.setAttribute('aria-label', 'Preview');
      ws.stage.inert = false;
      if (ws.view === 'preview') selectTab('content');
    } else {
      ws.stage.setAttribute('role', 'tabpanel');
      ws.stage.removeAttribute('aria-label');
      ws.stage.setAttribute('aria-labelledby', 'wsTab-preview');
      ws.stage.inert = ws.view !== 'preview';
    }
    nextFrame(layoutPreview);
  }

  /**
   * Show a tab. 'preview' only exists below 1024 px.
   * @param {'design'|'content'|'coach'|'preview'} name
   */
  function selectTab(name, opts) {
    if (!ws.built) return;
    if (!ws.tabs[name] || (name === 'preview' && isDesktop())) name = 'content';
    ws.view = name;
    ws.el.setAttribute('data-view', name);
    TABS.forEach(function (t) {
      var on = t.id === name;
      ws.tabs[t.id].setAttribute('aria-selected', String(on));
      ws.tabs[t.id].tabIndex = on ? 0 : -1;
      if (t.id !== 'preview') ws.panels[t.id].hidden = !on;
    });
    if (!isDesktop()) ws.stage.inert = name !== 'preview';
    if (name === 'preview' || isDesktop()) nextFrame(layoutPreview);
    if (opts && opts.focus) focusEl(ws.tabs[name]);
  }

  function gotoContent(section) {
    selectTab('content');
    var det = $('.ws-acc[data-acc="' + section + '"]', ws.el);
    if (det) {
      det.open = true;
      var target = det.querySelector('[data-photo="pick"], input, textarea') || det.querySelector('summary');
      det.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      focusEl(target);
    }
  }

  function setLandingInert(on) {
    if (on) {
      ws.inerted = [];
      Array.prototype.forEach.call(doc.body.children, function (child) {
        if (child === appRoot || child.tagName === 'SCRIPT' || child.inert) return;
        child.inert = true;
        ws.inerted.push(child);
      });
    } else {
      ws.inerted.forEach(function (child) { child.inert = false; });
      ws.inerted = [];
    }
  }

  /**
   * Open the full-viewport editor. With no CV loaded yet, the sample CV is used.
   * @param {{tab?:string, opener?:Element, noHistory?:boolean}} [opts]
   */
  function openWorkspace(opts) {
    var o = opts || {};
    if (!state.cv) loadDemo();
    buildWorkspace();
    if (!ws.open) {
      ws.opener = o.opener || (doc.activeElement !== doc.body ? doc.activeElement : null);
      ws.scrollY = window.pageYOffset;
      ws.open = true;
      ws.el.hidden = false;
      root.classList.add('ws-open');
      setLandingInert(true);
      hideResumeBanner();
      mountCoach(true);
      if (!o.noHistory) {
        try {
          history.pushState({ ycws: 1 }, '');
          ws.historyPushed = true;
        } catch (e) { ws.historyPushed = false; }
      }
      loadCheckoutConfig(); // light GET, so the download dialog opens instantly
    }
    syncDesign();
    updateTitle();
    updateDraftStatus();
    selectTab(o.tab || ws.view || 'content');
    renderPreview();
    if (!topModal()) focusEl(ws.tabs[ws.view]);
    return true;
  }

  function closeWorkspace(opts) {
    if (!ws.open) return false;
    var o = opts || {};
    saveDraftSoon.flush();
    ws.open = false;
    ws.el.hidden = true;
    root.classList.remove('ws-open');
    setLandingInert(false);
    mountCoach(false);
    if (typeof ws.scrollY === 'number') window.scrollTo(0, ws.scrollY);
    if (state.cv && !state.isDemo) showResumeBanner();
    if (!o.fromHistory && ws.historyPushed && history.state && history.state.ycws) {
      ws.ignorePop = true;
      try { history.back(); } catch (e) { ws.ignorePop = false; }
    }
    ws.historyPushed = false;
    var back = ws.opener;
    ws.opener = null;
    if (back && back.isConnected && !back.closest('[inert]') && !back.closest('#appRoot')) focusEl(back);
    else focusEl($('main [data-action="upload"]') || $('[data-action="upload"]'));
    return true;
  }

  function onPopState(e) {
    if (ws.ignorePop) { ws.ignorePop = false; return; }
    var inWs = e.state && e.state.ycws;
    if (ws.open && !inWs) {
      ws.historyPushed = false;
      $$('dialog[open]').forEach(closeDialog);
      closeWorkspace({ fromHistory: true });
    } else if (!ws.open && inWs && state.cv) {
      openWorkspace({ noHistory: true });
      ws.historyPushed = true;
    }
  }

  function updateTitle() {
    if (!ws.built || doc.activeElement === ws.title) return;
    ws.title.value = docTitle();
  }

  function updateDraftStatus() {
    if (!ws.built) return;
    var el = $('#wsDraftStatus', ws.el);
    var text = draftStatus === 'failed' ? 'This browser isn’t keeping a draft' :
      draftStatus === 'partial' ? 'Draft kept in this tab (without photo)' : 'Draft kept in this tab';
    el.classList.toggle('is-warn', draftStatus === 'failed');
    el.innerHTML = icon(draftStatus === 'failed' ? 'alert' : 'check') + '<span>' + esc(text) + '</span>';
  }

  /* ==========================================================================
     10. Live preview
     The CV renders at true paper size; only the outer .ws-paper is scaled (JS-24).
     ========================================================================== */

  var preview = { zoom: 'fit', scale: 1, height: 0, pages: 1, pending: false, html: '' };

  /** Re-render at most once per frame. */
  function scheduleRender() {
    if (!ws.built || preview.pending) return;
    preview.pending = true;
    nextFrame(function () {
      preview.pending = false;
      renderPreview();
    });
  }

  function renderPreview() {
    if (!ws.built || !state.cv) return;
    var html;
    try { html = currentHtml({ id: 'yc-preview' }); } catch (e) { warn('render failed', e); return; }
    if (html !== preview.html) {
      preview.html = html;
      ws.docHost.innerHTML = html;
      $$('a', ws.docHost).forEach(function (a) { a.tabIndex = -1; });
    }
    measurePreview();
  }

  function paperSize() { return CV.PAPER[state.format.paper] || CV.PAPER.A4; }

  /**
   * Where the CV's content really ends (CSS px from the top of the root), measured the way
   * the PDF engine does: text lines, images and small painted boxes. The root's own
   * height is not used — its bottom padding and min-height would count a page too many.
   * Works on a scaled element (positions are divided by the scale).
   */
  function contentBottom(rootEl) {
    var rr = rootEl.getBoundingClientRect();
    var k = rootEl.offsetHeight ? rr.height / rootEl.offsetHeight : 1;
    if (!(k > 0)) return 0;
    var range = doc.createRange();
    var bottom = 0;
    var maxBox = paperSize().h * 0.2; // taller boxes are column backgrounds, not content
    (function visit(el) {
      for (var n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) {
          if (!/\S/.test(n.data)) continue;
          range.selectNodeContents(n);
          var rects = range.getClientRects();
          for (var i = 0; i < rects.length; i++) {
            if (rects[i].height > 0.5) bottom = Math.max(bottom, (rects[i].bottom - rr.top) / k);
          }
        } else if (n.nodeType === 1 && !/^(STYLE|SCRIPT|TEMPLATE)$/.test(n.tagName)) {
          var cs = window.getComputedStyle(n);
          if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') continue;
          var media = /^(IMG|svg|CANVAS)$/.test(n.tagName);
          if (media || (!n.firstElementChild && !/\S/.test(n.textContent))) {
            var r = n.getBoundingClientRect();
            var h = r.height / k;
            if (r.width > 0.5 && h > 0.5 && h <= maxBox) bottom = Math.max(bottom, (r.bottom - rr.top) / k);
            continue;
          }
          visit(n);
        }
      }
    })(rootEl);
    return bottom;
  }

  function pagesFor(rootEl) {
    var b = contentBottom(rootEl);
    return b > 0 ? Math.max(1, Math.ceil((b - 0.5) / paperSize().h)) : 1;
  }

  function measurePreview() {
    if (!ws.built) return;
    var P = paperSize();
    var docEl = ws.docHost.firstElementChild;
    var h = docEl ? docEl.offsetHeight : P.h;
    if (h > 0) {
      preview.height = h;
      preview.bottom = docEl ? contentBottom(docEl) : 0;
      preview.pages = preview.bottom > 0 ? Math.max(1, Math.ceil((preview.bottom - 0.5) / P.h)) : Math.max(1, Math.ceil((h - 4) / P.h));
    }
    layoutPreview();
    updateFitOne();
  }

  function layoutPreview() {
    if (!ws.built) return;
    var P = paperSize();
    var avail = ws.scroll.clientWidth;
    if (!avail) return; // hidden: measured again when it is shown
    var pad = avail < 600 ? 16 : 40;
    var fit = (avail - pad * 2) / P.w;
    // Desktop: "Fit" shows the whole first page, so a design can be judged at a glance;
    // phones and tablets fit the width (a whole page would be too small to read).
    if (isDesktop() && ws.scroll.clientHeight > 200) {
      var cs = window.getComputedStyle(ws.scroll);
      var vpad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      fit = Math.min(fit, (ws.scroll.clientHeight - vpad - 8) / P.h);
    }
    fit = clamp(fit, 0.2, 1);
    var s = preview.zoom === '100' ? 1 : fit;
    preview.scale = s;
    var h = Math.max(preview.height || P.h, P.h);
    ws.paper.style.width = P.w + 'px';
    ws.paper.style.transform = 'scale(' + s + ')';
    ws.frame.style.width = Math.round(P.w * s) + 'px';
    ws.frame.style.height = Math.round(h * s) + 'px';
    var guides = '';
    for (var k = 1; k < preview.pages; k++) {
      guides += '<div class="ws-guide" style="top:' + Math.round(k * P.h * s) + 'px"><span class="ws-guide__label">Page ' + (k + 1) + '</span></div>';
    }
    if (ws.guides.innerHTML !== guides) ws.guides.innerHTML = guides;
    $('#wsPages', ws.el).textContent = plural(preview.pages, 'page', 'pages');
    $('#wsPaperInfo', ws.el).textContent = state.format.paper === 'Letter' ? 'US Letter' : 'A4';
    $('#wsZoomInfo', ws.el).textContent = Math.round(s * 100) + '%';
    $('#wsZoomFitHint', ws.el).textContent = isDesktop() ? 'Shows the whole page' : 'Fits the page to the screen width';
    $$('[data-zoom]', ws.el).forEach(function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-zoom') === preview.zoom)); });
  }

  /* ---- Fit to one page: for a CV that runs only a little onto page 2 ---- */

  var FIT_ONE_MAX_OVER = 0.15; // offer it when page 2 holds less than ~15 % of a page

  function canFitOne() {
    if (!state.cv || preview.pages !== 2) return false;
    var over = (preview.bottom || preview.height) - paperSize().h;
    if (!(over > 0 && over < paperSize().h * FIT_ONE_MAX_OVER)) return false;
    return state.format.spacing !== 'compact' || state.format.scale > 0.9;
  }

  function updateFitOne() {
    if (!ws.built) return;
    var on = canFitOne();
    $$('[data-fit-one]', ws.el).forEach(function (b) { b.hidden = !on; });
    var row = $('#wsFitOneRow', ws.el);
    if (row) row.hidden = !on;
  }

  /** Measure how many pages the CV takes with a given format, off-screen. */
  function pagesWithFormat(fmt) {
    var host = doc.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:absolute;left:-20000px;top:0;visibility:hidden;pointer-events:none;contain:layout style';
    var saved = state.format;
    state.format = fmt;
    try {
      host.innerHTML = currentHtml({ id: 'yc-measure' });
    } finally { state.format = saved; }
    appRoot.appendChild(host);
    var pages = host.firstElementChild ? pagesFor(host.firstElementChild) : 1;
    appRoot.removeChild(host);
    return pages;
  }

  /**
   * Compact spacing first, then smaller text in 5 % steps down to 90 %: stop at the first
   * format that fits on one page. Undoable; says so plainly when it cannot be done.
   */
  function fitToOnePage() {
    if (!state.cv) return false;
    var before = clone(state.format);
    var steps = [];
    var f = clone(state.format);
    if (f.spacing !== 'compact') { f.spacing = 'compact'; steps.push(clone(f)); }
    while (f.scale > 0.9 + 1e-9) { f.scale = Math.round((f.scale - 0.05) * 20) / 20; steps.push(clone(f)); }
    for (var i = 0; i < steps.length; i++) {
      if (pagesWithFormat(steps[i]) === 1) {
        state.format = steps[i];
        changed('design');
        var what = [];
        if (steps[i].spacing !== before.spacing) what.push('compact spacing');
        if (steps[i].scale !== before.scale) what.push('text size ' + Math.round(steps[i].scale * 100) + '%');
        offerUndo({
          toast: { message: 'Your CV now fits on one page (' + what.join(', ') + ').', type: 'success' },
          done: 'Format restored.',
          run: function () { state.format = before; changed('design'); },
        });
        return true;
      }
    }
    toast('Your CV doesn’t fit on one page even with compact spacing and the smallest text size. Try shortening a few bullet points, or keep two pages.', { type: 'info' });
    return false;
  }

  /* ==========================================================================
     11. Design tab
     ========================================================================== */

  function photoLayouts() { return CV.LAYOUTS.filter(function (l) { return l.photo; }); }

  function buildDesign() {
    var panel = ws.panels.design;
    var chips = [['all', 'All'], ['simple', 'Simple'], ['sidebar', 'Sidebar'], ['design', 'Design-led']].map(function (c, i) {
      return '<button type="button" class="chip" data-ws-filter="' + c[0] + '" aria-pressed="' + (i === 0) + '">' + c[1] + '</button>';
    }).join('');
    var layouts = CV.LAYOUTS.map(function (L) {
      return '<div class="ws-layout" role="radio" aria-checked="false" tabindex="-1" data-layout="' + esc(L.id) + '" data-group="' + esc(L.group) + '">' +
        '<span class="ws-layout__media"><img src="' + IMG_SM + encodeURIComponent(L.id) + '.webp" width="240" height="339" alt="" loading="lazy" decoding="async">' +
        (L.photo ? '<span class="ws-layout__badge">Photo</span>' : '') +
        '<span class="ws-layout__tick" aria-hidden="true">' + icon('check') + '</span></span>' +
        '<span class="ws-layout__name">' + esc(L.name) + '</span>' +
        '<span class="sr-only">, ' + esc(GROUP_LABEL[L.group] || '') + (L.photo ? ', has a photo slot' : '') + '</span>' +
        '</div>';
    }).join('');
    var families = ['light', 'mid', 'dark', 'bold'].map(function (fam) {
      var sw = CV.PALETTES.filter(function (p) { return p.family === fam; }).map(function (p) {
        return '<div class="ws-swatch" role="radio" aria-checked="false" tabindex="-1" data-palette="' + esc(p.id) + '" aria-label="' + esc(p.name) + '"' +
          ' style="--sw-bg:' + esc(p.bg) + ';--sw-side:' + esc(p.sidebar) + ';--sw-ac:' + esc(p.ac) + '">' +
          '<span class="ws-swatch__chip" aria-hidden="true"><span class="ws-swatch__side"></span><span class="ws-swatch__ac"></span></span>' +
          '<span class="ws-swatch__name" aria-hidden="true">' + esc(p.name) + '</span></div>';
      }).join('');
      return '<div class="ws-swatches__family"><p class="ws-swatches__label" aria-hidden="true">' + FAMILY_LABEL[fam] + '</p><div class="ws-swatches__row">' + sw + '</div></div>';
    }).join('');
    var fonts = '<option value="">Layout default</option>' + CV.FONTS.map(function (f) {
      return '<option value="' + esc(f.id) + '">' + esc(f.label) + '</option>';
    }).join('');
    var langs = CV.LANGS.map(function (l) {
      return '<option value="' + esc(l.code) + '">' + esc(l.name === l.label ? l.name : l.name + ' (' + l.label + ')') + '</option>';
    }).join('');
    function seg(name, legend, opts) {
      return '<fieldset class="ws-seg"><legend class="ws-label">' + legend + '</legend><div class="ws-seg__opts">' +
        opts.map(function (o) {
          return '<label class="ws-seg__opt"><input type="radio" name="' + name + '" value="' + o[0] + '"><span>' + o[1] + '</span></label>';
        }).join('') + '</div></fieldset>';
    }

    panel.innerHTML =
      '<div class="ws-panel__inner">' +
      '<section class="ws-group" aria-labelledby="wsLayoutH">' +
        '<div class="ws-group__head"><h2 class="ws-h" id="wsLayoutH">Layout</h2><p class="ws-group__value" id="wsLayoutName"></p></div>' +
        '<div class="filter-chips ws-filter" role="group" aria-label="Filter layouts">' + chips + '</div>' +
        '<div class="ws-layouts" role="radiogroup" aria-labelledby="wsLayoutH">' + layouts + '</div>' +
        '<div class="ws-layout-info" id="wsLayoutInfo"></div>' +
      '</section>' +
      '<section class="ws-group" aria-labelledby="wsPaletteH">' +
        '<div class="ws-group__head"><h2 class="ws-h" id="wsPaletteH">Colour scheme</h2><p class="ws-group__value" id="wsPaletteName"></p></div>' +
        '<div class="ws-swatches" role="radiogroup" aria-labelledby="wsPaletteH">' + families + '</div>' +
      '</section>' +
      '<section class="ws-group" aria-labelledby="wsFormatH">' +
        '<div class="ws-group__head"><h2 class="ws-h" id="wsFormatH">Format</h2>' +
          '<button type="button" class="btn btn--link ws-reset" data-fmt-reset>Reset</button></div>' +
        '<div class="ws-format">' +
          '<div class="ws-field"><label class="ws-label" for="wsFont">Font</label><select class="ws-select" id="wsFont">' + fonts + '</select></div>' +
          '<div class="ws-field"><label class="ws-label" for="wsSize">Text size</label>' +
            '<div class="ws-range"><input type="range" id="wsSize" min="90" max="115" step="5" value="100"><output class="ws-range__out" id="wsSizeOut" for="wsSize">100%</output></div></div>' +
          seg('wsSpacing', 'Spacing', [['compact', 'Compact'], ['normal', 'Normal'], ['relaxed', 'Relaxed']]) +
          seg('wsPaper', 'Paper', [['A4', 'A4'], ['Letter', 'US Letter']]) +
          '<div class="ws-field ws-field--lang"><label class="ws-label" for="wsLang">Heading language</label><select class="ws-select" id="wsLang" aria-describedby="wsLangHint">' + langs + '</select>' +
            '<p class="ws-hint" id="wsLangHint">Changes the section headings only, for example “Experience” to “Berufserfahrung”. Your own text stays as you wrote it.</p></div>' +
          '<div class="ws-fit1-row" id="wsFitOneRow" hidden><p class="ws-note">Your CV runs just onto a second page.</p>' +
            '<button type="button" class="btn btn--ghost btn--sm" data-fit-one>' + icon('fit') + '<span>Fit to one page</span></button></div>' +
        '</div>' +
      '</section>' +
      '<section class="ws-group" aria-labelledby="wsPhotoH">' +
        '<div class="ws-group__head"><h2 class="ws-h" id="wsPhotoH">Photo</h2></div>' +
        '<p class="ws-note" id="wsPhotoNote"></p>' +
        '<p class="ws-hint">Photos appear only in layouts with a photo slot: ' + esc(photoLayouts().map(function (l) { return l.name; }).join(', ')) + '. In the UK and Ireland, CVs usually leave the photo out.</p>' +
        '<button type="button" class="btn btn--ghost btn--sm" data-ws-goto="photo">' + icon('image') + '<span>Add or change photo</span></button>' +
      '</section>' +
      '</div>';

    var layoutGroup = $('.ws-layouts', panel);
    var swatchGroup = $('.ws-swatches', panel);
    bindRadioGroup(layoutGroup, '.ws-layout', function (item) { applyLayout(item.getAttribute('data-layout')); });
    bindRadioGroup(swatchGroup, '.ws-swatch', function (item) { applyPalette(item.getAttribute('data-palette')); });

    $('.ws-filter', panel).addEventListener('click', function (e) {
      var chip = e.target.closest('[data-ws-filter]');
      if (!chip) return;
      var f = chip.getAttribute('data-ws-filter');
      $$('[data-ws-filter]', panel).forEach(function (c) { c.setAttribute('aria-pressed', String(c === chip)); });
      var shown = 0;
      $$('.ws-layout', panel).forEach(function (item) {
        var on = f === 'all' || item.getAttribute('data-group') === f;
        item.hidden = !on;
        if (on) shown++;
      });
      updateRoving(layoutGroup, '.ws-layout');
      announce(plural(shown, 'layout', 'layouts') + ' shown');
    });

    $('#wsFont', panel).addEventListener('change', function (e) { state.format.font = validFormat({ font: e.target.value }).font; changed('design'); });
    $('#wsLang', panel).addEventListener('change', function (e) {
      state.format.lang = validFormat({ lang: e.target.value }).lang;
      if (state.cv) state.cv.lang = state.format.lang;
      changed('design');
    });
    var size = $('#wsSize', panel);
    size.addEventListener('input', function () {
      state.format.scale = validFormat({ scale: Number(size.value) / 100 }).scale;
      updateSizeOutput();
      changed('design');
    });
    panel.addEventListener('change', function (e) {
      var t = e.target;
      if (t.name === 'wsSpacing') { state.format.spacing = validFormat({ spacing: t.value }).spacing; changed('design'); }
      if (t.name === 'wsPaper') { state.format.paper = t.value === 'Letter' ? 'Letter' : 'A4'; changed('design'); }
    });
    $('[data-fmt-reset]', panel).addEventListener('click', function () {
      var lang = state.format.lang;
      state.format = clone(DEFAULT_FORMAT);
      state.format.lang = lang; // the heading language belongs to the CV, not to the look
      changed('design');
      announce('Format reset');
    });
  }

  function updateSizeOutput() {
    var pct = Math.round(state.format.scale * 100) + '%';
    var out = $('#wsSizeOut', ws.el);
    var size = $('#wsSize', ws.el);
    out.textContent = pct;
    size.value = String(Math.round(state.format.scale * 100));
    size.setAttribute('aria-valuetext', pct);
  }

  /**
   * Single-select group with roving tabindex: arrows move and select, Home/End jump,
   * Space/Enter select; only the checked (or first visible) item is in the Tab order.
   * Selection never re-creates the items, so focus is never lost (A11Y-02/17).
   */
  function bindRadioGroup(group, itemSel, onSelect) {
    group.addEventListener('click', function (e) {
      var item = e.target.closest(itemSel);
      if (!item || !group.contains(item)) return;
      onSelect(item);
      focusEl(item);
    });
    group.addEventListener('keydown', function (e) {
      var item = e.target.closest(itemSel);
      if (!item) return;
      var items = $$(itemSel, group).filter(function (x) { return !x.hidden; });
      var i = items.indexOf(item);
      var n = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (i + 1) % items.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (i - 1 + items.length) % items.length;
      else if (e.key === 'Home') n = 0;
      else if (e.key === 'End') n = items.length - 1;
      else if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); onSelect(item); return; }
      if (n < 0) return;
      e.preventDefault();
      onSelect(items[n]);
      focusEl(items[n]);
    });
  }

  function updateRoving(group, itemSel) {
    var items = $$(itemSel, group);
    var visible = items.filter(function (x) { return !x.hidden; });
    var checked = visible.filter(function (x) { return x.getAttribute('aria-checked') === 'true'; })[0] || visible[0];
    items.forEach(function (x) { x.tabIndex = x === checked ? 0 : -1; });
  }

  function applyLayout(id) {
    var L = CV.layout(id);
    if (!L) return false;
    state.layoutId = L.id;
    if (!state.paletteChosen) state.paletteId = L.defaultPalette;
    changed('design');
    return true;
  }

  function applyPalette(id) {
    if (!CV.palette(id)) return false;
    state.paletteId = id;
    state.paletteChosen = true;
    changed('design');
    return true;
  }

  /** Reflect the state in the Design tab without rebuilding anything. */
  function syncDesign() {
    if (!ws.built) return;
    var panel = ws.panels.design;
    var L = layoutObj(), P = paletteObj();
    $$('.ws-layout', panel).forEach(function (x) { x.setAttribute('aria-checked', String(x.getAttribute('data-layout') === L.id)); });
    updateRoving($('.ws-layouts', panel), '.ws-layout');
    $$('.ws-swatch', panel).forEach(function (x) { x.setAttribute('aria-checked', String(x.getAttribute('data-palette') === P.id)); });
    updateRoving($('.ws-swatches', panel), '.ws-swatch');
    $('#wsLayoutName', panel).textContent = L.name;
    $('#wsPaletteName', panel).textContent = P.name;
    $('#wsLayoutInfo', panel).innerHTML =
      '<p class="ws-layout-info__desc">' + esc(L.desc) + '</p>' +
      '<p class="ws-layout-info__row"><span class="ws-layout-info__label">Best for</span> ' + esc(L.bestFor) + '</p>' +
      '<p class="ws-layout-info__row ws-layout-info__tier ws-layout-info__tier--' + L.atsTier + '">' + esc(TIER_TEXT[L.atsTier] || '') + '</p>';
    var f = state.format;
    $('#wsFont', panel).value = f.font;
    $('#wsLang', panel).value = f.lang;
    updateSizeOutput();
    $$('input[name="wsSpacing"]', panel).forEach(function (r) { r.checked = r.value === f.spacing; });
    $$('input[name="wsPaper"]', panel).forEach(function (r) { r.checked = r.value === f.paper; });
    updatePhotoNotes();
  }

  function updatePhotoNotes() {
    if (!ws.built) return;
    var L = layoutObj();
    var hasPhoto = !!(state.cv && state.cv.photo);
    var text = L.photo
      ? (hasPhoto ? (state.hidden.photo ? 'Your photo is set to “hidden on the CV” (Content › Photo).' : L.name + ' shows your photo.')
        : L.name + ' has a photo slot. Add a photo in Content, or leave it out.')
      : (hasPhoto ? L.name + ' has no photo slot, so your photo is hidden. Pick a layout marked “Photo” to show it.' : L.name + ' has no photo slot.');
    var note = $('#wsPhotoNote', ws.el);
    if (note) note.textContent = text;
    var c = $('#wsPhotoStatus', ws.el);
    if (c) c.textContent = text;
  }

  /* ==========================================================================
     12. Content tab
     Every change updates the preview (debounced) and the draft. Inputs are never
     rewritten while the user types; lists are rebuilt only on add / remove / move.
     ========================================================================== */

  var PERSONAL_FIELDS = [
    { k: 'name', label: 'Full name', ac: 'name', max: 120 },
    { k: 'title', label: 'Job title or headline', ac: 'organization-title', max: 160 },
    { k: 'email', label: 'Email', type: 'email', ac: 'email', max: 254 },
    { k: 'phone', label: 'Phone', type: 'tel', ac: 'tel', max: 60 },
    { k: 'location', label: 'Location', ac: 'address-level2', max: 160, placeholder: 'e.g. Manchester, UK' },
    { k: 'linkedin', label: 'LinkedIn', type: 'url', ac: 'url', max: 300, placeholder: 'linkedin.com/in/…' },
    { k: 'website', label: 'Website or portfolio', type: 'url', ac: 'url', max: 300 },
  ];
  var EXTRA_FIELDS = [
    { k: 'dateOfBirth', label: 'Date of birth', ac: 'bday', max: 60 },
    { k: 'nationality', label: 'Nationality', ac: 'off', max: 120 },
    { k: 'workPermit', label: 'Work permit', ac: 'off', max: 200, placeholder: 'e.g. EU citizen, no permit needed' },
    { k: 'availability', label: 'Availability', ac: 'off', max: 200, placeholder: 'e.g. Available from 1 January' },
  ];
  var EXP_FIELDS = [
    { k: 'title', label: 'Job title', max: 200, ac: 'off' },
    { k: 'company', label: 'Employer', max: 200, ac: 'off' },
    { k: 'location', label: 'Location', max: 120, ac: 'off' },
    { k: 'period', label: 'Dates', max: 80, ac: 'off', placeholder: 'e.g. Mar 2021 – Present' },
  ];
  var EDU_FIELDS = [
    { k: 'degree', label: 'Qualification, course or certificate', max: 250, ac: 'off' },
    { k: 'institution', label: 'School, university or issuer', max: 250, ac: 'off' },
    { k: 'period', label: 'Dates', max: 80, ac: 'off', placeholder: 'e.g. 2016 – 2019' },
    { k: 'detail', label: 'Details', max: 600, ac: 'off', placeholder: 'e.g. First-class honours', wide: true },
  ];

  var LISTS = {
    experience: { fields: EXP_FIELDS, noun: 'role', add: 'Add a role', blank: function () { return { title: '', company: '', location: '', period: '', bullets: [] }; } },
    education: { fields: EDU_FIELDS, noun: 'entry', add: 'Add education or a certificate', blank: function () { return { degree: '', institution: '', period: '', detail: '' }; } },
    sections: { fields: null, noun: 'section', add: 'Add a custom section', blank: function () { return { title: '', items: [] }; } },
  };

  var openEntries = typeof WeakSet === 'function' ? new WeakSet() : null;
  function isEntryOpen(e) { return openEntries ? openEntries.has(e) : true; }
  function setEntryOpen(e, on) { if (openEntries) { if (on) openEntries.add(e); else openEntries.delete(e); } }

  function fieldHTML(f, id, bind, value) {
    var type = f.type || 'text';
    var attrs = ' id="' + id + '" data-bind="' + bind + '" maxlength="' + f.max + '" autocomplete="' + (f.ac || 'off') + '"' +
      (f.placeholder ? ' placeholder="' + esc(f.placeholder) + '"' : '') + (f.hint ? ' aria-describedby="' + id + '-hint"' : '');
    var control = f.textarea
      ? '<textarea class="ws-input ws-textarea" rows="' + (f.rows || 4) + '"' + attrs + (f.lines ? ' data-kind="lines"' : '') + '>' + esc(value) + '</textarea>'
      : '<input class="ws-input" type="' + type + '"' + (type === 'url' ? ' inputmode="url"' : '') + attrs + ' value="' + esc(value) + '">';
    return '<div class="ws-field' + (f.wide || f.textarea ? ' ws-field--wide' : '') + '"><label class="ws-label" for="' + id + '">' + esc(f.label) + '</label>' + control +
      (f.hint ? '<p class="ws-hint" id="' + id + '-hint">' + esc(f.hint) + '</p>' : '') + '</div>';
  }

  /**
   * One collapsible section of the Content tab. With hideKey, the section gets a
   * "Show on CV" switch: hiding keeps the content in the editor but leaves it off the CV.
   */
  function accHTML(key, title, hint, body, open, hideKey) {
    var hidden = hideKey && state.hidden[hideKey];
    var show = hideKey
      ? '<label class="ws-show"><input type="checkbox" data-show="' + hideKey + '"' + (hidden ? '' : ' checked') + '>' +
        '<span>' + (hideKey === 'photo' ? 'Show the photo on the CV' : 'Show this section on the CV') + '</span></label>'
      : '';
    return '<details class="ws-acc" data-acc="' + key + '"' + (open ? ' open' : '') + '>' +
      '<summary class="ws-acc__sum"><span class="ws-acc__text"><span class="ws-acc__title">' + title +
        (hideKey ? '<span class="ws-acc__off" data-hidden-badge="' + hideKey + '"' + (hidden ? '' : ' hidden') + '>Hidden on CV</span>' : '') +
        '</span><span class="ws-acc__hint">' + hint + '</span></span>' + icon('chevron', 'ws-acc__chev') + '</summary>' +
      '<div class="ws-acc__body">' + show + body + '</div></details>';
  }

  /** "Improve with AI" for a text field, plus the box its suggestion appears in. */
  function aiHTML(kind, what, slot) {
    var loading = slot && slot.status === 'loading';
    return '<div class="ws-ai-tool" data-ai-kind="' + kind + '">' +
      // aria-disabled (not disabled) while waiting, so the button keeps the keyboard focus.
      '<button type="button" class="btn btn--ghost btn--sm ws-ai-btn" data-ai="improve" aria-describedby="wsAiNote"' + (loading ? ' aria-disabled="true"' : '') + '>' +
        (loading ? icon('spinner', 'icon--spin') + '<span>The AI is writing…</span>' : icon('coach') + '<span>Improve with AI</span>') +
        '<span class="sr-only">: ' + esc(what) + '</span></button>' +
      '<div class="ws-ai" data-ai-box' + (slot && slot.status !== 'loading' ? '' : ' hidden') + '>' + (slot ? aiSuggest.boxHTML(slot, kind) : '') + '</div></div>';
  }

  function buildContent() {
    if (!ws.built) return;
    var panel = ws.panels.content;
    var cv = state.cv || demoCv();
    var openState = {};
    $$('.ws-acc', panel).forEach(function (d) { openState[d.getAttribute('data-acc')] = d.open; });
    function isOpen(k, dflt) { return k in openState ? openState[k] : dflt; }
    var extraOpen = EXTRA_FIELDS.some(function (f) { return cv[f.k]; });

    var personal = '<div class="ws-grid">' + PERSONAL_FIELDS.map(function (f) { return fieldHTML(f, 'wsF-' + f.k, f.k, cv[f.k] || ''); }).join('') + '</div>' +
      '<details class="ws-sub"' + (extraOpen ? ' open' : '') + '><summary class="ws-sub__sum">' + icon('plus', 'ws-sub__icon') + '<span>Extra personal details</span></summary>' +
      '<p class="ws-hint">Common in some countries (e.g. Germany). Leave empty for UK/Irish applications.</p>' +
      '<div class="ws-grid">' + EXTRA_FIELDS.map(function (f) { return fieldHTML(f, 'wsF-' + f.k, f.k, cv[f.k] || ''); }).join('') + '</div></details>';

    var profile = fieldHTML({ k: 'summary', label: 'Profile', textarea: true, rows: 6, max: 3000, hint: '3–5 lines about who you are professionally and what you are looking for.' },
      'wsF-summary', 'summary', cv.summary || '') + aiHTML('summary', 'your profile', aiSuggest.get(null));

    var photo = '<div class="ws-photo">' +
      '<div class="ws-photo__img" id="wsPhotoImg"></div>' +
      '<div class="ws-photo__body">' +
        '<p class="ws-note" id="wsPhotoStatus"></p>' +
        '<div class="ws-photo__actions"><button type="button" class="btn btn--ghost btn--sm" data-photo="pick">' + icon('upload') + '<span>Upload photo</span></button>' +
        '<button type="button" class="btn btn--link ws-photo__remove" data-photo="remove">Remove photo</button></div>' +
        '<p class="ws-hint">JPEG, PNG or WebP. We shrink it to 480 pixels and keep it only in this tab.</p>' +
        '<input type="file" accept="image/jpeg,image/png,image/webp" hidden data-photo="input">' +
      '</div></div>';

    var quick = '<div class="ws-quick" role="group" aria-label="Quick add a section">' + SECTION_PRESETS.map(function (t, i) {
      return '<button type="button" class="chip ws-quick__btn" data-add-section="' + i + '">' + icon('plus') + '<span>' + esc(t) + '</span></button>';
    }).join('') + '</div>';

    var keep = '<section class="ws-keep" aria-labelledby="wsKeepH">' +
      '<h2 class="ws-keep__title" id="wsKeepH">' + icon('file') + '<span>Keep a copy of your draft</span></h2>' +
      '<p class="ws-hint">Your draft lives only in this browser tab. Save it as a file on your device to carry on another day, then open it here.</p>' +
      '<div class="ws-keep__actions"><button type="button" class="btn btn--ghost btn--sm" data-draft="save">' + icon('download') + '<span>Save draft file</span></button>' +
      '<button type="button" class="btn btn--ghost btn--sm" data-draft="open">' + icon('upload') + '<span>Open draft file</span></button></div>' +
      '<input type="file" accept=".json,application/json" hidden data-draft="input" aria-label="Choose a YourCVy draft file">' +
      '</section>';

    panel.innerHTML =
      '<form class="ws-panel__inner ws-form" novalidate autocomplete="on">' +
      '<p class="sr-only" id="wsAiNote">Asks our AI for a rewrite of this text. Nothing changes until you choose to use the suggestion.</p>' +
      '<div class="ws-reupload"><p>' + icon('file') + '<span>Have a different CV?</span></p><button type="button" class="btn btn--ghost btn--sm" data-action="upload">' + icon('upload') + '<span>Upload new CV</span></button></div>' +
      accHTML('personal', 'Personal details', 'Name and contact details', personal, isOpen('personal', true)) +
      accHTML('profile', 'Profile', 'A short summary at the top', profile, isOpen('profile', false), 'summary') +
      accHTML('experience', 'Experience', 'Your roles, most recent first', '<div class="ws-entries" data-list="experience"></div>' + addBtn('experience'), isOpen('experience', false), 'experience') +
      accHTML('education', 'Education & certifications', 'Degrees, courses and certificates', '<div class="ws-entries" data-list="education"></div>' + addBtn('education'), isOpen('education', false), 'education') +
      accHTML('skills', 'Skills', 'Press Enter or comma to add', tagsHTML('skills', 'Skills', 'Add a skill', 'Press Enter or a comma to add a skill. Backspace twice in an empty box removes the last one.'), isOpen('skills', false), 'skills') +
      accHTML('languages', 'Languages', 'With a level, e.g. German (C1)', tagsHTML('languages', 'Languages', 'Add a language', 'Add a level, e.g. German (C1).'), isOpen('languages', false), 'languages') +
      accHTML('sections', 'Extra sections', 'Projects, volunteering, interests…', quick + '<div class="ws-entries" data-list="sections"></div>' + addBtn('sections'), isOpen('sections', false), 'sections') +
      accHTML('photo', 'Photo', 'Optional', photo, isOpen('photo', false), 'photo') +
      keep +
      '</form>';

    renderList('experience');
    renderList('education');
    renderList('sections');
    renderTags('skills');
    renderTags('languages');
    renderPhoto();
    if (!panel._ycBound) bindContent(panel);
  }

  function addBtn(list) {
    return '<button type="button" class="btn btn--ghost btn--sm ws-add" data-add="' + list + '">' + icon('plus') + '<span>' + LISTS[list].add + '</span></button>';
  }

  function entryLabel(list, e) {
    if (list === 'experience') {
      var t = (e.title || '').trim(), c = (e.company || '').trim();
      return t && c ? t + ' at ' + c : t || c || 'New role';
    }
    if (list === 'education') {
      var d = (e.degree || '').trim(), i = (e.institution || '').trim();
      return d && i ? d + ', ' + i : d || i || 'New entry';
    }
    return (e.title || '').trim() || 'Untitled section';
  }

  function entrySub(list, e) {
    if (list === 'experience') return [e.company, e.period].map(function (x) { return (x || '').trim(); }).filter(Boolean).join(' · ');
    if (list === 'education') return [e.institution, e.period].map(function (x) { return (x || '').trim(); }).filter(Boolean).join(' · ');
    return plural((e.items || []).length, 'item', 'items');
  }

  function entryTitle(list, e) {
    if (list === 'experience') return (e.title || '').trim() || (e.company || '').trim() || 'New role';
    if (list === 'education') return (e.degree || '').trim() || (e.institution || '').trim() || 'New entry';
    return (e.title || '').trim() || 'Untitled section';
  }

  function entryHTML(list, e, i, n) {
    var id = 'wsE-' + list + '-' + i;
    var open = isEntryOpen(e);
    var label = entryLabel(list, e);
    var body;
    if (list === 'sections') {
      body = '<div class="ws-grid">' +
        fieldHTML({ label: 'Section title', max: 80, ac: 'off', wide: true, placeholder: 'e.g. Projects' }, id + '-title', 'sections.' + i + '.title', e.title || '') +
        fieldHTML({ label: 'Items (one per line)', textarea: true, rows: 4, max: 16000, lines: true }, id + '-items', 'sections.' + i + '.items', (e.items || []).join('\n')) +
        '</div>';
    } else {
      body = '<div class="ws-grid">' + LISTS[list].fields.map(function (f) {
        return fieldHTML(f, id + '-' + f.k, list + '.' + i + '.' + f.k, e[f.k] || '');
      }).join('') +
        (list === 'experience' ? fieldHTML({ label: 'Achievements and responsibilities (one per line)', textarea: true, rows: 5, max: 20000, lines: true,
          hint: 'Start each line with an action verb and add a result where you can.' }, id + '-bullets', 'experience.' + i + '.bullets', (e.bullets || []).join('\n')) +
          '<div class="ws-field ws-field--wide">' + aiHTML('bullets', 'the bullet points of ' + label, aiSuggest.get(e)) + '</div>' : '') +
        '</div>';
    }
    function tool(act, ic, verb, disabled) {
      return '<button type="button" class="ws-tool" data-entry-act="' + act + '" aria-label="' + esc(verb + ' ' + label) + '"' +
        (disabled ? ' aria-disabled="true"' : '') + '>' + icon(ic) + '</button>';
    }
    return '<div class="ws-entry' + (open ? ' is-open' : '') + '" data-list="' + list + '" data-index="' + i + '">' +
      '<div class="ws-entry__head">' +
        '<button type="button" class="ws-entry__toggle" id="' + id + '-toggle" aria-expanded="' + open + '" aria-controls="' + id + '-body">' +
          '<span class="ws-entry__text"><span class="ws-entry__title">' + esc(entryTitle(list, e)) + '</span>' +
          '<span class="ws-entry__sub">' + esc(entrySub(list, e)) + '</span></span>' + icon('chevron', 'ws-entry__chev') + '</button>' +
        '<div class="ws-entry__tools">' +
          tool('up', 'up', 'Move up:', i === 0) + tool('down', 'down', 'Move down:', i === n - 1) + tool('remove', 'trash', 'Remove', false) +
        '</div>' +
      '</div>' +
      '<div class="ws-entry__body" id="' + id + '-body"' + (open ? '' : ' hidden') + '>' + body + '</div>' +
    '</div>';
  }

  function listHost(list) { return $('.ws-entries[data-list="' + list + '"]', ws.panels.content); }

  function renderList(list) {
    var host = listHost(list);
    if (!host) return;
    var arr = state.cv[list] || (state.cv[list] = []);
    host.innerHTML = arr.length
      ? arr.map(function (e, i) { return entryHTML(list, e, i, arr.length); }).join('')
      : '<p class="ws-empty">' + (list === 'experience' ? 'No roles yet.' : list === 'education' ? 'No education entries yet.' : 'No extra sections yet.') + '</p>';
  }

  function refreshEntryHead(entryEl) {
    var list = entryEl.getAttribute('data-list');
    var i = Number(entryEl.getAttribute('data-index'));
    var e = state.cv[list] && state.cv[list][i];
    if (!e) return;
    $('.ws-entry__title', entryEl).textContent = entryTitle(list, e);
    $('.ws-entry__sub', entryEl).textContent = entrySub(list, e);
    var label = entryLabel(list, e);
    $$('[data-entry-act]', entryEl).forEach(function (b) {
      var act = b.getAttribute('data-entry-act');
      b.setAttribute('aria-label', (act === 'up' ? 'Move up: ' : act === 'down' ? 'Move down: ' : 'Remove ') + label);
    });
  }

  function linesOf(v) {
    return String(v).split(/\r?\n/).map(function (s) { return s.replace(/^\s*(?:[•▪◦‣∙●○■□➢►✓✔–—-]|\*)\s+/, '').trim(); }).filter(Boolean);
  }

  var SAFE_KEY = /^(?:\d{1,3}|[a-zA-Z]{1,24})$/;
  function setPath(obj, path, value) {
    var parts = String(path).split('.');
    if (!parts.every(function (p) { return SAFE_KEY.test(p) && p !== '__proto__' && p !== 'constructor' && p !== 'prototype'; })) return false;
    var o = obj;
    for (var i = 0; i < parts.length - 1; i++) {
      o = o[/^\d+$/.test(parts[i]) ? Number(parts[i]) : parts[i]];
      if (!o || typeof o !== 'object') return false;
    }
    o[parts[parts.length - 1]] = value;
    return true;
  }

  function bindContent(panel) {
    panel._ycBound = true;
    panel.addEventListener('submit', function (e) { e.preventDefault(); });

    panel.addEventListener('input', function (e) {
      var t = e.target;
      var path = t.getAttribute && t.getAttribute('data-bind');
      if (!path || !state.cv) return;
      setPath(state.cv, path, t.getAttribute('data-kind') === 'lines' ? linesOf(t.value) : t.value);
      var entry = t.closest('.ws-entry');
      if (entry) refreshEntryHead(entry);
      changed('content');
    });

    panel.addEventListener('click', function (e) {
      var toggle = e.target.closest('.ws-entry__toggle');
      if (toggle) {
        var entryEl = toggle.closest('.ws-entry');
        var item = entryOf(entryEl);
        var open = toggle.getAttribute('aria-expanded') !== 'true';
        toggle.setAttribute('aria-expanded', String(open));
        $('.ws-entry__body', entryEl).hidden = !open;
        entryEl.classList.toggle('is-open', open);
        if (item) setEntryOpen(item, open);
        return;
      }
      var tool = e.target.closest('[data-entry-act]');
      if (tool) { entryAction(tool); return; }
      var add = e.target.closest('[data-add]');
      if (add) { addEntry(add.getAttribute('data-add')); return; }
      var preset = e.target.closest('[data-add-section]');
      if (preset) { addSection(Number(preset.getAttribute('data-add-section'))); return; }
      var ph = e.target.closest('[data-photo]');
      if (ph && ph.getAttribute('data-photo') === 'pick') { $('input[data-photo="input"]', panel).click(); return; }
      if (ph && ph.getAttribute('data-photo') === 'remove') { removePhoto(); return; }
      var tagDel = e.target.closest('[data-tag-remove]');
      if (tagDel) { removeTag(tagDel.closest('[data-tags]').getAttribute('data-tags'), Number(tagDel.getAttribute('data-tag-remove')), true); return; }
      if (e.target.closest('[data-undo]')) { runUndo(); return; }
      var gone = e.target.closest('[data-removed-dismiss]');
      if (gone) { dismissRemovedRow(gone.closest('.ws-removed')); return; }
      var ai = e.target.closest('[data-ai]');
      if (ai) { aiSuggest.action(ai); return; }
      var dr = e.target.closest('[data-draft]');
      if (dr && dr.getAttribute('data-draft') === 'save') { saveDraftFile(); return; }
      if (dr && dr.getAttribute('data-draft') === 'open') { $('input[data-draft="input"]', panel).click(); }
    });

    panel.addEventListener('change', function (e) {
      var f;
      if (e.target.matches('input[data-photo="input"]')) {
        f = e.target.files && e.target.files[0];
        e.target.value = '';
        if (f) setPhotoFromFile(f);
      } else if (e.target.matches('input[data-draft="input"]')) {
        f = e.target.files && e.target.files[0];
        e.target.value = '';
        if (f) openDraftFile(f);
      } else if (e.target.matches('input[data-show]')) {
        setSectionShown(e.target.getAttribute('data-show'), e.target.checked);
      }
    });

    // Tag inputs (skills, languages).
    panel.addEventListener('keydown', function (e) {
      var input = e.target.closest('.ws-tags__input');
      if (!input) return;
      var list = input.closest('[data-tags]').getAttribute('data-tags');
      if ((e.key === 'Enter' || e.key === ',' || e.key === ';') && !e.isComposing) {
        e.preventDefault();
        commitTagInput(input, list);
      } else if (e.key === 'Backspace' && !input.value && state.cv[list].length) {
        e.preventDefault();
        if (e.repeat) return; // a held-down key never deletes tags one after another
        var last = $$('[data-tags="' + list + '"] .ws-tag', panel).pop();
        if (last && last.classList.contains('is-armed')) {
          removeTag(list, state.cv[list].length - 1, false);
        } else if (last) {
          last.classList.add('is-armed');
          announce('Press Backspace again to remove ' + state.cv[list][state.cv[list].length - 1] + '.');
        }
      } else if (e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Meta' && e.key !== 'Alt') {
        disarmTags(list);
      }
    });
    panel.addEventListener('focusout', function (e) {
      if (e.target.closest && e.target.closest('.ws-tags__input')) disarmTags(e.target.closest('[data-tags]').getAttribute('data-tags'));
    });
    panel.addEventListener('paste', function (e) {
      var input = e.target.closest && e.target.closest('.ws-tags__input');
      if (!input) return;
      var text = (e.clipboardData || window.clipboardData).getData('text') || '';
      if (!/[,;\n]/.test(text)) return;
      e.preventDefault();
      addTags(input.closest('[data-tags]').getAttribute('data-tags'), input.value + ',' + text);
      input.value = '';
    });
    panel.addEventListener('input', function (e) {
      var input = e.target.closest && e.target.closest('.ws-tags__input');
      if (!input || !/[,;\n]/.test(input.value)) return;
      // Mobile keyboards often send the comma as text, not as a key press.
      var parts = input.value.split(/[,;\n]/);
      var rest = parts.pop();
      addTags(input.closest('[data-tags]').getAttribute('data-tags'), parts.join(','));
      input.value = rest;
    });
    panel.addEventListener('focusout', function (e) {
      var input = e.target.closest && e.target.closest('.ws-tags__input');
      if (input && input.value.trim()) commitTagInput(input, input.closest('[data-tags]').getAttribute('data-tags')); // JS-26
    });
  }

  function entryOf(entryEl) {
    if (!entryEl) return null;
    var list = entryEl.getAttribute('data-list');
    return state.cv[list] ? state.cv[list][Number(entryEl.getAttribute('data-index'))] : null;
  }

  function entryEl(list, i) { return $('.ws-entry[data-list="' + list + '"][data-index="' + i + '"]', ws.panels.content); }

  function addEntry(list, preset) {
    var arr = state.cv[list] || (state.cv[list] = []);
    var max = CV.LIMITS[list] || 30;
    if (arr.length >= max) { toast('You can add up to ' + max + ' of these.', { type: 'warn' }); return null; }
    var item = LISTS[list].blank();
    if (preset) item.title = preset;
    arr.push(item);
    setEntryOpen(item, true);
    renderList(list);
    var el = entryEl(list, arr.length - 1);
    var first = preset ? $('textarea', el) : $('input, textarea', el);
    if (el) el.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    focusEl(first);
    announce((list === 'sections' ? 'Section' : list === 'education' ? 'Entry' : 'Role') + ' added');
    changed('content');
    return item;
  }

  /** Open an entry's editor in place (no re-render). Returns its element. */
  function openEntry(list, i) {
    var item = state.cv[list] && state.cv[list][i];
    var el = entryEl(list, i);
    if (item) setEntryOpen(item, true);
    if (el) {
      $('.ws-entry__toggle', el).setAttribute('aria-expanded', 'true');
      $('.ws-entry__body', el).hidden = false;
      el.classList.add('is-open');
    }
    return el;
  }

  /** Quick-add preset n (Projects, Volunteering…), titled in the CV's heading language.
   *  If the CV already has that section (in any language), open it instead. */
  function addSection(n) {
    if (!SECTION_PRESETS[n]) return;
    var arr = state.cv.sections || (state.cv.sections = []);
    var names = Object.keys(PRESET_TITLES).map(function (k) { return PRESET_TITLES[k][n].toLowerCase(); });
    for (var i = 0; i < arr.length; i++) {
      if (names.indexOf((arr[i].title || '').trim().toLowerCase()) !== -1) {
        var el = openEntry('sections', i);
        if (el) focusEl($('textarea', el));
        return;
      }
    }
    var titles = PRESET_TITLES[state.format.lang] || PRESET_TITLES.en;
    addEntry('sections', titles[n]);
  }

  function entryAction(btn) {
    if (btn.getAttribute('aria-disabled') === 'true') return;
    var el = btn.closest('.ws-entry');
    var list = el.getAttribute('data-list');
    var i = Number(el.getAttribute('data-index'));
    var arr = state.cv[list];
    var act = btn.getAttribute('data-entry-act');
    if (act === 'up' || act === 'down') {
      var j = act === 'up' ? i - 1 : i + 1;
      if (j < 0 || j >= arr.length) return;
      var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
      renderList(list);
      var moved = entryEl(list, j);
      var same = moved && $('[data-entry-act="' + act + '"]', moved);
      focusEl(same && same.getAttribute('aria-disabled') !== 'true' ? same : moved && $('.ws-entry__toggle', moved));
      announce('Moved ' + (act === 'up' ? 'up' : 'down') + ', now ' + (j + 1) + ' of ' + arr.length);
      changed('content');
    } else if (act === 'remove') {
      var removed = arr.splice(i, 1)[0];
      var label = entryLabel(list, removed);
      renderList(list);
      changed('content');
      // An inline "… removed · Undo" row takes the entry's place and gets the focus, so
      // keyboard and screen-reader users can undo at once (Ctrl+Z works too).
      var row = doc.createElement('div');
      row.className = 'ws-removed';
      row.innerHTML = '<p class="ws-removed__text">' + icon('trash') + '<span>“' + esc(label) + '” removed.</span></p>' +
        '<button type="button" class="btn btn--link ws-removed__undo" data-undo>Undo<span class="sr-only">: restore ' + esc(label) + '</span></button>' +
        '<button type="button" class="ws-tool" data-removed-dismiss aria-label="Dismiss">' + icon('x') + '</button>';
      var host = listHost(list);
      var empty = $('.ws-empty', host);
      if (empty) empty.parentNode.removeChild(empty);
      host.insertBefore(row, entryEl(list, i) || null);
      focusEl($('[data-undo]', row));
      announce(label + ' removed. Press Enter to undo, or ' + UNDO_KEY + '.');
      offerUndo({
        done: 'Restored ' + label,
        row: row,
        onClear: function () { if (row.parentNode) row.parentNode.removeChild(row); },
        run: function () {
          if (!state.cv || state.cv[list] !== arr) return; // a different CV has been loaded since
          arr.splice(Math.min(i, arr.length), 0, removed);
          renderList(list);
          focusEl($('.ws-entry__toggle', entryEl(list, Math.min(i, arr.length - 1))));
          changed('content');
        },
      });
    }
  }

  /** "×" on a "… removed · Undo" row: keep the removal, put the focus somewhere sensible. */
  function dismissRemovedRow(row) {
    if (!row) return;
    var host = row.parentNode;
    var list = host && host.getAttribute('data-list');
    var next = row.nextElementSibling && row.nextElementSibling.matches('.ws-entry') ? row.nextElementSibling : null;
    var prevEl = row.previousElementSibling && row.previousElementSibling.matches('.ws-entry') ? row.previousElementSibling : null;
    if (pendingUndo && pendingUndo.row === row) clearUndo();
    if (row.parentNode) row.parentNode.removeChild(row);
    var target = next || prevEl;
    focusEl(target ? $('.ws-entry__toggle', target) : $('[data-add="' + list + '"]', ws.panels.content));
    if (host && !host.children.length && list) renderList(list);
  }

  /* ---- Tags ---- */

  function tagsHTML(list, label, placeholder, hint) {
    var id = 'wsTags-' + list;
    return '<div class="ws-tags" data-tags="' + list + '">' +
      '<ul class="ws-tags__list" role="list" aria-label="' + esc(label) + '"></ul>' +
      '<label class="sr-only" for="' + id + '">' + esc(placeholder) + '</label>' +
      '<input class="ws-input ws-tags__input" id="' + id + '" type="text" maxlength="120" autocomplete="off" placeholder="' + esc(placeholder) + '" aria-describedby="' + id + '-hint">' +
      '</div><div class="ws-tags__msg" data-tags-msg="' + list + '" hidden></div>' +
      '<p class="ws-hint" id="' + id + '-hint">' + esc(hint) + '</p>';
  }

  /** A short visible note under a tag box (duplicate, limit reached, removed · Undo).
   *  withUndo: the Undo button's accessible detail (e.g. "restore Python"); the note then
   *  stays until the undo is used or withdrawn. */
  function tagMessage(list, text, withUndo) {
    var box = $('[data-tags-msg="' + list + '"]', ws.panels.content);
    if (!box) return;
    clearTimeout(box._timer);
    if (!text) { box.hidden = true; box.innerHTML = ''; return; }
    box.innerHTML = '<p>' + esc(text) + '</p>' + (withUndo ? '<button type="button" class="btn btn--link ws-tags__undo" data-undo>Undo<span class="sr-only">: ' + esc(withUndo) + '</span></button>' : '');
    box.hidden = false;
    if (!withUndo) box._timer = setTimeout(function () { box.hidden = true; box.innerHTML = ''; }, 6000);
  }

  function renderTags(list) {
    var host = $('[data-tags="' + list + '"] .ws-tags__list', ws.panels.content);
    if (!host) return;
    var arr = state.cv[list] || (state.cv[list] = []);
    host.innerHTML = arr.map(function (t, i) {
      return '<li class="ws-tag"><span class="ws-tag__text">' + esc(t) + '</span>' +
        '<button type="button" class="ws-tag__x" data-tag-remove="' + i + '" aria-label="Remove ' + esc(t) + '">' + icon('x') + '</button></li>';
    }).join('');
    host.hidden = !arr.length;
  }

  var TAG_NOUN = { skills: ['skill', 'skills'], languages: ['language', 'languages'] };

  function addTags(list, raw) {
    var arr = state.cv[list] || (state.cv[list] = []);
    var max = CV.LIMITS[list] || 40;
    var added = [], dups = [], over = 0;
    String(raw).split(/[,;\n]/).map(function (s) { return s.replace(/\s+/g, ' ').trim(); }).filter(Boolean).forEach(function (t) {
      var low = t.toLowerCase();
      var at = -1;
      arr.forEach(function (x, i) { if (at === -1 && x.toLowerCase() === low) at = i; });
      if (at !== -1) { dups.push({ text: arr[at], index: at }); return; }
      if (arr.length >= max) { over++; return; }
      arr.push(t.slice(0, 120));
      added.push(t);
    });
    disarmTags(list);
    if (added.length) {
      if (pendingUndo && pendingUndo.tagList === list) clearUndo(); // the "removed · Undo" note is stale now
      renderTags(list);
      changed('content');
    }
    var noun = TAG_NOUN[list] || ['item', 'items'];
    var msgs = [];
    if (added.length) msgs.push('Added ' + added.join(', ') + '.');
    if (dups.length) {
      msgs.push(dups.map(function (d) { return d.text; }).join(', ') + (dups.length === 1 ? ' is' : ' are') + ' already in your list.');
      // Point at the existing tag(s) for a moment.
      var items = $$('[data-tags="' + list + '"] .ws-tag', ws.panels.content);
      dups.forEach(function (d) {
        var li = items[d.index];
        if (!li) return;
        li.classList.remove('is-flash');
        void li.offsetWidth; // restart the animation
        li.classList.add('is-flash');
        setTimeout(function () { li.classList.remove('is-flash'); }, 1600);
      });
    }
    if (over) msgs.push('You can add up to ' + max + ' ' + noun[1] + ', so ' + plural(over, noun[0], noun[1]) + ' couldn’t be added.');
    if (dups.length || over) tagMessage(list, msgs.filter(function (m) { return !/^Added /.test(m); }).join(' '));
    if (msgs.length) announce(msgs.join(' '));
    return added.length;
  }

  function commitTagInput(input, list) {
    var v = input.value;
    input.value = '';
    if (v.trim()) addTags(list, v);
  }

  /* Backspace in an empty tag box: the first press marks the last tag, the second removes
     it; held-down (repeating) Backspace never removes anything. */
  function armedTag(list) { return $('[data-tags="' + list + '"] .ws-tag.is-armed', ws.panels.content); }
  function disarmTags(list) {
    var a = list ? armedTag(list) : $('.ws-tag.is-armed', ws.panels.content);
    if (a) a.classList.remove('is-armed');
  }

  function removeTag(list, i, fromButton) {
    var arr = state.cv[list];
    if (!arr || i < 0 || i >= arr.length) return;
    var t = arr.splice(i, 1)[0];
    renderTags(list);
    var wrap = $('[data-tags="' + list + '"]', ws.panels.content);
    if (fromButton) {
      var btns = $$('[data-tag-remove]', wrap);
      focusEl(btns[Math.min(i, btns.length - 1)] || $('.ws-tags__input', wrap));
    }
    changed('content');
    tagMessage(list, '“' + t + '” removed.', 'restore ' + t);
    announce('Removed ' + t + '. Undo is just below the box, or press ' + UNDO_KEY + '.');
    offerUndo({
      done: 'Restored ' + t,
      tagList: list,
      onClear: function () { tagMessage(list, ''); },
      run: function () {
        var a = state.cv[list] || (state.cv[list] = []);
        a.splice(Math.min(i, a.length), 0, t);
        renderTags(list);
        tagMessage(list, '');
        changed('content');
        focusEl($('.ws-tags__input', wrap));
      },
    });
  }

  /* ---- Photo: downscale to ≤ 480 px JPEG (q 0.85), white behind transparency ---- */

  function loadImage(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('image decode failed')); };
      img.src = url;
    });
  }

  function photoToDataUrl(file) {
    var url = URL.createObjectURL(file);
    return loadImage(url).then(function (img) {
      var w0 = img.naturalWidth, h0 = img.naturalHeight;
      if (!w0 || !h0) throw new Error('empty image');
      var side = LIMIT.photoSide, q = LIMIT.photoQuality, data = '';
      var canvas = doc.createElement('canvas');
      var ctx = canvas.getContext('2d');
      for (var attempt = 0; attempt < 6; attempt++) {
        var s = Math.min(1, side / Math.max(w0, h0));
        canvas.width = Math.max(1, Math.round(w0 * s));
        canvas.height = Math.max(1, Math.round(h0 * s));
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        data = canvas.toDataURL('image/jpeg', q);
        if (data.length <= LIMIT.photoChars) break;
        if (q > 0.65) q -= 0.1; else side = Math.round(side * 0.85);
      }
      if (!/^data:image\/jpeg;base64,/.test(data)) throw new Error('encode failed');
      return data;
    }).finally(function () { URL.revokeObjectURL(url); });
  }

  function setPhotoFromFile(file) {
    if (!/^image\//.test(file.type || '') && !/\.(jpe?g|png|webp)$/i.test(file.name || '')) {
      toast('Please choose a JPEG, PNG or WebP photo.', { type: 'error' });
      return Promise.resolve(false);
    }
    if (file.size > 25 * 1024 * 1024) {
      toast('This photo is very large. Please choose one under 25 MB.', { type: 'error' });
      return Promise.resolve(false);
    }
    return photoToDataUrl(file).then(function (data) {
      state.cv.photo = data;
      if (state.hidden.photo) setSectionShown('photo', true); // a new photo is meant to be seen
      renderPhoto();
      changed('content');
      var L = layoutObj();
      toast(L.photo ? 'Photo added.' : 'Photo added. ' + L.name + ' has no photo slot — pick a layout marked “Photo” in Design to show it.', { type: L.photo ? 'success' : 'info' });
      return true;
    }, function () {
      toast('We couldn’t read this image. Please use a JPEG or PNG photo.', { type: 'error' });
      return false;
    });
  }

  function removePhoto() {
    if (!state.cv.photo) return;
    state.cv.photo = '';
    renderPhoto();
    changed('content');
    announce('Photo removed');
    focusEl($('[data-photo="pick"]', ws.panels.content));
  }

  function renderPhoto() {
    var box = $('#wsPhotoImg', ws.el);
    if (!box) return;
    var p = state.cv && state.cv.photo;
    box.innerHTML = p ? '<img src="' + esc(p) + '" alt="Your photo" width="96" height="96">' : '<span class="ws-photo__ph">' + icon('user') + '</span>';
    var rm = $('[data-photo="remove"]', ws.panels.content);
    if (rm) rm.hidden = !p;
    var pick = $('[data-photo="pick"] span', ws.panels.content);
    if (pick) pick.textContent = p ? 'Change photo' : 'Upload photo';
    updatePhotoNotes();
  }

  /* ---- Show / hide a section on the CV (the content stays in the editor) ---- */

  function setSectionShown(key, shown) {
    if (HIDEABLE.indexOf(key) === -1) return;
    if (shown) delete state.hidden[key]; else state.hidden[key] = true;
    var badge = $('[data-hidden-badge="' + key + '"]', ws.panels.content);
    if (badge) badge.hidden = !!shown;
    var box = $('input[data-show="' + key + '"]', ws.panels.content);
    if (box) box.checked = !!shown;
    changed('design');
    announce(shown ? 'This section is shown on the CV.' : 'This section is hidden on the CV. Its content stays here.');
  }

  /* ---- Draft file: a copy of the draft on the user's own device (.json) ---- */

  var DRAFT_FILE_KIND = 'yourcvy-draft';

  function saveDraftFile() {
    if (!state.cv) return false;
    flushContent();
    var data = {
      kind: DRAFT_FILE_KIND, v: 2, savedAt: new Date().toISOString(),
      cv: state.cv, layoutId: state.layoutId, paletteId: state.paletteId, paletteChosen: state.paletteChosen,
      format: state.format, title: state.title, hidden: state.hidden,
    };
    var name = asciiName(state.cv.name);
    var filename = (name ? name + '-' : '') + 'CV-draft.json';
    try {
      var blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = doc.createElement('a');
      a.href = url;
      a.download = filename;
      a.hidden = true;
      appRoot.appendChild(a);
      a.click();
      appRoot.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    } catch (e) {
      warn('draft file failed', e);
      toast('We couldn’t save the draft file. Please try again.', { type: 'error' });
      return false;
    }
    unsaved = false;
    toast('Draft saved as ' + filename + '. To continue later, open this page and choose “Open draft file”.', { type: 'success' });
    return true;
  }

  function readTextFile(file) {
    if (typeof file.text === 'function') return file.text();
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(String(fr.result || '')); };
      fr.onerror = function () { reject(fr.error || new Error('read failed')); };
      fr.readAsText(file);
    });
  }

  /** Open a draft file saved with saveDraftFile(). Replacing an own CV can be undone. */
  function openDraftFile(file) {
    var bad = 'This isn’t a YourCVy draft file. Choose a .json file you saved with “Save draft file”.';
    if (!file || file.size > 2 * 1024 * 1024) { toast(bad, { type: 'error' }); return Promise.resolve(false); }
    return readTextFile(file).then(function (text) {
      var d = null;
      try { d = JSON.parse(text); } catch (e) { d = null; }
      if (!d || d.kind !== DRAFT_FILE_KIND || !d.cv || typeof d.cv !== 'object') throw new Error('not a draft');
      var cv = CV.normalize(d.cv);
      if (!hasContent(cv) && !(cv.skills && cv.skills.length)) throw new Error('empty draft');
      var prev = state.cv && !state.isDemo ? snapshot() : null;
      state.cv = cv;
      state.cvId = newId();
      state.isDemo = false;
      state.edited = false;
      state.layoutId = CV.layout(d.layoutId) ? d.layoutId : state.layoutId;
      state.paletteId = CV.palette(d.paletteId) ? d.paletteId : layoutObj().defaultPalette;
      state.paletteChosen = !!d.paletteChosen;
      state.format = validFormat(d.format);
      state.cv.lang = state.format.lang;
      state.title = typeof d.title === 'string' ? d.title.slice(0, 120) : '';
      state.hidden = validHidden(d.hidden);
      changed('replace');
      writeDraft();
      unsaved = false;
      openWorkspace({ tab: 'content' });
      var msg = 'Your draft “' + docTitle() + '” is open again.';
      if (prev) {
        offerUndo({
          untilEdit: true, toast: { message: msg, type: 'success' }, done: 'Your previous CV is back.',
          run: function () { restoreSnapshot(prev); changed('replace'); writeDraft(); toast('Your previous CV is back.', { type: 'success' }); },
        });
      } else toast(msg, { type: 'success' });
      return true;
    }).catch(function (err) {
      warn('draft file not opened', err);
      toast(bad, { type: 'error' });
      return false;
    });
  }

  /* ---- Click to edit: a click in the preview jumps to the field that holds that text ----
     The renderers don't tag their markup, so the clicked text is matched against the CV's
     own values (exact match first, then containment), walking up the DOM to tell apart
     entries that share a value (two roles with the same job title, say). */

  function normText(s) {
    return String(s || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[•▪◦·|]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function previewTargets() {
    var cv = state.cv;
    var H = CV.HEADINGS[state.format.lang] || CV.HEADINGS.en;
    var out = [];
    function add(v, t) { var n = normText(v); if (n.length >= 2) out.push({ v: n, t: t }); }
    PERSONAL_FIELDS.concat(EXTRA_FIELDS).forEach(function (f) { add(cv[f.k], { acc: 'personal', id: 'wsF-' + f.k, extra: EXTRA_FIELDS.indexOf(f) !== -1 }); });
    add(cv.summary, { acc: 'profile', id: 'wsF-summary' });
    (cv.experience || []).forEach(function (e, i) {
      EXP_FIELDS.forEach(function (f) { add(e[f.k], { acc: 'experience', list: 'experience', i: i, field: f.k }); });
      (e.bullets || []).forEach(function (b) { add(b, { acc: 'experience', list: 'experience', i: i, field: 'bullets' }); });
    });
    (cv.education || []).forEach(function (e, i) {
      EDU_FIELDS.forEach(function (f) { add(e[f.k], { acc: 'education', list: 'education', i: i, field: f.k }); });
    });
    (cv.skills || []).forEach(function (s) { add(s, { acc: 'skills', tags: 'skills' }); });
    (cv.languages || []).forEach(function (s) { add(s, { acc: 'languages', tags: 'languages' }); });
    (cv.sections || []).forEach(function (s, i) {
      add(s.title, { acc: 'sections', list: 'sections', i: i, field: 'title' });
      (s.items || []).forEach(function (it) { add(it, { acc: 'sections', list: 'sections', i: i, field: 'items' }); });
    });
    [['profile', 'profile'], ['experience', 'experience'], ['experienceFull', 'experience'], ['education', 'education'],
      ['skills', 'skills'], ['competencies', 'skills'], ['languages', 'languages'], ['contact', 'personal'], ['personal', 'personal']]
      .forEach(function (h) { add(H[h[0]], { acc: h[1], heading: true }); });
    return out;
  }

  function targetKey(t) { return t.acc + (t.list ? ':' + t.i : ''); }

  function editFromPreview(node) {
    if (!state.cv) return false;
    var docEl = ws.docHost.querySelector('.cv-doc');
    var el = node && node.nodeType === 1 ? node : node && node.parentElement;
    if (!el || !docEl || !docEl.contains(el)) return false;
    if (el.closest('img') && state.cv.photo) { gotoContent('photo'); return true; }
    var targets = previewTargets();
    var found = null;
    for (var cur = el, depth = 0; cur && cur !== docEl && depth < 8 && !found; cur = cur.parentElement, depth++) {
      var t = normText(cur.textContent);
      if (!t || t.length > 2000) break;
      var hits = targets.filter(function (c) { return c.v === t; });
      if (!hits.length && t.length <= 600) {
        hits = targets.filter(function (c) { return (c.v.length >= 3 && t.indexOf(c.v) !== -1) || (t.length >= 12 && c.v.indexOf(t) !== -1); });
      }
      if (!hits.length) continue;
      found = pickTarget(hits, cur, docEl, targets);
      if (!found) return false; // the click landed on a block that mixes several things
    }
    if (!found) return false;
    goToTarget(found);
    return true;
  }

  /** Several candidates: keep the entry whose other values also appear around the click. */
  function pickTarget(hits, at, docEl, targets) {
    var keys = [];
    hits.forEach(function (h) { if (keys.indexOf(targetKey(h.t)) === -1) keys.push(targetKey(h.t)); });
    if (keys.length === 1) {
      // Prefer the most specific field (an exact value over a heading).
      return (hits.filter(function (h) { return !h.t.heading; })[0] || hits[0]).t;
    }
    for (var up = at.parentElement, n = 0; up && n < 6; up = up.parentElement, n++) {
      var text = normText(up.textContent);
      var score = keys.map(function (k) {
        return targets.filter(function (c) { return targetKey(c.t) === k && !c.t.heading && text.indexOf(c.v) !== -1; }).length;
      });
      var best = Math.max.apply(null, score);
      if (best > 0 && score.filter(function (s) { return s === best; }).length === 1) {
        var k = keys[score.indexOf(best)];
        return hits.filter(function (h) { return targetKey(h.t) === k; })[0].t;
      }
      if (up === docEl) break;
    }
    var accs = hits.map(function (h) { return h.t.acc; });
    return accs.every(function (a) { return a === accs[0]; }) ? { acc: accs[0], heading: true } : null;
  }

  function goToTarget(t) {
    selectTab('content');
    var det = $('.ws-acc[data-acc="' + t.acc + '"]', ws.el);
    if (!det) return;
    det.open = true;
    var field = null;
    if (t.list != null && t.i != null) {
      var el = openEntry(t.list, t.i);
      field = el && (t.field ? $('#wsE-' + t.list + '-' + t.i + '-' + t.field, el) : $('input, textarea', el));
      if (!field && el) field = $('.ws-entry__toggle', el);
    } else if (t.id) {
      field = $('#' + t.id, ws.el);
      if (field && t.extra) { var sub = field.closest('details'); if (sub) sub.open = true; }
    } else if (t.tags) {
      field = $('[data-tags="' + t.tags + '"] .ws-tags__input', ws.el);
    }
    if (!field) field = det.querySelector('input:not([type="checkbox"]), textarea') || det.querySelector('summary');
    var box = field.closest('.ws-field') || field.closest('.ws-tags') || field;
    try { box.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }); } catch (e) { box.scrollIntoView(); }
    try { field.focus({ preventScroll: true }); } catch (e) { field.focus(); }
    box.classList.remove('is-flash');
    void box.offsetWidth;
    box.classList.add('is-flash');
    setTimeout(function () { box.classList.remove('is-flash'); }, 1600);
  }

  /* ---- Improve with AI: an in-place rewrite of the profile or a role's bullet points ----
     The suggestion is shown under the field; nothing changes until the user picks
     "Replace" or "Add below" (both undoable). Requests go through the coach's server
     call, so the same data minimisation applies (no email, phone or date of birth). */

  var aiSuggest = (function () {
    var summarySlot = null;
    var slots = typeof WeakMap === 'function' ? new WeakMap() : null;
    var gen = 0;

    function get(entry) { return entry ? (slots ? slots.get(entry) || null : null) : summarySlot; }
    function set(entry, slot) {
      if (entry) { if (slots) { if (slot) slots.set(entry, slot); else slots.delete(entry); } }
      else summarySlot = slot;
    }
    function reset() { gen++; summarySlot = null; slots = typeof WeakMap === 'function' ? new WeakMap() : null; }

    /** Turn the model's reply into exactly the text that would be inserted. */
    function clean(text, kind) {
      var s = String(text || '').replace(/\r\n?/g, '\n')
        .replace(/\*\*([^*\n]+?)\*\*/g, '$1').replace(/__([^_\n]+?)__/g, '$1').replace(/`([^`\n]+)`/g, '$1').trim();
      var lines = s.split('\n');
      // A lead-in such as "Here is a stronger version:" is not CV text.
      if (lines.length > 1 && /:\s*$/.test(lines[0]) && lines[0].length < 140) lines.shift();
      if (kind === 'bullets') {
        var marker = /^\s*(?:[-*•▪◦‣∙●–—]|\d{1,2}[.)])\s+/;
        var marked = lines.filter(function (l) { return marker.test(l); });
        var use = marked.length ? marked : lines;
        return use.map(function (l) { return l.replace(marker, '').replace(/^["“”']|["“”']$/g, '').trim(); }).filter(Boolean).slice(0, 12);
      }
      var paras = lines.join('\n').split(/\n\s*\n/).map(function (p) { return p.trim(); }).filter(Boolean);
      // Drop a closing note ("Note: replace [X] with …") — it is advice, not profile text.
      while (paras.length > 1 && /^(note|tip|remember|replace|fill in|feel free)\b/i.test(paras[paras.length - 1])) paras.pop();
      return paras.join('\n\n').replace(/^["“”']+|["“”']+$/g, '').trim();
    }

    function promptFor(kind, entry) {
      var keep = 'Keep it truthful: use only facts from my CV and never invent employers, numbers or qualifications; where a detail is missing, use a placeholder like [X] or [X%]. Write in the same language as my CV.';
      if (kind === 'summary') {
        var cur = (state.cv.summary || '').trim();
        return 'Improve the profile summary at the top of my CV. ' +
          (cur ? 'My current profile:\n"""\n' + cur + '\n"""\n' : 'I don’t have one yet, so write one from the rest of my CV.\n') +
          'Make it 3–5 lines: who I am professionally, my strongest skills and the kind of role I want next. ' + keep +
          ' Reply with the new profile text only: no introduction, no explanation, no quotation marks and no formatting.';
      }
      var role = [entry.title, entry.company].map(function (x) { return (x || '').trim(); }).filter(Boolean).join(' at ') || 'this role';
      var bullets = (entry.bullets || []).filter(Boolean);
      return 'Improve the bullet points for my role “' + role + '”' + (entry.period ? ' (' + entry.period.trim() + ')' : '') + '. ' +
        (bullets.length ? 'My current bullet points:\n- ' + bullets.join('\n- ') + '\n' : 'It has no bullet points yet, so suggest 3–4 based on the job title and the rest of my CV.\n') +
        'Start each with a strong action verb and show the result. ' + keep +
        ' Reply with the bullet points only, one per line, each starting with "- ". No introduction or explanation.';
    }

    function boxHTML(slot, kind) {
      if (!slot || slot.status === 'loading') return '';
      if (slot.status === 'error') {
        return '<p class="ws-ai__error">' + icon('alert') + '<span>' + esc(slot.message) + '</span></p>' +
          '<div class="ws-ai__actions"><button type="button" class="btn btn--link" data-ai="discard">Close</button></div>';
      }
      var body = kind === 'bullets'
        ? '<ul class="ws-ai__list">' + slot.value.map(function (b) { return '<li>' + esc(b) + '</li>'; }).join('') + '</ul>'
        : slot.value.split(/\n\s*\n/).map(function (p) { return '<p>' + esc(p).replace(/\n/g, '<br>') + '</p>'; }).join('');
      return '<p class="ws-ai__label">' + icon('coach') + '<span>AI suggestion — check it before you use it' +
          (/\[[^\]]{1,24}\]/.test(kind === 'bullets' ? slot.value.join(' ') : slot.value) ? ', and replace placeholders like [X%] with your real details' : '') + '.</span></p>' +
        '<div class="ws-ai__text">' + body + '</div>' +
        '<div class="ws-ai__actions">' +
          '<button type="button" class="btn btn--dark btn--sm" data-ai="replace">Replace mine</button>' +
          '<button type="button" class="btn btn--ghost btn--sm" data-ai="insert">Add below mine</button>' +
          '<button type="button" class="btn btn--link" data-ai="discard">Discard</button>' +
        '</div>';
    }

    /** The field, tool and entry an AI button belongs to. */
    function where(btn) {
      var tool = btn.closest('.ws-ai-tool');
      if (!tool) return null;
      var kind = tool.getAttribute('data-ai-kind');
      var entryNode = tool.closest('.ws-entry');
      var entry = kind === 'bullets' ? entryOf(entryNode) : null;
      if (kind === 'bullets' && !entry) return null;
      var field = kind === 'bullets'
        ? $('#wsE-experience-' + entryNode.getAttribute('data-index') + '-bullets', entryNode)
        : $('#wsF-summary', ws.panels.content);
      return { tool: tool, kind: kind, entry: entry, field: field };
    }

    function paint(w, slot) {
      var html = aiHTML(w.kind, w.kind === 'bullets' ? 'the bullet points of ' + entryLabel('experience', w.entry) : 'your profile', slot);
      var tmp = doc.createElement('div');
      tmp.innerHTML = html;
      var fresh = tmp.firstElementChild;
      w.tool.parentNode.replaceChild(fresh, w.tool);
      w.tool = fresh;
      return fresh;
    }

    function start(w) {
      var C = coach();
      if (!C || typeof C.suggest !== 'function') {
        toast('The AI is unavailable right now. Please try again in a few minutes.', { type: 'error' });
        return;
      }
      updateCoachContext(); // the AI sees the CV as it is now
      var myGen = gen, cvId = state.cvId, entry = w.entry, kind = w.kind;
      set(entry, { status: 'loading' });
      var tool = paint(w, get(entry));
      focusEl($('[data-ai="improve"]', tool)); // the (disabled) button keeps the place
      announce('The AI is writing a suggestion…');
      C.suggest(promptFor(kind, entry || null)).then(function (res) {
        if (myGen !== gen || cvId !== state.cvId) return;
        if (entry && state.cv.experience.indexOf(entry) === -1) return; // the role was removed
        var slot;
        if (res && res.reply) {
          var value = clean(res.reply, kind);
          slot = (kind === 'bullets' ? value.length : value) ? { status: 'ready', value: value }
            : { status: 'error', message: 'The AI didn’t return a usable suggestion. Please try again.' };
        } else {
          slot = { status: 'error', message: res && res.error === 'rate'
            ? 'You’ve asked the AI a lot in a short time. Please wait a few minutes, then try again.'
            : 'The AI is unavailable right now, so there’s no suggestion. Please try again in a few minutes.' };
        }
        set(entry, slot);
        var now = findTool(kind, entry);
        if (!now) return;
        var hadFocus = now.tool.contains(doc.activeElement);
        var t = paint(now, slot);
        if (hadFocus) focusEl($(slot.status === 'ready' ? '[data-ai="replace"]' : '[data-ai="discard"]', t));
        announce(slot.status === 'ready' ? 'AI suggestion ready, below the field. Choose Replace mine, Add below mine or Discard.' : slot.message, slot.status !== 'ready');
      });
    }

    function findTool(kind, entry) {
      var tool;
      if (kind === 'bullets') {
        var i = state.cv.experience.indexOf(entry);
        var el = i === -1 ? null : entryEl('experience', i);
        tool = el && $('.ws-ai-tool', el);
      } else tool = $('.ws-ai-tool[data-ai-kind="summary"]', ws.panels.content);
      return tool ? where($('[data-ai="improve"]', tool)) : null;
    }

    function apply(w, mode) {
      var slot = get(w.entry);
      if (!slot || slot.status !== 'ready' || !w.field) return;
      var path = w.kind === 'bullets' ? 'experience.' + state.cv.experience.indexOf(w.entry) + '.bullets' : 'summary';
      var before = w.kind === 'bullets' ? (w.entry.bullets || []).slice() : state.cv.summary || '';
      var next;
      if (w.kind === 'bullets') next = mode === 'replace' ? slot.value.slice() : before.filter(Boolean).concat(slot.value);
      else next = mode === 'replace' || !before.trim() ? slot.value : before.replace(/\s+$/, '') + '\n\n' + slot.value;
      setPath(state.cv, path, next);
      w.field.value = w.kind === 'bullets' ? next.join('\n') : next;
      set(w.entry, null);
      var field = w.field, entry = w.entry, kind = w.kind;
      paint(w, null);
      if (entry) { var en = field.closest('.ws-entry'); if (en) refreshEntryHead(en); }
      changed('content');
      focusEl(field);
      var what = kind === 'bullets' ? 'bullet points' : 'profile';
      offerUndo({
        untilEdit: true,
        toast: { message: mode === 'replace' ? 'Your ' + what + ' now use' + (kind === 'bullets' ? '' : 's') + ' the AI suggestion.' : 'The AI suggestion was added below your ' + what + '.', type: 'success' },
        done: kind === 'bullets' ? 'Your previous bullet points are back.' : 'Your previous profile is back.',
        run: function () {
          var p = kind === 'bullets' ? 'experience.' + state.cv.experience.indexOf(entry) + '.bullets' : 'summary';
          if (kind === 'bullets' && state.cv.experience.indexOf(entry) === -1) return;
          setPath(state.cv, p, before);
          if (field.isConnected) field.value = kind === 'bullets' ? before.join('\n') : before;
          changed('content');
          if (field.isConnected) focusEl(field);
        },
      });
    }

    function action(btn) {
      var w = where(btn);
      if (!w) return;
      var act = btn.getAttribute('data-ai');
      if (btn.getAttribute('aria-disabled') === 'true') return;
      if (act === 'improve') start(w);
      else if (act === 'replace' || act === 'insert') apply(w, act);
      else if (act === 'discard') {
        set(w.entry, null);
        var t = paint(w, null);
        focusEl($('[data-ai="improve"]', t));
        announce('Suggestion discarded');
      }
    }

    return { get: get, reset: reset, boxHTML: boxHTML, action: action, clean: clean, promptFor: promptFor };
  })();

  /* ==========================================================================
     13. Download and checkout
     ========================================================================== */

  var cfgPromise = null, cfgAt = 0;
  var CFG_TTL = 5 * 60 * 1000;

  /** GET the checkout config (cached for a few minutes). 404 (local dev) or enabled:false
   *  → free mode; 5xx / network / nonsense → unavailable (never give the file away). */
  function loadCheckoutConfig(force) {
    if (cfgPromise && !force && Date.now() - cfgAt < CFG_TTL) return cfgPromise;
    cfgAt = Date.now();
    var p = requestJSON(API.checkout, { timeout: 15000 }).then(function (r) {
      if (r.status === 404) return { enabled: false, amount: 500 };
      if (r.ok && typeof r.data.enabled === 'boolean') {
        return { enabled: r.data.enabled, amount: Number(r.data.amount) > 0 ? Number(r.data.amount) : 500 };
      }
      return { unavailable: true };
    }, function () { return { unavailable: true }; });
    cfgPromise = p;
    p.then(function (cfg) { if (cfg.unavailable && cfgPromise === p) cfgPromise = null; }); // retry next time
    return p;
  }

  var dl = { dlg: null, busy: false, mode: 'idle', cfg: null, demoOk: false, sessionId: '' };
  var leavingForCheckout = false;

  function buildDownloadDialog() {
    dl.dlg = createDialog({
      id: 'ycDownload', className: 'yc-dialog--download', labelledBy: 'ycDlTitle', backdropClose: true,
      canClose: function () { return !dl.busy; },
      onCancel: function (e) { if (dl.busy) e.preventDefault(); },
      html:
        '<div class="yc-dialog__head"><h2 class="yc-dialog__title" id="ycDlTitle">Download your CV</h2>' +
        '<button type="button" class="yc-dialog__close" data-dialog-close aria-label="Close">' + icon('x') + '</button></div>' +
        '<div class="dl-body" id="ycDlBody"></div>',
    });
    dl.dlg.addEventListener('click', function (e) {
      var b = e.target.closest('[data-dl]');
      if (!b || b.disabled) return;
      var act = b.getAttribute('data-dl');
      if (act === 'upload') { closeDialog(dl.dlg); openFilePicker(); }
      else if (act === 'continue-demo') { dl.demoOk = true; showDownload(); }
      else if (act === 'pay') startCheckout(b);
      else if (act === 'free' || act === 'again') exportPdf(b);
      else if (act === 'retry-config') { loadCheckoutConfig(true); showDownload(); }
      else if (act === 'verify') verifyPayment(dl.sessionId);
    });
  }

  /**
   * Open the download dialog. mode 'verify' confirms a Stripe return first.
   * @param {{opener?:Element, mode?:string, sessionId?:string}} [opts]
   */
  function openDownload(opts) {
    var o = opts || {};
    if (!dl.dlg) buildDownloadDialog();
    if (!state.cv && o.mode !== 'verify') loadDemo();
    dl.demoOk = false;
    openDialog(dl.dlg, o.opener);
    if (o.mode === 'verify') { dl.sessionId = o.sessionId; verifyPayment(o.sessionId); }
    else showDownload();
  }

  function setDlBody(html, focusSel) {
    var body = $('#ycDlBody', dl.dlg);
    body.innerHTML = html;
    // Belt and braces for engines without `inert`: the thumbnail's links are never stops.
    $$('.dl-thumb a', body).forEach(function (a) { a.tabIndex = -1; a.removeAttribute('href'); });
    var target = focusSel ? $(focusSel, body) : null;
    if (target) focusEl(target);
    else focusEl($('.yc-dialog__close', dl.dlg));
  }

  function dlStatus(text, isError) {
    var s = $('.dl-status', dl.dlg);
    if (s) {
      s.textContent = text;
      s.classList.toggle('is-error', !!isError);
    }
    if (text) announce(text, !!isError);
  }

  function summaryHTML() {
    var L = layoutObj(), P = paletteObj(), paper = paperSize();
    var thumbW = 112, s = thumbW / paper.w;
    // inert: the thumbnail is a picture; its mailto/tel/LinkedIn links must not be focusable.
    return '<div class="dl-summary">' +
      '<div class="dl-thumb" aria-hidden="true" inert style="width:' + thumbW + 'px;height:' + Math.round(paper.h * s) + 'px">' +
        '<div class="dl-thumb__paper" style="width:' + paper.w + 'px;transform:scale(' + s + ')">' + currentHtml({ id: 'yc-thumb' }) + '</div></div>' +
      '<dl class="dl-facts">' +
        '<div><dt>Layout</dt><dd>' + esc(L.name) + '</dd></div>' +
        '<div><dt>Colours</dt><dd>' + esc(P.name) + '</dd></div>' +
        '<div><dt>Paper</dt><dd>' + (state.format.paper === 'Letter' ? 'US Letter' : 'A4') + '</dd></div>' +
        '<div><dt>Length</dt><dd class="dl-pages">' + plural(preview.pages || 1, 'page', 'pages') + '</dd></div>' +
      '</dl></div>';
  }

  /** Count the pages from the thumbnail's own render: first from where its content ends,
   *  then exactly, with the PDF engine's own page breaks (which also make the thumbnail a
   *  true picture of page 1). The result is kept on the summary, so it is done once. */
  function measureThumbPages() {
    var summary = $('.dl-summary', dl.dlg);
    var d = $('.dl-thumb__paper > .cv-doc', dl.dlg);
    var out = $('.dl-pages', dl.dlg);
    if (!summary || !d || !out || summary.hasAttribute('data-pages')) return;
    out.textContent = plural(pagesFor(d), 'page', 'pages');
    getCVPdf().then(function (lib) {
      if (!lib || typeof lib.paginate !== 'function' || !d.isConnected || summary.hasAttribute('data-pages')) return;
      var r = lib.paginate(d, { paper: state.format.paper });
      if (r && r.pages > 0) {
        summary.setAttribute('data-pages', String(r.pages));
        var now = $('.dl-pages', dl.dlg);
        if (now) now.textContent = plural(r.pages, 'page', 'pages');
      }
    }).catch(function (e) { warn('page count', e); });
  }

  var GET_LIST = '<ul class="check-list dl-get" role="list">' +
    '<li>Print-ready PDF in A4 or US Letter</li>' +
    '<li>Every PDF includes real, selectable text that applicant tracking systems can read.</li>';

  function showDownload() {
    if (!dl.dlg || !dl.dlg.open) return;
    if (state.isDemo && !dl.demoOk) {
      setDlBody(
        '<div class="callout callout--warn dl-warn"><p class="callout__title">You’re downloading the sample CV — upload yours first?</p>' +
        '<p>The sample belongs to a fictional person, Lena Hoffmann. Upload your own CV and we’ll put it into this design for you to check.</p></div>' +
        '<div class="dl-actions"><button type="button" class="btn btn--primary btn--lg" data-dl="upload">' + icon('upload') + '<span>Upload my CV</span></button>' +
        '<button type="button" class="btn btn--ghost" data-dl="continue-demo">Download the sample anyway</button></div>',
        '[data-dl="upload"]');
      return;
    }
    if (isPaidForCurrent()) {
      setDlBody(summaryHTML() +
        '<div class="callout dl-paid"><p class="callout__title">' + icon('check') + ' You’ve paid for this CV</p><p>You can download it again as often as you like while this tab is open.</p></div>' +
        '<div class="dl-actions"><button type="button" class="btn btn--primary btn--lg btn--block" data-dl="again">' + icon('download') + '<span>Download again</span></button></div>' +
        '<p class="dl-status" role="status"></p>', '[data-dl="again"]');
      measureThumbPages();
      return;
    }
    setDlBody(summaryHTML() + '<div class="dl-price dl-price--loading"><p class="dl-price__amount">Checking the price…</p></div>' +
      '<div class="dl-actions"><button type="button" class="btn btn--primary btn--lg btn--block" disabled>' + icon('spinner', 'icon--spin') + '<span>Please wait</span></button></div>', null);
    measureThumbPages();
    loadCheckoutConfig().then(function (cfg) {
      if (!dl.dlg.open || dl.busy) return;
      dl.cfg = cfg;
      var summary = $('.dl-summary', dl.dlg);
      var keep = summary ? summary.outerHTML : summaryHTML();
      if (cfg.unavailable) {
        setDlBody(keep +
          '<div class="callout callout--warn dl-down"><p class="callout__title">' + esc(COPY.paymentsDown) + '</p><p>Your CV is safe in this tab. Nothing has been charged.</p></div>' +
          '<div class="dl-actions"><button type="button" class="btn btn--dark" data-dl="retry-config">Try again</button></div>', '[data-dl="retry-config"]');
        return;
      }
      var price = priceLabel(cfg);
      if (cfg.enabled) {
        setDlBody(keep +
          '<div class="dl-price"><p class="dl-price__amount">' + esc(price) + '</p><p class="dl-price__terms">one-time · final price</p></div>' +
          GET_LIST + '<li>No subscription, no account</li></ul>' +
          '<p class="dl-guarantee">' + icon('shield') + '<span><strong>14-day money-back guarantee.</strong> Not happy with your PDF? Email <a href="mailto:hello@yourcvy.com">hello@yourcvy.com</a> within 14 days of purchase and we’ll refund you in full.</span></p>' +
          '<div class="dl-actions"><button type="button" class="btn btn--primary btn--lg btn--block" data-dl="pay">' + icon('lock') + '<span>Pay ' + esc(price) + ' and download</span></button></div>' +
          '<p class="dl-legal">By paying you accept our <a href="/terms" target="_blank" rel="noopener">Terms<span class="sr-only"> (opens in a new tab)</span></a> and <a href="/privacy" target="_blank" rel="noopener">Privacy Policy<span class="sr-only"> (opens in a new tab)</span></a>. Secure payment by Stripe: card, plus the wallets Stripe offers.</p>' +
          '<p class="dl-status" role="status"></p>', '[data-dl="pay"]');
      } else {
        setDlBody(keep +
          '<div class="dl-price dl-price--free"><p class="dl-price__amount">Free</p><p class="dl-price__terms">Free during launch — normally ' + esc(price) + '</p></div>' +
          GET_LIST + '</ul>' +
          '<div class="dl-actions"><button type="button" class="btn btn--primary btn--lg btn--block" data-dl="free">' + icon('download') + '<span>Download PDF</span></button></div>' +
          '<p class="dl-status" role="status"></p>', '[data-dl="free"]');
      }
      measureThumbPages();
    });
  }

  function setBusy(btn, busy, label) {
    dl.busy = busy;
    if (!btn) return;
    if (busy) {
      btn._label = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = icon('spinner', 'icon--spin') + '<span>' + esc(label) + '</span>';
    } else if (btn._label) {
      btn.disabled = false;
      btn.innerHTML = btn._label;
    }
  }

  /** cv-pdf.js progress stages ('Preparing', 'Rendering page 2 of 3', 'Adding text', 'Saving')
   *  → short status lines for the download dialog. */
  function stageText(stage) {
    var s = String(stage || '');
    var m = /page\D*(\d+)(?:\D+(\d+))?/i.exec(s);
    if (/font/i.test(s)) return 'Loading fonts…';
    if (m) return 'Drawing page ' + m[1] + (m[2] ? ' of ' + m[2] : '') + '…';
    if (/text/i.test(s)) return 'Adding selectable text…';
    if (/sav(e|ing)|download|finish/i.test(s)) return 'Saving your PDF…';
    return 'Creating your PDF…';
  }

  /** Free mode, or a confirmed payment: build the PDF and download it. */
  function exportPdf(btn) {
    if (dl.busy) return Promise.resolve(false); // one export at a time (JS-29)
    flushContent();
    setBusy(btn, true, 'Creating your PDF…');
    dlStatus('Creating your PDF…');
    var name = state.cv && state.cv.name ? state.cv.name.trim() : '';
    var filename = pdfFileName(name);
    return getCVPdf().then(function (CVPdf) {
      if (!CVPdf || typeof CVPdf.exportPDF !== 'function') { var e = new Error('no exporter'); e.kind = 'load'; throw e; }
      return CVPdf.exportPDF({
        html: currentHtml(),
        paper: state.format.paper,
        filename: filename,
        meta: { title: docTitle(), author: name, lang: state.format.lang },
        onProgress: function (stage) { dlStatus(stageText(stage)); },
      });
    }).then(function (res) {
      setBusy(btn, false);
      unsaved = false;
      var pages = res && res.pages ? ' (' + plural(res.pages, 'page', 'pages') + ')' : '';
      dlStatus('Your PDF has downloaded: ' + filename + pages + '.');
      if (btn && btn.getAttribute('data-dl') === 'free') {
        btn.innerHTML = icon('download') + '<span>Download again</span>';
        btn._label = btn.innerHTML;
      }
      toast('Your PDF has downloaded: ' + filename, { type: 'success' });
      return true;
    }).catch(function (err) {
      warn('PDF export failed', err);
      setBusy(btn, false);
      // cv-pdf.js rejects with a CVPdfError whose message is written for users.
      var msg = err && err.name === 'CVPdfError' && typeof err.message === 'string' ? err.message
        : err && err.kind === 'load' ? COPY.pdfToolsFailed : COPY.pdfFailed;
      dlStatus(msg, true);
      return false;
    });
  }

  /** Paid mode: keep the draft, create a Stripe Checkout session, redirect. */
  function startCheckout(btn) {
    if (dl.busy) return Promise.resolve(false);
    flushContent();
    var saved = writeDraft();
    if (saved === 'failed') {
      dlStatus('This browser is blocking storage for this site, so your CV couldn’t be kept while you pay. Please allow site data for yourcvy.com, or use a normal (not private) window.', true);
      return Promise.resolve(false);
    }
    setBusy(btn, true, 'Opening secure payment…');
    dlStatus('Opening secure payment…');
    return requestJSON(API.checkout, {
      method: 'POST', timeout: 20000,
      body: { action: 'create', layout: layoutObj().name, palette: paletteObj().name },
    }).then(function (r) {
      var url = r.ok && typeof r.data.url === 'string' ? r.data.url : '';
      var target = null;
      try { target = url ? new URL(url, location.href) : null; } catch (e) { target = null; }
      if (!target || (target.protocol !== 'https:' && target.origin !== location.origin)) throw new Error('no url');
      leavingForCheckout = true; // the draft is saved: no "leave site?" prompt for this
      location.assign(target.href);
      return true;
    }).catch(function () {
      setBusy(btn, false);
      dlStatus(COPY.paymentsDown + ' Nothing has been charged.', true);
      return false;
    });
  }

  /** Stripe return: confirm the payment, then download straight away. */
  function verifyPayment(sessionId) {
    dl.busy = true;
    setDlBody('<div class="dl-verify"><p class="dl-verify__msg">' + icon('spinner', 'icon--spin') + '<span>Confirming your payment…</span></p></div><p class="dl-status" role="status"></p>', null);
    dlStatus('Confirming your payment…');
    return requestJSON(API.checkout, { method: 'POST', timeout: 20000, body: { action: 'verify', sessionId: sessionId } }).then(function (r) {
      dl.busy = false;
      if (r.ok && r.data.paid === true) {
        markPaid(sessionId);
        if (!state.cv) {
          setDlBody('<div class="callout dl-paid"><p class="callout__title">' + icon('check') + ' Payment confirmed</p>' +
            '<p>We couldn’t find your CV in this tab any more. Upload it again and you can download it without paying again while this tab is open.</p></div>' +
            '<div class="dl-actions"><button type="button" class="btn btn--primary btn--lg" data-dl="upload">' + icon('upload') + '<span>Upload my CV</span></button></div>', '[data-dl="upload"]');
          return true;
        }
        setDlBody(summaryHTML() +
          '<div class="callout dl-paid"><p class="callout__title">' + icon('check') + ' Payment confirmed — your download has started.</p>' +
          '<p>You can download this CV again while this tab is open.</p></div>' +
          '<div class="dl-actions"><button type="button" class="btn btn--primary btn--lg btn--block" data-dl="again">' + icon('download') + '<span>Download again</span></button></div>' +
          '<p class="dl-status" role="status"></p>', '[data-dl="again"]');
        measureThumbPages();
        announce('Payment confirmed — your download has started.');
        exportPdf($('[data-dl="again"]', dl.dlg));
        return true;
      }
      if (r.ok && r.data.paid === false) {
        setDlBody('<div class="callout callout--warn"><p class="callout__title">We couldn’t confirm your payment yet.</p>' +
          '<p>If you completed the payment, wait a moment and check again. If you were charged and this keeps happening, email <a href="mailto:hello@yourcvy.com">hello@yourcvy.com</a> and we’ll sort it out.</p></div>' +
          '<div class="dl-actions"><button type="button" class="btn btn--dark" data-dl="verify">Check again</button></div><p class="dl-status" role="status"></p>', '[data-dl="verify"]');
        announce('We couldn’t confirm your payment yet. If you completed it, wait a moment and check again.', true);
        return false;
      }
      throw new Error('verify failed');
    }).catch(function () {
      dl.busy = false;
      setDlBody('<div class="callout callout--warn"><p class="callout__title">We couldn’t reach the payment provider to confirm your payment.</p>' +
        '<p>Your CV is safe in this tab. Please check again in a moment.</p></div>' +
        '<div class="dl-actions"><button type="button" class="btn btn--dark" data-dl="verify">Check again</button></div><p class="dl-status" role="status"></p>', '[data-dl="verify"]');
      announce('We couldn’t reach the payment provider to confirm your payment. Your CV is safe in this tab.', true);
      return false;
    });
  }

  /** Make sure typed-but-not-committed text (tag inputs) and pending renders are in. */
  function flushContent() {
    if (ws.built) {
      $$('.ws-tags__input', ws.el).forEach(function (input) {
        if (input.value.trim()) commitTagInput(input, input.closest('[data-tags]').getAttribute('data-tags'));
      });
    }
    renderSoon.flush();
    saveDraftSoon.flush();
  }

  /* ==========================================================================
     14. Coach glue (coach.js owns the chat itself)
     ========================================================================== */

  function coach() { return window.Coach && typeof window.Coach.mount === 'function' ? window.Coach : null; }

  function mountCoach(inWorkspace) {
    var C = coach();
    if (!C) return;
    try {
      if (inWorkspace && ws.coachHost) C.mount(ws.coachHost);
      else {
        var launcher = doc.getElementById('coachLauncher');
        if (launcher) C.mount(launcher);
      }
    } catch (e) { warn('coach mount failed', e); }
  }

  function updateCoachContext() {
    var C = coach();
    if (!C || typeof C.setContext !== 'function') return;
    try {
      C.setContext({
        cv: state.cv ? clone(state.cv) : null,
        layoutName: layoutObj().name,
        paletteName: paletteObj().name,
        isDemo: !state.cv || state.isDemo,
      });
    } catch (e) { warn('coach context failed', e); }
  }

  /* ==========================================================================
     15. Landing-page hooks
     ========================================================================== */

  function loadDemo() {
    state.cv = demoCv();
    state.cvId = newId();
    state.isDemo = true;
    state.edited = false;
    state.title = '';
    state.hidden = {};
    state.format.lang = 'en';
    changed('replace');
  }

  /** "Try it with a sample CV": never silently replaces the user's own CV (JS-25). */
  function openSample(opener) {
    if (state.cv && !state.isDemo) {
      return ask({
        title: 'Show the sample CV?',
        body: 'Your own CV is open in this tab. The sample would replace it here. You can undo this straight afterwards.',
        ok: 'Show the sample', cancel: 'Keep my CV', opener: opener,
      }).then(function (yes) {
        var prev = yes ? snapshot() : null;
        if (yes) { loadDemo(); writeDraft(); }
        openWorkspace({ tab: isDesktop() ? 'design' : 'preview', opener: opener });
        if (prev) {
          offerUndo({
            untilEdit: true, toast: { message: 'The sample CV replaced yours.', type: 'info' }, done: 'Your CV is back.',
            run: function () { restoreSnapshot(prev); changed('replace'); writeDraft(); toast('Your CV is back.', { type: 'success' }); },
          });
        }
        return true;
      });
    }
    if (!state.cv || !state.isDemo) loadDemo();
    openWorkspace({ tab: isDesktop() ? 'design' : 'preview', opener: opener });
    return Promise.resolve(true);
  }

  /** Select a layout (and optionally a palette) as a link or card asks for it. A
   *  palette that is just the layout's default doesn't count as the user's choice, so
   *  later layout switches still follow each layout's default colours. */
  function presetDesign(id, paletteId) {
    var L = CV.layout(id);
    if (!L) return false;
    state.layoutId = L.id;
    if (paletteId && CV.palette(paletteId)) {
      state.paletteId = paletteId;
      state.paletteChosen = state.paletteChosen || paletteId !== L.defaultPalette;
    } else if (!state.paletteChosen) state.paletteId = L.defaultPalette;
    return true;
  }

  function useLayout(id, paletteId, opener) {
    if (!presetDesign(id, paletteId)) return false;
    if (!state.cv) loadDemo();
    changed('design');
    openWorkspace({ tab: isDesktop() ? 'design' : 'preview', opener: opener });
    return true;
  }

  function onActionClick(e) {
    if (e.defaultPrevented || e.button > 0) return;
    var el = e.target.closest && e.target.closest('[data-action]');
    if (!el || el.closest('.cv-doc')) return;
    // Let modified clicks on real links open a new tab as usual.
    if (el.tagName === 'A' && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return;
    var action = el.getAttribute('data-action');
    if (action === 'upload') { e.preventDefault(); openFilePicker(); }
    else if (action === 'sample') { e.preventDefault(); openSample(el); }
    else if (action === 'open-workspace') { e.preventDefault(); openWorkspace({ opener: el }); }
    else if (action === 'use-layout') {
      e.preventDefault();
      if (!useLayout(el.getAttribute('data-layout'), el.getAttribute('data-palette'), el)) openWorkspace({ opener: el });
    }
  }

  /* ---- Template filter chips on #templates ---- */

  function chipCriteria(chip) {
    var c = {};
    var f = chip.getAttribute('data-filter');
    if (chip.hasAttribute('data-group')) c.group = chip.getAttribute('data-group');
    if (chip.hasAttribute('data-photo')) c.photo = chip.getAttribute('data-photo');
    if (chip.hasAttribute('data-tier')) c.tier = chip.getAttribute('data-tier');
    if (f && f !== 'all') {
      var m = /^tier-?(\d)$/.exec(f);
      if (f === 'photo') c.photo = 'true';
      else if (m) c.tier = m[1];
      else if (f === 'ats') c.tier = '1';
      else c.group = f;
    }
    return c;
  }

  function itemMeta(item) {
    var inner = item.querySelector('[data-layout]');
    var id = item.getAttribute('data-layout') || (inner ? inner.getAttribute('data-layout') : '');
    var L = CV.layout(id) || {};
    return {
      group: item.getAttribute('data-group') || L.group || '',
      photo: item.getAttribute('data-photo') || (L.photo != null ? String(L.photo) : ''),
      tier: item.getAttribute('data-tier') || (L.atsTier != null ? String(L.atsTier) : ''),
    };
  }

  function onFilterClick(e) {
    var chip = e.target.closest && e.target.closest('#templates button[aria-pressed]');
    if (!chip) return;
    var group = chip.closest('.filter-chips, [role="group"]');
    if (!group) return;
    $$('button[aria-pressed]', group).forEach(function (c) { c.setAttribute('aria-pressed', String(c === chip)); });
    var crit = chipCriteria(chip);
    var section = doc.getElementById('templates');
    var items = $$('[data-group]', section).filter(function (x) { return !x.matches('button'); });
    if (!items.length) items = $$('li', section).filter(function (li) { return li.querySelector('[data-layout]'); });
    var shown = 0;
    items.forEach(function (item) {
      var meta = itemMeta(item);
      var ok = Object.keys(crit).every(function (k) { return meta[k] === crit[k]; });
      item.hidden = !ok;
      if (ok) shown++;
    });
    var label = chip.childNodes[0] && chip.childNodes[0].nodeType === 3 ? chip.childNodes[0].textContent.trim() : chip.textContent.trim();
    var msg = (shown === items.length ? 'Showing all ' : 'Showing ') + plural(shown, 'layout', 'layouts') + (shown === items.length ? '' : ': ' + label);
    var status = doc.getElementById('templateFilterStatus');
    if (status) status.textContent = msg;
    else announce(msg);
  }

  /* ---- Resume banner ---- */

  function showResumeBanner() {
    var b = doc.getElementById('resumeBanner');
    if (!b || !state.cv || state.isDemo) return;
    var name = state.cv.name ? state.cv.name.trim() : '';
    b.innerHTML =
      '<div class="container resume-banner__inner">' +
        '<p class="resume-banner__text">' + icon('file') + '<span><strong>Continue editing your CV</strong> ' +
        '<span class="resume-banner__meta">' + esc(name ? '“' + docTitle() + '” is still open in this tab.' : 'Your draft is still open in this tab.') + '</span></span></p>' +
        '<div class="resume-banner__actions">' +
          '<button type="button" class="btn btn--primary btn--sm" data-action="open-workspace">Continue editing</button>' +
          '<button type="button" class="btn btn--link resume-banner__discard" data-resume="discard">Start again</button>' +
        '</div>' +
      '</div>';
    b.hidden = false;
    var discard = b.querySelector('[data-resume="discard"]');
    discard.addEventListener('click', function () {
      ask({ title: 'Start again?', body: 'This removes your CV from this tab. You can upload it again at any time.', ok: 'Remove my draft', cancel: 'Keep it', opener: discard })
        .then(function (yes) {
          if (!yes) return;
          clearDraft();
          clearUndo();
          state.cv = null;
          state.cvId = '';
          state.isDemo = false;
          state.edited = false;
          state.title = '';
          state.hidden = {};
          aiSuggest.reset();
          unsaved = false;
          // The coach must forget the CV and the conversation about it too.
          updateCoachContext();
          var C = coach();
          if (C && typeof C.reset === 'function') { try { C.reset(); } catch (e) { warn('coach reset failed', e); } }
          hideResumeBanner();
          toast('Your draft has been removed from this tab.');
          focusEl($('main [data-action="upload"]'));
        });
    });
  }

  function hideResumeBanner() {
    var b = doc.getElementById('resumeBanner');
    if (b) { b.hidden = true; b.innerHTML = ''; }
  }

  /* ==========================================================================
     16. Deep links, Stripe return, start-up
     ========================================================================== */

  function cleanUrl(keys, dropHash) {
    try {
      var u = new URL(location.href);
      var changedUrl = false;
      keys.forEach(function (k) { if (u.searchParams.has(k)) { u.searchParams.delete(k); changedUrl = true; } });
      if (dropHash && u.hash) { u.hash = ''; changedUrl = true; }
      if (changedUrl) history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) { /* file:// or sandboxed */ }
  }

  function initFromUrl() {
    var p;
    try { p = new URLSearchParams(location.search); } catch (e) { p = null; }
    var draft = readDraft();
    if (draft) applyDraft(draft);
    if (draft && draft.photoDropped) photoDropWarned = true;
    if (!p) { if (draft && !draft.isDemo) showResumeBanner(); return; }

    var checkout = p.get('checkout');
    if (checkout === 'success' || checkout === 'cancelled') {
      var sid = p.get('session_id') || '';
      cleanUrl(['checkout', 'session_id', 'layout', 'palette', 'sample'], true);
      if (checkout === 'cancelled') {
        if (state.cv) openWorkspace({ tab: 'design' });
        toast(state.cv ? 'Payment cancelled — nothing was charged. Your CV is still here.' : 'Payment cancelled — nothing was charged.', { type: 'info' });
        return;
      }
      if (!SESSION_RX.test(sid)) {
        if (state.cv) openWorkspace({ tab: 'design' });
        toast('We couldn’t find your payment reference. If you were charged, email hello@yourcvy.com and we’ll sort it out.', { type: 'error' });
        return;
      }
      if (state.cv) openWorkspace({ tab: 'design' });
      if (draft && draft.photoDropped) toast('Your photo was too large to keep during payment. Please add it again in Content › Photo.', { type: 'warn' });
      openDownload({ mode: 'verify', sessionId: sid });
      return;
    }

    var lay = p.get('layout'), pal = p.get('palette');
    if (lay && CV.layout(lay)) {
      presetDesign(lay, pal);
    } else if (pal && CV.palette(pal)) {
      state.paletteId = pal;
      state.paletteChosen = true;
    }
    var sample = p.get('sample') === '1';
    cleanUrl(['layout', 'palette', 'sample']);

    if (sample) {
      // A real draft is never replaced by a link: show it in the requested design instead.
      if (!state.cv || state.isDemo) loadDemo();
      openWorkspace({ tab: isDesktop() ? 'design' : 'preview' });
      return;
    }
    if (history.state && history.state.ycws && state.cv) { // reload while the editor was open
      openWorkspace({ noHistory: true });
      ws.historyPushed = true;
      return;
    }
    if (state.cv && !state.isDemo) showResumeBanner();
    focusUploadFromHash();
  }

  /** /#upload: move keyboard focus to the upload button of the hero card. The browser's
   *  own scroll to the fragment happens after DOMContentLoaded and resets focus, so wait
   *  for the load event (and the turn after it). */
  function focusUploadFromHash() {
    if (location.hash !== '#upload') return;
    function go() {
      setTimeout(function () {
        var btn = $('#upload [data-action="upload"]');
        if (!btn || ws.open || topModal()) return;
        try { btn.focus({ preventScroll: true }); } catch (e) { btn.focus(); }
      }, 0);
    }
    if (doc.readyState === 'complete') go();
    else window.addEventListener('load', go, { once: true });
  }

  function init() {
    ensureChrome();
    fileInput();
    doc.addEventListener('click', onActionClick);
    doc.addEventListener('click', onFilterClick);
    initDragAndDrop();
    window.addEventListener('popstate', onPopState);
    window.addEventListener('hashchange', focusUploadFromHash); // same-page links to /#upload
    // Leaving or hiding the page: commit text typed into a tag box but not added yet, then
    // save (pagehide is not always fired on mobile, visibilitychange is).
    window.addEventListener('pagehide', function () { flushContent(); });
    doc.addEventListener('visibilitychange', function () { if (doc.visibilityState === 'hidden') flushContent(); });
    // Closing the tab loses the draft (it lives in sessionStorage), so ask first — but only
    // while the user's own, edited CV is open and hasn't been downloaded or saved as a file
    // since the last change, and never for the redirect to Stripe.
    window.addEventListener('beforeunload', function (e) {
      if (leavingForCheckout || !ws.open || !state.cv || state.isDemo || !state.edited || !unsaved) return;
      flushContent();
      e.preventDefault();
      e.returnValue = '';
    });
    mountCoach(false);
    root.classList.add('app-ready');
    initFromUrl();
    updateCoachContext();
    // Warm the reader on intent (hover/focus on an upload control), not on page load.
    var warmed = false;
    function warm(e) {
      if (warmed || !e.target.closest || !e.target.closest('[data-action="upload"], [data-dropzone]')) return;
      warmed = true;
      getCVParse().catch(function () { warmed = false; });
    }
    doc.addEventListener('pointerover', warm, { passive: true });
    doc.addEventListener('focusin', warm);
  }

  /* ==========================================================================
     17. Test hook — window.YourCVyApp
     For the dev harness and automated checks only (_dev/app-harness.html).
     Not a public API: it may change without notice.
     ========================================================================== */

  window.YourCVyApp = Object.freeze({
    /** Run the upload pipeline on a File. Resolves true/false. */
    handleFile: handleFile,
    /** Open the workspace ({tab, opener}). */
    openWorkspace: openWorkspace,
    closeWorkspace: function () { return closeWorkspace(); },
    /** A deep copy of the state. */
    getState: function () {
      return clone({ cv: state.cv, cvId: state.cvId, layoutId: state.layoutId, paletteId: state.paletteId, paletteChosen: state.paletteChosen,
        format: state.format, isDemo: state.isDemo, edited: state.edited, title: state.title, hidden: state.hidden,
        view: ws.view, workspaceOpen: ws.open, pages: preview.pages, scale: preview.scale, canUndo: !!pendingUndo, unsaved: unsaved });
    },
    /** Merge a validated patch into the state ({cv, layoutId, paletteId, format, isDemo, title, hidden}). */
    setState: function (patch) {
      var pt = patch || {};
      var replace = false;
      if (pt.cv === null) { state.cv = null; state.cvId = ''; state.isDemo = false; state.title = ''; return true; }
      if (pt.cv) { state.cv = CV.normalize(pt.cv); state.cvId = newId(); state.edited = false; replace = true; }
      if (pt.hidden) state.hidden = validHidden(pt.hidden);
      if (typeof pt.isDemo === 'boolean') state.isDemo = pt.isDemo;
      if (pt.layoutId && CV.layout(pt.layoutId)) state.layoutId = pt.layoutId;
      if (pt.paletteId && CV.palette(pt.paletteId)) { state.paletteId = pt.paletteId; state.paletteChosen = true; }
      if (pt.format) state.format = validFormat(Object.assign({}, state.format, pt.format));
      if (typeof pt.title === 'string') state.title = pt.title.slice(0, 120);
      changed(replace ? 'replace' : 'design');
      return true;
    },
    selectTab: selectTab,
    openDownload: function () { return openDownload({}); },
    flush: function () { flushContent(); renderPreview(); writeDraft(); },
    /** Run the pending one-step undo (as Ctrl+Z does). */
    undo: runUndo,
    fitToOnePage: fitToOnePage,
    saveDraftFile: saveDraftFile,
    openDraftFile: openDraftFile,
    _internals: {
      mergeCv: mergeCv, pdfFileName: pdfFileName, validateFile: validateFile, loadScript: loadScript, VENDOR: VENDOR, nextFrame: nextFrame, stageText: stageText,
      resetCheckoutConfig: function () { cfgPromise = null; cfgAt = 0; },
      isPaidForCurrent: isPaidForCurrent, cleanSuggestion: aiSuggest.clean, promptFor: aiSuggest.promptFor,
      PRESET_TITLES: PRESET_TITLES, contentBottom: contentBottom, editFromPreview: editFromPreview, canFitOne: canFitOne,
    },
  });

  onReady(function () {
    try { init(); } catch (e) { warn('init failed', e); }
  });
})();
