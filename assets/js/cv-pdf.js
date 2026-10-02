/*!
 * YourCVy · cv-pdf.js
 * The PDF export engine. Lazy-loaded by app.js the first time someone downloads.
 *
 * Contract (see _audit/SPEC.md §4.3):
 *   CVPdf.exportPDF({ html, paper:'A4'|'Letter', filename, meta:{title,author,lang,subject,keywords}, onProgress })
 *     -> Promise<{ pages, bytes }>          triggers the browser download (jsPDF.save)
 *   CVPdf.buildPDF(sameArgs)
 *     -> Promise<{ blob, pages, text }>     no download; `text` is the text layer that was written
 *   CVPdf.paginate(rootEl, { paper, finalPad }) optional: the same smart page breaks on any live
 *                                           .cv-doc (mutates it; returns { pages, … })
 *   CVPdf.textCoverage(text)                optional: how much of a text the selectable text layer
 *                                           can hold ({ letters, kept, share }), e.g. to warn first
 *   CVPdf.configure({ vendor, fontsCss })   optional: other library URLs or fonts stylesheet
 *
 * Pipeline
 *   1. Load html2canvas 1.4.1 + jsPDF 4.2.1, self-hosted in /assets/vendor/ (SPEC §9: the CSP is
 *      script-src 'self'), with SRI, once, reused if already on the page.
 *   2. Render the CV (one .cv-doc root from CV.render, at the exact paper width) in a hidden,
 *      same-origin <iframe srcdoc> that links /assets/css/fonts.css and nothing else of the site.
 *      The markup is parsed inertly (DOMParser) and stripped of anything active or anything that
 *      would fetch a resource first. SVG data images without an intrinsic size (the demo avatar)
 *      get one from their viewBox, so html2canvas draws them "cover" like the browser does.
 *   3. Wait for every font face the CV really uses (family × weight × style × unicode subset),
 *      in the iframe, in html2canvas' clone and in the host page (html2canvas draws on a canvas
 *      that belongs to the host document and measures baselines there). A face that fails or is
 *      still loading after CFG.fontTimeoutMs rejects the export: pages laid out with a fallback
 *      font and drawn with the real one would cut lines at the page edges.
 *   4. Smart page breaks: any line, keep-block (.cv-keep), card or image that would be cut by a
 *      page edge - or that sits in the bottom/top safety margin of a page edge - is pushed to the
 *      next page with extra top margin. Each column flows on its own. Long paragraphs are split
 *      between lines (at least 2 lines on each side), and so is a long paragraph inside a
 *      keep-block that would otherwise leave a large blank area; a card drawn in two halves gets
 *      rounded corners and padding at the cut. Thin decoration after the last line of text (a
 *      footer rule) never forces an extra page. The root then gets a whole number of pages as its
 *      height, so backgrounds and full-height sidebars fill every page.
 *   5. html2canvas at scale 2, one capture per page, JPEG quality 0.88 (0.8 for a page that
 *      would exceed ~560 KB), one image per PDF page.
 *      Three fixes make the raster match the browser's own rendering (applied to html2canvas'
 *      private clone only): text baselines (html2canvas draws text ~1 px low), list markers
 *      (drawn where and as large as Chrome draws them, instead of a "•" glyph) and photos
 *      (html2canvas draws a background image at 96 dpi; the photo is drawn at the capture scale).
 *   6. Invisible text layer (rendering mode 3) over every visible text line: word positions come
 *      from DOM Ranges, words are grouped into lines in DOM order (= reading order, column by
 *      column), every line is written at its measured baseline, font size and width (horizontal
 *      scaling; no character spacing, which parsers read as word gaps), in WinAnsi-safe text
 *      (characters Helvetica's encoding cannot hold are transliterated, never mojibake).
 *   7. Link annotations over every mailto:/https: link, metadata (title, author, subject,
 *      keywords, creator), document language and DisplayDocTitle.
 *
 * Errors always reject with a CVPdfError whose `message` can be shown to the user as is
 * (`code` and `cause` are for logging). The iframe is always removed.
 *
 * Known limitations
 *   - Text layer: Latin scripts, Greek and Cyrillic are kept or transliterated into Helvetica's
 *     WinAnsi encoding (ł → l, Αθηνά → Athina, Пётр → Pyotr). Arabic, Hebrew, Chinese/Japanese/
 *     Korean, Indic and other scripts are OMITTED from the selectable text (they stay visible in
 *     the page image). Emoji are dropped. CVPdf.textCoverage() measures this before an export.
 *   - JPEG pages: browsers encode JPEG below quality 1.0 with 4:2:0 chroma subsampling, so small,
 *     highly saturated accent text (neon green, gold on navy) looks slightly duller than on
 *     screen. Quality 1.0 would cost ~1 MB per page; flat colour areas are unaffected.
 *   - The last page may end a line close to the paper edge (non-final pages keep CFG.bottomPad
 *     free). paginate's `finalPad` option (CFG.finalPad, off by default) keeps a printer-safe
 *     margin there too, at the cost of an occasional extra page.
 *   - Every page is a separate html2canvas capture of the whole CV, so time per page grows with
 *     length (~0.3 s/page for 1–3 pages, ~1 s/page beyond 20 pages).
 *
 * Classic script, UMD-style like cv-core.js: window.CVPdf in the browser, module.exports in Node
 * (Node only gets the pure helpers - see CVPdf._internals - which the unit tests use).
 */
(function (root) {
  'use strict';

  /* ==========================================================================
     1. Configuration
     ========================================================================== */

  const VERSION = '2.2.0';

  /** Third-party libraries: byte-identical, self-hosted copies of the exact versions (SPEC §9),
   *  same-origin so they load under the production CSP (script-src 'self'), still with SRI.
   *  configure({ vendor }) can swap the URLs. */
  const VENDOR = {
    html2canvas: {
      src: '/assets/vendor/html2canvas-1.4.1/html2canvas.min.js',
      integrity: 'sha512-BNaRQnYJYiPSqHHDb58B0yaPfCu+Wgds8Gp/gU33kqBtgNS4tSPHuGibyoeqMV/TJlSKda6FXzoEyYGjTe+vXA==',
    },
    jspdf: {
      src: '/assets/vendor/jspdf-4.2.1/jspdf.umd.min.js',
      integrity: 'sha512-plOdviVmws4Y3JAvbnpfKb2hVxKM1lCwsi3vmElYRj+tiDLffZ4FVUj5a8vyKJ9pIgl8JCAHEJ4D1iUKBecswg==',
    },
  };

  /** Same values as CV.PAPER (cv-core.js); used when cv-core is not on the page. */
  const PAPER = {
    A4: { w: 794, h: 1123, mmW: 210, mmH: 297 },
    Letter: { w: 816, h: 1056, mmW: 215.9, mmH: 279.4 },
  };

  const CFG = {
    scale: 2,              // html2canvas resolution (2 = 192 dpi on paper)
    jpegQuality: 0.88,
    maxPageBytes: 560 * 1024, // a denser page is re-encoded at jpegFallbackQuality
    jpegFallbackQuality: 0.8,
    topPad: 40,            // CSS px of breathing room at the top of continuation pages
    bottomPad: 36,         // CSS px kept free above a page edge when content flows on
    finalPad: 0,           // CSS px kept free above the LAST page's edge (0 = off; ~16 = printer-safe)
    maxKeep: 0.4,          // keep-blocks / cards up to 40 % of a page move as a whole…
    maxBlank: 0.12,        // …unless that would leave more than 12 % of a page blank: then a long
                           // paragraph inside the block is split instead
    minLines: 2,           // orphans / widows when a paragraph is split
    maxTrailingDeco: 12,   // CSS px: painted boxes after the last text this thin are decoration
    maxPages: 40,
    minWidth: 100,         // CSS px: narrower / wider roots are not a CV page
    maxWidth: 3000,
    settleMs: 60,          // short settle after fonts (rAF does not fire in hidden pages)
    fontTimeoutMs: 20000,  // the user is waiting: a clear failure beats a PDF with fallback fonts
    scriptTimeoutMs: 30000,
    frameTimeoutMs: 15000,
  };

  /** Shown to the user as is (UK English, plain, actionable). */
  const MESSAGES = {
    input: 'There is no CV to export yet. Add your details and try again.',
    load: 'We couldn’t load the PDF tools. Please check your internet connection and try again.',
    fonts: 'We couldn’t load the fonts for your PDF. Please check your connection and try again.',
    render: 'We couldn’t create your PDF. Please try again. If it keeps happening, try another browser.',
    memory: 'Your browser ran out of memory while creating the PDF. Close other tabs and try again.',
    blocked: 'Your browser blocked part of the PDF export. Please try again or use another browser.',
    tooLong: 'Your CV is too long to export as one PDF (more than ' + CFG.maxPages + ' pages). Please shorten it.',
    save: 'Your PDF was created, but the download didn’t start. Please try again.',
  };

  let fontsCssOverride = '';

  /* ==========================================================================
     2. Pure helpers (no DOM) - exported for the Node unit tests
     ========================================================================== */

  class CVPdfError extends Error {
    constructor(code, cause) {
      super(MESSAGES[code] || MESSAGES.render);
      this.name = 'CVPdfError';
      this.code = MESSAGES[code] ? code : 'render';
      if (cause !== undefined) this.cause = cause;
    }
  }

  /** Map any thrown value to a CVPdfError with a user-friendly message. */
  function toUserError(err, fallbackCode) {
    if (err instanceof CVPdfError) return err;
    const msg = String((err && (err.message || err.name)) || err || '');
    let code = fallbackCode || 'render';
    if (/out of memory|allocation|array length|too large|exceeds the maximum|maximum.*size/i.test(msg)) code = 'memory';
    else if (/taint|insecure|SecurityError|Content Security Policy|blocked/i.test(msg)) code = 'blocked';
    return new CVPdfError(code, err);
  }

  /* ── WinAnsi transliteration ─────────────────────────────────────────────
     The invisible text layer uses Helvetica, a PDF core font: nothing to embed,
     tiny files, every reader has it. Its WinAnsi encoding holds ASCII, Latin-1
     and 27 extra characters (€ – — ‘ ’ “ ” • … Œ œ Š š Ž ž Ÿ ƒ ˆ ˜ ‰ † ‡ ‚ „ ‹ › ™).
     Anything else would come out of jsPDF as mojibake, so it is transliterated:
     Polish ł → l, Greek → Latin (ELOT 743, simplified), Cyrillic → Latin, other
     accents stripped (NFKD), typographic symbols mapped, the rest dropped - which
     means Arabic, Hebrew, CJK, Indic and other scripts are NOT in the text layer
     (see textCoverage below). */

  const WIN_EXTRA = new Set([0x20AC, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160,
    0x2039, 0x0152, 0x017D, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161,
    0x203A, 0x0153, 0x017E, 0x0178]);

  /** true if Helvetica/WinAnsiEncoding can hold this code point (NBSP and soft hyphen excluded on purpose). */
  function isWinAnsi(cp) {
    return (cp >= 0x20 && cp <= 0x7E) || (cp >= 0xA1 && cp <= 0xFF && cp !== 0xAD) || WIN_EXTRA.has(cp);
  }

  // Lower-case letters → Latin. Upper case is derived (Ж → Zh, or ZH inside an upper-case word).
  const LETTERS = {
    // Latin letters NFKD cannot simplify
    'ł': 'l', 'đ': 'd', 'ħ': 'h', 'ı': 'i', 'ŀ': 'l', 'ŧ': 't', 'ĸ': 'k', 'ŋ': 'ng', 'ſ': 's', 'ƀ': 'b',
    'ɓ': 'b', 'ƈ': 'c', 'ɗ': 'd', 'ǥ': 'g', 'ɨ': 'i', 'ƙ': 'k', 'ƚ': 'l', 'ɲ': 'n', 'ɵ': 'o', 'ʉ': 'u',
    'ƶ': 'z', 'ȥ': 'z', 'ə': 'e', 'ǝ': 'e', 'ɛ': 'e', 'ɔ': 'o', 'ʒ': 'zh', 'ŉ': '’n',
    // Greek
    'α': 'a', 'β': 'v', 'γ': 'g', 'δ': 'd', 'ε': 'e', 'ζ': 'z', 'η': 'i', 'θ': 'th', 'ι': 'i', 'κ': 'k',
    'λ': 'l', 'μ': 'm', 'ν': 'n', 'ξ': 'x', 'ο': 'o', 'π': 'p', 'ρ': 'r', 'σ': 's', 'ς': 's', 'τ': 't',
    'υ': 'y', 'φ': 'f', 'χ': 'ch', 'ψ': 'ps', 'ω': 'o', 'ϐ': 'v', 'ϑ': 'th', 'ϕ': 'f', 'ϖ': 'p', 'ϲ': 's',
    // Cyrillic (Russian, Ukrainian, Belarusian, Serbian, Macedonian, Bulgarian)
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'yo', 'ж': 'zh', 'з': 'z', 'и': 'i',
    'й': 'y', 'к': 'k', 'л': 'l', 'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't',
    'у': 'u', 'ф': 'f', 'х': 'kh', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'shch', 'ъ': '', 'ы': 'y', 'ь': '',
    'э': 'e', 'ю': 'yu', 'я': 'ya', 'є': 'ye', 'і': 'i', 'ї': 'yi', 'ґ': 'g', 'ў': 'u', 'ђ': 'dj', 'ј': 'j',
    'љ': 'lj', 'њ': 'nj', 'ћ': 'c', 'џ': 'dz', 'ѓ': 'gj', 'ќ': 'kj', 'ѕ': 'dz',
  };
  // Greek vowel/consonant pairs that read as one sound (on base letters, accents ignored).
  const GREEK_PAIRS = { 'ου': 'ou', 'αυ': 'av', 'ευ': 'ev', 'ηυ': 'iv', 'γγ': 'ng' };

  // Exact characters → replacement (symbols, punctuation, currencies).
  const SYMBOLS = {
    'ẞ': 'SS', '‐': '-', '‑': '-', '‒': '-', '―': '—', '−': '-', '⁃': '-',
    '⸺': '—', '⸻': '—', '‧': '·', '∙': '·', '′': "'", '″': '"',
    '‛': '’', '‟': '”', 'ʼ': '’', 'ʻ': '‘', 'ʹ': "'", 'ʺ': '"',
    'ˈ': "'", 'ː': ':', '⁄': '/', '∕': '/', '‖': '||', '‗': '_',
    '●': '•', '▪': '•', '▫': '•', '■': '•', '□': '•', '◦': '•',
    '‣': '•', '⦁': '•', '◆': '•', '◇': '•', '▸': '•', '▹': '•',
    '►': '•', '▶': '•', '➤': '•', '➔': '•', '○': '•', '∙∙': '',
    '→': '->', '⟶': '->', '⇒': '=>', '←': '<-', '↔': '<->', '↑': '^', '↓': 'v',
    '✓': '', '✔': '', '✅': '', '✗': 'x', '✘': 'x', '★': '*', '☆': '*',
    '≤': '<=', '≥': '>=', '≠': '!=', '≈': '~', '∼': '~', '№': 'No.', '℃': '°C',
    '℉': '°F', '℅': 'c/o', '℗': '(P)', '℠': 'SM', '∞': 'infinity',
    '₹': 'INR', '₽': 'RUB', '₺': 'TRY', '₴': 'UAH', '₩': 'KRW', '₪': 'ILS',
    '₫': 'VND', '₱': 'PHP', '₦': 'NGN', '₿': 'BTC', '₸': 'KZT', '₼': 'AZN',
    '₾': 'GEL', '₡': 'CRC', '₲': 'PYG', '₵': 'GHS', '฿': 'THB', '₨': 'Rs',
  };
  const SPACE_RX = /[\s\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/u;
  const DROP_RX = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u0000-\u001F\u007F-\u009F]/u;
  const MARK_RX = /\p{M}/u;

  /** Greek base letter (accents removed, lower case) or ''. */
  function greekBase(ch) {
    if (!ch) return '';
    let b = ch;
    try { b = ch.normalize('NFD')[0]; } catch (e) { /* keep */ }
    b = b.toLowerCase();
    return b >= 'α' && b <= 'ω' ? b : '';
  }
  const isUpper = function (ch) { return !!ch && ch !== ch.toLowerCase() && ch === ch.toUpperCase(); };
  /** Case for a multi-letter replacement: "Zh" before lower case, "ZH" inside an upper-case word. */
  function caseLike(out, ch, next) {
    if (!out || !isUpper(ch)) return out;
    if (out.length > 1 && isUpper(next)) return out.toUpperCase();
    return out.charAt(0).toUpperCase() + out.slice(1);
  }
  function mapLetter(ch, next) {
    const lower = ch.toLowerCase();
    if (lower.length === 1 && Object.prototype.hasOwnProperty.call(LETTERS, lower)) return caseLike(LETTERS[lower], ch, next);
    if (Object.prototype.hasOwnProperty.call(SYMBOLS, ch)) return SYMBOLS[ch];
    return null;
  }

  /**
   * Make a string safe for Helvetica/WinAnsiEncoding. Pure, never throws.
   * Keeps everything WinAnsi can show (é ü ß ø æ œ € – — “ ” …), transliterates
   * the rest, normalises every kind of space to " " and drops invisible controls.
   */
  function toWinAnsi(input) {
    let s;
    try { s = String(input == null ? '' : input); } catch (e) { return ''; }
    try { s = s.normalize('NFC'); } catch (e) { /* keep */ }
    const chars = Array.from(s);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      const cp = ch.codePointAt(0);
      if (isWinAnsi(cp)) { out += ch; continue; }
      if (SPACE_RX.test(ch)) { out += ' '; continue; }
      if (DROP_RX.test(ch)) continue;
      const next = chars[i + 1];
      // Greek digraphs (ου → ou …), unless the second vowel carries a diaeresis (ϋ = separate vowel).
      const b1 = greekBase(ch);
      if (b1 && next) {
        const pair = GREEK_PAIRS[b1 + greekBase(next)];
        let nfd = next;
        try { nfd = next.normalize('NFD'); } catch (e) { /* keep */ }
        if (pair && nfd.indexOf('\u0308') === -1) {
          out += isUpper(ch) ? (isUpper(next) ? pair.toUpperCase() : pair.charAt(0).toUpperCase() + pair.slice(1)) : pair;
          i++;
          continue;
        }
      }
      const direct = mapLetter(ch, next);
      if (direct !== null) { out += direct; continue; }
      // Decompose (é → e + ´, ﬁ → fi, ① → 1) and keep what survives.
      let parts = '';
      try { parts = ch.normalize('NFKD'); } catch (e) { parts = ''; }
      for (const p of parts) {
        if (MARK_RX.test(p)) continue;
        const pc = p.codePointAt(0);
        if (isWinAnsi(pc)) { out += p; continue; }
        if (SPACE_RX.test(p)) { out += ' '; continue; }
        const m = mapLetter(p, next);
        if (m !== null) out += isUpper(ch) && m ? caseLike(m, ch, next) : m;
      }
    }
    return out.replace(/ {2,}/g, ' ');
  }

  /**
   * How much of a text the selectable text layer can hold: letters counted per character
   * (\p{L}); a letter is "kept" when toWinAnsi() keeps or transliterates it. share = kept/letters
   * (1 when there are no letters). Lets the app warn before exporting a CV whose name or
   * content is mostly in a script the text layer omits (Arabic, Hebrew, CJK, Indic…).
   */
  function textCoverage(input) {
    let s = '';
    try { s = String(input == null ? '' : input).normalize('NFC'); } catch (e) { s = ''; }
    let letters = 0, kept = 0;
    const L = /\p{L}/u;
    // Greek and Cyrillic count as kept even where one letter maps to nothing (ъ, ь).
    const TRANSLIT = /[\p{Script=Greek}\p{Script=Cyrillic}]/u;
    for (const ch of s) {
      if (!L.test(ch)) continue;
      letters++;
      if (TRANSLIT.test(ch) || L.test(toWinAnsi(ch))) kept++;
    }
    return { letters: letters, kept: kept, share: letters ? kept / letters : 1 };
  }

  /** "Lena Hoffmann — CV.pdf" safe for every OS; always ends in .pdf. */
  function safeFilename(name) {
    let s = '';
    try { s = String(name == null ? '' : name); } catch (e) { s = ''; }
    try { s = s.normalize('NFC'); } catch (e) { /* keep */ }
    s = s.replace(/[\u0000-\u001F\u007F<>:"/\\|?*\u202A-\u202E\u2066-\u2069]/g, ' ')
      .replace(/\.pdf\s*$/i, '').replace(/\s+/g, ' ').replace(/^[\s.]+|[\s.]+$/g, '');
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = '';
    s = Array.from(s).slice(0, 120).join('').trim();
    return (s || 'CV') + '.pdf';
  }

  /** href → an ASCII URI for a PDF link annotation, or '' (mailto: and https: only). */
  function safeLinkUrl(href) {
    if (typeof href !== 'string') return '';
    const s = href.trim();
    if (!s || s.length > 2048 || typeof URL !== 'function') return '';
    let u;
    try { u = new URL(s); } catch (e) { return ''; }
    if (u.protocol === 'mailto:') {
      if (!/@/.test(u.pathname)) return '';
    } else if (u.protocol === 'https:') {
      if (!u.hostname || u.username || u.password) return '';
    } else {
      return '';
    }
    const out = u.href;
    return /^[\x21-\x7E]+$/.test(out) ? out : '';
  }

  /**
   * Group word pieces (in DOM order) into line runs.
   * piece: { text, left, right, top, bottom, baseline, fontPx, ls, spaceBefore, flow?, solo?, joinNext? }
   * A run continues while the next piece sits on the same baseline, in the same font size and
   * letter spacing, to the right of the run and close to it (a wider gap, e.g. a right-aligned
   * date, starts a new run so each run is positioned exactly). `solo` pieces (list markers) are
   * runs of their own; a `joinNext` piece (a floated drop cap) is glued to the next piece so the
   * first word stays whole ("Product", not "P roduct"). `flow` identifies the inline formatting
   * context of a piece (any value; same value = same run of inline text): a piece without white
   * space before it in the same flow but on a new line continues a wrapped token.
   */
  function groupRuns(pieces) {
    const runs = [];
    let cur = null;
    let cap = null;
    const close = function () { if (cur) runs.push(cur); cur = null; };
    for (let i = 0; i < pieces.length; i++) {
      let p = pieces[i];
      if (!p || !p.text) continue;
      if (p.joinNext) { close(); cap = p; continue; }
      if (cap) {
        // The run keeps the first line's own left edge: the extra letter costs a little horizontal
        // scaling, but every word of that line stays over its glyphs (stretching the run back to
        // the cap's edge would shift the whole line for selection and search highlighting).
        p = Object.assign({}, p, { text: cap.text + (p.spaceBefore ? ' ' : '') + p.text, spaceBefore: false });
        cap = null;
        close();
        cur = Object.assign({}, p);
        continue;
      }
      if (cur && !cur.solo && !p.solo && sameLine(cur, p)) {
        const gap = p.left - cur.right;
        const space = p.spaceBefore || gap > 0.12 * p.fontPx;
        cur.text += (space ? ' ' : '') + p.text;
        cur.right = Math.max(cur.right, p.right);
        cur.top = Math.min(cur.top, p.top);
        cur.bottom = Math.max(cur.bottom, p.bottom);
        cur.flow = p.flow;
        continue;
      }
      // Glued to the previous piece (no white space between them in the DOM) inside the same
      // inline run of text, yet on another line: the browser wrapped ONE token there (a URL at
      // a <wbr>, a long e-mail). The rest of the token joins the earlier run, so extraction reads
      // "linkedin.com/in/lena-hoffmann", not "linkedin.com/in/ lena-hoffmann".
      if (cur && !cur.solo && !p.solo && !p.spaceBefore && p.flow != null && p.flow === cur.flow) {
        cur.text += p.text;
        continue;
      }
      close();
      cur = Object.assign({}, p);
    }
    if (cap) { close(); cur = Object.assign({}, cap); }
    close();
    return runs;
  }
  function sameLine(run, p) {
    const fs = Math.max(run.fontPx, p.fontPx);
    return Math.abs(p.baseline - run.baseline) <= 0.25 * fs &&
      Math.abs(p.fontPx - run.fontPx) <= 0.06 * run.fontPx &&
      Math.abs((p.ls || 0) - (run.ls || 0)) < 0.05 &&
      p.left >= run.right - 0.2 * fs &&
      p.left - run.right <= 1.1 * fs;
  }

  /**
   * Where to split a paragraph of `lineCount` lines whose line `crossing` (0-based) is the first
   * one that does not fit: keeps at least `min` lines on each side when the paragraph is long
   * enough. Returns the index of the first line that moves, or -1 (move the whole block).
   */
  function splitLineIndex(lineCount, crossing, min) {
    min = min || 2;
    if (crossing <= 0) return -1;
    if (lineCount >= 2 * min) return Math.min(Math.max(crossing, min), lineCount - min);
    return crossing;
  }

  /** Font size in PDF points for a CSS px size, given the paper's mm-per-px factor. */
  function ptFromPx(px, mmPerPx) { return px * mmPerPx * 72 / 25.4; }

  /** Which page (0-based) a y position (CSS px from the top of the CV) belongs to. */
  function pageOf(y, pageH, pages) {
    return Math.max(0, Math.min(pages - 1, Math.floor(y / pageH)));
  }

  /* ==========================================================================
     3. Library loading (once; reuses globals that are already on the page)
     ========================================================================== */

  const pending = {};

  function getGlobal(name) {
    const w = typeof window !== 'undefined' ? window : root;
    if (name === 'jspdf') return w.jspdf && typeof w.jspdf.jsPDF === 'function' ? w.jspdf : null;
    if (name === 'html2canvas') return typeof w.html2canvas === 'function' ? w.html2canvas : null;
    return null;
  }

  function loadLib(name) {
    const have = getGlobal(name);
    if (have) return Promise.resolve(have);
    if (pending[name]) return pending[name];
    const spec = VENDOR[name];
    const p = new Promise(function (resolve, reject) {
      const s = document.createElement('script');
      let timer = 0;
      const done = function (err) {
        clearTimeout(timer);
        s.onload = s.onerror = null;
        if (err) { s.remove(); reject(err); return; }
        const g = getGlobal(name);
        if (g) resolve(g); else reject(new Error(name + ' did not initialise'));
      };
      s.src = spec.src;
      s.async = true;
      if (spec.integrity) { s.integrity = spec.integrity; s.crossOrigin = 'anonymous'; }
      s.referrerPolicy = 'no-referrer';
      s.onload = function () { done(null); };
      s.onerror = function () { done(new Error('Failed to load ' + spec.src)); };
      timer = setTimeout(function () { done(new Error('Timed out loading ' + spec.src)); }, CFG.scriptTimeoutMs);
      (document.head || document.documentElement).appendChild(s);
    });
    pending[name] = p;
    // A failed load may be retried later (e.g. after the connection comes back).
    p.catch(function () { if (pending[name] === p) delete pending[name]; });
    return p;
  }

  function loadLibraries() {
    return Promise.all([loadLib('html2canvas'), loadLib('jspdf')])
      .then(function (r) { return { html2canvas: r[0], jsPDF: r[1].jsPDF }; })
      .catch(function (e) { throw new CVPdfError('load', e); });
  }

  /* ==========================================================================
     4. Small async utilities
     ========================================================================== */

  const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

  /** Resolve with the promise's value, or with `fallback` after ms (never rejects on timeout). */
  function within(promise, ms, fallback) {
    return new Promise(function (resolve, reject) {
      const t = setTimeout(function () { resolve(fallback); }, ms);
      Promise.resolve(promise).then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  }

  function report(onProgress, stage) {
    if (typeof onProgress !== 'function') return;
    try { onProgress(stage); } catch (e) { /* a broken progress callback must not break the export */ }
  }

  /* ==========================================================================
     5. The hidden render frame
     ========================================================================== */

  function fontsCssUrl() {
    if (fontsCssOverride) return fontsCssOverride;
    const origin = typeof location !== 'undefined' && location.origin && location.origin !== 'null' ? location.origin : '';
    return origin + '/assets/css/fonts.css';
  }

  function escAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

  /** Create the hidden same-origin iframe and wait until its stylesheet has loaded. */
  function createFrame(width, height, lang) {
    return new Promise(function (resolve, reject) {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('tabindex', '-1');
      iframe.setAttribute('data-cvpdf', 'frame');
      iframe.title = 'PDF export';
      iframe.style.cssText = 'position:fixed;left:-30000px;top:0;width:' + width + 'px;height:' + height +
        'px;border:0;margin:0;padding:0;visibility:hidden;pointer-events:none;contain:strict';
      iframe.srcdoc = '<!doctype html><html lang="' + escAttr(lang || 'en') + '"><head><meta charset="utf-8">' +
        '<link rel="stylesheet" href="' + escAttr(fontsCssUrl()) + '">' +
        '<style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}body{width:' + width + 'px}</style>' +
        '</head><body></body></html>';
      let settled = false;
      const timer = setTimeout(function () { finish(new Error('The render frame did not load')); }, CFG.frameTimeoutMs);
      function finish(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) { iframe.remove(); reject(err); return; }
        resolve({ iframe: iframe, doc: iframe.contentDocument, win: iframe.contentWindow });
      }
      iframe.addEventListener('load', function () {
        const d = iframe.contentDocument;
        if (!d || !d.body) { finish(new Error('The render frame is not accessible')); return; }
        finish(null);
      });
      (document.body || document.documentElement).appendChild(iframe);
    });
  }

  const DANGEROUS_TAGS = 'script,iframe,frame,frameset,object,embed,applet,link,meta,base,form,input,button,textarea,select,noscript,template,portal';
  /** Attributes that fetch a resource: only inline data: images may stay. */
  const FETCH_ATTRS = new Set(['src', 'srcset', 'action', 'formaction', 'background', 'poster', 'ping', 'lowsrc', 'dynsrc', 'data', 'codebase', 'archive', 'icon', 'manifest']);
  const DATA_IMAGE_RX = /^data:image\/(png|jpe?g|webp|gif|svg\+xml)[;,]/;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // url(…) that is not an inline data: image. (The lookahead includes the optional quote so the
  // regex cannot backtrack around it.)
  const REMOTE_URL_RX = /url\(\s*(?!['"]?\s*data:image\/(?:png|jpe?g|webp|gif|svg\+xml)[;,])[^)]*\)/gi;
  const IMAGE_SET_RX = /(?:-webkit-)?image-set\s*\(((?:[^()]|\([^()]*\))*)\)/gi;

  /** Decode CSS escapes (\75 rl( is url( to the CSS parser). */
  function cssUnescape(s) {
    return s.replace(/\\([0-9a-fA-F]{1,6})[ \t\n\r\f]?|\\([^\n\r\f0-9a-fA-F])/g, function (m, hex, ch) {
      if (!hex) return ch;
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF) ? String.fromCodePoint(cp) : '�';
    });
  }
  /** true if every image candidate inside an image-set(…) is an inline data: image. */
  function onlyDataImages(inner) {
    const rx = /url\(\s*(['"]?)([^'")]*)\1\s*\)|(['"])([^'"]*)\3/g;
    let m;
    while ((m = rx.exec(inner))) {
      const u = (m[2] !== undefined ? m[2] : m[4] || '').replace(/[\u0000- ]+/g, '').toLowerCase();
      if (!DATA_IMAGE_RX.test(u)) return false;
    }
    return true;
  }
  /** CSS with every resource reference except inline data: images neutralised. */
  function cleanCss(css) {
    return css.replace(/@import[^;]*;?/gi, '')
      .replace(IMAGE_SET_RX, function (m, inner) { return onlyDataImages(inner) ? m : 'none'; })
      .replace(REMOTE_URL_RX, 'none');
  }
  const CSS_FETCH_RX = /@import|url\(|image-set\(/i;

  /**
   * Strip anything active from markup before it enters the (same-origin) render frame, and
   * anything that would fetch a resource (a remote image would taint the canvas; CV.render
   * never emits one). Defence in depth: CV.render escapes all user text and the production
   * CSP blocks third-party hosts anyway.
   */
  function sanitize(container) {
    container.querySelectorAll(DANGEROUS_TAGS).forEach(function (n) { n.remove(); });
    // <style> elements (HTML and SVG): no @import, no remote url(), no image-set() fetches.
    container.querySelectorAll('style').forEach(function (st) {
      const t = st.textContent;
      // An escaped resource reference (\40 import, u\72l(…)) fails closed: the whole sheet goes.
      if (t.indexOf('\\') !== -1 && CSS_FETCH_RX.test(cssUnescape(t)) && cleanCss(cssUnescape(t)) !== cssUnescape(t)) { st.remove(); return; }
      const c = cleanCss(t);
      if (c !== t) st.textContent = c;
    });
    container.querySelectorAll('*').forEach(function (el) {
      for (const a of Array.from(el.attributes)) {
        const name = a.name.toLowerCase();
        const v = a.value;
        if (name.indexOf('on') === 0) { el.removeAttribute(a.name); continue; }
        const t = v.replace(/[\u0000- ]+/g, '').toLowerCase();
        if (name === 'href' || name === 'xlink:href') {
          // Links (<a>, <area>) may point anywhere harmless; any other SVG element's href
          // (<image>, <use>, <feImage>) fetches, so it gets the image rule (or a #fragment).
          const isLink = el.localName === 'a' || el.localName === 'area';
          const ok = isLink ? /^(https?:|mailto:|tel:|#)/.test(t) : (el.namespaceURI === SVG_NS && (t.charAt(0) === '#' || DATA_IMAGE_RX.test(t)));
          if (!ok) el.removeAttribute(a.name);
          continue;
        }
        if (FETCH_ATTRS.has(name)) {
          // srcset: one data: image candidate only (a second candidate could be remote).
          const ok = name === 'srcset' ? /^data:image\/(png|jpe?g|webp|gif|svg\+xml);[^\s,]*,\S*(\s+\d+(\.\d+)?[wx])?\s*$/i.test(v.trim()) : DATA_IMAGE_RX.test(t);
          if (!ok) el.removeAttribute(a.name);
          continue;
        }
        if (name === 'style' && (CSS_FETCH_RX.test(v) || v.indexOf('\\') !== -1)) {
          const src = v.indexOf('\\') !== -1 && CSS_FETCH_RX.test(cssUnescape(v)) ? cssUnescape(v) : v;
          const c = cleanCss(src);
          if (c !== v) el.setAttribute('style', c);
        }
      }
    });
  }

  /**
   * An SVG data: URL whose root <svg> has a viewBox but no width/height gets both from the
   * viewBox. Browsers draw such an image as `cover` from its aspect ratio alone; html2canvas
   * draws it from the image's default 150 × 150 box, so it came out small and in the top-left
   * corner of the photo frame (CV.DEMO_PHOTO). Byte-preserving for base64; never throws.
   */
  function sizedSvgDataUrl(url) {
    const m = /^data:image\/svg\+xml((?:;[^,]*)?),([\s\S]*)$/i.exec(url);
    if (!m) return url;
    const b64 = /;base64/i.test(m[1]);
    try {
      const svg = b64 ? atob(m[2]) : decodeURIComponent(m[2]);
      const tag = /<svg\b[^>]*>/i.exec(svg);
      if (!tag || /\s(width|height)\s*=/i.test(tag[0])) return url;
      const vb = /\sviewBox\s*=\s*(["'])\s*(-?[\d.]+(?:e[-+]?\d+)?)[\s,]+(-?[\d.]+(?:e[-+]?\d+)?)[\s,]+([\d.]+(?:e[-+]?\d+)?)[\s,]+([\d.]+(?:e[-+]?\d+)?)\s*\1/i.exec(tag[0]);
      const w = vb ? parseFloat(vb[4]) : 0, h = vb ? parseFloat(vb[5]) : 0;
      if (!(w > 0 && h > 0 && isFinite(w) && isFinite(h))) return url;
      const fixed = svg.slice(0, tag.index) + tag[0].replace(/^<svg\b/i, '<svg width="' + w + '" height="' + h + '"') + svg.slice(tag.index + tag[0].length);
      return 'data:image/svg+xml' + m[1] + ',' + (b64 ? btoa(fixed) : encodeURIComponent(fixed));
    } catch (e) { return url; }
  }
  /** Apply sizedSvgDataUrl to every SVG data image in style attributes and src attributes. */
  function sizeSvgImages(container) {
    container.querySelectorAll('[style*="data:image/svg+xml"]').forEach(function (el) {
      const v = el.getAttribute('style');
      const out = v.replace(/url\(\s*(['"]?)(data:image\/svg\+xml[^'")]*)\1\s*\)/gi, function (all, q, u) {
        const s = sizedSvgDataUrl(u);
        return s === u ? all : 'url("' + s + '")';
      });
      if (out !== v) el.setAttribute('style', out);
    });
    container.querySelectorAll('img[src^="data:image/svg+xml"]').forEach(function (img) {
      const s = sizedSvgDataUrl(img.getAttribute('src'));
      if (s !== img.getAttribute('src')) img.setAttribute('src', s);
    });
  }

  /** Parse the CV markup inertly, sanitise it and mount its .cv-doc root in the frame. */
  function mountCv(doc, html, debug) {
    const parsed = new DOMParser().parseFromString('<!doctype html><html><body>' + html + '</body></html>', 'text/html');
    sanitize(parsed.body);
    if (!(debug && debug.noSvgSize)) sizeSvgImages(parsed.body); // (debug: the test proves the fix matters)
    const src = parsed.body.querySelector('.cv-doc') || parsed.body.firstElementChild;
    if (!src) throw new CVPdfError('input');
    const el = doc.importNode(src, true);
    doc.body.appendChild(el);
    // Anything a caller used to scale an on-screen preview must not reach the PDF.
    el.style.transform = 'none';
    el.style.zoom = '1';
    el.style.margin = '0';
    return el;
  }

  /* ==========================================================================
     6. Fonts: load every face the CV uses, everywhere it is used
     ========================================================================== */

  /** { spec: 'italic 600 16px "DM Sans", Arial, sans-serif', text: 'unique characters' }[] */
  function collectFontSpecs(rootEl) {
    const win = rootEl.ownerDocument.defaultView;
    const map = new Map();
    const walker = rootEl.ownerDocument.createTreeWalker(rootEl, 4 /* SHOW_TEXT */);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!/\S/.test(n.data) || !n.parentElement || n.parentElement.closest('style,script')) continue;
      const cs = win.getComputedStyle(n.parentElement);
      const spec = cs.fontStyle + ' ' + cs.fontWeight + ' 16px ' + cs.fontFamily;
      let set = map.get(spec);
      if (!set) { set = new Set(); map.set(spec, set); }
      let t = n.data;
      if (cs.textTransform === 'uppercase') t += t.toUpperCase();
      else if (cs.textTransform === 'lowercase') t += t.toLowerCase();
      else if (cs.textTransform === 'capitalize') t += t.toUpperCase();
      for (const ch of t) if (!/\s/.test(ch) && set.size < 400) set.add(ch);
    }
    const out = [];
    map.forEach(function (set, spec) { out.push({ spec: spec, text: Array.from(set).join('') || 'a' }); });
    return out;
  }

  /** document.fonts.load() for each spec (with the exact characters, so unicode-range subsets load). */
  function loadFonts(doc, specs) {
    if (!doc || !doc.fonts || typeof doc.fonts.load !== 'function') return Promise.resolve();
    const all = Promise.all(specs.map(function (s) { return doc.fonts.load(s.spec, s.text).catch(function () { return []; }); }))
      .then(function () { return doc.fonts.ready; });
    return within(all, CFG.fontTimeoutMs, null);
  }

  const mirrored = new Set();
  const famKey = function (family, style, weight) {
    return String(family).replace(/["']/g, '').trim().toLowerCase() + '|' + String(style || 'normal').toLowerCase() + '|' + String(weight || 'normal').replace(/\s+/g, ' ');
  };

  /**
   * html2canvas draws on a canvas owned by the host page and measures baselines in the host page,
   * so the faces must be available there too. Pages that link fonts.css already have them; for any
   * other host, the frame's @font-face rules are mirrored as FontFace objects (nothing in the DOM).
   */
  function mirrorFontFaces(frameDoc) {
    const host = typeof document !== 'undefined' ? document : null;
    if (!host || !host.fonts || typeof FontFace !== 'function') return;
    const have = new Set();
    try { host.fonts.forEach(function (f) { have.add(famKey(f.family, f.style, f.weight)); }); } catch (e) { /* ignore */ }
    for (const sheet of Array.from(frameDoc.styleSheets)) {
      let rules;
      try { rules = sheet.cssRules; } catch (e) { continue; }
      for (const rule of Array.from(rules || [])) {
        if (rule.type !== 5) continue; // CSSRule.FONT_FACE_RULE
        const st = rule.style;
        const family = st.getPropertyValue('font-family').replace(/["']/g, '').trim();
        const style = st.getPropertyValue('font-style') || 'normal';
        const weight = st.getPropertyValue('font-weight') || 'normal';
        const range = st.getPropertyValue('unicode-range') || 'U+0-10FFFF';
        const key = famKey(family, style, weight);
        if (!family || have.has(key) || mirrored.has(key + '|' + range)) continue;
        const base = sheet.href || frameDoc.baseURI;
        const src = st.getPropertyValue('src').replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, function (m, q, u) {
          try { return 'url("' + new URL(u, base).href + '")'; } catch (e) { return m; }
        });
        try {
          host.fonts.add(new FontFace(family, src, { style: style, weight: weight, unicodeRange: range, display: 'block' }));
          mirrored.add(key + '|' + range);
        } catch (e) { /* an unsupported descriptor must not stop the export */ }
      }
    }
  }

  /** First family name of a font spec ('… 16px "DM Sans", Arial' → 'DM Sans'). */
  function firstFamily(spec) {
    const fam = (/16px\s+(.*)$/.exec(spec) || [])[1] || '';
    return fam.split(',')[0].replace(/["']/g, '').trim();
  }

  /** true if a face of a family the CV uses failed to download (offline, blocked…). */
  function fontsFailed(doc, specs) {
    if (!doc.fonts || typeof doc.fonts.forEach !== 'function') return false;
    const used = new Set(specs.map(function (s) { return firstFamily(s.spec).toLowerCase(); }));
    let failed = false;
    try {
      doc.fonts.forEach(function (f) {
        if (f.status === 'error' && used.has(String(f.family).replace(/["']/g, '').trim().toLowerCase())) failed = true;
      });
    } catch (e) { return false; }
    return failed;
  }

  /**
   * true if every web-font face the CV needs is loaded in `doc` (none still loading after the
   * timeout). Families without any FontFace in `doc` (system fonts such as Georgia) are not
   * checked: FontFaceSet.check() treats a family it does not know differently across browsers.
   */
  function fontsReady(doc, specs) {
    if (!doc || !doc.fonts || typeof doc.fonts.check !== 'function' || typeof doc.fonts.forEach !== 'function') return true;
    const web = new Set();
    try { doc.fonts.forEach(function (f) { web.add(String(f.family).replace(/["']/g, '').trim().toLowerCase()); }); } catch (e) { return true; }
    return specs.every(function (s) {
      if (!web.has(firstFamily(s.spec).toLowerCase())) return true;
      try { return doc.fonts.check(s.spec, s.text); } catch (e) { return true; }
    });
  }

  /** Lower-case family names of every FontFace in a document's FontFaceSet. */
  function faceFamilies(doc) {
    const out = new Set();
    try { doc.fonts.forEach(function (f) { out.add(String(f.family).replace(/["']/g, '').trim().toLowerCase()); }); } catch (e) { /* no FontFaceSet */ }
    return out;
  }

  /**
   * true if the frame's fonts stylesheet did not load (offline, blocked, or refused - with
   * X-Content-Type-Options: nosniff a 404 page is refused as a stylesheet, yet link.sheet exists
   * and only cssRules throws) while the CV uses a family the host page has as a web font: the PDF
   * would silently fall back to other fonts (and html2canvas, which draws with the host page's
   * faces, would misplace every glyph). Decided from the faces the frame actually has: a loaded
   * stylesheet's @font-face rules are in its FontFaceSet once styles are computed (the caller has
   * just read computed styles).
   */
  function fontsSheetMissing(frameDoc, specs) {
    if (!frameDoc.querySelector('link[rel="stylesheet"]')) return false;
    const inFrame = faceFamilies(frameDoc);
    const inHost = faceFamilies(document);
    return specs.some(function (s) {
      const fam = firstFamily(s.spec).toLowerCase();
      return inHost.has(fam) && !inFrame.has(fam);
    });
  }

  /** Font check for diagnostics: which used specs have a loaded web-font face in `doc`. */
  function fontReport(doc, specs) {
    return specs.map(function (s) {
      let ok = null;
      try { ok = doc.fonts.check(s.spec, s.text); } catch (e) { ok = null; }
      const first = firstFamily(s.spec);
      let loaded = 0;
      try { doc.fonts.forEach(function (f) { if (f.family.replace(/["']/g, '') === first && f.status === 'loaded') loaded++; }); } catch (e) { /* ignore */ }
      return { spec: s.spec, family: first, check: ok, loadedFaces: loaded };
    });
  }

  /* ==========================================================================
     7. Geometry helpers (all positions in CSS px relative to the CV root,
        corrected for any transform scale on an ancestor)
     ========================================================================== */

  function makeCtx(rootEl, pageH) {
    const doc = rootEl.ownerDocument;
    const win = doc.defaultView;
    const styles = new Map();
    const ctx = {
      root: rootEl, doc: doc, win: win, pageH: pageH,
      style: function (el) {
        let s = styles.get(el);
        if (!s) { s = win.getComputedStyle(el); styles.set(el, s); }
        return s;
      },
      geo: function () {
        const r = rootEl.getBoundingClientRect();
        const s = (rootEl.offsetWidth ? r.width / rootEl.offsetWidth : 1) || 1;
        return {
          rel: function (b) {
            return { left: (b.left - r.left) / s, top: (b.top - r.top) / s, right: (b.right - r.left) / s, bottom: (b.bottom - r.top) / s, width: b.width / s, height: b.height / s };
          },
        };
      },
      range: doc.createRange(),
    };
    return ctx;
  }

  const SKIP_TAGS = new Set(['style', 'script', 'template', 'noscript', 'title', 'head', 'meta', 'link']);

  function transparent(c) { return !c || c === 'transparent' || /rgba\([^)]*,\s*0(\.0+)?\s*\)$/.test(c); }

  /** Does this element paint anything of its own (background, border, shadow)? */
  function paints(cs) {
    if (!transparent(cs.backgroundColor) || (cs.backgroundImage && cs.backgroundImage !== 'none')) return true;
    if (cs.boxShadow && cs.boxShadow !== 'none') return true;
    return ['Top', 'Right', 'Bottom', 'Left'].some(function (s) {
      return parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none' && !transparent(cs['border' + s + 'Color']);
    });
  }
  /** A card-like box: its own background / shadow, or a border on at least three sides. */
  function isVisualBox(cs) {
    if (!transparent(cs.backgroundColor) || (cs.backgroundImage && cs.backgroundImage !== 'none')) return true;
    if (cs.boxShadow && cs.boxShadow !== 'none') return true;
    let sides = 0;
    ['Top', 'Right', 'Bottom', 'Left'].forEach(function (s) {
      if (parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none' && !transparent(cs['border' + s + 'Color'])) sides++;
    });
    return sides >= 3;
  }

  /**
   * "Atoms": the things a page edge must never cut - every text line fragment and every small
   * painted leaf (icons, photos, dots, rules). Absolutely positioned content (decoration, markers)
   * moves with its container and is skipped, as are tall decorative leaves.
   */
  function collectAtoms(ctx) {
    const geo = ctx.geo();
    const atoms = [];
    const maxDeco = ctx.pageH * 0.2;
    const range = ctx.range;
    (function visit(el) {
      for (let n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3) {
          if (!/\S/.test(n.data)) continue;
          const pcs = ctx.style(n.parentElement);
          if (pcs.visibility !== 'visible') continue;
          range.selectNodeContents(n);
          const rects = range.getClientRects();
          for (let i = 0; i < rects.length; i++) {
            if (rects[i].width < 0.5 || rects[i].height < 0.5) continue;
            const r = geo.rel(rects[i]);
            atoms.push({ kind: 'text', node: n, el: n.parentElement, top: r.top, bottom: r.bottom });
          }
        } else if (n.nodeType === 1) {
          if (SKIP_TAGS.has(n.localName)) continue;
          const cs = ctx.style(n);
          if (cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed' || cs.opacity === '0') continue;
          const leafMedia = n.localName === 'svg' || n.localName === 'img' || n.localName === 'canvas' || n.localName === 'video';
          if (leafMedia || (!n.firstElementChild && !/\S/.test(n.textContent))) {
            if (leafMedia || paints(cs) || n.getAttribute('role') === 'img') {
              const r = geo.rel(n.getBoundingClientRect());
              if (r.height > 0.5 && r.width > 0.5 && r.height <= maxDeco) atoms.push({ kind: 'box', node: n, el: n, top: r.top, bottom: r.bottom });
            }
            continue;
          }
          visit(n);
        }
      }
    })(ctx.root);
    return atoms;
  }

  /** Can margin-top on this element move it (and what follows it in its column) down? */
  function isPushable(el, ctx) {
    if (!el || el === ctx.root || !el.parentElement) return false;
    const cs = ctx.style(el);
    if (cs.position === 'absolute' || cs.position === 'fixed') return false;
    if (!/^(block|list-item|flex|grid|table|flow-root)$/.test(cs.display)) return false;
    const p = el.parentElement;
    const pcs = ctx.style(p);
    const pd = pcs.display;
    if (/flex/.test(pd)) return /^column/.test(pcs.flexDirection);
    if (/grid/.test(pd)) return pcs.gridTemplateColumns.trim().split(/\s+/).length <= 1;
    if (/^(inline|inline-block|contents)$/.test(pd) || /^table/.test(pd)) return false;
    return true;
  }

  /** Nearest ancestor-or-self that is laid out as a block (the box whose lines a text node fills). */
  function textBlockOf(el, ctx) {
    for (let e = el; e && e !== ctx.root; e = e.parentElement) {
      const d = ctx.style(e).display;
      if (!/^(inline|contents)$/.test(d) && !/^inline-/.test(d)) return e;
    }
    return ctx.root;
  }

  /** The box whose own line(s) a text node's words flow on: like textBlockOf, but an
   *  inline-block (a skill chip, a tag) counts as a box of its own. */
  function inlineFlowOf(el, ctx) {
    for (let e = el; e && e !== ctx.root; e = e.parentElement) {
      if (!/^(inline|contents)$/.test(ctx.style(e).display)) return e;
    }
    return ctx.root;
  }

  /** Word boxes of the text that flows directly in `block` (not in nested blocks), grouped by line. */
  function linesOf(block, ctx) {
    const geo = ctx.geo();
    const range = ctx.range;
    const words = [];
    const walker = ctx.doc.createTreeWalker(block, 4);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!/\S/.test(n.data) || textBlockOf(n.parentElement, ctx) !== block) continue;
      const re = /\S+/g;
      let m;
      while ((m = re.exec(n.data))) {
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const rs = range.getClientRects();
        if (!rs.length || rs[0].width < 0.5) continue;
        const r = geo.rel(rs[0]);
        words.push({ node: n, offset: m.index, top: r.top, bottom: r.bottom });
      }
    }
    const lines = [];
    for (const w of words) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(w.top - last.top) < 2) { last.bottom = Math.max(last.bottom, w.bottom); continue; }
      lines.push({ top: w.top, bottom: w.bottom, first: w });
    }
    return lines;
  }

  function relTop(el, ctx) { return ctx.geo().rel(el.getBoundingClientRect()).top; }

  /** Blank space a move leaves above the current page edge (largest one kept, for diagnostics/tests). */
  function noteGap(ctx, top) {
    if (ctx.stats && ctx.edge !== undefined && top < ctx.edge && ctx.edge - top > ctx.stats.maxGap) ctx.stats.maxGap = ctx.edge - top;
  }

  /** Move `el` so that its top edge lands on `target` (margin-top, corrected for margin collapsing). */
  function pushTo(el, target, ctx) {
    const start = relTop(el, ctx);
    noteGap(ctx, start);
    for (let i = 0; i < 5; i++) {
      const diff = target - relTop(el, ctx);
      if (Math.abs(diff) < 0.5) return true;
      const cur = parseFloat(ctx.style(el).marginTop) || 0;
      const next = Math.max(0, cur + diff);
      if (Math.abs(next - cur) < 0.01) break;
      el.style.marginTop = (Math.round(next * 100) / 100) + 'px';
    }
    if (relTop(el, ctx) >= target - 1) return true;
    // Margins did not move it (unusual container): fall back to a spacer before it.
    if (relTop(el, ctx) <= start + 0.5 && el.parentElement) {
      const sp = spacer(ctx.doc, 'div');
      el.parentElement.insertBefore(sp, el);
      return fitSpacer(sp, function () { return relTop(el, ctx); }, target);
    }
    return relTop(el, ctx) >= target - 1;
  }

  function spacer(doc, tag) {
    const sp = doc.createElement(tag);
    sp.setAttribute('data-cvpdf', 'spacer');
    sp.setAttribute('aria-hidden', 'true');
    sp.style.cssText = 'display:block;height:0px;margin:0;padding:0;border:0;float:none;clear:none';
    return sp;
  }
  function fitSpacer(sp, measure, target) {
    let h = 0;
    for (let i = 0; i < 5; i++) {
      const diff = target - measure();
      if (Math.abs(diff) < 0.5) return true;
      h = Math.max(0, h + diff);
      sp.style.height = (Math.round(h * 100) / 100) + 'px';
    }
    return measure() >= target - 1;
  }

  /** Split a long text block before its line `idx` so that line starts at `target`. */
  function splitAt(line, target, ctx) {
    noteGap(ctx, line.top);
    let node = line.first.node;
    if (line.first.offset > 0) node = node.splitText(line.first.offset);
    const sp = spacer(ctx.doc, 'span');
    node.parentNode.insertBefore(sp, node);
    const range = ctx.range;
    return fitSpacer(sp, function () {
      range.setStart(node, 0);
      range.setEnd(node, Math.min(node.data.length, 1));
      const rs = range.getClientRects();
      return rs.length ? ctx.geo().rel(rs[0]).top : target;
    }, target);
  }

  const px = function (v) { return parseFloat(v) || 0; };
  const sameColour = function (a, b) { return String(a).replace(/\s+/g, '') === String(b).replace(/\s+/g, ''); };

  /** The painted (card-like) box that starts at the top of `el`: `el` itself or its first-child chain. */
  function paintedTop(el, ctx) {
    const top = el.getBoundingClientRect().top;
    for (let e = el; e; e = e.firstElementChild) {
      if (Math.abs(e.getBoundingClientRect().top - top) > 1) return null;
      if (isVisualBox(ctx.style(e)) && !transparent(ctx.style(e).backgroundColor)) return e;
    }
    return null;
  }
  /** The painted box that ends right before `el` in the flow (previous sibling's last-child chain). */
  function paintedBefore(el, ctx) {
    let prev = null;
    for (let e = el; e && e !== ctx.root && !prev; e = e.parentElement) {
      prev = e.previousElementSibling;
      while (prev && (SKIP_TAGS.has(prev.localName) || ctx.style(prev).display === 'none')) prev = prev.previousElementSibling;
    }
    if (!prev) return null;
    const bottom = prev.getBoundingClientRect().bottom;
    for (let e = prev; e; e = e.lastElementChild) {
      if (SKIP_TAGS.has(e.localName) || Math.abs(e.getBoundingClientRect().bottom - bottom) > 1) return null;
      if (isVisualBox(ctx.style(e)) && !transparent(ctx.style(e).backgroundColor)) return e;
    }
    return null;
  }

  /**
   * A card drawn in two halves (cv-core's role cards: the halves join invisibly on screen) that a
   * page break has just separated: close both halves like whole cards - rounded corners and the
   * card's own padding at the cut - so each page shows a complete card. `moved` is the element
   * that went to the next page, `edge` the page edge between the halves.
   */
  function dressSeam(moved, edge, ctx) {
    const lower = paintedTop(moved, ctx);
    if (!lower) return;
    const upper = paintedBefore(moved, ctx);
    if (!upper || upper === lower || upper.contains(lower) || lower.contains(upper)) return;
    const us = ctx.style(upper), ls = ctx.style(lower);
    if (!sameColour(us.backgroundColor, ls.backgroundColor)) return;
    if (px(us.borderBottomLeftRadius) || px(us.borderBottomRightRadius) || px(ls.borderTopLeftRadius) || px(ls.borderTopRightRadius)) return;
    const geo = ctx.geo();
    const ub = geo.rel(upper.getBoundingClientRect());
    if (ub.bottom > edge - 1) return; // not actually separated by this edge
    const radius = px(us.borderTopLeftRadius) || px(ls.borderBottomLeftRadius);
    const padTop = px(us.paddingTop), padBottom = px(ls.paddingBottom);
    if (radius) {
      upper.style.borderBottomLeftRadius = upper.style.borderBottomRightRadius = radius + 'px';
      lower.style.borderTopLeftRadius = lower.style.borderTopRightRadius = radius + 'px';
    }
    // Padding at the cut, as much as the card has at its other end (the upper half only as far as
    // the space above the edge allows; the lower half's extra padding is re-checked by the loop).
    const addLow = Math.max(0, padTop - px(ls.paddingTop));
    const addUp = Math.max(0, Math.min(padBottom - px(us.paddingBottom), edge - CFG.bottomPad / 2 - ub.bottom));
    if (addLow) lower.style.paddingTop = (px(ls.paddingTop) + addLow) + 'px';
    if (addUp) upper.style.paddingBottom = (px(us.paddingBottom) + addUp) + 'px';
    ctx.stats.seams++;
    return true;
  }

  /** Is any element from `el` up to `top` (inclusive) a card-like painted box? */
  function cardBetween(el, top, ctx) {
    for (let e = el; e; e = e.parentElement) {
      if (isVisualBox(ctx.style(e))) return true;
      if (e === top) break;
    }
    return false;
  }

  /**
   * A keep-block that starts high on the page (it would leave more than CFG.maxBlank of a page
   * blank if it moved whole) and holds a long paragraph where the edge cuts it: split that
   * paragraph, so the block's start (heading, entry header and at least CFG.minLines lines)
   * stays on this page. Cards keep moving whole (a card cut in two would need two halves).
   * Returns true/false if it split, or null if this rule does not apply.
   */
  function splitInsideKeep(best, atom, zone, target, ctx) {
    if (atom.kind !== 'text' || zone.edge - relTop(best, ctx) <= CFG.maxBlank * ctx.pageH) return null;
    const tb = textBlockOf(atom.el, ctx);
    if (tb === best || !best.contains(tb) || cardBetween(tb, best, ctx)) return null;
    const lines = linesOf(tb, ctx);
    const crossing = lines.findIndex(function (l) { return l.bottom > zone.top + 0.5; });
    if (lines.length <= 2 * CFG.minLines || crossing < CFG.minLines) return null;
    const idx = splitLineIndex(lines.length, crossing, CFG.minLines);
    if (idx < CFG.minLines) return null;
    ctx.stats.splits++;
    return splitAt(lines[idx], target, ctx);
  }

  /** Decide how to clear one atom out of a page-edge zone, and do it. Returns true if it moved. */
  function fixAtom(atom, zone, target, ctx) {
    const maxKeep = ctx.pageH * CFG.maxKeep;
    const geo = ctx.geo();
    const h = function (e) { return geo.rel(e.getBoundingClientRect()).height; };
    const edge = zone.edge;
    // 1. The outermost keep-block or card (≤ 40 % of a page) around the atom moves as a whole…
    let best = null;
    for (let e = atom.el; e && e !== ctx.root; e = e.parentElement) {
      if (!isPushable(e, ctx)) continue;
      if ((e.classList.contains('cv-keep') || isVisualBox(ctx.style(e))) && h(e) <= maxKeep) best = e;
    }
    if (best) {
      // …unless that would leave a large blank area and a long paragraph can be split instead.
      const split = splitInsideKeep(best, atom, zone, target, ctx);
      if (split !== null) return split;
      ctx.stats.pushes++;
      const ok = pushTo(best, target, ctx);
      // The upper half's new bottom padding moved `best` down again: put it back on target.
      if (ok && dressSeam(best, edge, ctx)) return pushTo(best, target, ctx);
      return ok;
    }
    // 2. Otherwise the nearest movable block: a bullet, a heading, a title row, a short paragraph…
    let blk = null;
    for (let e = atom.el; e && e !== ctx.root; e = e.parentElement) { if (isPushable(e, ctx)) { blk = e; break; } }
    if (atom.kind !== 'text') {
      if (blk && h(blk) <= maxKeep) { ctx.stats.pushes++; return pushTo(blk, target, ctx); }
      return false;
    }
    // 3. …but a long paragraph (more than 5 lines) is split between lines, keeping at least
    //    2 lines on each side (no orphans or widows).
    const tb = textBlockOf(atom.el, ctx);
    const lines = linesOf(tb, ctx);
    if (blk && h(blk) <= maxKeep && (lines.length <= 5 || blk !== tb)) { ctx.stats.pushes++; return pushTo(blk, target, ctx); }
    const crossing = lines.findIndex(function (l) { return l.bottom > zone.top + 0.5; });
    const idx = splitLineIndex(lines.length, crossing, CFG.minLines);
    if (idx > 0) { ctx.stats.splits++; return splitAt(lines[idx], target, ctx); }
    // The first line already crosses: the whole block goes to the next page.
    if (blk) { ctx.stats.pushes++; return pushTo(blk, target, ctx); }
    if (lines.length) { ctx.stats.splits++; return splitAt(lines[0], target, ctx); }
    return false;
  }

  /**
   * Trailing decoration: a thin painted box (≤ CFG.maxTrailingDeco px) after the last text atom
   * in DOM order, in a branch of the root that holds no text and no image (Executive's footer
   * rule and bar). It must not force an extra page: when the text ends near the last page's
   * edge, it is simply clipped by the last page.
   */
  function isTrailingDeco(atom, ctx) {
    if (atom.kind !== 'box' || atom.bottom - atom.top > CFG.maxTrailingDeco) return false;
    let branch = atom.el;
    while (branch.parentElement && branch.parentElement !== ctx.root) branch = branch.parentElement;
    if (branch.parentElement !== ctx.root) return false;
    return !/\S/.test(branch.textContent) && !branch.querySelector('img,svg,canvas,video,[role="img"]') && !/^(img|svg|canvas|video)$/.test(branch.localName) && branch.getAttribute('role') !== 'img';
  }
  /** The atoms that must fit on the pages: all of them minus trailing decoration. */
  function contentAtoms(atoms, ctx) {
    let last = -1;
    for (let i = atoms.length - 1; i >= 0; i--) if (atoms[i].kind === 'text') { last = i; break; }
    if (last < 0 || last === atoms.length - 1) return atoms;
    return atoms.filter(function (a, i) { return i <= last || !isTrailingDeco(a, ctx); });
  }

  /**
   * Smart page breaks on a laid-out .cv-doc element. Mutates it (margins / spacers / seam
   * padding) and fixes its height to a whole number of pages.
   * opts: { paper:'A4'|'Letter', finalPad?: CSS px kept free above the last page's edge
   *         (default CFG.finalPad = 0), trace?: [] (receives one entry per fix, for debugging) }
   * Returns { pages, pageHeight, pushes, splits, seams, failed, straddling, maxGap } - `straddling`
   * counts lines/boxes still crossing a page edge (0 unless something could not be moved);
   * `maxGap` is the largest blank (CSS px) a move left above a page edge.
   */
  function paginate(rootEl, opts) {
    opts = opts || {};
    const paper = paperFor(opts.paper, rootEl);
    const width = rootEl.offsetWidth || paper.w;
    const pageH = width === paper.w ? paper.h : width * paper.mmH / paper.mmW;
    const finalPad = typeof opts.finalPad === 'number' && opts.finalPad >= 0 ? Math.min(opts.finalPad, CFG.bottomPad) : CFG.finalPad;
    const ctx = makeCtx(rootEl, pageH);
    ctx.stats = { pushes: 0, splits: 0, failed: 0, seams: 0, maxGap: 0 };
    rootEl.style.height = 'auto';
    rootEl.style.maxHeight = 'none';
    let guard = 0;
    for (let k = 1; k <= CFG.maxPages; k++) {
      const edge = k * pageH;
      // Content flows on past this edge: the usual safety zone around it.
      const flowZone = { edge: edge, top: edge - CFG.bottomPad, bottom: edge + CFG.topPad };
      // Content would end just above this edge (it is the last page): only finalPad is kept free.
      const lastZone = { edge: edge, top: edge - finalPad, bottom: edge + CFG.topPad };
      const skip = new Set();
      const seen = new Map(); // atom node → its top when it was last fixed (progress check)
      let done = false;
      while (guard++ < 3000) {
        const atoms = contentAtoms(collectAtoms(ctx), ctx);
        let maxBottom = 0;
        for (const a of atoms) if (a.bottom > maxBottom) maxBottom = a.bottom;
        if (maxBottom <= edge - finalPad + 0.5) { done = true; break; }
        const zone = maxBottom <= edge + 0.5 ? lastZone : flowZone;
        const hit = atoms.find(function (a) { return !skip.has(a.node) && a.bottom > zone.top + 0.5 && a.top < zone.bottom - 0.5; });
        if (!hit) break;
        // Already moved once and no further progress: a glyph box that pokes a pixel or two above
        // its block (line-height smaller than the font's content area) after the block itself was
        // placed at the target. Accept it if it is clear of the edge; count it as failed otherwise.
        const before = seen.get(hit.node);
        if (before !== undefined && hit.top <= before + 0.5) {
          skip.add(hit.node);
          if (hit.top < edge - 0.5) ctx.stats.failed++;
          continue;
        }
        seen.set(hit.node, hit.top);
        ctx.edge = edge;
        const moved = fixAtom(hit, zone, zone.bottom, ctx);
        if (opts.trace && opts.trace.length < 200) {
          opts.trace.push({ page: k, kind: hit.kind, text: String(hit.node.textContent || hit.node.localName).slice(0, 40), top: Math.round(hit.top), bottom: Math.round(hit.bottom), moved: moved });
        }
        if (!moved) { skip.add(hit.node); ctx.stats.failed++; }
      }
      if (done) break;
    }
    // Final measure: a whole number of pages, so backgrounds and sidebars fill the last page.
    // (Trailing decoration does not count: it is clipped by the last page if it does not fit.)
    let bottom = 0;
    for (const a of contentAtoms(collectAtoms(ctx), ctx)) if (a.bottom > bottom) bottom = a.bottom;
    const pages = Math.max(1, Math.ceil((bottom - 0.5) / pageH));
    if (pages > CFG.maxPages) throw new CVPdfError('tooLong');
    const total = pages * pageH;
    rootEl.style.minHeight = total + 'px';
    rootEl.style.height = total + 'px';
    rootEl.style.overflow = 'hidden';
    // Verified on the final layout (a flex root grows to the new height).
    const atoms = contentAtoms(collectAtoms(ctx), ctx);
    let straddling = 0;
    for (const a of atoms) {
      const pTop = Math.floor((a.top + 0.5) / pageH);
      if (a.bottom - 0.5 > (pTop + 1) * pageH && a.top < total) straddling++;
    }
    return { pages: pages, pageHeight: pageH, pushes: ctx.stats.pushes, splits: ctx.stats.splits, seams: ctx.stats.seams, failed: ctx.stats.failed, straddling: straddling, maxGap: Math.round(ctx.stats.maxGap) };
  }

  function paperFor(key, rootEl) {
    const P = (root.CV && root.CV.PAPER) || PAPER;
    const k = key === 'Letter' || key === 'A4' ? key : (rootEl && rootEl.getAttribute && rootEl.getAttribute('data-paper')) === 'Letter' ? 'Letter' : 'A4';
    return P[k] || PAPER[k];
  }

  /* ==========================================================================
     8. Text layer: words → lines → invisible PDF text
     ========================================================================== */

  /** Ascent/descent ratios of a font as the browser lays it out (cached per font). */
  function fontMetrics(cs, ctx) {
    const key = cs.fontStyle + '|' + cs.fontWeight + '|' + cs.fontFamily;
    ctx.metrics = ctx.metrics || new Map();
    let m = ctx.metrics.get(key);
    if (m) return m;
    m = { ascent: 0.8, descent: 0.2, measured: false };
    try {
      ctx.canvas = ctx.canvas || ctx.doc.createElement('canvas');
      const g = ctx.canvas.getContext('2d');
      g.font = cs.fontStyle + ' ' + cs.fontWeight + ' 100px ' + cs.fontFamily;
      const t = g.measureText('Hg');
      if (t.fontBoundingBoxAscent > 0) {
        m = { ascent: t.fontBoundingBoxAscent / 100, descent: (t.fontBoundingBoxDescent || 0) / 100, measured: true };
      }
    } catch (e) { /* keep the estimate */ }
    ctx.metrics.set(key, m);
    return m;
  }

  function applyTransform(s, tt, lang) {
    try {
      if (tt === 'uppercase') return s.toLocaleUpperCase(lang || undefined);
      if (tt === 'lowercase') return s.toLocaleLowerCase(lang || undefined);
      if (tt === 'capitalize') return s.replace(/^\p{Ll}/u, function (c) { return c.toLocaleUpperCase(lang || undefined); });
    } catch (e) { /* fall through */ }
    return s;
  }

  /** Effective visibility of an element's text (visibility + ancestor opacity). */
  function visibleText(el, ctx) {
    ctx.vis = ctx.vis || new Map();
    if (ctx.vis.has(el)) return ctx.vis.get(el);
    let ok = ctx.style(el).visibility === 'visible';
    for (let e = el; ok && e && e !== ctx.root.parentElement; e = e.parentElement) {
      const cs = ctx.style(e);
      if (cs.opacity === '0' || cs.display === 'none') ok = false;
    }
    ctx.vis.set(el, ok);
    return ok;
  }

  /** Word pieces of every visible text node, in DOM order (plus list markers and drop caps). */
  function collectPieces(ctx) {
    const geo = ctx.geo();
    const range = ctx.range;
    const pieces = [];
    const lang = ctx.root.getAttribute('lang') || '';
    const markedLi = new Set();
    let pendingSpace = true;
    const walker = ctx.doc.createTreeWalker(ctx.root, 1 | 4); // elements and text, in DOM order
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === 1) {
        // A line break or the start of a box separates words even without white space in the
        // markup (CV.render emits none between tags). <wbr> does not: it only allows a break.
        if (n.localName === 'br' || (n.localName !== 'wbr' && !/^(inline|contents)$/.test(ctx.style(n).display))) pendingSpace = true;
        continue;
      }
      const el = n.parentElement;
      if (!el || SKIP_TAGS.has(el.localName) || el.closest('svg')) continue;
      const data = n.data;
      if (!/\S/.test(data)) { if (data.length) pendingSpace = true; continue; }
      if (!visibleText(el, ctx)) continue;
      const cs = ctx.style(el);
      const fontPx = parseFloat(cs.fontSize) || 0;
      if (fontPx < 1) continue;
      const met = fontMetrics(cs, ctx);
      const ls = cs.letterSpacing === 'normal' ? 0 : parseFloat(cs.letterSpacing) || 0;
      const tt = cs.textTransform;
      // A floated single letter much larger than its paragraph = drop cap → glue to the next word.
      let dropCap = false;
      if (cs.cssFloat !== 'none' && Array.from(data.trim()).length <= 2 && el.parentElement) {
        const pfs = parseFloat(ctx.style(el.parentElement).fontSize) || fontPx;
        dropCap = fontPx >= 1.8 * pfs;
      }
      const li = el.closest('li');
      const flow = inlineFlowOf(el, ctx);
      const re = /\S+/g;
      let m;
      let firstInNode = true;
      while ((m = re.exec(data))) {
        const spaceBefore = firstInNode ? (pendingSpace || m.index > 0) : true;
        firstInNode = false;
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const rects = Array.from(range.getClientRects()).filter(function (r) { return r.width >= 0.5 && r.height >= 0.5; });
        if (!rects.length) continue;
        // A token the browser wrapped mid-word (a long e-mail or URL, "drop-|off" after its
        // hyphen) has one rectangle per line. It is written whole over its first line, so text
        // extraction yields the real token, not "example.c om"; its other lines get no text.
        const first = rects.filter(function (r) { return Math.abs(r.top - rects[0].top) < 1; });
        const left = Math.min.apply(null, first.map(function (r) { return r.left; }));
        const right = Math.max.apply(null, first.map(function (r) { return r.right; }));
        const bottom = Math.max.apply(null, first.map(function (r) { return r.bottom; }));
        const r = geo.rel({ left: left, right: right, top: rects[0].top, bottom: bottom, width: right - left, height: bottom - rects[0].top });
        const p = {
          text: applyTransform(m[0], tt, lang), left: r.left, right: r.right, top: r.top, bottom: r.bottom,
          baseline: r.top + met.ascent * fontPx, fontPx: fontPx, ls: ls, spaceBefore: spaceBefore, flow: flow,
        };
        if (dropCap) p.joinNext = true;
        // The list marker (painted by the browser, not a text node) as a solo "•" run before the
        // item's first word.
        if (li && !markedLi.has(li)) {
          markedLi.add(li);
          const mark = markerPiece(li, p, met, ctx, geo);
          if (mark) pieces.push(mark);
        }
        pieces.push(p);
      }
      pendingSpace = /\s$/.test(data);
    }
    return pieces;
  }

  /** "•" (or "3.") piece for an outside list marker, over the symbol the raster shows. */
  function markerPiece(li, p, met, ctx, geo) {
    const lcs = ctx.style(li);
    if (lcs.display !== 'list-item' || !lcs.listStyleType || lcs.listStyleType === 'none' || lcs.listStylePosition !== 'outside') return null;
    const lr = geo.rel(li.getBoundingClientRect());
    const contentLeft = lr.left + (parseFloat(lcs.paddingLeft) || 0) + (parseFloat(lcs.borderLeftWidth) || 0);
    const fontPx = p.fontPx;
    let mark = '•';
    let left, right;
    if (/decimal|roman|alpha|latin|greek/.test(lcs.listStyleType)) {
      mark = (Array.prototype.indexOf.call(li.parentElement.children, li) + 1) + '.';
      right = contentLeft - 0.3 * fontPx;
      left = right - 0.6 * mark.length * fontPx;
    } else {
      const sym = symbolMarkerRect(met.ascent * fontPx, contentLeft, p.baseline);
      left = sym.left;
      right = sym.left + Math.max(sym.size, 0.35 * fontPx);
    }
    return { text: mark, left: left, right: right, top: p.top, bottom: p.bottom, baseline: p.baseline, fontPx: fontPx, ls: 0, spaceBefore: true, solo: true };
  }

  /** Text runs ready for the PDF: transliterated, assigned to pages, in reading order. */
  function buildRuns(ctx, pages) {
    const runs = groupRuns(collectPieces(ctx));
    const out = [];
    runs.forEach(function (r, i) {
      const pdfText = toWinAnsi(r.text).trim();
      if (!pdfText) return;
      const page = pageOf((r.top + r.bottom) / 2, ctx.pageH, pages);
      out.push({ text: r.text, pdfText: pdfText, page: page, left: r.left, right: r.right, top: r.top, bottom: r.bottom, baseline: r.baseline, fontPx: r.fontPx, ls: r.ls || 0, order: i });
    });
    // Stable: page first, DOM order within a page (columns stay in sequence).
    out.sort(function (a, b) { return a.page - b.page || a.order - b.order; });
    return out;
  }

  /** mailto:/https: links, one rectangle per line of link text. */
  function collectLinks(ctx, pages) {
    const geo = ctx.geo();
    const out = [];
    ctx.root.querySelectorAll('a[href]').forEach(function (a) {
      const url = safeLinkUrl(a.getAttribute('href'));
      if (!url) return;
      // <wbr> splits the text into several inline boxes per line: merge those on the same line.
      const lines = [];
      Array.from(a.getClientRects()).forEach(function (b) {
        if (b.width < 1 || b.height < 1) return;
        const r = geo.rel(b);
        const same = lines.find(function (l) { return Math.abs(l.top - r.top) < 2 && Math.abs(l.bottom - r.bottom) < 2; });
        if (same) { same.left = Math.min(same.left, r.left); same.right = Math.max(same.right, r.right); }
        else lines.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      });
      lines.forEach(function (r) {
        out.push({ url: url, page: pageOf((r.top + r.bottom) / 2, ctx.pageH, pages), left: r.left, top: r.top, width: r.right - r.left, height: r.bottom - r.top });
      });
    });
    return out;
  }

  /* ==========================================================================
     9. Raster pages (html2canvas → JPEG)
     ========================================================================== */

  function canvasToJpeg(canvas, quality) {
    return new Promise(function (resolve, reject) {
      const viaDataUrl = function () {
        try {
          const url = canvas.toDataURL('image/jpeg', quality);
          const bin = atob(url.slice(url.indexOf(',') + 1));
          const out = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
          resolve(out);
        } catch (e) { reject(e); }
      };
      if (typeof canvas.toBlob !== 'function') { viaDataUrl(); return; }
      try {
        canvas.toBlob(function (blob) {
          if (!blob) { viaDataUrl(); return; }
          if (typeof blob.arrayBuffer === 'function') blob.arrayBuffer().then(function (ab) { resolve(new Uint8Array(ab)); }, reject);
          else {
            const fr = new FileReader();
            fr.onload = function () { resolve(new Uint8Array(fr.result)); };
            fr.onerror = function () { reject(fr.error); };
            fr.readAsArrayBuffer(blob);
          }
        }, 'image/jpeg', quality);
      } catch (e) { reject(e); }
    });
  }

  /** Make sure html2canvas' clone has the stylesheet and every used face before it measures text.
   *  Rejects (fonts) if a face is still missing: html2canvas would draw it with a fallback font. */
  function prepareClone(cloneDoc, specs) {
    const links = Array.from(cloneDoc.querySelectorAll('link[rel="stylesheet"]'));
    const sheetsReady = Promise.all(links.map(function (l) {
      if (l.sheet) return null;
      return new Promise(function (r) { l.addEventListener('load', r, { once: true }); l.addEventListener('error', r, { once: true }); });
    }));
    return within(sheetsReady, CFG.fontTimeoutMs, null)
      .then(function () { return loadFonts(cloneDoc, specs); })
      .then(function () {
        if (fontsFailed(cloneDoc, specs) || !fontsReady(cloneDoc, specs)) throw new CVPdfError('fonts');
        return sleep(10);
      });
  }

  /* ── Baseline correction ─────────────────────────────────────────────────
     html2canvas 1.4.1 draws every text run at (text rect top + baseline), and measures that
     baseline once per family and size in the HOST document as
       img.offsetTop - span.offsetTop + 2
     (a 1×1 image on the baseline next to a span). Both offsets are whole pixels and the +2 is
     one pixel more than the image height, so text lands 0.5–1.5 CSS px below where the browser
     draws it - and much lower when the host page's CSS reaches the probe (this site's
     img{display:block} moves the image to its own line: text ~0.6 em too low). We compute
     exactly the same number in the same document, plus the true baseline (fractional, from the
     frame's layout), and shift the clone's text rectangles by the difference. Only html2canvas'
     private clone is touched; the CV frame and the host page keep no trace. */

  const SMALL_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  /** The baseline html2canvas will use for this family/size (its FontMetrics.parseMetrics, verbatim). */
  function h2cBaseline(family, size) {
    const d = document;
    const body = d.body;
    if (!body) return null;
    const box = d.createElement('div');
    const img = d.createElement('img');
    const span = d.createElement('span');
    box.style.visibility = 'hidden';
    box.style.fontFamily = family;
    box.style.fontSize = size;
    box.style.margin = '0';
    box.style.padding = '0';
    box.style.whiteSpace = 'nowrap';
    body.appendChild(box);
    img.src = SMALL_GIF;
    img.width = 1;
    img.height = 1;
    img.style.margin = '0';
    img.style.padding = '0';
    img.style.verticalAlign = 'baseline';
    span.style.fontFamily = family;
    span.style.fontSize = size;
    span.style.margin = '0';
    span.style.padding = '0';
    span.appendChild(d.createTextNode('Hidden Text'));
    box.appendChild(span);
    box.appendChild(img);
    const v = img.offsetTop - span.offsetTop + 2;
    body.removeChild(box);
    return v;
  }

  /** Distance from the top of a text box to its baseline, as `doc` lays out this font. */
  function trueBaseline(doc, cs) {
    const body = doc.body;
    const box = doc.createElement('div');
    const span = doc.createElement('span');
    const img = doc.createElement('img');
    box.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;white-space:nowrap;margin:0;padding:0;border:0;line-height:normal';
    ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch'].forEach(function (p) { box.style[p] = cs[p]; });
    span.style.cssText = 'margin:0;padding:0;border:0';
    img.src = SMALL_GIF;
    img.width = 1;
    img.height = 1;
    img.style.cssText = 'margin:0;padding:0;border:0;vertical-align:baseline';
    span.appendChild(doc.createTextNode('Hidden Text'));
    box.appendChild(span);
    box.appendChild(img);
    body.appendChild(box);
    // An inline span's box is its content area: the same box as a text node's range rectangle.
    const v = img.getBoundingClientRect().bottom - span.getBoundingClientRect().top;
    body.removeChild(box);
    return v;
  }

  const fontKey = function (cs) { return cs.fontStyle + '|' + cs.fontWeight + '|' + cs.fontStretch + '|' + cs.fontSize + '|' + cs.fontFamily; };

  /**
   * For every font the CV's text uses: { h2c, ascent } = the baseline html2canvas will use and the
   * true one (both from the top of a text box, CSS px). Fonts whose numbers are implausible
   * (not finite, or more than 2 em apart) are left out: their text is drawn as html2canvas would.
   */
  function baselineMetrics(rootEl) {
    const doc = rootEl.ownerDocument;
    const win = doc.defaultView;
    const out = new Map();
    const h2c = new Map();
    const walker = doc.createTreeWalker(rootEl, 4);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!el || !/\S/.test(n.data) || el.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
      const cs = win.getComputedStyle(el);
      const key = fontKey(cs);
      if (out.has(key)) continue;
      out.set(key, null);
      try {
        const hk = cs.fontFamily + '|' + cs.fontSize;
        if (!h2c.has(hk)) h2c.set(hk, h2cBaseline(cs.fontFamily, cs.fontSize));
        const got = h2c.get(hk);
        const want = trueBaseline(doc, cs);
        // The host page's own CSS takes part in html2canvas' measurement (on this site
        // img{display:block} puts its probe image on a new line, so its "baseline" is a whole
        // line height too low): the difference can be large, and it is exactly what html2canvas
        // will add, so it is applied in full. Only nonsense (beyond 2 em) is ignored.
        if (got != null && isFinite(got) && isFinite(want) && Math.abs(got - want) <= 2 * (parseFloat(cs.fontSize) || 16)) out.set(key, { h2c: got, ascent: want });
      } catch (e) { /* leave this font alone */ }
    }
    out.forEach(function (v, k) { if (!v) out.delete(k); });
    return out;
  }

  /* ── List markers ────────────────────────────────────────────────────────
     html2canvas paints an outside "disc" as a "•" glyph right-aligned at the list item's edge,
     smaller, lower and closer to the text than the browser's. Chrome paints it as a shape
     (ListMarker::RelativeSymbolMarkerRect), from the font's rounded ascent A:
       offset = ⌊2A/3⌋, size = ⌊(offset + 1)/2⌋,
       left   = content left − offset − 7,  top = baseline − A + ⌊3(A − offset)/2⌋.
     Verified against Chrome screenshots for 7 fonts × 9 sizes (exact to the pixel). In the clone,
     each such marker is switched off and drawn as a small absolutely positioned box instead. */

  /** Chrome's symbol-marker box for a list item, in the same coordinates as `contentLeft`/`baseline`. */
  function symbolMarkerRect(ascentPx, contentLeft, baseline) {
    const A = Math.round(ascentPx);
    const offset = Math.floor(A * 2 / 3);
    const size = Math.floor((offset + 1) / 2);
    return { left: contentLeft - offset - 7, top: baseline - A + Math.floor(3 * (A - offset) / 2), size: size };
  }

  const SYMBOL_MARKERS = { disc: 1, circle: 1, square: 1 };

  /** First non-empty text node that belongs to the first line of `li` (or null). */
  function firstTextNode(li) {
    const walker = li.ownerDocument.createTreeWalker(li, 4);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (/\S/.test(n.data)) return n;
    return null;
  }

  /** Replace html2canvas' list markers in its clone with boxes at the browser's own position. */
  function redrawListMarkers(cloneDoc) {
    const win = cloneDoc.defaultView;
    const range = cloneDoc.createRange();
    const ascents = new Map();
    const todo = [];
    cloneDoc.querySelectorAll('li').forEach(function (li) {
      const cs = win.getComputedStyle(li);
      if (cs.display !== 'list-item' || cs.listStylePosition !== 'outside' || cs.direction === 'rtl') return;
      if (!SYMBOL_MARKERS[cs.listStyleType] || (cs.listStyleImage && cs.listStyleImage !== 'none')) return;
      if (cs.visibility !== 'visible' || parseFloat(cs.fontSize) < 1) return;
      const text = firstTextNode(li);
      if (!text) return;
      range.selectNodeContents(text);
      const tr = range.getClientRects()[0];
      if (!tr) return;
      const key = fontKey(cs);
      if (!ascents.has(key)) ascents.set(key, trueBaseline(cloneDoc, cs));
      const tcs = win.getComputedStyle(text.parentElement);
      const tkey = fontKey(tcs);
      if (!ascents.has(tkey)) ascents.set(tkey, trueBaseline(cloneDoc, tcs));
      const lr = li.getBoundingClientRect();
      const contentLeft = lr.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
      todo.push({ li: li, cs: cs, rect: symbolMarkerRect(ascents.get(key), contentLeft, tr.top + ascents.get(tkey)) });
    });
    // Write after all reads (one layout pass).
    todo.forEach(function (t) {
      const cb = t.li.offsetParent || cloneDoc.body;
      const cbr = cb.getBoundingClientRect();
      const box = cloneDoc.createElement('span');
      box.setAttribute('data-cvpdf', 'marker');
      box.setAttribute('aria-hidden', 'true');
      const shape = t.cs.listStyleType;
      box.style.cssText = 'position:absolute;margin:0;padding:0;display:block;pointer-events:none;' +
        'left:' + (t.rect.left - cbr.left - cb.clientLeft + cb.scrollLeft) + 'px;top:' + (t.rect.top - cbr.top - cb.clientTop + cb.scrollTop) + 'px;' +
        'width:' + t.rect.size + 'px;height:' + t.rect.size + 'px;' +
        (shape === 'square' ? 'background:' + t.cs.color :
          shape === 'circle' ? 'border:1px solid ' + t.cs.color + ';border-radius:50%;box-sizing:border-box' :
            'background:' + t.cs.color + ';border-radius:50%');
      t.li.style.listStyleType = 'none';
      t.li.insertBefore(box, t.li.firstChild);
    });
    return todo.length;
  }

  /* ── Photos ──────────────────────────────────────────────────────────────
     html2canvas 1.4.1 rasterises a background image at CSS-pixel size (resizeImage to the box,
     then a pattern on the 2× canvas), so a photo came out at 96 dpi and soft. cv-core draws the
     photo as a `background: … center / cover` box with role="img". In html2canvas' clone, each
     such box gets an <img> holding the photo pre-cropped exactly as `cover` crops it, at the
     capture scale; html2canvas draws an <img> straight onto the scaled canvas, clipped to the
     image's own border radius. The CV frame and the host page are not touched. */

  /** Inner (padding-box) radius for one corner: '50%' stays, px radii lose the border width. */
  function innerRadius(r, border) {
    const v = String(r || '0').trim().split(/\s+/)[0];
    if (/%$/.test(v)) return v;
    return Math.max(0, (parseFloat(v) || 0) - (parseFloat(border) || 0)) + 'px';
  }

  function sharpenPhotos(cloneDoc, scale) {
    const win = cloneDoc.defaultView;
    const jobs = [];
    cloneDoc.querySelectorAll('[role="img"]').forEach(function (el) {
      const cs = win.getComputedStyle(el);
      const m = /^url\(\s*"?(data:image\/(?:png|jpe?g|webp|gif|svg\+xml)[^")]*)"?\s*\)$/i.exec(cs.backgroundImage);
      if (!m || cs.backgroundSize !== 'cover' || !/^50% 50%$/.test(cs.backgroundPosition) || el.querySelector('[data-cvpdf="photo"]')) return;
      const w = el.clientWidth, h = el.clientHeight;
      if (!(w > 1 && h > 1)) return;
      jobs.push({ el: el, cs: cs, src: m[1], w: w, h: h });
    });
    return Promise.all(jobs.map(function (j) {
      return new Promise(function (resolve) {
        const img = new win.Image();
        img.onload = function () {
          try {
            const iw = img.naturalWidth, ih = img.naturalHeight;
            if (!(iw > 0 && ih > 0)) { resolve(); return; }
            const cw = Math.max(1, Math.round(j.w * scale)), ch = Math.max(1, Math.round(j.h * scale));
            const c = cloneDoc.createElement('canvas');
            c.width = cw; c.height = ch;
            const k = Math.max(cw / iw, ch / ih);
            const g = c.getContext('2d');
            g.imageSmoothingQuality = 'high';
            g.drawImage(img, (cw - iw * k) / 2, (ch - ih * k) / 2, iw * k, ih * k);
            const url = c.toDataURL('image/png'); // throws if the canvas were tainted: then keep the background
            const cs = j.cs;
            const box = cloneDoc.createElement('img');
            box.setAttribute('data-cvpdf', 'photo');
            box.alt = '';
            box.style.cssText = 'position:absolute;margin:0;padding:0;border:0;display:block;max-width:none;max-height:none;' +
              // (left/top 0 = the padding box's corner, inside any border: where `cover` places the photo)
              'left:0;top:0;width:' + j.w + 'px;height:' + j.h + 'px;' +
              'border-top-left-radius:' + innerRadius(cs.borderTopLeftRadius, cs.borderLeftWidth) + ';' +
              'border-top-right-radius:' + innerRadius(cs.borderTopRightRadius, cs.borderRightWidth) + ';' +
              'border-bottom-right-radius:' + innerRadius(cs.borderBottomRightRadius, cs.borderRightWidth) + ';' +
              'border-bottom-left-radius:' + innerRadius(cs.borderBottomLeftRadius, cs.borderLeftWidth);
            const done = function () {
              if (cs.position === 'static') j.el.style.position = 'relative';
              j.el.style.backgroundImage = 'none'; // the fill colour stays underneath
              j.el.appendChild(box);
              resolve();
            };
            // html2canvas reads the image's natural size when it parses the clone: it must be decoded.
            box.onload = done;
            box.onerror = function () { resolve(); };
            box.src = url;
          } catch (e) { resolve(); }
        };
        img.onerror = function () { resolve(); };
        img.src = j.src;
      });
    }));
  }

  /**
   * Make html2canvas' clone report text rectangles moved so that its drawn baseline
   * (rect top + h2c) lands on the true baseline (rect top + ascent). Text rectangles are the
   * only thing html2canvas reads through Range.getClientRects (element boxes come from
   * getBoundingClientRect), so nothing else moves.
   */
  function patchCloneTextRects(cloneDoc, metrics) {
    const win = cloneDoc.defaultView;
    if (!win || !win.Range || !metrics || !metrics.size) return;
    const proto = win.Range.prototype;
    const orig = proto.getClientRects;
    const DOMRectCtor = win.DOMRect || (typeof DOMRect === 'function' ? DOMRect : null);
    if (typeof orig !== 'function' || !DOMRectCtor) return;
    const perEl = new WeakMap();
    proto.getClientRects = function () {
      const list = orig.call(this);
      const n = this.startContainer;
      if (!list.length || !n || n.nodeType !== 3 || !n.parentElement) return list;
      const el = n.parentElement;
      let m = perEl.get(el);
      if (m === undefined) {
        m = metrics.get(fontKey(win.getComputedStyle(el))) || null;
        perEl.set(el, m);
      }
      if (!m) return list;
      const out = [];
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        out.push(new DOMRectCtor(r.x, r.y + m.ascent - m.h2c, r.width, r.height));
      }
      return out;
    };
  }

  /* ==========================================================================
     10. The build
     ========================================================================== */

  let queue = Promise.resolve();

  function normaliseArgs(args) {
    args = args && typeof args === 'object' ? args : {};
    const html = typeof args.html === 'string' ? args.html : '';
    if (!/\S/.test(html)) throw new CVPdfError('input');
    const meta = args.meta && typeof args.meta === 'object' ? args.meta : {};
    return {
      html: html,
      paper: args.paper === 'Letter' ? 'Letter' : args.paper === 'A4' ? 'A4' : '',
      filename: args.filename,
      meta: meta,
      onProgress: args.onProgress,
      // Printer-safe margin above the last page's edge (CSS px); see CFG.finalPad.
      finalPad: typeof args.finalPad === 'number' && args.finalPad >= 0 && args.finalPad <= 80 ? args.finalPad : undefined,
      debug: args.debug || null,
    };
  }

  function langTag(lang) {
    const l = typeof lang === 'string' ? lang.trim() : '';
    if (!l || /^en$/i.test(l)) return 'en-GB';
    return /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/i.test(l) ? l : 'en-GB';
  }

  async function build(a) {
    const t0 = Date.now();
    const timings = {};
    report(a.onProgress, 'Preparing');
    if (typeof document === 'undefined' || typeof DOMParser !== 'function') throw new CVPdfError('render', new Error('No DOM'));
    const libsP = loadLibraries();
    libsP.catch(function () { /* handled below */ });
    let frame = null;
    try {
      // Probe the paper from the markup when the caller did not say.
      const paperKey = a.paper || (/data-paper="Letter"/.test(a.html) ? 'Letter' : 'A4');
      const paper = paperFor(paperKey);
      const langAttr = (/<[^>]*class="cv-doc"[^>]*\slang="([A-Za-z-]{2,12})"/.exec(a.html) || [])[1] || 'en';
      frame = await createFrame(paper.w, paper.h, langAttr).catch(function (e) { throw new CVPdfError('render', e); });
      const rootEl = mountCv(frame.doc, a.html, a.debug);
      if (!rootEl.style.width) rootEl.style.width = paper.w + 'px';
      // A root without a sensible width (width:0, a runaway width) is not a CV page: the page
      // size in mm would be infinite or absurd.
      const W = rootEl.offsetWidth;
      if (!(W >= CFG.minWidth && W <= CFG.maxWidth)) throw new CVPdfError('input', new Error('CV width ' + W + ' px'));
      frame.iframe.style.width = W + 'px';
      frame.doc.body.style.width = W + 'px';

      // Fonts in the frame first (layout depends on them). A face that failed, or is still
      // loading after the timeout, ends the export: page breaks and the text layer would be
      // computed with a fallback font and the picture drawn with the real one.
      const specs = collectFontSpecs(rootEl);
      if (fontsSheetMissing(frame.doc, specs)) throw new CVPdfError('fonts');
      await loadFonts(frame.doc, specs);
      if (fontsFailed(frame.doc, specs) || !fontsReady(frame.doc, specs)) throw new CVPdfError('fonts');
      await sleep(CFG.settleMs);
      timings.fonts = Date.now() - t0;

      const pg = paginate(rootEl, { paper: paperKey, finalPad: a.finalPad });
      const pageH = pg.pageHeight;
      const totalH = pg.pages * pageH;
      frame.iframe.style.height = Math.ceil(totalH) + 'px';
      await sleep(0);

      const ctx = makeCtx(rootEl, pageH);
      const runs = buildRuns(ctx, pg.pages);
      const links = collectLinks(ctx, pg.pages);
      timings.layout = Date.now() - t0;

      const libs = await libsP;
      mirrorFontFaces(frame.doc);
      await loadFonts(document, specs);
      if (!fontsReady(document, specs)) throw new CVPdfError('fonts');

      // Page size in mm: the paper's exact size when the CV has the paper's width (always, with
      // CV.render), else the same aspect ratio. 1 CSS px = mmPerPx mm in both directions.
      const mmW = paper.mmW;
      const mmPerPx = mmW / W;
      const mmH = W === paper.w ? paper.mmH : pageH * mmPerPx;
      const doc = new libs.jsPDF({ orientation: 'portrait', unit: 'mm', format: [mmW, mmH], compress: true, putOnlyUsedFonts: true });

      // Raster pages.
      const pageBytes = [];
      let metrics = new Map();
      for (let k = 0; k < pg.pages; k++) {
        report(a.onProgress, 'Rendering page ' + (k + 1) + ' of ' + pg.pages);
        let canvas;
        try {
          canvas = await libs.html2canvas(rootEl, {
            scale: CFG.scale, backgroundColor: '#ffffff', logging: false, useCORS: false, allowTaint: false,
            imageTimeout: 15000, removeContainer: true,
            x: 0, y: k * pageH, width: W, height: pageH,
            windowWidth: W, windowHeight: Math.ceil(totalH), scrollX: 0, scrollY: 0,
            // Fidelity fixes run on html2canvas' private clone once its fonts are in (layout final).
            onclone: function (cloneDoc) {
              return prepareClone(cloneDoc, specs).then(function () {
                if (!(a.debug && a.debug.noMarkerFix)) redrawListMarkers(cloneDoc);
                // Measured now, inside this capture, in the host page as it is right now: the
                // probe's whole-pixel rounding depends on where it lands in the host's flow.
                if (!(a.debug && a.debug.noBaselineFix)) metrics = baselineMetrics(rootEl);
                patchCloneTextRects(cloneDoc, metrics);
                if (!(a.debug && a.debug.noPhotoFix)) return sharpenPhotos(cloneDoc, CFG.scale);
              });
            },
          });
        } catch (e) { throw toUserError(e, 'render'); }
        let jpeg = await canvasToJpeg(canvas, CFG.jpegQuality).catch(function (e) { throw toUserError(e, 'render'); });
        // A very dense page (long bullets in small type) can exceed the size budget: one more
        // pass at a lower quality, from the same canvas, keeps typical files below ~600 KB/page.
        if (jpeg.length > CFG.maxPageBytes) {
          const smaller = await canvasToJpeg(canvas, CFG.jpegFallbackQuality).catch(function () { return null; });
          if (smaller && smaller.length < jpeg.length) jpeg = smaller;
        }
        canvas.width = 0; canvas.height = 0; // release the bitmap early (Safari keeps it otherwise)
        if (k > 0) doc.addPage([mmW, mmH], 'portrait');
        doc.addImage(jpeg, 'JPEG', 0, 0, mmW, mmH, 'cvpage' + (k + 1), 'NONE');
        pageBytes.push(jpeg.length);
      }
      timings.raster = Date.now() - t0;

      // Invisible text layer.
      report(a.onProgress, 'Adding text');
      const visible = a.debug && a.debug.visibleText;
      doc.setFont('helvetica', 'normal');
      if (visible) doc.setTextColor(220, 0, 0);
      const pageTexts = [];
      let current = -1;
      for (const r of runs) {
        if (r.page !== current) { doc.setPage(r.page + 1); current = r.page; }
        const sizePt = ptFromPx(r.fontPx, mmPerPx);
        doc.setFontSize(sizePt);
        // The run's measured width is matched with horizontal scaling (Tz) alone, letter spacing
        // included. Character spacing (Tc) would be closer per letter, but text extractors
        // (pdf.js, pdfminer, PDFBox - i.e. most ATS parsers) read a gap of more than ~0.1 em
        // between letters as a word break: a tracked heading would come out as "E X P E R I E N C E".
        const natural = doc.getStringUnitWidth(r.pdfText, { doKerning: false }) * sizePt / doc.internal.scaleFactor;
        const target = (r.right - r.left) * mmPerPx;
        let hs = natural > 0 ? target / natural : 1;
        if (!isFinite(hs) || hs <= 0) hs = 1;
        hs = Math.min(4, Math.max(0.25, hs));
        doc.text(r.pdfText, r.left * mmPerPx, (r.baseline - r.page * pageH) * mmPerPx, {
          renderingMode: visible ? 'fill' : 'invisible', baseline: 'alphabetic',
          horizontalScale: Math.round(hs * 1000) / 1000,
        });
        (pageTexts[r.page] = pageTexts[r.page] || []).push(r.pdfText);
      }

      // Link annotations.
      for (const l of links) {
        doc.setPage(l.page + 1);
        doc.link(l.left * mmPerPx, (l.top - l.page * pageH) * mmPerPx, l.width * mmPerPx, l.height * mmPerPx, { url: l.url });
      }

      // Metadata.
      const meta = a.meta;
      const author = typeof meta.author === 'string' ? meta.author.trim().slice(0, 200) : '';
      const title = (typeof meta.title === 'string' && meta.title.trim()) ? meta.title.trim().slice(0, 300) : (author ? author + ' — CV' : 'CV');
      const kw = Array.isArray(meta.keywords) ? meta.keywords.join(', ') : (typeof meta.keywords === 'string' ? meta.keywords : '');
      doc.setProperties({
        title: title,
        author: author,
        subject: (typeof meta.subject === 'string' && meta.subject.trim()) ? meta.subject.trim().slice(0, 300) : 'Curriculum vitae',
        keywords: (kw || ['CV', 'curriculum vitae'].concat(author ? [author] : []).join(', ')).slice(0, 500),
        creator: 'YourCVy',
      });
      try { doc.setLanguage(langTag(meta.lang || langAttr)); } catch (e) { /* optional */ }
      try { doc.viewerPreferences({ DisplayDocTitle: true }); } catch (e) { /* optional */ }

      report(a.onProgress, 'Saving');
      const blob = doc.output('blob');
      timings.total = Date.now() - t0;
      const text = pageTexts.map(function (t) { return (t || []).join('\n'); }).join('\n');
      const result = { blob: blob, pages: pg.pages, text: text, doc: doc };
      if (a.debug) {
        result.debug = {
          pagination: pg, runs: runs.length, links: links.map(function (l) { return { url: l.url, page: l.page }; }),
          pageBytes: pageBytes, timings: timings, paper: paperKey, pageHeightPx: pageH,
          fonts: { frame: fontReport(frame.doc, specs), host: fontReport(document, specs) },
          runList: a.debug.runs ? runs : undefined,
          baselineMetrics: Array.from(metrics.values()),
        };
      }
      return result;
    } catch (e) {
      throw toUserError(e, 'render');
    } finally {
      if (frame && frame.iframe && !(a.debug && a.debug.keepFrame)) frame.iframe.remove();
    }
  }

  /** Run builds one after another (a double click must not render two CVs at once). */
  function enqueue(fn) {
    const run = queue.then(fn, fn);
    queue = run.then(function () {}, function () {});
    return run;
  }

  /** Build the PDF without downloading it. Resolves { blob, pages, text }. */
  function buildPDF(args) {
    let a;
    try { a = normaliseArgs(args); } catch (e) { return Promise.reject(toUserError(e, 'input')); }
    return enqueue(function () {
      return build(a).then(function (r) {
        const out = { blob: r.blob, pages: r.pages, text: r.text };
        if (r.debug) out.debug = r.debug;
        return out;
      });
    });
  }

  /** Build the PDF and trigger the browser download. Resolves { pages, bytes }. */
  function exportPDF(args) {
    let a;
    try { a = normaliseArgs(args); } catch (e) { return Promise.reject(toUserError(e, 'input')); }
    const filename = safeFilename(a.filename || (a.meta && a.meta.author ? a.meta.author + ' CV' : 'CV'));
    return enqueue(function () {
      return build(a).then(function (r) {
        return Promise.resolve()
          .then(function () { return r.doc.save(filename, { returnPromise: true }); })
          .catch(function (e) { throw new CVPdfError('save', e); })
          .then(function () { return { pages: r.pages, bytes: r.blob.size }; });
      });
    });
  }

  /** Swap the library URLs (defaults: the self-hosted copies in /assets/vendor/) or the fonts stylesheet. */
  function configure(opts) {
    opts = opts || {};
    if (opts.vendor && typeof opts.vendor === 'object') {
      ['html2canvas', 'jspdf'].forEach(function (k) {
        const v = opts.vendor[k];
        if (v && typeof v.src === 'string') VENDOR[k] = { src: v.src, integrity: typeof v.integrity === 'string' ? v.integrity : '' };
      });
    }
    if (typeof opts.fontsCss === 'string') fontsCssOverride = opts.fontsCss;
  }

  const api = {
    version: VERSION,
    exportPDF: exportPDF,
    buildPDF: buildPDF,
    paginate: paginate,
    textCoverage: textCoverage,
    configure: configure,
    CVPdfError: CVPdfError,
    // exposed for tests and tooling
    _internals: {
      toWinAnsi: toWinAnsi, isWinAnsi: isWinAnsi, safeFilename: safeFilename, safeLinkUrl: safeLinkUrl,
      groupRuns: groupRuns, splitLineIndex: splitLineIndex, ptFromPx: ptFromPx, pageOf: pageOf,
      toUserError: toUserError, langTag: langTag, sizedSvgDataUrl: sizedSvgDataUrl, cleanCss: cleanCss,
      cssUnescape: cssUnescape, CFG: CFG, VENDOR: VENDOR, MESSAGES: MESSAGES,
    },
  };

  root.CVPdf = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
