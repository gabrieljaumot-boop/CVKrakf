/*!
 * YourCVy — coach.js
 * The AI CV coach chat (SPEC §4.4). One instance, mounted by app.js:
 *   Coach.mount(el)        render into el; call again to move it. An element with
 *                          [data-coach-inline] gets the inline panel (workspace AI tab);
 *                          any other element (#coachLauncher) gets the floating launcher.
 *   Coach.setContext({cv, layoutName, paletteName, isDemo})
 *   Coach.open() / Coach.close()
 *   Coach.reset()          forget the conversation (the CV was removed from the tab)
 *   Coach.suggest(prompt)  one-off request for app.js "Improve with AI" (not shown in the chat)
 *
 * Server: POST /.netlify/functions/chat {task:'chat', messages, cvContext, layout, palette}
 *   → {reply, truncated} or {error, message} with 4xx/5xx.
 * - cvContext is plain text WITHOUT email, phone, date of birth (or links and photo).
 * - History: at most 24 turns, always starting with a user turn (JS-13).
 * - Replies are rendered escape-first (SEC-05): HTML is escaped, then **bold**,
 *   "- " lists, numbered lists and line breaks are formatted.
 * - When the AI fails we say so plainly and offer a short general tip — never pretend.
 *
 * Classic script, no dependencies (uses window.CV only for layout names if present).
 */
(function () {
  'use strict';
  if (window.Coach) return;

  var doc = document;
  var API = '/.netlify/functions/chat';
  var MAX_TURNS = 24;
  var MAX_INPUT = 10000;
  var MAX_CONTEXT = 16000;
  var TIMEOUT = 55000;
  var PILL_KEY = 'yourcvy:coach-pill';

  var DISCLOSURE = 'You’re chatting with an AI (Claude by Anthropic), not a person. It can make mistakes — check before you use its suggestions.';

  var CHIPS = [
    { label: 'Improve my summary', tip: 'summary', prompt: 'Please improve the profile summary at the top of my CV. Keep it truthful, and use placeholders like [X] for anything you would need to know.' },
    { label: 'Stronger bullet points', tip: 'bullets', prompt: 'Rewrite the bullet points of my most recent role so they are achievement-led. Use placeholders like [X%] where a number is missing.' },
    { label: 'Tailor my CV to a job ad', tip: 'job', prefill: 'Please tailor my CV to this job ad:\n\n' },
    { label: 'Which layout suits me?', tip: 'layout', prompt: 'Which YourCVy layout would suit my CV and the jobs I am applying for, and why?' },
    { label: 'Write a cover letter opening', tip: 'letter', prompt: 'Write an opening paragraph for a cover letter based on my CV.' },
  ];

  function layoutTip() {
    var names = [];
    try {
      names = (window.CV && window.CV.LAYOUTS || []).filter(function (l) { return l.atsTier === 1; }).map(function (l) { return l.name; });
    } catch (e) { names = []; }
    var list = names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1] : names[0] || 'Centred Header';
    return 'For online job portals, single-column layouts such as ' + list + ' are the safest choice. Sidebar and design-led layouts work best when you send your CV to a person.';
  }

  var TIPS = {
    summary: 'Keep your profile to 3–5 lines: who you are professionally, your strongest skills and the kind of role you want next. Leave out clichés like “hard-working team player”.',
    bullets: 'Start each bullet with an action verb (led, built, cut, launched), say what you did and add the result. Use a placeholder such as [X%] until you have the real number.',
    job: 'Pick out the key skills and requirements in the ad, then make sure the ones you genuinely have appear in your profile and your most recent role, in the ad’s own words.',
    layout: null, // built on demand from CV.LAYOUTS
    letter: 'Open with the role you’re applying for and one specific reason you’re a strong fit, ideally a result from your CV that matches the job ad.',
    general: 'Put your most recent role first, keep your CV to about two pages, and make each bullet show a result, not just a duty.',
  };

  function tipFor(key, text) {
    var k = key;
    if (!k) {
      var t = String(text || '').toLowerCase();
      k = /cover letter|anschreiben|lettre de motivation|carta de presentaci/.test(t) ? 'letter'
        : /job ad|advert|vacanc|tailor|job description|posting/.test(t) ? 'job'
          : /layout|template|design|colour|color/.test(t) ? 'layout'
            : /summary|profile|personal statement/.test(t) ? 'summary'
              : /bullet|achievement|responsibilit|accomplish/.test(t) ? 'bullets' : 'general';
    }
    return k === 'layout' ? layoutTip() : TIPS[k] || TIPS.general;
  }

  /* ---- Utilities ---- */

  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }

  function icon(paths) {
    return '<svg class="icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths + '</svg>';
  }
  var I = {
    spark: '<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0l1.58 6.14a2 2 0 0 0 1.44 1.44l6.14 1.58a.5.5 0 0 1 0 .96l-6.14 1.58a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    send: '<path d="M14.54 21.69a.5.5 0 0 0 .94-.03l6.5-19a.5.5 0 0 0-.64-.64l-19 6.5a.5.5 0 0 0-.02.94l7.93 3.18a2 2 0 0 1 1.11 1.11z"/><path d="m21.85 2.15-10.94 10.94"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    retry: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
  };

  function storeGet(k) { try { return window.sessionStorage.getItem(k); } catch (e) { return null; } }
  function storeSet(k, v) { try { window.sessionStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  function reducedMotion() { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }

  /* ---- Escape-first reply formatting (SEC-05) ---- */

  function inline(s) {
    return esc(s)
      .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`\n]+)`/g, '<code>$1</code>');
  }

  /** Model text → safe HTML: paragraphs, line breaks, **bold**, "- " and "1." lists. */
  function formatReply(text) {
    var lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    var html = '', list = null, para = [];
    function flushPara() { if (para.length) { html += '<p>' + para.join('<br>') + '</p>'; para = []; } }
    function closeList() { if (list) { html += '</' + list + '>'; list = null; } }
    lines.forEach(function (raw) {
      var line = raw.replace(/\s+$/, '');
      var m;
      if (!line.trim()) { flushPara(); closeList(); return; }
      if ((m = /^\s*[-*•]\s+(.*)$/.exec(line))) {
        flushPara();
        if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; }
        html += '<li>' + inline(m[1]) + '</li>';
        return;
      }
      if ((m = /^\s*(\d{1,3})[.)]\s+(.*)$/.exec(line))) {
        flushPara();
        if (list !== 'ol') {
          closeList();
          var start = parseInt(m[1], 10);
          html += start > 1 ? '<ol start="' + start + '">' : '<ol>';
          list = 'ol';
        }
        html += '<li>' + inline(m[2]) + '</li>';
        return;
      }
      closeList();
      var h = /^\s*#{1,6}\s+(.*)$/.exec(line);
      para.push(h ? '<strong>' + inline(h[1]) + '</strong>' : inline(line));
    });
    flushPara();
    closeList();
    return html;
  }

  /* ---- CV context: plain text, no email / phone / date of birth (data minimisation) ---- */

  function buildContext(cv, isDemo) {
    if (!cv || typeof cv !== 'object') return '';
    var out = [];
    function s(v) { return typeof v === 'string' ? v.trim() : ''; }
    if (isDemo) out.push('Note: this is YourCVy’s built-in sample CV for a fictional person, not the user’s own CV.');
    if (s(cv.name)) out.push('Name: ' + s(cv.name));
    if (s(cv.title)) out.push('Headline: ' + s(cv.title));
    if (s(cv.location)) out.push('Location: ' + s(cv.location));
    if (s(cv.nationality)) out.push('Nationality: ' + s(cv.nationality));
    if (s(cv.workPermit)) out.push('Work permit: ' + s(cv.workPermit));
    if (s(cv.availability)) out.push('Availability: ' + s(cv.availability));
    if (s(cv.summary)) out.push('', 'Profile:', s(cv.summary));
    var exp = Array.isArray(cv.experience) ? cv.experience : [];
    if (exp.length) {
      out.push('', 'Experience:');
      exp.forEach(function (e) {
        if (!e) return;
        var head = [s(e.title), s(e.company), s(e.location)].filter(Boolean).join(', ');
        out.push('- ' + (head || 'Role') + (s(e.period) ? ' (' + s(e.period) + ')' : ''));
        (Array.isArray(e.bullets) ? e.bullets : []).forEach(function (b) { if (s(b)) out.push('  • ' + s(b)); });
      });
    }
    var edu = Array.isArray(cv.education) ? cv.education : [];
    if (edu.length) {
      out.push('', 'Education and certifications:');
      edu.forEach(function (e) {
        if (!e) return;
        var head = [s(e.degree), s(e.institution)].filter(Boolean).join(', ');
        out.push('- ' + (head || 'Entry') + (s(e.period) ? ' (' + s(e.period) + ')' : '') + (s(e.detail) ? ' — ' + s(e.detail) : ''));
      });
    }
    var skills = (Array.isArray(cv.skills) ? cv.skills : []).map(s).filter(Boolean);
    if (skills.length) out.push('', 'Skills: ' + skills.join(', '));
    var langs = (Array.isArray(cv.languages) ? cv.languages : []).map(s).filter(Boolean);
    if (langs.length) out.push('Languages: ' + langs.join(', '));
    (Array.isArray(cv.sections) ? cv.sections : []).forEach(function (sec) {
      if (!sec) return;
      var items = (Array.isArray(sec.items) ? sec.items : []).map(s).filter(Boolean);
      if (!items.length) return;
      out.push('', (s(sec.title) || 'Other') + ':');
      items.forEach(function (it) { out.push('- ' + it); });
    });
    var text = out.join('\n').trim();
    return text.length > MAX_CONTEXT ? text.slice(0, MAX_CONTEXT) : text;
  }

  /* ---- State ---- */

  var ctx = { cv: null, layoutName: '', paletteName: '', isDemo: true };
  var history = [];      // [{role:'user'|'assistant', content}]
  var busy = false;
  var mode = 'floating'; // 'floating' | 'inline'
  var isOpen = false;
  var el = {};           // DOM references
  var pillTimer = 0, pillShowTimer = 0;
  var gen = 0;           // bumped by reset(): answers to an older conversation are dropped

  function trimHistory() {
    while (history.length > MAX_TURNS || (history.length && history[0].role !== 'user')) history.shift();
  }

  /* ---- DOM ---- */

  function build() {
    if (el.root) return;
    var root = doc.createElement('div');
    root.className = 'coach';
    root.setAttribute('data-mode', 'floating');
    root.innerHTML =
      '<div class="coach__pill" hidden>' +
        '<button type="button" class="coach__pill-text">Questions? Ask the AI coach</button>' +
        '<button type="button" class="coach__pill-x" aria-label="Hide this tip">' + icon(I.x) + '</button>' +
      '</div>' +
      '<button type="button" class="coach__fab" aria-expanded="false" aria-controls="coachPanel">' + icon(I.spark) + '<span class="coach__fab-label">AI coach</span></button>' +
      '<div class="coach__panel" id="coachPanel" role="dialog" aria-modal="false" aria-labelledby="coachTitle" hidden>' +
        '<div class="coach__head">' +
          '<span class="coach__avatar" aria-hidden="true">' + icon(I.spark) + '</span>' +
          '<div class="coach__heading"><h2 class="coach__title" id="coachTitle">AI CV coach</h2>' +
          '<p class="coach__sub">Wording, job ads, layouts and cover letters</p></div>' +
          '<button type="button" class="coach__close" aria-label="Close the AI coach">' + icon(I.x) + '</button>' +
        '</div>' +
        '<p class="coach__disclosure">' + icon(I.info) + '<span>' + esc(DISCLOSURE) + '</span></p>' +
        '<div class="coach__log" role="log" aria-live="polite" aria-label="Conversation with the AI coach" tabindex="0"></div>' +
        '<div class="coach__typing" aria-hidden="true" hidden><span class="coach__dots"><span></span><span></span><span></span></span><span class="coach__typing-text">The AI coach is writing…</span></div>' +
        '<p class="sr-only coach__status" role="status" aria-live="polite"></p>' +
        '<div class="coach__chips" role="group" aria-label="Suggested questions">' +
          CHIPS.map(function (c, i) { return '<button type="button" class="coach__chip" data-chip="' + i + '">' + esc(c.label) + '</button>'; }).join('') +
        '</div>' +
        '<form class="coach__form" novalidate>' +
          '<label class="sr-only" for="coachInput">Message the AI CV coach</label>' +
          '<textarea class="coach__input" id="coachInput" rows="1" maxlength="' + MAX_INPUT + '" placeholder="Ask about your CV…" aria-describedby="coachHint"></textarea>' +
          '<button type="submit" class="coach__send" aria-label="Send message">' + icon(I.send) + '</button>' +
        '</form>' +
        '<p class="coach__hint" id="coachHint">Enter sends, Shift+Enter adds a new line.</p>' +
      '</div>';

    el.root = root;
    el.pill = root.querySelector('.coach__pill');
    el.fab = root.querySelector('.coach__fab');
    el.panel = root.querySelector('.coach__panel');
    el.close = root.querySelector('.coach__close');
    el.log = root.querySelector('.coach__log');
    el.typing = root.querySelector('.coach__typing');
    el.status = root.querySelector('.coach__status');
    el.chips = root.querySelector('.coach__chips');
    el.form = root.querySelector('.coach__form');
    el.input = root.querySelector('.coach__input');
    el.send = root.querySelector('.coach__send');

    el.log.appendChild(welcomeNode());
    bind();
  }

  function welcomeText() {
    if (!ctx.cv) return 'Hi! I’m the YourCVy AI coach. Upload your CV and I can help you improve its wording, tailor it to a job ad or choose a layout. You can also ask me general CV questions.';
    if (ctx.isDemo) return 'Hi! I’m the YourCVy AI coach. You’re looking at the sample CV, so upload your own for personal advice. Until then, ask me anything about CVs, cover letters or our layouts.';
    return 'Hi! I’m the YourCVy AI coach and I can see your CV. I can sharpen your profile, make your bullet points stronger, tailor your CV to a job ad or suggest a layout. What would you like to work on?';
  }

  function welcomeNode() {
    var n = doc.createElement('div');
    n.className = 'coach-msg coach-msg--bot coach-msg--welcome';
    n.innerHTML = '<p class="sr-only">AI coach:</p><div class="coach-msg__body"><p class="coach-welcome__text">' + esc(welcomeText()) + '</p></div>';
    return n;
  }

  function scrollToEnd() {
    if (!el.log) return;
    el.log.scrollTop = el.log.scrollHeight;
  }

  function appendUser(text) {
    var n = doc.createElement('div');
    n.className = 'coach-msg coach-msg--user';
    n.innerHTML = '<p class="sr-only">You:</p><div class="coach-msg__body">' + formatReply(text) + '</div>';
    el.log.appendChild(n);
    scrollToEnd();
  }

  function appendBot(text, truncated) {
    var n = doc.createElement('div');
    n.className = 'coach-msg coach-msg--bot';
    n.innerHTML = '<p class="sr-only">AI coach:</p><div class="coach-msg__body">' + formatReply(text) + '</div>' +
      (truncated ? '<p class="coach-msg__note">This answer was cut short. Ask me to continue.</p>' : '') +
      '<div class="coach-msg__tools"><button type="button" class="coach-msg__copy">' + icon(I.copy) + '<span>Copy</span><span class="sr-only"> this answer</span></button></div>';
    n.querySelector('.coach-msg__copy').addEventListener('click', function (e) { copyText(plainText(text), e.currentTarget); });
    el.log.appendChild(n);
    scrollToEnd();
  }

  function appendError(kind, tipKey, retryText) {
    var n = doc.createElement('div');
    n.className = 'coach-msg coach-msg--bot coach-msg--error';
    var lead = kind === 'rate'
      ? 'You’ve sent a lot of messages in a short time. Please wait a few minutes, then try again.'
      : 'The AI is unavailable right now, so I can’t answer this one.';
    n.innerHTML = '<p class="sr-only">Notice:</p><div class="coach-msg__body"><p><strong>' + esc(lead) + '</strong></p>' +
      '<p>A general tip in the meantime: ' + esc(tipFor(tipKey, retryText)) + '</p></div>' +
      '<div class="coach-msg__tools"><button type="button" class="coach-msg__retry">' + icon(I.retry) + '<span>Try again</span></button></div>';
    n.querySelector('.coach-msg__retry').addEventListener('click', function () {
      n.querySelector('.coach-msg__retry').disabled = true;
      send(retryText, { retry: true, tip: tipKey });
    });
    el.log.appendChild(n);
    scrollToEnd();
  }

  /** What "Copy" puts on the clipboard: the reply without its markdown markers. */
  function plainText(text) {
    return String(text == null ? '' : text)
      .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/^\s*#{1,6}\s+/gm, '');
  }

  function copyText(text, btn) {
    function done(ok) {
      var label = btn.querySelector('span');
      if (!label) return;
      label.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(function () { label.textContent = 'Copy'; }, 2000);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(fallbackCopy(text)); });
    } else done(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    var ta = doc.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    el.root.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = doc.execCommand('copy'); } catch (e) { ok = false; }
    el.root.removeChild(ta);
    return ok;
  }

  function setBusy(on) {
    busy = on;
    el.send.disabled = on;
    el.typing.hidden = !on;
    el.status.textContent = on ? 'The AI coach is writing…' : '';
    el.root.classList.toggle('is-busy', on);
    if (on) scrollToEnd();
  }

  function autoGrow() {
    el.input.style.height = 'auto';
    el.input.style.height = Math.min(el.input.scrollHeight, 168) + 'px';
  }

  /* ---- Server call ---- */

  /** POST the conversation (default: the chat history). Never rejects:
   *  resolves {reply, truncated} or {error:'rate'|'down'}. */
  function request(messages) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, TIMEOUT);
    var body = {
      task: 'chat',
      messages: (messages || history).slice(-MAX_TURNS).map(function (m) { return { role: m.role, content: m.content }; }),
      cvContext: buildContext(ctx.cv, ctx.isDemo),
      layout: ctx.layoutName || '',
      palette: ctx.paletteName || '',
    };
    return fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: ctl.signal,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok && data && typeof data.reply === 'string' && data.reply.trim()) {
          return { reply: data.reply.trim(), truncated: !!data.truncated };
        }
        return { error: res.status === 429 ? 'rate' : 'down' };
      });
    }, function () {
      return { error: 'down' };
    }).finally(function () { clearTimeout(timer); });
  }

  /**
   * Send a message. opts.retry: resend after a failure (no second bubble).
   * Resolves when the answer (or the failure notice) is shown.
   */
  function send(text, opts) {
    var o = opts || {};
    var msg = String(text == null ? '' : text).trim().slice(0, MAX_INPUT);
    if (!msg || busy) return Promise.resolve(false);
    history.push({ role: 'user', content: msg });
    trimHistory();
    if (!o.retry) appendUser(msg);
    el.chips.hidden = true;
    setBusy(true);
    var myGen = gen;
    return request().then(function (res) {
      if (myGen !== gen) return false; // the conversation was cleared while waiting
      setBusy(false);
      if (res.reply) {
        history.push({ role: 'assistant', content: res.reply });
        trimHistory();
        appendBot(res.reply, res.truncated);
        return true;
      }
      // Drop the unanswered turn so the history stays user/assistant/user… (JS-13).
      if (history.length && history[history.length - 1].role === 'user') history.pop();
      appendError(res.error, o.tip, msg);
      return false;
    });
  }

  /* ---- Open / close (floating mode) ---- */

  function setOpen(on, opts) {
    var o = opts || {};
    if (mode === 'inline') {
      if (on && !o.silent) el.input.focus();
      return;
    }
    isOpen = !!on;
    el.panel.hidden = !isOpen;
    el.fab.setAttribute('aria-expanded', String(isOpen));
    el.root.classList.toggle('is-open', isOpen);
    if (isOpen) {
      hidePill(true);
      scrollToEnd();
      if (!o.silent) setTimeout(function () { el.input.focus(); }, 30);
    } else if (!o.silent && o.returnFocus) {
      el.fab.focus();
    }
  }

  /* ---- Intro pill: shown once per tab session, hides itself, has a close button.
     Not on phones: there it would cover the hero upload card (UX-11). ---- */

  function narrowScreen() {
    return !!(window.matchMedia && window.matchMedia('(max-width: 599.98px)').matches);
  }

  function schedulePill() {
    clearTimeout(pillShowTimer);
    if (storeGet(PILL_KEY) || mode !== 'floating') return;
    pillShowTimer = setTimeout(function () {
      if (mode !== 'floating' || isOpen || storeGet(PILL_KEY) || narrowScreen()) return;
      el.pill.hidden = false;
      clearTimeout(pillTimer);
      pillTimer = setTimeout(function () { hidePill(false); }, 9000);
    }, 2500);
  }

  function hidePill(remember) {
    clearTimeout(pillTimer);
    clearTimeout(pillShowTimer);
    if (el.pill) el.pill.hidden = true;
    if (remember) storeSet(PILL_KEY, '1');
  }

  /* ---- Events ---- */

  function bind() {
    el.fab.addEventListener('click', function () { setOpen(!isOpen, { returnFocus: true }); });
    el.close.addEventListener('click', function () { setOpen(false, { returnFocus: true }); });
    el.pill.querySelector('.coach__pill-text').addEventListener('click', function () { hidePill(true); setOpen(true); });
    el.pill.querySelector('.coach__pill-x').addEventListener('click', function () { hidePill(true); el.fab.focus(); });

    el.root.addEventListener('keydown', function (e) {
      if ((e.key === 'Escape' || e.key === 'Esc') && mode === 'floating' && isOpen) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false, { returnFocus: true });
      }
    });

    el.form.addEventListener('submit', function (e) {
      e.preventDefault();
      var v = el.input.value;
      if (!v.trim() || busy) return;
      el.input.value = '';
      autoGrow();
      send(v);
    });
    el.input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
        else el.form.dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });
    el.input.addEventListener('input', autoGrow);

    el.chips.addEventListener('click', function (e) {
      var b = e.target.closest('[data-chip]');
      if (!b || busy) return;
      var chip = CHIPS[Number(b.getAttribute('data-chip'))];
      if (!chip) return;
      if (chip.prefill) {
        el.input.value = chip.prefill;
        autoGrow();
        el.input.focus();
        try { el.input.setSelectionRange(el.input.value.length, el.input.value.length); } catch (err) { /* ignore */ }
        return;
      }
      send(chip.prompt, { tip: chip.tip });
      el.input.focus();
    });

    // The pill gives way as soon as the visitor starts scrolling down the page.
    window.addEventListener('scroll', function () {
      if (el.pill && !el.pill.hidden && window.pageYOffset > 600) hidePill(false);
    }, { passive: true });
  }

  /* ---- Public API ---- */

  function mount(target) {
    if (!target || target.nodeType !== 1) return;
    build();
    var inline = target.hasAttribute('data-coach-inline');
    mode = inline ? 'inline' : 'floating';
    el.root.setAttribute('data-mode', mode);
    if (el.root.parentNode !== target) target.appendChild(el.root);
    if (inline) {
      hidePill(false);
      isOpen = false;
      el.root.classList.remove('is-open');
      el.fab.hidden = true;
      el.close.hidden = true;
      el.panel.hidden = false;
      el.panel.setAttribute('role', 'region');
      el.panel.removeAttribute('aria-modal');
    } else {
      el.fab.hidden = false;
      el.close.hidden = false;
      el.panel.setAttribute('role', 'dialog');
      el.panel.setAttribute('aria-modal', 'false');
      setOpen(false, { silent: true });
      schedulePill();
    }
    scrollToEnd();
  }

  function setContext(c) {
    var o = c || {};
    ctx = {
      cv: o.cv && typeof o.cv === 'object' ? o.cv : null,
      layoutName: typeof o.layoutName === 'string' ? o.layoutName.slice(0, 60) : '',
      paletteName: typeof o.paletteName === 'string' ? o.paletteName.slice(0, 60) : '',
      isDemo: !!o.isDemo,
    };
    // Keep the greeting in step with what is loaded until the conversation starts.
    if (el.log && !history.length) {
      var w = el.log.querySelector('.coach-welcome__text');
      if (w) w.textContent = welcomeText();
    }
  }

  /** Forget the conversation (the CV it was about has been removed from the tab). */
  function reset() {
    gen++;
    history = [];
    if (!el.root) return;
    setBusy(false);
    el.log.innerHTML = '';
    el.log.appendChild(welcomeNode());
    el.chips.hidden = false;
    el.input.value = '';
    autoGrow();
  }

  /**
   * One-off request outside the conversation (app.js "Improve with AI"): same server call,
   * same CV context and data minimisation, nothing is added to the chat. Never rejects:
   * resolves {reply, truncated} or {error:'rate'|'down'}.
   */
  function suggest(prompt) {
    var msg = String(prompt == null ? '' : prompt).trim().slice(0, MAX_INPUT);
    if (!msg) return Promise.resolve({ error: 'down' });
    return request([{ role: 'user', content: msg }]).catch(function () { return { error: 'down' }; });
  }

  window.Coach = {
    mount: mount,
    setContext: setContext,
    open: function () { if (!el.root) return; setOpen(true); },
    close: function () { if (!el.root) return; setOpen(false, { returnFocus: el.root.contains(doc.activeElement) }); },
    reset: reset,
    suggest: suggest,
    /* Test hooks (dev harness only; not a public API). */
    _format: formatReply,
    _context: function () { return buildContext(ctx.cv, ctx.isDemo); },
    _history: function () { return history.map(function (m) { return { role: m.role, content: m.content }; }); },
    _send: function (t) { build(); return send(t); },
  };
})();
