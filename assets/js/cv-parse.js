/*!
 * YourCVy — cv-parse.js
 *
 * Offline CV reading:
 *   - pdfToText():  pdf.js text extraction with line and column reconstruction
 *   - docxToText(): mammoth raw-text extraction
 *   - parse():      heuristic CV text parser (fallback when the AI reader is unavailable,
 *                   and a gap-filler for the AI result). Output = canonical CV shape (SPEC §3).
 *   - parseWithReport(): the same, plus { truncated, notes[], kind:'cv'|'letter' } so the app can say what was cut
 *                   or that the file looks like a cover letter.
 *   - detectLang(): en | de | fr | es | it | nl | pt (stop words + section headings)
 *   - looksScanned(): too little text per page → probably an image-only PDF
 *
 * Pure: no DOM, no network, no globals besides `CVParse`. parse() never throws.
 * Libraries (pdf.js, mammoth) are passed in by the caller; nothing is fetched here.
 * Unicode-aware throughout (\p{L} with the `u` flag) so Greek, Cyrillic, Polish, Czech… survive.
 * Classic script with a UMD-style export so Node tests can require() it.
 */
(function (root) {
  'use strict';

  // ═══════════════════════════════════════════════════════════════════════
  // 0. Constants and small helpers
  // ═══════════════════════════════════════════════════════════════════════

  const LANGS = ['en', 'de', 'fr', 'es', 'it', 'nl', 'pt'];

  /** Caps mirror the server-side normaliser (netlify/functions/chat.js) so AI and offline results merge cleanly.
   *  Anything cut is reported by parseWithReport() — nothing is truncated silently. */
  const LIMITS = {
    input: 200000, line: 1500,
    name: 120, title: 160, email: 160, phone: 60, location: 120, linkedin: 200, website: 200,
    dateOfBirth: 60, nationality: 80, workPermit: 160, availability: 160, summary: 3000,
    experience: 30, expField: 160, period: 80, bullets: 20, bullet: 600,
    education: 30, eduField: 200, detail: 400,
    skills: 60, skill: 80, languages: 20, language: 80,
    sections: 10, sectionTitle: 80, sectionItems: 30, sectionItem: 400,
  };

  const uniq = (arr) => Array.from(new Set(arr));
  const escRx = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const collapse = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const hasLetter = (s) => /\p{L}/u.test(s);
  const isAllCaps = (s) => /\p{Lu}/u.test(s) && !/\p{Ll}/u.test(s);
  const wordList = (s) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
  const lc = (s) => String(s).toLowerCase();

  /** Trim separators/decoration from both ends of a fragment (keeps closing brackets and full stops). */
  const stripEdges = (s) => String(s)
    .replace(/^[\s|:;,·•\-‐-―−=_*#~>/\\]+/u, '')
    .replace(/[\s|:;,·•\-‐-―−=_*#~</\\]+$/u, '')
    .trim();

  /** "ANNA-LENA O'BRIEN" → "Anna-Lena O'Brien", "MCDONALD" → "McDonald" (only used for text typed in capitals). */
  const smartCase = (s) => lc(s)
    .replace(/(^|[\s\-'’(/])(\p{Ll})/gu, (m, p, c) => p + c.toUpperCase())
    .replace(/(^|[^\p{L}])Mc(\p{Ll})/gu, (m, p, c) => p + 'Mc' + c.toUpperCase());

  // Acronyms that stay in capitals when an ALL-CAPS job title or headline is title-cased (R-13/R-19).
  const ACRONYMS = new Set(('ceo cfo coo cto cio cmo cpo cso cdo cro vp svp evp avp hr it ux ui qa qc pr seo sem sap aws gcp erp crm bi ml ai ' +
    'nhs gp rn rgn hgv lgv cnc cad bim gis hse ehs r&d pmo emea apac dach eu uk us usa uae b2b b2c fmcg ngo sql php ios api ' +
    'saas kam bdm ict mep ppc smm dpo gdpr esg ifrs gaap cpa acca cima aat tefl esl sen send').split(' '));
  /** "SENIOR UX DESIGNER" → "Senior UX Designer", "HEAD OF IT" → "Head of IT". Text that is not ALL CAPS is left alone. */
  function titleCaseCaps(s) {
    if (!isAllCaps(s) || !/\p{Lu}{4,}/u.test(s)) return s;   // "CEO", "VP HR": acronyms only — keep
    let first = true;
    return s.split(/(\s+)/).map((w) => {
      if (/^\s+$/.test(w) || !w) return w;
      const core = lc(w).replace(/^[^\p{L}]+|[^\p{L}&]+$/gu, '');
      const isFirst = first;
      first = false;
      if (ACRONYMS.has(core)) return w;
      if (!isFirst && SMALL_WORDS.has(core)) return lc(w);
      return smartCase(w);
    }).join('');
  }

  /** Split on any of `seps` (single characters) that are not inside (…) or […]. */
  function splitOutside(s, seps) {
    const out = [];
    let depth = 0, cur = '';
    for (const ch of s) {
      if (ch === '(' || ch === '[') depth++;
      else if ((ch === ')' || ch === ']') && depth > 0) depth--;
      if (depth === 0 && seps.indexOf(ch) !== -1) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    out.push(cur);
    return out.map((x) => x.trim()).filter(Boolean);
  }

  // Bullets: glyphs, dash + space, "1." / "1)" / "a)" list markers.
  const BULLET_RX = /^\s*(?:[•●○◦▪▫■□◆◇◼◻►▸▹▶→⇒➢➤✓✔✗✘★☆❖⁃∙·*~»›‣]+|[-‐-―−](?=\s)|\d{1,2}[.)](?=\s)|[a-z]\)(?=\s))\s*/u;
  const isBullet = (s) => BULLET_RX.test(s) && stripBullet(s).length > 0;
  const stripBullet = (s) => s.replace(BULLET_RX, '').trim();
  const INLINE_BULLET_RX = /\s+[•●▪■◆►▸➢➤✓✔]\s+/u;

  // Words that may stay lowercase inside names, headings and titles.
  const SMALL_WORDS = new Set(('of and the for in at to on with a an & und der die das des den dem für im am an zu von vom zur zum ' +
    'de del della dei di da du des la le les el los las et y e en et ou o van het een voor bij op ter ten do dos das em no na ao').split(' '));
  const NAME_PARTICLES = new Set('de del della di da dal du des la le van von der den ter ten zu dos das do e y bin al el st. mc'.split(' '));

  // ═══════════════════════════════════════════════════════════════════════
  // 1. Dates and periods (7 languages)
  // ═══════════════════════════════════════════════════════════════════════

  const MONTH_WORDS = uniq([
    // en
    'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
    'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
    // de
    'januar', 'jänner', 'februar', 'märz', 'maerz', 'mai', 'juni', 'juli', 'oktober', 'dezember', 'mär', 'mrz', 'okt', 'dez',
    // fr
    'janvier', 'février', 'fevrier', 'mars', 'avril', 'juin', 'juillet', 'août', 'aout', 'septembre', 'octobre', 'novembre',
    'décembre', 'decembre', 'janv', 'févr', 'fév', 'fevr', 'avr', 'juil', 'déc',
    // es
    'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'setiembre', 'octubre', 'noviembre',
    'diciembre', 'ene', 'abr', 'ago', 'dic',
    // it
    'gennaio', 'febbraio', 'aprile', 'maggio', 'giugno', 'luglio', 'settembre', 'ottobre', 'dicembre', 'gen', 'mag', 'giu', 'lug', 'set', 'ott',
    // nl
    'januari', 'februari', 'maart', 'mei', 'augustus', 'mrt',
    // pt
    'janeiro', 'fevereiro', 'março', 'maio', 'junho', 'julho', 'setembro', 'outubro', 'dezembro', 'fev', 'out',
  ]).sort((a, b) => b.length - a.length);

  const PRESENT_WORDS = uniq([
    'present', 'current', 'currently', 'now', 'today', 'ongoing', 'to date', 'date',
    'heute', 'bis heute', 'aktuell', 'jetzt', 'dato', 'bis dato', 'laufend', 'gegenwärtig', 'derzeit',
    'actualidad', 'la actualidad', 'actualmente', 'actual', 'presente', 'hoy', 'la fecha',
    "aujourd'hui", 'aujourd’hui', 'présent', 'en cours', 'ce jour', 'à ce jour', 'maintenant',
    'oggi', 'ad oggi', 'attuale', 'in corso',
    'heden', 'nu', 'huidig', 'tot heden',
    'atual', 'atualmente', 'atualidade', 'actualidade', 'o momento', 'momento', 'hoje',
  ]).sort((a, b) => b.length - a.length);

  const MONTH = '(?:' + MONTH_WORDS.map(escRx).join('|') + ')\\.?';
  const YEAR = '(?:19|20)\\d{2}';
  // One point in time: "March 2019", "Mar. 2019", "03/2019", "3.2019", "14.03.2019", "2019-03", "2019".
  const POINT = '(?:' + MONTH + '\\s{0,2}(?:de\\s+)?(?:' + YEAR + '|[\'’]\\d{2})' +
    '|\\d{1,2}[./]\\d{1,2}[./]' + YEAR +
    '|(?:0?[1-9]|1[0-2])\\s?[./]\\s?' + YEAR +
    '|(?:0?[1-9]|1[0-2])-' + YEAR +
    '|' + YEAR + '[./-](?:0[1-9]|1[0-2])' +
    '|' + YEAR + ')(?!\\d)';
  const PRESENT = '(?:' + PRESENT_WORDS.map(escRx).join('|') + ')(?![\\p{L}])';
  const SEP = '(?:\\s*[-\\u2010-\\u2015\\u2212~→]+\\s*|\\s+(?:to|until|till|bis|à|au|al|a|hasta|tot|até|ate|fino a|fino al|t/m)\\s+)';
  const PRE = '(^|[^\\p{L}\\p{N}])';

  // Open-ended phrases whose preposition carries the meaning: kept whole ("April 2018 – to date", "2021 – até ao momento") (R-10).
  const TO_DATE = '(?:to date|till date|until today|bis dato|tot heden|tot nu|à ce jour|ad oggi|a oggi|fino ad oggi|' +
    'até (?:ao|o) momento|até à data|até a data|até hoje|até agora|hasta la fecha|a la fecha|hasta hoy|hasta ahora)(?![\\p{L}])';
  const TO_DATE_RX = new RegExp(PRE + '(' + POINT + ')\\s*(?:[-\\u2010-\\u2015\\u2212~→]\\s*)?(' + TO_DATE + ')', 'iu');
  const RANGE_RX = new RegExp(PRE + '(' + POINT + ')' + SEP + '(' + POINT + '|' + PRESENT + '|\\d{2}(?!\\d))', 'iu');
  const SINCE_RX = new RegExp(PRE + '((?:since|from|seit|ab|desde|depuis|dal|dall[\'’]|sinds|vanaf)\\s+' + POINT + ')', 'iu');
  const OPEN_RX = new RegExp(PRE + '(' + POINT + ')\\s*[-\\u2010-\\u2015\\u2212]\\s*(?=$|[|,;)\\]\\t])', 'iu');
  const SINGLE_RX = new RegExp(PRE + '(' + POINT + ')', 'iu');
  const PRESENT_ONLY_RX = new RegExp('^' + PRESENT + '$', 'iu');
  const BARE_YEAR_RX = /^(?:19|20)\d{2}$/;

  const tidy = (s) => collapse(s).replace(/(\d)\s*([./])\s*(?=\d)/g, '$1$2'); // "03 / 2019" → "03/2019"; "Jan. 2020" untouched

  /**
   * Find the first period (date range or single date) in a line.
   * Returns { index, length, text, open } or null. `text` is tidied: "Jan 2019 – Present".
   */
  function findPeriod(line, allowSingle) {
    if (!line || line.length > 400 || !/\d/.test(line)) return null;
    let m = TO_DATE_RX.exec(line);
    const r = RANGE_RX.exec(line);
    // The to-date form wins only when it starts no later than a regular range (it is the same range, read in full).
    if (m && (!r || m.index <= r.index)) {
      return { index: m.index + m[1].length, length: m[0].length - m[1].length, text: tidy(m[2]) + ' – ' + collapse(m[3]), open: true };
    }
    m = r;
    if (m) {
      const start = m.index + m[1].length;
      const end = PRESENT_ONLY_RX.test(m[3]) ? collapse(m[3]) : tidy(m[3]);
      return { index: start, length: m[0].length - m[1].length, text: tidy(m[2]) + ' – ' + end, open: PRESENT_ONLY_RX.test(m[3]) };
    }
    m = SINCE_RX.exec(line);
    if (m) return { index: m.index + m[1].length, length: m[0].length - m[1].length, text: collapse(m[2]), open: true };
    m = OPEN_RX.exec(line);
    if (m) return { index: m.index + m[1].length, length: m[0].length - m[1].length, text: tidy(m[2]) + ' –', open: true };
    if (allowSingle === false) return null;
    m = SINGLE_RX.exec(line);
    if (m) {
      const index = m.index + m[1].length;
      const point = m[2];
      if (BARE_YEAR_RX.test(point)) {
        // A bare year only counts when it is clearly delimited ("…, 2012", "2012 Abitur", "(2012)").
        const before = line.slice(0, index), after = line.slice(index + point.length);
        const okBefore = /^\s*$/.test(before) || /[,|(\t–—\-:]\s*$/.test(before);
        const okAfter = /^\s*$/.test(after) || /^\s*[,|)\t–—\-:.]/.test(after) || /^\s*$/.test(before);
        if (!(okBefore && okAfter)) return null;
      }
      return { index, length: point.length, text: tidy(point), open: false };
    }
    return null;
  }

  // A duration right after the period ("(3 years 7 months)", "· 2 yrs 3 mos", "4 Jahre") is dropped with it (R-20).
  const DURATION_AFTER_RX = /^\s*[·•|,(]?\s*(?:\d{1,2}\+?\s*(?:years?|yrs?|months?|mos?|jahre?n?|monate?n?|ans?|mois|años?|meses|anni|anno|mesi|mese|jaar|jaren|maanden?|anos?)\.?\s*(?:and\s+|und\s+|et\s+|y\s+|e\s+|en\s+)?){1,2}\)?/iu;

  /** Remove a found period from its line and clean up what is left ("Title, Company ()" → "Title, Company"). */
  function withoutPeriod(line, p) {
    const s = (line.slice(0, p.index) + ' ' + line.slice(p.index + p.length).replace(DURATION_AFTER_RX, ' '))
      .replace(/\(\s*[-–—,;:]?\s*\)|\[\s*\]/g, ' ')
      .replace(/\(\s*$/, '')
      .replace(/^\s*\)/, '');
    return stripEdges(collapse(s).replace(/\s+([,;:])/g, '$1'));
  }

  /**
   * The period of a line that can head an entry — not one buried in the middle of a sentence (R-16):
   * "Managed a capital budget of £2m from 2019 to 2021 and delivered…" is a description line.
   * A long but structured header ("Engineer | Acme Inc. | Jun 2021 – Present | Seattle, Washington, United States")
   * is not a sentence: it has separators and few lowercase words.
   */
  function entryPeriod(line, allowSingle) {
    const p = findPeriod(line, allowSingle);
    if (!p) return null;
    const t = line.trim();
    const ws = wordList(t).filter(hasLetter);
    const long = ws.length >= 9 || t.length >= 80;
    const lower = ws.filter((w) => /^\p{Ll}/u.test(w) && MONTH_WORDS.indexOf(lc(w).replace(/\.$/, '')) === -1).length;
    const sentence = long && !/[|\t]/.test(t) && lower / Math.max(1, ws.length) >= 0.35;
    return sentence && p.index > 0 && p.index + p.length < line.length - 1 ? null : p;
  }

  /** True when the string is (almost) only a date / period. */
  function isPeriodOnly(s) {
    const p = findPeriod(s, true);
    return !!p && withoutPeriod(s, p).replace(/[^\p{L}\p{N}]/gu, '').length === 0;
  }

  /** Dates and year ranges must never be mistaken for phone numbers (JS-21). */
  function isDateLike(s) {
    const t = s.trim();
    if (/^(?:19|20)\d{2}\s*[-–—/.]\s*(?:(?:19|20)?\d{2})$/.test(t)) return true;
    if (/(?:^|\D)\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2}(?!\d)/.test(t)) return true;
    if (/(?:^|\D)(?:0?[1-9]|1[0-2])\s?[./]\s?(?:19|20)\d{2}(?!\d)/.test(t)) return true;
    if (/(?:19|20)\d{2}\s*[-–—]\s*(?:19|20)\d{2}/.test(t)) return true;
    if (/^(?:19|20)\d{2}\s*[-–—]?\s*$/.test(t)) return true;
    return false;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 2. Section headings (en de fr es it nl pt)
  // ═══════════════════════════════════════════════════════════════════════

  const HEADINGS = {
    summary: {
      en: ['summary', 'profile', 'professional profile', 'personal profile', 'personal statement', 'professional summary', 'career summary',
        'executive summary', 'profile summary', 'about me', 'about', 'objective', 'career objective', 'overview', 'introduction', 'career profile'],
      de: ['profil', 'kurzprofil', 'über mich', 'zusammenfassung', 'berufsprofil', 'persönliches profil', 'zielsetzung', 'qualifikationsprofil', 'berufsziel'],
      fr: ['profil', 'profil professionnel', 'à propos', 'à propos de moi', 'résumé', 'résumé professionnel', 'objectif', 'objectif professionnel', 'présentation'],
      es: ['perfil', 'perfil profesional', 'sobre mí', 'resumen', 'resumen profesional', 'extracto', 'objetivo', 'objetivo profesional', 'acerca de mí', 'presentación'],
      it: ['profilo', 'profilo professionale', 'chi sono', 'sommario', 'riepilogo', 'obiettivo', 'obiettivo professionale', 'presentazione', 'su di me'],
      nl: ['profiel', 'persoonlijk profiel', 'over mij', 'samenvatting', 'profielschets', 'doelstelling', 'introductie'],
      pt: ['perfil', 'perfil profissional', 'sobre mim', 'resumo', 'resumo profissional', 'objetivo', 'objetivo profissional', 'apresentação'],
    },
    experience: {
      en: ['experience', 'work experience', 'professional experience', 'employment', 'employment history', 'career history', 'work history',
        'relevant experience', 'professional background', 'career', 'positions held', 'professional history', 'experience history', 'career experience',
        'internships', 'internship', 'placements', 'placement', 'work placements', 'industrial placement', 'internships and work experience',
        'work experience and internships', 'freelance experience', 'teaching experience', 'research experience', 'leadership experience',
        'other experience', 'additional experience', 'military service'],
      de: ['berufserfahrung', 'beruflicher werdegang', 'berufliche erfahrung', 'berufliche laufbahn', 'erfahrung', 'praxiserfahrung', 'berufspraxis',
        'werdegang', 'beruflicher hintergrund', 'berufliche stationen', 'praktische erfahrung', 'berufliche tätigkeiten', 'praktika', 'praktikum',
        'praktische erfahrungen', 'nebentätigkeiten', 'berufliche praxis'],
      fr: ['expérience', 'expériences', 'expérience professionnelle', 'expériences professionnelles', 'parcours professionnel', 'emplois', 'historique professionnel',
        'stages', 'expériences et stages'],
      es: ['experiencia', 'experiencia laboral', 'experiencia profesional', 'trayectoria profesional', 'historial laboral', 'empleos', 'prácticas', 'prácticas profesionales'],
      it: ['esperienza', 'esperienze', 'esperienza professionale', 'esperienze professionali', 'esperienza lavorativa', 'esperienze lavorative', 'percorso professionale', 'tirocini', 'tirocinio'],
      nl: ['werkervaring', 'ervaring', 'professionele ervaring', 'loopbaan', 'arbeidsverleden', 'werkgeschiedenis', 'relevante werkervaring', 'stages', 'bijbanen', 'nevenfuncties'],
      pt: ['experiência', 'experiência profissional', 'experiências profissionais', 'histórico profissional', 'percurso profissional', 'experiência de trabalho', 'estágios', 'estágio'],
    },
    education: {
      en: ['education', 'education and training', 'academic background', 'academic qualifications', 'qualifications', 'education and qualifications',
        'educational background', 'studies', 'academic history', 'training', 'certifications', 'certificates', 'certification', 'courses',
        'courses and certifications', 'licences and certifications', 'licenses and certifications', 'professional qualifications',
        'professional development', 'further training', 'degrees', 'education and certifications', 'qualifications and training'],
      de: ['ausbildung', 'bildung', 'bildungsweg', 'schulbildung', 'studium', 'akademische ausbildung', 'schul- und berufsausbildung', 'aus- und weiterbildung',
        'weiterbildung', 'weiterbildungen', 'fortbildung', 'fortbildungen', 'zertifikate', 'zertifizierungen', 'qualifikationen', 'schulische ausbildung',
        'hochschulausbildung', 'berufsausbildung', 'kurse', 'studium und ausbildung', 'bildungsgang'],
      fr: ['formation', 'formations', 'études', 'formation académique', 'diplômes', 'diplômes et formations', 'cursus', 'parcours académique', 'certifications', 'certificats'],
      es: ['formación', 'formación académica', 'educación', 'estudios', 'titulación', 'formación complementaria', 'certificaciones', 'cursos', 'títulos'],
      it: ['istruzione', 'formazione', 'istruzione e formazione', 'titoli di studio', 'percorso di studi', 'studi', 'certificazioni', 'corsi'],
      nl: ['opleiding', 'opleidingen', 'onderwijs', 'opleiding en cursussen', 'opleidingen en cursussen', 'cursussen', 'certificaten', 'certificeringen', 'scholing'],
      pt: ['formação', 'formação académica', 'formação acadêmica', 'educação', 'habilitações', 'habilitações literárias', 'escolaridade', 'certificações', 'cursos'],
    },
    skills: {
      en: ['skills', 'key skills', 'core skills', 'technical skills', 'skills and competencies', 'core competencies', 'competencies', 'expertise',
        'areas of expertise', 'technologies', 'tools', 'tech stack', 'it skills', 'software', 'strengths', 'skills summary', 'skills and tools',
        'key competencies', 'computer skills', 'technical expertise', 'professional skills', 'skills and expertise', 'technical proficiencies',
        'soft skills', 'hard skills', 'transferable skills', 'personal skills', 'interpersonal skills', 'top skills', 'digital skills', 'key strengths',
        'skills profile', 'skills and abilities', 'leadership skills', 'management skills', 'specialist skills'],
      de: ['kenntnisse', 'fähigkeiten', 'kompetenzen', 'fachkenntnisse', 'it-kenntnisse', 'edv-kenntnisse', 'edv', 'technische kenntnisse',
        'fähigkeiten und kenntnisse', 'kenntnisse und fähigkeiten', 'besondere kenntnisse', 'stärken', 'sonstige kenntnisse', 'fachliche kompetenzen',
        'kernkompetenzen', 'skills', 'persönliche kompetenzen', 'soziale kompetenzen', 'methodenkompetenz'],
      fr: ['compétences', 'compétences techniques', 'savoir-faire', 'aptitudes', 'compétences clés', 'informatique', 'outils', 'compétences professionnelles', 'savoir-être', 'compétences transversales', 'compétences comportementales', 'qualités'],
      es: ['habilidades', 'competencias', 'conocimientos', 'aptitudes', 'habilidades técnicas', 'conocimientos técnicos', 'informática', 'herramientas', 'destrezas'],
      it: ['competenze', 'competenze tecniche', 'abilità', 'conoscenze', 'capacità', 'competenze informatiche', 'capacità e competenze', 'competenze professionali', 'competenze trasversali', 'competenze personali',
        'competenze digitali', 'capacità e competenze personali', 'capacità e competenze tecniche', 'capacità e competenze organizzative',
        'capacità e competenze relazionali'],
      nl: ['vaardigheden', 'competenties', 'kennis', 'vaardigheden en competenties', 'technische vaardigheden', 'computervaardigheden', 'kwaliteiten'],
      pt: ['competências', 'habilidades', 'conhecimentos', 'aptidões', 'competências técnicas', 'conhecimentos informáticos', 'ferramentas'],
    },
    languages: {
      en: ['languages', 'language skills', 'language', 'foreign languages', 'language proficiency', 'linguistic skills'],
      de: ['sprachen', 'sprachkenntnisse', 'fremdsprachen', 'fremdsprachenkenntnisse', 'sprache'],
      fr: ['langues', 'compétences linguistiques', 'langues étrangères', 'langue'],
      es: ['idiomas', 'idioma', 'lenguas', 'conocimientos de idiomas'],
      it: ['lingue', 'conoscenze linguistiche', 'competenze linguistiche', 'lingue straniere', 'lingua'],
      nl: ['talen', 'talenkennis', 'taalvaardigheid', 'taalvaardigheden', 'taal'],
      pt: ['idiomas', 'línguas', 'competências linguísticas', 'idioma'],
    },
    personal: {
      en: ['personal details', 'personal information', 'personal data', 'personal particulars', 'contact', 'contact details', 'contact information', 'contact info', 'details'],
      de: ['persönliche daten', 'persönliche angaben', 'kontakt', 'kontaktdaten', 'angaben zur person', 'zur person', 'persönliches', 'persönliche informationen'],
      fr: ['informations personnelles', 'coordonnées', 'contact', 'état civil', 'données personnelles', 'renseignements personnels'],
      es: ['datos personales', 'información personal', 'contacto', 'datos de contacto', 'información de contacto'],
      it: ['dati personali', 'informazioni personali', 'contatti', 'recapiti', 'contatto'],
      nl: ['persoonlijke gegevens', 'personalia', 'contactgegevens', 'contact', 'gegevens'],
      pt: ['dados pessoais', 'informações pessoais', 'contacto', 'contato', 'contactos', 'contatos'],
    },
    // Extra sections: kept with the CV's own heading as `sections[].title`.
    projects: {
      en: ['projects', 'personal projects', 'key projects', 'selected projects', 'side projects', 'portfolio', 'project experience'],
      de: ['projekte', 'projekterfahrung', 'ausgewählte projekte'], fr: ['projets', 'projets personnels', 'réalisations'],
      es: ['proyectos', 'proyectos personales'], it: ['progetti', 'progetti personali'], nl: ['projecten'], pt: ['projetos', 'projectos'],
    },
    volunteering: {
      en: ['volunteering', 'volunteer experience', 'volunteer work', 'voluntary work', 'community involvement', 'volunteering and community'],
      de: ['ehrenamt', 'ehrenamtliches engagement', 'ehrenamtliche tätigkeiten', 'engagement', 'soziales engagement'],
      fr: ['bénévolat', 'engagement associatif', 'vie associative', 'activités bénévoles'], es: ['voluntariado', 'actividades de voluntariado'],
      it: ['volontariato', 'attività di volontariato'], nl: ['vrijwilligerswerk', 'nevenactiviteiten'], pt: ['voluntariado', 'trabalho voluntário'],
    },
    publications: {
      en: ['publications', 'selected publications', 'papers', 'research'], de: ['publikationen', 'veröffentlichungen'], fr: ['publications'],
      es: ['publicaciones'], it: ['pubblicazioni'], nl: ['publicaties'], pt: ['publicações'],
    },
    awards: {
      en: ['awards', 'honours', 'honors', 'awards and honours', 'awards and honors', 'achievements', 'key achievements', 'accomplishments', 'scholarships'],
      de: ['auszeichnungen', 'preise', 'erfolge', 'stipendien'], fr: ['distinctions', 'prix', 'récompenses', 'prix et distinctions'],
      es: ['premios', 'logros', 'reconocimientos', 'becas'], it: ['premi', 'riconoscimenti', 'premi e riconoscimenti'],
      nl: ['prijzen', 'onderscheidingen', 'prestaties'], pt: ['prémios', 'prêmios', 'distinções', 'conquistas'],
    },
    interests: {
      en: ['interests', 'hobbies', 'hobbies and interests', 'interests and hobbies', 'personal interests', 'outside interests', 'activities', 'extracurricular activities'],
      de: ['interessen', 'hobbys', 'hobbies', 'freizeit', 'freizeitaktivitäten', 'hobbys und interessen'],
      fr: ["centres d'intérêt", "centres d'intérêts", 'loisirs', 'intérêts', 'activités extra-professionnelles'],
      es: ['intereses', 'aficiones', 'hobbies', 'pasatiempos'], it: ['interessi', 'hobby', 'tempo libero', 'passioni'],
      nl: ['interesses', 'hobby', "hobby's", 'vrije tijd'], pt: ['interesses', 'hobbies', 'passatempos', 'tempos livres'],
    },
    references: {
      en: ['references', 'referees'], de: ['referenzen'], fr: ['références'], es: ['referencias'], it: ['referenze'], nl: ['referenties'], pt: ['referências'],
    },
    memberships: {
      en: ['memberships', 'professional memberships', 'affiliations', 'professional affiliations'], de: ['mitgliedschaften'],
      fr: ['adhésions', 'affiliations'], es: ['afiliaciones', 'membresías'], it: ['affiliazioni', 'associazioni'], nl: ['lidmaatschappen'], pt: ['afiliações'],
    },
    other: {
      en: ['additional information', 'further information', 'other', 'miscellaneous', 'additional skills and information'],
      de: ['sonstiges', 'weitere informationen', 'zusätzliche informationen'], fr: ['divers', 'informations complémentaires', 'autres'],
      es: ['otros', 'otros datos', 'información adicional'], it: ['altro', 'altre informazioni', 'ulteriori informazioni'],
      nl: ['overig', 'overige', 'aanvullende informatie'], pt: ['outros', 'informações adicionais'],
    },
  };
  const EXTRA_KEYS = new Set(['projects', 'volunteering', 'publications', 'awards', 'interests', 'references', 'memberships', 'other']);

  // Document titles we skip ("Curriculum Vitae", "Lebenslauf"…).
  const DOC_TITLE_RX = /^(?:europass\s+)?(?:curriculum\s+vit(?:ae|æ|e)|currículum\s+vitae|curr[ií]culum|curr[ií]culo|lebenslauf|tabellarischer\s+lebenslauf|cv|c\.v\.|r[ée]sum[ée]|resume)(?:\s+europass)?\s*(?:[-–—:|,]\s*|\s+(?:of|von|de|di|van|du)\s+|$)/iu;

  /** Normalise a heading candidate for lookup: lowercase, '&'→'and', punctuation → space. */
  function headingKey(s) {
    return lc(s).replace(/[’`´]/g, "'").replace(/\s*[&+]\s*/g, ' and ')
      .replace(/[^\p{L}\p{N}\s'\-]/gu, ' ').replace(/\s+/g, ' ').trim();
  }

  const HEADING_INDEX = new Map(); // phrase → { key, langs:[…] }
  for (const key of Object.keys(HEADINGS)) {
    for (const lang of Object.keys(HEADINGS[key])) {
      for (const phrase of HEADINGS[key][lang]) {
        const k = headingKey(phrase);
        const hit = HEADING_INDEX.get(k);
        if (!hit) HEADING_INDEX.set(k, { key, langs: [lang] });
        else if (hit.key === key && hit.langs.indexOf(lang) === -1) hit.langs.push(lang);
      }
    }
  }

  /** Default heading for the "personal details" extra section, per language. */
  const PERSONAL_TITLE = { en: 'Personal details', de: 'Persönliche Daten', fr: 'Informations personnelles', es: 'Datos personales',
    it: 'Dati personali', nl: 'Persoonlijke gegevens', pt: 'Dados pessoais' };

  /**
   * Is this line a known section heading? Returns { key, langs, title } or null.
   * Handles decoration ("■ EXPERIENCE ■"), numbering ("2. Education"), trailing colons,
   * letter-spaced capitals ("E X P E R I E N C E") and "(continued)".
   */
  function matchHeading(line) {
    let s = String(line || '').trim();
    if (!s || s.length > 70 || /[@]|https?:|www\./i.test(s)) return null;
    s = s.replace(/^(?:\d{1,2}|[IVX]{1,4})[.)]\s+/, '')
      .replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N})]+$/u, '').trim();
    s = s.replace(/\s*\((?:continued|cont\.?|fortsetzung|suite|cont\.|continuación|continua|vervolg|continuação)\)$/iu, '').trim();
    if (!s) return null;
    // Letter-spaced capitals.
    const toks = s.split(' ');
    if (toks.length >= 4 && toks.every((t) => t === '' || /^\p{L}$/u.test(t))) {
      s = s.split(/\s{2,}/).map((w) => w.replace(/\s+/g, '')).join(' ');
    }
    if (/\d/.test(s) || wordList(s).length > 6) return null;
    const k = headingKey(s);
    let hit = HEADING_INDEX.get(k);
    if (!hit) {
      // Combined headings: "Skills & Interests", "Ausbildung und Studium", "Kenntnisse / Fähigkeiten".
      // The other parts must not name a role or an employer: "Industrial Placement - Rolls-Royce plc" is an entry line.
      const parts = k.split(/\s+(?:and|und|et|y|e|en|ou|or|o)\s+|\s*\/\s*|\s+-\s+/).filter(Boolean);
      if (parts.length > 1 && parts.slice(1).every((p) => HEADING_INDEX.has(p) || (titleScore(p) === 0 && orgScore(p) === 0))) {
        hit = HEADING_INDEX.get(parts[0]) || null;
      }
    }
    if (!hit) return null;
    return { key: hit.key, langs: hit.langs, title: isAllCaps(s) ? smartCase(s) : s };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 3. Field labels ("Telefon:", "Date of birth:", "Nationalité :"…)
  // ═══════════════════════════════════════════════════════════════════════

  const LABELS = {
    email: ['e-mail', 'email', 'mail', 'e-mail-adresse', 'e-mail address', 'email address', 'correo', 'correo electrónico', 'courriel', 'adresse e-mail',
      'adresse mail', 'posta elettronica', 'e-mailadres', 'correio eletrónico', 'correio eletrônico'],
    phone: ['tel', 'tel.', 'telephone', 'telephone number', 'phone', 'phone number', 'mobile', 'mobile number', 'mob', 'mob.', 'mobile phone', 'cell', 'handy',
      'telefon', 'telefonnummer', 'mobil', 'mobiltelefon', 'teléfono', 'telefono', 'móvil', 'movil', 'celular', 'téléphone', 'portable', 'tél', 'tél.',
      'cellulare', 'telefoon', 'telefoonnummer', 'mobiel', 'telemóvel', 'telemovel', 'telefone', 'tlf', 'tlm', 'fon'],
    location: ['address', 'home address', 'location', 'based in', 'city', 'residence', 'adresse', 'anschrift', 'wohnort', 'wohnhaft in', 'dirección',
      'direccion', 'domicilio', 'ubicación', 'localidad', 'residencia', 'localisation', 'ville', 'domicile', 'indirizzo', 'residenza', 'città',
      'adres', 'woonplaats', 'locatie', 'morada', 'endereço', 'localização', 'residência', 'cidade'],
    linkedin: ['linkedin', 'linked in', 'linkedin profile'],
    website: ['website', 'web', 'homepage', 'portfolio', 'site', 'site web', 'sitio web', 'página web', 'webseite', 'internet', 'github', 'gitlab', 'blog', 'url'],
    dateOfBirth: ['date of birth', 'dob', 'd.o.b', 'born', 'birth date', 'birthday', 'geburtsdatum', 'geboren', 'geburtsdatum und -ort', 'geburtsdatum/-ort',
      'geburtsdatum und ort', 'geburtsort und -datum', 'fecha de nacimiento', 'fecha y lugar de nacimiento', 'date de naissance', 'date et lieu de naissance',
      'né le', 'née le', 'data di nascita', 'nato il', 'nata il', 'luogo e data di nascita', 'data e luogo di nascita', 'geboortedatum',
      'geboren op', 'geboortedatum en -plaats', 'data de nascimento', 'nascimento'],
    nationality: ['nationality', 'citizenship', 'staatsangehörigkeit', 'nationalität', 'staatsbürgerschaft', 'nacionalidad', 'nationalité', 'nazionalità',
      'cittadinanza', 'nationaliteit', 'nacionalidade'],
    workPermit: ['work permit', 'right to work', 'visa', 'visa status', 'work authorisation', 'work authorization', 'arbeitserlaubnis', 'aufenthaltstitel',
      'arbeitsgenehmigung', 'permiso de trabajo', 'permis de travail', 'permesso di lavoro', 'permesso di soggiorno', 'werkvergunning',
      'verblijfsvergunning', 'autorização de trabalho', 'autorização de residência'],
    availability: ['availability', 'available', 'available from', 'notice period', 'start date', 'verfügbarkeit', 'verfügbar ab', 'kündigungsfrist',
      'eintrittstermin', 'frühester eintrittstermin', 'disponibilidad', 'incorporación', 'disponibilité', 'préavis', 'disponibilità', 'preavviso',
      'beschikbaarheid', 'beschikbaar', 'beschikbaar per', 'opzegtermijn', 'disponibilidade'],
    name: ['name', 'full name', 'nombre', 'nombre completo', 'nom', 'nom complet', 'nome', 'nome completo', 'naam', 'volledige naam', 'nome e cognome'],
    firstName: ['vorname', 'first name', 'given name', 'prénom', 'voornaam', 'primeiro nome', 'nombre de pila'],
    lastName: ['nachname', 'familienname', 'surname', 'last name', 'family name', 'nom de famille', 'apellidos', 'apellido', 'cognome', 'achternaam', 'sobrenome', 'apelido'],
  };
  const labelKey = (s) => lc(s).replace(/[’]/g, "'").replace(/[.:：]+$/, '').replace(/\s+/g, ' ').trim();
  const LABEL_INDEX = new Map();
  for (const field of Object.keys(LABELS)) for (const l of LABELS[field]) LABEL_INDEX.set(labelKey(l), field);

  // Short forms without a colon: "Tel. +44 …", "Mobile 07700 …", "E-Mail jane@…".
  const BARE_LABEL_RX = /^(tel\.?|tél\.?|phone|mobile|mob\.?|handy|telefon|mobil|móvil|movil|cell|tlf\.?|telefoon|mobiel|telemóvel|telefone|telefono|cellulare|portable|e-?mail|mail|correo|courriel|web|website|linkedin)\s+(?=[+\d(@a-z])/iu;

  // ═══════════════════════════════════════════════════════════════════════
  // 4. Vocabulary for classifying fragments (job titles, organisations, degrees, places)
  // ═══════════════════════════════════════════════════════════════════════

  const TITLE_STEMS = ('manager managing engineer ingenieur ingeniero ingeniera ingénieur ingegnere engenheiro developer entwickler desarrollador desarrolladora ' +
    'développeur développeuse sviluppatore ontwikkelaar programador programmer analyst analist analista consultant berater beraterin consultor consultora ' +
    'consulente adviseur advisor adviser director directeur directrice directora direttore diretor diretora officer specialist spezialist especialista ' +
    'spécialiste specialista coordinator koordinator coordinador coordinadora coordinatrice coordinateur coördinator coordenador coordenadora assistant ' +
    'assistent assistentin asistente assistente intern internship trainee apprentice praktikant praktikantin werkstudent werkstudentin auszubildende becario ' +
    'becaria stagiaire stagista stagiair estagiário estagiária lead leader head chief leiter leiterin jefe jefa responsable responsabile chef hoofd gerente ' +
    'gestor gestora executive representative administrator administrador architect architekt arquitecto architecte scientist researcher forscher ' +
    'investigador investigadora chercheur chercheuse ricercatore ricercatrice onderzoeker designer ontwerper diseñador diseñadora teacher lehrer lehrerin ' +
    'profesor profesora professeur insegnante docent docente tutor lecturer nurse accountant buchhalter contable comptable contabile boekhouder ' +
    'contabilista technician techniker técnico técnica technicien tecnico buyer einkäufer editor redakteur writer author owner founder gründer ' +
    'fundador fundadora co-founder cofounder partner president vice vp cto ceo cfo coo cio supervisor ambassador volunteer mentor mitarbeiter mitarbeiterin ' +
    'sachbearbeiter sachbearbeiterin referent referentin kaufmann kauffrau medewerker beheerder empleado empleada dependiente chargé chargée attaché ' +
    'attachée controller auditor audit senior junior graduate associate agent clerk operator worker driver cook waiter barista cashier receptionist ' +
    'secretary sekretär sekretärin secretaria secrétaire recruiter pharmacist doctor physician solicitor lawyer anwalt anwältin abogado abogada avocat ' +
    'avocate avvocato advocaat advogado advogada paralegal psychologist therapist physiotherapist pilot mechanic electrician planner merchandiser ' +
    'strategist trader underwriter actuary economist statistician translator übersetzer übersetzerin traductor traductora traducteur traductrice ' +
    'traduttore traduttrice vertaler tradutor tradutora interpreter dolmetscher intérprete interprète interprete tolk journalist photographer fotograf ' +
    'artist musician erzieher erzieherin verpleegkundige enfermero enfermera infirmier infirmière infermiere infermiera product scrum owner tester ' +
    'support administrador producer marketer copywriter instructor trainer coach')
    .split(/\s+/);
  const ORG_WORDS = new Set(('ltd ltd. limited plc llp llc inc inc. corp corp. corporation co co. gmbh ag se kg ohg ug mbh e.v. ev sa s.a. sl s.l. sas sarl ' +
    's.a.r.l. sasu eurl spa s.p.a. srl s.r.l. bv b.v. nv n.v. vof lda lda. ltda oy ab a/s sp. o.o. group gruppe grupo groupe gruppo bank banco banque ' +
    'banca holding holdings university universität universitat universidad université università universiteit universidade college hochschule ' +
    'school schule institute institut instituto istituto council nhs trust agency agentur agencia agence studio consulting consultancy solutions ' +
    'services technologies technology labs lab systems software foundation stiftung fundación fondation fondazione stichting hospital klinik ' +
    'klinikum clinic ministry ministerium partners associates international logistics logistik retail energy energie energía telecom media ' +
    'industries manufacturing insurance versicherung seguros assurances ventures capital studios agency media network networks').split(/\s+/));
  const INSTITUTION_STEMS = ('universit universid hochschule fachhochschule college school schule gymnasium gesamtschule realschule berufsschule berufskolleg ' +
    'academy akademie academia académie accademia academie institut istituto polytechnic politecnic politécnic école ecole escuela escola scuola liceo ' +
    'lycée lycee collège colegio hogeschool lyceum atheneum coursera udemy edx pluralsight udacity datacamp ihk handwerkskammer sixth form ' +
    'coláiste colaiste scoil gaelscoil ollscoil british council goethe cervantes alliance française council board icaew cipd acca cima aws amazon microsoft google cisco oracle comptia ' +
    'axelos peoplecert pmi isaca isc2 salesforce hubspot linkedin learning chamber kammer')
    .split(/\s+/);
  const DEGREE_STEMS = ('bachelor master msc bsc ba ma mba mphil phd dphil doctorate llb llm beng meng pgce pgdip hnd hnc btec gcse gcses a-level a-levels ' +
    'levels igcse baccalaureate diploma diplom diplôme diploma certificate certification certified certificado certificat certificato certificaat ' +
    'zertifikat abitur fachabitur reife staatsexamen magister promotion ausbildung lehre licenciatura licenciado grado máster maestría doctorado ' +
    'bachillerato técnico licence maîtrise baccalauréat bac bts dut doctorat laurea magistrale triennale maturità dottorato propedeuse hbo mbo vwo havo ' +
    'mavo mestrado doutoramento doutorado bacharelado pós-graduação postgraduate graduate course kurs curso cours corso cursus foundation level degree ' +
    'studium studies estudios études studi m.sc b.sc m.a b.a dr associate prince2 itil scrum pmp cfa aca acca cima ' +
    'b.s m.s bs ms b.eng m.eng b.com bcom m.com mres msci btech mtech b.tech m.tech')
    .split(/\s+/);

  // Country names in the 7 site languages (+ endonyms), '|'-separated so multi-word names stay whole.
  const COUNTRIES = new Set(('uk|u.k.|united kingdom|england|scotland|wales|northern ireland|great britain|gb|ireland|éire|germany|deutschland|' +
    'allemagne|alemania|germania|duitsland|alemanha|france|frankreich|francia|frankrijk|frança|spain|spanien|españa|espana|espagne|spagna|spanje|' +
    'espanha|italy|italien|italia|italie|itália|netherlands|the netherlands|niederlande|nederland|pays-bas|países bajos|paesi bassi|holanda|holland|' +
    'portugal|portogallo|poland|polen|polska|pologne|polonia|polónia|greece|griechenland|grecia|grèce|ελλάδα|griekenland|grécia|czech republic|' +
    'czechia|tschechien|česko|česká republika|république tchèque|república checa|austria|österreich|autriche|oostenrijk|switzerland|schweiz|suisse|' +
    'svizzera|suiza|zwitserland|suíça|belgium|belgien|belgique|belgië|bélgica|belgio|luxembourg|luxemburg|denmark|dänemark|danmark|sweden|schweden|' +
    'sverige|norway|norwegen|norge|finland|finnland|suomi|iceland|romania|rumänien|românia|bulgaria|bulgarien|българия|hungary|ungarn|magyarország|' +
    'croatia|kroatien|hrvatska|slovakia|slowakei|slovensko|slovenia|slowenien|slovenija|serbia|estonia|latvia|lithuania|cyprus|malta|ukraine|україна|' +
    'russia|россия|turkey|türkiye|usa|u.s.a.|united states|united states of america|us|canada|australia|new zealand|india|china|japan|brazil|brasil|' +
    'mexico|méxico|argentina|chile|colombia|south africa|singapore|uae|united arab emirates|israel|morocco|egypt|nigeria|kenya').split('|'));
  const isCountry = (s) => COUNTRIES.has(lc(stripEdges(s)).replace(/\s+/g, ' '));
  const REMOTE_RX = /^(?:remote|fully remote|hybrid|home ?office|remoto|en remoto|télétravail|teletrabajo|thuiswerk|op afstand|a distanza|remota)$/iu;

  const tokensOf = (s) => lc(s).match(/[\p{L}\p{N}]+(?:[-'’.\/][\p{L}\p{N}]+)*\.?/gu) || [];

  /** How strongly a fragment looks like a job title (0 = not at all). */
  function titleScore(s) {
    let n = 0;
    for (const t of tokensOf(s)) {
      const w = t.replace(/\.$/, '');
      for (const stem of TITLE_STEMS) {
        if (w === stem || (w.startsWith(stem) && w.length - stem.length <= 3) || (stem.length >= 6 && w.indexOf(stem) > 0)) { n++; break; }
      }
    }
    return n;
  }
  /** How strongly a fragment looks like an employer. */
  function orgScore(s) {
    let n = 0;
    for (const t of tokensOf(s)) if (ORG_WORDS.has(t) || ORG_WORDS.has(t.replace(/\.$/, ''))) n++;
    if (/\b(?:Sp\.\s*z\s*o\.\s*o\.|S\.\s*A\.|B\.\s*V\.|N\.\s*V\.|e\.\s*V\.|& Co\.?)/u.test(s)) n++;
    if (isAllCaps(s) && wordList(s).length >= 2 && s.length > 4) n++;
    if (/&/.test(s)) n++;
    return n;
  }
  function stemHit(s, stems, exactShort) {
    const ts = tokensOf(s);
    const low = lc(s);
    for (const stem of stems) {
      if (stem.indexOf(' ') !== -1) { if (low.indexOf(stem) !== -1) return true; continue; }
      for (const t of ts) {
        const w = t.replace(/\.$/, '');
        if (stem.length <= exactShort ? w === stem : w.startsWith(stem) || (stem.length >= 6 && w.indexOf(stem) !== -1)) return true;
      }
    }
    return false;
  }
  const isInstitution = (s) => stemHit(s, INSTITUTION_STEMS, 3);
  const isDegree = (s) => stemHit(s, DEGREE_STEMS, 4);

  /** Capitalised place-like words ("Bradford", "Kraków", "Rio de Janeiro", "10115 Berlin"). */
  function isPlaceLike(s) {
    const t = stripEdges(s);
    if (!t || t.length > 60 || /[@:]/.test(t)) return false;
    const ws = t.split(/\s+/);
    if (ws.length > 5) return false;
    let caps = 0;
    for (const w of ws) {
      if (/^\p{Lu}[\p{L}\p{M}'’.\-]*$/u.test(w)) caps++;
      else if (/^\d{4,5}$|^\d{4}-\d{3}$|^[A-Z]{1,2}\d[A-Z\d]?$|^\d[A-Z]{2}$/u.test(w)) continue;
      else if (!SMALL_WORDS.has(lc(w)) && !/^(?:upon|on|sur|am|an|im|aan)$/i.test(w)) return false;
    }
    return caps > 0;
  }

  /** Strict location check for unlabelled text: needs a country, a country code, a postcode or a remote keyword. */
  function looksLikeLocation(s) {
    const t = stripEdges(s);
    if (!t || t.length > 90 || /[@]|https?:|www\./i.test(t) || /\d{6,}/.test(t)) return false;
    if (REMOTE_RX.test(t)) return true;
    if (isCountry(t)) return true;
    if (/(?:^|,\s*)(?:[A-Z]{1,2}-)?\d{4,5}\s+\p{Lu}\p{L}+/u.test(t)) return true;        // 10115 Berlin, D-10115 Berlin
    if (/(?:^|,\s*)\d{4}\s?[A-Z]{2}\s+\p{Lu}/u.test(t)) return true;                    // 1012 AB Amsterdam
    if (/(?:^|,\s*)\d{4}-\d{3}\s+\p{Lu}/u.test(t)) return true;                         // 1000-001 Lisboa
    if (/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/.test(t)) return true;                   // SW1A 1AA
    if (/,/.test(t) && /\b[AC-FHKNPRTV-Y]\d{2}\s?[0-9AC-FHKNPRTV-Y]{4}\b/.test(t)) return true; // Irish Eircode: P31 X2Y3
    if (/(?:^|,\s*)Co\.\s+\p{Lu}\p{L}+\s*(?:,|$)/u.test(t)) return true;                // Ballincollig, Co. Cork
    if (/^\p{Lu}[\p{L}.'’\- ]{1,40},\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?$/u.test(t)) return true; // Seattle, WA 98101
    // "Wien (AT)", "Monza (MB)", "Warsaw (Poland)" — but not "Senior Developer (UX)".
    const br = /^([^()]{2,50}?)\s*\(([^()]{2,40})\)$/u.exec(t);
    if (br && (/^[A-Z]{2}$/.test(br[2]) || isCountry(br[2])) && isPlaceLike(br[1]) && titleScore(br[1]) === 0 && orgScore(br[1]) === 0) return true;
    const parts = t.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 4) {
      const last = parts[parts.length - 1];
      // "Product Designer, UX" / "Head of Design, UK" name a role, not a place.
      if ((isCountry(last) || /^[A-Z]{2,3}$/.test(last)) && parts.every((p) => isPlaceLike(p) || /\d/.test(p)) &&
          parts.slice(0, -1).every((p) => titleScore(p) === 0)) return true;
    }
    return false;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 5. Text clean-up and line preparation
  // ═══════════════════════════════════════════════════════════════════════

  const LIGATURES = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };

  /** Coerce anything to a string without throwing (accepts the {text} result of pdfToText/docxToText too). */
  function toText(input) {
    try {
      if (typeof input === 'string') return input;
      if (input == null) return '';
      if (typeof input === 'object' && typeof input.text === 'string') return input.text;
      return String(input);
    } catch (e) { return ''; }
  }

  // Pasted or saved HTML (R-21): only treated as markup when it has a few real tags, so "C++ <3 years>" survives.
  const HTML_TAG_RX = /<\/?(?:html|head|body|title|meta|link|style|script|div|span|p|br|hr|h[1-6]|ul|ol|li|dl|dt|dd|table|thead|tbody|tr|td|th|b|i|u|em|strong|small|a|img|section|article|header|footer|main|nav|aside|blockquote|pre|font|center)(?=[\s/>])[^<>]{0,2000}>/gi;
  const HTML_DROP_RX = /<!--|<(script|style|head|noscript|template|svg)(?=[\s/>])[^<>]*>/gi;
  const HTML_BLOCK_RX = /<\/?(?:p|div|br|hr|h[1-6]|ul|ol|dl|dt|dd|table|thead|tbody|tr|section|article|header|footer|main|nav|aside|blockquote|pre|title|center)(?=[\s/>])[^<>]{0,2000}>/gi;
  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', ndash: '–', mdash: '—', bull: '•',
    hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', euro: '€', pound: '£', copy: '©', reg: '®', shy: '' };

  function stripHtml(s) {
    const tags = s.match(HTML_TAG_RX);
    if (!tags || tags.length < 3) return s;
    // Drop comments and <script>/<style>/<head>… blocks. Linear: one search for the end per opening, and an
    // unclosed block runs to the end of the text.
    let out = '', pos = 0, m;
    HTML_DROP_RX.lastIndex = 0;
    while ((m = HTML_DROP_RX.exec(s))) {
      out += s.slice(pos, m.index) + ' ';
      const close = m[1] ? new RegExp('</' + m[1] + '\\s*>', 'gi') : /-->/g;
      close.lastIndex = m.index + m[0].length;
      const c = close.exec(s);
      if (!c) { pos = s.length; break; }
      pos = c.index + c[0].length;
      HTML_DROP_RX.lastIndex = pos;
    }
    out += s.slice(pos);
    return out
      .replace(/<li(?=[\s/>])[^<>]{0,2000}>/gi, '\n• ')
      .replace(/<\/t[dh]\s*>/gi, '\t')
      .replace(HTML_BLOCK_RX, '\n')
      .replace(/<![^<>]{0,500}>/g, ' ')
      .replace(/<\/?[a-z][a-z0-9-]*(?=[\s/>])[^<>]{0,2000}>/gi, '')
      .replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (e, dec, hex, name) => {
        const cp = dec ? parseInt(dec, 10) : hex ? parseInt(hex, 16) : -1;
        if (cp >= 0) return cp > 0 && cp <= 0x10FFFF && (cp < 0xD800 || cp > 0xDFFF) ? String.fromCodePoint(cp) : ' ';
        const v = ENTITIES[lc(name)];
        return v != null ? v : e;
      });
  }

  /** Unicode/whitespace normalisation that keeps line structure, tabs and leading indentation. */
  function cleanText(s) {
    s = stripHtml(s);
    try { s = s.normalize('NFC'); } catch (e) { /* lone surrogates etc. — keep as is */ }
    return s
      .replace(/\r\n?/g, '\n')
      .replace(/[\u2028\u2029\f\v\u0085]/g, '\n')
      .replace(/[\uFB00-\uFB06]/g, (ch) => LIGATURES[ch] || ch)
      // Word's Symbol/Wingdings bullets come out of PDFs as private-use characters.
      .replace(/[\uF0A7\uF0B7\uF076\uF0D8\uF0FC\uF0A8\uF09F\uF0E0\uF06E\uF071\uF0A1]/g, '\u2022')
      .replace(/^([ \t]*)[\uE000-\uF8FF\u{1F000}-\u{1FAFF}\u2600-\u27BF]\uFE0F?/gmu, '$1\u2022 ') // icon at line start -> bullet
      .replace(/[\uE000-\uF8FF\u{1F000}-\u{1FAFF}\uFE0F]/gu, ' ')                                  // other icons -> space
      .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '')                                             // soft hyphen, zero-width
      .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ')                                     // exotic spaces
      .replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u0084\u0086-\u009F]/g, ' ')
      .replace(/[\uD800-\uDFFF]/gu, ' '); // lone surrogates only (with the u flag a valid pair is one code point)
  }

  const PAGE_NOISE_RX = [
    /^(?:page|seite|página|pagina|pag\.?|pág\.?|blz\.?|p\.)\s*\d{1,3}(?:\s*(?:of|von|de|di|van|sur|\/|-)\s*\d{1,3})?$/iu,
    /^\d{1,3}\s*(?:\/|of|von|de|di|van|sur)\s*\d{1,3}$/iu,
    /^[-–—\s]*\d{1,3}[-–—\s]*$/u,
    /^-{2,}\s*page\s*break\s*-{2,}$/iu,
    /^[\s\-–—=_*•·.~]{3,}$/u, // rules / separators
  ];
  const isPageNoise = (t) => PAGE_NOISE_RX.some((rx) => rx.test(t));
  // Data-protection consent at the end of IT/ES/PT/FR… CVs. Needs a first-person consent opening AND a data-protection
  // term, so a bullet such as "Led the GDPR programme and obtained consent records…" is kept.
  const CONSENT_START_RX = /^(?:i\s+(?:hereby\s+)?(?:consent|authori[sz]e|agree)|(?:io sottoscritt[oa]\b.{0,80}?)?autorizzo|si autorizza|acconsento|ai sensi del|autorizo|doy mi consentimiento|consiento|j'autorise|j'accepte|ich (?:willige|bin damit einverstanden|stimme)|hiermit (?:willige|erkläre|stimme)|ik geef (?:hierbij )?toestemming|dou (?:o meu )?consentimento|consinto)/iu;
  const DATA_TERM_RX = /(?:dati personali|personal data|datos personales|donn[ée]es (?:à caractère )?personnelles|persoonsgegevens|dados pessoais|personenbezogen\w* daten|\bgdpr\b|\brgpd\b|\bdsgvo\b|2016\/679|196\/2003|\blopd)/iu;
  const isConsent = (t) => t.length >= 40 && CONSENT_START_RX.test(t) && DATA_TERM_RX.test(t);
  // Letter formulas (a cover letter uploaded instead of a CV, or a letter page inside the PDF).
  // "Madame, Monsieur," only as a bare salutation, so a French name line such as "Madame Sophie Martin" survives.
  const SALUTATION_RX = /^(?:(?:dear\b|to whom it may concern|sehr geehrte|liebe[rs]?\s|estimad[oa]s?\b|muy señor|gentile\b|egregi[oa]\b|spettabile|geachte|exm[oa]s?\.?\s|prezad[oa]s?\b)[^\n]{0,60}|(?:madame|monsieur|mesdames|messieurs)(?:\s*(?:,|\/|et|ou)\s*(?:madame|monsieur|messieurs))?\s*,?)$/iu;
  const CLOSING_RX = /^(?:yours (?:sincerely|faithfully|truly)|(?:kind|best|warm|with kind) regards|regards|sincerely|mit freundlichen grüßen|freundliche grüße|cordialement|bien (?:à vous|cordialement)|atentamente|saludos cordiales|cordiali saluti|distinti saluti|met vriendelijke groet(?:en)?|hoogachtend|com os melhores cumprimentos|atenciosamente)[,.!]?$/iu;
  // Place-and-date signature line at the end of German/European CVs: "Düsseldorf, 1. Oktober 2026".
  const SIGNATURE_RX = /^\p{Lu}[\p{L}\s.\-]{1,40},?\s+(?:(?:den|le|el|il|op|em|am)\s+)?\d{1,2}\.?\s*(?:\p{L}+\.?|\d{1,2}\.)\s*(?:19|20)\d{2}$/u;

  /**
   * Undo a "two-column interleave": text extracted with layout preservation (pdftotext -layout, copy & paste)
   * puts the sidebar and the main column side by side on the same lines. We detect a consistent second-column
   * start, then emit the left column, then the right column, band by band (full-width lines split the bands).
   * Single-column text with right-aligned dates or tabbed tables is left alone.
   */
  function deinterleave(lines) {
    const exp = lines.map((l) => l.replace(/\t/g, '    '));
    const splits = new Map(); // column → count
    let nonEmpty = 0;
    const gapInfo = exp.map((l) => {
      if (!l.trim()) return null;
      nonEmpty++;
      const indent = l.match(/^ */)[0].length;
      const gaps = [];
      const rx = / {3,}/g;
      let m;
      rx.lastIndex = indent;
      while ((m = rx.exec(l))) if (m.index > indent && m.index + m[0].length < l.length) gaps.push(m.index + m[0].length);
      return { indent, gaps };
    });
    gapInfo.forEach((g) => { if (g && g.gaps.length === 1) splits.set(g.gaps[0], (splits.get(g.gaps[0]) || 0) + 1); });
    // Most common start column of the right part (±2 characters).
    let best = -1, bestCount = 0;
    for (const col of splits.keys()) {
      let c = 0;
      for (const [k, v] of splits) if (Math.abs(k - col) <= 2) c += v;
      if (c > bestCount || (c === bestCount && col < best)) { best = col; bestCount = c; }
    }
    if (bestCount < 5 || bestCount < nonEmpty * 0.2) return lines;
    const C = best;
    // Validate: neither side may be mostly dates (that is a tabbed date column, not a sidebar).
    let leftDates = 0, rightDates = 0, n = 0;
    exp.forEach((l, i) => {
      const g = gapInfo[i];
      if (!g || g.gaps.length !== 1 || Math.abs(g.gaps[0] - C) > 2) return;
      n++;
      if (isPeriodOnly(l.slice(0, g.gaps[0]).trim())) leftDates++;
      if (isPeriodOnly(l.slice(g.gaps[0]).trim())) rightDates++;
    });
    if (!n || leftDates / n >= 0.3 || rightDates / n >= 0.3) return lines;

    const rows = exp.map((l, i) => {
      const g = gapInfo[i];
      if (!g) return { blank: true };
      const content = l.trim();
      if (g.gaps.length === 1 && Math.abs(g.gaps[0] - C) <= 3) {
        return { left: l.slice(0, g.gaps[0]).trim(), right: l.slice(g.gaps[0]).trim() };
      }
      if (g.indent >= C - 3) return { right: content };
      if (g.indent + content.length <= C + 1) return { left: content };
      return { full: content };
    });
    let first = -1, last = -1;
    rows.forEach((r, i) => { if (r.right) { if (first < 0) first = i; last = i; } });
    const out = [];
    let bandL = [], bandR = [];
    const flush = () => {
      if (bandL.length || bandR.length) { out.push(...bandL, '', ...bandR, ''); bandL = []; bandR = []; }
    };
    rows.forEach((r, i) => {
      const inside = i >= first && i <= last;
      if (r.blank) { if (!inside) out.push(''); return; }
      if (!inside || r.full) { flush(); out.push(r.full || r.left || r.right); return; }
      if (r.left) bandL.push(r.left);
      if (r.right) bandR.push(r.right);
    });
    flush();
    return out;
  }

  /** Lines that end a sentence or look like a list of items should not swallow the next line. */
  const endsSentence = (s) => /[.!?:;]$/.test(s.trim());
  const isListLike = (s) => (s.match(/[,;|]/g) || []).length >= 2 && !/,$/.test(s.trim());

  /**
   * Split text into prepared lines: [{ text, gap }]. `gap` = a blank line came before it.
   * Removes page numbers, separators and signature lines, unwraps hard line breaks
   * (lowercase continuation lines, hyphenated words) and normalises internal tab/space runs to '\t'.
   */
  function prepareLines(text, info) {
    const seen = info || {};   // records letter formulas for parseWithReport (R-15)
    let raw = text.split('\n');
    // Very long lines (minified text, garbage) are cut into chunks so regexes stay fast.
    if (raw.some((l) => l.length > LIMITS.line)) {
      const out = [];
      for (const l of raw) {
        if (l.length <= LIMITS.line) { out.push(l); continue; }
        for (let i = 0; i < l.length; i += LIMITS.line) out.push(l.slice(i, i + LIMITS.line));
      }
      raw = out;
    }
    raw = deinterleave(raw);
    const lines = [];
    let gap = false, inConsent = false;
    for (let i = 0; i < raw.length; i++) {
      let t = raw[i].replace(/[ ]*\t[\t ]*/g, '\t').replace(/^[\t ]+|[\t ]+$/g, '').replace(/ {3,}/g, '\t').replace(/ {2}/g, ' ');
      if (!t) { gap = true; inConsent = false; continue; }
      if (isPageNoise(t)) continue;
      // Consent boilerplate, including the hard-wrapped tail of it ("196/2003 e del Regolamento UE 2016/679").
      if (isConsent(t) || (inConsent && !gap && !isBullet(t) && !matchHeading(t) && (/^[\p{Ll}\d(]/u.test(t) || DATA_TERM_RX.test(t)))) {
        inConsent = true;
        continue;
      }
      inConsent = false;
      if (CLOSING_RX.test(t)) { seen.closing = true; continue; }
      if (lines.length < 8 && SALUTATION_RX.test(t)) { seen.salutation = true; continue; }
      if (i >= raw.length - 6 && SIGNATURE_RX.test(t)) continue;
      const prev = lines[lines.length - 1];
      // Unwrap hard line breaks: a lowercase start continues the previous bullet or prose line.
      if (prev && !gap && /^[("'“‘]?\p{Ll}/u.test(t) && !isBullet(t) && !findPeriod(t, false) &&
          !endsSentence(prev.text) && !isListLike(prev.text) && !matchHeading(prev.text) &&
          (isBullet(prev.text) || prev.text.length >= 40)) {
        prev.text = /\p{L}-$/u.test(prev.text) ? prev.text.slice(0, -1) + t : prev.text + ' ' + t;
        continue;
      }
      lines.push({ text: t, gap });
      gap = false;
    }
    // A consent sentence whose data-protection term only arrived with an unwrapped continuation line.
    return lines.filter((L) => !isConsent(L.text));
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 6. Contact details and labelled personal fields
  // ═══════════════════════════════════════════════════════════════════════

  // RFC-ish, Unicode-aware, keeps multi-part TLDs such as .co.uk (JS-21: the old regex cut them off).
  const EMAIL_RX = /[\p{L}\p{N}._%+\-]{1,64}@(?:[\p{L}\p{N}](?:[\p{L}\p{N}\-]{0,61}[\p{L}\p{N}])?\.){1,8}\p{L}{2,24}(?![\p{L}\p{N}])/u;
  const LINKEDIN_RX = /(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/(?:in|pub)\/([\p{L}\p{N}_%\-.]+)\/?/iu;
  const WEB_TLDS = 'com|net|org|io|dev|me|co|uk|de|fr|es|it|nl|pt|eu|info|app|page|site|online|tech|design|studio|ch|at|be|pl|gr|cz|ie|se|dk|no|fi|' +
    'xyz|cv|work|pro|art|blog|cat|lu|ro|hu|sk|si|hr|bg|lt|lv|ee|gal|eus|ai';
  const WEB_RX = new RegExp('(?:https?://)?(?:www\\.)?(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}\\-]{0,61}[\\p{L}\\p{N}])?\\.){1,6}(?:' + WEB_TLDS +
    ')(?![\\p{L}\\p{N}@\\-])(?:/[^\\s|,;)<>]*)?', 'giu');
  const PHONE_RX = /\(?(?:\+|00)?\(?\d[\d\s().\/\-–]{5,22}\d/g; // leading "(" so "(+34) 612…" keeps its bracket
  const STREET_RX = /\d/;
  const STREET_WORD_RX = /(?:stra(?:ß|ss)e|str\.|weg|gasse|platz|allee|ring|damm|chaussee|street|st\.|road|rd\.|avenue|ave\.?|lane|drive|close|crescent|calle|c\/|avenida|av\.|paseo|plaza|rue|boulevard|bd\.?|chemin|via|viale|piazza|corso|straat|laan|plein|gracht|kade|rua|travessa|largo)(?![\p{L}])/iu;
  const isStreet = (s) => STREET_RX.test(s) && STREET_WORD_RX.test(s) && s.length < 70 && !looksLikeLocation(s);

  function findEmail(s) {
    const m = EMAIL_RX.exec(s);
    if (!m) return null;
    const lead = m[0].match(/^[._%+\-]*/)[0].length;
    return { value: lc(m[0].slice(lead)), index: m.index + lead, length: m[0].length - lead };
  }

  function findLinkedIn(s) {
    const m = LINKEDIN_RX.exec(s);
    if (!m) return null;
    let handle = m[1];
    try { handle = decodeURIComponent(handle); } catch (e) { /* keep encoded */ }
    handle = handle.replace(/[.\-_]+$/, '');
    return handle ? { value: 'linkedin.com/in/' + handle, index: m.index, length: m[0].length } : null;
  }

  function findWebsite(s) {
    WEB_RX.lastIndex = 0;
    let m;
    while ((m = WEB_RX.exec(s))) {
      const before = m.index > 0 ? s[m.index - 1] : '';
      const v = m[0].replace(/[.\/]+$/, '');
      if (before === '@' || /[\p{L}\p{N}.\-]/u.test(before)) continue;     // part of an e-mail or a longer token
      if (/linkedin\.com/i.test(v)) continue;
      if (!/^(?:https?:|www\.)/i.test(v) && !/\p{Ll}/u.test(v)) continue;   // "ASP.NET" is a skill, not a site
      return { value: v, index: m.index, length: m[0].length };
    }
    return null;
  }

  /** Phone numbers with 7–15 digits that are not dates or year ranges (JS-21). */
  function findPhones(s) {
    const out = [];
    PHONE_RX.lastIndex = 0;
    let m;
    while ((m = PHONE_RX.exec(s))) {
      let v = m[0].replace(/[\s(\-–./]+$/, '');
      if ((v.match(/\)/g) || []).length > (v.match(/\(/g) || []).length) v = v.replace(/\)$/, '');
      if (v.startsWith('(') && v.indexOf(')') === -1) v = v.slice(1);
      const digits = v.replace(/\D/g, '');
      if (digits.length < 7 || digits.length > 15 || isDateLike(v)) continue;
      if (/^\d{4}\s?[-–]\s?\d{3}$/.test(v)) continue;                       // Portuguese postcode "1100-053"
      out.push({ value: collapse(v), index: m.index, length: m[0].length, intl: /^\(?(?:\+|00)/.test(v) });
    }
    return out;
  }

  const cut = (s, hit) => s.slice(0, hit.index) + ' ' + s.slice(hit.index + hit.length);
  // Labels of identifiers with 7+ digits that must not become the phone number (R-12): "NMBI PIN", "Student ID", "ISBN",
  // "Matrikelnummer", "Registration No."… Plain "No"/"Number" is not enough on its own ("Contact No: 087…" is a phone).
  const ID_LABEL_RX = new RegExp('(?:^|[^\\p{L}])(?:pin|id|ids|isbn|issn|iban|bic|swift|siret|siren|nif|nie|nipc|dni|cif|cpf|ssn|nino|ni|pps|ppsn|bsn|' +
    'steuer-?id|steuernummer|matrikel\\p{L}*|passport|reisepass|pasaporte|passaporte|codice fiscale|licen[cs]e|registration|reg|membership|member|' +
    'vat|ust-?id|student|employee|personnel|staff|gmc|nmc|hcpc|nmbi|nhs|tax|account|kontonummer|ausweis\\p{L}*|personalausweis|' +
    'sozialversicherungs\\p{L}*|contribuinte|cartão de cidadão|order|invoice|kunden\\p{L}*|customer|reference|ref)(?![\\p{L}])', 'iu');
  const PHONE_HINT_RX = /tel|t[ée]l|phone|fon|mob|cell|handy|contact|kontakt|contat|whats|tfno|tlf|móvil|movil|portable|cellulare/i;

  // "name(at)web.de", "jane.doe [at] mail [dot] com" → "name@web.de" (R-14). Only a whole local@domain shape is rewritten,
  // so "Wien (AT)" (Austria) or "Projects (at) a glance" never change.
  const OBF_SEP = '[\\[({<]\\s*';
  const OBF_END = '\\s*[\\])}>]';
  const OBF_EMAIL_RX = new RegExp('([\\p{L}\\p{N}._%+\\-]{1,64})\\s*' + OBF_SEP + '(?:at|@)' + OBF_END + '\\s*' +
    '((?:[\\p{L}\\p{N}\\-]{1,63}\\s*(?:' + OBF_SEP + '(?:dot|punkt|point|punto|ponto)' + OBF_END + '|\\.)\\s*){1,8}\\p{L}{2,24})(?![\\p{L}\\p{N}])', 'giu');
  const OBF_DOT_RX = new RegExp('\\s*(?:' + OBF_SEP + '(?:dot|punkt|point|punto|ponto)' + OBF_END + '|\\.)\\s*', 'giu');
  function deobfuscateEmail(s) {
    if (!/[[({<]\s*(?:at|@)\s*[\])}>]/i.test(s)) return s;
    return s.replace(OBF_EMAIL_RX, (m, local, domain) => local + '@' + domain.replace(OBF_DOT_RX, '.'));
  }

  /** "Label: value", "Label<TAB>value" or "Tel. +44…". Returns { field|null, label, value } or null. */
  function parseLabelled(seg) {
    let m = /^([\p{L}][\p{L}.\-\/' ]{0,40}?)\s*[:：]\s*(.*)$/u.exec(seg);
    if (m && m[2].startsWith('//')) m = null; // "https://…"
    if (!m) m = /^([\p{L}][\p{L}.\-\/' ]{0,40}?)\t+(.+)$/u.exec(seg);
    if (m) {
      const field = LABEL_INDEX.get(labelKey(m[1])) || null;
      return { field, label: m[1].trim(), value: m[2].trim() };
    }
    m = BARE_LABEL_RX.exec(seg);
    if (m) {
      const field = LABEL_INDEX.get(labelKey(m[1]));
      if (field) return { field, label: m[1], value: seg.slice(m[0].length).trim() };
    }
    return null;
  }
  const isLabelOnly = (t) => {
    const k = labelKey(t);
    return k.length > 1 && LABEL_INDEX.has(k) && !/\d|@/.test(t);
  };

  /** Write a labelled value into the CV. Returns true when the value was used (or is a known field). */
  function assignField(cv, ctx, field, value) {
    const v = collapse(value);
    switch (field) {
      case 'email': { const e = findEmail(v); if (e && !cv.email) cv.email = e.value; return true; }
      case 'phone': {   // a labelled phone ("Mobile: …") beats an unlabelled guess made earlier
        const p = findPhones(v);
        if (p.length && (!cv.phone || !ctx.phoneLabelled)) { cv.phone = p[0].value; ctx.phoneLabelled = true; }
        return true;
      }
      case 'linkedin': {
        const li = findLinkedIn(v);
        if (!cv.linkedin && (li || /^[\p{L}\p{N}_\-./]+$/u.test(v))) cv.linkedin = li ? li.value : 'linkedin.com/in/' + v.replace(/^\/?(?:in\/)?/, '');
        return true;
      }
      case 'website': { if (v && !cv.website) cv.website = v; return true; }
      case 'location': { if (v && !cv.location) cv.location = v; return true; }
      case 'name': { if (v && !cv.name) cv.name = isAllCaps(v) ? smartCase(v) : v; return true; }
      case 'firstName': ctx.firstName = v; return true;
      case 'lastName': ctx.lastName = v; return true;
      default:
        if (v && !cv[field]) cv[field] = v;
        return !!v;
    }
  }

  /** Split a contact line into segments ("London, UK | +44 … | jane@…"). */
  function splitSegments(line, contactish) {
    let segs = splitOutside(line, '|•·⋅●▪◦');
    if (contactish) {
      segs = segs.flatMap((s) => s.split(/\s+[–—-]\s+|\t+/));
    } else {
      segs = segs.flatMap((s) => (/\t/.test(s) && !parseLabelled(s) ? s.split(/\t+/) : [s]));
    }
    return segs.map((s) => s.trim()).filter(Boolean);
  }

  /**
   * Take e-mail, phone, links, location and labelled personal fields out of a line.
   * Returns what is left (\'\' when the whole line was contact information).
   */
  function takeContacts(t, cv, ctx) {
    t = deobfuscateEmail(t);
    const contactish = !!findEmail(t) || LINKEDIN_RX.test(t) || findPhones(t).length > 0 || /https?:|www\./i.test(t);
    const left = [];
    for (let seg of splitSegments(t, contactish)) {
      seg = stripEdges(stripBullet(seg));
      if (!seg) continue;
      const lab = parseLabelled(seg);
      if (lab && lab.field) { if (!assignField(cv, ctx, lab.field, lab.value)) left.push(seg); continue; }
      if (lab && !lab.field && !contactish) { left.push(seg); continue; }
      // "NMBI PIN: 1234567", "Student ID: 2019…", "IBAN: …" — identifiers, not phone numbers.
      if (lab && !lab.field && ID_LABEL_RX.test(lab.label) && !PHONE_HINT_RX.test(lab.label)) { left.push(seg); continue; }
      let rest = seg;
      const em = findEmail(rest);
      if (em) { if (!cv.email) cv.email = em.value; rest = cut(rest, em); }
      const li = findLinkedIn(rest);
      if (li) { if (!cv.linkedin) cv.linkedin = li.value; rest = cut(rest, li); }
      const ws = findWebsite(rest);
      if (ws) { if (!cv.website) cv.website = ws.value; rest = cut(rest, ws); }
      const phones = findPhones(rest);
      if (phones.length && !cv.phone) cv.phone = phones[0].value;
      for (let k = phones.length - 1; k >= 0; k--) rest = cut(rest, phones[k]);
      rest = stripEdges(collapse(rest));
      if (/^\(?(?:tel|tél|phone|mobile|mob|handy|telefon|e-?mail|mail|web|website|linkedin|github|xing|portfolio)\)?\.?$/i.test(rest)) rest = '';
      // "Home: 0161 …", "Work: …": an unknown label whose value was contact data is just a label.
      if (lab && !lab.field && rest && rest !== seg && labelKey(rest) === labelKey(lab.label)) rest = '';
      if (rest && looksLikeLocation(rest)) { if (!cv.location) cv.location = rest; rest = ''; }
      else if (rest && contactish && !cv.location && cv.name && rest !== cv.name && isPlaceLike(rest) &&
               wordList(rest).length <= 4 && titleScore(rest) === 0) { cv.location = rest; rest = ''; }
      if (rest) left.push(rest);
    }
    return left.join(' | ');
  }

  /** Join "Label" + "value" pairs split over two lines (Word tables) and "street" + "postcode city" lines. */
  function mergeFieldLines(lines) {
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const L = lines[i], N = lines[i + 1];
      if (N && isLabelOnly(L.text.replace(/[:：]\s*$/, '')) && !isLabelOnly(N.text) && !matchHeading(N.text)) {
        out.push({ text: L.text.replace(/[:：]\s*$/, '') + ': ' + N.text, gap: L.gap });
        i++;
        continue;
      }
      if (N && isStreet(L.text) && looksLikeLocation(N.text) && !/[:|]/.test(L.text)) {
        out.push({ text: L.text + ', ' + N.text, gap: L.gap });
        i++;
        continue;
      }
      out.push(L);
    }
    return out;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 7. Name and headline
  // ═══════════════════════════════════════════════════════════════════════

  // Title stems that are also common surnames must not stop a line from being a name (Kaufmann, Driver, Lehrer…).
  const SURNAME_SAFE = new Set(['kaufmann', 'driver', 'lehrer', 'partner', 'pilot', 'mentor', 'coach', 'trainer', 'owner', 'agent', 'editor',
    'writer', 'author', 'chef', 'audit', 'junior', 'senior', 'vice', 'head', 'lead', 'chief', 'tester', 'support', 'product', 'scrum', 'architect']);
  const NAME_STEMS = TITLE_STEMS.filter((s) => !SURNAME_SAFE.has(s));

  function isNameLike(s) {
    const t = String(s || '').trim();
    if (t.length < 3 || t.length > 60 || /[\d@:/\\|()[\]{}<>#&%$!?;,+=_*•]/.test(t)) return false;
    const ws = t.split(/\s+/);
    if (ws.length < 2 || ws.length > 5) return false;
    let caps = 0, particles = 0;
    for (const w of ws) {
      if (/^\p{Lu}[\p{L}\p{M}'’.\-]*$/u.test(w)) { caps++; continue; }
      if (NAME_PARTICLES.has(lc(w))) { particles++; continue; }
      return false;
    }
    if (caps < 2 || particles > 2) return false;
    const low = tokensOf(t);
    if (low.some((w) => NAME_STEMS.some((stem) => w === stem || (w.startsWith(stem) && w.length - stem.length <= 2)))) return false;
    if (low.some((w) => ORG_WORDS.has(w))) return false;
    if (matchHeading(t) || DOC_TITLE_RX.test(t) || isCountry(t) || looksLikeLocation(t)) return false;
    if (low.some((w) => MONTH_WORDS.indexOf(w.replace(/\.$/, '')) !== -1 && w.length > 3)) return false;
    return true;
  }

  const fixCase = (s) => (isAllCaps(s) ? smartCase(s) : s);
  const CIVILITY_RX = /^(?:mr|mrs|ms|miss|mx|herr|frau|madame|mme|monsieur|mademoiselle|mlle|sr|sra|srta|señor|señora|sig|sig\.ra|signor|signora|dhr|mevr|mevrouw|meneer)\.?\s+/iu;

  /** Name from a line such as "Jane Smith", "JANE SMITH", "Curriculum Vitae – Jane Smith", "Jane Smith | Product Designer". */
  function nameFromLine(t) {
    let s = stripEdges(stripBullet(t));
    const dm = DOC_TITLE_RX.exec(s);
    if (dm && dm[0].length < s.length) s = stripEdges(s.slice(dm[0].length));
    // Civility titles are not part of the name: "Madame Sophie Martin", "Herr Jan Ott", "Mr John Smith".
    const bare = s.replace(CIVILITY_RX, '');
    if (bare !== s && (isNameLike(bare) || isNameLike(bare.split(/\s+[|–—\-·•]\s+|\s*\|\s*|\t+|,\s+/)[0]))) s = bare;
    if (isNameLike(s)) return { name: fixCase(s), rest: '' };
    const parts = s.split(/\s+[|–—\-·•]\s+|\s*\|\s*|\t+|,\s+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2 && isNameLike(parts[0])) {
      const rest = parts.slice(1).join(', ');
      if (titleScore(rest) > 0 || parts.length > 2) return { name: fixCase(parts[0]), rest };
      return { name: fixCase(parts[0]) + ', ' + rest, rest: '' }; // post-nominals: "Jane Smith, MBA"
    }
    return null;
  }

  const isProse = (t) => wordList(t).length >= 9 || t.length >= 80;
  function isTitleLike(t) {
    const s = t.trim();
    if (s.length < 2 || s.length > 100 || /[@]|https?:|www\./i.test(s)) return false;
    if (/[.!?]$/.test(s) && !/\b(?:Sr|Jr|Dr|Dipl|Ing|M\.?Sc|B\.?Sc|B\.?A|M\.?A)\.$/i.test(s)) return false;
    if (wordList(s).length > 12 || findPeriod(s, false) || findPhones(s).length) return false;
    return hasLetter(s);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 8. Section segmentation
  // ═══════════════════════════════════════════════════════════════════════

  const LANGUAGE_NAMES = new Set(('english englisch anglais inglés ingles inglese engels inglês german deutsch allemand alemán aleman tedesco duits ' +
    'alemão french französisch français francais francés frances francese frans francês spanish spanisch espagnol español espanol castellano ' +
    'spagnolo spaans espanhol italian italienisch italien italiano italiaans dutch niederländisch néerlandais neerlandés olandese nederlands ' +
    'holandês neerlandês flemish vlaams portuguese portugiesisch portugais portugués portoghese portugees português polish polnisch polonais polaco ' +
    'polacco pools polski greek griechisch grec griego greco grieks grego ελληνικά czech tschechisch tchèque checo ceco tsjechisch čeština russian ' +
    'russisch russe ruso russo русский arabic arabisch arabe árabe arabo arabisch chinese mandarin cantonese chinesisch chinois chino cinese chinees ' +
    'chinês japanese japanisch japonais japonés giapponese japans japonês turkish türkisch turc turco turks swedish schwedisch suédois sueco svedese ' +
    'zweeds danish dänisch danois danés danese deens norwegian norwegisch norvégien noruego finnish finnisch finnois hungarian ungarisch hongrois ' +
    'romanian rumänisch roumain rumano rumeno roemeens bulgarian bulgarisch croatian kroatisch serbian serbisch ukrainian ukrainisch українська ' +
    'hindi urdu bengali punjabi tamil korean koreanisch vietnamese thai hebrew hebräisch persian farsi swahili catalan català catalán katalanisch ' +
    'galician galego basque euskera welsh cymraeg irish gaeilge latin latein latín latino slovak slowakisch slovenian slowenisch lithuanian latvian ' +
    'estonian albanian maltese afrikaans tagalog filipino indonesian malay luxembourgish luxemburgisch lëtzebuergesch bsl asl').split(/\s+/));
  const mentionsLanguage = (s) => tokensOf(s).some((t) => LANGUAGE_NAMES.has(t));

  const newBlock = (key, title, langs) => ({ key, title: title || '', langs: langs || [], lines: [] });

  /** "Skills: Python, SQL" → a heading with inline content. Category labels inside the same section are not headings. */
  function inlineHeading(t, curKey) {
    const m = /^([^:：]{2,40})[:：]\s*(\S.*)$/u.exec(t);
    if (!m || /^https?$/i.test(m[1].trim())) return null;
    const h = matchHeading(m[1]);
    if (!h || h.key === 'personal' || h.key === 'experience' || h.key === curKey) return null;
    if (h.key === 'languages' && curKey === 'skills' && !mentionsLanguage(m[2])) return null; // "Languages: Python, Go"
    return { h, rest: m[2].trim() };
  }

  const PROSE_KEYS = new Set(['summary', 'projects', 'volunteering', 'publications', 'awards', 'interests', 'references', 'memberships', 'other']);

  /** Headings we do not know ("Hackathons:", "TEACHING EXPERIENCE ABROAD"), kept as extra sections in the CV's own words. */
  function unknownHeading(lines, i, curKey) {
    const t = lines[i].text.trim(), next = lines[i + 1];
    if (!next || t.length > 40 || /[\d@,\t|]/.test(t) || isBullet(t)) return null;
    const ws = wordList(t);
    if (!ws.length || ws.length > 4 || !hasLetter(t)) return null;
    if (/[:：]$/.test(t) && (PROSE_KEYS.has(curKey) || curKey === 'header') && !isLabelOnly(t.replace(/[:：]$/, '')) &&
        !parseLabelled(next.text)) {
      const s = t.replace(/[:：]$/, '').trim();
      return isAllCaps(s) ? smartCase(s) : s;
    }
    if (isAllCaps(t) && ws.length >= 2 && PROSE_KEYS.has(curKey) && orgScore(t) <= 1 && !/&|\b(?:LTD|PLC|GMBH|AG|LLP|INC)\b/.test(t) &&
        (lines[i].gap || isBullet(next.text) || next.text.length > 40)) {
      return smartCase(t);
    }
    return null;
  }

  /** Split prepared lines into blocks: header (before the first heading), then one block per heading. */
  function segment(lines) {
    const blocks = [];
    let cur = newBlock('header');
    blocks.push(cur);
    let revertTo = null;
    for (let i = 0; i < lines.length; i++) {
      const L = lines[i], t = L.text;
      if (revertTo) { cur = revertTo; revertTo = null; }
      const dm = DOC_TITLE_RX.exec(t);
      const h = matchHeading(t);
      if (dm && !(h && i > 2)) {
        const rest = stripEdges(t.slice(dm[0].length));
        if (!rest) continue;
        if (isNameLike(rest) || nameFromLine(rest)) { cur.lines.push({ text: rest, gap: L.gap }); continue; }
      }
      if (h) { cur = newBlock(h.key, h.title, h.langs); blocks.push(cur); continue; }
      const inl = inlineHeading(t, cur.key);
      if (inl) {
        const prev = cur;
        cur = newBlock(inl.h.key, inl.h.title, inl.h.langs);
        blocks.push(cur);
        cur.lines.push({ text: inl.rest, gap: false });
        if ((prev.key === 'header' || prev.key === 'personal') && inl.h.key !== 'summary') revertTo = prev;
        continue;
      }
      const uh = unknownHeading(lines, i, cur.key);
      if (uh) { cur = newBlock('other', uh); blocks.push(cur); continue; }
      cur.lines.push(L);
    }
    // A CV without any headings: everything after the contact block that looks like dated entries is experience.
    if (blocks.length === 1) {
      const hl = blocks[0].lines;
      const firstDated = hl.findIndex((L, k) => k >= 2 && !isBullet(L.text) && entryPeriod(L.text, false));
      if (firstDated > 0) {
        let start = firstDated;
        while (start > 2 && start > firstDated - 2 && isHeaderish(hl[start - 1].text) && !takesContact(hl[start - 1].text)) start--;
        const exp = newBlock('experience', '');
        exp.lines = hl.splice(start);
        blocks.push(exp);
      }
    }
    return blocks;
  }
  const takesContact = (t) => !!findEmail(t) || findPhones(t).length > 0 || LINKEDIN_RX.test(t);

  // ═══════════════════════════════════════════════════════════════════════
  // 9. Entries (experience & education)
  // ═══════════════════════════════════════════════════════════════════════

  /** Short, title-cased line without sentence punctuation: a job title, employer, degree or school line. */
  function isHeaderish(t) {
    const s = String(t).trim();
    if (s.length < 2 || s.length > 90) return false;
    if (/[.!?;]$/.test(s) && !/(?:ltd|inc|co|plc|corp|s\.a|b\.v|n\.v|s\.l|e\.v|gmbh|o\.o|s\.p\.a|s\.r\.l)\.$/i.test(s)) return false;
    const ws = wordList(s).filter(hasLetter);
    if (!ws.length || ws.length > 10) return false;
    if (ws.length <= 3) return true;
    const caps = ws.filter((w) => /^[^\p{L}]*\p{Lu}/u.test(w)).length;
    const small = ws.filter((w) => SMALL_WORDS.has(lc(w))).length;
    return caps / Math.max(1, ws.length - small) >= 0.6;
  }

  /** Split a header line into fragments: "Title | Company | City", "Title at Company", "Title, Company, City". */
  function splitFragments(s, commas) {
    let parts = s.split(/\s*\|\s*|\t+|\s+[–—]\s+|\s+-\s+|\s+[·•]\s+|\s+\/\s+/);
    parts = parts.flatMap((p) => p.split(/\s+(?:at|@|bei|chez|presso|bij)\s+/i));
    if (commas !== false) parts = parts.flatMap((p) => mergeLegalForms(splitOutside(p, ',')));
    return parts.map((p) => stripEdges(p)).filter((p) => p && hasLetter(p));
  }
  const LEGAL_FORM_RX = /^(?:inc|llc|ltd|limited|plc|llp|lp|corp|co|gmbh|ag|kg|se|sa|s\.\s?a|s\.a\.u|s\.l|s\.l\.u|sl|slu|lda|ltda|s\.p\.a|spa|s\.r\.l|srl|bv|b\.v|nv|n\.v|sas|sarl|s\.a\.r\.l|oy|ab|a\/s|sp\.\s?z\s?o\.\s?o|e\.v)\.?$/i;
  /** ["Construções Tejo", "S.A."] → ["Construções Tejo, S.A."] (R-06). */
  function mergeLegalForms(arr) {
    const out = [];
    for (const x of arr) {
      if (out.length && LEGAL_FORM_RX.test(x.trim())) out[out.length - 1] += ', ' + x.trim();
      else out.push(x);
    }
    return out;
  }
  // Organisational units ("Acute Medical Unit", "Department of Medicine", "Abteilung Controlling") are part of the role,
  // not a place (R-03). The unit word must end the fragment (English order) or open it (continental order), so an
  // employer such as "Team Rubicon" is not taken for a unit; "Practice" is deliberately absent ("Smile Dental Practice").
  const UNIT_TAIL_RX = /(?:^|[^\p{L}])(?:unit|department|dept\.?|ward|team|division|desk|squad|abteilung)$/iu;
  const UNIT_HEAD_RX = /^(?:(?:department|dept\.?|division|unit)\s+(?:of|for)|abteilung|bereich|referat|département|pôle|departamento|unidad|reparto|ufficio|settore|afdeling|unidade|setor|servicio de|serviço de)\s+\p{L}/iu;
  const isUnitText = (f) => UNIT_TAIL_RX.test(f) || UNIT_HEAD_RX.test(f);

  /** Group the lines of an experience/education block into entries { head:[lines], period, body:[{text,bullet}] }. */
  function groupEntries(lines, kind) {
    const meta = lines.map((L) => {
      const bullet = isBullet(L.text);
      return { L, bullet, p: bullet ? null : entryPeriod(L.text, true) };
    });
    const isLead = (t) => (kind === 'education' ? isDegree(t) : titleScore(t) > 0); // the line that names the role / degree
    const dated = meta.filter((m) => m.p);
    const hasDates = dated.length > 0;
    // Date-first tables ("04/2020 – heute  Senior Developer") start an entry at the date line: never pull lines back.
    const dateFirst = hasDates && dated.filter((m) => m.p.index <= 1 && withoutPeriod(m.L.text, m.p)).length / dated.length >= 0.6;
    const entries = [];
    let cur = null;
    const fresh = () => ({ head: [], period: '', body: [] });
    const flush = () => { if (cur && (cur.head.length || cur.period || cur.body.length)) entries.push(cur); cur = null; };
    // Header lines of the next entry that were provisionally read as description lines of the current one.
    const steal = (max, pred) => {
      const out = [];
      if (!cur || dateFirst) return out;
      while (out.length < max && cur.body.length) {
        const last = cur.body[cur.body.length - 1];
        if (last.bullet || !isHeaderish(last.text) || (pred && !pred(last.text))) break;
        out.unshift(cur.body.pop().text);
      }
      return out;
    };
    for (const m of meta) {
      const t = m.L.text;
      if (m.bullet) {
        if (!cur) cur = fresh();
        else if (!hasDates && cur.body.some((b) => b.bullet)) {
          const moved = steal(2);
          if (moved.length) { flush(); cur = fresh(); cur.head = moved; }
        }
        cur.body.push({ text: stripBullet(t), bullet: true });
        continue;
      }
      if (m.p) {
        const rest = withoutPeriod(t, m.p);
        if (cur && !cur.period && !cur.body.length) {
          cur.period = m.p.text;
          if (rest) cur.head.push(rest);
          continue;
        }
        // "Café Nero, Leeds, 2016 – 2018" names the employer but not the role: take the title line above it (R-02).
        const frs = rest ? splitFragments(rest) : [];
        // "Acme Ltd" / "Senior Developer, London, 2019 – 2021" names the role: take the employer line above it instead.
        const isOrgLine = (t) => (kind === 'education' ? isInstitution(t) : orgScore(t) > 0) && !isLead(t);
        const moved = !frs.length ? steal(2) : frs.length === 1 ? steal(1)
          : frs.some(isLead) ? (frs.some(kind === 'education' ? isInstitution : (f) => orgScore(f) > 0) ? [] : steal(1, isOrgLine))
            : steal(1, isLead);
        flush();
        cur = fresh();
        cur.period = m.p.text;
        cur.head = moved.concat(rest ? [rest] : []);
        continue;
      }
      if (!cur) { cur = fresh(); cur.head.push(t); continue; }
      if (!cur.body.length) {
        if (cur.period && !cur.head.length) { cur.head.push(t); continue; }
        if (looksLikeLocation(t) && !isProse(t)) { cur.head.push(t); continue; }   // "Birmingham, England, United Kingdom"
        if (cur.head.length < (cur.period ? 2 : 3) && isHeaderish(t)) { cur.head.push(t); continue; }
      }
      cur.body.push({ text: t, bullet: false });
    }
    flush();
    return entries;
  }

  /** Body lines → list items: unwrap hard-wrapped bullets, split inline "•" lists and long paragraphs. */
  function bodyItems(body) {
    const glyphs = body.some((b) => b.bullet);
    const items = [];
    for (const b of body) {
      const prev = items.length - 1;
      if (!b.bullet && glyphs && prev >= 0 && !isHeaderish(b.text) && !endsSentence(items[prev])) {
        items[prev] = items[prev] + ' ' + b.text;
        continue;
      }
      items.push(b.text);
    }
    return items
      .flatMap((s) => s.split(INLINE_BULLET_RX))
      .flatMap((s) => (s.length > 260 ? s.replace(/([.!?])\s+(?=\p{Lu})/gu, '$1\u0001').split('\u0001') : [s]))
      .map(collapse)
      .filter((s) => s && hasLetter(s));
  }

  function mapExperience(e) {
    const frags = [], lineOf = [], wholeLoc = [];
    e.head.forEach((h, li) => {
      // A whole line that is a place ("Birmingham, England, United Kingdom") is the location, not three fragments.
      if (looksLikeLocation(h) && titleScore(h) === 0 && orgScore(h) === 0) { wholeLoc.push(stripEdges(h)); return; }
      for (const f of splitFragments(h)) { frags.push(f); lineOf.push(li); }
    });
    const used = new Set();
    let lastPick = -1;
    const pick = (pred) => {
      for (let i = 0; i < frags.length; i++) if (!used.has(i) && pred(frags[i])) { used.add(i); lastPick = i; return frags[i]; }
      lastPick = -1;
      return '';
    };
    const strongPlace = (f) => looksLikeLocation(f) || REMOTE_RX.test(f);
    const out = { title: '', company: '', location: '', period: e.period || '', bullets: [] };
    const isUnit = (f) => isUnitText(f) && !strongPlace(f) && orgScore(f) === 0;
    out.title = pick((f) => titleScore(f) > 0 && titleScore(f) >= orgScore(f) && !strongPlace(f)) ||
      pick((f) => orgScore(f) === 0 && !strongPlace(f) && !isUnit(f)) || pick(() => true);
    const titleAt = lastPick;
    out.company = pick((f) => orgScore(f) > 0 && !strongPlace(f)) || pick((f) => !strongPlace(f) && !isUnit(f) && f.length > 1);
    const loc = wholeLoc.slice(), extra = [];
    frags.forEach((f, i) => {
      if (used.has(i)) return;
      if (isUnit(f) && titleAt >= 0 && lineOf[i] === lineOf[titleAt]) out.title += ' – ' + f;
      else if (strongPlace(f) || (isPlaceLike(f) && !isUnit(f) && titleScore(f) === 0 && orgScore(f) === 0)) loc.push(f);
      else extra.push(f);
    });
    out.location = loc.join(', ');
    if (extra.length && !out.company) out.company = extra.shift();
    out.bullets = extra.concat(bodyItems(e.body));
    return out;
  }

  // Grades and honours belong in the education detail, not in the degree (R-09): "GPA: 3.8/4.0", "Note: 1,3", "Voto: 110/110".
  const GRADE_AT_RX = /(?:^|[\s,;(])((?:c?gpa|grade|final grade|overall grade|abschlussnote|gesamtnote|endnote|note|nota(?: final| media)?|voto(?: di laurea)?|cijfer|eindcijfer|classification|média(?: final)?|moyenne|mention)\s*[:：]\s*\S|c?gpa\s+\d)/iu;
  const HONOURS_RX = /^(?:first[- ]class(?: honou?rs)?|upper second[- ]class(?: honou?rs)?|lower second[- ]class(?: honou?rs)?|third[- ]class(?: honou?rs)?|2[:.][12](?: honou?rs)?|(?:with |with first class )?(?:distinction|merit|honou?rs)|(?:summa |magna )?cum laude|mit auszeichnung|matrícula de honor|con lode|110\/110(?: e lode| cum laude)?)$/iu;
  const isGradeFrag = (f) => {
    if (HONOURS_RX.test(f)) return true;
    const g = GRADE_AT_RX.exec(f);
    return !!g && g.index === 0 && g[0].length === g[1].length;
  };
  // A short acronym-led school name after a degree: "MSc Finance, HEC Lyon", "BSc Computer Science, UCL".
  const isAcronymSchool = (c) => isPlaceLike(c) && !isCountry(c) && !isDegree(c) && /(?:^|\s)\p{Lu}{2,6}(?:\s|$)/u.test(c);

  function eduFragments(line) {
    const out = [];
    for (let p of splitFragments(line, false)) {
      // Take a grade out first: "B.S. in Computer Science, GPA: 3.8/4.0", "Abitur (Note: 1,3), Goethe-Gymnasium Köln".
      // It ends at its closing bracket, or at ", <word>" — "1,3" and "3.8/4.0" stay whole.
      const g = GRADE_AT_RX.exec(p);
      let grade = '';
      if (g) {
        const at = g.index + (g[0].length - g[1].length);
        const inBracket = /\(\s*$/.test(p.slice(0, at));
        let end = p.length;
        if (inBracket) { const c = p.indexOf(')', at); if (c !== -1) end = c; }
        else { const e2 = /,\s+(?=\p{L})|;\s*/u.exec(p.slice(at)); if (e2) end = at + e2.index; }
        grade = stripEdges(p.slice(at, end));
        const before = stripEdges(p.slice(0, at).replace(/\(\s*$/, ''));
        const after = stripEdges(p.slice(inBracket && end < p.length ? end + 1 : end));
        p = before && after ? before + ', ' + after : before || after;
      }
      if (p) {
        const cs = splitOutside(p, ',');
        const split = cs.length > 1 && (cs.slice(1).some(isInstitution) ||
          (isInstitution(cs[0]) && cs.slice(1).every((c) => isDegree(c) || isPlaceLike(c))) ||
          (isDegree(cs[0]) && cs.slice(1).every((c) => isAcronymSchool(c) || HONOURS_RX.test(c))));
        out.push(...(split ? cs : [p]));
      }
      if (grade) out.push(grade);
    }
    return out;
  }

  /** One grouped entry → one or more education items { degree, institution, period, detail }. */
  function mapEducation(e) {
    // Several degree lines without dates ("Certificate A" / "Certificate B") are separate items.
    const degreeLines = e.head.filter((h) => eduFragments(h).some(isDegree));
    if (!e.period && e.head.length > 1 && degreeLines.length === e.head.length) {
      return e.head.map((h, k) => mapEducation({ head: [h], period: '', body: k === e.head.length - 1 ? e.body : [] })[0]).filter(Boolean);
    }
    const frags = [];
    for (const h of e.head) frags.push(...eduFragments(h));
    const used = new Set();
    // Grades and honours never become the degree or the institution.
    frags.forEach((f, i) => { if (isGradeFrag(f)) used.add(i); });
    let lastPick = -1;
    const pick = (pred) => {
      for (let i = 0; i < frags.length; i++) if (!used.has(i) && pred(frags[i])) { used.add(i); lastPick = i; return frags[i]; }
      lastPick = -1;
      return '';
    };
    // "Instituto Superior Técnico" opens with an institution word, even though "técnico" is also a degree word.
    const opensWithInstitution = (f) => isInstitution(tokensOf(f)[0] || '') && !isDegree(tokensOf(f)[0] || '');
    const out = { degree: '', institution: '', period: e.period || '', detail: '' };
    const inst = [];   // [index, text]: the institution is re-joined in written order (R-07)
    if (pick((f) => isInstitution(f) && !isDegree(f)) || pick(opensWithInstitution) || pick(isInstitution)) inst.push([lastPick, frags[lastPick]]);
    out.degree = pick(isDegree) || pick((f) => !isPlaceLike(f) || wordList(f).length > 3) || pick(() => true);
    const detail = [];
    frags.forEach((f, i) => {
      if (used.has(i) && !isGradeFrag(f)) return;
      if (isGradeFrag(f)) detail.push(f);
      else if (inst.length && (isCountry(f) || (isPlaceLike(f) && wordList(f).length <= 3))) inst.push([i, f]);
      else if (!inst.length && isPlaceLike(f) && wordList(f).length <= 5) inst.push([i, f]);
      else detail.push(f);
    });
    // Institution names first, in written order ("Instituto Superior Técnico, Universidade de Lisboa"), then their places.
    const rank = (x) => (isInstitution(x[1]) ? 0 : 1);
    out.institution = inst.sort((a, b) => rank(a) - rank(b) || a[0] - b[0]).map((x) => x[1]).join(', ');
    detail.push(...bodyItems(e.body));
    out.detail = detail.join('; ');
    return out.degree || out.institution ? [out] : [];
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 10. Skills, languages, extra sections
  // ═══════════════════════════════════════════════════════════════════════

  const RATING_RX = /\s*[(\[]?\s*(?:[★☆✩✪●○◉◎•◦■□▪▫⬤◯]\s*){2,}[)\]]?/gu;
  const PCT_RX = /\s*[(\[]?\s*\d{1,3}\s*%\s*[)\]]?/g;
  const OUTOF_RX = /\s*[(\[]?\s*\d{1,2}\s*\/\s*(?:5|10)\s*[)\]]?(?!\d)/g;
  const FILLER_RX = /^(?:and|or|the|of|in|for|to|a|an|&|und|oder|et|ou|y|o|e|en|of|en)$/i;

  function skillItems(line) {
    let t = stripBullet(line);
    const lab = /^([^:：]{2,40})[:：]\s*(\S.*)$/u.exec(t);
    if (lab && !/https?$/i.test(lab[1])) t = lab[2];                // drop category labels ("Tools: …")
    t = t.replace(RATING_RX, ' ').replace(PCT_RX, ' ').replace(OUTOF_RX, ' ');
    if (wordList(t).length >= 9 && !/[,;|•·\t]/.test(t)) return [collapse(t)]; // a sentence: keep whole
    return splitOutside(t, ',;|•·▪●◦\t')
      .flatMap((p) => p.split(/\s+\/\s+/))
      .map((p) => stripEdges(collapse(p)))
      .filter((p) => p && hasLetter(p) && !FILLER_RX.test(p) && (p.length > 1 || /^\p{Lu}$/u.test(p)));
  }

  const LEVEL_WORDS = ['native', 'native speaker', 'mother tongue', 'first language', 'bilingual', 'fluent', 'proficient', 'advanced',
    'upper intermediate', 'upper-intermediate', 'intermediate', 'lower intermediate', 'pre-intermediate', 'basic', 'elementary', 'beginner',
    'conversational', 'business', 'business fluent', 'working proficiency', 'professional working proficiency', 'full professional proficiency',
    'limited working proficiency', 'good', 'very good', 'excellent', 'school', 'muttersprache', 'muttersprachlich', 'fließend', 'verhandlungssicher',
    'gut', 'sehr gut', 'gute kenntnisse', 'sehr gute kenntnisse', 'grundkenntnisse', 'basiskenntnisse', 'schulkenntnisse', 'konversationssicher',
    'langue maternelle', 'maternelle', 'natif', 'bilingue', 'courant', 'avancé', 'intermédiaire', 'notions', 'scolaire', 'débutant',
    'professionnel', 'opérationnel', 'nativo', 'nativa', 'lengua materna', 'bilingüe', 'avanzado', 'intermedio', 'básico', 'fluido', 'alto',
    'medio', 'madrelingua', 'fluente', 'ottimo', 'buono', 'discreto', 'scolastico', 'avanzato', 'base', 'elementare', 'moedertaal', 'vloeiend',
    'goed', 'redelijk', 'basis', 'basiskennis', 'uitstekend', 'gevorderd', 'língua materna', 'avançado', 'intermédio', 'intermediário'];
  const LEVEL_RX = new RegExp('(?:^|[^\\p{L}])(?:' + LEVEL_WORDS.slice().sort((a, b) => b.length - a.length).map(escRx).join('|') +
    '|[ABC][12]\\+?)(?![\\p{L}\\d])', 'iu');
  const isLevelOnly = (s) => {
    const rest = lc(s).replace(new RegExp(LEVEL_RX.source, 'giu'), ' ').replace(/[^\p{L}]+/gu, '');
    return LEVEL_RX.test(s) && rest.length === 0;
  };

  /** "Englisch – verhandlungssicher (C1)" → "Englisch (verhandlungssicher, C1)". */
  function formatLanguage(item) {
    const s = stripEdges(item);
    if (!s || !hasLetter(s)) return '';
    let name = s, level = '';
    const m = /^(.+?)\s*(?:[:：]\s*|\s[-–—=|]\s*|\()(.+)$/u.exec(s);
    if (m && hasLetter(m[1])) { name = m[1]; level = m[2]; }
    else {
      const m2 = /^(\p{L}[\p{L}'’\-]*)\s+(.+)$/u.exec(s);
      if (m2 && isLevelOnly(m2[2])) { name = m2[1]; level = m2[2]; }
    }
    const lv = level.replace(RATING_RX, ' ').split(/[()[\],;]+/).map((x) => stripEdges(x)).filter(Boolean).join(', ');
    name = stripEdges(name);
    return lv ? name + ' (' + lv + ')' : name;
  }

  // Europass: "Mother tongue(s): POLISH", "Other language(s): ENGLISH", "LISTENING C1 READING C1 WRITING B2".
  const MOTHER_TONGUE_RX = /^(?:mother tongue|native language|muttersprache|langue maternelle|lengua materna|lingua madre|madrelingua|moedertaal|língua materna)(?:\s*\((?:s|n)\)|s|n)?\s*[:：]\s*(.+)$/iu;
  const OTHER_LANGS_RX = /^(?:other languages?|weitere sprachen?|autres? langues?|otros? idiomas?|altre lingue|altra lingua|andere talen|outras? línguas?)(?:\s*\(s\))?\s*[:：]\s*(.+)$/iu;
  const CEFR_GRID_RX = /^(?:(?:listening|reading|writing|spoken production|spoken interaction|understanding|speaking|hören|lesen|schreiben|sprechen|écouter|lire|écrire|comprensión|expresión|interacción|ascolto|lettura|scrittura|produzione|interazione|luisteren|lezen|schrijven|spreken|compreensão|leitura|escrita|produção|interação)[\s\p{L}]*?[ABC][12]\s*)+$/iu;

  function languageItems(lines) {
    const out = [];
    for (const L of lines) {
      let t = stripBullet(L.text).replace(RATING_RX, ' ').trim();
      if (!t || CEFR_GRID_RX.test(t)) continue;
      const mt = MOTHER_TONGUE_RX.exec(t);
      if (mt) { for (const it of splitOutside(mt[1], ',;|')) if (hasLetter(it)) out.push(fixCase(stripEdges(it)) + ' (native)'); continue; }
      const ol = OTHER_LANGS_RX.exec(t);
      if (ol) t = ol[1];
      t = isAllCaps(t) ? smartCase(t) : t;
      if (isLevelOnly(t) && out.length && !/\(/.test(out[out.length - 1])) {   // "English" / "Native" on two lines
        out[out.length - 1] += ' (' + stripEdges(t.replace(/[()]/g, '')) + ')';
        continue;
      }
      for (const it of splitOutside(t, ',;|•·\t')) {
        const f = formatLanguage(it);
        if (f) out.push(f);
      }
    }
    return out;
  }

  /** Lines of an extra section → items (bullets, wrapped lines joined). */
  function sectionItems(lines) {
    const glyphs = lines.some((L) => isBullet(L.text));
    const items = [];
    for (const L of lines) {
      const bullet = isBullet(L.text);
      const t = bullet ? stripBullet(L.text) : L.text.trim();
      const prev = items.length - 1;
      if (!bullet && glyphs && prev >= 0 && !L.gap && !isHeaderish(t) && !endsSentence(items[prev])) { items[prev] += ' ' + t; continue; }
      items.push(t);
    }
    return items.map((s) => collapse(s.replace(/\t+/g, ' – '))).filter((s) => s && hasLetter(s));
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 11. Language detection
  // ═══════════════════════════════════════════════════════════════════════

  const STOP_WORDS = {
    en: 'the and of to in for with on at as my is was from by have has an our this that which years experience responsible team',
    de: 'und der die das mit für von im bei zu ist auf des den dem eine einer eines ich sowie als durch zur zum wurde nach über jahre erfahrung kenntnisse sich auch',
    fr: 'et les des du le la pour avec dans sur au aux une un est par je en de mes ses son plus été très',
    es: 'y el los las del la en con para por una un que al como de mi mis años experiencia gestión también',
    it: 'e il gli della delle del dei di la le in con per una un che al nel nella sono ho anni esperienza gestione anche',
    nl: 'en van het een de met voor in op bij als zijn aan door ik naar ook om te jaar ervaring werkzaamheden',
    pt: 'e de do da dos das em com para por um uma que no na como os as ao é anos experiência gestão também',
  };
  const STOP_INDEX = new Map(); // word → [langs]
  for (const lang of LANGS) for (const w of STOP_WORDS[lang].split(' ')) {
    const a = STOP_INDEX.get(w) || [];
    if (a.indexOf(lang) === -1) a.push(lang);
    STOP_INDEX.set(w, a);
  }

  /** Which of the 7 heading languages is this CV written in? Stop words + section headings + a few letters. Default 'en'. */
  function detectLang(text) {
    try {
      const t = toText(text).slice(0, 30000);
      if (!t.trim()) return 'en';
      const score = { en: 0, de: 0, fr: 0, es: 0, it: 0, nl: 0, pt: 0 };
      for (const w of lc(t).match(/\p{L}+/gu) || []) {
        const langs = STOP_INDEX.get(w);
        if (langs) for (const l of langs) score[l] += 2 / langs.length;
      }
      for (const line of t.split('\n')) {
        if (line.length > 70) continue;
        const h = matchHeading(line) || (/[:：]/.test(line) ? matchHeading(line.split(/[:：]/)[0]) : null);
        if (h) for (const l of h.langs) score[l] += 10 / h.langs.length;
      }
      const count = (rx) => Math.min(10, (t.match(rx) || []).length);
      score.de += count(/ß/g) * 2 + count(/[äöü]/gi) * 0.5;
      score.es += count(/ñ/gi) + count(/¿|¡/g);
      score.pt += count(/[ãõ]/gi) * 1.5 + count(/ção|ções/gi);
      score.fr += count(/[èêàù]|œ/gi) * 0.5;
      score.nl += count(/\bij\p{L}|\p{L}ij\b/giu) * 0.3;
      let best = 'en';
      for (const l of LANGS) if (score[l] > score[best]) best = l;
      return score[best] >= 4 ? best : 'en';
    } catch (e) {
      return 'en';
    }
  }

  /** Too little real text per page → probably a scanned (image-only) PDF, which needs the AI reader. */
  function looksScanned(text, pages) {
    try {
      const t = toText(text);
      const n = Array.isArray(pages) ? Math.max(1, pages.length) : Math.max(1, Math.floor(Number(pages)) || 1);
      const lettersN = (t.match(/\p{L}/gu) || []).length;
      const visible = t.replace(/\s/g, '').length;
      if (lettersN / n < 150) return true;
      return visible > 0 && lettersN / visible < 0.35; // mostly symbols: fonts without a Unicode map
    } catch (e) {
      return true;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 12. Parse pipeline
  // ═══════════════════════════════════════════════════════════════════════

  function emptyCV() {
    return {
      name: '', title: '', email: '', phone: '', location: '', linkedin: '', website: '',
      dateOfBirth: '', nationality: '', workPermit: '', availability: '', summary: '',
      experience: [], education: [], skills: [], languages: [], sections: [], photo: '', lang: 'en',
    };
  }

  const PERSONAL_FIELDS = new Set(['dateOfBirth', 'nationality', 'workPermit', 'availability']);
  const OPEN_PERIOD_RX = new RegExp('(?:^|[^\\p{L}])' + PRESENT + '|–$|^(?:since|seit|desde|depuis|dal|sinds|vanaf|from|ab)\\s', 'iu');

  /** Contact lines of the header or a "Personal details" block. Returns prose lines (a headless summary). */
  function processContactBlock(lines, cv, ctx, personal) {
    const leftovers = [];
    for (const L of mergeFieldLines(lines)) {
      const rest = takeContacts(L.text, cv, ctx);
      if (rest) leftovers.push(rest);
    }
    const prose = [];
    for (const t of leftovers) {
      if (!cv.name) {
        const n = nameFromLine(t);
        if (n) { cv.name = n.name; if (n.rest && !cv.title && isTitleLike(n.rest)) cv.title = n.rest; continue; }
      }
      const lab = parseLabelled(t);
      if (lab && !lab.field && lab.value) { ctx.personal.push(collapse(lab.label + ': ' + lab.value)); continue; }
      if (personal) {
        if (!cv.location && (isStreet(t) || looksLikeLocation(t))) { cv.location = t; continue; }
        if (!cv.title && cv.name && titleScore(t) > 0 && isTitleLike(t)) { cv.title = t; continue; }
        ctx.personal.push(t);
        continue;
      }
      if (!cv.location && looksLikeLocation(t)) { cv.location = stripEdges(t); continue; }
      if (!cv.title && cv.name && isTitleLike(t) && !isProse(t)) { cv.title = stripEdges(t); continue; }
      if (!cv.location && cv.title && isPlaceLike(t) && wordList(t).length <= 4 && titleScore(t) === 0) { cv.location = t; continue; }
      if (isProse(t)) { prose.push(t); continue; }
      if (!cv.title && !cv.name && titleScore(t) > 0 && isTitleLike(t)) { cv.title = stripEdges(t); continue; }
      ctx.unplaced.push(t);
    }
    return prose;
  }

  function parseCore(text, report) {
    const cv = emptyCV();
    const ctx = { firstName: '', lastName: '', personal: [], personalTitle: '', unplaced: [], phoneLabelled: false };
    const clean = cleanText(text);
    const formulas = { salutation: false, closing: false };
    const lines = prepareLines(clean, formulas);
    if (!lines.length) return cv;
    const blocks = segment(lines);
    const lang = detectLang(clean);
    // A letter formula at the top and a closing formula, but no section headings: a cover letter, not a CV (R-15).
    if (report && formulas.salutation && formulas.closing && !blocks.some((b) => b.key !== 'header' && b.title)) {
      report.notes.push('This looks like a cover letter rather than a CV.');
      report.kind = 'letter';
    }

    // 1. Contact and personal details
    const headerProse = processContactBlock(blocks[0].lines, cv, ctx, false);
    for (const b of blocks) {
      if (b.key !== 'personal') continue;
      const before = ctx.personal.length;
      processContactBlock(b.lines, cv, ctx, true);
      if (ctx.personal.length > before && !ctx.personalTitle) ctx.personalTitle = b.title;
    }
    // Labelled personal details elsewhere ("Notice period: 1 month" under "Additional information").
    for (const b of blocks) {
      if (!PROSE_KEYS.has(b.key) || b.key === 'references') continue;
      b.lines = b.lines.filter((L) => {
        const lab = parseLabelled(stripBullet(L.text));
        if (lab && PERSONAL_FIELDS.has(lab.field) && lab.value && lab.value.length <= 120) return !assignField(cv, ctx, lab.field, lab.value);
        return true;
      });
    }
    if (ctx.firstName && cv.name && cv.name.indexOf(ctx.firstName) === -1) cv.name = ctx.firstName + ' ' + cv.name;
    else if (!cv.name && (ctx.firstName || ctx.lastName)) cv.name = collapse(ctx.firstName + ' ' + ctx.lastName);
    if (!cv.name) {
      // Sidebar layouts: the name can end up below a "Contact" or "Profile" heading.
      outer: for (const b of blocks) {
        if (!(b.key === 'personal' || b.key === 'summary' || b.key === 'other' || b.key === 'header')) continue;
        for (const L of b.lines.slice(0, 12)) {
          if (isNameLike(L.text)) { cv.name = fixCase(L.text.trim()); b.lines = b.lines.filter((x) => x !== L); break outer; }
        }
      }
    }
    if (!cv.email) {
      for (const b of blocks) {
        if (b.key === 'references') continue;
        const hit = b.lines.map((L) => findEmail(deobfuscateEmail(L.text))).find(Boolean);
        if (hit) { cv.email = hit.value; break; }
      }
    }

    // 2. Profile
    const sumLines = [];
    for (const b of blocks) if (b.key === 'summary') for (const L of b.lines) sumLines.push(stripBullet(L.text));
    cv.summary = collapse((sumLines.length ? sumLines : headerProse).join(' '));

    // 3. Experience
    for (const b of blocks) {
      if (b.key !== 'experience') continue;
      for (const e of groupEntries(b.lines, 'experience')) {
        const x = mapExperience(e);
        if (!x.title && !x.company && !x.bullets.length) continue;
        const last = cv.experience[cv.experience.length - 1];
        if (!e.period && !e.body.length && e.head.length === 1 && isProse(e.head[0]) && last) { last.bullets.push(collapse(e.head[0])); continue; }
        cv.experience.push(x);
      }
    }

    // 4. Education, courses and certifications
    for (const b of blocks) if (b.key === 'education') for (const e of groupEntries(b.lines, 'education')) cv.education.push(...mapEducation(e));

    // 5. Skills and languages (deduplicated, case-insensitive)
    const seen = new Set();
    for (const b of blocks) {
      if (b.key !== 'skills') continue;
      for (const L of b.lines) for (const s of skillItems(L.text)) {
        if (seen.has('s:' + lc(s))) continue;
        seen.add('s:' + lc(s));
        cv.skills.push(s);
      }
    }
    for (const b of blocks) {
      if (b.key !== 'languages') continue;
      const langLines = b.lines.filter((L) => {
        const t = stripBullet(L.text).trim();
        if (mentionsLanguage(t) || LEVEL_RX.test(t) || !looksLikeLocation(t)) return true;
        if (!cv.location) cv.location = stripEdges(t);   // sidebar spill-over: "Birmingham, England, United Kingdom"
        return false;
      });
      for (const s of languageItems(langLines)) {
        // Sidebar text can leave the name and headline under the last sidebar heading ("Languages").
        if (!mentionsLanguage(s) && !LEVEL_RX.test(s)) {
          if (!cv.name && isNameLike(s)) { cv.name = fixCase(s); continue; }
          if (!cv.title && titleScore(s) > 0 && isTitleLike(s)) { cv.title = s; continue; }
          if (isProse(s) || wordList(s).length > 4 || isCountry(s) || (cv.name && s === cv.name)) continue; // not a language
        }
        if (seen.has('l:' + lc(s))) continue;
        seen.add('l:' + lc(s));
        cv.languages.push(s);
      }
    }

    // 6. Extra sections, in the CV's own words
    const byTitle = new Map();
    for (const b of blocks) {
      if (!EXTRA_KEYS.has(b.key)) continue;
      const items = sectionItems(b.lines);
      const title = b.title;
      if (!items.length || !title) continue;
      const k = lc(title);
      if (byTitle.has(k)) byTitle.get(k).items.push(...items);
      else { const s = { title, items }; byTitle.set(k, s); cv.sections.push(s); }
    }
    if (ctx.personal.length) cv.sections.push({ title: ctx.personalTitle || PERSONAL_TITLE[lang] || PERSONAL_TITLE.en, items: ctx.personal });

    // 7. Job titles and the headline typed in capitals are title-cased ("SENIOR ACCOUNTANT" → "Senior Accountant").
    for (const x of cv.experience) x.title = titleCaseCaps(x.title);
    cv.title = titleCaseCaps(cv.title);

    // 8. Headline fallback: the current role
    if (!cv.title) {
      const current = cv.experience.find((x) => x.title && OPEN_PERIOD_RX.test(x.period));
      if (current) cv.title = current.title;
    }
    cv.lang = lang;
    return cv;
  }

  /** Coerce to the canonical shape with the same caps as the server, recording anything that had to be cut. */
  function shapeCV(o, report) {
    const note = (msg) => { report.truncated = true; if (report.notes.indexOf(msg) === -1) report.notes.push(msg); };
    const str = (v, max, what) => {
      const s = collapse(typeof v === 'string' ? v : v == null ? '' : String(v));
      if (s.length <= max) return s;
      note(what + ' was shortened to ' + max + ' characters.');
      return s.slice(0, max - 1).trimEnd() + '…';
    };
    const list = (arr, maxItems, maxLen, what) => {
      const a = (Array.isArray(arr) ? arr : []).map((x) => str(x, maxLen, what)).filter(Boolean);
      if (a.length > maxItems) note('Only the first ' + maxItems + ' ' + what + ' were kept.');
      return a.slice(0, maxItems);
    };
    const L = LIMITS;
    const exp = (o.experience || []).map((e) => ({
      title: str(e.title, L.expField, 'A job title'), company: str(e.company, L.expField, 'A company name'),
      location: str(e.location, L.location, 'A job location'), period: str(e.period, L.period, 'A date range'),
      bullets: list(e.bullets, L.bullets, L.bullet, 'bullet points of a role'),
    })).filter((e) => e.title || e.company || e.bullets.length);
    if (exp.length > L.experience) note('Only the first ' + L.experience + ' roles were kept.');
    const edu = (o.education || []).map((e) => ({
      degree: str(e.degree, L.eduField, 'A degree'), institution: str(e.institution || e.school, L.eduField, 'An institution'),
      period: str(e.period, L.period, 'A date range'), detail: str(e.detail, L.detail, 'An education detail'),
    })).filter((e) => e.degree || e.institution);
    if (edu.length > L.education) note('Only the first ' + L.education + ' education entries were kept.');
    const secs = (o.sections || []).map((s) => ({
      title: str(s.title, L.sectionTitle, 'A section title'), items: list(s.items, L.sectionItems, L.sectionItem, 'items of a section'),
    })).filter((s) => s.title && s.items.length);
    if (secs.length > L.sections) note('Only the first ' + L.sections + ' extra sections were kept.');
    return {
      name: str(o.name, L.name, 'The name'), title: str(o.title, L.title, 'The headline'), email: str(o.email, L.email, 'The e-mail'),
      phone: str(o.phone, L.phone, 'The phone number'), location: str(o.location, L.location, 'The location'),
      linkedin: str(o.linkedin, L.linkedin, 'The LinkedIn URL'), website: str(o.website, L.website, 'The website'),
      dateOfBirth: str(o.dateOfBirth, L.dateOfBirth, 'The date of birth'), nationality: str(o.nationality, L.nationality, 'The nationality'),
      workPermit: str(o.workPermit, L.workPermit, 'The work permit'), availability: str(o.availability, L.availability, 'The availability'),
      summary: str(o.summary, L.summary, 'The profile'),
      experience: exp.slice(0, L.experience), education: edu.slice(0, L.education),
      skills: list(o.skills, L.skills, L.skill, 'skills'), languages: list(o.languages, L.languages, L.language, 'languages'),
      sections: secs.slice(0, L.sections), photo: '', lang: LANGS.indexOf(o.lang) !== -1 ? o.lang : 'en',
    };
  }

  /** Pass through CV.normalize (cv-core.js) when it is loaded; keep our own shape if it is missing or fails. */
  function finish(cv) {
    try {
      const core = root && root.CV;
      if (core && typeof core.normalize === 'function') {
        const n = core.normalize(cv);
        if (n && typeof n === 'object' && Array.isArray(n.experience)) return n;
      }
    } catch (e) { /* fall through */ }
    return cv;
  }

  /**
   * Parse and report: { cv, truncated, notes[], kind }. Never throws.
   * `truncated` = something had to be cut (each cut is described in `notes`, JS-16).
   * `kind` = 'cv', or 'letter' when the text looks like a cover letter (a note says so too), so the app can warn the user.
   */
  function parseWithReport(input) {
    const report = { truncated: false, notes: [], kind: 'cv' };
    let cv;
    try {
      let text = toText(input);
      if (text.length > LIMITS.input) {
        text = text.slice(0, LIMITS.input);
        report.truncated = true;
        report.notes.push('Only the first ' + LIMITS.input.toLocaleString('en-GB') + ' characters of the file were read.');
      }
      cv = shapeCV(parseCore(text, report), report);
    } catch (e) {
      cv = emptyCV();
    }
    return { cv: finish(cv), truncated: report.truncated, notes: report.notes, kind: report.kind };
  }

  /** Heuristic CV parser: text → canonical CV object. Never throws; returns an empty-ish CV for garbage. */
  function parse(input) {
    try { return parseWithReport(input).cv; } catch (e) { return emptyCV(); }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 13. PDF text extraction (pdf.js) with line and column reconstruction
  // ═══════════════════════════════════════════════════════════════════════

  /** Join the text items of one visual line, inserting spaces (and tabs for wide gaps) from their positions. */
  function joinItems(items) {
    let s = '';
    for (let j = 0; j < items.length; j++) {
      const it = items[j];
      if (j === 0) { s = it.str; continue; }
      const prev = items[j - 1];
      const gap = it.x - (prev.x + prev.w);
      const space = Math.max(prev.h, it.h) * 0.25;
      if (gap > space * 6) s += '\t';
      else if (gap > space * 0.35 && !/\s$/.test(s) && !/^\s/.test(it.str)) s += ' ';
      // gap ≈ 0: the next glyph run continues the word (ligatures, kerning splits)
      s += it.str;
    }
    return s.replace(/ {2,}/g, ' ').trim();
  }

  /** Share of `xs` that sits on one of the `k` most common start positions (±tol). */
  function alignedShare(xs, tol, k) {
    if (!xs.length) return 0;
    const left = xs.slice().sort((a, b) => a - b);
    let covered = 0;
    for (let round = 0; round < k && left.length; round++) {
      let bestI = 0, bestN = 0;
      for (let i = 0; i < left.length; i++) {
        let n = 0;
        for (let j = 0; j < left.length; j++) if (Math.abs(left[j] - left[i]) <= tol) n++;
        if (n > bestN) { bestN = n; bestI = i; }
      }
      const c = left[bestI];
      covered += bestN;
      for (let j = left.length - 1; j >= 0; j--) if (Math.abs(left[j] - c) <= tol) left.splice(j, 1);
    }
    return covered / xs.length;
  }

  /**
   * Find the vertical gutter of a two-column page: the widest low-coverage band in the middle 15–85 % of the page,
   * with real, left-aligned text on both sides (not just right-aligned dates). Returns the x boundary or null.
   */
  function findGutter(lines, W) {
    const n = lines.length;
    if (n < 6 || !(W > 0)) return null;
    const BINS = 120, bw = W / BINS;
    const cover = new Array(BINS).fill(0);
    for (const ln of lines) {
      const seen = new Uint8Array(BINS);
      for (const it of ln.items) {
        const a = Math.max(0, Math.min(BINS - 1, Math.floor(it.x / bw)));
        const b = Math.max(0, Math.min(BINS - 1, Math.floor((it.x + it.w) / bw)));
        for (let k = a; k <= b; k++) seen[k] = 1;
      }
      for (let k = 0; k < BINS; k++) cover[k] += seen[k];
    }
    const maxCover = Math.max(1, Math.floor(n * 0.12));
    const lo = Math.floor(BINS * 0.15), hi = Math.ceil(BINS * 0.85);
    // Candidate gutters = runs of low coverage. The ragged right margin of long lines is a low run too,
    // so every run is checked (widest first) and the first one with real columns on both sides wins.
    const runs = [];
    let start = -1;
    for (let k = lo; k <= hi; k++) {
      const low = k < hi && cover[k] <= maxCover;
      if (low && start < 0) start = k;
      if (!low && start >= 0) { if ((k - start) * bw >= W * 0.025) runs.push({ start, len: k - start }); start = -1; }
    }
    runs.sort((a, b) => b.len - a.len);
    for (const run of runs) {
      const boundary = (run.start + run.len / 2) * bw;
      let leftN = 0, rightN = 0, dateRight = 0, both = 0, dateLeft = 0;
      const rightStarts = [];
      for (const ln of lines) {
        const L = ln.items.filter((it) => it.x + it.w / 2 < boundary);
        const R = ln.items.filter((it) => it.x + it.w / 2 >= boundary);
        if (L.length) leftN++;
        if (L.length && R.length) {
          both++;
          const ls = L.map((it) => it.str).join(' ').trim();
          if (isPeriodOnly(ls) || /^[\d\s./\-–]+$/.test(ls)) dateLeft++;
        }
        if (R.length) {
          rightN++;
          const s = R.map((it) => it.str).join(' ').trim();
          if (isPeriodOnly(s) || /^[\d\s./\-–]+$/.test(s)) dateRight++;
          rightStarts.push(Math.min.apply(null, R.map((it) => it.x)));
        }
      }
      if (leftN < 3 || rightN < 3 || dateRight / rightN > 0.5) continue; // right-aligned dates: one column
      if (both && dateLeft / both >= 0.3) continue;                       // a date column on the left: a tabular CV (R-23)
      if (alignedShare(rightStarts, 3, 2) < 0.5) continue;                 // a real column is left-aligned
      return boundary;
    }
    return null;
  }

  /** Lines → text, adding a blank line where the vertical gap is clearly larger than the line pitch. */
  function linesToText(rows) {
    const out = [];
    let prev = null;
    for (const r of rows) {
      if (prev && r.y - prev.y > Math.max(prev.h, r.h) * 1.9) out.push('');
      out.push(r.text);
      prev = r;
    }
    return out;
  }

  /**
   * Rebuild the reading order of one page from pdf.js text items.
   * Single column: lines top to bottom. Two columns: full-width rows (name, a full-width profile) stay in place;
   * between them each band is emitted column by column (the column holding the largest type first, else left).
   */
  function reconstructPage(rawItems, viewport, keepRotated) {
    const W = (viewport && viewport.width) || 595, H = (viewport && viewport.height) || 842;
    const T = viewport && Array.isArray(viewport.transform) && viewport.transform.length === 6 ? viewport.transform : null;
    const scale = T ? Math.hypot(T[0], T[1]) || 1 : 1;
    const items = [];
    let skipped = 0;
    for (const it of rawItems || []) {
      if (!it || typeof it.str !== 'string' || !Array.isArray(it.transform) || !it.str.trim()) continue;
      const m = it.transform;
      // Baseline direction on screen: skip text rotated by more than ~15° or upside down (R-22).
      const dx = T ? T[0] * m[0] + T[2] * m[1] : m[0];
      const dy = T ? T[1] * m[0] + T[3] * m[1] : -m[1];
      if (!keepRotated && (!(dx > 0) || Math.abs(dy) > dx * 0.27)) { skipped++; continue; }
      const x = T ? T[0] * m[4] + T[2] * m[5] + T[4] : m[4];
      const y = T ? T[1] * m[4] + T[3] * m[5] + T[5] : H - m[5];
      const h = (Math.hypot(m[2], m[3]) || Math.abs(m[3]) || it.height || 10) * scale;
      const w = (it.width > 0 ? it.width : it.str.length * h * 0.5 / scale) * scale;
      if (!isFinite(x) || !isFinite(y)) continue;
      items.push({ str: it.str, x, y, h, w });
    }
    if (!items.length) return skipped && !keepRotated ? reconstructPage(rawItems, viewport, true) : ''; // all text rotated: keep it

    // 1. Cluster into visual lines (tolerance relative to the font size; bold + regular on one line stay together).
    items.sort((p, q) => p.y - q.y || p.x - q.x);
    const lines = [];
    let cur = null;
    for (const it of items) {
      if (cur && Math.abs(it.y - cur.y) <= Math.max(Math.min(cur.h, it.h) * 0.55, 2)) {
        cur.items.push(it);
        cur.y = (cur.y * (cur.items.length - 1) + it.y) / cur.items.length;
        cur.h = Math.max(cur.h, it.h);
      } else {
        cur = { items: [it], y: it.y, h: it.h };
        lines.push(cur);
      }
    }
    lines.forEach((ln) => ln.items.sort((p, q) => p.x - q.x));

    // 2. Columns?
    const gutter = findGutter(lines, W);
    if (gutter == null) return linesToText(lines.map((ln) => ({ text: joinItems(ln.items), y: ln.y, h: ln.h }))).join('\n');

    const rows = lines.map((ln) => {
      const L = ln.items.filter((it) => it.x + it.w / 2 < gutter);
      const R = ln.items.filter((it) => it.x + it.w / 2 >= gutter);
      const spans = ln.items.some((it) => it.x < gutter - 1 && it.x + it.w > gutter + 1);
      const lastL = L[L.length - 1];
      const continuous = lastL && R.length && R[0].x - (lastL.x + lastL.w) < Math.max(lastL.h, R[0].h) * 0.8;
      if (spans || continuous) return { full: joinItems(ln.items), y: ln.y, h: ln.h };
      return {
        left: L.length ? { text: joinItems(L), y: ln.y, h: Math.max.apply(null, L.map((i) => i.h)) } : null,
        right: R.length ? { text: joinItems(R), y: ln.y, h: Math.max.apply(null, R.map((i) => i.h)) } : null,
        y: ln.y, h: ln.h,
      };
    });
    const hs = items.map((i) => i.h).sort((a, b) => a - b);
    const medianH = hs[Math.floor(hs.length / 2)];
    let first = -1, last = -1;
    rows.forEach((r, i) => { if (r.right) { if (first < 0) first = i; last = i; } });

    const out = [];
    let bandL = [], bandR = [];
    const flush = () => {
      if (!bandL.length && !bandR.length) return;
      const maxL = Math.max(0, ...bandL.map((r) => r.h)), maxR = Math.max(0, ...bandR.map((r) => r.h));
      const rightFirst = maxR > maxL && maxR >= medianH * 1.25;
      const a = linesToText(rightFirst ? bandR : bandL), b = linesToText(rightFirst ? bandL : bandR);
      out.push(...a, '', ...b, '');
      bandL = []; bandR = [];
    };
    rows.forEach((r, i) => {
      const inside = i >= first && i <= last;
      if (r.full || !inside) {
        flush();
        out.push(r.full || (r.left && r.left.text) || (r.right && r.right.text));
        return;
      }
      if (r.left) bandL.push(r.left);
      if (r.right) bandR.push(r.right);
    });
    flush();
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function toBytes(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    throw new Error('Expected the file contents as an ArrayBuffer.');
  }
  function toArrayBuffer(data) {
    if (data instanceof ArrayBuffer) return data;
    if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    throw new Error('Expected the file contents as an ArrayBuffer.');
  }

  function pdfError(e) {
    const name = (e && e.name) || '';
    const err = new Error(
      name === 'PasswordException' ? 'This PDF is password-protected. Please remove the password and upload it again.'
        : name === 'InvalidPDFException' ? "This file doesn't look like a valid PDF. Please export it again and upload it."
          : "We couldn't read this PDF. Please export it again, or upload a Word .docx file instead.");
    err.cause = e;
    return err;
  }

  /**
   * Extract the text of a PDF with pdf.js, page by page, in reading order.
   * @param pdfjsLib  the pdf.js library object (window.pdfjsLib), loaded by the caller
   * @param data      ArrayBuffer / typed array with the file (copied: pdf.js may transfer the buffer it gets)
   * @param options   { maxPages=30, cMapUrl, cMapPacked, standardFontDataUrl, onProgress(page, total) } — URLs only if you pass them
   * @returns Promise<{ text, pages, totalPages, truncated, pageTexts, failedPages }>
   *          A page that cannot be read is skipped (its number is listed in `failedPages`, its text is '');
   *          the promise rejects only when no page could be read, or for a password-protected file.
   *          Rotated text (watermarks, vertical margin labels) is left out unless a page has nothing else.
   */
  async function pdfToText(pdfjsLib, data, options) {
    const opts = options || {};
    if (!pdfjsLib || typeof pdfjsLib.getDocument !== 'function') throw new Error('The PDF reader is not loaded yet.');
    const params = { data: toBytes(data), isEvalSupported: false };
    if (opts.cMapUrl) { params.cMapUrl = opts.cMapUrl; params.cMapPacked = opts.cMapPacked !== false; }
    if (opts.standardFontDataUrl) params.standardFontDataUrl = opts.standardFontDataUrl;
    const task = pdfjsLib.getDocument(params);
    let pdf;
    try { pdf = await (task && task.promise ? task.promise : task); } catch (e) { throw pdfError(e); }
    const total = Math.max(0, pdf.numPages | 0);
    const maxPages = Math.max(1, Math.min(100, opts.maxPages | 0 || 30));
    const n = Math.min(total, maxPages);
    const pageTexts = [], failed = [];
    try {
      for (let p = 1; p <= n; p++) {
        let page = null;
        try {
          page = await pdf.getPage(p);
          const viewport = page.getViewport({ scale: 1 });
          const content = await page.getTextContent();
          pageTexts.push(reconstructPage(content && content.items, viewport));
        } catch (e) {
          if (e && e.name === 'PasswordException') throw e;
          failed.push(p);
          pageTexts.push('');
        }
        if (page && typeof page.cleanup === 'function') { try { page.cleanup(); } catch (e) { /* ignore */ } }
        if (typeof opts.onProgress === 'function') { try { opts.onProgress(p, n); } catch (e) { /* ignore */ } }
      }
    } catch (e) {
      throw pdfError(e);
    } finally {
      try { if (typeof pdf.destroy === 'function') pdf.destroy(); else if (task && typeof task.destroy === 'function') task.destroy(); } catch (e) { /* ignore */ }
    }
    if (n > 0 && failed.length === n) throw pdfError(new Error('No page could be read'));
    let text = pageTexts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
    try { text = text.normalize('NFC'); } catch (e) { /* ignore */ }
    return { text, pages: n, totalPages: total, truncated: total > n, pageTexts, failedPages: failed };
  }

  /**
   * Extract the raw text of a .docx with mammoth (paragraph structure kept, one paragraph per line).
   * @returns Promise<{ text, messages }>
   */
  async function docxToText(mammoth, data) {
    if (!mammoth || typeof mammoth.extractRawText !== 'function') throw new Error('The Word reader is not loaded yet.');
    let res;
    try {
      res = await mammoth.extractRawText({ arrayBuffer: toArrayBuffer(data) });
    } catch (e) {
      const err = new Error("We couldn't read this Word file. Please save it as .docx or PDF and try again.");
      err.cause = e;
      throw err;
    }
    // mammoth ends every paragraph with "\n\n"; an empty paragraph adds another pair → keep those as blank lines.
    const text = toText(res && res.value).replace(/\r\n?/g, '\n').replace(/\n\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text, messages: (res && res.messages) || [] };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Export
  // ═══════════════════════════════════════════════════════════════════════

  const api = Object.freeze({
    version: '2.1.0',
    pdfToText, docxToText, parse, parseWithReport, detectLang, looksScanned,
    LIMITS,
    // Exposed for the unit tests in /_dev/test — not part of the public contract.
    _internals: { findPeriod, prepareLines, deinterleave, reconstructPage, matchHeading, cleanText, isNameLike, findPhones, findEmail, isDateLike },
  });
  root.CVParse = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
