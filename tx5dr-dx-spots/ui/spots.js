/**
 * DX Spots 面板前端。
 * 只通过 window.tx5dr.invoke 取数据（getState / refresh / qsy / getLocaleStrings），
 * 所有外部文本一律用 textContent 写入，不拼 HTML。
 */

const POLL_MS = 5000;
const MAX_ROWS = 500;

const el = {
    status: document.getElementById('status'),
    refresh: document.getElementById('refresh'),
    bandTabs: document.getElementById('bandTabs'),
    modeTabs: document.getElementById('modeTabs'),
    workedTabs: document.getElementById('workedTabs'),
    search: document.getElementById('search'),
    count: document.getElementById('count'),
    error: document.getElementById('error'),
    list: document.getElementById('list'),
    empty: document.getElementById('empty'),
    toast: document.getElementById('toast'),
};

let strings = {};
let state = null;
let locale = 'en';
let band = 'ALL';
let mode = 'ALL';
let worked = 'ALL';
let query = '';
let renderKey = '';
let tabSig = '';
let busy = false;
let toastTimer = 0;
let lastHeight = 0;

function invoke(action, data) {
    if (!window.tx5dr) {
        return Promise.reject(new Error('bridge unavailable'));
    }
    return window.tx5dr.ready.then(() => window.tx5dr.invoke(action, data));
}

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function tr(key, fallback) {
    const value = strings[key];
    return typeof value === 'string' && value ? value : (fallback ?? key);
}

function pad2(n) {
    return String(n).padStart(2, '0');
}

function fmtUtc(ms) {
    if (!ms) {
        return '';
    }
    const d = new Date(ms);
    return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function fmtUtcFull(ms) {
    if (!ms) {
        return '';
    }
    const d = new Date(ms);
    return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

function applyStaticStrings() {
    document.querySelectorAll('[data-i18n]').forEach((node) => {
        node.textContent = tr(node.getAttribute('data-i18n'), node.textContent);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
        node.placeholder = tr(node.getAttribute('data-i18n-placeholder'), node.placeholder);
    });
    el.search.placeholder = tr('search', el.search.placeholder);
    document.title = tr('dxSpotsTitle', document.title);
}

function makeTab(label, active, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `tab${active ? ' active' : ''}`;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
}

function pick(next, tabSigReset) {
    return () => {
        next();
        tabSigReset();
    };
}

function renderTabs() {
    const bands = state?.bands ?? [];
    const modes = state?.modes ?? [];
    const sig = `${locale}|${bands.join(',')}|${modes.join(',')}`;
    if (sig === tabSig) {
        return;
    }
    tabSig = sig;

    el.bandTabs.replaceChildren();
    el.bandTabs.appendChild(makeTab(tr('all', 'All'), band === 'ALL', pick(() => { band = 'ALL'; }, () => { tabSig = ''; render(); })));
    for (const b of bands) {
        el.bandTabs.appendChild(makeTab(b, band === b, pick(() => { band = b; }, () => { tabSig = ''; render(); })));
    }

    el.modeTabs.replaceChildren();
    el.modeTabs.appendChild(makeTab(tr('all', 'All'), mode === 'ALL', pick(() => { mode = 'ALL'; }, () => { tabSig = ''; render(); })));
    for (const m of modes) {
        el.modeTabs.appendChild(makeTab(m, mode === m, pick(() => { mode = m; }, () => { tabSig = ''; render(); })));
    }

    el.workedTabs.replaceChildren();
    el.workedTabs.appendChild(makeTab(tr('all', 'All'), worked === 'ALL', pick(() => { worked = 'ALL'; }, () => { tabSig = ''; render(); })));
    el.workedTabs.appendChild(makeTab(tr('unworked', 'Unworked'), worked === 'unworked', pick(() => { worked = 'unworked'; }, () => { tabSig = ''; render(); })));
    el.workedTabs.appendChild(makeTab(tr('worked', 'Worked'), worked === 'worked', pick(() => { worked = 'worked'; }, () => { tabSig = ''; render(); })));
}

function renderSpot(s) {
    const row = document.createElement('div');
    row.className = 'spot';
    row.title = tr('qsyTip', 'Click to QSY');

    const line1 = document.createElement('div');
    line1.className = 'line1';
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = fmtUtc(s.time);
    const call = document.createElement('span');
    call.className = 'call';
    call.textContent = s.call;
    const freq = document.createElement('span');
    freq.className = 'freq';
    freq.textContent = Number(s.khz).toFixed(1);
    const bandChip = document.createElement('span');
    bandChip.className = 'chip band';
    bandChip.textContent = s.band;
    const modeChip = document.createElement('span');
    modeChip.className = 'chip mode';
    modeChip.textContent = s.mode || 'OTHER';
    const badge = document.createElement('span');
    badge.className = `badge ${s.status || 'new'}`;
    badge.textContent = s.status === 'worked'
        ? tr('statusWorked', 'Worked')
        : (s.status === 'other' ? tr('statusOther', 'Other band') : tr('statusNew', 'New'));
    line1.append(time, call, freq, bandChip, modeChip, badge);

    const line2 = document.createElement('div');
    line2.className = 'line2';
    if (s.country) {
        const c = document.createElement('span');
        c.className = 'country';
        c.textContent = s.country;
        line2.appendChild(c);
    }
    if (s.comment) {
        const c = document.createElement('span');
        c.className = 'comment';
        c.textContent = s.comment;
        line2.appendChild(c);
    }
    if (s.spotter) {
        const c = document.createElement('span');
        c.className = 'spotter';
        c.textContent = `de ${s.spotter}`;
        line2.appendChild(c);
    }

    row.append(line1, line2);
    row.addEventListener('click', () => {
        void onQsy(s);
    });
    return row;
}

function updateStatus() {
    if (!state) {
        return;
    }
    el.status.textContent = state.lastRefreshAt
        ? tr('updatedAt', 'Updated {time} UTC').replace('{time}', fmtUtcFull(state.lastRefreshAt))
        : tr('loading', 'Loading…');
    el.error.textContent = state.lastError || '';
    el.error.title = state.lastError || '';
}

function render(force = false) {
    if (!state) {
        return;
    }
    renderTabs();
    updateStatus();
    const key = `${state.spotVersion}|${state.workedStamp}|${band}|${mode}|${worked}|${query}|${locale}`;
    if (!force && key === renderKey) {
        return;
    }
    renderKey = key;

    const q = query.trim().toUpperCase();
    const all = state.spots || [];
    const filtered = all.filter((s) => {
        if (band !== 'ALL' && s.band !== band) {
            return false;
        }
        if (mode !== 'ALL' && (s.mode || 'OTHER') !== mode) {
            return false;
        }
        if (worked === 'worked' && !s.worked) {
            return false;
        }
        if (worked === 'unworked' && s.worked) {
            return false;
        }
        if (q) {
            const hay = `${s.call} ${s.country || ''} ${s.comment || ''} ${s.spotter || ''}`.toUpperCase();
            if (!hay.includes(q)) {
                return false;
            }
        }
        return true;
    });

    const shown = filtered.slice(0, MAX_ROWS);
    const frag = document.createDocumentFragment();
    for (const s of shown) {
        frag.appendChild(renderSpot(s));
    }
    el.list.replaceChildren(frag);
    el.empty.hidden = filtered.length > 0;
    el.count.textContent = tr('count', 'Showing {shown} / {total} spots')
        .replace('{shown}', String(shown.length))
        .replace('{total}', String(filtered.length));
    reportHeight();
}

function flash(text) {
    el.toast.textContent = text;
    el.toast.hidden = false;
    el.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        el.toast.classList.remove('show');
        setTimeout(() => {
            el.toast.hidden = true;
        }, 220);
    }, 2200);
}

async function onQsy(s) {
    try {
        await invoke('qsy', { khz: s.khz });
        flash(tr('qsyOk', 'QSY to {khz} kHz').replace('{khz}', Number(s.khz).toFixed(1)));
    }
    catch (error) {
        flash(tr('qsyFail', 'QSY failed: {msg}').replace('{msg}', errText(error)));
    }
}

async function poll(forceRefresh) {
    try {
        const next = await invoke(forceRefresh ? 'refresh' : 'getState');
        state = next;
        if (band !== 'ALL' && !(state.bands || []).includes(band)) {
            band = 'ALL';
            tabSig = '';
        }
        if (mode !== 'ALL' && !(state.modes || []).includes(mode)) {
            mode = 'ALL';
            tabSig = '';
        }
        render();
    }
    catch (error) {
        el.status.textContent = '—';
        el.error.textContent = errText(error);
    }
}

function reportHeight() {
    const h = Math.ceil(document.body.scrollHeight);
    if (Math.abs(h - lastHeight) >= 4) {
        lastHeight = h;
        try {
            window.tx5dr?.resize?.(h + 2);
        }
        catch {
            // ignore
        }
    }
}

async function init() {
    try {
        locale = window.tx5dr?.locale || 'en';
        strings = (await invoke('getLocaleStrings', { locale })) || {};
    }
    catch {
        // 没有桥时用默认英文
    }
    applyStaticStrings();

    el.search.addEventListener('input', () => {
        query = el.search.value;
        render();
    });
    el.refresh.addEventListener('click', async () => {
        if (busy) {
            return;
        }
        busy = true;
        el.refresh.disabled = true;
        el.refresh.textContent = tr('refreshing', 'Refreshing…');
        try {
            await poll(true);
        }
        finally {
            busy = false;
            el.refresh.disabled = false;
            el.refresh.textContent = tr('refresh', 'Refresh');
        }
    });

    if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(() => reportHeight()).observe(document.body);
    }

    await poll(false);
    setInterval(() => {
        if (!document.hidden) {
            void poll(false);
        }
    }, POLL_MS);
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { void init(); });
}
else {
    void init();
}
