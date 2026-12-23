/**
 * tx5dr-dx-spots — DX Spots 面板
 *
 * 独立的小模块，挂在主页面右侧（slot: main-right）。
 *   - 定时拉取 HamQTH DX Cluster CSV 与 DX Summit JSON 两路 spot，合并、去重（呼号+波段）、按 TTL 过期。
 *   - 由频率算波段，由备注文本 + 频率推断模式（CW / SSB / FT8 / FT4 / RTTY / FM / AM / …）。
 *   - 读本地日志簿（ctx.logbook.forCallsign(...).readQsoSnapshot()），把每条 spot 标成
 *     未通联 / 其他波段已通联 / 本波段已通联，供界面按波段、模式、已通联未通联过滤。
 *   - 点击 spot 直接 QSY 到该频率（通过 DigitalRadioEngine 单例的 radioManager）。
 *
 * 只读日志簿，不写任何 QSO；不接管发射。
 */

import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_NAME = 'tx5dr-dx-spots';
const PAGE_ID = 'dx-spots';
const PANEL_GROUP = 'dx-spots-panel';
const VERSION = '1.0.0';

const DEFAULT_SETTINGS = {
    refreshSeconds: 60,
    maxSpots: 100,
    spotTtlMinutes: 30,
    hamqthEnabled: true,
    spotUrl: 'https://www.hamqth.com/dxc_csv.php?limit=400',
    dxsummitEnabled: true,
    dxsummitUrl: 'https://www.dxsummit.fi/api/v1/spots?limit=1000',
};

/**
 * TX-5DR 1.1.0 起 packages/server/dist 被打包成 index.js + chunk-*.js，
 * 不再有 dist/DigitalRadioEngine.js 单文件。运行时扫描安装目录下 server / contracts
 * 的 dist，找到带 `export { ... DigitalRadioEngine ... }` 的 chunk 再 import。
 * （与 tx5dr-cqww-cw 相同的做法；不写死安装路径，Linux / Windows 宿主都适用。）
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

// ───────────────────────── 波段 / 模式 ─────────────────────────

/** 业余波段范围（kHz，含边缘的常用扩展）。顺序即界面里的波段顺序。 */
const BANDS = [
    { band: '160M', low: 1800, high: 2000 },
    { band: '80M', low: 3500, high: 4000 },
    { band: '60M', low: 5351.5, high: 5366.5 },
    { band: '40M', low: 7000, high: 7300 },
    { band: '30M', low: 10100, high: 10150 },
    { band: '20M', low: 14000, high: 14350 },
    { band: '17M', low: 18068, high: 18168 },
    { band: '15M', low: 21000, high: 21450 },
    { band: '12M', low: 24890, high: 24990 },
    { band: '10M', low: 28000, high: 29700 },
    { band: '6M', low: 50000, high: 54000 },
    { band: '2M', low: 144000, high: 148000 },
    { band: '70CM', low: 420000, high: 450000 },
];
const BAND_ORDER = BANDS.map((b) => b.band);
const MODE_ORDER = ['CW', 'SSB', 'FT8', 'FT4', 'RTTY', 'PSK', 'FM', 'AM', 'OTHER'];
const HF_BANDS = new Set(['160M', '80M', '60M', '40M', '30M', '20M', '17M', '15M', '12M', '10M']);

function bandFromKhz(khz) {
    if (!Number.isFinite(khz) || khz <= 0) {
        return '';
    }
    for (const b of BANDS) {
        if (khz >= b.low && khz <= b.high) {
            return b.band;
        }
    }
    return '';
}

function normalizeBand(value) {
    const s = String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
    return BAND_ORDER.includes(s) ? s : '';
}

/** FT8 / FT4 常用拨号频率（kHz）。 */
const FT8_DIALS = [1840, 3573, 5357, 7074, 10136, 14074, 18100, 21074, 24915, 28074, 50313, 144174];
const FT4_DIALS = [3575, 7047.5, 10140, 14080, 18104, 21140, 24919, 28180, 50318, 144170];
/** CW 段（kHz）。 */
const CW_SEGMENTS = {
    '160M': [1800, 1840], '80M': [3500, 3580], '40M': [7000, 7040], '30M': [10100, 10130],
    '20M': [14000, 14070], '17M': [18068, 18095], '15M': [21000, 21070], '12M': [24890, 24915],
    '10M': [28000, 28070], '6M': [50000, 50100], '2M': [144000, 144100], '70CM': [432000, 432100],
};
/** 常见 RTTY 段（kHz）。 */
const RTTY_SEGMENTS = {
    '80M': [3580, 3620], '40M': [7040, 7060], '30M': [10130, 10150], '20M': [14080, 14100],
    '15M': [21080, 21120], '10M': [28080, 28120],
};
/** FM 段（kHz）。 */
const FM_SEGMENTS = {
    '10M': [29500, 29700], '6M': [51000, 54000], '2M': [145500, 148000], '70CM': [433000, 450000],
};

function near(khz, dial, tol) {
    return Math.abs(khz - dial) <= tol;
}

/** 从备注文本里认模式（"FT8 -16 dB"、"CW"、"USB" …）。 */
function modeFromText(text) {
    const s = String(text ?? '');
    if (!s) {
        return '';
    }
    const rules = [
        [/\bFT8\b/i, 'FT8'], [/\bFT4\b/i, 'FT4'], [/\bFT2\b/i, 'FT2'], [/\bJS8\b/i, 'JS8'],
        [/\bJT65\b/i, 'JT65'], [/\bJT9\b/i, 'JT9'], [/\bMSK144\b/i, 'MSK144'], [/\bWSPR\b/i, 'WSPR'],
        [/\bRTTY\b/i, 'RTTY'], [/\bPSK\s?(?:31|63|125)\b|\bBPSK\b|\bQPSK\b|\bPSK\b/i, 'PSK'],
        [/\bOLIVIA\b/i, 'OLIVIA'], [/\bMFSK\b/i, 'MFSK'], [/\bTHOR\b/i, 'THOR'], [/\bSSTV\b/i, 'SSTV'],
        [/\bCW\b/i, 'CW'], [/\bSSB\b|\bUSB\b|\bLSB\b|\bPHONE\b/i, 'SSB'],
        [/\bFM\b/i, 'FM'], [/\bAM\b/i, 'AM'], [/\bDMR\b/i, 'DMR'], [/\bC4FM\b/i, 'C4FM'],
        [/\bDSTAR\b|\bD-STAR\b/i, 'D-STAR'],
    ];
    for (const [re, mode] of rules) {
        if (re.test(s)) {
            return mode;
        }
    }
    return '';
}

/** 文本认不出时按频率推断：FT8/FT4 拨号 → CW 段 → RTTY 段 → FM 段 → HF 默认 SSB。 */
function inferMode(comment, khz, band) {
    const fromText = modeFromText(comment);
    if (fromText) {
        return fromText;
    }
    if (FT4_DIALS.some((d) => near(khz, d, 2.5))) {
        return 'FT4';
    }
    if (FT8_DIALS.some((d) => near(khz, d, 2.5))) {
        return 'FT8';
    }
    const cw = CW_SEGMENTS[band];
    if (cw && khz >= cw[0] && khz <= cw[1]) {
        return 'CW';
    }
    const rtty = RTTY_SEGMENTS[band];
    if (rtty && khz >= rtty[0] && khz <= rtty[1]) {
        return 'RTTY';
    }
    const fm = FM_SEGMENTS[band];
    if (fm && khz >= fm[0] && khz <= fm[1]) {
        return 'FM';
    }
    if (HF_BANDS.has(band)) {
        return 'SSB';
    }
    return 'OTHER';
}

// ───────────────────────── 运行时状态 ─────────────────────────

let log = null;
let ctxRef = null;
let engine = null;
let settings = { ...DEFAULT_SETTINGS };

/** 合并后的 spot 池：key = `${call}|${band}`。 */
const spotMap = new Map();
let spotsVersion = 0;
let lastRefreshAt = 0;
let lastError = null;
let refreshInFlight = null;
/** 已通联集合缓存（读日志簿较贵，缓存 10 秒）。 */
let workedCache = { at: 0, any: new Set(), band: new Set(), stamp: '', callsigns: '' };
const WORKED_CACHE_MS = 10000;
const FETCH_TIMEOUT_MS = 12000;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function normalizeCall(value) {
    return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function readSettings(config) {
    const text = (key, fallback) => {
        const value = config?.[key];
        return typeof value === 'string' && value.trim() ? value.trim() : fallback;
    };
    const number = (key, fallback, min, max) => {
        const value = typeof config?.[key] === 'number' ? config[key] : Number.parseFloat(config?.[key]);
        return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
    };
    return {
        refreshSeconds: Math.round(number('refreshSeconds', DEFAULT_SETTINGS.refreshSeconds, 15, 600)),
        maxSpots: Math.round(number('maxSpots', DEFAULT_SETTINGS.maxSpots, 10, 200)),
        spotTtlMinutes: Math.round(number('spotTtlMinutes', DEFAULT_SETTINGS.spotTtlMinutes, 5, 720)),
        hamqthEnabled: config?.hamqthEnabled !== false,
        spotUrl: text('spotUrl', DEFAULT_SETTINGS.spotUrl),
        dxsummitEnabled: config?.dxsummitEnabled !== false,
        dxsummitUrl: text('dxsummitUrl', DEFAULT_SETTINGS.dxsummitUrl),
    };
}

// ───────────────────────── 引擎单例（QSY 用） ─────────────────────────

const MARK = Symbol.for(`${PLUGIN_NAME}.engine`);

function attach(instance) {
    if (instance) {
        engine = instance;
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

async function qsy(khz) {
    const hz = Math.round(Number(khz) * 1000);
    if (!Number.isFinite(hz) || hz <= 0) {
        throw new Error('bad frequency');
    }
    if (!engine) {
        throw new Error('radio engine not ready');
    }
    if (!engine.radioManager?.isConnected?.()) {
        throw new Error('radio not connected');
    }
    await engine.radioManager.setFrequency(hz);
    log?.info?.('DX Spots: QSY', { khz });
}

// ───────────────────────── 抓取与解析 ─────────────────────────

async function fetchText(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: { 'User-Agent': 'TX-5DR-DX-Spots/1.0' },
        });
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        return await res.text();
    }
    finally {
        clearTimeout(timer);
    }
}

/** HamQTH CSV：spotter^kHz^dx^comment^HHMM YYYY-MM-DD^L^E^continent^band^country^adif */
function parseHamQthTime(value) {
    const m = /^(\d{1,2})(\d{2})\s+(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
    if (!m) {
        return Date.now();
    }
    const ms = Date.UTC(Number(m[3]), Number(m[4]) - 1, Number(m[5]), Number(m[1]), Number(m[2]));
    return Number.isFinite(ms) ? ms : Date.now();
}

function parseHamQth(text) {
    const out = [];
    for (const raw of String(text ?? '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) {
            continue;
        }
        const cols = line.split('^');
        if (cols.length < 9) {
            continue;
        }
        const khz = Number.parseFloat(cols[1]);
        if (!Number.isFinite(khz) || khz <= 0) {
            continue;
        }
        const call = String(cols[2] ?? '').trim().toUpperCase();
        if (!call) {
            continue;
        }
        const band = bandFromKhz(khz) || normalizeBand(cols[8]);
        if (!band) {
            continue;
        }
        const comment = String(cols[3] ?? '').trim();
        out.push({
            call,
            khz,
            band,
            comment,
            spotter: String(cols[0] ?? '').trim().toUpperCase(),
            continent: String(cols[7] ?? '').trim(),
            country: String(cols[9] ?? '').trim(),
            adif: String(cols[10] ?? '').trim(),
            time: parseHamQthTime(cols[4]),
            source: 'hamqth',
            mode: inferMode(comment, khz, band),
        });
    }
    return out;
}

function parseUtcTime(value) {
    const s = String(value ?? '').trim();
    if (!s) {
        return Date.now();
    }
    // DX Summit 的 "2026-12-23T05:34:55" 是 UTC，但没带 Z；不带时区时 Date.parse 会按本地时间算。
    const iso = /T\d{2}:\d{2}(?::\d{2})?$/.test(s) ? `${s}Z` : s;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : Date.now();
}

/** DX Summit JSON：[{ dx_call, de_call, frequency(kHz), info, time, dx_country, ... }] */
function parseDxSummit(payload) {
    const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.spots) ? payload.spots : []);
    const out = [];
    for (const item of list) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const call = String(item.dx_call ?? item.call ?? '').trim().toUpperCase();
        const khz = Number(item.frequency ?? item.freq ?? NaN);
        if (!call || !Number.isFinite(khz) || khz <= 0) {
            continue;
        }
        const band = bandFromKhz(khz);
        if (!band) {
            continue;
        }
        const comment = String(item.info ?? '').trim();
        out.push({
            call,
            khz,
            band,
            comment,
            spotter: String(item.de_call ?? '').trim().toUpperCase(),
            country: String(item.dx_country ?? '').trim(),
            time: parseUtcTime(item.time),
            source: 'dxsummit',
            mode: inferMode(comment, khz, band),
        });
    }
    return out;
}

function upsertSpots(list) {
    let changed = false;
    for (const spot of list) {
        if (!spot.call || !spot.band) {
            continue;
        }
        const key = `${spot.call}|${spot.band}`;
        const prev = spotMap.get(key);
        if (!prev) {
            spotMap.set(key, spot);
            changed = true;
            continue;
        }
        if ((spot.time || 0) >= (prev.time || 0)) {
            const merged = { ...prev, ...spot };
            merged.comment = spot.comment || prev.comment || '';
            merged.country = spot.country || prev.country || '';
            merged.continent = spot.continent || prev.continent || '';
            merged.adif = spot.adif || prev.adif || '';
            spotMap.set(key, merged);
            changed = true;
        }
        else if (!prev.comment && spot.comment) {
            spotMap.set(key, { ...prev, comment: spot.comment });
            changed = true;
        }
    }
    if (changed) {
        spotsVersion += 1;
    }
}

function pruneSpots(now = Date.now()) {
    const ttlMs = Math.max(5, settings.spotTtlMinutes) * 60 * 1000;
    for (const [key, spot] of spotMap) {
        if (now - (spot.time || now) > ttlMs) {
            spotMap.delete(key);
        }
    }
}

/** 每个波段按时间倒序取前 maxSpots 条，再按 BAND_ORDER 排好。 */
function currentSpots() {
    const byBand = new Map();
    for (const spot of spotMap.values()) {
        const arr = byBand.get(spot.band);
        if (arr) {
            arr.push(spot);
        }
        else {
            byBand.set(spot.band, [spot]);
        }
    }
    const out = [];
    for (const band of BAND_ORDER) {
        const arr = byBand.get(band);
        if (!arr) {
            continue;
        }
        arr.sort((a, b) => (b.time || 0) - (a.time || 0));
        out.push(...arr.slice(0, Math.max(10, settings.maxSpots)));
    }
    return out;
}

async function refreshSpots() {
    if (refreshInFlight) {
        return refreshInFlight;
    }
    refreshInFlight = (async () => {
        const jobs = [];
        const errors = [];
        if (settings.hamqthEnabled && settings.spotUrl) {
            jobs.push(fetchText(settings.spotUrl)
                .then((text) => upsertSpots(parseHamQth(text)))
                .catch((error) => { errors.push(`HamQTH: ${errText(error)}`); }));
        }
        if (settings.dxsummitEnabled && settings.dxsummitUrl) {
            jobs.push(fetchText(settings.dxsummitUrl)
                .then((text) => upsertSpots(parseDxSummit(JSON.parse(text))))
                .catch((error) => { errors.push(`DXSummit: ${errText(error)}`); }));
        }
        await Promise.all(jobs);
        pruneSpots();
        lastRefreshAt = Date.now();
        lastError = errors.length ? errors.join('; ') : null;
        if (errors.length) {
            log?.warn?.('DX Spots: refresh error', { error: lastError });
        }
    })().finally(() => {
        refreshInFlight = null;
    });
    return refreshInFlight;
}

// ───────────────────────── 已通联判断 ─────────────────────────

async function loadWorked(force = false) {
    const now = Date.now();
    if (!force && workedCache.at && now - workedCache.at < WORKED_CACHE_MS) {
        return workedCache;
    }
    const any = new Set();
    const band = new Set();
    const names = [];
    try {
        const ops = ctxRef?.operator?.getOtherOperators?.() ?? [];
        const callsigns = [...new Set(ops.map((op) => normalizeCall(op?.callsign)).filter(Boolean))];
        names.push(...callsigns);
        for (const cs of callsigns) {
            try {
                const logbook = ctxRef?.logbook?.forCallsign?.(cs);
                if (!logbook) {
                    continue;
                }
                const snapshot = await logbook.readQsoSnapshot();
                const records = snapshot?.records ?? [];
                for (const qso of records) {
                    const call = normalizeCall(qso?.callsign);
                    if (!call) {
                        continue;
                    }
                    any.add(call);
                    const b = bandFromKhz((Number(qso?.frequency) || 0) / 1000);
                    if (b) {
                        band.add(`${call}|${b}`);
                    }
                }
            }
            catch (error) {
                log?.warn?.('DX Spots: logbook read failed', { callsign: cs, error: errText(error) });
            }
        }
    }
    catch (error) {
        log?.warn?.('DX Spots: cannot enumerate operators', { error: errText(error) });
    }
    workedCache = { at: now, any, band, stamp: `${any.size}:${band.size}`, callsigns: names.join(',') };
    return workedCache;
}

async function buildState() {
    const worked = await loadWorked();
    const spots = currentSpots().map((spot) => {
        const key = `${spot.call}|${spot.band}`;
        const workedBand = worked.band.has(key);
        const workedAny = worked.any.has(spot.call);
        return {
            ...spot,
            worked: workedAny,
            workedBand,
            status: workedBand ? 'worked' : (workedAny ? 'other' : 'new'),
        };
    }).sort((a, b) => (b.time || 0) - (a.time || 0));
    const bandSet = new Set(spots.map((s) => s.band));
    const modeSet = new Set(spots.map((s) => s.mode || 'OTHER'));
    return {
        settings: {
            refreshSeconds: settings.refreshSeconds,
            maxSpots: settings.maxSpots,
            spotTtlMinutes: settings.spotTtlMinutes,
            hamqthEnabled: settings.hamqthEnabled,
            dxsummitEnabled: settings.dxsummitEnabled,
        },
        spots,
        bands: BAND_ORDER.filter((b) => bandSet.has(b)),
        modes: MODE_ORDER.filter((m) => modeSet.has(m)),
        totals: {
            total: spots.length,
            worked: spots.filter((s) => s.worked).length,
            unworked: spots.filter((s) => !s.worked).length,
        },
        operators: worked.callsigns,
        lastRefreshAt,
        lastError,
        spotVersion: spotsVersion,
        workedStamp: worked.stamp,
    };
}

// ───────────────────────── 面板 / 定义 ─────────────────────────

function panelDescriptor() {
    return [{
        id: 'dx-spots-panel',
        title: 'dxSpotsTitle',
        component: 'iframe',
        pageId: PAGE_ID,
        slot: 'main-right',
        width: 'full',
        icon: 'globe',
    }];
}

export default {
    apiVersion: 2,
    name: PLUGIN_NAME,
    version: VERSION,
    minPluginApiVersion: '2.6.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'DX Spots panel on the main page: live HamQTH / DX Summit spots with band, mode and worked / unworked filters and click-to-QSY.',
    permissions: ['network', 'logbook:read'],
    panels: [],
    settings: {
        refreshSeconds: {
            type: 'number',
            default: DEFAULT_SETTINGS.refreshSeconds,
            label: 'refreshSeconds',
            description: 'refreshSecondsDescription',
            min: 15,
            max: 600,
            scope: 'global',
        },
        maxSpots: {
            type: 'number',
            default: DEFAULT_SETTINGS.maxSpots,
            label: 'maxSpots',
            description: 'maxSpotsDescription',
            min: 10,
            max: 200,
            scope: 'global',
        },
        spotTtlMinutes: {
            type: 'number',
            default: DEFAULT_SETTINGS.spotTtlMinutes,
            label: 'spotTtlMinutes',
            description: 'spotTtlMinutesDescription',
            min: 5,
            max: 720,
            scope: 'global',
        },
        hamqthEnabled: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.hamqthEnabled,
            label: 'hamqthEnabled',
            description: 'hamqthEnabledDescription',
            scope: 'global',
        },
        spotUrl: {
            type: 'string',
            default: DEFAULT_SETTINGS.spotUrl,
            label: 'spotUrl',
            description: 'spotUrlDescription',
            scope: 'global',
        },
        dxsummitEnabled: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.dxsummitEnabled,
            label: 'dxsummitEnabled',
            description: 'dxsummitEnabledDescription',
            scope: 'global',
        },
        dxsummitUrl: {
            type: 'string',
            default: DEFAULT_SETTINGS.dxsummitUrl,
            label: 'dxsummitUrl',
            description: 'dxsummitUrlDescription',
            scope: 'global',
        },
    },
    ui: {
        dir: 'ui',
        pages: [{
            id: PAGE_ID,
            title: 'dxSpotsTitle',
            entry: 'spots.html',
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
                log.warn('DX Spots: DigitalRadioEngine export not found; QSY will be disabled');
            }
        }
        catch (error) {
            log.warn('DX Spots: cannot load DigitalRadioEngine', { error: errText(error) });
        }

        try {
            ctx.ui.setPanelContributions(PANEL_GROUP, panelDescriptor());
            ctx.ui.registerPageHandler({
                async onMessage(_pageId, action, payload) {
                    switch (action) {
                        case 'getState':
                            return buildState();
                        case 'refresh':
                            await refreshSpots();
                            return buildState();
                        case 'qsy':
                            await qsy(payload?.khz);
                            return { ok: true };
                        case 'getLocaleStrings':
                            return loadLocales(payload?.locale);
                        default:
                            throw new Error(`Unknown action: ${action}`);
                    }
                },
            });
        }
        catch (error) {
            log.warn('DX Spots: UI registration failed', { error: errText(error) });
        }

        ctx.timers.set('spots', Math.max(15, settings.refreshSeconds) * 1000);
        void refreshSpots();
        log.info('DX Spots panel installed', { version: VERSION, ...settings });
    },

    hooks: {
        onTimer(timerId) {
            if (timerId === 'spots') {
                void refreshSpots();
            }
        },
        onConfigChange(_changes, ctx) {
            settings = readSettings(ctx.config);
            ctx.timers.set('spots', Math.max(15, settings.refreshSeconds) * 1000);
            pruneSpots();
            void refreshSpots();
            log?.info?.('DX Spots config updated', { ...settings });
        },
    },

    async onUnload(ctx) {
        try {
            ctx?.ui?.clearPanelContributions?.(PANEL_GROUP);
        }
        catch {
            // ignore
        }
        engine = null;
        spotMap.clear();
        log?.info?.('DX Spots panel unloaded');
    },
};

// ───────────────────────── 面板页面文案 ─────────────────────────

const LOCALES = {
    zh: {
        dxSpotsTitle: 'DX Spots',
        refresh: '刷新',
        refreshing: '刷新中…',
        all: '全部',
        unworked: '未通联',
        worked: '已通联',
        statusNew: '未通联',
        statusOther: '其他波段',
        statusWorked: '已通联',
        filterBand: '波段',
        filterMode: '模式',
        filterWorked: '通联',
        search: '搜索呼号 / 国家 / 备注',
        empty: '暂无 spot',
        count: '显示 {shown} / 共 {total} 条',
        updatedAt: '更新 {time} UTC',
        loading: '加载中…',
        qsyFail: '转频失败：{msg}',
        qsyOk: '已转到 {khz} kHz',
        qsyTip: '点击转到该频率',
    },
    en: {
        dxSpotsTitle: 'DX Spots',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        all: 'All',
        unworked: 'Unworked',
        worked: 'Worked',
        statusNew: 'New',
        statusOther: 'Other band',
        statusWorked: 'Worked',
        filterBand: 'Band',
        filterMode: 'Mode',
        filterWorked: 'Worked',
        search: 'Search call / country / comment',
        empty: 'No spots',
        count: 'Showing {shown} / {total} spots',
        updatedAt: 'Updated {time} UTC',
        loading: 'Loading…',
        qsyFail: 'QSY failed: {msg}',
        qsyOk: 'QSY to {khz} kHz',
        qsyTip: 'Click to QSY',
    },
};

function loadLocales(locale) {
    return String(locale ?? '').toLowerCase().startsWith('zh') ? LOCALES.zh : LOCALES.en;
}
