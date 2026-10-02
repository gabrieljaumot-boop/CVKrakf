/*!
 * YourCVy · cv-core.js
 * The CV template engine: data model, layouts, colour palettes, the demo persona,
 * CV.normalize() and the 18 layout renderers.
 *
 * Pure module: no DOM access, no network, no globals besides `CV`.
 * Works as a classic browser script (window.CV) and in Node (require()).
 *
 * Output contract (see _audit/SPEC.md §4.1):
 *  - render() returns ONE root <div class="cv-doc" …> at the exact paper width.
 *  - No <link>, no <script>. The only <style> lives inside the root and every
 *    selector in it starts with .cv-doc[data-cvid="…"], so nothing leaks.
 *  - All user text goes through esc(). Fonts come from /assets/css/fonts.css.
 *  - Font sizes are multiplied by opts.scale, line heights and vertical rhythm
 *    by the opts.spacing preset; both are applied while the markup is built,
 *    so user text is never rewritten.
 *  - .cv-keep marks blocks the PDF engine must not split, .cv-h marks headings.
 *    Only an entry's header + first bullet is kept together; long entries flow.
 *  - Every text colour meets WCAG AA (4.5:1) on the surface it is drawn on.
 *  - normalize() keeps at most CV.LIMITS entries; CV.normalizeReport(raw)
 *    returns { cv, dropped } so the app can tell the user what was cut.
 */
(function (root) {
  'use strict';

  /* ==========================================================================
     1. Small utilities
     ========================================================================== */

  function deepFreeze(o) {
    if (o && typeof o === 'object' && !Object.isFrozen(o)) {
      Object.freeze(o);
      Object.keys(o).forEach(function (k) { deepFreeze(o[k]); });
    }
    return o;
  }

  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  /** HTML-escape any value. Escaping is all we do: no "garbage" heuristics, so
   *  Greek, Cyrillic, CJK… pass through untouched (audit JS-10). */
  function esc(s) {
    if (s == null) return '';
    let str;
    try { str = typeof s === 'string' ? s : String(s); } catch (e) { return ''; }
    return str.replace(/[&<>"']/g, function (ch) { return ESC_MAP[ch]; });
  }

  /** Escape, keeping the user's line breaks. */
  function escLines(s) { return esc(s).replace(/\n/g, '<br>'); }

  /** Escape and add <wbr> break opportunities after URL/e-mail punctuation so
   *  long addresses wrap cleanly inside narrow columns (and in html2canvas,
   *  which lays out every text node separately). */
  function breakable(s) {
    let out = '', buf = '';
    for (const ch of String(s)) {
      buf += ch;
      if ('/@._?&=-'.indexOf(ch) !== -1) { out += esc(buf) + '<wbr>'; buf = ''; }
    }
    return out + esc(buf);
  }

  const r2 = function (n) { return Math.round(n * 100) / 100; };
  const isObj = function (v) { return v !== null && typeof v === 'object' && !Array.isArray(v); };
  /** Own-property lookup, so option values such as 'constructor' or
   *  '__proto__' can never reach Object.prototype. */
  const own = function (o, k) {
    return typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
  };

  /* ── Colour maths (for readable text on any of the 432 combinations) ── */

  function parseHex(v) {
    if (typeof v !== 'string') return null;
    const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v.trim());
    if (!m) return null;
    let h = m[1];
    if (h.length === 3) h = h.replace(/./g, '$&$&');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  function toHex(rgb) {
    return '#' + rgb.map(function (n) {
      return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    }).join('');
  }
  /** Mix colour a towards b by t (0 = a, 1 = b). Returns #rrggbb. */
  function mix(a, b, t) {
    const A = parseHex(a), B = parseHex(b);
    return toHex(A.map(function (v, i) { return v + (B[i] - v) * t; }));
  }
  function luminance(hex) {
    const W = [0.2126, 0.7152, 0.0722];
    return parseHex(hex).reduce(function (sum, v, i) {
      v /= 255;
      return sum + W[i] * (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    }, 0);
  }
  function contrast(a, b) {
    const x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  const INK = '#16171a';
  const CHALK = '#f5f4f1';
  const WHITE = '#ffffff';
  const BLACK = '#000000';
  /** WCAG AA minimum for body-size text. Every text colour below meets it. */
  const AA = 4.5;
  /** A surface is "dark" when light text reads better on it than dark text. */
  function isDark(bg) { return contrast(CHALK, bg) > contrast(INK, bg); }
  /** Colourfulness (0–255): used to keep the palette's character when a
   *  colour has to be darkened or lightened for contrast. */
  function chroma(hex) { const c = parseHex(hex); return Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]); }
  /** Push fg towards black or white (whichever the surface needs) until it
   *  reaches `min` on bg. If that direction cannot get there (mid-tone
   *  surfaces), the opposite one is tried; failing both, the stronger extreme
   *  is returned, so the result is always the best colour available. */
  function ensureContrast(fg, bg, min) {
    if (contrast(fg, bg) >= min) return fg;
    const first = isDark(bg) ? WHITE : BLACK;
    const targets = [first, first === WHITE ? BLACK : WHITE];
    for (let t = 0; t < targets.length; t++) {
      for (let i = 1; i <= 20; i++) {
        const out = mix(fg, targets[t], i / 20);
        if (contrast(out, bg) >= min) return out;
      }
    }
    return contrast(WHITE, bg) >= contrast(BLACK, bg) ? WHITE : BLACK;
  }
  /** The palette accent if it is readable on `surface`, otherwise the palette's
   *  own sidebar/background colour, otherwise the most colourful of the three
   *  after darkening/lightening it to the minimum (so Ivory stays gold and
   *  Terracotta stays terracotta instead of turning grey).
   *  (The old templates printed cream or pale-green accents on white.) */
  function accentOn(pal, surface, min) {
    min = min || AA;
    const cands = [pal.ac, pal.sidebar, pal.bg];
    for (let i = 0; i < cands.length; i++) if (contrast(cands[i], surface) >= min) return cands[i];
    let best = null;
    cands.forEach(function (col) {
      const fixed = ensureContrast(col, surface, min);
      if (contrast(fixed, surface) < min) return;
      if (!best || chroma(fixed) > chroma(best) + 8) best = fixed;
    });
    return best || ensureContrast(pal.ac, surface, min);
  }
  /** Text colour for a filled shape (tag, badge…): soft ink/chalk when it
   *  reaches AA, otherwise pure black/white (one of which always does). */
  function inkOn(fill) {
    if (contrast(WHITE, fill) >= contrast(BLACK, fill)) return contrast(CHALK, fill) >= AA ? CHALK : WHITE;
    return contrast(INK, fill) >= AA ? INK : BLACK;
  }
  /** Nudge a mid-tone fill (e.g. Linen's #8b7355) darker or lighter until soft
   *  chalk or ink text reads on it at AA. Light-text fills get darker. */
  function readableFill(fill) {
    const toward = contrast(CHALK, fill) >= contrast(INK, fill) ? BLACK : WHITE;
    let out = fill;
    for (let i = 1; i <= 12 && Math.max(contrast(CHALK, out), contrast(INK, out)) < AA; i++) out = mix(fill, toward, i * 0.06);
    return out;
  }
  /** Darken a colour until white text reaches `min` on it (a clearly dark panel). */
  function deepen(col, min) {
    let out = col;
    for (let i = 1; i <= 14 && contrast(WHITE, out) < min; i++) out = mix(col, BLACK, i * 0.06);
    return out;
  }
  /**
   * Colour of a header band that has to stand out from the page below it.
   * The palette's sidebar colour is used when it is clearly distinct from the
   * page. On pale palettes (Snow, Ivory, Linen…) it is almost the page colour,
   * so the band would vanish:
   *  - bold (design-led layouts): a solid band made from the accent, light
   *    accents carrying ink text (Ivory → gold), others deepened until white
   *    text reads at 7:1 (Snow → charcoal, Linen → brown);
   *  - quiet (simple layouts): an accent tint just strong enough to be seen.
   * Dark pages keep their (darker) sidebar band unless it is truly invisible.
   */
  function bandColour(pal, page, bold) {
    const min = isDark(page) || !bold ? 1.15 : 1.3;
    if (contrast(pal.sidebar, page) >= min) return pal.sidebar;
    if (bold) return contrast(INK, pal.ac) >= 7 ? pal.ac : deepen(pal.ac, 7);
    for (let t = 0.85; t >= 0.3; t -= 0.05) {
      const tint = mix(pal.ac, page, t);
      if (contrast(tint, page) >= 1.25) return tint;
    }
    return mix(pal.ac, page, 0.3);
  }

  /** A "tone" is the set of colours used on one surface of a layout. */
  function makeTone(surface, pal) {
    const dark = isDark(surface);
    let text = dark ? CHALK : INK;
    // Mid-tone surfaces (Terracotta, Bauhaus…) get pure black/white for maximum contrast.
    if (contrast(text, surface) < 7) text = dark ? WHITE : BLACK;
    // Text accent (headings, job titles, company lines, labels): AA for small text.
    const acc = accentOn(pal, surface, AA);
    // Rules, bars and markers carry no text, so the true palette accent is
    // kept whenever it is at least clearly visible on the surface.
    const deco = contrast(pal.ac, surface) >= 1.7 ? pal.ac : acc;
    return {
      bg: surface,
      dark: dark,
      text: text,
      muted: ensureContrast(mix(text, surface, dark ? 0.3 : 0.32), surface, 4.6),
      // Quietest text colour (labels such as "Date of birth:"), still AA.
      faint: ensureContrast(mix(text, surface, 0.55), surface, AA),
      line: mix(text, surface, dark ? 0.8 : 0.87),
      soft: mix(text, surface, dark ? 0.88 : 0.93),
      tint: mix(text, surface, dark ? 0.95 : 0.975),
      acc: acc,
      deco: deco,
      accLine: mix(deco, surface, 0.55),
      accSoft: mix(deco, surface, 0.86),
    };
  }

  /* ==========================================================================
     2. Static data: paper, languages, headings, fonts, palettes, layouts
     ========================================================================== */

  const PAPER = {
    A4: { w: 794, h: 1123, mmW: 210, mmH: 297 },
    Letter: { w: 816, h: 1056, mmW: 215.9, mmH: 279.4 },
  };

  const LANGS = [
    { code: 'en', label: 'English', name: 'English' },
    { code: 'de', label: 'Deutsch', name: 'German' },
    { code: 'fr', label: 'Français', name: 'French' },
    { code: 'es', label: 'Español', name: 'Spanish' },
    { code: 'it', label: 'Italiano', name: 'Italian' },
    { code: 'nl', label: 'Nederlands', name: 'Dutch' },
    { code: 'pt', label: 'Português', name: 'Portuguese' },
  ];
  const LANG_CODES = LANGS.map(function (l) { return l.code; });

  /** Every heading or label any template prints, in the 7 heading languages. */
  const HEADINGS = {
    en: {
      profile: 'Profile', experience: 'Experience', experienceFull: 'Professional experience',
      experienceContinued: 'Experience (continued)', education: 'Education', skills: 'Skills',
      competencies: 'Core competencies', languages: 'Languages', contact: 'Contact',
      personal: 'Personal details', additional: 'Additional information', cv: 'Curriculum Vitae',
      photo: 'Photo', dateOfBirth: 'Date of birth', nationality: 'Nationality',
      workPermit: 'Right to work', availability: 'Availability', email: 'Email', phone: 'Phone',
      location: 'Location', linkedin: 'LinkedIn', website: 'Website',
    },
    de: {
      profile: 'Profil', experience: 'Berufserfahrung', experienceFull: 'Berufserfahrung',
      experienceContinued: 'Berufserfahrung (Fortsetzung)', education: 'Ausbildung', skills: 'Kenntnisse',
      competencies: 'Kernkompetenzen', languages: 'Sprachen', contact: 'Kontakt',
      personal: 'Persönliche Daten', additional: 'Weitere Angaben', cv: 'Lebenslauf',
      photo: 'Foto', dateOfBirth: 'Geburtsdatum', nationality: 'Staatsangehörigkeit',
      workPermit: 'Arbeitserlaubnis', availability: 'Verfügbarkeit', email: 'E-Mail', phone: 'Telefon',
      location: 'Wohnort', linkedin: 'LinkedIn', website: 'Website',
    },
    fr: {
      profile: 'Profil', experience: 'Expérience professionnelle', experienceFull: 'Expérience professionnelle',
      experienceContinued: 'Expérience professionnelle (suite)', education: 'Formation', skills: 'Compétences',
      competencies: 'Compétences clés', languages: 'Langues', contact: 'Contact',
      personal: 'Informations personnelles', additional: 'Informations complémentaires', cv: 'Curriculum vitae',
      photo: 'Photo', dateOfBirth: 'Date de naissance', nationality: 'Nationalité',
      workPermit: 'Permis de travail', availability: 'Disponibilité', email: 'E-mail', phone: 'Téléphone',
      location: 'Lieu de résidence', linkedin: 'LinkedIn', website: 'Site web',
    },
    es: {
      profile: 'Perfil', experience: 'Experiencia laboral', experienceFull: 'Experiencia profesional',
      experienceContinued: 'Experiencia laboral (continuación)', education: 'Formación', skills: 'Competencias',
      competencies: 'Competencias clave', languages: 'Idiomas', contact: 'Contacto',
      personal: 'Datos personales', additional: 'Información adicional', cv: 'Currículum vítae',
      photo: 'Foto', dateOfBirth: 'Fecha de nacimiento', nationality: 'Nacionalidad',
      workPermit: 'Permiso de trabajo', availability: 'Disponibilidad', email: 'Correo electrónico',
      phone: 'Teléfono', location: 'Lugar de residencia', linkedin: 'LinkedIn', website: 'Sitio web',
    },
    it: {
      profile: 'Profilo', experience: 'Esperienza professionale', experienceFull: 'Esperienza professionale',
      experienceContinued: 'Esperienza professionale (segue)', education: 'Istruzione e formazione',
      skills: 'Competenze', competencies: 'Competenze chiave', languages: 'Lingue', contact: 'Contatti',
      personal: 'Dati personali', additional: 'Ulteriori informazioni', cv: 'Curriculum vitae',
      photo: 'Foto', dateOfBirth: 'Data di nascita', nationality: 'Nazionalità',
      workPermit: 'Permesso di lavoro', availability: 'Disponibilità', email: 'E-mail', phone: 'Telefono',
      location: 'Residenza', linkedin: 'LinkedIn', website: 'Sito web',
    },
    nl: {
      profile: 'Profiel', experience: 'Werkervaring', experienceFull: 'Werkervaring',
      experienceContinued: 'Werkervaring (vervolg)', education: 'Opleiding', skills: 'Vaardigheden',
      competencies: 'Kerncompetenties', languages: 'Talen', contact: 'Contact',
      personal: 'Persoonlijke gegevens', additional: 'Aanvullende informatie', cv: 'Curriculum vitae',
      photo: 'Foto', dateOfBirth: 'Geboortedatum', nationality: 'Nationaliteit',
      workPermit: 'Werkvergunning', availability: 'Beschikbaarheid', email: 'E-mail', phone: 'Telefoon',
      location: 'Woonplaats', linkedin: 'LinkedIn', website: 'Website',
    },
    pt: {
      profile: 'Perfil', experience: 'Experiência profissional', experienceFull: 'Experiência profissional',
      experienceContinued: 'Experiência profissional (continuação)', education: 'Formação',
      skills: 'Competências', competencies: 'Competências-chave', languages: 'Idiomas', contact: 'Contacto',
      personal: 'Dados pessoais', additional: 'Informações adicionais', cv: 'Curriculum vitae',
      photo: 'Fotografia', dateOfBirth: 'Data de nascimento', nationality: 'Nacionalidade',
      workPermit: 'Autorização de trabalho', availability: 'Disponibilidade', email: 'E-mail',
      phone: 'Telefone', location: 'Residência', linkedin: 'LinkedIn', website: 'Website',
    },
  };

  /** Font override options (opts.font). Families are self-hosted in fonts.css
   *  or are system fonts; the stacks end in safe generics. */
  const FONT_STACKS = {
    'DM Sans': "'DM Sans',Arial,Helvetica,sans-serif",
    'EB Garamond': "'EB Garamond',Georgia,'Times New Roman',serif",
    'Georgia': "Georgia,'Times New Roman',serif",
    'Playfair Display': "'Playfair Display',Georgia,'Times New Roman',serif",
    'Space Mono': "'Space Mono','Courier New',monospace",
    'Arial': 'Arial,Helvetica,sans-serif',
    'Times New Roman': "'Times New Roman',Times,serif",
  };
  const FONTS = Object.keys(FONT_STACKS).map(function (id) { return { id: id, label: id, stack: FONT_STACKS[id] }; });
  const SANS = FONT_STACKS['DM Sans'];
  const SERIF = FONT_STACKS['EB Garamond'];
  const MONO = FONT_STACKS['Space Mono'];
  const DISPLAY = FONT_STACKS['Playfair Display'];

  /** opts.spacing presets: line-height multiplier and vertical-rhythm multiplier. */
  const SPACING = {
    compact: { lh: 0.9, gap: 0.7 },
    normal: { lh: 1, gap: 1 },
    relaxed: { lh: 1.12, gap: 1.3 },
  };

  // 24 palettes. Ids and colours are unchanged from v1 (saved links keep working).
  const PALETTES = [
    { id: 'snow', name: 'Snow', bg: '#f8f8f8', sidebar: '#f0f0f0', ac: '#222222', dark: false, family: 'light' },
    { id: 'linen', name: 'Linen', bg: '#faf8f5', sidebar: '#f0ece4', ac: '#8b7355', dark: false, family: 'light' },
    { id: 'frost', name: 'Frost', bg: '#eef4fd', sidebar: '#dceefb', ac: '#2563eb', dark: false, family: 'light' },
    { id: 'sage', name: 'Sage', bg: '#f0f4f0', sidebar: '#dce8dc', ac: '#2d6a4f', dark: false, family: 'light' },
    { id: 'blush', name: 'Blush', bg: '#fdf4f4', sidebar: '#f9e4e4', ac: '#c0392b', dark: false, family: 'light' },
    { id: 'ivory', name: 'Ivory', bg: '#fffff8', sidebar: '#f5f5e8', ac: '#c9a84c', dark: false, family: 'light' },
    { id: 'slate', name: 'Slate', bg: '#e8ecef', sidebar: '#d0d8e0', ac: '#334155', dark: false, family: 'mid' },
    { id: 'clay', name: 'Clay', bg: '#ede8dc', sidebar: '#ddd4c0', ac: '#7c5c3a', dark: false, family: 'mid' },
    { id: 'dusk', name: 'Dusk', bg: '#e8e4f0', sidebar: '#d4cce8', ac: '#5b4b8a', dark: false, family: 'mid' },
    { id: 'seafoam', name: 'Seafoam', bg: '#e4f2f0', sidebar: '#c8e8e4', ac: '#0d7377', dark: false, family: 'mid' },
    { id: 'navy', name: 'Navy', bg: '#1e3a5f', sidebar: '#162c4a', ac: '#c9a84c', dark: true, family: 'dark' },
    { id: 'forest', name: 'Forest', bg: '#1b4332', sidebar: '#143326', ac: '#95d5b2', dark: true, family: 'dark' },
    { id: 'charcoal', name: 'Charcoal', bg: '#2c2c2c', sidebar: '#1e1e1e', ac: '#d4af37', dark: true, family: 'dark' },
    { id: 'cobalt', name: 'Cobalt', bg: '#1a237e', sidebar: '#111660', ac: '#ffca28', dark: true, family: 'dark' },
    { id: 'burgundy', name: 'Burgundy', bg: '#4a0e0e', sidebar: '#350a0a', ac: '#d4af37', dark: true, family: 'dark' },
    { id: 'midnight', name: 'Midnight', bg: '#0d1b2a', sidebar: '#081522', ac: '#a8dadc', dark: true, family: 'dark' },
    { id: 'obsidian', name: 'Obsidian', bg: '#0a0a0a', sidebar: '#111111', ac: '#c9a84c', dark: true, family: 'dark' },
    { id: 'dynasty', name: 'Dynasty', bg: '#1a0a2e', sidebar: '#110720', ac: '#d4af37', dark: true, family: 'dark' },
    { id: 'noir', name: 'Noir', bg: '#111111', sidebar: '#1a1a1a', ac: '#e8e8e8', dark: true, family: 'dark' },
    { id: 'crimson', name: 'Crimson', bg: '#7b0d1e', sidebar: '#5c0a16', ac: '#f5e6d3', dark: true, family: 'dark' },
    { id: 'bauhaus', name: 'Bauhaus', bg: '#e8d44d', sidebar: '#d4c035', ac: '#1a1a1a', dark: false, family: 'bold' },
    { id: 'terracotta', name: 'Terracotta', bg: '#e07a5f', sidebar: '#cc6040', ac: '#f4f1de', dark: false, family: 'bold' },
    { id: 'neon', name: 'Neon', bg: '#0d0d0d', sidebar: '#1a1a1a', ac: '#39ff14', dark: true, family: 'bold' },
    { id: 'violet', name: 'Violet', bg: '#2c0f3e', sidebar: '#1f0a2c', ac: '#f7c948', dark: true, family: 'bold' },
  ];

  /** Layout metadata. desc / features / bestFor describe what the renderer
   *  really draws (they are reused on the template pages).
   *  atsTier: 1 single column (safest for job portals), 2 clean two-column or
   *  sidebar (usually fine), 3 design-first (best sent to a person). */
  const LAYOUT_DATA = [
    ['sidebar-l', 'Sidebar Left', 'sidebar', true, 2, 'navy',
      'Full-height colour sidebar on the left, white content column on the right.',
      ['Name, optional photo and contact details at the top of a colour sidebar', 'Skills, languages and personal details listed in the sidebar', 'Wide white column for profile, experience and education'],
      'Most industries; professional and managerial roles'],
    ['sidebar-r', 'Sidebar Right', 'sidebar', true, 2, 'slate',
      'Wide main column with your name on top and a colour sidebar on the right.',
      ['Light, large name with a contact row underneath', 'Wide main column for profile, experience and education', 'Right-hand colour sidebar for an optional photo, skills, languages and personal details'],
      'Tech, finance and consulting'],
    ['timeline', 'Timeline', 'simple', false, 2, 'frost',
      'Dates in their own column beside a vertical accent rule.',
      ['Dates in a separate column beside a vertical accent rule', 'Skill tags and languages in a tinted side column', 'Light, airy name header with a contact row'],
      'Experienced professionals who want to show career progression'],
    ['centered', 'Centred Header', 'simple', false, 1, 'linen',
      'Centred name and contact details over one full-width column.',
      ['Centred name, job title and contact row', 'Single column: every section in reading order', 'Skill tags and an inline list of languages'],
      'Conservative sectors such as law, finance and HR; online job portals'],
    ['twoCol', 'Two Column', 'simple', false, 2, 'sage',
      'Colour header band over two equal columns of content.',
      ['Colour header band with contact details on the right', 'Centred profile strip under the header', 'Two equal columns: experience flows across both, then education, skills and languages'],
      'Experienced candidates with a lot to fit on the page'],
    ['minimal', 'Minimal Clean', 'simple', true, 2, 'snow',
      'Thin accent line, light type and plenty of white space.',
      ['Thin accent line along the top edge', 'Optional round photo at the top right', 'Contact row with small icons', 'Skills and languages in a quiet side column'],
      'Design, creative and modern office roles'],
    ['photo-top', 'Photo Header', 'design', true, 2, 'midnight',
      'Large photo next to your name in a bold colour header.',
      ['Large photo beside your name in a colour header band', 'Contact row with icons', 'White main column with a light side column for skills and languages'],
      'Client-facing roles such as sales, PR and hospitality; countries where a photo is expected'],
    ['executive', 'Executive', 'simple', false, 2, 'ivory',
      'Formal Garamond serif, centred masthead and ruled ornaments.',
      ['EB Garamond serif throughout', 'Centred masthead with diamond separators', 'Ornamental ruled section headings and a dates column', 'Core competencies list in a side column'],
      'Senior leaders, directors and other senior appointments'],
    ['creative', 'Creative Block', 'design', true, 3, 'terracotta',
      'Bold colour block header with geometric shapes and skill tags.',
      ['Colour block header with geometric shapes', 'Optional round photo beside your name', 'Filled skill tags in a tinted side column'],
      'Design, media, marketing and other creative roles'],
    ['academic', 'Academic', 'simple', false, 1, 'linen',
      'Double rules, Garamond serif and a dates column in one column.',
      ['Double horizontal rules framing a centred header', 'EB Garamond serif type', 'Dates column for experience and education', 'Single column with inline skills and languages'],
      'Researchers, lecturers, scientists and graduates'],
    ['tech', 'Tech Terminal', 'design', false, 3, 'midnight',
      'Dark terminal window with monospace type and code-style details.',
      ['Always-dark terminal window with a title bar', 'Space Mono monospace type', 'Code-style contact details', 'Roles shown as code blocks'],
      'Software engineers, DevOps and data roles at tech companies'],
    ['compact', 'Compact Dense', 'simple', false, 2, 'slate',
      'Small type and three columns to fit a lot on one page.',
      ['Three-column body: experience, education and skills', 'Compact type and tight spacing', 'Colour header band with contact details'],
      'Experienced candidates who need to fit a lot on one or two pages'],
    ['infographic', 'Infographic', 'design', true, 3, 'cobalt',
      'Extra-large name, timeline markers and visual language levels.',
      ['Extra-large name in a colour header', 'Experience on a timeline with markers', 'Skill tags', 'Language-level dots when you add a CEFR level (A1–C2)'],
      'UX and UI designers, marketers and other creative roles'],
    ['card', 'Card Layout', 'design', true, 3, 'frost',
      'Every section in its own rounded card on a tinted page.',
      ['Each section and each role in its own rounded card', 'Soft shadows on a tinted background', 'Two-column card grid'],
      'Product managers, start-ups and modern tech companies'],
    ['magazine', 'Magazine', 'design', false, 2, 'blush',
      'Editorial style with a huge serif name and a pull-quote profile.',
      ['Huge Playfair Display name', 'Pull-quote profile with a large first letter', 'Strong horizontal rules between roles'],
      'Journalism, publishing, communications and PR'],
    ['split', 'Split Screen', 'sidebar', true, 2, 'charcoal',
      'Dark colour panel on the left, light content area on the right.',
      ['Full-height dark panel for photo, contact details, skills and languages', 'Light content area with a large name', 'Strong contrast between the two halves'],
      'Bold personalities, creative directors and designers'],
    ['badge', 'Badge Style', 'design', true, 2, 'forest',
      'Your name in a colour banner with a slanted edge.',
      ['Colour banner with a slanted bottom edge', 'Optional round photo beside your name', 'Light body with a tinted side column, even with dark colour schemes'],
      'Sales, events, hospitality and other outward-facing roles'],
    ['euro', 'European Classic', 'simple', true, 1, 'frost',
      'Traditional European format: photo top left, dates column, optional personal details.',
      ['Photo slot at the top left', 'Contact details plus optional date of birth, nationality, work permit and availability', 'Dates column for experience and education', 'Single column with skills and language skills'],
      'Applications in Germany, Austria, Switzerland and much of continental Europe'],
  ];
  const LAYOUTS = LAYOUT_DATA.map(function (d) {
    return {
      id: d[0], name: d[1], group: d[2], photo: d[3], atsTier: d[4], defaultPalette: d[5],
      desc: d[6], featureList: d[7], features: d[7].join(' · '), bestFor: d[8],
    };
  });

  /* ==========================================================================
     3. Demo persona (fictional; no real employers, schools or brands)
     ========================================================================== */

  /** ASCII-only base64 (used once, to build the demo avatar data URL). */
  function base64Ascii(str) {
    const T = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let out = '';
    for (let i = 0; i < str.length; i += 3) {
      const a = str.charCodeAt(i), b = str.charCodeAt(i + 1), c = str.charCodeAt(i + 2);
      const n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out += T[(n >> 18) & 63] + T[(n >> 12) & 63] + (isNaN(b) ? '=' : T[(n >> 6) & 63]) + (isNaN(c) ? '=' : T[n & 63]);
    }
    return out;
  }

  // Illustrated (not photographic) avatar for preview images. Square, so it
  // crops well into circles, rounded squares and portrait frames.
  const DEMO_AVATAR_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240">' +
    '<rect width="240" height="240" fill="#e8ded2"/>' +
    '<circle cx="206" cy="30" r="78" fill="#dfd1c1"/>' +
    '<path d="M60 236c0-68 22-112 60-118 38 6 60 50 60 118z" fill="#6e4b31"/>' +
    '<path d="M34 240c6-40 38-62 86-62s80 22 86 62z" fill="#2f5f63"/>' +
    '<path d="M98 176l22 26 22-26z" fill="#f3ede4"/>' +
    '<path d="M106 146h28v30c0 9-6 15-14 15s-14-6-14-15z" fill="#dda882"/>' +
    '<ellipse cx="120" cy="112" rx="37" ry="44" fill="#efc39d"/>' +
    '<path d="M80 122c-4-44 16-70 42-70 30 0 46 24 40 64-6-22-20-36-40-38-14 8-28 20-42 44z" fill="#7d5639"/>' +
    '<path d="M95 107q8-5 16-1M129 106q8-4 16 1" stroke="#5b3c26" stroke-width="3" fill="none" stroke-linecap="round"/>' +
    '<circle cx="104" cy="118" r="3.6" fill="#33241a"/><circle cx="136" cy="118" r="3.6" fill="#33241a"/>' +
    '<circle cx="97" cy="131" r="6" fill="#e59f86" opacity=".45"/><circle cx="143" cy="131" r="6" fill="#e59f86" opacity=".45"/>' +
    '<path d="M117 122q3 8-1 11" stroke="#c98f6d" stroke-width="2.4" fill="none" stroke-linecap="round"/>' +
    '<path d="M109 139q11 9 22 0" stroke="#a9604c" stroke-width="3" fill="none" stroke-linecap="round"/>' +
    '</svg>';
  const DEMO_PHOTO = 'data:image/svg+xml;base64,' + base64Ascii(DEMO_AVATAR_SVG);

  const DEMO = {
    name: 'Lena Hoffmann',
    title: 'Product Designer',
    email: 'lena.hoffmann@example.com',
    phone: '+31 6 1234 5678',
    location: 'Amsterdam, Netherlands',
    linkedin: 'linkedin.com/in/lena-hoffmann-example',
    website: '',
    dateOfBirth: '', nationality: '', workPermit: '', availability: '',
    summary: 'Product designer with eight years’ experience making banking and mobility services clear and accessible. I lead design from early research to launch, build design systems that scale and work closely with engineers to ship.',
    experience: [
      {
        title: 'Senior Product Designer', company: 'Bright Harbour Bank', location: 'Amsterdam', period: '2021 – Present',
        bullets: [
          'Redesigned mobile onboarding, cutting drop-off by 31% in four markets',
          'Built the bank’s design system, now used by nine product teams',
          'Introduced monthly usability tests: more than 120 sessions so far',
          'Mentor two designers and lead the fortnightly design critique',
        ],
      },
      {
        title: 'Product Designer', company: 'Coastline Mobility', location: 'Rotterdam', period: '2018 – 2021',
        bullets: [
          'Designed the journey planner used by 1.2 million riders a month',
          'Added live step-free access information for 300 stations',
          'Cut ticketing support requests by 22% with clearer fare information',
        ],
      },
      {
        title: 'UX Designer', company: 'Northwind Studio', location: 'Berlin', period: '2016 – 2018',
        bullets: [
          'Delivered research and prototypes for 12 retail and public-sector clients',
          'Ran co-design workshops with customers, staff and stakeholders',
          'Wrote the studio’s accessibility checklist, used on every project',
        ],
      },
    ],
    education: [
      { degree: 'MSc Human-Computer Interaction', institution: 'Rhine Valley University', period: '2014 – 2016', detail: 'Distinction · Thesis on trust in digital banking' },
      { degree: 'BA Communication Design', institution: 'North Sea Academy of Arts', period: '2011 – 2014', detail: '' },
    ],
    skills: ['User research', 'Interaction design', 'Prototyping', 'Design systems', 'Accessibility (WCAG 2.2)',
      'Usability testing', 'Information architecture', 'Service design', 'Workshop facilitation', 'HTML & CSS'],
    languages: ['German (Native)', 'English (C2)', 'Dutch (B1)'],
    sections: [
      {
        title: 'Projects',
        items: [
          'Open Pattern Library: volunteer maintainer of a free, accessible UI library',
          'Fare Clarity: talk on plain-language pricing at a UX meet-up (2023)',
        ],
      },
    ],
    photo: '',
    lang: 'en',
  };

  /* ==========================================================================
     4. CV.normalize — coerce ANY input to the canonical shape. Never throws.
     ========================================================================== */

  const PHOTO_RX = /^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/;
  const MAX_PHOTO_CHARS = 1500000;     // app downscales to ≤ ~120 KB; this is only a safety net
  const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/g;
  // C0 controls except \t and \n, DEL, zero-width space and BOM.
  const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F\u200B\uFEFF]/g;
  const BULLET_MARKER = /^(?:[•●▪◦·‣∙○■□➤►▶✓✔*>]|-|–|—)\s+/u;

  /** Read a property without letting a hostile getter throw. */
  function get(o, k) {
    try { return o == null ? undefined : o[k]; } catch (e) { return undefined; }
  }
  /** First value among keys that is not null/undefined/'' (for aliases). */
  function pick(o, keys) {
    for (let i = 0; i < keys.length; i++) {
      const v = get(o, keys[i]);
      if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) return v;
    }
    return undefined;
  }

  /** A string, or a finite number as text; anything else (NaN, Infinity,
   *  booleans, symbols…) is ''. Coerced JS values never become CV text. */
  function scalarText(x) {
    return typeof x === 'string' ? x : typeof x === 'number' && isFinite(x) ? String(x) : '';
  }

  /** Text-ish value of an object (e.g. {name:'Figma', level:3} → 'Figma (3)'). */
  function objectText(o) {
    const lead = pick(o, ['name', 'title', 'label', 'language', 'skill', 'text', 'value', 'degree']);
    const extra = pick(o, ['level', 'fluency', 'proficiency']);
    const desc = pick(o, ['description', 'detail', 'details', 'summary']);
    let s = scalarText(lead);
    const ex = scalarText(extra);
    if (s && ex) s += ' (' + ex + ')';
    if (typeof desc === 'string' && desc.trim()) s = s ? s + ' — ' + desc : desc;
    return s;
  }

  /** Clean one text value. multiline keeps (at most double) line breaks. */
  function cleanText(v, max, multiline) {
    if (v == null) return '';
    let s;
    if (typeof v === 'string' || typeof v === 'number') s = scalarText(v);
    else if (typeof v === 'boolean') s = '';
    else if (Array.isArray(v)) {
      s = v.slice(0, 50).map(function (x) {
        return isObj(x) ? objectText(x) : scalarText(x);
      }).filter(function (x) { return x && x.trim(); }).join(multiline ? '\n' : ', ');
    } else if (isObj(v)) s = objectText(v);
    else s = '';
    if (typeof s.normalize === 'function') { try { s = s.normalize('NFC'); } catch (e) { /* keep */ } }
    s = s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(CONTROL_CHARS, '').replace(BIDI_CONTROLS, '');
    // Lone surrogates (broken PDFs) become U+FFFD instead of corrupting output.
    s = s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, function (m) { return m.length === 2 ? m : '\uFFFD'; });
    if (multiline) {
      s = s.split('\n').map(function (l) { return l.replace(/[ \u00A0]+/g, ' ').trim(); }).join('\n').replace(/\n{3,}/g, '\n\n');
    } else {
      s = s.replace(/\s+/g, ' ');
    }
    s = s.trim();
    if (s.length > max) {
      // cut on a code-point boundary
      s = Array.from(s.slice(0, max + 1)).join('').slice(0, max);
      if (/[\uD800-\uDBFF]$/.test(s)) s = s.slice(0, -1);
      s = s.trim();
    }
    return s;
  }

  /** Split a string on separators, ignoring separators inside parentheses
   *  (so "German (C1, written)" stays one item). */
  function splitList(s, seps) {
    const out = [];
    let depth = 0, buf = '';
    for (const ch of s) {
      if (ch === '(' || ch === '[') depth++;
      else if ((ch === ')' || ch === ']') && depth > 0) depth--;
      if (depth === 0 && seps.indexOf(ch) !== -1) { out.push(buf); buf = ''; }
      else buf += ch;
    }
    out.push(buf);
    return out;
  }

  /**
   * Coerce to an array of clean strings.
   * mode 'tags'  – strings split on new lines, commas, semicolons, bullets, pipes; de-duplicated
   * mode 'lines' – strings split on new lines (and " • " inline bullets)
   */
  function strList(v, max, maxItems, mode) {
    let arr;
    if (v == null) arr = [];
    else if (Array.isArray(v)) arr = v;
    else if (typeof v === 'string') arr = [v];
    else if (isObj(v)) {
      // {technical:[…], soft:[…]} or a single {name:…} object
      const t = objectText(v);
      arr = t ? [t] : Object.keys(v).slice(0, 20).map(function (k) { return get(v, k); });
    } else if (typeof v === 'number') arr = [v];
    else arr = [];

    const flat = [];
    for (let i = 0; i < arr.length && flat.length < maxItems * 4; i++) {
      const x = arr[i];
      if (Array.isArray(x)) { x.slice(0, 100).forEach(function (y) { flat.push(y); }); continue; }
      if (typeof x === 'string') {
        const parts = mode === 'tags'
          ? splitList(x, '\n,;•|')
          : x.split(/\r?\n|\s•\s/);
        parts.forEach(function (p) { flat.push(p); });
        continue;
      }
      flat.push(x);
    }

    const out = [], seen = {};
    for (let i = 0; i < flat.length && out.length < maxItems; i++) {
      let s = cleanText(isObj(flat[i]) ? objectText(flat[i]) : flat[i], max, false);
      s = s.replace(BULLET_MARKER, '').trim();
      if (!s) continue;
      if (mode === 'tags') {
        const key = s.toLocaleLowerCase();
        if (seen[key]) continue;
        seen[key] = true;
      }
      out.push(s);
    }
    return out;
  }

  /** Arrays of entries: accept an array, a single object, or a string.
   *  Raw input is pre-capped at twice the limit (empty entries are dropped later). */
  function entryArray(v, fromString, max) {
    if (Array.isArray(v)) return v.slice(0, max * 2);
    if (isObj(v)) return [v];
    if (typeof v === 'string' && v.trim()) return fromString(v);
    return [];
  }

  function joinPeriod(o) {
    const s = cleanText(pick(o, ['start', 'startDate', 'from', 'begin']), 40);
    const e = cleanText(pick(o, ['end', 'endDate', 'to', 'until']), 40);
    return s && e ? s + ' – ' + e : (s || e);
  }

  function normExperience(v, L) {
    return entryArray(v, function (s) { return [{ bullets: s }]; }, L.experience).map(function (e) {
      if (typeof e === 'string') e = { title: e };
      if (!isObj(e)) return null;
      const out = {
        title: cleanText(pick(e, ['title', 'role', 'position', 'jobTitle', 'job_title']), 200),
        company: cleanText(pick(e, ['company', 'employer', 'organisation', 'organization', 'org']), 200),
        location: cleanText(pick(e, ['location', 'city', 'place']), 120),
        period: cleanText(pick(e, ['period', 'dates', 'date', 'duration']), 80) || joinPeriod(e),
        bullets: strList(pick(e, ['bullets', 'highlights', 'achievements', 'responsibilities', 'description', 'details', 'points']), 1000, L.bullets, 'lines'),
      };
      return out.title || out.company || out.location || out.period || out.bullets.length ? out : null;
    }).filter(Boolean).slice(0, L.experience);
  }

  function normEducation(v, L) {
    return entryArray(v, function (s) {
      return s.split(/\r?\n/).map(function (l) { return { degree: l }; });
    }, L.education).map(function (e) {
      if (typeof e === 'string') e = { degree: e };
      if (!isObj(e)) return null;
      const out = {
        degree: cleanText(pick(e, ['degree', 'qualification', 'title', 'course', 'name']), 250),
        institution: cleanText(pick(e, ['institution', 'school', 'university', 'college', 'issuer', 'provider', 'organisation', 'organization']), 250),
        period: cleanText(pick(e, ['period', 'dates', 'date', 'year', 'duration']), 80) || joinPeriod(e),
        detail: cleanText(pick(e, ['detail', 'details', 'grade', 'description', 'notes', 'honours', 'honors']), 600),
      };
      return out.degree || out.institution || out.period || out.detail ? out : null;
    }).filter(Boolean).slice(0, L.education);
  }

  function normSections(v, L) {
    let arr;
    if (Array.isArray(v)) arr = v.slice(0, L.sections * 2);
    else if (isObj(v)) arr = Object.keys(v).slice(0, L.sections * 2).map(function (k) { return { title: k, items: get(v, k) }; });
    else arr = [];
    return arr.map(function (s) {
      if (!isObj(s)) return null;
      const items = strList(pick(s, ['items', 'bullets', 'entries', 'list', 'content', 'text', 'description']), 1000, L.items, 'lines');
      if (!items.length) return null;      // a heading with nothing under it is not printed
      return { title: cleanText(pick(s, ['title', 'name', 'heading', 'label']), 80), items: items };
    }).filter(Boolean).slice(0, L.sections);
  }

  function validLang(v) {
    if (typeof v !== 'string') return '';
    const m = /^([a-z]{2})(?:[-_][a-z0-9]+)*$/i.exec(v.trim());
    const code = m ? m[1].toLowerCase() : '';
    return LANG_CODES.indexOf(code) !== -1 ? code : '';
  }

  function validPhoto(v) {
    if (typeof v !== 'string' || !v || v.length > MAX_PHOTO_CHARS) return '';
    if (v === DEMO_PHOTO) return v;          // the built-in illustrated avatar
    return PHOTO_RX.test(v) ? v : '';
  }

  function emptyCv() {
    return {
      name: '', title: '', email: '', phone: '', location: '', linkedin: '', website: '',
      dateOfBirth: '', nationality: '', workPermit: '', availability: '',
      summary: '', experience: [], education: [], skills: [], languages: [], sections: [],
      photo: '', lang: 'en',
    };
  }

  /** How many entries normalize keeps (CV.LIMITS). Anything beyond is dropped;
   *  CV.normalizeReport() tells the app what was dropped so it can say so. */
  const LIMITS = { experience: 30, bullets: 30, education: 30, skills: 60, languages: 20, sections: 12, items: 40 };
  // Generous but bounded limits, used only to measure what LIMITS dropped.
  const PROBE_LIMITS = { experience: 400, bullets: 400, education: 400, skills: 800, languages: 400, sections: 200, items: 400 };

  function normalize(raw) { return normalizeWith(raw, LIMITS); }

  /** normalize() plus a count of the non-empty entries it had to drop because
   *  of CV.LIMITS: { cv, dropped: { experience?, bullets?, education?, skills?,
   *  languages?, sections?, items? } } (only keys with a count above 0). */
  function normalizeReport(raw) {
    const cv = normalizeWith(raw, LIMITS);
    const all = normalizeWith(raw, PROBE_LIMITS);
    const dropped = {};
    const add = function (k, n) { if (n > 0) dropped[k] = (dropped[k] || 0) + n; };
    ['experience', 'education', 'skills', 'languages', 'sections'].forEach(function (k) { add(k, all[k].length - cv[k].length); });
    cv.experience.forEach(function (e, i) { if (all.experience[i]) add('bullets', all.experience[i].bullets.length - e.bullets.length); });
    cv.sections.forEach(function (x, i) { if (all.sections[i]) add('items', all.sections[i].items.length - x.items.length); });
    return { cv: cv, dropped: dropped };
  }

  function normalizeWith(raw, L) {
    try {
      const r = isObj(raw) ? raw : {};
      const s = function (keys, max) { return cleanText(pick(r, keys), max); };
      return {
        name: s(['name', 'fullName', 'full_name'], 120),
        title: s(['title', 'headline', 'jobTitle', 'job_title', 'role', 'position'], 160),
        email: s(['email', 'mail', 'e-mail'], 254).replace(/^mailto:/i, ''),
        phone: s(['phone', 'mobile', 'tel', 'telephone'], 60),
        location: s(['location', 'address', 'city'], 160),
        linkedin: s(['linkedin', 'linkedIn', 'linkedin_url', 'linkedinUrl'], 300),
        website: s(['website', 'url', 'portfolio', 'web', 'homepage'], 300),
        dateOfBirth: s(['dateOfBirth', 'dob', 'birthDate', 'date_of_birth'], 60),
        nationality: s(['nationality', 'citizenship'], 120),
        workPermit: s(['workPermit', 'workAuthorisation', 'workAuthorization', 'rightToWork', 'workAuth'], 200),
        availability: s(['availability', 'noticePeriod', 'notice_period'], 200),
        summary: cleanText(pick(r, ['summary', 'profile', 'about', 'personalStatement', 'objective']), 3000, true),
        experience: normExperience(pick(r, ['experience', 'work', 'workExperience', 'employment', 'jobs']), L),
        education: normEducation(pick(r, ['education', 'qualifications', 'studies']), L),
        skills: strList(pick(r, ['skills', 'competencies']), 120, L.skills, 'tags'),
        languages: strList(get(r, 'languages'), 120, L.languages, 'tags'),
        sections: normSections(pick(r, ['sections', 'extraSections']), L),
        photo: validPhoto(get(r, 'photo')),
        lang: validLang(get(r, 'lang')) || 'en',
      };
    } catch (e) {
      return emptyCv();
    }
  }

  /* ==========================================================================
     5. Render context and shared building blocks
     ========================================================================== */

  let idSeq = 0;
  function newId() {
    idSeq = (idSeq + 1) % 1e9;
    return 'cv' + idSeq.toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function clampNum(v, lo, hi, dflt) {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  }

  function makeContext(layout, pal, cv, opts) {
    const paperKey = opts.paper === 'Letter' ? 'Letter' : 'A4';
    const paper = PAPER[paperKey];
    const scale = clampNum(opts.scale, 0.85, 1.2, 1);
    const sp = own(SPACING, opts.spacing) || SPACING.normal;
    const lang = validLang(opts.lang) || cv.lang || 'en';
    const tones = {};
    const c = {
      layout: layout, pal: pal, cv: cv, H: HEADINGS[lang], lang: lang,
      paperKey: paperKey, W: paper.w, PH: paper.h, scale: scale,
      /** "Label:" separator; French typography puts a no-break space before the colon. */
      colon: lang === 'fr' ? ' :' : ':',
      /** font-size declaration, scaled by opts.scale */
      f: function (n) { return 'font-size:' + r2(n * scale) + 'px'; },
      /** line-height declaration, scaled by the spacing preset. Compact
       *  spacing never squeezes a line below 1.15 (or below the design value
       *  of display type such as names, n < 1.15), so large two-line names
       *  and tall fallback fonts cannot collide. */
      lh: function (n) { return 'line-height:' + r2(Math.max(n * sp.lh, Math.min(n, 1.15))); },
      /** vertical gap in px, scaled by the spacing preset */
      g: function (n) { return Math.round(n * sp.gap); },
      /** any size that should follow the text size (icons, dots) */
      s: function (n) { return r2(n * scale); },
      /** fixed column width: grows with larger text (so words keep fitting),
       *  never shrinks, and never takes more than 42 % of the page. */
      col: function (n) { return Math.min(Math.round(n * Math.max(1, scale)), Math.round(paper.w * 0.42)); },
      tone: function (col) { return tones[col] || (tones[col] = makeTone(col, pal)); },
    };
    c.page = c.tone(pal.bg);
    c.white = c.tone('#ffffff');
    c.side = c.tone(pal.sidebar);
    return c;
  }

  /* ── Links (styled to look like text; the PDF engine adds annotations) ── */

  const LINK = 'color:inherit;text-decoration:none';
  // Local part: no spaces, quotes, brackets or URL punctuation. Domain: real
  // labels only, so "me@x.com?subject=…&body=…" is printed as text, not linked.
  const EMAIL_RX = /^[^\s@<>()"',;:?#&]+@[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)*\.\p{L}{2,}$/u;
  const WEB_RX = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)*\.\p{L}{2,}(?::\d{2,5})?(?:[/?#][^\s<>"'`]*)?$/u;

  function linkEmail(v) {
    return EMAIL_RX.test(v) ? '<a href="mailto:' + esc(v) + '" style="' + LINK + '">' + breakable(v) + '</a>' : breakable(v);
  }
  function linkPhone(v) {
    const digits = (v.match(/\d/g) || []).length;
    if (!/^[+\d\s().\/-]+$/.test(v) || digits < 6) return esc(v);
    const tel = (v.trim()[0] === '+' ? '+' : '') + v.replace(/\D/g, '');
    return '<a href="tel:' + tel + '" style="' + LINK + '">' + esc(v) + '</a>';
  }
  function linkWeb(v) {
    const bare = v.replace(/^https?:\/\//i, '');
    if (!WEB_RX.test(bare)) return breakable(v);
    const href = /^https?:\/\//i.test(v) ? v : 'https://' + v;
    const shown = bare.replace(/^www\./i, '').replace(/\/$/, '');
    return '<a href="' + esc(href) + '" style="' + LINK + '">' + breakable(shown) + '</a>';
  }

  /** Contact items in display order. `html` is escaped and linked. */
  function contacts(c) {
    const cv = c.cv, H = c.H, out = [];
    if (cv.email) out.push({ k: 'email', icon: 'mail', label: H.email, html: linkEmail(cv.email) });
    if (cv.phone) out.push({ k: 'phone', icon: 'phone', label: H.phone, html: linkPhone(cv.phone) });
    if (cv.location) out.push({ k: 'location', icon: 'pin', label: H.location, html: esc(cv.location) });
    if (cv.linkedin) out.push({ k: 'linkedin', icon: 'linkedin', label: H.linkedin, html: linkWeb(cv.linkedin) });
    if (cv.website) out.push({ k: 'website', icon: 'globe', label: H.website, html: linkWeb(cv.website) });
    return out;
  }
  /** Optional personal details, only those the user filled in. */
  function personal(c) {
    const cv = c.cv, H = c.H;
    return ['dateOfBirth', 'nationality', 'workPermit', 'availability']
      .filter(function (k) { return cv[k]; })
      .map(function (k) { return { k: k, label: H[k], value: cv[k] }; });
  }

  /* ── Icons (Lucide-style; explicit stroke colour because html2canvas
        rasterises inline SVG out of context, where currentColor is lost) ── */
  const ICONS = {
    mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
    phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>',
    pin: '<path d="M20 10c0 4.99-5.54 10.19-7.4 11.8a1 1 0 0 1-1.2 0C9.54 20.19 4 14.99 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>',
    linkedin: '<path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-4 0v7h-4v-7a6 6 0 0 1 6-6z"/><rect width="4" height="12" x="2" y="9"/><circle cx="4" cy="4" r="2"/>',
    globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  };
  function icon(c, name, colour, size) {
    const s = c.s(size || 11);
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="' + colour +
      '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false" style="display:block;flex:0 0 auto">' +
      ICONS[name] + '</svg>';
  }
  /** Small rotated-square ornament (no font glyph needed). */
  function diamond(colour, size) {
    return '<span aria-hidden="true" style="display:inline-block;flex:0 0 auto;width:' + size + 'px;height:' + size +
      'px;background:' + colour + ';transform:rotate(45deg)"></span>';
  }

  /** Photo as a background-image box: html2canvas has no object-fit, but it
   *  does honour background-size:cover, so non-square photos never stretch. */
  function photo(c, o) {
    if (!c.cv.photo) return '';
    const w = o.w || o.size, h = o.h || o.size;
    return '<div role="img" aria-label="' + esc(c.H.photo) + '" style="flex:0 0 auto;width:' + w + 'px;height:' + h +
      'px;border-radius:' + (o.radius || '50%') + ';background:' + (o.fill || '#d9d4cc') + " url('" + c.cv.photo +
      "') center / cover no-repeat;" + (o.border ? 'border:' + o.border + ';' : '') +
      (o.shadow ? 'box-shadow:' + o.shadow + ';' : '') + (o.style || '') + '"></div>';
  }

  /**
   * A section: a heading glued to the first block inside one .cv-keep so it can
   * never be stranded at the foot of a page. Each block is
   *   { keep: html that must stay together, rest?: html that may flow on,
   *     style?: wrapper style, keepStyle?: style for the keep box }.
   */
  function section(head, blocks, style) {
    blocks = (blocks || []).filter(function (b) { return b && b.keep; });
    if (!blocks.length) return '';
    return '<div' + (style ? ' style="' + style + '"' : '') + '>' + blocks.map(function (b, i) {
      return '<div' + (b.style ? ' style="' + b.style + '"' : '') + '><div class="cv-keep"' +
        (b.keepStyle ? ' style="' + b.keepStyle + '"' : '') + '>' + (i === 0 ? head || '' : '') + b.keep + '</div>' + (b.rest || '') + '</div>';
    }).join('') + '</div>';
  }

  /** Bullet list split in two <ul>s: the first bullet (kept with the entry
   *  header) and the rest (free to flow). Visually seamless. */
  function bullets(c, items, o) {
    if (!items || !items.length) return { first: '', rest: '' };
    const ul = 'margin:0;padding:0 0 0 ' + (o.indent == null ? 15 : o.indent) + 'px;list-style:' + (o.marker || 'disc') + ' outside';
    const li = function (s) {
      return '<li style="' + c.f(o.size || 11.5) + ';' + c.lh(o.lh || 1.5) + ';color:' + o.color + ';margin:0 0 ' + c.g(o.gap == null ? 3 : o.gap) + 'px">' + esc(s) + '</li>';
    };
    return {
      first: '<ul style="' + ul + ';margin-top:' + c.g(o.top == null ? 5 : o.top) + 'px">' + li(items[0]) + '</ul>',
      rest: items.length > 1 ? '<ul style="' + ul + '">' + items.slice(1).map(li).join('') + '</ul>' : '',
    };
  }

  /** "Company · Location" (or just the location when the company is the title). */
  function orgText(e, withCompany) {
    return (withCompany ? [e.company, e.location] : [e.location]).filter(Boolean).map(esc).join(' · ');
  }

  /** Title row: title on the left, dates on the right (both may wrap). */
  function titleRow(c, title, period, o) {
    if (!title && !period) return '';
    return '<div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px">' +
      '<div style="flex:1 1 auto;min-width:0;' + c.f(o.titleSize || 13) + ';font-weight:' + (o.titleWeight || 600) + ';color:' + o.titleColor + ';' + c.lh(1.3) + (o.titleStyle ? ';' + o.titleStyle : '') + '">' + esc(title) + '</div>' +
      (period ? '<div style="flex:0 1 auto;max-width:46%;text-align:right;' + c.f(o.periodSize || 10.5) + ';color:' + o.periodColor + ';' + c.lh(1.35) + (o.periodStyle ? ';' + o.periodStyle : '') + '">' + esc(period) + '</div>' : '') +
      '</div>';
  }

  /** Experience entry, stacked style (most layouts). */
  function expEntry(c, e, o) {
    const title = e.title || e.company;
    const org = orgText(e, !!e.title);
    const head = titleRow(c, title, e.period, o) +
      (org ? '<div style="' + c.f(o.orgSize || 11.5) + ';font-weight:' + (o.orgWeight == null ? 600 : o.orgWeight) + ';' + (o.orgItalic ? 'font-style:italic;' : '') + 'color:' + o.orgColor + ';' + c.lh(1.35) + ';margin-top:2px">' + org + '</div>' : '');
    const b = bullets(c, e.bullets, { size: o.bulletSize || 11.5, color: o.bulletColor, indent: o.indent, gap: o.bulletGap, top: o.bulletTop, lh: o.bulletLh });
    return { keep: head + b.first, rest: b.rest, style: 'margin-bottom:' + c.g(o.gap == null ? 18 : o.gap) + 'px' };
  }

  /** Education entry, stacked style. Renders institution AND detail (audit JS-04). */
  function eduEntry(c, e, o) {
    const title = e.degree || e.institution;
    const inst = e.degree ? e.institution : '';
    const head = titleRow(c, title, e.period, { titleSize: o.titleSize || 12.5, titleWeight: o.titleWeight, titleColor: o.titleColor, periodSize: o.periodSize, periodColor: o.periodColor, titleStyle: o.titleStyle });
    return {
      keep: head +
        (inst ? '<div style="' + c.f(o.instSize || 11) + ';color:' + o.instColor + ';' + (o.instItalic ? 'font-style:italic;' : '') + (o.instWeight ? 'font-weight:' + o.instWeight + ';' : '') + c.lh(1.4) + ';margin-top:1px">' + esc(inst) + '</div>' : '') +
        (e.detail ? '<div style="' + c.f(o.detailSize || 10.5) + ';color:' + (o.detailColor || o.instColor) + ';' + c.lh(1.45) + ';margin-top:2px">' + esc(e.detail) + '</div>' : ''),
      style: 'margin-bottom:' + c.g(o.gap == null ? 12 : o.gap) + 'px',
    };
  }

  /** One row of a dates-column grid. Rows of one entry share the same rule. */
  function datedRow(c, period, inner, o) {
    return '<div style="display:grid;grid-template-columns:' + o.dateW + 'px minmax(0,1fr);column-gap:' + (o.colGap == null ? 14 : o.colGap) + 'px">' +
      '<div style="text-align:' + (o.dateAlign || 'right') + ';padding:' + (period ? (o.datePadTop == null ? 2 : o.datePadTop) : 0) + 'px ' + (o.datePadR == null ? 12 : o.datePadR) + 'px 0 0;border-right:' + (o.ruleW || 2) + 'px solid ' + o.rule + ';' + c.f(o.dateSize || 10) + ';color:' + o.dateColor + ';' + c.lh(1.45) + (o.dateStyle ? ';' + o.dateStyle : '') + '">' + (period ? esc(period) : '') + '</div>' +
      '<div style="min-width:0">' + inner + '</div></div>';
  }

  /** Experience entry with the dates in their own column. */
  function expDated(c, e, o) {
    const title = e.title || e.company;
    const org = orgText(e, !!e.title);
    const head = (title ? '<div style="' + c.f(o.titleSize || 13.5) + ';font-weight:' + (o.titleWeight || 600) + ';color:' + o.titleColor + ';' + c.lh(1.3) + '">' + esc(title) + '</div>' : '') +
      (org ? '<div style="' + c.f(o.orgSize || 11.5) + ';font-weight:' + (o.orgWeight == null ? 600 : o.orgWeight) + ';' + (o.orgItalic ? 'font-style:italic;' : '') + 'color:' + o.orgColor + ';' + c.lh(1.35) + ';margin-top:2px">' + org + '</div>' : '');
    const b = bullets(c, e.bullets, { size: o.bulletSize || 11.5, color: o.bulletColor, indent: o.indent, gap: o.bulletGap, top: o.bulletTop });
    return {
      keep: datedRow(c, e.period, head + b.first, o),
      rest: b.rest ? datedRow(c, '', b.rest, o) : '',
      style: 'margin-bottom:' + c.g(o.gap == null ? 16 : o.gap) + 'px',
    };
  }

  /** Education entry with the dates in their own column. */
  function eduDated(c, e, o) {
    const title = e.degree || e.institution;
    const inst = e.degree ? e.institution : '';
    const inner = (title ? '<div style="' + c.f(o.titleSize || 12.5) + ';font-weight:' + (o.titleWeight || 600) + ';color:' + o.titleColor + ';' + c.lh(1.3) + '">' + esc(title) + '</div>' : '') +
      (inst ? '<div style="' + c.f(o.instSize || 11) + ';color:' + o.instColor + ';' + (o.instItalic ? 'font-style:italic;' : '') + c.lh(1.4) + ';margin-top:1px">' + esc(inst) + '</div>' : '') +
      (e.detail ? '<div style="' + c.f(o.detailSize || 10.5) + ';color:' + (o.detailColor || o.instColor) + ';' + c.lh(1.45) + ';margin-top:2px">' + esc(e.detail) + '</div>' : '');
    return { keep: datedRow(c, e.period, inner, o), style: 'margin-bottom:' + c.g(o.gap == null ? 12 : o.gap) + 'px' };
  }

  /** Pill tags (skills). */
  function tags(c, items, o) {
    if (!items.length) return '';
    return '<div style="display:flex;flex-wrap:wrap;gap:' + (o.gap == null ? 5 : o.gap) + 'px' + (o.justify ? ';justify-content:' + o.justify : '') + '">' +
      items.map(function (s) {
        return '<span style="display:inline-block;max-width:100%;padding:' + (o.pad || '3px 10px') + ';border-radius:' + (o.radius == null ? 100 : o.radius) + 'px;background:' + o.bg + ';color:' + o.color + ';' + (o.border ? 'border:1px solid ' + o.border + ';' : '') + c.f(o.size || 10.5) + ';' + c.lh(1.4) + (o.weight ? ';font-weight:' + o.weight : '') + '">' + esc(s) + '</span>';
      }).join('') + '</div>';
  }

  /** One-item-per-line list as a section block. */
  function lineList(c, items, o) {
    if (!items.length) return null;
    const one = function (s) {
      return '<div style="' + c.f(o.size || 11) + ';color:' + o.color + ';' + c.lh(o.lh || 1.4) + ';padding:' + (o.pad || '0') + ';margin-bottom:' + c.g(o.gap == null ? 5 : o.gap) + 'px' + (o.rule ? ';border-bottom:1px ' + (o.ruleStyle || 'solid') + ' ' + o.rule : '') + (o.extra ? ';' + o.extra : '') + '">' + esc(s) + '</div>';
    };
    return { keep: one(items[0]), rest: items.slice(1).map(one).join('') };
  }

  /** Items joined inline with a separator (Academic, Centred). */
  function inlineList(c, items, o) {
    if (!items.length) return null;
    // Non-breaking space before the dot, so a line never starts with a separator.
    const sep = '\u00A0<span aria-hidden="true" style="color:' + o.sepColor + '">' + (o.sep || '·') + '</span> ';
    return { keep: '<div style="' + c.f(o.size || 12) + ';color:' + o.color + ';' + c.lh(o.lh || 1.6) + '">' + items.map(esc).join(sep) + '</div>' };
  }

  /** Personal details as small label + value pairs (sidebars, side columns). */
  function personalStack(c, o) {
    const items = personal(c);
    if (!items.length) return null;
    const one = function (it) {
      return '<div style="margin-bottom:' + c.g(o.gap == null ? 8 : o.gap) + 'px">' +
        '<div style="' + c.f(o.labelSize || 9) + ';letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:' + o.labelColor + ';' + c.lh(1.3) + '">' + esc(it.label) + '</div>' +
        '<div style="' + c.f(o.size || 10.5) + ';color:' + o.color + ';' + c.lh(1.4) + ';margin-top:1px">' + esc(it.value) + '</div></div>';
    };
    return { keep: one(items[0]), rest: items.slice(1).map(one).join('') };
  }

  /** Contact details one per line, optionally with icons (sidebars). */
  function contactStack(c, o) {
    const items = contacts(c);
    if (!items.length) return null;
    const size = o.size || 10.5;
    const one = function (it) {
      return '<div style="display:flex;align-items:flex-start;gap:' + c.s(8) + 'px;margin-bottom:' + c.g(o.gap == null ? 7 : o.gap) + 'px;' + c.f(size) + ';' + c.lh(1.4) + ';color:' + o.color + '">' +
        (o.icons ? '<span style="flex:0 0 auto;padding-top:' + c.s(size * 0.2) + 'px">' + icon(c, it.icon, o.iconColor, size + 0.5) + '</span>' : '') +
        '<span style="min-width:0">' + it.html + '</span></div>';
    };
    return { keep: one(items[0]), rest: items.slice(1).map(one).join('') };
  }

  /** Contact details as a wrapping row (headers). opts.personal appends
   *  "Label: value" items for the optional personal details. */
  function contactRow(c, o) {
    const size = o.size || 10.5;
    const items = contacts(c).filter(function (it) { return !(o.skip && o.skip.indexOf(it.k) !== -1); });
    if (o.personal) {
      personal(c).forEach(function (p) {
        items.push({ html: '<span style="color:' + (o.labelColor || o.color) + '">' + esc(p.label) + c.colon + '</span> ' + esc(p.value) });
      });
    }
    if (!items.length) return '';
    const parts = items.map(function (it) {
      return '<span style="display:inline-flex;align-items:center;gap:' + c.s(5) + 'px;max-width:100%;min-width:0">' +
        (o.icons && it.icon ? icon(c, it.icon, o.iconColor || o.color, size + 0.5) : '') +
        '<span style="min-width:0">' + it.html + '</span></span>';
    });
    return '<div style="display:flex;flex-wrap:wrap;align-items:center;column-gap:' + (o.gap == null ? 16 : o.gap) + 'px;row-gap:' + c.s(4) + 'px;' +
      (o.justify ? 'justify-content:' + o.justify + ';' : '') + c.f(size) + ';' + c.lh(1.4) + ';color:' + o.color + (o.style ? ';' + o.style : '') + '">' +
      parts.join(o.sep || '') + '</div>';
  }

  function summaryBlock(c, o) {
    if (!c.cv.summary) return null;
    return {
      keep: '<p style="' + c.f(o.size || 12.5) + ';' + c.lh(o.lh || 1.65) + ';color:' + o.color +
        (o.italic ? ';font-style:italic' : '') + (o.align ? ';text-align:' + o.align : '') +
        (o.weight ? ';font-weight:' + o.weight : '') + (o.extra ? ';' + o.extra : '') + '">' + escLines(c.cv.summary) + '</p>',
    };
  }

  /** Extra-section items as a bullet list block. */
  function listBlock(c, items, o) {
    const b = bullets(c, items, Object.assign({ top: 0 }, o));
    return { keep: b.first, rest: b.rest };
  }

  /** Standard heading: small caps label over a hairline. */
  function ruleHead(c, o) {
    return function (label) {
      return '<div class="cv-h" style="' + c.f(o.size || 10) + ';letter-spacing:' + (o.track || '.18em') + ';text-transform:uppercase;font-weight:' + (o.weight || 700) +
        ';color:' + o.color + ';' + (o.rule ? 'border-bottom:' + (o.ruleW || 1.5) + 'px solid ' + o.rule + ';padding-bottom:' + (o.pad == null ? 5 : o.pad) + 'px;' : '') +
        'margin-bottom:' + c.g(o.after == null ? 12 : o.after) + 'px;' + c.lh(1.3) + (o.extra ? ';' + o.extra : '') + '">' + esc(label) + '</div>';
    };
  }

  /** Standard main-column options for a tone. */
  function stdMain(c, T, o) {
    o = o || {};
    return {
      head: o.head || ruleHead(c, { color: T.acc, rule: T.line }),
      gap: o.gap,
      expLabel: o.expLabel,
      summary: Object.assign({ size: 12.5, lh: 1.7, color: T.muted }, o.summary),
      exp: function (e) { return expEntry(c, e, Object.assign({ titleColor: T.text, orgColor: T.acc, periodColor: T.muted, bulletColor: T.muted }, o.exp)); },
      edu: function (e) { return eduEntry(c, e, Object.assign({ titleColor: T.text, instColor: T.muted, periodColor: T.muted }, o.edu)); },
      list: Object.assign({ size: 11.5, color: T.muted }, o.list),
    };
  }

  /** Main column: Profile → Experience → Education → extra sections. */
  function mainFlow(c, o) {
    const cv = c.cv, H = c.H;
    const style = 'margin-bottom:' + c.g(o.gap == null ? 22 : o.gap) + 'px';
    let html = '';
    if (cv.summary && o.summary !== false) html += section(o.head(H.profile), [summaryBlock(c, o.summary)], style);
    if (cv.experience.length) html += section(o.head(o.expLabel || H.experience), cv.experience.map(o.exp), style);
    if (cv.education.length) html += section(o.head(H.education), cv.education.map(o.edu), style);
    html += extraSections(c, o.head, o.list, style);
    return html;
  }

  function extraSections(c, head, list, style) {
    return c.cv.sections.map(function (s) {
      return section(head(s.title || c.H.additional), [listBlock(c, s.items, list)], style);
    }).join('');
  }

  /** Side column: Personal details → Skills → Languages. */
  function sideFlow(c, T, o) {
    o = o || {};
    const cv = c.cv, H = c.H;
    const head = o.head || ruleHead(c, { size: 9.5, color: T.acc, rule: T.line });
    const style = 'margin-bottom:' + c.g(o.gap == null ? 22 : o.gap) + 'px';
    let html = '';
    html += section(head(H.personal), [personalStack(c, Object.assign({ labelColor: T.acc, color: T.text }, o.personal))], style);
    if (cv.skills.length) {
      html += section(head(o.skillsLabel || H.skills), [o.skills ? o.skills(cv.skills) : { keep: tags(c, cv.skills, { bg: T.soft, color: T.text }) }], style);
    }
    if (cv.languages.length) {
      html += section(head(H.languages), [o.languages ? o.languages(cv.languages) : lineList(c, cv.languages, { color: T.muted, size: 11 })], style);
    }
    return html;
  }

  /** Two columns that stretch to the bottom of the page. */
  function columns(mainHtml, mainStyle, sideHtml, sideW, sideStyle, sideFirst) {
    const main = '<div style="flex:1 1 0;min-width:0;' + mainStyle + '">' + mainHtml + '</div>';
    const side = '<div style="flex:0 0 ' + sideW + 'px;width:' + sideW + 'px;min-width:0;' + sideStyle + '">' + sideHtml + '</div>';
    return '<div style="flex:1 0 auto;display:flex;align-items:stretch">' + (sideFirst ? side + main : main + side) + '</div>';
  }

  /** CEFR level (A1…C2) found in a language string → 1…6, else 0. */
  function cefrLevel(s) {
    const m = /(?:^|[^\p{L}\p{N}])([ABC][12])(?![\p{L}\p{N}])/u.exec(String(s).toUpperCase());
    return m ? ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'].indexOf(m[1]) + 1 : 0;
  }

  function slug(name) {
    let s = String(name || '').toLowerCase();
    try { s = s.normalize('NFKD').replace(/[̀-ͯ]/g, ''); } catch (e) { /* keep */ }
    s = s.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
    return s || 'cv';
  }

  /* ==========================================================================
     6. The 18 layout renderers. Each returns { html, bg, font, root } where
        `root` is extra style for the .cv-doc element (flex direction).
     ========================================================================== */

  const R = {};

  /* 1 ── Sidebar Left ──────────────────────────────────────────────────── */
  R['sidebar-l'] = function (c) {
    const cv = c.cv, S = c.side, M = c.white, sw = c.col(250);
    const identity = (cv.name || cv.title)
      ? '<div style="text-align:center;margin-bottom:' + c.g(22) + 'px">' +
        (cv.name ? '<div style="' + c.f(23) + ';font-weight:700;' + c.lh(1.15) + ';letter-spacing:-.005em;color:' + S.text + '">' + esc(cv.name) + '</div>' : '') +
        (cv.title ? '<div style="' + c.f(10.5) + ';letter-spacing:.1em;text-transform:uppercase;font-weight:700;color:' + S.acc + ';' + c.lh(1.4) + ';margin-top:7px">' + esc(cv.title) + '</div>' : '') +
        '</div>' : '';
    const contact = contactStack(c, { color: S.muted, iconColor: S.acc, icons: true });
    const side =
      photo(c, { size: 104, border: '3px solid ' + S.acc, style: 'margin:0 auto ' + c.g(18) + 'px' }) +
      identity +
      (contact ? section('', [contact], 'border-top:1px solid ' + S.line + ';padding-top:' + c.g(16) + 'px;margin-bottom:' + c.g(22) + 'px') : '') +
      sideFlow(c, S, {
        skills: function (items) { return lineList(c, items, { color: S.text, size: 11, rule: S.line, pad: '3px 0 4px', gap: 3 }); },
      });
    const main = mainFlow(c, stdMain(c, M));
    return {
      root: 'display:flex;align-items:stretch', bg: M.bg, font: SANS,
      html: '<div style="flex:0 0 ' + sw + 'px;width:' + sw + 'px;background:' + S.bg + ';color:' + S.text + ';padding:44px 24px 36px">' + side + '</div>' +
        '<div style="flex:1 1 0;min-width:0;background:' + M.bg + ';color:' + M.text + ';padding:48px 40px 40px">' + main + '</div>',
    };
  };

  /* 2 ── Sidebar Right ─────────────────────────────────────────────────── */
  R['sidebar-r'] = function (c) {
    const cv = c.cv, S = c.side, M = c.white, sw = c.col(240);
    const header =
      (cv.name ? '<div style="' + c.f(34) + ';font-weight:300;letter-spacing:-.01em;' + c.lh(1.1) + ';color:' + M.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(12) + ';letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:' + M.acc + ';' + c.lh(1.35) + ';margin-top:6px">' + esc(cv.title) + '</div>' : '') +
      contactRow(c, { color: M.muted, iconColor: M.acc, icons: true, gap: 14, style: 'margin-top:' + c.g(12) + 'px' });
    const main =
      (header ? '<div style="border-bottom:2px solid ' + M.deco + ';padding-bottom:' + c.g(20) + 'px;margin-bottom:' + c.g(24) + 'px">' + header + '</div>' : '') +
      mainFlow(c, stdMain(c, M, { head: ruleHead(c, { color: M.acc, rule: M.accSoft }) }));
    const side =
      photo(c, { size: 112, border: '3px solid ' + S.acc, style: 'margin:0 auto ' + c.g(24) + 'px' }) +
      sideFlow(c, S, {
        skills: function (items) { return lineList(c, items, { color: S.text, size: 11, rule: S.line, pad: '3px 0 4px', gap: 3 }); },
      });
    return {
      root: 'display:flex;align-items:stretch', bg: M.bg, font: SANS,
      html: '<div style="flex:1 1 0;min-width:0;background:' + M.bg + ';color:' + M.text + ';padding:48px 40px 40px 48px">' + main + '</div>' +
        '<div style="flex:0 0 ' + sw + 'px;width:' + sw + 'px;background:' + S.bg + ';color:' + S.text + ';padding:48px 24px 36px">' + side + '</div>',
    };
  };

  /* 3 ── Timeline ──────────────────────────────────────────────────────── */
  R.timeline = function (c) {
    const cv = c.cv, P = c.page, sideT = c.tone(P.tint);
    const rail = { dateW: c.col(92), rule: mix(P.deco, P.bg, 0.45), dateColor: P.muted, dateSize: 10.5, ruleW: 2, gap: 15 };
    const head = ruleHead(c, { color: P.acc, rule: P.line });
    const header =
      (cv.name ? '<div style="' + c.f(38) + ';font-weight:300;letter-spacing:-.01em;' + c.lh(1.1) + ';color:' + P.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(12.5) + ';letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:' + P.acc + ';' + c.lh(1.35) + ';margin-top:7px">' + esc(cv.title) + '</div>' : '') +
      contactRow(c, { color: P.muted, gap: 18, style: 'margin-top:' + c.g(12) + 'px' });
    const main = mainFlow(c, Object.assign(stdMain(c, P, { head: head }), {
      exp: function (e) { return expDated(c, e, Object.assign({ titleColor: P.text, orgColor: P.acc, bulletColor: P.muted, titleSize: 14 }, rail)); },
      edu: function (e) { return eduDated(c, e, Object.assign({ titleColor: P.text, instColor: P.muted }, rail)); },
    }));
    const side = sideFlow(c, sideT, {
      head: ruleHead(c, { size: 9.5, color: sideT.acc, rule: sideT.line }),
      skills: function (items) { return { keep: tags(c, items, { bg: sideT.soft, color: sideT.text }) }; },
      languages: function (items) { return lineList(c, items, { color: sideT.muted, rule: sideT.line, pad: '0 0 6px', gap: 7 }); },
    });
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: (header ? '<div style="padding:38px 44px 22px;border-bottom:2px solid ' + P.accLine + '">' + header + '</div>' : '') +
        columns(main, 'padding:26px 28px 30px 44px;border-right:1px solid ' + P.line, side, c.col(198), 'padding:26px 22px 30px;background:' + sideT.bg),
    };
  };

  /* 4 ── Centred Header (single column) ───────────────────────────────── */
  R.centered = function (c) {
    const cv = c.cv, H = c.H, P = c.page;
    const header =
      (cv.name ? '<div style="' + c.f(40) + ';font-weight:300;letter-spacing:-.01em;' + c.lh(1.1) + ';color:' + P.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(12) + ';letter-spacing:.16em;text-transform:uppercase;font-weight:600;color:' + P.acc + ';' + c.lh(1.4) + ';margin-top:9px">' + esc(cv.title) + '</div>' : '') +
      contactRow(c, { color: P.muted, gap: 18, justify: 'center', style: 'margin-top:' + c.g(14) + 'px' });
    const pers = personal(c);
    const persRow = pers.length
      ? '<div style="display:flex;flex-wrap:wrap;justify-content:center;column-gap:18px;row-gap:4px;margin-top:' + c.g(6) + 'px;' + c.f(10.5) + ';' + c.lh(1.4) + ';color:' + P.muted + '">' +
        pers.map(function (p) { return '<span><span style="color:' + P.faint + '">' + esc(p.label) + c.colon + '</span> ' + esc(p.value) + '</span>'; }).join('') + '</div>'
      : '';
    const o = stdMain(c, P, { head: ruleHead(c, { color: P.acc, rule: P.line, after: 10 }), summary: { lh: 1.6 }, exp: { gap: 14 }, edu: { gap: 10 } });
    const style = 'margin-bottom:' + c.g(16) + 'px';
    let body = '';
    if (cv.summary) body += section(o.head(H.profile), [summaryBlock(c, o.summary)], style);
    if (cv.experience.length) body += section(o.head(H.experience), cv.experience.map(o.exp), style);
    if (cv.education.length) body += section(o.head(H.education), cv.education.map(o.edu), style);
    if (cv.skills.length) body += section(o.head(H.skills), [{ keep: tags(c, cv.skills, { bg: P.soft, color: P.text, size: 11 }) }], style);
    body += section(o.head(H.languages), [inlineList(c, cv.languages, { color: P.muted, sepColor: P.acc, size: 12 })], style);
    body += extraSections(c, o.head, o.list, style);
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: (header || persRow ? '<div style="padding:36px 64px 20px;text-align:center;border-bottom:2px solid ' + P.accLine + '">' + header + persRow + '</div>' : '') +
        '<div style="padding:22px 64px 26px">' + body + '</div>',
    };
  };

  /* 5 ── Two Column ────────────────────────────────────────────────────── */
  R.twoCol = function (c) {
    // Quiet header band (an accent tint on pale palettes); the profile strip has its own tone.
    const cv = c.cv, H = c.H, P = c.page, S = c.tone(bandColour(c.pal, P.bg, false)), I = c.tone(P.tint);
    const half = Math.ceil(cv.experience.length / 2);
    const exp1 = cv.experience.slice(0, half), exp2 = cv.experience.slice(half);
    const o = stdMain(c, P);
    const style = 'margin-bottom:' + c.g(22) + 'px';
    const contactsHtml = contacts(c).map(function (it) { return '<div>' + it.html + '</div>'; }).join('');
    const header =
      '<div style="background:' + S.bg + ';padding:34px 48px 28px;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px 28px">' +
      '<div style="flex:1 1 300px;min-width:0">' +
      (cv.name ? '<div style="' + c.f(32) + ';font-weight:700;letter-spacing:-.01em;' + c.lh(1.12) + ';color:' + S.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(11.5) + ';letter-spacing:.1em;text-transform:uppercase;font-weight:700;color:' + S.acc + ';' + c.lh(1.4) + ';margin-top:6px">' + esc(cv.title) + '</div>' : '') +
      '</div>' +
      (contactsHtml ? '<div style="flex:0 1 auto;max-width:48%;min-width:0;text-align:right;' + c.f(10.5) + ';' + c.lh(1.75) + ';color:' + S.muted + '">' + contactsHtml + '</div>' : '') +
      '</div>';
    const intro = cv.summary
      ? '<div style="padding:' + c.g(20) + 'px 56px;background:' + I.bg + ';border-bottom:1px solid ' + P.line + '"><div class="cv-keep"><p style="' + c.f(12.5) + ';' + c.lh(1.7) + ';color:' + I.muted + ';text-align:center;max-width:640px;margin:0 auto">' + escLines(cv.summary) + '</p></div></div>'
      : '';
    let col1 = '', col2 = '';
    if (exp1.length) col1 += section(o.head(H.experience), exp1.map(o.exp), style);
    if (cv.education.length) col1 += section(o.head(H.education), cv.education.map(o.edu), style);
    col1 += extraSections(c, o.head, o.list, style);
    if (exp2.length) col2 += section(o.head(H.experienceContinued), exp2.map(o.exp), style);
    col2 += sideFlow(c, P, { head: o.head, skills: function (items) { return { keep: tags(c, items, { bg: P.soft, color: P.text }) }; } });
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: header + intro +
        '<div style="flex:1 0 auto;display:flex;align-items:stretch">' +
        '<div style="flex:1 1 0;min-width:0;padding:26px 28px 30px 48px">' + col1 + '</div>' +
        '<div style="flex:1 1 0;min-width:0;padding:26px 48px 30px 28px;border-left:1px solid ' + P.line + '">' + col2 + '</div></div>',
    };
  };

  /* 6 ── Minimal Clean ─────────────────────────────────────────────────── */
  R.minimal = function (c) {
    const cv = c.cv, P = c.page, sideT = c.tone(P.tint);
    const nameBlock =
      (cv.name ? '<div style="' + c.f(36) + ';font-weight:300;letter-spacing:-.02em;' + c.lh(1.1) + ';color:' + P.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(12) + ';letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:' + P.acc + ';' + c.lh(1.35) + ';margin-top:7px">' + esc(cv.title) + '</div>' : '');
    const pic = photo(c, { size: 80, border: '2px solid ' + P.accLine });
    const header =
      '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:20px"><div style="flex:1 1 auto;min-width:0">' + nameBlock + '</div>' + pic + '</div>' +
      contactRow(c, { color: P.muted, iconColor: P.acc, icons: true, gap: 18, style: 'margin-top:' + c.g(14) + 'px' });
    const main = mainFlow(c, stdMain(c, P, { summary: { size: 13, lh: 1.72 }, gap: 20 }));
    const side = sideFlow(c, sideT, {
      head: ruleHead(c, { size: 9.5, color: sideT.acc, rule: sideT.line }),
      skills: function (items) { return { keep: tags(c, items, { bg: sideT.soft, color: sideT.text }) }; },
      languages: function (items) { return lineList(c, items, { color: sideT.muted, size: 11.5, rule: sideT.line, pad: '0 0 7px', gap: 8 }); },
    });
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: '<div style="height:4px;background:' + P.deco + '"></div>' +
        '<div style="padding:40px 56px 24px;border-bottom:1px solid ' + P.line + '">' + header + '</div>' +
        columns(main, 'padding:30px 32px 30px 56px;border-right:1px solid ' + P.line, side, c.col(236), 'padding:30px 26px;background:' + sideT.bg),
    };
  };

  /* 7 ── Photo Header ──────────────────────────────────────────────────── */
  R['photo-top'] = function (c) {
    const cv = c.cv, M = c.white, S = c.tone(bandColour(c.pal, M.bg, true)), sideT = c.tone(M.tint);
    const header =
      '<div style="background:' + S.bg + ';padding:40px 56px;display:flex;align-items:center;gap:28px">' +
      photo(c, { size: 124, radius: '10px', border: '3px solid ' + S.acc, shadow: '0 4px 18px rgba(0,0,0,.25)' }) +
      '<div style="flex:1 1 auto;min-width:0">' +
      (cv.name ? '<div style="' + c.f(36) + ';font-weight:700;letter-spacing:-.01em;' + c.lh(1.1) + ';color:' + S.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(13) + ';letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:' + S.acc + ';' + c.lh(1.35) + ';margin-top:6px">' + esc(cv.title) + '</div>' : '') +
      contactRow(c, { color: S.muted, iconColor: S.acc, icons: true, gap: 16, style: 'margin-top:' + c.g(14) + 'px' }) +
      '</div></div>';
    const main = mainFlow(c, stdMain(c, M));
    const side = sideFlow(c, sideT, {
      head: ruleHead(c, { size: 9.5, color: sideT.acc, rule: sideT.line }),
      skills: function (items) { return { keep: tags(c, items, { bg: sideT.soft, color: sideT.text }) }; },
    });
    return {
      root: 'display:flex;flex-direction:column', bg: M.bg, font: SANS,
      html: header + columns(main, 'padding:34px 36px 34px 56px;border-right:1px solid ' + M.line, side, c.col(228), 'padding:34px 24px;background:' + sideT.bg),
    };
  };

  /* 8 ── Executive ─────────────────────────────────────────────────────── */
  R.executive = function (c) {
    const cv = c.cv, H = c.H, P = c.page;
    const orn = function (label) {
      return '<div class="cv-h" style="display:flex;align-items:center;gap:12px;margin-bottom:' + c.g(13) + 'px">' +
        '<span style="flex:1 1 0;height:1px;background:' + P.accLine + '"></span>' +
        '<span style="flex:0 1 auto;text-align:center;' + c.f(9.5) + ';letter-spacing:.3em;text-transform:uppercase;color:' + P.acc + ';' + c.lh(1.3) + '">' + esc(label) + '</span>' +
        '<span style="flex:1 1 0;height:1px;background:' + P.accLine + '"></span></div>';
    };
    const sideHead = ruleHead(c, { size: 9.5, track: '.3em', weight: 400, color: P.acc, rule: P.accLine, ruleW: 1 });
    const rail = { dateW: c.col(92), rule: P.accLine, ruleW: 1, dateColor: P.muted, dateSize: 11, datePadR: 12 };
    const sep = '<span aria-hidden="true" style="display:inline-flex">' + diamond(P.accLine, 5) + '</span>';
    const masthead =
      '<div style="' + c.f(9.5) + ';letter-spacing:.4em;text-transform:uppercase;color:' + P.acc + ';' + c.lh(1.3) + '">' + esc(H.cv) + '</div>' +
      (cv.name ? '<div style="' + c.f(42) + ';font-weight:400;letter-spacing:.04em;' + c.lh(1.12) + ';color:' + P.text + ';margin-top:' + c.g(9) + 'px">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(12.5) + ';letter-spacing:.2em;text-transform:uppercase;color:' + P.acc + ';' + c.lh(1.4) + ';margin-top:' + c.g(8) + 'px">' + esc(cv.title) + '</div>' : '') +
      contactRow(c, { color: P.muted, gap: 12, justify: 'center', size: 11.5, sep: sep, style: 'margin-top:' + c.g(13) + 'px' });
    const intro = cv.summary
      ? '<div style="padding:' + c.g(16) + 'px 64px ' + c.g(18) + 'px;border-bottom:1px solid ' + P.line + '"><div class="cv-keep"><p style="' + c.f(14.5) + ';' + c.lh(1.65) + ';color:' + P.muted + ';font-style:italic;text-align:center;max-width:620px;margin:0 auto">' + escLines(cv.summary) + '</p></div></div>'
      : '';
    const style = 'margin-bottom:' + c.g(18) + 'px';
    let main = '';
    if (cv.experience.length) {
      main += section(orn(H.experienceFull), cv.experience.map(function (e) {
        return expDated(c, e, Object.assign({ titleColor: P.text, titleSize: 15.5, orgColor: P.acc, orgItalic: true, orgWeight: 400, orgSize: 12.5, bulletColor: P.muted, bulletSize: 12, gap: 14 }, rail));
      }), style);
    }
    if (cv.education.length) {
      main += section(orn(H.education), cv.education.map(function (e) {
        return eduDated(c, e, Object.assign({ titleColor: P.text, titleSize: 14, instColor: P.muted, instItalic: true, instSize: 12, detailSize: 11.5 }, rail));
      }), style);
    }
    main += extraSections(c, orn, { size: 12, color: P.muted }, style);
    const side = sideFlow(c, P, {
      head: sideHead,
      skillsLabel: H.competencies,
      personal: { labelColor: P.acc, color: P.text, size: 12, labelSize: 9 },
      skills: function (items) {
        const one = function (s) {
          return '<div style="display:flex;align-items:baseline;gap:9px;' + c.f(12.5) + ';' + c.lh(1.35) + ';color:' + P.text + ';padding:0 0 ' + c.g(7) + 'px;margin-bottom:' + c.g(7) + 'px;border-bottom:1px solid ' + P.line + '">' +
            '<span style="flex:0 0 auto;position:relative;top:-1px">' + diamond(P.deco, 5) + '</span><span style="min-width:0">' + esc(s) + '</span></div>';
        };
        return { keep: one(items[0]), rest: items.slice(1).map(one).join('') };
      },
      languages: function (items) { return lineList(c, items, { color: P.muted, size: 12.5, gap: 7 }); },
    });
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SERIF,
      html: '<div style="height:5px;background:' + P.deco + '"></div><div style="height:1px;background:' + P.accLine + ';margin-top:2px"></div>' +
        '<div style="padding:34px 56px 22px;text-align:center;border-bottom:1px solid ' + P.accLine + '">' + masthead + '</div>' + intro +
        '<div style="flex:1 0 auto;display:flex;gap:30px;padding:28px 48px 24px">' +
        '<div style="flex:1 1 0;min-width:0">' + main + '</div>' +
        '<div style="flex:0 0 ' + c.col(178) + 'px;width:' + c.col(178) + 'px;min-width:0">' + side + '</div></div>' +
        '<div style="height:1px;background:' + P.accLine + ';margin:0 48px"></div><div style="height:5px;background:' + P.deco + ';margin-top:2px"></div>',
    };
  };

  /* 9 ── Creative Block ────────────────────────────────────────────────── */
  R.creative = function (c) {
    const cv = c.cv, H = c.H, M = c.white;
    // Colour block header: the sidebar colour, or a bold accent band on pale palettes.
    const band = bandColour(c.pal, M.bg, true);
    const S = c.tone(band);
    // Heading colour: the band colour when it reads on white as small text, else the accent.
    const hc = contrast(band, WHITE) >= AA ? band : M.acc;
    const sideBg = mix(band, WHITE, 0.86);
    const sideT = c.tone(sideBg);
    // Filled tags in the band colour (very light bands use the accent), nudged
    // darker or lighter until their text reads at AA (Linen's mid-brown).
    const tagFill = readableFill(contrast(band, sideBg) >= 1.6 ? band : (contrast(c.pal.ac, sideBg) >= 1.6 ? c.pal.ac : mix(band, BLACK, 0.25)));
    const head = function (label) {
      return '<div class="cv-h" style="display:flex;align-items:center;gap:9px;margin-bottom:' + c.g(12) + 'px">' +
        '<span style="flex:0 0 auto;width:24px;height:3px;border-radius:2px;background:' + hc + '"></span>' +
        '<span style="' + c.f(10.5) + ';font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:' + hc + ';' + c.lh(1.3) + '">' + esc(label) + '</span></div>';
    };
    const sideHc = contrast(band, sideBg) >= AA ? band : sideT.acc;
    const sideHead = ruleHead(c, { size: 10, track: '.09em', color: sideHc, after: 10 });
    // The geometric shapes sit behind the name, title and contact row, so they
    // must never lower the contrast of that text: an accent tint when all
    // header text still reads on it, otherwise a tone-on-tone tint that moves
    // away from the text colour (lighter behind dark text, darker behind light).
    const away = S.dark ? BLACK : WHITE;
    const shape = function (t) {
      const tint = mix(S.acc, band, t);
      return [S.text, S.muted, S.acc].every(function (col) { return contrast(col, tint) >= AA; }) ? tint : mix(band, away, (1 - t) * 0.9);
    };
    const header =
      '<div style="position:relative;overflow:hidden;background:' + S.bg + ';padding:44px 52px">' +
      '<div aria-hidden="true" style="position:absolute;top:0;right:0;width:200px;height:200px;border-bottom-left-radius:100%;background:' + shape(0.82) + '"></div>' +
      '<div aria-hidden="true" style="position:absolute;bottom:0;right:150px;width:120px;height:60px;border-radius:60px 60px 0 0;background:' + shape(0.88) + '"></div>' +
      '<div style="position:relative;display:flex;align-items:center;gap:26px">' +
      photo(c, { size: 104, border: '3px solid ' + S.acc, shadow: '0 4px 16px rgba(0,0,0,.25)' }) +
      '<div style="flex:1 1 auto;min-width:0">' +
      '<div style="' + c.f(9.5) + ';letter-spacing:.28em;text-transform:uppercase;font-weight:700;color:' + S.acc + ';' + c.lh(1.3) + '">' + esc(H.cv) + '</div>' +
      (cv.name ? '<div style="' + c.f(40) + ';font-weight:800;letter-spacing:-.02em;' + c.lh(1.06) + ';color:' + S.text + ';margin-top:7px">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(15) + ';font-weight:500;color:' + S.acc + ';' + c.lh(1.35) + ';margin-top:6px">' + esc(cv.title) + '</div>' : '') +
      contactRow(c, { color: S.muted, iconColor: S.acc, icons: true, gap: 16, style: 'margin-top:' + c.g(14) + 'px' }) +
      '</div></div></div>';
    const main = mainFlow(c, stdMain(c, M, { head: head, exp: { orgColor: hc } }));
    const side = sideFlow(c, sideT, {
      head: sideHead,
      personal: { labelColor: sideHc, color: sideT.text },
      skills: function (items) { return { keep: tags(c, items, { bg: tagFill, color: inkOn(tagFill), weight: 500 }) }; },
      languages: function (items) { return lineList(c, items, { color: sideT.text, size: 11, rule: mix(sideHc, sideBg, 0.6), ruleStyle: 'dashed', pad: '3px 0 5px', gap: 4 }); },
    });
    return {
      root: 'display:flex;flex-direction:column', bg: M.bg, font: SANS,
      html: header + columns(main, 'padding:34px 34px 34px 52px', side, c.col(214), 'padding:34px 22px;background:' + sideBg + ';border-left:3px solid ' + mix(band, WHITE, 0.7)),
    };
  };

  /* 10 ── Academic (single column) ────────────────────────────────────── */
  R.academic = function (c) {
    const cv = c.cv, H = c.H, P = c.page;
    const head = ruleHead(c, { size: 11, track: '.06em', color: P.acc, rule: P.line, ruleW: 1, pad: 4, after: 9 });
    const rail = { dateW: c.col(90), rule: P.line, ruleW: 1, dateColor: P.muted, dateSize: 11 };
    const pers = personal(c);
    const header =
      '<div style="border-top:2px solid ' + P.accLine + ';padding-top:' + c.g(16) + 'px">' +
      (cv.name ? '<div style="' + c.f(32) + ';font-weight:600;' + c.lh(1.15) + ';color:' + P.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(15) + ';font-style:italic;letter-spacing:.02em;color:' + P.acc + ';' + c.lh(1.4) + ';margin-top:5px">' + esc(cv.title) + '</div>' : '') +
      '</div>' +
      contactRow(c, { color: P.muted, gap: 18, justify: 'center', size: 11.5, style: 'margin-top:' + c.g(12) + 'px' }) +
      (pers.length ? '<div style="display:flex;flex-wrap:wrap;justify-content:center;column-gap:18px;row-gap:3px;margin-top:' + c.g(5) + 'px;' + c.f(11.5) + ';' + c.lh(1.4) + ';color:' + P.muted + '">' +
        pers.map(function (p) { return '<span><span style="font-style:italic">' + esc(p.label) + c.colon + '</span> ' + esc(p.value) + '</span>'; }).join('') + '</div>' : '');
    const style = 'margin-bottom:' + c.g(15) + 'px';
    let body = '';
    if (cv.summary) body += section(head(H.profile), [summaryBlock(c, { size: 13.5, lh: 1.6, color: P.muted, italic: true })], style);
    if (cv.experience.length) {
      body += section(head(H.experience), cv.experience.map(function (e) {
        return expDated(c, e, Object.assign({ titleColor: P.text, titleSize: 14.5, orgColor: P.acc, orgItalic: true, orgWeight: 400, orgSize: 12.5, bulletColor: P.muted, bulletSize: 12, bulletGap: 2, gap: 12 }, rail));
      }), style);
    }
    if (cv.education.length) {
      body += section(head(H.education), cv.education.map(function (e) {
        return eduDated(c, e, Object.assign({ titleColor: P.text, titleSize: 14, instColor: P.muted, instItalic: true, instSize: 12.5, detailSize: 12, gap: 10 }, rail));
      }), style);
    }
    body += extraSections(c, head, { size: 12.5, color: P.muted }, style);
    body += section(head(H.skills), [inlineList(c, cv.skills, { color: P.text, sepColor: P.acc, size: 13 })], style);
    body += section(head(H.languages), [inlineList(c, cv.languages, { color: P.text, sepColor: P.acc, size: 13 })], style);
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SERIF,
      html: '<div style="padding:26px 60px 16px;text-align:center;border-bottom:2px solid ' + P.accLine + '">' + header + '</div>' +
        '<div style="padding:20px 60px 18px">' + body + '</div>',
    };
  };

  /* 11 ── Tech Terminal (always dark) ─────────────────────────────────── */
  R.tech = function (c) {
    const cv = c.cv, H = c.H, pal = c.pal;
    const bg = isDark(pal.bg) ? pal.bg : '#15171c';
    const T = c.tone(bg);
    const barBg = mix(bg, '#000000', 0.35), headBg = mix(bg, '#000000', 0.18), boxBg = mix(bg, '#ffffff', 0.045);
    const file = slug(cv.name);
    const head = function (label) {
      return '<div class="cv-h" style="' + c.f(10.5) + ';font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:' + T.acc + ';' + c.lh(1.3) + ';margin-bottom:' + c.g(11) + 'px">// ' + esc(label) + '</div>';
    };
    const dot = function (col) { return '<span aria-hidden="true" style="display:inline-block;flex:0 0 auto;width:11px;height:11px;border-radius:50%;background:' + col + '"></span>'; };
    const kv = function (k, html) {
      return '<span style="max-width:100%;min-width:0"><span style="color:' + T.faint + '">"' + k + '":</span> <span style="color:' + T.text + '">"' + html + '"</span></span>';
    };
    const fields = contacts(c).map(function (it) { return kv(it.k, it.html); }).join('');
    const header =
      '<div style="background:' + barBg + ';padding:9px 36px;display:flex;align-items:center;gap:7px;border-bottom:1px solid ' + T.line + '">' +
      dot('#ff5f57') + dot('#febc2e') + dot('#28c840') +
      '<span style="margin-left:10px;min-width:0;' + c.f(10.5) + ';color:' + T.muted + ';' + c.lh(1.3) + '">~/cv/' + esc(file) + '.json</span></div>' +
      '<div style="background:' + headBg + ';padding:22px 36px 20px;border-bottom:1px solid ' + T.line + '">' +
      '<div style="' + c.f(10.5) + ';color:' + T.muted + ';' + c.lh(1.4) + '">$ cat ' + esc(file) + '.json</div>' +
      (cv.name ? '<div style="' + c.f(28) + ';font-weight:700;color:' + T.acc + ';' + c.lh(1.2) + ';margin-top:' + c.g(10) + 'px">"' + esc(cv.name) + '"</div>' : '') +
      (cv.title ? '<div style="' + c.f(12.5) + ';color:' + T.muted + ';' + c.lh(1.4) + ';margin-top:4px">// ' + esc(cv.title) + '</div>' : '') +
      (fields ? '<div style="display:flex;flex-wrap:wrap;column-gap:20px;row-gap:4px;margin-top:' + c.g(12) + 'px;' + c.f(10.5) + ';' + c.lh(1.45) + '">' + fields + '</div>' : '') +
      '</div>';
    // Code blocks are a shade lighter than the page, so text inside them gets its own tone.
    const B = c.tone(boxBg);
    /** A code block. part 'top' / 'bottom' draws one half of a block that is
     *  split for page breaks (header + first bullet kept, the rest may flow);
     *  flow-root stops bullet margins from opening a gap between the halves. */
    const box = function (inner, part) {
      const pad = part === 'top' ? '11px 14px 0' : part === 'bottom' ? '0 14px 11px' : '11px 14px';
      return '<div style="display:flow-root;padding:' + pad + ';background:' + boxBg + ';border-left:2px solid ' + B.acc + '">' + inner + '</div>';
    };
    const style = 'margin-bottom:' + c.g(18) + 'px';
    let main = '';
    if (cv.summary) main += section(head(H.profile), [summaryBlock(c, { size: 11, lh: 1.65, color: T.muted })], style);
    if (cv.experience.length) {
      main += section(head(H.experience), cv.experience.map(function (e) {
        const b = expEntry(c, e, { titleColor: B.text, titleSize: 12.5, titleWeight: 700, orgColor: B.acc, orgSize: 10.5, orgWeight: 400, periodColor: B.muted, periodSize: 10, bulletColor: B.muted, bulletSize: 10.5, bulletGap: 2, bulletTop: 4, indent: 14 });
        const gap = 'margin-bottom:' + c.g(10) + 'px';
        return b.rest
          ? { keep: box(b.keep, 'top'), rest: box(b.rest, 'bottom'), style: gap }
          : { keep: box(b.keep), style: gap };
      }), style);
    }
    if (cv.education.length) {
      main += section(head(H.education), cv.education.map(function (e) {
        const b = eduEntry(c, e, { titleColor: B.text, titleSize: 12.5, titleWeight: 700, instColor: B.muted, periodColor: B.muted, periodSize: 10, instSize: 10.5, detailSize: 10 });
        return { keep: box(b.keep), style: 'margin-bottom:' + c.g(8) + 'px' };
      }), style);
    }
    main += extraSections(c, head, { size: 11, color: T.muted }, style);
    const side = sideFlow(c, T, {
      head: head,
      personal: { labelColor: T.acc, color: T.text, labelSize: 9 },
      skills: function (items) { return lineList(c, items, { color: B.text, size: 10.5, pad: '4px 9px', gap: 3, extra: 'background:' + boxBg }); },
      languages: function (items) { return lineList(c, items, { color: T.muted, size: 10.5, rule: T.line, pad: '0 0 5px', gap: 6 }); },
    });
    return {
      root: 'display:flex;flex-direction:column', bg: bg, font: MONO,
      html: header + columns(main, 'padding:24px 24px 28px 36px;border-right:1px solid ' + T.line, side, c.col(188), 'padding:24px 18px 28px'),
    };
  };

  /* 12 ── Compact Dense ───────────────────────────────────────────────── */
  R.compact = function (c) {
    const cv = c.cv, H = c.H, P = c.page, S = c.tone(bandColour(c.pal, P.bg, false)), I = c.tone(P.tint);
    const headO = { size: 9, track: '.2em', color: P.acc, rule: P.line, ruleW: 1, pad: 3, after: 9 };
    const head = ruleHead(c, headO);
    // The narrow skills column uses tighter tracking so long headings
    // (COMPETÊNCIAS, VAARDIGHEDEN) never break inside a word.
    const narrowHead = ruleHead(c, Object.assign({}, headO, { track: '.12em' }));
    const w3 = c.col(150);
    const style = 'margin-bottom:' + c.g(16) + 'px';
    const contactsHtml = contacts(c).map(function (it) { return '<div>' + it.html + '</div>'; }).join('');
    const header =
      '<div style="background:' + S.bg + ';padding:22px 40px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px 24px">' +
      '<div style="flex:1 1 280px;min-width:0">' +
      (cv.name ? '<div style="' + c.f(27) + ';font-weight:700;' + c.lh(1.12) + ';color:' + S.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(10.5) + ';letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:' + S.acc + ';' + c.lh(1.35) + ';margin-top:4px">' + esc(cv.title) + '</div>' : '') +
      '</div>' +
      (contactsHtml ? '<div style="flex:0 1 auto;max-width:50%;min-width:0;text-align:right;' + c.f(10) + ';' + c.lh(1.6) + ';color:' + S.muted + '">' + contactsHtml + '</div>' : '') +
      '</div>';
    const intro = cv.summary
      ? '<div style="padding:' + c.g(14) + 'px 40px;background:' + I.bg + ';border-bottom:1px solid ' + P.line + '"><div class="cv-keep"><p style="' + c.f(11) + ';' + c.lh(1.6) + ';color:' + I.muted + '">' + escLines(cv.summary) + '</p></div></div>'
      : '';
    const expO = { titleColor: P.text, titleSize: 12, orgColor: P.acc, orgSize: 10.5, periodColor: P.muted, periodSize: 9.5, bulletColor: P.muted, bulletSize: 10.5, bulletGap: 2, bulletTop: 3, bulletLh: 1.45, indent: 12, gap: 12 };
    let col1 = '';
    if (cv.experience.length) col1 += section(head(H.experience), cv.experience.map(function (e) { return expEntry(c, e, expO); }), style);
    col1 += extraSections(c, head, { size: 10.5, color: P.muted, indent: 12, gap: 2 }, style);
    let col2 = '';
    if (cv.education.length) {
      col2 += section(head(H.education), cv.education.map(function (e) {
        const title = e.degree || e.institution, inst = e.degree ? e.institution : '';
        return {
          keep: (title ? '<div style="' + c.f(11.5) + ';font-weight:600;color:' + P.text + ';' + c.lh(1.3) + '">' + esc(title) + '</div>' : '') +
            (inst ? '<div style="' + c.f(10.5) + ';color:' + P.acc + ';' + c.lh(1.35) + ';margin-top:1px">' + esc(inst) + '</div>' : '') +
            (e.period ? '<div style="' + c.f(9.5) + ';color:' + P.muted + ';' + c.lh(1.35) + ';margin-top:1px">' + esc(e.period) + '</div>' : '') +
            (e.detail ? '<div style="' + c.f(9.5) + ';color:' + P.muted + ';' + c.lh(1.4) + ';margin-top:2px">' + esc(e.detail) + '</div>' : ''),
          style: 'margin-bottom:' + c.g(10) + 'px',
        };
      }), style);
    }
    col2 += section(head(H.languages), [lineList(c, cv.languages, { color: P.muted, size: 10.5, gap: 4 })], style);
    col2 += section(head(H.personal), [personalStack(c, { labelColor: P.acc, color: P.text, size: 10, labelSize: 8.5, gap: 6 })], style);
    const col3 = section(narrowHead(H.skills), [lineList(c, cv.skills, { color: P.text, size: 10, lh: 1.35, rule: P.line, pad: '0 0 4px', gap: 4 })], style);
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: header + intro +
        '<div style="flex:1 0 auto;display:flex;align-items:stretch">' +
        '<div style="flex:2 1 0;min-width:0;padding:18px 20px 24px 40px">' + col1 + '</div>' +
        '<div style="flex:1 1 0;min-width:0;padding:18px 18px 24px;border-left:1px solid ' + P.line + '">' + col2 + '</div>' +
        '<div style="flex:0 0 ' + w3 + 'px;width:' + w3 + 'px;min-width:0;padding:18px 24px 24px 16px;border-left:1px solid ' + P.line + '">' + col3 + '</div></div>',
    };
  };

  /* 13 ── Infographic ─────────────────────────────────────────────────── */
  R.infographic = function (c) {
    const cv = c.cv, H = c.H, P = c.page, S = c.tone(bandColour(c.pal, P.bg, true)), sideT = c.tone(P.tint);
    const head = function (T) {
      return function (label) {
        return '<div class="cv-h" style="display:flex;align-items:center;gap:9px;margin-bottom:' + c.g(13) + 'px">' +
          '<span aria-hidden="true" style="flex:0 0 auto;width:' + c.s(10) + 'px;height:' + c.s(10) + 'px;border-radius:50%;background:' + T.deco + '"></span>' +
          '<span style="flex:0 1 auto;' + c.f(11) + ';font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:' + T.text + ';' + c.lh(1.3) + '">' + esc(label) + '</span>' +
          '<span aria-hidden="true" style="flex:1 1 0;min-width:12px;height:2px;background:' + T.accSoft + '"></span></div>';
      };
    };
    const mainHead = head(P);
    const header =
      '<div style="background:' + S.bg + ';padding:40px 50px 30px">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;gap:20px">' +
      '<div style="flex:1 1 auto;min-width:0">' +
      (cv.name ? '<div style="' + c.f(50) + ';font-weight:900;letter-spacing:-.025em;' + c.lh(1.06) + ';color:' + S.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(14) + ';letter-spacing:.07em;text-transform:uppercase;font-weight:600;color:' + S.acc + ';' + c.lh(1.35) + ';margin-top:10px">' + esc(cv.title) + '</div>' : '') +
      '</div>' + photo(c, { size: 92, border: '3px solid ' + S.acc }) + '</div>' +
      contactRow(c, { color: S.muted, iconColor: S.acc, icons: true, gap: 18, style: 'margin-top:' + c.g(18) + 'px' }) +
      '</div>';
    // Experience on a rail with a marker per role.
    // The rail is drawn by two touching wrappers (kept head + flowing bullets),
    // so the heading stays outside it and each marker sits beside its role.
    const rail = function (inner, bottom, marker) {
      return '<div style="position:relative;margin-left:4px;padding:0 0 ' + bottom + 'px 21px;border-left:2px solid ' + P.accSoft + '">' +
        (marker ? '<span aria-hidden="true" style="position:absolute;left:-9px;top:' + c.s(1.5) + 'px;width:16px;height:16px;border-radius:50%;background:' + P.deco + ';border:4px solid ' + P.bg + '"></span>' : '') +
        inner + '</div>';
    };
    const exp = function (e) {
      const b = expEntry(c, e, { titleColor: P.text, orgColor: P.acc, periodColor: P.muted, bulletColor: P.muted, gap: 0 });
      const gap = c.g(18);
      return b.rest
        ? { keep: rail(b.keep, 0, true), rest: rail(b.rest, gap, false) }
        : { keep: rail(b.keep, gap, true) };
    };
    const style = 'margin-bottom:' + c.g(22) + 'px';
    let main = '';
    if (cv.summary) main += section('', [summaryBlock(c, { size: 13, lh: 1.7, color: P.muted, extra: 'padding-bottom:' + c.g(20) + 'px;border-bottom:1px solid ' + P.line })], style);
    if (cv.experience.length) main += section(mainHead(H.experience), cv.experience.map(exp), style);
    if (cv.education.length) {
      main += section(mainHead(H.education), cv.education.map(function (e) {
        return eduEntry(c, e, { titleColor: P.text, instColor: P.muted, periodColor: P.muted });
      }), style);
    }
    main += extraSections(c, mainHead, { size: 11.5, color: P.muted }, style);
    // Languages: CEFR dots only when the user's text contains a level A1–C2.
    const langs = function (items) {
      const one = function (s) {
        const lvl = cefrLevel(s);
        let dots = '';
        if (lvl) {
          dots = '<div aria-hidden="true" style="display:flex;gap:4px;margin-top:4px">';
          for (let i = 1; i <= 6; i++) dots += '<span style="width:' + c.s(8) + 'px;height:' + c.s(8) + 'px;border-radius:50%;background:' + (i <= lvl ? sideT.deco : sideT.accSoft) + '"></span>';
          dots += '</div>';
        }
        return '<div style="margin-bottom:' + c.g(10) + 'px"><div style="' + c.f(11) + ';color:' + sideT.text + ';' + c.lh(1.35) + '">' + esc(s) + '</div>' + dots + '</div>';
      };
      return { keep: one(items[0]), rest: items.slice(1).map(one).join('') };
    };
    const side = sideFlow(c, sideT, {
      head: head(sideT),
      skills: function (items) { return { keep: tags(c, items, { bg: sideT.accSoft, color: sideT.text, size: 10.5 }) }; },
      languages: langs,
    });
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: header + columns(main, 'padding:30px 32px 32px 50px', side, c.col(214), 'padding:30px 22px 32px;background:' + sideT.bg),
    };
  };

  /* 14 ── Card Layout ─────────────────────────────────────────────────── */
  R.card = function (c) {
    const cv = c.cv, H = c.H, P = c.page, S = c.tone(bandColour(c.pal, P.bg, true));
    const cardBg = P.dark ? mix(P.bg, '#ffffff', 0.07) : '#ffffff';
    const C = c.tone(cardBg);
    const shadow = P.dark ? '0 2px 14px rgba(0,0,0,.35)' : '0 2px 12px rgba(0,0,0,.07)';
    const cardBase = 'background:' + cardBg + ';box-shadow:' + shadow;
    const cardStyle = cardBase + ';border-radius:10px;padding:18px 20px;margin-bottom:' + c.g(14) + 'px';
    // A role card may break between bullets on a page edge: the top half
    // (header + first bullet) is kept together, the rest may flow on. Each half
    // carries the full shadow inside a wrapper that clips it at the seam, so
    // the halves join invisibly (flow-root keeps the negative margins local).
    const clip = P.dark ? 18 : 16;
    const halfCard = function (inner, top) {
      return '<div style="overflow:hidden;' + (top
        ? 'margin:-' + clip + 'px -' + clip + 'px 0;padding:' + clip + 'px ' + clip + 'px 0'
        : 'margin:0 -' + clip + 'px -' + clip + 'px;padding:0 ' + clip + 'px ' + clip + 'px') + '">' +
        '<div style="display:flow-root;' + cardBase + ';border-radius:' + (top ? '10px 10px 0 0;padding:18px 20px 0' : '0 0 10px 10px;padding:0 20px 18px') + '">' +
        inner + '</div></div>';
    };
    const roleCard = function (b) {
      if (!b.rest) return { keep: '<div style="' + cardStyle + '">' + b.keep + '</div>' };
      return {
        keep: halfCard(b.keep, true), rest: halfCard(b.rest, false),
        keepStyle: 'display:flow-root', style: 'display:flow-root;margin-bottom:' + c.g(14) + 'px',
      };
    };
    const head = ruleHead(c, { size: 9.5, track: '.18em', color: C.acc, after: 10 });
    const card = function (label, blocks) { return section(head(label), blocks, cardStyle); };
    const header =
      '<div style="background:' + S.bg + ';padding:34px 36px 26px">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:16px">' +
      '<div style="flex:1 1 auto;min-width:0">' +
      (cv.name ? '<div style="' + c.f(34) + ';font-weight:700;letter-spacing:-.01em;' + c.lh(1.1) + ';color:' + S.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(12) + ';letter-spacing:.08em;text-transform:uppercase;font-weight:600;color:' + S.acc + ';' + c.lh(1.35) + ';margin-top:6px">' + esc(cv.title) + '</div>' : '') +
      '</div>' + photo(c, { size: 76, radius: '10px', border: '2px solid ' + S.acc }) + '</div>' +
      contactRow(c, { color: S.muted, iconColor: S.acc, icons: true, gap: 16, style: 'margin-top:' + c.g(14) + 'px' }) +
      '</div>';
    const expO = { titleColor: C.text, orgColor: C.acc, periodColor: C.muted, bulletColor: C.muted, bulletSize: 11, gap: 0 };
    let colA = '';
    if (cv.summary) colA += card(H.profile, [summaryBlock(c, { size: 11.5, lh: 1.65, color: C.muted })]);
    if (cv.experience.length) {
      // Each role is its own card; the heading sits above the first card.
      const pageHead = ruleHead(c, { size: 9.5, track: '.18em', color: P.acc, after: 9, extra: 'padding-left:4px' });
      colA += section(pageHead(H.experience), cv.experience.map(function (e) { return roleCard(expEntry(c, e, expO)); }), '');
    }
    colA += cv.sections.map(function (s) { return card(s.title || H.additional, [listBlock(c, s.items, { size: 11, color: C.muted })]); }).join('');
    let colB = '';
    if (cv.education.length) colB += card(H.education, cv.education.map(function (e) { return eduEntry(c, e, { titleColor: C.text, instColor: C.muted, periodColor: C.muted, titleSize: 12, gap: 12 }); }));
    if (cv.skills.length) colB += card(H.skills, [{ keep: tags(c, cv.skills, { bg: C.soft, color: C.text }) }]);
    if (cv.languages.length) colB += card(H.languages, [lineList(c, cv.languages, { color: C.muted, size: 11, gap: 5 })]);
    const pers = personalStack(c, { labelColor: C.acc, color: C.text });
    if (pers) colB += card(H.personal, [pers]);
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: header + '<div style="flex:1 0 auto;display:flex;align-items:flex-start;gap:16px;padding:24px 30px 20px">' +
        '<div style="flex:1.25 1 0;min-width:0">' + colA + '</div>' +
        '<div style="flex:1 1 0;min-width:0">' + colB + '</div></div>',
    };
  };

  /* 15 ── Magazine ────────────────────────────────────────────────────── */
  R.magazine = function (c) {
    const cv = c.cv, H = c.H, P = c.page;
    const head = ruleHead(c, { size: 10, track: '.25em', color: P.acc, rule: P.deco, ruleW: 2, pad: 4, after: 12 });
    const kicker = esc(H.cv) + (cv.location ? ' · ' + esc(cv.location) : '');
    const masthead =
      '<div style="' + c.f(9.5) + ';letter-spacing:.35em;text-transform:uppercase;color:' + P.muted + ';' + c.lh(1.4) + '">' + kicker + '</div>' +
      (cv.name ? '<div style="font-family:' + DISPLAY + ';' + c.f(62) + ';font-weight:900;letter-spacing:-.02em;' + c.lh(1.06) + ';color:' + P.text + ';margin-top:' + Math.round(Math.max(c.s(8), c.g(8))) + 'px">' + esc(cv.name) + '</div>' : '') +
      '<div style="display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:6px 24px;margin-top:' + Math.round(Math.max(c.s(10), c.g(10))) + 'px">' +
      (cv.title ? '<div style="flex:0 1 auto;min-width:0;' + c.f(16) + ';font-weight:600;letter-spacing:.03em;color:' + P.acc + ';' + c.lh(1.3) + '">' + esc(cv.title) + '</div>' : '') +
      contactRow(c, { color: P.muted, gap: 16, size: 10.5, skip: ['location'], style: 'flex:0 1 auto;min-width:0' }) +
      '</div>';
    // Pull-quote profile with a large first letter.
    let quote = '';
    if (cv.summary) {
      const chars = Array.from(cv.summary);
      quote = '<p style="display:flow-root;' + c.f(14.5) + ';font-weight:300;' + c.lh(1.65) + ';color:' + P.muted + ';padding-bottom:' + c.g(18) + 'px;border-bottom:1px solid ' + P.line + '">' +
        '<span style="float:left;font-family:' + DISPLAY + ';' + c.f(56) + ';font-weight:900;line-height:.82;color:' + P.acc + ';margin:' + c.s(5) + 'px ' + c.s(6) + 'px ' + c.s(2) + 'px 0">' + esc(chars[0]) + '</span>' +
        escLines(chars.slice(1).join('')) + '</p>';
    }
    const style = 'margin-bottom:' + c.g(18) + 'px';
    let main = '';
    if (quote) main += '<div class="cv-keep" style="margin-bottom:' + c.g(20) + 'px">' + quote + '</div>';
    if (cv.experience.length) {
      main += section(head(H.experience), cv.experience.map(function (e) {
        const b = expEntry(c, e, { titleColor: P.text, titleSize: 16, titleWeight: 700, orgColor: P.acc, orgSize: 12, periodColor: P.muted, periodSize: 10.5, bulletColor: P.muted, bulletSize: 12, bulletGap: 4, gap: 0 });
        return { keep: b.keep, rest: b.rest, style: 'margin-bottom:' + c.g(14) + 'px;padding-bottom:' + c.g(14) + 'px;border-bottom:1px solid ' + P.line };
      }), style);
    }
    if (cv.education.length) {
      main += section(head(H.education), cv.education.map(function (e) {
        return eduEntry(c, e, { titleColor: P.text, titleSize: 13, instColor: P.muted, periodColor: P.muted });
      }), style);
    }
    main += extraSections(c, head, { size: 12, color: P.muted }, style);
    const side = sideFlow(c, P, {
      head: ruleHead(c, { size: 9.5, color: P.acc, rule: P.line }),
      skills: function (items) { return lineList(c, items, { color: P.text, size: 11.5, pad: '0 0 0 10px', gap: 7, extra: 'border-left:2px solid ' + P.deco }); },
      languages: function (items) { return lineList(c, items, { color: P.muted, size: 11.5, gap: 6 }); },
    });
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: '<div style="height:6px;background:' + P.deco + '"></div>' +
        '<div style="padding:30px 48px 20px;border-bottom:3px solid ' + P.text + '">' + masthead + '</div>' +
        columns(main, 'padding:26px 30px 30px 48px;border-right:1px solid ' + P.line, side, c.col(186), 'padding:26px 22px 30px'),
    };
  };

  /* 16 ── Split Screen ────────────────────────────────────────────────── */
  R.split = function (c) {
    const cv = c.cv, H = c.H, pal = c.pal;
    // Always a clearly dark panel against a light content area: the sidebar or
    // accent colour when it is dark, otherwise the more colourful of the two
    // (Terracotta stays terracotta), deepened until white text reads at 7:1.
    const base = isDark(pal.sidebar) ? pal.sidebar : isDark(pal.ac) ? pal.ac : chroma(pal.sidebar) > chroma(pal.ac) ? pal.sidebar : pal.ac;
    const leftBg = deepen(base, 7);
    const panelW = c.col(226);
    const rightBg = isDark(pal.bg) ? mix(pal.bg, '#ffffff', 0.94) : pal.bg;
    const L = c.tone(leftBg), Rt = c.tone(rightBg);
    const lhead = ruleHead(c, { size: 9.5, track: '.16em', color: L.acc, after: 9 });
    const contact = contactStack(c, { color: L.muted, iconColor: L.acc, icons: true, size: 10.5 });
    const left =
      photo(c, { size: 112, border: '3px solid ' + L.acc, style: 'margin:0 auto ' + c.g(26) + 'px' }) +
      (contact ? section(lhead(H.contact), [contact], 'margin-bottom:' + c.g(22) + 'px') : '') +
      sideFlow(c, L, {
        head: lhead,
        skills: function (items) { return lineList(c, items, { color: L.text, size: 11, rule: L.line, pad: '2px 0 4px', gap: 4 }); },
        languages: function (items) { return lineList(c, items, { color: L.muted, size: 11, gap: 4 }); },
      });
    const nameBlock = (cv.name || cv.title)
      ? '<div style="border-bottom:3px solid ' + Rt.deco + ';padding-bottom:' + c.g(16) + 'px;margin-bottom:' + c.g(24) + 'px">' +
        (cv.name ? '<div style="' + c.f(36) + ';font-weight:700;letter-spacing:-.01em;' + c.lh(1.1) + ';color:' + Rt.text + '">' + esc(cv.name) + '</div>' : '') +
        (cv.title ? '<div style="' + c.f(13) + ';letter-spacing:.06em;text-transform:uppercase;font-weight:600;color:' + Rt.acc + ';' + c.lh(1.35) + ';margin-top:6px">' + esc(cv.title) + '</div>' : '') +
        '</div>' : '';
    const main = nameBlock + mainFlow(c, stdMain(c, Rt, { summary: { size: 12.5, lh: 1.75 } }));
    return {
      root: 'display:flex;align-items:stretch', bg: rightBg, font: SANS,
      html: '<div style="flex:0 0 ' + panelW + 'px;width:' + panelW + 'px;background:' + leftBg + ';color:' + L.text + ';padding:42px 24px 36px">' + left + '</div>' +
        '<div style="flex:1 1 0;min-width:0;background:' + rightBg + ';color:' + Rt.text + ';padding:42px 42px 40px">' + main + '</div>',
    };
  };

  /* 17 ── Badge Style ─────────────────────────────────────────────────── */
  R.badge = function (c) {
    // The banner must stand out, so the body stays light even on dark palettes.
    const pal = c.pal, bodyBg = isDark(pal.bg) ? mix(pal.bg, '#ffffff', 0.95) : pal.bg;
    const cv = c.cv, H = c.H, P = c.tone(bodyBg), S = c.tone(bandColour(pal, bodyBg, true)), sideT = c.tone(P.tint);
    // Slanted edge as inline SVG (html2canvas does not support clip-path).
    const slant = '<svg aria-hidden="true" focusable="false" width="' + c.W + '" height="44" viewBox="0 0 ' + c.W + ' 44" preserveAspectRatio="none" style="display:block;width:100%;height:44px;margin-top:-1px"><polygon points="0,0 ' + c.W + ',0 0,44" fill="' + S.bg + '"/></svg>';
    const header =
      '<div style="background:' + S.bg + ';padding:42px 48px 14px">' +
      '<div style="' + c.f(9.5) + ';letter-spacing:.35em;text-transform:uppercase;color:' + S.acc + ';' + c.lh(1.3) + ';margin-bottom:' + c.g(14) + 'px">' + esc(H.cv) + '</div>' +
      '<div style="display:flex;align-items:center;gap:22px">' +
      photo(c, { size: 96, border: '3px solid ' + S.acc }) +
      '<div style="flex:1 1 auto;min-width:0">' +
      (cv.name ? '<div style="' + c.f(40) + ';font-weight:900;letter-spacing:-.02em;' + c.lh(1.06) + ';color:' + S.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(15) + ';font-weight:500;color:' + S.acc + ';' + c.lh(1.35) + ';margin-top:7px">' + esc(cv.title) + '</div>' : '') +
      contactRow(c, { color: S.muted, gap: 16, size: 10.5, style: 'margin-top:' + c.g(12) + 'px' }) +
      '</div></div></div>' + slant;
    const main = mainFlow(c, stdMain(c, P, { summary: { size: 12.5, lh: 1.75 } }));
    const side = sideFlow(c, sideT, {
      head: ruleHead(c, { size: 9.5, color: sideT.acc, rule: sideT.line }),
      skills: function (items) { return { keep: tags(c, items, { bg: sideT.soft, color: sideT.text }) }; },
    });
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: header + columns(main, 'padding:14px 32px 32px 48px', side, c.col(212), 'padding:20px 22px 32px;background:' + sideT.bg),
    };
  };

  /* 18 ── European Classic (single column) ────────────────────────────── */
  R.euro = function (c) {
    const cv = c.cv, H = c.H, P = c.page;
    const head = ruleHead(c, { color: P.acc, rule: P.line, after: 10 });
    const rail = { dateW: c.col(98), rule: P.accLine, ruleW: 2, dateColor: P.muted, dateSize: 10.5, gap: 12, bulletGap: 2 };
    const cells = contacts(c).map(function (it) {
      return '<div style="display:flex;align-items:flex-start;gap:' + c.s(7) + 'px;min-width:0"><span style="flex:0 0 auto;padding-top:' + c.s(2) + 'px">' + icon(c, it.icon, P.acc, 11) + '</span><span style="min-width:0">' + it.html + '</span></div>';
    }).concat(personal(c).map(function (p) {
      return '<div style="min-width:0"><span style="color:' + P.faint + '">' + esc(p.label) + c.colon + '</span> <span style="color:' + P.text + '">' + esc(p.value) + '</span></div>';
    }));
    const header =
      '<div style="display:flex;align-items:flex-start;gap:26px">' +
      photo(c, { w: 92, h: 114, radius: '6px', border: '1px solid ' + P.line }) +
      '<div style="flex:1 1 auto;min-width:0">' +
      (cv.name ? '<div style="' + c.f(34) + ';font-weight:700;letter-spacing:-.01em;' + c.lh(1.12) + ';color:' + P.text + '">' + esc(cv.name) + '</div>' : '') +
      (cv.title ? '<div style="' + c.f(13) + ';letter-spacing:.06em;text-transform:uppercase;font-weight:600;color:' + P.acc + ';' + c.lh(1.35) + ';margin-top:5px">' + esc(cv.title) + '</div>' : '') +
      (cells.length ? '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:' + c.s(6) + 'px 22px;margin-top:' + c.g(14) + 'px;' + c.f(10.5) + ';' + c.lh(1.4) + ';color:' + P.muted + '">' + cells.join('') + '</div>' : '') +
      '</div></div>';
    const style = 'margin-bottom:' + c.g(15) + 'px';
    let body = '';
    if (cv.summary) body += section(head(H.profile), [summaryBlock(c, { size: 12.5, lh: 1.6, color: P.muted })], style);
    if (cv.experience.length) {
      body += section(head(H.experienceFull), cv.experience.map(function (e) {
        return expDated(c, e, Object.assign({ titleColor: P.text, titleSize: 14, orgColor: P.acc, bulletColor: P.muted }, rail));
      }), style);
    }
    if (cv.education.length) {
      body += section(head(H.education), cv.education.map(function (e) {
        return eduDated(c, e, Object.assign({ titleColor: P.text, titleSize: 13, instColor: P.muted }, rail));
      }), style);
    }
    if (cv.skills.length) body += section(head(H.skills), [{ keep: tags(c, cv.skills, { bg: P.soft, color: P.text, size: 11 }) }], style);
    body += section(head(H.languages), [inlineList(c, cv.languages, { color: P.text, sepColor: P.acc, size: 12 })], style);
    body += extraSections(c, head, { size: 11.5, color: P.muted }, style);
    return {
      root: 'display:flex;flex-direction:column', bg: P.bg, font: SANS,
      html: '<div style="padding:28px 48px 18px;border-bottom:2px solid ' + P.deco + '">' + header + '</div>' +
        '<div style="padding:20px 48px 24px">' + body + '</div>',
    };
  };

  /* ==========================================================================
     7. Public API
     ========================================================================== */

  function layoutById(id) {
    for (let i = 0; i < LAYOUTS.length; i++) if (LAYOUTS[i].id === id) return LAYOUTS[i];
    return null;
  }
  function paletteById(id) {
    for (let i = 0; i < PALETTES.length; i++) if (PALETTES[i].id === id) return PALETTES[i];
    return null;
  }

  /** Palette id or object → a palette with validated #rrggbb colours. */
  function resolvePalette(p, layout) {
    const base = paletteById(layout.defaultPalette) || PALETTES[0];
    if (typeof p === 'string') return paletteById(p) || base;
    if (isObj(p)) {
      const known = typeof p.id === 'string' ? paletteById(p.id) : null;
      const from = known || base;
      const col = function (k) { const v = parseHex(get(p, k)); return v ? toHex(v) : from[k]; };
      return { id: known ? known.id : 'custom', name: known ? known.name : 'Custom', bg: col('bg'), sidebar: col('sidebar'), ac: col('ac'), dark: isDark(col('bg')), family: from.family };
    }
    return base;
  }

  function render(layoutId, palette, rawCv, opts) {
    opts = isObj(opts) ? opts : {};
    const cv = normalize(rawCv);
    let layout = layoutById(layoutId) || layoutById('minimal');
    const pal = resolvePalette(palette, layout);
    let out, c;
    try {
      c = makeContext(layout, pal, cv, opts);
      out = R[layout.id](c);
    } catch (err) {
      // A renderer bug must never take the page down: fall back to Minimal.
      if (typeof console !== 'undefined' && console.error) console.error('[CV.render] ' + layout.id + ' failed:', err);
      layout = layoutById('minimal');
      c = makeContext(layout, pal, cv, opts);
      out = R.minimal(c);
    }
    const id = typeof opts.id === 'string' && /^[a-z0-9-]{1,40}$/i.test(opts.id) ? opts.id : newId();
    const sel = '.cv-doc[data-cvid="' + id + '"]';
    const fontStack = own(FONT_STACKS, opts.font) || '';
    // Scoped reset: beats host-page element rules (p, ul, span…) yet loses to the
    // inline styles every template element carries. (Host rules with an ID or
    // !important can still win: the preview container must not use them.)
    const css =
      sel + ' *,' + sel + ' *::before,' + sel + ' *::after{box-sizing:border-box;margin:0;padding:0;border:0 none;' +
      'background:transparent;box-shadow:none;font:inherit;line-height:inherit;font-variant:inherit;' +
      'letter-spacing:inherit;word-spacing:inherit;text-transform:inherit;text-align:inherit;text-indent:inherit;' +
      'text-shadow:inherit;white-space:inherit;direction:inherit;vertical-align:baseline;color:inherit}' +
      sel + ' a{color:inherit;text-decoration:none}' +
      (fontStack ? sel + ',' + sel + ' *{font-family:' + fontStack + ' !important}' : '');
    const bgText = isDark(out.bg) ? CHALK : INK;
    // The root resets every inherited property a host page could leak in
    // (direction, small caps, OpenType features, text shadows, hyphenation…).
    const rootStyle =
      'width:' + c.W + 'px;min-height:' + c.PH + 'px;box-sizing:border-box;position:relative;margin:0;padding:0;border:0 none;box-shadow:none;' +
      'background:' + out.bg + ';color:' + bgText + ';font-family:' + (fontStack || out.font) + ';' + c.f(11) + ';line-height:1.5;' +
      'font-weight:400;font-style:normal;font-variant:normal;font-feature-settings:normal;font-variation-settings:normal;' +
      'font-kerning:auto;font-stretch:normal;font-size-adjust:none;letter-spacing:normal;word-spacing:normal;' +
      'text-transform:none;text-indent:0;text-shadow:none;text-align:left;white-space:normal;overflow-wrap:anywhere;' +
      'word-break:normal;hyphens:manual;direction:ltr;unicode-bidi:isolate;writing-mode:horizontal-tb;visibility:visible;' +
      '-webkit-text-size-adjust:100%;text-size-adjust:100%;-webkit-print-color-adjust:exact;print-color-adjust:exact;' +
      (out.root || '');
    return '<div class="cv-doc" data-layout="' + layout.id + '" data-paper="' + c.paperKey + '" data-cvid="' + id + '" lang="' + c.lang + '" style="' + rootStyle + '">' +
      '<style>' + css + '</style>' + out.html + '</div>';
  }

  /** Same as render() at A4 with the demo CV by default (image generation). */
  function renderThumb(layoutId, paletteId, cv) {
    return render(layoutId, paletteId, cv || DEMO, { paper: 'A4' });
  }

  const api = {
    LAYOUTS: deepFreeze(LAYOUTS),
    PALETTES: deepFreeze(PALETTES),
    DEMO: deepFreeze(DEMO),
    DEMO_PHOTO: DEMO_PHOTO,
    LANGS: deepFreeze(LANGS),
    HEADINGS: deepFreeze(HEADINGS),
    PAPER: deepFreeze(PAPER),
    FONTS: deepFreeze(FONTS),
    LIMITS: deepFreeze(LIMITS),
    normalize: normalize,
    normalizeReport: normalizeReport,
    esc: esc,
    render: render,
    renderThumb: renderThumb,
    layout: layoutById,
    palette: paletteById,
    cefrLevel: cefrLevel,
    // exposed for tests and tooling
    _contrast: contrast,
    _tone: function (surface, paletteId) { return makeTone(toHex(parseHex(surface) || [255, 255, 255]), paletteById(paletteId) || PALETTES[0]); },
  };

  root.CV = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
