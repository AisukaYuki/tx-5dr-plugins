/**
 * WWA 面板前端。
 * 只通过 window.tx5dr.invoke 取数据（getState / refresh / qsy / getLocaleStrings）；
 * 所有外部文本（呼号、备注、操作员、spotter…）一律用 textContent 写入，不拼 HTML。
 */
(function () {
    'use strict';

    // 主页右侧面板（main-right）以 fillHeight 渲染：iframe 高度 = 面板高度。
    // 此时让整个页面撑满 iframe、列表占满剩余高度并内部滚动；
    // 被别处以自动高度（_autoHeight=1）嵌入时保持自然高度行为。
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
        cUnworked: $('cUnworked'),
        cWorked: $('cWorked'),
        cOnAir: $('cOnAir'),
        cSpots: $('cSpots'),
        refresh: $('refresh'),
        event: $('event'),
        error: $('error'),
        sources: $('sources'),
        myline: $('myline'),
        official: $('official'),
        tabAll: $('tabAll'),
        tabUnworked: $('tabUnworked'),
        tabWorked: $('tabWorked'),
        tAll: $('tAll'),
        tUnworked: $('tUnworked'),
        tWorked: $('tWorked'),
        onlyOnAir: $('onlyOnAir'),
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
    var tab = 'all';          // 'all' | 'unworked' | 'worked'
    var onlyOnAir = false;
    var band = 'ALL';
    var mode = 'ALL';
    var query = '';
    var selectSig = '';
    var busy = false;
    var toastTimer = 0;
    var lastHeight = 0;
    var DIGI_MODES = ['FT8', 'FT4', 'FT2', 'RTTY', 'PSK'];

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
                return vars[name] === undefined || vars[name] === null ? m : String(vars[name]);
            });
        }
        return text;
    }

    function errText(error) {
        if (!error) {
            return '';
        }
        if (typeof error === 'string') {
            return error;
        }
        return String(error.message || error.error || error);
    }

    async function invoke(action, data) {
        return sdk().invoke(action, data || {});
    }

    function setText(node, text) {
        if (node) {
            node.textContent = text === undefined || text === null ? '' : String(text);
        }
    }

    function fmtInt(n) {
        var v = Number(n);
        return Number.isFinite(v) ? v.toLocaleString('en-US') : '0';
    }

    function fmtKhz(khz) {
        var n = Number(khz);
        if (!Number.isFinite(n) || n <= 0) {
            return '';
        }
        return n >= 1000 ? (n / 1000).toFixed(3) + ' MHz' : n.toFixed(1) + ' kHz';
    }

    function fmtUtc(ms) {
        var n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) {
            return '—';
        }
        var d = new Date(n);
        function pad(x) {
            return x < 10 ? '0' + x : '' + x;
        }
        return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
    }

    function fmtUtcDateTime(ms) {
        var n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) {
            return '';
        }
        var d = new Date(n);
        function pad(x) {
            return x < 10 ? '0' + x : '' + x;
        }
        return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + 'Z';
    }

    function toast(text, isError) {
        el.toast.textContent = text;
        el.toast.className = 'toast' + (isError ? ' err' : '');
        el.toast.hidden = false;
        if (toastTimer) {
            clearTimeout(toastTimer);
        }
        toastTimer = setTimeout(function () {
            el.toast.hidden = true;
            toastTimer = 0;
        }, isError ? 7000 : 3500);
    }

    function applyStaticTexts() {
        var nodes = document.querySelectorAll('[data-i18n]');
        for (var i = 0; i < nodes.length; i++) {
            var key = nodes[i].getAttribute('data-i18n');
            if (key) {
                nodes[i].textContent = tr(key);
            }
        }
        if (document.title !== undefined) {
            document.title = tr('wwaTitle');
        }
        el.search.placeholder = tr('search');
        el.search.setAttribute('aria-label', tr('search'));
    }

    function scheduleResize() {
        if (document.documentElement.classList.contains('fill-height')) {
            return;
        }
        requestAnimationFrame(function () {
            try {
                var h = Math.ceil(document.documentElement.scrollHeight);
                if (h > 0 && h !== lastHeight) {
                    lastHeight = h;
                    sdk().resize(h);
                }
            }
            catch (e) {
                // ignore
            }
        });
    }

    // ───────────────────────── 过滤 ─────────────────────────

    function isDigiMode(m) {
        return DIGI_MODES.indexOf(m) >= 0;
    }

    function passMode(tm, sel) {
        if (sel === 'ALL') {
            return true;
        }
        if (sel === 'DIGI') {
            return isDigiMode(tm);
        }
        if (sel === 'OTHER') {
            return tm !== 'CW' && tm !== 'SSB' && !isDigiMode(tm);
        }
        return tm === sel;
    }

    function bandOrder(b) {
        var n = parseInt(String(b || ''), 10);
        return Number.isFinite(n) ? n : 0;
    }

    function fillSelect(sel, items, current) {
        sel.textContent = '';
        var found = false;
        for (var i = 0; i < items.length; i++) {
            var opt = document.createElement('option');
            opt.value = items[i].value;
            opt.textContent = items[i].label;
            sel.appendChild(opt);
            if (items[i].value === current) {
                found = true;
            }
        }
        sel.value = found ? current : 'ALL';
        return sel.value;
    }

    function buildSelects() {
        if (!state) {
            return;
        }
        var targets = state.targets || [];
        var bands = [];
        var seenBand = {};
        for (var i = 0; i < targets.length; i++) {
            var b = targets[i].band;
            if (b && !seenBand[b]) {
                seenBand[b] = 1;
                bands.push(b);
            }
        }
        bands.sort(function (a, b) {
            return bandOrder(b) - bandOrder(a);
        });

        var modeOrder = ['CW', 'SSB', 'FT8', 'FT4', 'FT2', 'RTTY', 'PSK', 'OTHER'];
        var present = {};
        var hasDigi = false;
        var hasOther = false;
        for (var j = 0; j < targets.length; j++) {
            var tm = targets[j].mode || 'OTHER';
            present[tm] = 1;
            if (isDigiMode(tm)) {
                hasDigi = true;
            }
            if (tm !== 'CW' && tm !== 'SSB' && !isDigiMode(tm)) {
                hasOther = true;
            }
        }
        var modes = [];
        if (hasDigi) {
            modes.push('DIGI');
        }
        for (var k = 0; k < modeOrder.length; k++) {
            if (present[modeOrder[k]]) {
                modes.push(modeOrder[k]);
            }
        }
        if (hasOther && modes.indexOf('OTHER') < 0) {
            modes.push('OTHER');
        }

        var sig = bands.join(',') + '|' + modes.join(',') + '|' + locale;
        if (sig === selectSig) {
            return;
        }
        selectSig = sig;

        var bandItems = [{ value: 'ALL', label: tr('bandAll') }];
        for (var x = 0; x < bands.length; x++) {
            bandItems.push({ value: bands[x], label: bands[x] });
        }
        band = fillSelect(el.bandSel, bandItems, band);

        var modeItems = [{ value: 'ALL', label: tr('modeAll') }];
        for (var y = 0; y < modes.length; y++) {
            modeItems.push({ value: modes[y], label: modes[y] });
        }
        mode = fillSelect(el.modeSel, modeItems, mode);
    }

    // ───────────────────────── 渲染 ─────────────────────────

    function renderSources() {
        el.sources.textContent = '';
        var list = (state && state.sources) || [];
        for (var i = 0; i < list.length; i++) {
            var s = list[i] || {};
            var span = document.createElement('span');
            var ok = !!s.ok;
            span.className = 'src ' + (ok ? 'ok' : (s.error ? 'fail' : ''));
            span.title = s.error || (s.at ? 'UTC ' + fmtUtc(s.at) : '');
            var dot = document.createElement('i');
            dot.className = 'dot';
            span.appendChild(dot);
            var text = document.createElement('span');
            text.textContent = (s.name || s.id || '') + ' ' + (ok ? tr('srcOk') : (s.error ? tr('srcFail') : tr('srcOff')));
            span.appendChild(text);
            el.sources.appendChild(span);
        }
    }

    function makeCallLink(call) {
        var a = document.createElement('a');
        a.className = 'call call-link';
        a.textContent = call;
        a.href = 'https://www.qrz.com/db/' + encodeURIComponent(call);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.title = tr('qrzLookup', { call: call });
        a.addEventListener('click', function (e) {
            e.stopPropagation();
        });
        return a;
    }

    function buildRow(t) {
        var row = document.createElement('div');
        row.className = 'spot' + (t.workedToday ? ' worked' : ' unworked');
        row.setAttribute('data-id', t.id);

        var line1 = document.createElement('div');
        line1.className = 'line1';

        line1.appendChild(makeCallLink(t.call));

        if (t.khz > 0) {
            var freq = document.createElement('span');
            freq.className = 'freq';
            freq.textContent = fmtKhz(t.khz);
            line1.appendChild(freq);
        }

        var bm = document.createElement('span');
        bm.className = 'bm';
        bm.textContent = (t.band || '?') + ' · ' + (t.mode || '?');
        line1.appendChild(bm);

        var badge = document.createElement('span');
        badge.className = 'badge ' + (t.workedToday ? 'worked' : 'unworked');
        badge.textContent = t.workedToday ? tr('badgeWorked') : tr('badgeUnworked');
        line1.appendChild(badge);

        if (t.newCall) {
            var ncb = document.createElement('span');
            ncb.className = 'badge new-call';
            ncb.textContent = tr('badgeNewCall');
            ncb.title = tr('newCallTip');
            line1.appendChild(ncb);
        }
        else if (t.newOnBand) {
            var nbb = document.createElement('span');
            nbb.className = 'badge new-band';
            nbb.textContent = tr('badgeNewBand');
            nbb.title = tr('newBandTip');
            line1.appendChild(nbb);
        }

        var stamp = t.kind === 'spot' ? t.timeText : '';
        if (stamp) {
            // timeText 形如 "2026/01/16 12:03 UTC"：行内只显示 HH:MM UTC
            var m = /(\d{1,2}:\d{2})/.exec(stamp);
            var time = document.createElement('span');
            time.className = 'time';
            time.textContent = m ? m[1] + ' UTC' : stamp;
            time.title = stamp;
            line1.appendChild(time);
        }

        row.appendChild(line1);

        var line2 = document.createElement('div');
        line2.className = 'line2';

        var tag = document.createElement('span');
        tag.className = 'tag ' + (t.kind === 'onair' ? 'tag-onair' : 'tag-spot');
        tag.textContent = t.kind === 'onair' ? tr('tagOnAir') : tr('tagSpot');
        line2.appendChild(tag);

        if (t.kind === 'onair') {
            if (t.operator) {
                var op = document.createElement('span');
                op.className = 'extra';
                op.textContent = tr('opLabel', { op: t.operator });
                line2.appendChild(op);
            }
        }
        else {
            if (t.spotter) {
                var sp = document.createElement('span');
                sp.className = 'extra';
                sp.textContent = tr('spotterLabel', { call: t.spotter });
                line2.appendChild(sp);
            }
            if (t.comment) {
                var cm = document.createElement('span');
                cm.className = 'extra comment';
                cm.textContent = t.comment;
                line2.appendChild(cm);
            }
        }
        row.appendChild(line2);

        // 参考 WWDigi「本波段新台 / 已通联划线」的思路：这里显示这个呼号今天所有已通的「波段 模式」格。
        // 每日标记按具体模式算（FT8/FT4/FT2/RTTY/PSK/CW/SSB 各自独立），FT8 通了不会让 FT4 变已通。
        var cells = Array.isArray(t.todayCells) ? t.todayCells : [];
        var line3 = document.createElement('div');
        line3.className = 'line3';
        var todayTag = document.createElement('span');
        todayTag.className = 'today-label';
        todayTag.textContent = tr('todayLabel');
        line3.appendChild(todayTag);
        if (cells.length) {
            for (var c = 0; c < cells.length; c++) {
                var cell = document.createElement('span');
                cell.className = 'today-cell';
                cell.textContent = cells[c];
                line3.appendChild(cell);
            }
        }
        else {
            var none = document.createElement('span');
            none.className = 'today-none';
            none.textContent = tr('todayNone');
            line3.appendChild(none);
        }
        row.appendChild(line3);

        if (t.kind === 'spot' && t.khz > 0) {
            row.classList.add('qsy');
            row.tabIndex = 0;
            row.setAttribute('role', 'button');
            row.title = tr('qsyTip');
            row.addEventListener('click', function () {
                doQsy(t);
            });
            row.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    doQsy(t);
                }
            });
        }
        return row;
    }

    function render() {
        if (!state) {
            return;
        }
        var targets = state.targets || [];
        var totals = state.totals || {};
        var my = state.my || {};
        var ops = state.operatorCalls || [];
        var callsign = state.callsign || (ops.length ? ops.join(' · ') : '');

        setText(el.operator, callsign || tr('noCallsign'));
        setText(el.cUnworked, fmtInt(totals.unworked || 0));
        setText(el.cWorked, fmtInt(totals.worked || 0));
        setText(el.cOnAir, fmtInt(totals.onair || 0));
        setText(el.cSpots, fmtInt(totals.spots || 0));

        var workedCount = 0;
        for (var t = 0; t < targets.length; t++) {
            if (targets[t].workedToday) {
                workedCount++;
            }
        }
        setText(el.tAll, fmtInt(targets.length));
        setText(el.tUnworked, fmtInt(targets.length - workedCount));
        setText(el.tWorked, fmtInt(workedCount));

        el.tabAll.className = 'tab' + (tab === 'all' ? ' active' : '');
        el.tabUnworked.className = 'tab' + (tab === 'unworked' ? ' active' : '');
        el.tabWorked.className = 'tab' + (tab === 'worked' ? ' active' : '');

        var ev = state.event || {};
        if (ev.title) {
            setText(el.event, ev.live ? ev.title : tr('eventIdle', { title: ev.title }));
        }
        else {
            setText(el.event, '');
        }
        setText(el.error, state.lastError || '');

        renderSources();

        var myText = '';
        if (my.readErrors) {
            myText = tr('myToday', { cells: my.todayCells || 0, points: my.todayPoints || 0, calls: my.todayCalls || 0 });
        }
        else {
            myText = tr('myToday', { cells: my.todayCells || 0, points: my.todayPoints || 0, calls: my.todayCalls || 0 });
        }
        setText(el.myline, myText);

        var official = state.official;
        if (official) {
            el.official.className = 'official has';
            setText(el.official, tr('officialLine', {
                rank: official.rank,
                total: official.total,
                points: official.points,
                qso: official.qso,
                modes: official.modes,
                bands: official.bands,
            }));
        }
        else if (state.officialError) {
            el.official.className = 'official';
            setText(el.official, tr('officialError', { msg: state.officialError }));
        }
        else {
            el.official.className = 'official';
            setText(el.official, tr('officialNone'));
        }

        // 过滤
        var filtered = [];
        var q = query.toUpperCase();
        for (var i = 0; i < targets.length; i++) {
            var item = targets[i];
            if (tab === 'unworked' && item.workedToday) {
                continue;
            }
            if (tab === 'worked' && !item.workedToday) {
                continue;
            }
            if (onlyOnAir && item.kind !== 'onair') {
                continue;
            }
            if (band !== 'ALL' && item.band !== band) {
                continue;
            }
            if (!passMode(item.mode || 'OTHER', mode)) {
                continue;
            }
            if (q) {
                var hay = [item.call, item.operator, item.spotter, item.comment, item.band, item.mode]
                    .join(' ')
                    .toUpperCase();
                if (hay.indexOf(q) < 0) {
                    continue;
                }
            }
            filtered.push(item);
        }

        el.list.textContent = '';
        var frag = document.createDocumentFragment();
        var shown = Math.min(filtered.length, MAX_ROWS);
        for (var r = 0; r < shown; r++) {
            frag.appendChild(buildRow(filtered[r]));
        }
        el.list.appendChild(frag);
        el.empty.hidden = filtered.length > 0;

        var footText = tr('foot', { time: fmtUtc(state.lastRefreshAt), today: state.today || '' });
        if (filtered.length > shown) {
            footText += ' · ' + tr('count', { shown: shown, total: filtered.length });
        }
        setText(el.foot, footText);

        scheduleResize();
    }

    // ───────────────────────── 动作 ─────────────────────────

    async function doQsy(t) {
        if (!t || !(t.khz > 0)) {
            return;
        }
        try {
            await invoke('qsy', { khz: t.khz });
            toast(tr('qsyOk', { khz: Number(t.khz).toFixed(1) }), false);
        }
        catch (error) {
            toast(tr('qsyFail', { msg: errText(error) }), true);
        }
    }

    async function loadState() {
        var next = await invoke('getState');
        state = next;
        buildSelects();
        render();
    }

    async function onRefresh() {
        if (busy) {
            return;
        }
        busy = true;
        el.refresh.disabled = true;
        el.refresh.textContent = tr('refreshing');
        try {
            var next = await invoke('refresh');
            state = next;
            buildSelects();
            render();
        }
        catch (error) {
            setText(el.error, errText(error));
        }
        finally {
            busy = false;
            el.refresh.disabled = false;
            el.refresh.textContent = tr('refresh');
        }
    }

    function onLocaleChanged(nextLocale) {
        locale = String(nextLocale || 'en');
        invoke('getLocaleStrings', { locale: locale })
            .then(function (s) {
                strings = s || {};
                applyStaticTexts();
                buildSelects();
                render();
            })
            .catch(function () {
                // ignore
            });
    }

    function wire() {
        el.tabAll.addEventListener('click', function () {
            tab = 'all';
            render();
        });
        el.tabUnworked.addEventListener('click', function () {
            tab = 'unworked';
            render();
        });
        el.tabWorked.addEventListener('click', function () {
            tab = 'worked';
            render();
        });
        el.onlyOnAir.addEventListener('change', function () {
            onlyOnAir = el.onlyOnAir.checked;
            render();
        });
        el.bandSel.addEventListener('change', function () {
            band = el.bandSel.value || 'ALL';
            render();
        });
        el.modeSel.addEventListener('change', function () {
            mode = el.modeSel.value || 'ALL';
            render();
        });
        el.search.addEventListener('input', function () {
            query = el.search.value.trim();
            render();
        });
        el.refresh.addEventListener('click', onRefresh);
        window.addEventListener('resize', scheduleResize);
    }

    async function init() {
        try {
            await sdk().ready;
            locale = String(sdk().locale || 'en');
            try {
                strings = (await invoke('getLocaleStrings', { locale: locale })) || {};
            }
            catch (error) {
                strings = {};
            }
            applyStaticTexts();
            wire();
            try {
                if (typeof sdk().onLocaleChange === 'function') {
                    sdk().onLocaleChange(onLocaleChanged);
                }
            }
            catch (error) {
                // ignore
            }
            await loadState();
            setInterval(function () {
                if (document.hidden) {
                    return;
                }
                invoke('getState')
                    .then(function (next) {
                        if (!next) {
                            return;
                        }
                        state = next;
                        buildSelects();
                        render();
                    })
                    .catch(function () {
                        // 轮询失败不打扰；下次再试
                    });
            }, POLL_MS);
        }
        catch (error) {
            setText(el.error, errText(error));
            setText(el.empty, errText(error));
            el.empty.hidden = false;
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    }
    else {
        init();
    }
})();
