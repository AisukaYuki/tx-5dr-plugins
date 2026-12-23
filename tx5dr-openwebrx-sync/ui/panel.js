/* OpenWebRX SDR panel — embeds OpenWebRX+ and keeps it in sync with TX-5DR.
 * Talks to the plugin server through the TX-5DR bridge (window.tx5dr.invoke):
 *   getState      → { settings, tx, owrx, target }
 *   tuneFromOwrx  → { freq, mod }  (two-way tuning)
 */
(function () {
  'use strict';

  var autoHeight = /[?&]_autoHeight=1(?:&|$)/.test(location.search);
  if (!autoHeight) document.documentElement.classList.add('fill-height');

  var TEXT = {
    zh: {
      reload: '重新载入 OpenWebRX',
      offline: '离线',
      tunerOff: '双向同步未开启，已忽略 OWRX 的调谐',
      tuneFailed: '回写 TX-5DR 失败：',
    },
    en: {
      reload: 'Reload OpenWebRX',
      offline: 'offline',
      tunerOff: 'Two-way sync is off; ignored OWRX tuning',
      tuneFailed: 'Failed to tune TX-5DR: ',
    },
  };
  var lang = 'zh';
  function t(key) {
    var table = TEXT[lang] || TEXT.zh;
    return table[key] || key;
  }

  function byId(id) { return document.getElementById(id); }
  var els = {
    chipTx: byId('chipTx'),
    chipOwrx: byId('chipOwrx'),
    btnReload: byId('btnReload'),
    frame: byId('frame'),
    msg: byId('msg'),
  };

  var state = null;
  var frameBase = '';
  var frameLoaded = false;
  var lastHash = '';          // last hash we wanted OWRX to be at
  var lastAppliedHash = '';   // last hash we wrote into the iframe ourselves
  var lastSeenOwrxHash = '';  // last hash observed coming from the user in OWRX
  var tuneTimer = null;
  var pollTimer = null;
  var pollBusy = false;

  function bridge() { return window.tx5dr || null; }
  function invoke(action, data) {
    var b = bridge();
    if (!b) return Promise.reject(new Error('TX-5DR bridge unavailable'));
    return b.invoke(action, data || {});
  }
  function errText(e) { return e && e.message ? e.message : String(e || ''); }

  function setChip(el, text, cls) {
    if (!el) return;
    el.textContent = text;
    el.className = 'owrx-chip' + (cls ? ' ' + cls : '');
  }
  function showMsg(text) {
    if (!els.msg) return;
    els.msg.textContent = text;
    els.msg.hidden = !text;
  }
  function fmtMHz(hz) { return (Number(hz) / 1e6).toFixed(3) + ' MHz'; }
  function txModeText(tx) {
    if (!tx) return '';
    var em = String(tx.engineMode || '').toLowerCase();
    if (em === 'digital' || em === 'image') return String(tx.modeName || em).toUpperCase();
    if (em === 'voice') return String(tx.radioMode || 'SSB').toUpperCase();
    if (em === 'cw') return 'CW';
    if (em === 'rtty') return 'RTTY';
    return String(tx.modeName || em || '').toUpperCase();
  }

  function parseHash(hash) {
    var out = {};
    String(hash || '').split(',').forEach(function (part) {
      var i = part.indexOf('=');
      if (i > 0) {
        out[decodeURIComponent(part.slice(0, i).trim())] = decodeURIComponent(part.slice(i + 1).trim());
      }
    });
    return out;
  }

  function currentFrameHash() {
    try {
      var w = els.frame.contentWindow;
      if (!w || !w.location) return '';
      var href = String(w.location.href || '');
      var i = href.indexOf('#');
      return i >= 0 ? href.slice(i + 1) : '';
    } catch (e) {
      return '';
    }
  }

  /* ---------- TX-5DR → OWRX ---------- */

  function applyOwrxTarget(force) {
    if (!state) return;
    var s = state.settings || {};
    if (!s.syncEnabled) return;
    var tx = state.tx || {};
    var tg = state.target || {};
    var ow = state.owrx || {};
    if (!ow.connected) return;
    var freq = Math.round(Number(tx.frequencyHz) || 0);
    var mod = tg.mod || '';
    if (!freq || !mod) return;
    if (!tg.covered) { lastHash = ''; return; }
    var hash = 'freq=' + freq + ',mod=' + encodeURIComponent(mod);
    if (hash === lastHash && !force) return;
    lastHash = hash;
    lastAppliedHash = hash;
    if (!frameLoaded) {
      els.frame.src = frameBase + '#' + hash;
      return;
    }
    try {
      var w = els.frame.contentWindow;
      if (w && w.location) {
        if (w.document && w.document.readyState !== 'loading') {
          w.location.hash = hash; // same-origin OWRX / hashchange reacts
          return;
        }
      }
    } catch (e) { /* cross-origin */ }
    els.frame.src = frameBase + '#' + hash;
  }

  /* ---------- OWRX → TX-5DR ---------- */

  function checkFrameHash() {
    if (!state || !state.settings || !state.settings.syncEnabled || !state.settings.twoWaySync) return;
    var hash = currentFrameHash();
    if (!hash || hash === lastAppliedHash) return;
    if (hash === lastSeenOwrxHash) return;
    lastSeenOwrxHash = hash;
    var p = parseHash(hash);
    var freq = Math.round(Number(p.freq));
    if (!(freq > 0)) return;
    clearTimeout(tuneTimer);
    tuneTimer = setTimeout(function () {
      invoke('tuneFromOwrx', { freq: freq, mod: p.mod || '' }).catch(function (e) {
        showMsg(t('tuneFailed') + ' ' + errText(e));
      });
    }, 500);
  }

  /* ---------- state rendering ---------- */

  function applyState(st) {
    state = st;
    var s = st.settings || {};
    var tx = st.tx || {};
    var ow = st.owrx || {};
    var tg = st.target || {};

    if (tx.available && tx.frequencyHz > 0) {
      setChip(els.chipTx, 'TX ' + fmtMHz(tx.frequencyHz) + ' · ' + txModeText(tx), tx.connected ? 'is-ok' : 'is-warn');
      els.chipTx.title = 'TX-5DR';
    } else {
      setChip(els.chipTx, 'TX —', 'is-warn');
      els.chipTx.title = 'TX-5DR';
    }
    var owrxText = ow.connected
      ? 'OWRX ' + (ow.profileId || (lang === 'zh' ? '在线' : 'online'))
      : 'OWRX ' + t('offline');
    setChip(els.chipOwrx, owrxText, ow.connected ? (tg.covered ? 'is-ok' : 'is-warn') : 'is-bad');
    els.chipOwrx.title = ow.url || '';

    var url = String(s.iframeUrl || '/openwebrx/');
    if (frameBase !== url) {
      frameBase = url;
      frameLoaded = false;
      lastHash = '';
      lastSeenOwrxHash = '';
      els.frame.src = url;
    }
    if (s.syncEnabled) applyOwrxTarget(false);
    checkFrameHash();

    var warn = '';
    if (ow.lastError && !ow.connected) warn = ow.lastError;
    showMsg(warn);
  }

  function poll() {
    if (pollBusy) return;
    if (document.hidden) return;
    pollBusy = true;
    invoke('getState').then(function (st) {
      if (st) applyState(st);
    }).catch(function (e) {
      showMsg(errText(e));
    }).then(function () {
      pollBusy = false;
      reportSize();
    });
  }

  function reportSize() {
    if (!autoHeight) return;
    var b = bridge();
    if (!b || typeof b.resize !== 'function') return;
    try { b.resize(Math.ceil(document.body.scrollHeight) + 8); } catch (e) { /* ignore */ }
  }

  function bindFrame() {
    els.frame.addEventListener('load', function () {
      frameLoaded = true;
      try {
        var w = els.frame.contentWindow;
        if (w) w.addEventListener('hashchange', checkFrameHash);
      } catch (e) { /* cross-origin: polling in checkFrameHash still cannot read the hash */ }
      if (state && state.settings && state.settings.syncEnabled && lastHash) {
        applyOwrxTarget(true);
      }
      reportSize();
    });
  }

  function bindReload() {
    if (!els.btnReload) return;
    els.btnReload.title = t('reload');
    els.btnReload.addEventListener('click', function () {
      frameLoaded = false;
      lastHash = '';
      lastSeenOwrxHash = '';
      els.frame.src = frameBase;
    });
  }

  async function init() {
    var b = bridge();
    if (b && b.ready) {
      try { await b.ready; } catch (e) { /* ignore */ }
    }
    lang = /^zh/i.test(String((b && b.locale) || navigator.language || 'zh')) ? 'zh' : 'en';
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    bindFrame();
    bindReload();
    pollTimer = setInterval(poll, 2500);
    await poll();
  }

  init();
})();
