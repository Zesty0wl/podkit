/* PodKit public site: progressive enhancement only. Every page works without this file. */
(function () {
  'use strict';
  var d = document;
  var root = d.documentElement;
  root.classList.add('js');

  var cfg = {};
  try {
    // Only the server-rendered block in <head>: an element elsewhere with the same id can't stand in for it.
    var cfgEl = d.querySelector('head > script[type="application/json"]#pk-config');
    if (cfgEl) cfg = JSON.parse(cfgEl.textContent || '{}');
  } catch (e) { /* ignore */ }

  function $(sel, el) { return (el || d).querySelector(sel); }
  function $$(sel, el) { return Array.prototype.slice.call((el || d).querySelectorAll(sel)); }
  function clock(s) {
    s = Math.max(0, Math.floor(s || 0));
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return h ? h + ':' + String(m).padStart(2, '0') + ':' + String(x).padStart(2, '0') : m + ':' + String(x).padStart(2, '0');
  }
  function store(key, val) {
    try {
      if (val === undefined) return localStorage.getItem(key);
      if (val === null) localStorage.removeItem(key); else localStorage.setItem(key, val);
    } catch (e) { return null; }
  }

  /* ---------- Analytics: Play / Complete events, Google Analytics bootstrap ---------- */
  function track(name, props) {
    try {
      if (typeof window.qwa === 'function') window.qwa(name, { props: props });
      else if (typeof window.plausible === 'function') window.plausible(name, { props: props });
    } catch (e) { /* ignore */ }
  }
  if (cfg.ga) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', cfg.ga);
    var ga = d.createElement('script');
    ga.async = true;
    ga.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(cfg.ga);
    d.head.appendChild(ga);
  }

  /* ---------- Player ---------- */
  var RATES = [1, 1.25, 1.5, 1.75, 2, 0.75];
  var players = [];

  function Player(el) {
    var self = this;
    this.el = el;
    this.audio = $('audio', el);
    this.play = $('.pl-play', el);
    this.seek = $('.pl-seek', el);
    this.cur = $('.pl-cur', el);
    this.dur = $('.pl-dur', el);
    this.rate = $('.pl-rate', el);
    this.title = el.getAttribute('data-title') || '';
    this.key = el.getAttribute('data-key') || '';
    this.completed = false;
    this.started = false;
    var a = this.audio;
    if (!a || !this.play) return;
    players.push(this);

    this.play.addEventListener('click', function () { self.toggle(); });
    $$('.pl-skip', el).forEach(function (b) {
      b.addEventListener('click', function () { self.skip(Number(b.getAttribute('data-skip')) || 0); });
    });
    if (this.rate) {
      var saved = Number(store('pk-rate')) || 1;
      if (RATES.indexOf(saved) >= 0) this.setRate(saved);
      this.rate.addEventListener('click', function () {
        var i = RATES.indexOf(a.playbackRate);
        self.setRate(RATES[(i + 1) % RATES.length]);
        store('pk-rate', String(a.playbackRate));
      });
    }
    if (this.seek) {
      this.seek.addEventListener('input', function () {
        self.ensureSrc();
        var t = Number(self.seek.value);
        self.paint(t);
        if (isFinite(t)) a.currentTime = t;
      });
    }
    el.addEventListener('keydown', function (e) {
      if (e.target && /input|textarea/i.test(e.target.tagName) && e.target !== self.seek) return;
      if (e.key === 'k' || e.key === 'K') { e.preventDefault(); self.toggle(); }
      else if (e.key === 'j' || e.key === 'J') { e.preventDefault(); self.skip(-15); }
      else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); self.skip(30); }
    });
    a.addEventListener('play', function () {
      players.forEach(function (p) { if (p !== self && p.audio && !p.audio.paused) p.audio.pause(); });
      el.classList.add('playing');
      self.play.setAttribute('aria-label', 'Pause');
      if (!self.started) { self.started = true; track('Play', { episode: self.title }); }
      self.mediaSession();
      d.dispatchEvent(new CustomEvent('pk:state', { detail: self }));
    });
    a.addEventListener('pause', function () {
      el.classList.remove('playing');
      self.play.setAttribute('aria-label', 'Play');
      self.savePos();
      d.dispatchEvent(new CustomEvent('pk:state', { detail: self }));
    });
    a.addEventListener('loadedmetadata', function () {
      if (self.seek && isFinite(a.duration)) self.seek.max = String(Math.floor(a.duration));
      if (self.dur && isFinite(a.duration)) self.dur.textContent = clock(a.duration);
      self.paint(a.currentTime);
    });
    var lastSave = 0;
    a.addEventListener('timeupdate', function () {
      self.paint(a.currentTime);
      if (a.duration && a.currentTime / a.duration >= 0.9) self.complete();
      if (Date.now() - lastSave > 5000) { lastSave = Date.now(); self.savePos(); }
    });
    a.addEventListener('ended', function () { self.complete(); store('pk-pos:' + self.key, null); });
  }
  Player.prototype.ensureSrc = function () {
    var a = this.audio;
    if (!a.getAttribute('src') && a.getAttribute('data-src')) a.setAttribute('src', a.getAttribute('data-src'));
  };
  Player.prototype.toggle = function () {
    this.ensureSrc();
    var a = this.audio;
    if (a.paused) {
      if (!a.currentTime && this.key) {
        var pos = Number(store('pk-pos:' + this.key));
        if (pos > 30) a.currentTime = pos;
      }
      var p = a.play();
      if (p && p.catch) p.catch(function () { /* autoplay blocked or load failed */ });
    } else a.pause();
  };
  Player.prototype.skip = function (n) {
    this.ensureSrc();
    var a = this.audio;
    a.currentTime = Math.max(0, Math.min((a.duration || 1e9) - 1, a.currentTime + n));
  };
  Player.prototype.seekTo = function (t) {
    this.ensureSrc();
    this.audio.currentTime = t;
    if (this.audio.paused) this.toggle();
  };
  Player.prototype.setRate = function (r) {
    this.audio.playbackRate = r;
    this.audio.defaultPlaybackRate = r;
    if (this.rate) {
      this.rate.textContent = (r === 1 ? '1' : String(r)) + '×';
      this.rate.setAttribute('aria-label', 'Playback speed: ' + r + ' times');
    }
  };
  Player.prototype.paint = function (t) {
    var max = Number(this.seek && this.seek.max) || this.audio.duration || 0;
    if (this.seek) {
      if (d.activeElement !== this.seek || this.audio.paused) this.seek.value = String(Math.floor(t));
      this.seek.style.setProperty('--p', (max ? Math.min(100, (t / max) * 100) : 0) + '%');
      this.seek.setAttribute('aria-valuetext', clock(t) + ' of ' + clock(max));
    }
    if (this.cur) this.cur.textContent = clock(t);
  };
  Player.prototype.complete = function () {
    if (this.completed) return;
    this.completed = true;
    track('Complete', { episode: this.title });
  };
  Player.prototype.savePos = function () {
    if (!this.key) return;
    var t = this.audio.currentTime;
    if (t > 30 && this.audio.duration && t < this.audio.duration - 30) store('pk-pos:' + this.key, String(Math.floor(t)));
  };
  Player.prototype.mediaSession = function () {
    if (!('mediaSession' in navigator) || typeof window.MediaMetadata !== 'function') return;
    var self = this;
    var art = this.el.getAttribute('data-art');
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: this.title,
        artist: this.el.getAttribute('data-show') || '',
        artwork: art ? [{ src: art, sizes: '512x512' }] : []
      });
      navigator.mediaSession.setActionHandler('seekbackward', function () { self.skip(-15); });
      navigator.mediaSession.setActionHandler('seekforward', function () { self.skip(30); });
    } catch (e) { /* ignore */ }
  };
  Player.prototype.load = function (src, info) {
    var a = this.audio;
    if (a.getAttribute('src') === src) return;
    a.pause();
    a.setAttribute('src', src);
    this.title = info.title || '';
    this.key = info.key || '';
    this.started = false;
    this.completed = false;
    this.el.setAttribute('data-title', this.title);
    if (info.art) this.el.setAttribute('data-art', info.art);
    if (this.seek) { this.seek.max = String(info.duration || 0); this.seek.value = '0'; }
    if (this.dur) this.dur.textContent = info.duration ? clock(info.duration) : '0:00';
    this.paint(0);
  };

  $$('[data-player]').forEach(function (el) { el.__pk = new Player(el); });
  var mainPlayer = (function () {
    var el = $('main [data-player]');
    return el && el.__pk;
  })();

  /* ---------- Dock: play from the episode list without leaving the page ---------- */
  var dock = d.getElementById('pk-dock');
  var dockPlayer = dock && $('[data-player]', dock) && $('[data-player]', dock).__pk;
  function syncListButtons() {
    if (!dockPlayer) return;
    var src = dockPlayer.audio.getAttribute('src');
    var playing = !dockPlayer.audio.paused;
    $$('.ep-play[data-src]').forEach(function (b) {
      var on = playing && b.getAttribute('data-src') === src;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  if (dock && dockPlayer) {
    d.addEventListener('click', function (e) {
      var b = e.target.closest && e.target.closest('.ep-play[data-src]');
      if (!b) return;
      e.preventDefault();
      var src = b.getAttribute('data-src');
      if (dockPlayer.audio.getAttribute('src') === src) { dockPlayer.toggle(); return; }
      dockPlayer.load(src, {
        title: b.getAttribute('data-title'),
        key: b.getAttribute('data-key'),
        art: b.getAttribute('data-art'),
        duration: Number(b.getAttribute('data-duration')) || 0
      });
      var link = $('.dock-t a', dock);
      if (link) { link.textContent = b.getAttribute('data-title'); link.href = b.getAttribute('href'); }
      var img = $('.dock-in > img', dock);
      if (img && b.getAttribute('data-art')) img.src = b.getAttribute('data-art');
      dock.hidden = false;
      d.body.classList.add('has-dock');
      dockPlayer.toggle();
    });
    var close = $('.dock-x', dock);
    if (close) close.addEventListener('click', function () {
      dockPlayer.audio.pause();
      dock.hidden = true;
      d.body.classList.remove('has-dock');
    });
    d.addEventListener('pk:state', syncListButtons);
  }

  /* ---------- Seek buttons (chapters, transcript timestamps) ---------- */
  d.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-seek]');
    if (!b || !mainPlayer) return;
    e.preventDefault();
    mainPlayer.seekTo(Number(b.getAttribute('data-seek')) || 0);
    mainPlayer.play.focus({ preventScroll: true });
    var top = mainPlayer.el.getBoundingClientRect().top;
    if (top < 0 || top > window.innerHeight) mainPlayer.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  /* ---------- Episode list: live search, season filter, load more ---------- */
  var list = d.getElementById('pk-episodes');
  var form = d.getElementById('pk-filter');
  if (list && form) {
    var timer, ctrl;
    var fetchList = function (params, append) {
      if (ctrl) ctrl.abort();
      ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      params.set('partial', '1');
      list.setAttribute('aria-busy', 'true');
      return fetch(form.getAttribute('action') + '?' + params.toString(), { signal: ctrl ? ctrl.signal : undefined, headers: { Accept: 'text/html' } })
        .then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.text(); })
        .then(function (html) {
          var tpl = d.createElement('template');
          tpl.innerHTML = html;
          if (append) {
            var ul = $('.eps', list);
            var items = $$('.eps > li', tpl.content);
            items.forEach(function (li) { ul.appendChild(li); });
            var oldMore = $('.pager', list);
            var newMore = $('.pager', tpl.content);
            if (oldMore) oldMore.remove();
            if (newMore) list.appendChild(newMore);
            enhancePager();
            if (items[0]) { var a = $('h3 a', items[0]); if (a) a.focus({ preventScroll: true }); }
          } else {
            list.innerHTML = '';
            list.appendChild(tpl.content);
            enhancePager();
          }
          syncListButtons();
        })
        .catch(function (err) { if (!err || err.name !== 'AbortError') form.submit(); })
        .then(function () { list.removeAttribute('aria-busy'); });
    };
    var filterParams = function () {
      var p = new URLSearchParams();
      var q = form.elements.namedItem('q');
      var s = form.elements.namedItem('season');
      if (q && q.value.trim()) p.set('q', q.value.trim());
      if (s && s.value) p.set('season', s.value);
      return p;
    };
    var run = function () {
      var p = filterParams();
      var url = form.getAttribute('action') + (p.toString() ? '?' + p.toString() : '');
      try { history.replaceState(null, '', url); } catch (e) { /* ignore */ }
      fetchList(p, false);
    };
    form.addEventListener('input', function (e) {
      if (e.target.name === 'q') { clearTimeout(timer); timer = setTimeout(run, 220); }
    });
    form.addEventListener('change', function (e) { if (e.target.name === 'season') run(); });
    form.addEventListener('submit', function (e) { e.preventDefault(); clearTimeout(timer); run(); });
    var enhancePager = function () {
      var pager = $('.pager', list);
      if (!pager) return;
      var older = $('a[rel="next"]', pager);
      if (!older) { pager.remove(); return; }
      var btn = d.createElement('button');
      btn.type = 'button';
      btn.className = 'btn';
      btn.textContent = 'Show more episodes';
      var wrap = d.createElement('div');
      wrap.className = 'more pager';
      wrap.appendChild(btn);
      pager.replaceWith(wrap);
      btn.addEventListener('click', function () {
        btn.disabled = true;
        btn.textContent = 'Loading…';
        var u = new URL(older.href, location.href);
        fetchList(u.searchParams, true);
      });
    };
    enhancePager();
  }

  /* ---------- Transcript search ---------- */
  var tr = d.getElementById('pk-transcript');
  if (tr) {
    var input = $('input', tr), details = $('details', tr), count = $('.tr-count', tr), empty = $('.tr-empty', tr);
    var items = $$('.turn', tr).map(function (t) {
      var p = $('p', t);
      return { t: t, p: p, text: p.textContent, lower: p.textContent.toLowerCase() };
    });
    var hl = function (it, q) {
      var frag = d.createDocumentFragment(), from = 0, at, n = 0;
      while ((at = it.lower.indexOf(q, from)) !== -1) {
        if (at > from) frag.appendChild(d.createTextNode(it.text.slice(from, at)));
        var m = d.createElement('mark');
        m.textContent = it.text.slice(at, at + q.length);
        frag.appendChild(m);
        from = at + q.length;
        n++;
      }
      if (from < it.text.length) frag.appendChild(d.createTextNode(it.text.slice(from)));
      it.p.textContent = '';
      it.p.appendChild(frag);
      it.marked = true;
      return n;
    };
    var reset = function (it) { if (it.marked) { it.p.textContent = it.text; it.marked = false; } };
    var search = function () {
      var q = input.value.trim().toLowerCase();
      if (!q) {
        items.forEach(function (it) { it.t.hidden = false; reset(it); });
        count.textContent = '';
        empty.hidden = true;
        return;
      }
      details.open = true;
      var hits = 0, turns = 0;
      items.forEach(function (it) {
        if (it.lower.indexOf(q) < 0) { it.t.hidden = true; reset(it); }
        else { it.t.hidden = false; reset(it); hits += hl(it, q); turns++; }
      });
      empty.hidden = turns !== 0;
      count.textContent = hits ? hits + ' match' + (hits === 1 ? '' : 'es') + ' in ' + turns + ' passage' + (turns === 1 ? '' : 's') : 'No matches';
    };
    var tt;
    input.addEventListener('input', function () { clearTimeout(tt); tt = setTimeout(search, 120); });
    input.addEventListener('keydown', function (e) { if (e.key === 'Escape') { input.value = ''; search(); } });
  }

  /* ---------- Share and embed ---------- */
  $$('[data-copy]').forEach(function (b) {
    b.addEventListener('click', function () {
      var src = d.getElementById(b.getAttribute('data-copy'));
      var text = src ? (src.value || src.textContent) : b.getAttribute('data-text');
      var done = function () {
        var old = b.textContent;
        b.textContent = 'Copied';
        setTimeout(function () { b.textContent = old; }, 1600);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { if (src && src.select) src.select(); });
      else if (src && src.select) { src.select(); try { d.execCommand('copy'); done(); } catch (e) { /* ignore */ } }
    });
  });
  $$('[data-share]').forEach(function (b) {
    if (!navigator.share) { b.hidden = true; return; }
    b.hidden = false;
    b.addEventListener('click', function () {
      navigator.share({ title: b.getAttribute('data-title') || d.title, url: b.getAttribute('data-share') }).catch(function () { /* cancelled */ });
    });
  });

  /* ---------- Missing thumbnails fall back to the full image ---------- */
  d.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.getAttribute('data-full')) return;
    var full = img.getAttribute('data-full');
    img.removeAttribute('data-full');
    img.removeAttribute('srcset');
    img.src = full;
  }, true);
  $$('img[data-full]').forEach(function (img) {
    if (img.complete && img.naturalWidth === 0) {
      var full = img.getAttribute('data-full');
      img.removeAttribute('data-full');
      img.removeAttribute('srcset');
      img.src = full;
    }
  });

  /* ---------- Light/dark switch (the choice is remembered on this device) ---------- */
  d.addEventListener('click', function (e) {
    var b = e.target && e.target.closest && e.target.closest('[data-mode-toggle]');
    if (!b) return;
    var next = d.documentElement.getAttribute('data-mode') === 'dark' ? 'light' : 'dark';
    d.documentElement.setAttribute('data-mode', next);
    try { localStorage.setItem('pk-mode', next); } catch (err) { /* storage unavailable */ }
    if (window.REMARK42 && window.REMARK42.changeTheme) window.REMARK42.changeTheme(next);
  });

  /* ---------- Remark42 comments, loaded when the reader scrolls near ---------- */
  var rc = cfg.remark42;
  var host = d.getElementById('remark42');
  if (rc && host) {
    window.remark_config = {
      host: rc.host, site_id: rc.site_id, url: rc.url, components: ['embed'],
      theme: d.documentElement.getAttribute('data-mode') === 'dark' ? 'dark' : 'light',
      locale: rc.locale || 'en'
    };
    var loaded = false;
    var load = function () {
      if (loaded) return;
      loaded = true;
      var s = d.createElement('script');
      s.src = rc.host + '/web/embed.js';
      s.defer = true;
      d.head.appendChild(s);
    };
    if ('IntersectionObserver' in window) {
      var io = new IntersectionObserver(function (entries) {
        if (entries.some(function (en) { return en.isIntersecting; })) { load(); io.disconnect(); }
      }, { rootMargin: '400px' });
      io.observe(host);
    } else load();
  }
})();
