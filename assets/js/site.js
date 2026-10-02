/*!
 * YourCVy — site.js
 * Small, dependency-free behaviour shared by every page. Classic script, load it with
 * `defer` (it also works without). Each feature is independent: it does nothing when its
 * elements are missing, and an error in one feature never stops the others.
 *
 *   1. Mobile navigation  (.site-header .nav-toggle ⇄ #site-nav)
 *   2. aria-current="page" on matching header/footer links
 *   3. Reveal-on-scroll   (html.js-reveal + .reveal → .is-visible[.is-revealing])
 *   4. Smooth scrolling for same-page hash links (honours prefers-reduced-motion)
 *   5. Footer year        ([data-year])
 *   6. TOC scroll-spy     (.toc a[href^="#"] → aria-current="true")
 *   7. Print fail-safes   (reveal everything, open FAQ answers while printing)
 */
(function () {
  'use strict';

  var doc = document;
  var root = doc.documentElement;

  /* Must match the header breakpoint in site.css (section 11). */
  var DESKTOP_NAV_QUERY = '(min-width: 60em)';

  var motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  function prefersReducedMotion() {
    return !!(motionQuery && motionQuery.matches);
  }

  function run(name, fn) {
    try {
      fn();
    } catch (err) {
      if (window.console && console.error) console.error('[site.js] ' + name + ' failed:', err);
    }
  }

  function onReady(fn) {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  function toArray(list) {
    return Array.prototype.slice.call(list || []);
  }

  /* '/privacy.html', '/privacy' and '/privacy/' are the same page; so are '/' and '/index.html'. */
  function normalisePath(path) {
    var p = path || '/';
    try { p = decodeURIComponent(p); } catch (e) { /* keep the raw path */ }
    p = p.replace(/\/index\.html?$/i, '/').replace(/\.html?$/i, '');
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return (p || '/').toLowerCase();
  }

  function isFocusable(el) {
    if (!el || el.disabled) return false;
    if (el.hasAttribute('tabindex')) return true;
    return /^(A|AREA)$/.test(el.tagName) ? el.hasAttribute('href')
      : /^(BUTTON|INPUT|SELECT|TEXTAREA|SUMMARY|IFRAME)$/.test(el.tagName);
  }

  /* Move focus to an in-page target without scrolling again, so keyboard and
     screen-reader users continue from where the page now shows. */
  function focusTarget(el) {
    if (!isFocusable(el)) {
      el.setAttribute('tabindex', '-1');
      el.setAttribute('data-scroll-focus', '');
      el.addEventListener('blur', function cleanUp() {
        el.removeAttribute('tabindex');
        el.removeAttribute('data-scroll-focus');
        el.removeEventListener('blur', cleanUp);
      });
    }
    try {
      el.focus({ preventScroll: true });
    } catch (e) {
      el.focus();
    }
  }

  /* ------------------------------------------------------------------------
     1. Mobile navigation
     ------------------------------------------------------------------------ */
  function initNav() {
    var header = doc.querySelector('.site-header');
    var toggle = header && header.querySelector('.nav-toggle');
    if (!toggle) return;

    var nav = doc.getElementById(toggle.getAttribute('aria-controls') || '') || header.querySelector('.site-nav');
    if (!nav) return;
    if (!nav.id) nav.id = 'site-nav';
    toggle.setAttribute('aria-controls', nav.id);
    if (!toggle.hasAttribute('aria-expanded')) toggle.setAttribute('aria-expanded', 'false');

    var desktop = window.matchMedia ? window.matchMedia(DESKTOP_NAV_QUERY) : null;

    function isOpen() {
      return toggle.getAttribute('aria-expanded') === 'true';
    }

    function open() {
      if (isOpen()) return;
      toggle.setAttribute('aria-expanded', 'true');
      header.classList.add('is-nav-open');
      doc.addEventListener('keydown', onKeydown);
      doc.addEventListener('click', onDocumentClick, true);
      // The panel sits before the toggle in the DOM, so move focus into it.
      var first = nav.querySelector('a[href], button:not([disabled])');
      if (first) {
        try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); }
      }
    }

    function close(returnFocus) {
      if (!isOpen()) return;
      toggle.setAttribute('aria-expanded', 'false');
      header.classList.remove('is-nav-open');
      doc.removeEventListener('keydown', onKeydown);
      doc.removeEventListener('click', onDocumentClick, true);
      if (returnFocus) toggle.focus();
    }

    function onKeydown(event) {
      if (event.key === 'Escape' || event.key === 'Esc') {
        var focusWasInside = header.contains(doc.activeElement);
        close(focusWasInside);
      }
    }

    // Any click outside the panel and the toggle closes it (focus is left alone).
    function onDocumentClick(event) {
      var target = event.target;
      if (nav.contains(target) || toggle.contains(target)) return;
      close(false);
    }

    toggle.addEventListener('click', function () {
      if (isOpen()) close(false);
      else open();
    });

    // Following a link (including same-page anchors) closes the panel.
    nav.addEventListener('click', function (event) {
      if (event.target.closest && event.target.closest('a[href]')) close(false);
    });

    // Tabbing out of the header closes the panel.
    header.addEventListener('focusout', function (event) {
      var next = event.relatedTarget;
      if (isOpen() && next && !header.contains(next)) close(false);
    });

    // Switching to the desktop layout resets the state.
    if (desktop) {
      var onChange = function (e) { if (e.matches) close(false); };
      if (desktop.addEventListener) desktop.addEventListener('change', onChange);
      else if (desktop.addListener) desktop.addListener(onChange);
    }
  }

  /* ------------------------------------------------------------------------
     2. aria-current="page" on the matching header/footer link (if missing)
     ------------------------------------------------------------------------ */
  function initCurrentLinks() {
    var here = normalisePath(location.pathname);
    var origin = location.origin;
    var navLinks = toArray(doc.querySelectorAll('.site-nav a[href]'));
    var links = navLinks.concat(toArray(doc.querySelectorAll('.site-footer a[href]')));
    var navHasCurrent = false;

    function pagePath(link) {
      var url;
      try { url = new URL(link.getAttribute('href'), location.href); } catch (e) { return null; }
      if (url.origin !== origin || url.hash || !/^https?:$/.test(url.protocol)) return null;
      return normalisePath(url.pathname);
    }

    links.forEach(function (link) {
      if (link.hasAttribute('aria-current')) {
        if (navLinks.indexOf(link) > -1) navHasCurrent = true;
        return;
      }
      if (pagePath(link) === here) {
        link.setAttribute('aria-current', 'page');
        if (navLinks.indexOf(link) > -1) navHasCurrent = true;
      }
    });

    // On a child page (e.g. /cv-templates/simple-cv-template/) softly mark its section.
    if (!navHasCurrent && here !== '/') {
      navLinks.forEach(function (link) {
        var p = pagePath(link);
        if (p && p !== '/' && here.indexOf(p + '/') === 0) link.classList.add('is-section-current');
      });
    }
  }

  /* ------------------------------------------------------------------------
     3. Reveal-on-scroll (progressive enhancement)
     CSS (section 14) hides `html.js-reveal .reveal:not(.is-visible)` and plays a
     one-off entrance animation while `.is-revealing` is set.
     ------------------------------------------------------------------------ */
  function initReveal() {
    var items = toArray(doc.querySelectorAll('.reveal'));
    if (!items.length || !('IntersectionObserver' in window)) return;

    // Anything already on screen (or above it) is shown straight away, before the
    // hiding class exists, so nothing the reader has seen ever flickers.
    var viewportH = window.innerHeight || root.clientHeight;
    var pending = items.filter(function (el) {
      if (el.getBoundingClientRect().top < viewportH) {
        el.classList.add('is-visible');
        return false;
      }
      return true;
    });

    root.classList.add('js-reveal');
    if (!pending.length) return;

    // Once the entrance has played, drop the animation class so no animation keeps
    // applying to the element (it would hold a stacking context and a containing
    // block for fixed-position descendants for the rest of the visit).
    function onAnimationEnd(event) {
      if (event.target !== event.currentTarget || event.animationName !== 'yc-reveal') return;
      event.currentTarget.classList.remove('is-revealing');
      event.currentTarget.removeEventListener('animationend', onAnimationEnd);
    }

    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          var el = entry.target;
          observer.unobserve(el);
          // Under reduced motion CSS shows the element without the animation.
          if (!prefersReducedMotion()) {
            el.addEventListener('animationend', onAnimationEnd);
            el.classList.add('is-revealing');
          }
          el.classList.add('is-visible');
        }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0 });

    pending.forEach(function (el) { observer.observe(el); });
  }

  /* ------------------------------------------------------------------------
     4. Smooth scrolling for same-page hash links
     Listens on window (bubble phase) so page scripts that handle a link first
     (e.g. data-action="upload" on the home page) can cancel it.
     ------------------------------------------------------------------------ */
  function initSmoothScroll() {
    window.addEventListener('click', function (event) {
      if (event.defaultPrevented || event.button !== 0 ||
          event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

      var link = event.target.closest ? event.target.closest('a[href*="#"]') : null;
      if (!link || link.hasAttribute('data-action') || link.hasAttribute('download')) return;
      if (link.target && link.target !== '_self') return;

      var url;
      try { url = new URL(link.href, location.href); } catch (e) { return; }
      if (url.origin !== location.origin || url.search !== location.search ||
          normalisePath(url.pathname) !== normalisePath(location.pathname)) return;

      var id = url.hash.slice(1);
      try { id = decodeURIComponent(id); } catch (e) { /* use as is */ }
      if (!id) return;
      var target = doc.getElementById(id);
      if (!target) return;

      event.preventDefault();
      target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
      if (location.hash !== url.hash) {
        try { history.pushState(null, '', url.hash); } catch (e) { /* file:// or sandboxed */ }
      }
      focusTarget(target);
    });
  }

  /* ------------------------------------------------------------------------
     5. Footer year: "© <span data-year>2026</span>"
     ------------------------------------------------------------------------ */
  function initYear() {
    var year = new Date().getFullYear();
    if (!(year >= 2026)) return; // ignore obviously wrong device clocks
    toArray(doc.querySelectorAll('[data-year]')).forEach(function (el) {
      el.textContent = String(year);
    });
  }

  /* ------------------------------------------------------------------------
     6. TOC scroll-spy: marks the section being read with aria-current="true"
     ------------------------------------------------------------------------ */
  function initTocSpy() {
    var links = toArray(doc.querySelectorAll('.toc a[href^="#"]'));
    if (!links.length) return;

    // Group links by target (a page may have more than one TOC).
    var sections = [];
    var byId = {};
    links.forEach(function (link) {
      var id = link.getAttribute('href').slice(1);
      try { id = decodeURIComponent(id); } catch (e) { /* use as is */ }
      var target = id && doc.getElementById(id);
      if (!target) return;
      if (!byId[id]) {
        byId[id] = { target: target, links: [] };
        sections.push(byId[id]);
      }
      byId[id].links.push(link);
    });
    if (!sections.length) return;

    sections.sort(function (a, b) {
      return a.target.compareDocumentPosition(b.target) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    });

    var header = doc.querySelector('.site-header');
    var active = null;
    var ticking = false;

    function setActive(section) {
      if (section === active) return;
      if (active) active.links.forEach(function (l) { l.removeAttribute('aria-current'); });
      active = section;
      if (active) active.links.forEach(function (l) { l.setAttribute('aria-current', 'true'); });
    }

    function update() {
      ticking = false;
      var headerH = header ? header.getBoundingClientRect().height : 0;
      var readingLine = headerH + Math.min(160, window.innerHeight * 0.25);
      var current = null;
      for (var i = 0; i < sections.length; i++) {
        if (sections[i].target.getBoundingClientRect().top <= readingLine) current = sections[i];
        else break;
      }
      // At the very bottom the last section wins, even if its heading never reaches the line.
      var scrolledToEnd = window.innerHeight + window.pageYOffset >= root.scrollHeight - 2;
      if (scrolledToEnd && current) current = sections[sections.length - 1];
      setActive(current);
    }

    function schedule() {
      if (!ticking) {
        ticking = true;
        window.requestAnimationFrame(update);
      }
    }

    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule, { passive: true });
    update();
  }

  /* ------------------------------------------------------------------------
     7. Print fail-safes
     ------------------------------------------------------------------------ */
  function initPrint() {
    var opened = [];
    window.addEventListener('beforeprint', function () {
      toArray(doc.querySelectorAll('.reveal')).forEach(function (el) { el.classList.add('is-visible'); });
      opened = toArray(doc.querySelectorAll('details.faq-item:not([open])'));
      opened.forEach(function (d) { d.open = true; });
    });
    window.addEventListener('afterprint', function () {
      opened.forEach(function (d) { d.open = false; });
      opened = [];
    });
  }

  onReady(function () {
    run('nav', initNav);
    run('current links', initCurrentLinks);
    run('reveal', initReveal);
    run('smooth scroll', initSmoothScroll);
    run('year', initYear);
    run('toc spy', initTocSpy);
    run('print', initPrint);
  });
})();
