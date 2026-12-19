/**
 * CQ WW CW 面板。
 * 发宏前先显示完整报文，确认后才发；发报同时按软件里的 Web 侧音设置合成侧音。
 */

const POLL_MS = 3000;

const SIDETONE_KEYS = {
    enabled: 'tx5dr_cw_sidetone_enabled',
    frequency: 'tx5dr_cw_sidetone_frequency',
    volume: 'tx5dr_cw_sidetone_volume',
};

const MORSE = {
    A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....',
    I: '..', J: '.---', K: '-.-', L: '.-..', M: '--', N: '-.', O: '---', P: '.--.',
    Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-',
    Y: '-.--', Z: '--..',
    0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-',
    5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.',
    '.': '.-.-.-', ',': '--..--', '?': '..--..', '/': '-..-.', '=': '-...-',
    '+': '.-.-.', '-': '-....-', ':': '---...', "'": '.----.', '!': '-.-.--',
};

const el = {
    stats: document.getElementById('stats'),
    call: document.getElementById('call'),
    zone: document.getElementById('zone'),
    spotList: document.getElementById('spotList'),
    bandTabs: document.getElementById('bandTabs'),
    spotStatus: document.getElementById('spotStatus'),
    logList: document.getElementById('logList'),
    toast: document.getElementById('toast'),
    preview: document.getElementById('preview'),
    previewText: document.getElementById('previewText'),
    callHint: document.getElementById('callHint'),
    callBubble: document.getElementById('callBubble'),
    suggest: document.getElementById('callSuggest'),
};

let strings = {};
let settings = { myCall: 'BGXX', cqZone: '24' };
let selected = null;
let timer = null;
let toastTimer = null;
let wpm = 20;

// ── Web 侧音（和 CW 面板同一套 localStorage 设置）──

let audioContext = null;
let toneTimers = [];

function sidetoneConfig() {
    let enabled = true;
    let frequency = 700;
    let volume = 0.3;
    try {
        enabled = localStorage.getItem(SIDETONE_KEYS.enabled) !== 'false';
        const f = Number(localStorage.getItem(SIDETONE_KEYS.frequency));
        if (Number.isFinite(f) && f > 0) {
            frequency = Math.max(300, Math.min(1200, f));
        }
        const v = Number(localStorage.getItem(SIDETONE_KEYS.volume));
        if (Number.isFinite(v) && v > 0) {
            volume = Math.max(0.05, Math.min(1, v));
        }
    }
    catch {
        // 读不到就用默认值
    }
    return { enabled, frequency, volume };
}

function morseSchedule(text, speed) {
    const unit = 1200 / Math.max(5, Number(speed) || 20);
    const seq = [];
    const words = String(text).toUpperCase().split(/\s+/).filter(Boolean);
    words.forEach((word, wordIndex) => {
        for (let i = 0; i < word.length; i += 1) {
            const code = MORSE[word[i]];
            if (!code) {
                continue;
            }
            for (let k = 0; k < code.length; k += 1) {
                seq.push({ on: true, ms: (code[k] === '.' ? 1 : 3) * unit });
                if (k < code.length - 1) {
                    seq.push({ on: false, ms: unit });
                }
            }
            if (i < word.length - 1) {
                seq.push({ on: false, ms: 3 * unit });
            }
        }
        if (wordIndex < words.length - 1) {
            seq.push({ on: false, ms: 7 * unit });
        }
    });
    return seq;
}

function stopSidetone() {
    toneTimers.forEach((id) => clearTimeout(id));
    toneTimers = [];
    if (audioContext) {
        audioContext.close().catch(() => undefined);
        audioContext = null;
    }
}

function playSidetone(text) {
    const config = sidetoneConfig();
    if (!config.enabled) {
        return;
    }
    const seq = morseSchedule(text, wpm);
    if (!seq.length) {
        return;
    }
    stopSidetone();
    try {
        audioContext = new AudioContext();
    }
    catch {
        return;
    }
    const ctx = audioContext;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = config.frequency;
    gain.gain.value = 0;
    osc.connect(gain);
    gain.connect(ctx.destination);

    let cursor = ctx.currentTime + 0.02;
    const start = cursor;
    for (const segment of seq) {
        const seconds = segment.ms / 1000;
        if (segment.on) {
            const rise = Math.min(0.005, seconds / 3);
            gain.gain.setValueAtTime(0, cursor);
            gain.gain.linearRampToValueAtTime(config.volume, cursor + rise);
            gain.gain.setValueAtTime(config.volume, cursor + seconds - rise);
            gain.gain.linearRampToValueAtTime(0, cursor + seconds);
        }
        cursor += seconds;
    }
    osc.start(start);
    osc.stop(cursor + 0.05);
    const id = setTimeout(() => {
        try {
            osc.disconnect();
            gain.disconnect();
        }
        catch {
            // ignore
        }
    }, (cursor - start) * 1000 + 300);
    toneTimers.push(id);
}

// ── 桥接 ──

function tr(key, fallback) {
    return strings[key] ?? fallback;
}

function invoke(action, data) {
    if (!window.tx5dr) {
        return Promise.reject(new Error('Bridge SDK not available'));
    }
    return window.tx5dr.ready.then(() => window.tx5dr.invoke(action, data));
}

function toast(message, isError = false) {
    el.toast.textContent = message;
    el.toast.classList.toggle('error', isError);
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 4000);
}

async function loadStrings() {
    try {
        strings = (await invoke('getLocaleStrings', { locale: window.tx5dr?.locale || 'en' })) || {};
    }
    catch {
        strings = {};
    }
    document.querySelectorAll('[data-i18n]').forEach((node) => {
        node.textContent = tr(node.getAttribute('data-i18n'), node.textContent);
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((node) => {
        node.placeholder = tr(node.getAttribute('data-i18n-placeholder'), node.placeholder);
    });
}

// ── 报文（按 N1MM 分组）──

/**
 * 参考 N1MM：RUN / S&P 两套功能键，通用短码常驻。
 * {ZONE} 永远是「我的 CQ 分区」；输入框里的分区只用于记录对方 zone。
 */
function macroBanks() {
    return {
        RUN: [
            { key: 'F1', label: tr('cqwwCq', 'CQ'), text: settings.cqTemplate || 'CQ TEST {MYCALL}' },
            // 交换内容走设置里的模板，改 5NN 之类的直接生效。
            { key: 'F2', label: tr('cqwwRunExchange', '交换'), text: settings.replyTemplate || '{HISCALL} 599 {ZONE}' },
            { key: 'F3', label: tr('cqwwTuCq', 'TU CQ'), text: 'TU CQ TEST {MYCALL}' },
        ],
        SP: [
            { key: 'F1', label: tr('cqwwMyCall', '我的呼号'), text: '{MYCALL}' },
            { key: 'F2', label: tr('cqwwRunExchange', '交换'), text: settings.exchangeTemplate || '599 {ZONE}' },
            { key: 'F3', label: 'TU', text: 'TU' },
        ],
    };
}

function generalMacros() {
    return [
        { key: 'F5', label: 'AGN?', text: 'AGN?' },
        { key: 'F6', label: 'NR?', text: 'NR?' },
        { key: 'F7', label: 'CALL?', text: 'CALL?' },
        { key: '', label: '?', text: '?' },
        { key: '', label: 'QRZ?', text: 'QRZ?' },
        { key: '', label: 'R', text: 'R' },
        { key: '', label: 'CL', text: 'CL' },
        { key: '', label: 'AS', text: 'AS' },
    ];
}

let macroMode = 'RUN';

function renderMacros() {
    const host = document.getElementById('macros');
    host.textContent = '';

    const appendMacro = (macro) => {
        const button = document.createElement('button');
        const key = document.createElement('span');
        key.className = 'key';
        key.textContent = macro.key || '';
        const label = document.createElement('span');
        label.className = 'mlabel';
        label.textContent = macro.label;
        button.append(key, label);
        button.addEventListener('click', () => sendNow(macro.text));
        host.append(button);
    };

    for (const macro of macroBanks()[macroMode]) {
        appendMacro(macro);
    }

    const heading = document.createElement('div');
    heading.className = 'group-title';
    heading.textContent = tr('cqwwGeneral', '通用');
    host.append(heading);
    for (const macro of generalMacros()) {
        appendMacro(macro);
    }
}

/** 只展开呼号相关占位符；{ZONE} 固定用我的分区。 */
function expand(text) {
    const call = el.call.value.trim().toUpperCase();
    return text
        .replace(/\{MYCALL\}/gi, settings.myCall)
        .replace(/\{HISCALL\}/gi, call)
        .replace(/\{ZONE\}/gi, settings.cqZone)
        .replace(/\{TRST\}/gi, '599')
        .replace(/\{RRST\}/gi, '599')
        .replace(/\s+/g, ' ')
        .trim();
}

/** 只显示实际发出去的那条，纯回显。 */
function showLastSent(text) {
    el.previewText.textContent = text;
}

/** 只停发射和侧音，不报文。 */
function stopTransmission() {
    stopSidetone();
    invoke('stopCw', {}).catch(() => undefined);
}

/**
 * 唯一发报入口：按下即发。
 * 只有模板用到 {HISCALL} 时才检查输入框，其它按钮不受影响。
 */
function sendNow(template) {
    const call = el.call.value.trim().toUpperCase();
    if (/\{HISCALL\}/i.test(template) && !call) {
        toast(tr('cqwwNeedCall', '先填呼号'), true);
        return;
    }
    const body = expand(template);
    if (!body) {
        return;
    }
    showLastSent(body);
    playSidetone(body);
    invoke('sendText', { text: body, hisCall: call }).catch((error) => {
        toast(String(error?.message || error), true);
    });
}

// ── 渲染 ──

function renderStats(stats, score, rate) {
    let text = `${tr('cqwwQsos', 'QSOs')} ${stats.qsos} · `
        + `${tr('cqwwZones', 'Zones')} ${stats.zones} · `
        + `${tr('cqwwCountries', 'Countries')} ${stats.countries}`
        + (score ? ` · ${score.points} × ${score.multipliers} = ${score.score}` : '');
    if (rate?.last10) {
        text += ` · ${rate.last10}/hr`;
    }
    el.stats.textContent = text;
}

const BAND_ORDER = ['160M', '80M', '40M', '20M', '15M', '10M'];

function renderBandTabs(spots) {
    const counts = new Map();
    for (const spot of spots) {
        const band = spot.band || '??';
        counts.set(band, (counts.get(band) ?? 0) + 1);
    }
    const tabs = [{ id: 'ALL', label: 'ALL', count: spots.length }];
    for (const band of BAND_ORDER) {
        if (counts.has(band)) {
            tabs.push({ id: band, label: band, count: counts.get(band) });
        }
    }
    el.bandTabs.textContent = '';
    for (const tab of tabs) {
        const button = document.createElement('button');
        button.textContent = `${tab.label} ${tab.count}`;
        if (tab.id === activeBand) {
            button.classList.add('active');
        }
        button.addEventListener('click', () => {
            activeBand = tab.id;
            renderSpots(lastSpots);
        });
        el.bandTabs.append(button);
    }
}

function renderSpots(spots) {
    lastSpots = spots;
    let visible = hideSameCountry ? spots.filter((spot) => !spot.sameCountry) : spots;
    if (spotFilter === 'new') {
        visible = visible.filter((spot) => spot.newCountry || spot.newZone);
    }
    else if (spotFilter === 'points') {
        // 纯涨分：地区/分区已经拿过（不是新倍率），但这个呼号本波段还没通 → 每次都算分。
        visible = visible.filter((spot) => !spot.newCountry && !spot.newZone && !spot.dupBand && !spot.sameCountry);
    }
    // 新国家 > 新分区 > 其余，组内保持原时间顺序（稳定排序）。
    const rank = (spot) => (spot.newCountry ? 0 : spot.newZone ? 1 : 2);
    visible = [...visible].sort((a, b) => rank(a) - rank(b));
    renderBandTabs(visible);
    el.spotList.textContent = '';

    const shown = activeBand === 'ALL' ? visible : visible.filter((spot) => spot.band === activeBand);
    if (!shown.length) {
        const empty = document.createElement('div');
        empty.className = 'row';
        empty.textContent = tr('cqwwEmpty', 'No spots yet');
        el.spotList.append(empty);
        return;
    }
    for (const spot of shown) {
        renderSpotRow(spot);
    }
}

function renderSpotRow(spot) {
    {
        const row = document.createElement('div');
        row.className = 'row'
            + (selected && selected.call === spot.call && selected.band === spot.band ? ' selected' : '')
            + (spot.newCountry ? ' new-country' : '')
            + (spot.dx ? ' dx' : '');

        // Windows 不渲染 emoji 国旗（区域指示符被字体省略），改用图片；
        // 加载失败就退回 ISO 两字母，至少能看出是哪国。
        const flag = document.createElement('span');
        flag.className = 'flag';
        if (spot.iso) {
            const img = document.createElement('img');
            img.className = 'flag-img';
            img.src = `https://flagcdn.com/20x15/${String(spot.iso).toLowerCase()}.png`;
            img.alt = spot.iso;
            img.loading = 'lazy';
            img.referrerPolicy = 'no-referrer';
            img.addEventListener('error', () => {
                flag.textContent = spot.iso;
                flag.classList.add('flag-text');
            });
            flag.append(img);
        }
        else {
            flag.classList.add('flag-text');
            flag.textContent = '·';
        }

        const band = document.createElement('span');
        band.className = 'band';
        band.textContent = spot.band;

        const call = document.createElement('span');
        call.className = 'call';
        call.textContent = spot.call;

        const freq = document.createElement('span');
        freq.className = 'freq';
        freq.textContent = spot.khz.toFixed(1);

        const country = document.createElement('span');
        country.className = 'country';
        country.textContent = spot.country || '';

        const flags = document.createElement('span');
        flags.className = 'flags';
        // 服务端字段是 dupBand（本波段已通）；spot.dupe 是旧版字段，兼容一下。
        if (spot.dupBand || spot.dupe) {
            const tag = document.createElement('span');
            tag.className = 'tag dupe';
            tag.textContent = tr('cqwwDupe', 'DUPE');
            flags.append(tag);
        }
        else {
            if (spot.newCountry) {
                const tag = document.createElement('span');
                tag.className = 'tag new';
                tag.textContent = tr('cqwwNewCountry', 'NEW');
                flags.append(tag);
            }
            if (spot.newZone) {
                const tag = document.createElement('span');
                tag.className = 'tag zone';
                tag.textContent = 'Z';
                tag.title = 'CQ ' + spot.prefixZone;
                flags.append(tag);
            }
        }

        row.append(flag, band, call, freq, country, flags);
        row.addEventListener('click', () => { void selectSpot(spot); });
        el.spotList.append(row);
    }
}

function renderLog(list) {
    el.logList.textContent = '';
    for (const qso of list) {
        const row = document.createElement('div');
        row.className = 'row';

        const call = document.createElement('span');
        call.className = 'call';
        call.textContent = qso.call;

        const band = document.createElement('span');
        band.className = 'band';
        band.textContent = qso.band || '';

        const zone = document.createElement('span');
        zone.className = 'freq';
        zone.textContent = qso.zone || '';

        const del = document.createElement('button');
        del.className = 'ghost';
        del.textContent = '×';
        del.addEventListener('click', async () => {
            await invoke('deleteQSO', { id: qso.id });
            await refresh();
        });

        row.append(call, band, zone, del);
        el.logList.append(row);
    }
}

let callBubbleText = '';

/** 气泡内容：本波段是否已通 + 各波段（与分区）明细。 */
function buildCallBubble(hit, isDupe) {
    const detail = [...new Set((hit.worked || []).map((w) => `${w.band}${w.zone ? `(${w.zone})` : ''}`))]
        .join('  ');
    const head = isDupe ? `本波段 ${hit.currentBand || ''} 已通` : '通联过';
    return `${head}：${detail}`;
}

function showCallBubble() {
    if (!callBubbleText) {
        return;
    }
    const rect = el.call.getBoundingClientRect();
    el.callBubble.textContent = callBubbleText;
    el.callBubble.style.left = `${Math.round(rect.left)}px`;
    el.callBubble.style.top = `${Math.round(rect.bottom + 2)}px`;
    el.callBubble.style.minWidth = `${Math.round(rect.width)}px`;
    el.callBubble.hidden = false;
}

function hideCallBubble() {
    el.callBubble.hidden = true;
    el.callBubble.textContent = '';
}

let lookupTimer = null;
/** 用户手动改过分区后，就不再被前缀结果覆盖，直到换呼号。 */
let zoneTouched = false;
/** 同国 QSO 是 0 分，默认隐藏；按钮可临时显示。 */
let hideSameCountry = true;
/** 波段分页：'ALL' 或具体波段。 */
let activeBand = 'ALL';
let lastSpots = [];
// 筛选：all 全部 / new 新倍率 / points 纯积分（已通地区、本波段没通过、能得分）
let spotFilter = 'all';
// 上一次渲染用的「数据指纹」：spot 版本 + QSO 数。不变就不重画，避免列表每 3 秒闪。
let lastSpotKey = '';

async function lookupCallInfo(call) {
    try {
        const hit = await invoke('lookupCall', { call });
        if (!hit) {
            el.callHint.hidden = true;
            return;
        }
        const zone = hit.cqZone ?? '?';
        const workedBands = [...new Set((hit.worked || []).map((w) => w.band))];
        const isDupe = Boolean(hit.dupThisBand);
        const isWorked = workedBands.length > 0;

        el.callHint.textContent = `${hit.iso || hit.country || ''} · CQ ${zone}`;
        el.callHint.className = 'hint-line';
        el.callHint.hidden = false;

        // 输入框描边：红=本波段已通，橙=别的波段通过，绿=新台。
        el.call.classList.remove('dupe', 'worked', 'new');
        el.call.classList.add(isDupe ? 'dupe' : isWorked ? 'worked' : 'new');

        // 通联过的台准备一份气泡，悬停/聚焦时显示。
        callBubbleText = isWorked
            ? buildCallBubble(hit, isDupe)
            : '';
        hideCallBubble();
        // 呼号一变就跟着刷新；只有用户手动改过分区才保留他的值。
        if (!zoneTouched && hit.cqZone) {
            el.zone.value = String(hit.cqZone);
        }
    }
    catch {
        el.callHint.hidden = true;
    }
}

async function selectSpot(spot) {
    selected = spot;
    el.call.value = spot.call;
    zoneTouched = false;
    void lookupCallInfo(spot.call);
    try {
        await invoke('qsy', { khz: spot.khz });
        toast(`${spot.call} ${spot.khz.toFixed(1)}`);
    }
    catch (error) {
        toast(String(error?.message || error), true);
    }
    await refresh();
}

async function refresh() {
    try {
        const state = await invoke('getState', {});
        settings = state.settings || settings;
        if (Number.isFinite(state.wpm) && state.wpm > 0) {
            wpm = state.wpm;
        }
        renderStats(state.stats, state.score, state.rate);
        const spotKey = `${state.spotVersion ?? 0}|${state.stats?.qsos ?? 0}`;
        if (spotKey !== lastSpotKey) {
            lastSpotKey = spotKey;
            renderSpots(state.spots || []);
        }
        renderLog(state.log || []);
        const cluster = state.cluster;
        const clusterTag = cluster?.enabled
            ? (cluster.connected ? `CLU ${cluster.spots}` : 'CLU ✕')
            : '';
        el.spotStatus.textContent = state.lastSpotError
            ? `✕ ${state.lastSpotError}`
            : [clusterTag, state.lastSpotAt ? new Date(state.lastSpotAt).toLocaleTimeString() : '']
                .filter(Boolean).join(' · ');
    }
    catch {
        // 宿主未就绪，下一轮再试
    }
}

async function logQso() {
    const call = el.call.value.trim().toUpperCase();
    if (!call) {
        toast(tr('cqwwCall', 'Call') + ' ?', true);
        return;
    }
    try {
        const result = await invoke('logQSO', {
            call,
            // 输入框里的分区是「对方的分区」，不是我的。
            zone: el.zone.value.trim(),
            band: selected?.call === call ? selected.band : '',
            country: selected?.call === call ? selected.country : '',
            continent: selected?.call === call ? selected.continent : '',
            khz: selected?.call === call ? selected.khz : 0,
        });
        toast(result?.isDupe ? `${call} DUPE` : `${call} ✓`, Boolean(result?.isDupe));
        el.call.value = '';
        el.zone.value = '';
        zoneTouched = false;
        selected = null;
        await refresh();
    }
    catch (error) {
        toast(String(error?.message || error), true);
    }
}

async function downloadText(kind) {
    try {
        const action = kind === 'adif' ? 'exportAdif' : 'exportCabrillo';
        const suffix = kind === 'adif' ? 'adi' : 'log';
        const result = await invoke(action, {});
        const blob = new Blob([result.text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${settings.myCall || 'contest'}-cqww-cw.${suffix}`;
        link.click();
        URL.revokeObjectURL(url);
    }
    catch (error) {
        toast(String(error?.message || error), true);
    }
}

async function exportAdif() {
    await downloadText('adif');
}

async function exportCabrillo() {
    try {
        const result = await invoke('exportCabrillo', {});
        const blob = new Blob([result.text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${settings.myCall || 'contest'}-cqww-cw.log`;
        link.click();
        URL.revokeObjectURL(url);
    }
    catch (error) {
        toast(String(error?.message || error), true);
    }
}

function setMacroMode(mode) {
    macroMode = mode;
    document.getElementById('modeRun').classList.toggle('active', mode === 'RUN');
    document.getElementById('modeSp').classList.toggle('active', mode === 'SP');
    renderMacros();
}

renderMacros();
document.getElementById('modeRun').addEventListener('click', () => setMacroMode('RUN'));
document.getElementById('modeSp').addEventListener('click', () => setMacroMode('SP'));
document.getElementById('log').addEventListener('click', () => { void logQso(); });
document.getElementById('export').addEventListener('click', () => { void exportCabrillo(); });
document.getElementById('exportAdif').addEventListener('click', () => { void exportAdif(); });

document.getElementById('sendHisCall').addEventListener('click', () => { sendNow('{HISCALL}'); });
document.getElementById('stop').addEventListener('click', stopTransmission);
function setSpotFilter(next) {
    // 再点一次同一个 = 关掉，回到全部
    spotFilter = spotFilter === next ? 'all' : next;
    document.getElementById('onlyNew').classList.toggle('active', spotFilter === 'new');
    document.getElementById('onlyPoints').classList.toggle('active', spotFilter === 'points');
    renderSpots(lastSpots);
}

document.getElementById('onlyNew').addEventListener('click', () => setSpotFilter('new'));
document.getElementById('onlyPoints').addEventListener('click', () => setSpotFilter('points'));

// ── 呼号补全（Super Check Partial，服务端前缀查询）──
let suggestTimer = null;
let suggestSeq = 0;
let suggestActive = -1;

function hideSuggest() {
    el.suggest.hidden = true;
    el.suggest.textContent = '';
}

function renderSuggest(calls) {
    hideCallBubble();
    if (!calls.length) {
        hideSuggest();
        return;
    }
    const rect = el.call.getBoundingClientRect();
    el.suggest.style.left = `${Math.round(rect.left)}px`;
    el.suggest.style.top = `${Math.round(rect.bottom + 2)}px`;
    el.suggest.style.minWidth = `${Math.round(rect.width)}px`;
    el.suggest.textContent = '';
    suggestActive = -1;
    for (const call of calls) {
        const item = document.createElement('div');
        item.className = 'item';
        item.textContent = call;
        item.addEventListener('mousedown', (event) => {
            event.preventDefault();
            el.call.value = call;
            hideSuggest();
            zoneTouched = false;
            void lookupCallInfo(call);
        });
        el.suggest.append(item);
    }
    el.suggest.hidden = false;
}

async function querySuggest(prefix) {
    const seq = ++suggestSeq;
    try {
        const result = await invoke('suggest', { prefix, limit: 12 });
        if (seq !== suggestSeq) {
            return;
        }
        renderSuggest(result?.calls || []);
    }
    catch {
        hideSuggest();
    }
}

el.call.addEventListener('blur', () => { setTimeout(hideSuggest, 120); setTimeout(hideCallBubble, 120); });
el.call.addEventListener('mouseenter', showCallBubble);
el.call.addEventListener('focus', showCallBubble);
el.call.addEventListener('mouseleave', hideCallBubble);
function pickSuggest(index) {
    const items = el.suggest.querySelectorAll('.item');
    const item = items[index];
    if (!item) {
        return false;
    }
    const call = item.textContent;
    el.call.value = call;
    hideSuggest();
    zoneTouched = false;
    void lookupCallInfo(call);
    return true;
}

el.call.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
        hideSuggest();
        return;
    }
    if (el.suggest.hidden) {
        return;
    }
    const items = el.suggest.querySelectorAll('.item');
    if (!items.length) {
        return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        suggestActive = (suggestActive + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items.forEach((node, i) => node.classList.toggle('active', i === suggestActive));
        items[suggestActive].scrollIntoView({ block: 'nearest' });
        return;
    }
    if (event.key === 'Enter') {
        // 下拉开着的时候回车只用来选呼号，不发报。
        event.preventDefault();
        event.stopImmediatePropagation();
        if (suggestActive >= 0) {
            pickSuggest(suggestActive);
        }
        else {
            hideSuggest();
        }
    }
}, true);

el.zone.addEventListener('input', () => { zoneTouched = true; });

el.call.addEventListener('input', () => {
    clearTimeout(lookupTimer);
    // 换了呼号，分区重新跟随前缀；手动改过的标记作废。
    zoneTouched = false;
    const value = el.call.value.trim().toUpperCase();
    el.call.classList.remove('dupe', 'worked', 'new');
    callBubbleText = '';
    hideCallBubble();
    if (value.length < 1) {
        el.callHint.hidden = true;
        hideSuggest();
        return;
    }
    suggestTimer = setTimeout(() => { void querySuggest(value); }, 150);
    lookupTimer = setTimeout(() => { void lookupCallInfo(value); }, 200);
});

el.call.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
        event.preventDefault();
        if (event.shiftKey) {
            void logQso();
        }
        else {
            sendNow(settings.replyTemplate || '{HISCALL} 599 {ZONE}');
        }
    }
});

document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        clearInterval(timer);
        timer = null;
    }
    else if (!timer) {
        timer = setInterval(refresh, POLL_MS);
    }
});

(async () => {
    await loadStrings();
    renderMacros();
    await refresh();
    timer = setInterval(refresh, POLL_MS);
})();
