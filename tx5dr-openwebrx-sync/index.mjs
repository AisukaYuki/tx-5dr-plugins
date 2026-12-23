/**
 * tx5dr-openwebrx-sync — OpenWebRX+ 面板 / 调谐同步
 *
 * 独立的小模块，挂在主页面右侧（slot: main-right），把 OpenWebRX+（OpenWebRX Plus）
 * 的接收界面嵌在 TX-5DR 主页面里，并把 TX-5DR 的频率/模式同步到 OWRX；
 * 可选双向：在 OWRX 里点瀑布图调谐 → 回写 TX-5DR（引擎空闲时）。
 *
 * 服务端（本文件）：
 *   - 借 DigitalRadioEngine.prototype.getStatus 捕获引擎单例，读 getStatus() / currentMode /
 *     slotPackManager.getFrequencyContext() / radioManager.getKnownFrequency() 得到
 *     TX-5DR 的当前频率、引擎模式、电台模式、数字模式名。
 *   - 作为 WebSocket 客户端连接 OpenWebRX+ 的服务端 WS（默认 ws://127.0.0.1:8073/ws/，
 *     与 iframe 里的 OWRX 页面无关），订阅 config / profiles 消息，知道当前 profile
 *     的 center_freq / samp_rate，以及每个 profile 的覆盖范围。
 *   - 若 TX-5DR 的频率落在当前 profile 覆盖范围之外且允许自动切换，则发 selectprofile
 *     让 OWRX 换到覆盖该频率的 profile（如 hf_low / hf_mid / hf_high …）。
 *   - 页面通过 hash（#freq=Hz,mod=mod）告诉 iframe 里的 OWRX 调到哪；本文件只负责
 *     给出“目标 mod”（把 TX-5DR 的 FT8/FT4/CW/SSB/AM/FM… 映射成 OWRX 的 modulation）。
 *   - 双向：页面在 OWRX 的 hash 变化时调 tuneFromOwrx(freq, mod)，这里切 TX-5DR 模式并
 *     把电台频率设到该值。
 *
 * 只读引擎状态，不接管发射；双向调谐在 TX-5DR 发射中会被拒绝。
 */

import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const PLUGIN_NAME = 'tx5dr-openwebrx-sync';
const PAGE_ID = 'openwebrx';
const PANEL_GROUP = 'openwebrx-sync-panel';
const VERSION = '1.0.0';

const DEFAULT_SETTINGS = {
    syncEnabled: true,
    twoWaySync: false,
    autoProfile: true,
    iframeUrl: '/openwebrx/',
    serverWsUrl: '',
};

/**
 * TX-5DR 1.1.0 起 packages/server/dist 被打包成 index.js + chunk-*.js，
 * 不再有 dist/DigitalRadioEngine.js 单文件。运行时扫描安装目录下 server / contracts
 * 的 dist，找到带 `export { ... DigitalRadioEngine ... }` 的 chunk 再 import。
 * （与 tx5dr-cqww-cw / tx5dr-dx-spots 相同的做法；不写死安装路径。）
 */
async function resolveBundleExport(symbol) {
    const [fs, pathMod] = await Promise.all([
        import('node:fs/promises'),
        import('node:path'),
    ]);
    const p = pathMod.default ?? pathMod;
    const selfDir = p.dirname(fileURLToPath(import.meta.url));
    const roots = [];
    const push = (dir) => {
        if (dir && !roots.includes(dir)) {
            roots.push(dir);
        }
    };
    if (process.env.TX5DR_HOME) {
        push(process.env.TX5DR_HOME);
    }
    for (const rel of ['..', '../..', '../../..', '../../../..']) {
        push(p.resolve(selfDir, rel));
    }
    if (process.resourcesPath) {
        push(process.resourcesPath);
        push(p.join(process.resourcesPath, 'app'));
        push(p.join(process.resourcesPath, 'app.asar.unpacked'));
    }
    push(p.dirname(process.execPath));
    if (process.argv[1]) {
        let dir = p.dirname(process.argv[1]);
        for (let i = 0; i < 6; i += 1) {
            push(dir);
            dir = p.dirname(dir);
        }
    }
    let cwd = process.cwd();
    for (let i = 0; i < 4; i += 1) {
        push(cwd);
        cwd = p.dirname(cwd);
    }
    push('/opt/tx5dr');
    push('/usr/share/tx5dr');

    const dirs = [];
    for (const root of roots) {
        dirs.push(p.join(root, 'packages', 'server', 'dist'));
        dirs.push(p.join(root, 'packages', 'contracts', 'dist'));
    }

    const re = new RegExp('export\\s*\\{[^}]*\\b' + symbol + '\\b[^}]*\\}');
    const candidates = [];
    const seen = new Set();
    for (const dir of dirs) {
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.js')) {
                continue;
            }
            const file = p.join(dir, entry.name);
            if (seen.has(file)) {
                continue;
            }
            seen.add(file);
            let source;
            try {
                source = await fs.readFile(file, 'utf8');
            }
            catch {
                continue;
            }
            if (re.test(source)) {
                candidates.push(file);
            }
        }
    }

    for (let attempt = 0; attempt < 8; attempt += 1) {
        for (const file of candidates) {
            try {
                // pathToFileURL：Windows 上直接 import('D:/...') 会被当成 URL 协议。
                return await import(pathToFileURL(file).href);
            }
            catch {
                // chunk 可能仍在被宿主求值，稍后重试
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return null;
}

// ───────────────────────── 小工具 ─────────────────────────

function errText(error) {
    return error instanceof Error ? error.message : String(error ?? '');
}

function readSettings(config) {
    const text = (key, fallback) => {
        const value = config?.[key];
        return typeof value === 'string' && value.trim() ? value.trim() : fallback;
    };
    const bool = (key, fallback) => (typeof config?.[key] === 'boolean' ? config[key] : fallback);
    return {
        syncEnabled: bool('syncEnabled', DEFAULT_SETTINGS.syncEnabled),
        twoWaySync: bool('twoWaySync', DEFAULT_SETTINGS.twoWaySync),
        autoProfile: bool('autoProfile', DEFAULT_SETTINGS.autoProfile),
        iframeUrl: text('iframeUrl', DEFAULT_SETTINGS.iframeUrl),
        serverWsUrl: text('serverWsUrl', ''),
    };
}

// ───────────────────────── 引擎单例（读 TX-5DR 频率/模式） ─────────────────────────

const MARK = Symbol.for(`${PLUGIN_NAME}.engine`);
const EVENT_MARK = Symbol.for(`${PLUGIN_NAME}.events`);

let log = null;
let ctxRef = null;
let engine = null;
let settings = { ...DEFAULT_SETTINGS };
let lastEventFreq = 0;

function hookEngineEvents(instance) {
    if (!instance || instance[EVENT_MARK]) {
        return;
    }
    try {
        Object.defineProperty(instance, EVENT_MARK, { value: true, enumerable: false, configurable: true });
        instance.on?.('frequencyChanged', (data) => {
            if (data && Number.isFinite(Number(data.frequency)) && Number(data.frequency) > 0) {
                lastEventFreq = Number(data.frequency);
            }
        });
    }
    catch {
        // ignore
    }
}

function attach(instance) {
    if (instance) {
        engine = instance;
        hookEngineEvents(instance);
    }
}

/** getStatus 会被 WebSocket 状态广播频繁调用，借它拿到 DigitalRadioEngine 单例。 */
function installCapture(proto) {
    if (proto[MARK]) {
        return false;
    }
    const original = proto.getStatus;
    proto.getStatus = function captureEngineStatus(...args) {
        attach(this);
        return original.apply(this, args);
    };
    Object.defineProperty(proto, MARK, { value: true, enumerable: false, configurable: true });
    return true;
}

/** TX-5DR 当前状态快照（只读）。 */
function txSnapshot() {
    const out = {
        available: false,
        connected: false,
        engineMode: '',
        modeName: '',
        radioMode: '',
        frequencyHz: 0,
        isPTTActive: false,
        isRunning: false,
    };
    if (!engine) {
        return out;
    }
    try {
        const st = (typeof engine.getStatus === 'function' ? engine.getStatus() : null) || {};
        out.available = true;
        out.connected = !!st.radioConnected;
        out.engineMode = String(st.engineMode ?? engine.engineMode ?? '').toLowerCase();
        out.isPTTActive = !!st.isPTTActive;
        out.isRunning = !!st.isRunning;
        const cm = st.currentMode ?? engine.currentMode ?? null;
        out.modeName = (typeof cm === 'string' ? cm : String(cm?.name ?? '')).toUpperCase();
        out.radioMode = String(st.currentRadioMode ?? engine.currentRadioMode ?? '').toUpperCase();
        let f = 0;
        try {
            const info = engine.slotPackManager?.getFrequencyContext?.() ?? engine.currentFrequencyContext;
            if (info && Number.isFinite(Number(info.frequency)) && Number(info.frequency) > 0) {
                f = Number(info.frequency);
            }
        }
        catch {
            // ignore
        }
        if (!(f > 0)) {
            try {
                const known = Number(engine.radioManager?.getKnownFrequency?.());
                if (Number.isFinite(known) && known > 0) {
                    f = known;
                }
            }
            catch {
                // ignore
            }
        }
        if (!(f > 0) && lastEventFreq > 0) {
            f = lastEventFreq;
        }
        out.frequencyHz = f > 0 ? Math.round(f) : 0;
    }
    catch (error) {
        out.error = errText(error);
    }
    return out;
}

// TX-5DR 数字模式 → OWRX digimode 名称（小写）；OWRX 不认识的退回 usbd。
const OWRX_DIGI = new Set(['ft8', 'ft4', 'jt65', 'jt9', 'wspr', 'q65', 'fst4', 'fst4w']);

/** TX-5DR 状态 → OpenWebRX 的 modulation 名。 */
function owrxModFor(tx) {
    const em = String(tx?.engineMode || '').toLowerCase();
    const mn = String(tx?.modeName || '').toLowerCase();
    const rm = String(tx?.radioMode || '').toLowerCase();
    if (em === 'cw' || mn === 'cw') {
        return 'cw';
    }
    if (em === 'rtty' || mn === 'rtty') {
        return 'rtty450';
    }
    if (em === 'image' || mn === 'sstv' || mn === 'fax') {
        return mn === 'fax' ? 'fax' : 'sstv';
    }
    if (em === 'digital') {
        if (OWRX_DIGI.has(mn)) {
            return mn;
        }
        if (mn === 'sstv' || mn === 'fax') {
            return mn;
        }
        if (mn === 'rtty') {
            return 'rtty450';
        }
        // TX-5DR 有但 OWRX 没有的数字模式（FT2 / MSK144 / …）→ 通用数据边带 usbd
        return 'usbd';
    }
    if (rm === 'usb' || rm === 'lsb' || rm === 'am' || rm === 'fm' || rm === 'nfm') {
        return rm === 'fm' ? 'nfm' : rm;
    }
    if (rm === 'cw' || rm === 'cwr') {
        return 'cw';
    }
    if (rm === 'rtty') {
        return 'rtty450';
    }
    return 'usb';
}

/** OWRX modulation → 要回写到 TX-5DR 的目标（引擎模式/数字模式名/电台模式）。 */
function txTargetForOwrx(mod) {
    const m = String(mod || '').trim().toLowerCase();
    if (!m) {
        return null;
    }
    if (m === 'usb' || m === 'lsb' || m === 'am') {
        return { engine: 'voice', radioMode: m.toUpperCase() };
    }
    if (m === 'nfm' || m === 'fm' || m === 'wfm') {
        return { engine: 'voice', radioMode: 'FM' };
    }
    if (m === 'usbd' || m === 'drm' || m === 'dab' || m === 'hdr' || m === 'sam') {
        return { engine: 'voice', radioMode: 'USB' };
    }
    if (m === 'cw') {
        return { engine: 'cw' };
    }
    if (m.startsWith('rtty')) {
        return { engine: 'rtty' };
    }
    if (m === 'sstv') {
        return { engine: 'image', modeName: 'SSTV' };
    }
    if (m === 'fax') {
        return { engine: 'image', modeName: 'FAX' };
    }
    if (OWRX_DIGI.has(m)) {
        return { engine: 'digital', modeName: m.toUpperCase() };
    }
    return null;
}

/** 在 OWRX 里调谐后回写 TX-5DR（仅 twoWaySync 打开且 TX-5DR 未发射时）。 */
async function tuneFromOwrx(payload) {
    if (!settings.syncEnabled || !settings.twoWaySync) {
        return { applied: false, ignored: true };
    }
    if (!engine) {
        throw new Error('TX-5DR engine not ready');
    }
    const freq = Math.round(Number(payload?.freq));
    const mod = String(payload?.mod || '').toLowerCase();
    if (!Number.isFinite(freq) || freq < 100000 || freq > 500000000) {
        throw new Error('bad frequency');
    }
    const st = (typeof engine.getStatus === 'function' ? engine.getStatus() : null) || {};
    if (st.isPTTActive) {
        throw new Error('TX-5DR is transmitting; tuning from OpenWebRX ignored');
    }
    const target = txTargetForOwrx(mod);
    const before = txSnapshot();
    let modeChanged = '';
    if (target && target.engine === 'voice') {
        if (before.engineMode !== 'voice') {
            await engine.setMode('VOICE');
        }
        if (typeof engine.setRadioMode === 'function') {
            await engine.setRadioMode(target.radioMode);
        }
        modeChanged = `VOICE/${target.radioMode}`;
    }
    else if (target) {
        const modes = typeof engine.getAvailableModes === 'function' ? engine.getAvailableModes() : [];
        const wanted = target.engine === 'cw' ? 'CW'
            : target.engine === 'rtty' ? 'RTTY'
            : target.modeName || '';
        const modeObj = Array.isArray(modes)
            ? modes.find((m) => String(m?.name ?? '').toUpperCase() === wanted.toUpperCase())
            : null;
        if (modeObj) {
            const already = before.engineMode === target.engine
                && (target.engine === 'digital' ? before.modeName === wanted : before.modeName === wanted || target.engine !== 'image');
            if (!already) {
                await engine.setMode(modeObj);
            }
            modeChanged = wanted;
        }
    }
    if (st.radioConnected && typeof engine.radioManager?.setFrequency === 'function') {
        await engine.radioManager.setFrequency(freq);
    }
    log?.info?.('OpenWebRX sync: tuned TX-5DR from OpenWebRX', { frequencyHz: freq, mod, modeChanged });
    return { applied: true, frequencyHz: freq, modeChanged };
}

// ───────────────────────── OpenWebRX+ WebSocket 客户端（服务端） ─────────────────────────

const owrx = {
    ws: null,
    connected: false,
    url: '',
    server: '',
    sdrId: '',
    profileId: '',
    centerFreq: 0,
    sampRate: 0,
    startFreq: 0,
    startMod: '',
    profiles: [],
    lastError: '',
    lastConnectAt: 0,
    lastMessageAt: 0,
};
let owrxStopped = true;
let owrxReconnectTimer = null;
let owrxRetryMs = 3000;
let lastProfileSwitchAt = 0;

function computeOwrxWsUrl() {
    const explicit = String(settings.serverWsUrl || '').trim();
    if (explicit) {
        return explicit;
    }
    const iframe = String(settings.iframeUrl || '').trim();
    try {
        if (/^wss?:\/\//i.test(iframe)) {
            return iframe;
        }
        if (/^https?:\/\//i.test(iframe)) {
            const u = new URL(iframe);
            const base = u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`;
            return `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}${base}ws/`;
        }
    }
    catch {
        // ignore
    }
    return 'ws://127.0.0.1:8073/ws/';
}

/** "SDRPlay HF 短波 · 8.2–16.2 MHz" → [8.2e6, 16.2e6] */
function parseProfileRange(name) {
    const m = /(\d+(?:\.\d+)?)\s*(?:–|—|-|~|至)\s*(\d+(?:\.\d+)?)\s*MHz/i.exec(String(name ?? ''));
    if (!m) {
        return null;
    }
    const lo = Number(m[1]) * 1e6;
    const hi = Number(m[2]) * 1e6;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) {
        return null;
    }
    return [lo, hi];
}

function handleOwrxMessage(data) {
    owrx.lastMessageAt = Date.now();
    if (typeof data !== 'string') {
        // 二进制帧（瀑布 FFT / 音频）忽略
        return;
    }
    const text = data.trim();
    if (!text) {
        return;
    }
    if (text.startsWith('CLIENT DE SERVER') || text.startsWith('SERVER DE CLIENT')) {
        owrx.server = text;
        return;
    }
    let msg;
    try {
        msg = JSON.parse(text);
    }
    catch {
        return;
    }
    if (!msg || typeof msg !== 'object') {
        return;
    }
    const type = msg.type;
    const value = msg.value;
    if (type === 'profiles' && Array.isArray(value)) {
        owrx.profiles = value
            .map((p) => {
                const id = String(p?.id ?? '');
                const name = String(p?.name ?? '');
                const range = parseProfileRange(name);
                return { id, name, low: range ? range[0] : 0, high: range ? range[1] : 0 };
            })
            .filter((p) => p.id);
        logOwrxState();
        return;
    }
    if (type === 'config' && value && typeof value === 'object') {
        if (typeof value.profile_id === 'string' && value.profile_id) {
            owrx.sdrId = String(value.sdr_id ?? owrx.sdrId ?? '');
            owrx.profileId = value.profile_id;
            const center = Number(value.center_freq);
            const samp = Number(value.samp_rate);
            if (Number.isFinite(center) && center > 0) {
                owrx.centerFreq = center;
            }
            if (Number.isFinite(samp) && samp > 0) {
                owrx.sampRate = samp;
            }
            const sf = Number(value.start_freq);
            if (Number.isFinite(sf)) {
                owrx.startFreq = sf;
            }
            if (typeof value.start_mod === 'string') {
                owrx.startMod = value.start_mod;
            }
            logOwrxState();
        }
        return;
    }
    if (type === 'sdr_error' || type === 'log_message') {
        const text2 = typeof value === 'string' ? value : (value?.message ?? JSON.stringify(value ?? ''));
        owrx.lastError = String(text2).slice(0, 300);
    }
}

let lastOwrxStateKey = '';
function logOwrxState() {
    const key = `${owrx.profileId}|${owrx.centerFreq}|${owrx.sampRate}|${owrx.profiles.length}`;
    if (key !== lastOwrxStateKey) {
        lastOwrxStateKey = key;
        log?.info?.('OpenWebRX sync: state', {
            profileId: owrx.profileId,
            centerFreq: owrx.centerFreq,
            sampRate: owrx.sampRate,
            profiles: owrx.profiles.length,
            sdrId: owrx.sdrId,
        });
    }
}

function owrxSend(obj) {
    const ws = owrx.ws;
    if (!ws) {
        return false;
    }
    try {
        ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
        return true;
    }
    catch {
        return false;
    }
}

function owrxDisconnect() {
    if (owrxReconnectTimer) {
        clearTimeout(owrxReconnectTimer);
        owrxReconnectTimer = null;
    }
    const ws = owrx.ws;
    owrx.ws = null;
    owrx.connected = false;
    if (ws) {
        try {
            ws.close();
        }
        catch {
            // ignore
        }
    }
}

function scheduleOwrxReconnect() {
    if (owrxStopped || owrxReconnectTimer) {
        return;
    }
    const delay = owrxRetryMs;
    owrxRetryMs = Math.min(15000, Math.round(owrxRetryMs * 1.6));
    owrxReconnectTimer = setTimeout(() => {
        owrxReconnectTimer = null;
        if (!owrxStopped) {
            owrxConnect();
        }
    }, delay);
    try {
        owrxReconnectTimer.unref?.();
    }
    catch {
        // ignore
    }
}

function owrxConnect() {
    owrxDisconnect();
    const url = computeOwrxWsUrl();
    owrx.url = url;
    if (typeof WebSocket === 'undefined') {
        owrx.lastError = 'WebSocket API not available in this Node runtime';
        return;
    }
    let ws;
    try {
        ws = new WebSocket(url);
    }
    catch (error) {
        owrx.lastError = errText(error);
        scheduleOwrxReconnect();
        return;
    }
    owrx.ws = ws;
    ws.addEventListener('open', () => {
        if (owrx.ws !== ws) {
            return;
        }
        owrx.connected = true;
        owrx.lastError = '';
        owrx.lastConnectAt = Date.now();
        owrxRetryMs = 3000;
        try {
            ws.send('SERVER DE CLIENT type=receiver');
            ws.send(JSON.stringify({ type: 'dspcontrol', action: 'start' }));
        }
        catch {
            // ignore
        }
        log?.info?.('OpenWebRX sync: WebSocket connected', { url });
    });
    ws.addEventListener('message', (ev) => {
        if (owrx.ws !== ws) {
            return;
        }
        handleOwrxMessage(ev.data);
    });
    ws.addEventListener('close', () => {
        if (owrx.ws !== ws) {
            return;
        }
        owrx.ws = null;
        owrx.connected = false;
        scheduleOwrxReconnect();
    });
    ws.addEventListener('error', () => {
        if (owrx.ws !== ws) {
            return;
        }
        owrx.lastError = 'WebSocket error';
    });
}

/** 当前 OWRX profile 是否覆盖 freqHz（center ± samp/2）。 */
function profileCoversCurrent(freqHz) {
    if (!owrx.connected || !owrx.profileId || !(owrx.centerFreq > 0) || !(owrx.sampRate > 0)) {
        return false;
    }
    const half = owrx.sampRate / 2;
    return freqHz >= owrx.centerFreq - half + 50 && freqHz <= owrx.centerFreq + half - 50;
}

function pickProfileFor(freqHz) {
    const list = owrx.profiles || [];
    const curPrefix = String(owrx.profileId || '').split('|')[0];
    let best = null;
    for (const p of list) {
        if (!(p.low > 0 && p.high > 0)) {
            continue;
        }
        if (freqHz < p.low || freqHz > p.high) {
            continue;
        }
        if (!best) {
            best = p;
        }
        if (curPrefix && String(p.id).split('|')[0] === curPrefix) {
            best = p;
            break;
        }
    }
    return best;
}

/** 需要时让 OWRX 切到覆盖 TX 频率的 profile。 */
function ensureOwrxCoverage(tx) {
    if (!settings.syncEnabled || !settings.autoProfile) {
        return;
    }
    if (!owrx.connected || !tx?.connected) {
        return;
    }
    const f = Number(tx.frequencyHz) || 0;
    if (!(f > 0) || profileCoversCurrent(f)) {
        return;
    }
    const p = pickProfileFor(f);
    if (!p || p.id === owrx.profileId) {
        return;
    }
    const now = Date.now();
    if (now - lastProfileSwitchAt < 6000) {
        return;
    }
    lastProfileSwitchAt = now;
    if (owrxSend({ type: 'selectprofile', profile: p.id })) {
        log?.info?.('OpenWebRX sync: selectprofile for TX frequency', { frequencyHz: f, profile: p.id, name: p.name });
    }
}

/** 页面轮询时调用：返回 TX-5DR 状态、OWRX 状态与目标 mod。 */
function buildState() {
    const tx = txSnapshot();
    ensureOwrxCoverage(tx);
    const freq = tx.frequencyHz;
    const targetMod = owrxModFor(tx);
    const covered = freq > 0 ? profileCoversCurrent(freq) : false;
    return {
        version: VERSION,
        settings: {
            syncEnabled: settings.syncEnabled,
            twoWaySync: settings.twoWaySync,
            autoProfile: settings.autoProfile,
            iframeUrl: settings.iframeUrl,
            wsUrl: owrx.url,
        },
        tx,
        owrx: {
            connected: owrx.connected,
            url: owrx.url,
            server: owrx.server,
            sdrId: owrx.sdrId,
            profileId: owrx.profileId,
            centerFreq: owrx.centerFreq,
            sampRate: owrx.sampRate,
            startFreq: owrx.startFreq,
            startMod: owrx.startMod,
            lastError: owrx.lastError,
            profiles: (owrx.profiles || []).map((p) => ({
                id: p.id,
                name: p.name,
                low: p.low,
                high: p.high,
                current: p.id === owrx.profileId,
            })),
        },
        target: { mod: targetMod, covered },
    };
}

function tickOwrx() {
    ensureOwrxCoverage(txSnapshot());
}

// ───────────────────────── 面板 / 定义 ─────────────────────────

function panelDescriptor() {
    return [{
        id: 'openwebrx-sync-panel',
        title: 'owrxTitle',
        component: 'iframe',
        pageId: PAGE_ID,
        slot: 'main-right',
        width: 'full',
        icon: 'radio',
    }];
}

export default {
    apiVersion: 2,
    name: PLUGIN_NAME,
    version: VERSION,
    minPluginApiVersion: '2.6.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'OpenWebRX+ panel on the main page: embeds the OpenWebRX receiver UI and follows TX-5DR frequency/mode (optional two-way tuning, automatic OWRX profile selection).',
    permissions: ['network'],
    panels: [],
    settings: {
        syncEnabled: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.syncEnabled,
            label: 'syncEnabled',
            description: 'syncEnabledDescription',
            scope: 'global',
        },
        twoWaySync: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.twoWaySync,
            label: 'twoWaySync',
            description: 'twoWaySyncDescription',
            scope: 'global',
        },
        autoProfile: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.autoProfile,
            label: 'autoProfile',
            description: 'autoProfileDescription',
            scope: 'global',
        },
        iframeUrl: {
            type: 'string',
            default: DEFAULT_SETTINGS.iframeUrl,
            label: 'iframeUrl',
            description: 'iframeUrlDescription',
            scope: 'global',
        },
        serverWsUrl: {
            type: 'string',
            default: DEFAULT_SETTINGS.serverWsUrl,
            label: 'serverWsUrl',
            description: 'serverWsUrlDescription',
            scope: 'global',
        },
    },
    ui: {
        dir: 'ui',
        pages: [{
            id: PAGE_ID,
            title: 'owrxTitle',
            entry: 'panel.html',
            accessScope: 'operator',
            resourceBinding: 'none',
        }],
    },

    async onLoad(ctx) {
        log = ctx.log;
        ctxRef = ctx;
        settings = readSettings(ctx.config);

        try {
            const module = await resolveBundleExport('DigitalRadioEngine');
            const Engine = module?.DigitalRadioEngine;
            if (Engine?.prototype) {
                installCapture(Engine.prototype);
            }
            else {
                log.warn('OpenWebRX sync: DigitalRadioEngine export not found; TX-5DR state sync will be limited');
            }
        }
        catch (error) {
            log.warn('OpenWebRX sync: cannot load DigitalRadioEngine', { error: errText(error) });
        }

        try {
            ctx.ui.setPanelContributions(PANEL_GROUP, panelDescriptor());
            ctx.ui.registerPageHandler({
                async onMessage(_pageId, action, payload) {
                    switch (action) {
                        case 'getState':
                            return buildState();
                        case 'tuneFromOwrx':
                            return await tuneFromOwrx(payload);
                        default:
                            throw new Error(`Unknown action: ${action}`);
                    }
                },
            });
        }
        catch (error) {
            log.warn('OpenWebRX sync: UI registration failed', { error: errText(error) });
        }

        owrxStopped = false;
        lastProfileSwitchAt = 0;
        owrxConnect();
        ctx.timers.set('owrx', 2000);
        log.info('OpenWebRX+ sync panel installed', { version: VERSION, ...settings });
    },

    hooks: {
        onTimer(timerId) {
            if (timerId === 'owrx') {
                tickOwrx();
            }
        },
        onConfigChange(_changes, ctx) {
            const prevUrl = computeOwrxWsUrl();
            const prevIframe = settings.iframeUrl;
            settings = readSettings(ctx.config);
            const nextUrl = computeOwrxWsUrl();
            if (prevUrl !== nextUrl || prevIframe !== settings.iframeUrl || !owrx.connected) {
                owrxConnect();
            }
            log?.info?.('OpenWebRX sync config updated', { ...settings });
        },
    },

    async onUnload(ctx) {
        owrxStopped = true;
        owrxDisconnect();
        try {
            ctx?.ui?.clearPanelContributions?.(PANEL_GROUP);
        }
        catch {
            // ignore
        }
        engine = null;
        log?.info?.('OpenWebRX+ sync panel unloaded');
    },
};
