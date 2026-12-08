/*
 * AI Paper Reviews: shared page behavior.
 *  - light/dark theme (same storage key as the rest of acamaro.com, so one choice covers the site)
 *  - the step rail: highlights the step in view, ticks steps already read, shows reading progress
 *  - tabs, copy buttons and the self-check quiz
 *  - KaTeX rendering of $$...$$ and \(...\)
 * Load it in <head> without defer: the theme must be applied before the page paints.
 */
(function () {
  'use strict';
  var KEY = 'quake-viz-theme';
  var root = document.documentElement;
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) { /* storage unavailable */ }
  var mq = window.matchMedia('(prefers-color-scheme: dark)');
  root.setAttribute('data-theme', saved || (mq.matches ? 'dark' : 'light'));
  mq.addEventListener && mq.addEventListener('change', function (e) {
    var s = null; try { s = localStorage.getItem(KEY); } catch (err) { /* ignore */ }
    if (!s) setTheme(e.matches ? 'dark' : 'light', false);
  });

  function setTheme(t, store) {
    root.setAttribute('data-theme', t);
    if (store) { try { localStorage.setItem(KEY, t); } catch (e) { /* ignore */ } }
    document.dispatchEvent(new CustomEvent('themechange'));
    label();
  }
  function label() {
    var b = document.querySelector('[data-theme-toggle]');
    if (b) b.textContent = root.getAttribute('data-theme') === 'dark' ? 'Light mode' : 'Dark mode';
  }

  // CSS variable helper for canvas drawing
  window.cssVar = function (name) { return getComputedStyle(root).getPropertyValue(name).trim(); };

  function ready() {
    label();
    var tb = document.querySelector('[data-theme-toggle]');
    if (tb) tb.addEventListener('click', function () {
      setTheme(root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark', true);
    });

    // ---- step rail ----
    var links = [].slice.call(document.querySelectorAll('.rail a[href^="#"]'));
    var bar = document.querySelector('.rail .progress i');
    var seenKey = 'review-seen:' + location.pathname;
    var seen = {};
    try { seen = JSON.parse(localStorage.getItem(seenKey) || '{}'); } catch (e) { seen = {}; }
    links.forEach(function (a) { if (seen[a.hash]) a.classList.add('seen'); });
    if (links.length && 'IntersectionObserver' in window) {
      var map = {};
      links.forEach(function (a) { map[a.hash.slice(1)] = a; });
      var io = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (!en.isIntersecting) return;
          var a = map[en.target.id];
          if (!a) return;
          links.forEach(function (l) { l.classList.toggle('on', l === a); });
          if (!seen[a.hash]) {
            seen[a.hash] = 1; a.classList.add('seen');
            try { localStorage.setItem(seenKey, JSON.stringify(seen)); } catch (e) { /* ignore */ }
          }
        });
      }, { rootMargin: '-35% 0px -55% 0px' });
      Object.keys(map).forEach(function (id) { var el = document.getElementById(id); if (el) io.observe(el); });
    }
    if (bar) {
      var onScroll = function () {
        var h = document.documentElement.scrollHeight - innerHeight;
        bar.style.width = (h > 0 ? Math.min(100, 100 * scrollY / h) : 0) + '%';
      };
      addEventListener('scroll', onScroll, { passive: true }); onScroll();
    }

    // ---- tabs ----
    [].forEach.call(document.querySelectorAll('[role="tablist"]'), function (list) {
      var tabs = [].slice.call(list.querySelectorAll('[role="tab"]'));
      tabs.forEach(function (t) {
        t.addEventListener('click', function () {
          tabs.forEach(function (o) {
            var on = o === t;
            o.setAttribute('aria-selected', on);
            document.getElementById(o.getAttribute('aria-controls')).hidden = !on;
          });
        });
      });
    });

    // ---- copy buttons ----
    [].forEach.call(document.querySelectorAll('.code .copy'), function (b) {
      b.addEventListener('click', function () {
        var pre = b.closest('.code').querySelector('pre');
        var text = [].map.call(pre.querySelectorAll('.ln'), function (l) { return l.textContent; }).join('\n') || pre.textContent;
        (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () {
          b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy'; }, 1400);
        }, function () { b.textContent = 'Select and copy'; });
      });
    });

    // ---- quiz: options carry data-right on the correct one ----
    [].forEach.call(document.querySelectorAll('.q'), function (q) {
      var why = q.querySelector('.why');
      [].forEach.call(q.querySelectorAll('.opts button'), function (b) {
        b.addEventListener('click', function () {
          var right = b.hasAttribute('data-right');
          b.classList.add(right ? 'right' : 'wrong');
          if (right) { [].forEach.call(q.querySelectorAll('.opts button[data-right]'), function (r) { r.classList.add('right'); }); if (why) why.hidden = false; }
        });
      });
    });

    // ---- math ----
    if (window.renderMathInElement) {
      window.renderMathInElement(document.body, {
        delimiters: [{ left: '$$', right: '$$', display: true }, { left: '\\(', right: '\\)', display: false }],
        throwOnError: false, ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'canvas']
      });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();
})();
