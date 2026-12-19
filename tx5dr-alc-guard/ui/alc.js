/**
 * ALC 指示浮层。
 *
 * 只做一件事：每 400ms 问一次服务端要状态，然后把数字和进度条画出来。
 * 数据来自 onLoad 里 registerPageHandler 的 'getStatus'。
 */

const POLL_MS = 400;

const el = {
    dot: document.getElementById('dot'),
    state: document.getElementById('state'),
    gain: document.getElementById('gain'),
    current: document.getElementById('current'),
    avg: document.getElementById('avg'),
    target: document.getElementById('target'),
    max: document.getElementById('max'),
    fill: document.getElementById('fill'),
    markTarget: document.getElementById('markTarget'),
    markMax: document.getElementById('markMax'),
};

let strings = {};
let scaleMax = 10;
let timer = null;

function tr(key, fallback) {
    return strings[key] ?? fallback;
}

async function invoke(action, data) {
    if (!window.tx5dr) {
        throw new Error('Bridge SDK not available');
    }
    await window.tx5dr.ready;
    return window.tx5dr.invoke(action, data);
}

async function loadStrings() {
    try {
        const locale = window.tx5dr?.locale || 'en';
        strings = (await invoke('getLocaleStrings', { locale })) || {};
    }
    catch {
        strings = {};
    }
    document.querySelectorAll('[data-i18n]').forEach((node) => {
        node.textContent = tr(node.getAttribute('data-i18n'), node.textContent);
    });
}

function fmt(value, digits = 1) {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? number.toFixed(digits) : '—';
}

function render(status) {
    if (!status) {
        return;
    }
    const max = Number(status.maxPercent) || 5;
    const target = Number(status.targetPercent) || 0.8;
    // 进度条量程取上限的两倍，这样 5% 的刻度正好在中间，超了看得见。
    scaleMax = Math.max(max * 2, 1);

    const current = status.alcPercent;
    const pct = Number.isFinite(current) ? current : null;

    el.dot.classList.toggle('tx', status.txActive === true);
    el.state.textContent = status.txActive
        ? tr('alcStateTx', 'Transmitting')
        : tr('alcStateIdle', 'Idle');
    el.gain.textContent = `${fmt(status.gainDb)} dB`;

    el.current.textContent = pct === null ? '—' : fmt(pct, 2);
    el.avg.textContent = status.averagePercent === null || status.averagePercent === undefined
        ? '—'
        : `${fmt(status.averagePercent, 2)}%`;
    el.target.textContent = `${fmt(target, 2)}%`;
    el.max.textContent = `${fmt(max, 2)}%`;

    const ratio = pct === null ? 0 : Math.max(0, Math.min(1, pct / scaleMax));
    el.fill.style.width = `${(ratio * 100).toFixed(1)}%`;
    el.fill.classList.toggle('warn', pct !== null && pct > target && pct <= max);
    el.fill.classList.toggle('danger', pct !== null && pct > max);

    el.markTarget.style.left = `${Math.min(99, (target / scaleMax) * 100).toFixed(1)}%`;
    el.markMax.style.left = `${Math.min(99, (max / scaleMax) * 100).toFixed(1)}%`;
}

async function poll() {
    try {
        render(await invoke('getStatus', {}));
    }
    catch {
        // 宿主还没准备好，下一轮再试
    }
}

async function start() {
    await loadStrings();
    await poll();
    timer = setInterval(poll, POLL_MS);
}

document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        clearInterval(timer);
        timer = null;
    }
    else if (!timer) {
        timer = setInterval(poll, POLL_MS);
    }
});

start();
