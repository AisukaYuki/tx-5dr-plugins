/**
 * DX Spots 面板前端。
 * 只通过 window.tx5dr.invoke 取数据（getState / refresh / qsy / getLocaleStrings）；
 * 所有外部文本（呼号、备注、国家名…）一律用 textContent 写入，不拼 HTML。
 */
(function () {
    'use strict';

    // 主页右侧面板（main-right）以 fillHeight 渲染：iframe 高度 = 面板高度。
    // 此时让整个页面撑满 iframe、spots 列表占满剩余高度并内部滚动；
    // 被别处以自动高度（_autoHeight=1）嵌入时保持原来的自然高度行为。
    try {
        if (!/[?&]_autoHeight=1(?:&|$)/.test(window.location.search)) {
            document.documentElement.classList.add('fill-height');
        }
    }
    catch (e) {
        // ignore
    }

    var POLL_MS = 5000;
    var MAX_ROWS = 500;

    function $(id) {
        return document.getElementById(id);
    }

    var el = {
        operator: $('operator'),
        cNewDxcc: $('cNewDxcc'),
        cNewBand: $('cNewBand'),
        cWorkedDxcc: $('cWorkedDxcc'),
        cTotalDxcc: $('cTotalDxcc'),
        cTotalSpots: $('cTotalSpots'),
        refresh: $('refresh'),
        error: $('error'),
        sources: $('sources'),
        logline: $('logline'),
        tabNewDxcc: $('tabNewDxcc'),
        tabAll: $('tabAll'),
        tNewDxcc: $('tNewDxcc'),
        tAll: $('tAll'),
        onlyNew: $('onlyNew'),
        bandSel: $('bandSel'),
        modeSel: $('modeSel'),
        search: $('search'),
        list: $('list'),
        empty: $('empty'),
        foot: $('foot'),
        toast: $('toast'),
    };

    var strings = {};
    var state = null;
    var locale = 'en';
    var tab = 'all';          // 'all' | 'newdxcc'
    var onlyNew = false;
    var band = 'ALL';
    var mode = 'ALL';
    var query = '';
    var selectSig = '';
    var renderKey = '';
    var busy = false;
    var toastTimer = 0;
    var lastHeight = 0;
    var displayNames = null;
    var countryCache = {};

    // ───────────────────────── 基础工具 ─────────────────────────

    function sdk() {
        return window.tx5dr;
    }

    function tr(key, vars) {
        var text = strings[key];
        if (typeof text !== 'string') {
            text = key;
        }
        if (vars) {
            text = text.replace(/\{(\w+)\}/g, function (m, name) {
                return vars[name] === undefined ? m : String(vars[name]);
            });
        }
        return text;
    }

    function errText(error) {
        if (!error) {
            return '';
        }
        return String(error.message || error);
    }

    async function invoke(action, data) {
        return sdk().invoke(action, data || {});
    }

    function fmtKhz(khz) {
        var n = Number(khz);
        return (Number.isFinite(n) ? n.toFixed(3) : '—') + ' MHz';
    }

    function fmtTime(ms) {
        if (!ms) {
            return '—';
        }
        var d = new Date(ms);
        function p2(n) {
            return String(n).padStart(2, '0');
        }
        return p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes());
    }

    function fmtFull(ms) {
        if (!ms) {
            return '';
        }
        try {
            return new Date(ms).toLocaleString(locale.toLowerCase().indexOf('zh') === 0 ? 'zh-CN' : 'en-GB', { hour12: false });
        }
        catch (e) {
            return new Date(ms).toISOString();
        }
    }

    /** 国旗图片：用插件自带的 ui/flags/xx.png（小写 ISO2），Windows 不渲染国旗 emoji，所以用 PNG。 */
    function flagImage(iso) {
        var cc = String(iso || '').toUpperCase();
        if (!/^[A-Z]{2}$/.test(cc)) {
            return null;
        }
        var img = document.createElement('img');
        img.className = 'flag';
        img.alt = '';
        img.decoding = 'async';
        img.loading = 'lazy';
        img.width = 20;
        img.height = 13;
        img.src = 'flags/' + cc.toLowerCase() + '.png';
        img.addEventListener('error', function () {
            if (img.parentNode) {
                img.parentNode.removeChild(img);
            }
        });
        return img;
    }

    function localCountry(iso) {
        var cc = String(iso || '').toUpperCase();
        if (!/^[A-Z]{2}$/.test(cc)) {
            return '';
        }
        if (Object.prototype.hasOwnProperty.call(countryCache, cc)) {
            return countryCache[cc];
        }
        var name = '';
        try {
            if (!displayNames && typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
                displayNames = new Intl.DisplayNames([locale.toLowerCase().indexOf('zh') === 0 ? 'zh-CN' : 'en'], { type: 'region' });
            }
            if (displayNames) {
                name = displayNames.of(cc) || '';
            }
        }
        catch (e) {
            name = '';
        }
        countryCache[cc] = name;
        return name;
    }

    function makeSpan(cls, text) {
        var span = document.createElement('span');
        span.className = cls;
        if (text !== undefined && text !== null) {
            span.textContent = String(text);
        }
        return span;
    }

    function applyStaticStrings() {
        var nodes = document.querySelectorAll('[data-i18n]');
        for (var i = 0; i < nodes.length; i++) {
            var key = nodes[i].getAttribute('data-i18n');
            var text = tr(key);
            if (text !== key) {
                nodes[i].textContent = text;
            }
        }
        if (el.search) {
            el.search.placeholder = tr('search');
        }
        document.title = tr('dxSpotsTitle');
    }

    // ───────────────────────── 渲染 ─────────────────────────

    function updateRefreshButton() {
        if (!el.refresh) {
            return;
        }
        el.refresh.disabled = busy;
        el.refresh.textContent = tr(busy ? 'refreshing' : 'refresh');
    }

    function showError(text) {
        if (el.error) {
            el.error.textContent = text || '';
        }
    }

    function toast(text) {
        if (!el.toast) {
            return;
        }
        el.toast.textContent = text;
        el.toast.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () {
            el.toast.hidden = true;
        }, 2200);
    }

    function renderChrome(st) {
        var totals = st.totals || {};
        el.cNewDxcc.textContent = String(totals.newDxcc || 0);
        el.cNewBand.textContent = String(totals.newBand || 0);
        el.cWorkedDxcc.textContent = String(st.dxccWorked || 0);
        el.cTotalDxcc.textContent = String(st.totalDxcc || 340);
        el.cTotalSpots.textContent = String(totals.total || 0);

        var op = st.operator || {};
        var opText = [op.callsign, op.grid].filter(Boolean).join(' · ');
        el.operator.textContent = opText;
        el.operator.hidden = !opText;

        // 数据源状态点
        var frag = document.createDocumentFragment();
        var sources = Array.isArray(st.sources) ? st.sources : [];
        for (var i = 0; i < sources.length; i++) {
            var s = sources[i];
            var status = !s.enabled ? tr('srcOff') : (s.ok ? tr('srcOk') : tr('srcFail'));
            var span = document.createElement('span');
            span.className = 'src ' + (!s.enabled ? 'off' : (s.ok ? 'ok' : 'fail'));
            span.appendChild(makeSpan('dot', ''));
            span.appendChild(makeSpan('txt', s.name + ' ' + status));
            span.title = s.enabled ? (s.ok ? s.name : s.name + ': ' + (s.error || 'error')) : s.name + ': ' + tr('srcOff');
            frag.appendChild(span);
        }
        el.sources.replaceChildren(frag);

        // 日志行
        var line = document.createDocumentFragment();
        var dot = makeSpan('dot', '');
        if (Number(st.qsoCount) > 0) {
            dot.className = 'dot on';
        }
        line.appendChild(dot);
        line.appendChild(makeSpan('txt', tr('logLine', { dxcc: st.dxccWorked || 0, qso: st.qsoCount || 0 })));
        el.logline.replaceChildren(line);

        el.tNewDxcc.textContent = String(totals.newDxcc || 0);
        el.tAll.textContent = String(totals.total || 0);

        el.tabNewDxcc.classList.toggle('active', tab === 'newdxcc');
        el.tabAll.classList.toggle('active', tab === 'all');
        el.onlyNew.checked = onlyNew;

        var counts = st.sourceCounts || {};
        el.foot.textContent = tr('footLine', {
            h: counts.hamqth || 0,
            d: counts.dxsummit || 0,
            c: counts.cluster || 0,
            r: counts.rbn || 0,
            time: fmtTime(st.lastRefreshAt),
        });

        if (st.lastError) {
            showError(st.lastError);
        }
        else if (!state) {
            showError(tr('loading'));
        }
        else {
            showError('');
        }
    }

    function renderSelects(st) {
        var bands = Array.isArray(st.bands) ? st.bands : [];
        var modes = Array.isArray(st.modes) ? st.modes : [];
        var sig = bands.join(',') + '|' + modes.join(',') + '|' + locale;

        if (sig !== selectSig) {
            selectSig = sig;

            var bFrag = document.createDocumentFragment();
            var optAll = document.createElement('option');
            optAll.value = 'ALL';
            optAll.textContent = tr('bandAll');
            bFrag.appendChild(optAll);
            for (var i = 0; i < bands.length; i++) {
                var o = document.createElement('option');
                o.value = bands[i];
                o.textContent = bands[i];
                bFrag.appendChild(o);
            }
            el.bandSel.replaceChildren(bFrag);

            var mFrag = document.createDocumentFragment();
            var mAll = document.createElement('option');
            mAll.value = 'ALL';
            mAll.textContent = tr('modeAll');
            mFrag.appendChild(mAll);
            for (var j = 0; j < modes.length; j++) {
                var mo = document.createElement('option');
                mo.value = modes[j];
                mo.textContent = modes[j] === 'OTHER' ? '—' : modes[j];
                mFrag.appendChild(mo);
            }
            el.modeSel.replaceChildren(mFrag);

            if (band !== 'ALL' && bands.indexOf(band) < 0) {
                band = 'ALL';
            }
            if (mode !== 'ALL' && modes.indexOf(mode) < 0) {
                mode = 'ALL';
            }
        }

        el.bandSel.value = band;
        el.modeSel.value = mode;
    }

    function badgesOf(s) {
        var list = [];
        if (s.newDxcc) {
            list.push({ cls: 'newdxcc', text: tr('badgeNewDxcc') });
        }
        else if (s.newBand) {
            list.push({ cls: 'newband', text: tr('badgeNewBand') });
        }
        // 通联状态只看当前 spot 的波段：本波段通联过 = 已通联，否则 = 未通联。
        if (s.workedBand) {
            list.push({ cls: 'worked', text: tr('badgeWorked') });
        }
        else {
            list.push({ cls: 'unworked', text: tr('badgeUnworked') });
            // 新呼号：这个呼号在任何波段都没通联过；别的波段通联过、当前波段没通联的不算。
            if (s.newCall) {
                list.push({ cls: 'newcall', text: tr('badgeNewCall') });
            }
        }
        return list;
    }

    function makeCallLink(label, href, title) {
        var a = document.createElement('a');
        a.className = 'call-link';
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = label;
        a.title = title;
        // 点链接只打开查询页，不触发整行的 QSY；键盘回车同理。
        a.addEventListener('click', function (ev) {
            ev.stopPropagation();
        });
        a.addEventListener('keydown', function (ev) {
            ev.stopPropagation();
        });
        return a;
    }

    function buildRow(s) {
        // 整行可点做 QSY；行内还有 <a> 链接，所以用 div[role=button] 而不是 <button>（button 里不能嵌链接）。
        var row = document.createElement('div');
        row.className = 'spot';
        row.setAttribute('role', 'button');
        row.tabIndex = 0;
        row.title = tr('qsyTip');

        var line1 = document.createElement('div');
        line1.className = 'line1';
        var callText = String(s.call || '');
        line1.appendChild(makeSpan('call', callText));
        if (callText) {
            var qrz = makeCallLink('QRZ', 'https://www.qrz.com/db/' + encodeURIComponent(callText), tr('qrzLookup', { call: callText }));
            var hamqth = makeCallLink('HamQTH', 'https://www.hamqth.com/' + encodeURIComponent(callText), tr('hamqthLookup', { call: callText }));
            line1.appendChild(qrz);
            line1.appendChild(hamqth);
        }
        line1.appendChild(makeSpan('freq', fmtKhz(s.khz)));
        line1.appendChild(makeSpan('bm', (String(s.band || '').toLowerCase() + ' ' + (s.mode || 'OTHER')).trim()));
        var badges = badgesOf(s);
        for (var bi = 0; bi < badges.length; bi++) {
            line1.appendChild(makeSpan('badge ' + badges[bi].cls, badges[bi].text));
        }
        var time = makeSpan('time', fmtTime(s.time));
        time.title = fmtFull(s.time);
        line1.appendChild(time);
        row.appendChild(line1);

        var line2 = document.createElement('div');
        line2.className = 'line2';
        var flag = flagImage(s.iso);
        if (flag) {
            line2.appendChild(flag);
        }
        var country = makeSpan('country', '');
        if (s.iso) {
            country.appendChild(makeSpan('cc', s.iso));
        }
        country.appendChild(document.createTextNode(s.dxcc || s.country || '—'));
        line2.appendChild(country);
        if (s.comment) {
            var comment = makeSpan('comment', s.comment);
            comment.title = s.comment;
            line2.appendChild(comment);
        }
        row.appendChild(line2);

        row.addEventListener('click', function () {
            onQsy(s);
        });
        row.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter' || ev.key === ' ') {
                ev.preventDefault();
                onQsy(s);
            }
        });
        return row;
    }

    function visibleSpots(st) {
        var q = query.trim().toLowerCase();
        var spots = Array.isArray(st.spots) ? st.spots : [];
        return spots.filter(function (s) {
            if (tab === 'newdxcc' && !s.newDxcc) {
                return false;
            }
            if (onlyNew && !(s.newDxcc || s.newBand)) {
                return false;
            }
            if (band !== 'ALL' && s.band !== band) {
                return false;
            }
            if (mode !== 'ALL' && (s.mode || 'OTHER') !== mode) {
                return false;
            }
            if (q) {
                var hay = [s.call, s.dxcc, s.country, localCountry(s.iso), s.comment, s.spotter, s.band, s.mode]
                    .filter(Boolean).join(' ').toLowerCase();
                if (hay.indexOf(q) < 0) {
                    return false;
                }
            }
            return true;
        });
    }

    function renderList(st) {
        var rows = visibleSpots(st).slice(0, MAX_ROWS);
        var frag = document.createDocumentFragment();
        for (var i = 0; i < rows.length; i++) {
            frag.appendChild(buildRow(rows[i]));
        }
        el.list.replaceChildren(frag);
        el.empty.hidden = rows.length > 0;
        if (rows.length === 0) {
            el.empty.textContent = tr('empty');
        }
    }

    function render(st) {
        if (!st) {
            return;
        }
        renderChrome(st);
        renderSelects(st);

        var key = [
            tab, onlyNew ? 1 : 0, band, mode, query, locale,
            st.spotVersion, st.workedStamp, st.ctyReady ? 1 : 0,
            st.totals && st.totals.total,
            st.lastRefreshAt,
        ].join('|');
        if (key !== renderKey) {
            renderKey = key;
            renderList(st);
            reportHeight();
        }
    }

    function reportHeight() {
        try {
            var wrap = document.querySelector('.wrap');
            if (!wrap) {
                return;
            }
            var h = Math.ceil(wrap.getBoundingClientRect().height);
            if (h > 0 && Math.abs(h - lastHeight) >= 2) {
                lastHeight = h;
                if (sdk() && typeof sdk().resize === 'function') {
                    sdk().resize(h);
                }
            }
        }
        catch (e) {
            // ignore
        }
    }

    // ───────────────────────── 交互 ─────────────────────────

    async function onRefresh() {
        if (busy) {
            return;
        }
        busy = true;
        updateRefreshButton();
        try {
            var st = await invoke('refresh');
            if (st) {
                state = st;
                render(st);
            }
        }
        catch (error) {
            showError(errText(error));
        }
        finally {
            busy = false;
            updateRefreshButton();
        }
    }

    async function onQsy(spot) {
        try {
            await invoke('qsy', { khz: spot.khz });
            toast(tr('qsyOk', { khz: spot.khz }));
        }
        catch (error) {
            toast(tr('qsyFail', { msg: errText(error) }));
        }
    }

    async function poll() {
        if (busy) {
            return;
        }
        try {
            var st = await invoke('getState');
            if (st) {
                state = st;
                render(st);
            }
        }
        catch (error) {
            // 静默重试；用户点刷新会显示错误
        }
    }

    function bindEvents() {
        el.refresh.addEventListener('click', onRefresh);

        el.tabNewDxcc.addEventListener('click', function () {
            tab = 'newdxcc';
            render(state);
        });
        el.tabAll.addEventListener('click', function () {
            tab = 'all';
            render(state);
        });
        el.onlyNew.addEventListener('change', function () {
            onlyNew = !!el.onlyNew.checked;
            render(state);
        });
        el.bandSel.addEventListener('change', function () {
            band = el.bandSel.value || 'ALL';
            render(state);
        });
        el.modeSel.addEventListener('change', function () {
            mode = el.modeSel.value || 'ALL';
            render(state);
        });
        el.search.addEventListener('input', function () {
            query = el.search.value || '';
            render(state);
        });
        window.addEventListener('resize', reportHeight);
    }

    async function loadStrings(nextLocale) {
        locale = String(nextLocale || 'en');
        displayNames = null;
        countryCache = {};
        try {
            strings = await invoke('getLocaleStrings', { locale: locale });
        }
        catch (error) {
            strings = {};
        }
        applyStaticStrings();
    }

    async function init() {
        await sdk().ready;

        await loadStrings(sdk().locale || 'en');

        if (typeof sdk().onLocaleChange === 'function') {
            sdk().onLocaleChange(function (value) {
                var next = typeof value === 'string' ? value : ((value && (value.locale || (value.detail && value.detail.locale))) || sdk().locale || 'en');
                loadStrings(next).then(function () {
                    selectSig = '';
                    renderKey = '';
                    updateRefreshButton();
                    render(state);
                });
            });
        }

        bindEvents();
        updateRefreshButton();

        try {
            var st = await invoke('getState');
            if (st) {
                state = st;
                render(st);
            }
        }
        catch (error) {
            showError(errText(error));
        }

        setInterval(poll, POLL_MS);
        reportHeight();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    }
    else {
        init();
    }
})();
