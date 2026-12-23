/**
 * TX-5DR · WWA（World Wide Award）面板插件 v1.0.0
 *
 * 主页右侧（main-right）独立面板，数据来自 hamaward.cloud（无需 API key）：
 *   - 活动页：OnAir 列表 + DX Cluster spots（hamaward 自己的 spot 汇总）
 *   - 成绩页：我的官方 WWA 成绩（排名 / 积分 / QSO 数 / 模式数 / 波段数）
 *   - 本地日志：按 WWA 规则实时计算「今日(UTC)是否已通联」（同呼号 + 同波段 + 同模式，
 *     每个特设台每天每波段每模式只算一次）以及今日本地积分（CW 10 / SSB 5 / FT8,FT4,FT2 2 / RTTY,PSK 5）。
 *
 * 参照 tx5dr-dx-spots 的结构：resolveBundleExport 找 DigitalRadioEngine 取单例（QSY 用），
 * iframe 页面通过 window.tx5dr.invoke 调后端 getState / refresh / qsy / getLocaleStrings。
 */

import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import {
    WWA_BAND_ORDER,
    DIGI_MODES,
    bandFromKhz,
    normalizeModeWord,
    utcDateKey,
    parseOnAir,
    parseSpots,
    parseScoreTotals,
    parsePageTitle,
    pageLooksLive,
} from './wwa-parse.mjs';

const PLUGIN_NAME = 'tx5dr-wwa';
const PAGE_ID = 'wwa';
const PANEL_GROUP = 'wwa-panel';
const VERSION = '1.1.0';
const BASE_URL = 'https://hamaward.cloud';
// hamaward.cloud 页面很大、在部分网络下加载很慢（实测 aw426 约 420 KB 的整页下载约需十分钟）；
// 超时按 15 分钟计；抓取失败的条目不会抛异常，保留上一次成功的数据。
const PAGE_FETCH_TIMEOUT_MS = 900000;
const MAX_ROWS = 400;

const DEFAULT_SETTINGS = {
    callsign: '',
    awardCode: '471',
    refreshSeconds: 90,
    scoreRefreshMinutes: 15,
};

const MODE_POINTS = { CW: 10, SSB: 5, FT8: 2, FT4: 2, FT2: 2, RTTY: 5, PSK: 5 };

/**
 * TX-5DR 1.1.0 起 packages/server/dist 被打包成 index.js + chunk-*.js，没有单文件模块。
 * 扫描安装目录下 server / contracts 的 dist，找带 `export { ... DigitalRadioEngine ... }` 的 chunk 再 import。
 * （和 tx5dr-dx-spots / tx5dr-cqww-cw 同一做法；Linux / Windows 宿主都适用。）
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

// ───────────────────────── 运行时状态 ─────────────────────────

let log = null;
let ctxRef = null;
let operatorCallCache = [];
let engine = null;
let settings = { ...DEFAULT_SETTINGS };

/** 活动页解析结果（最近一次成功的缓存）。 */
let clusterState = { at: 0, okAt: 0, ok: false, error: '', title: '', live: false, onair: [], spots: [] };
let refreshInFlight = null;

/** 我的成绩页解析结果。 */
let scoreState = { at: 0, callsign: '', ok: false, error: '', totals: null, title: '', live: false };
let scoreInFlight = null;

/** 本地已通联缓存（读日志簿较贵，缓存 10 秒；跨 UTC 日自动失效）。 */
let workedCache = {
    at: 0, today: '', todaySet: new Set(), everSet: new Set(), cells: new Set(),
    todayByCall: new Map(), everCalls: new Set(), everBandCalls: new Set(),
    todayPoints: 0, todayCells: 0, todayCalls: 0, totalQso: 0, readErrors: 0,
};
const WORKED_CACHE_MS = 10000;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function normalizeCall(value) {
    return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function normalizeAwardCode(value) {
    const s = String(value ?? '').trim();
    return /^\d{1,5}$/.test(s) ? s : DEFAULT_SETTINGS.awardCode;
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
        callsign: normalizeCall(text('callsign', DEFAULT_SETTINGS.callsign)),
        awardCode: normalizeAwardCode(text('awardCode', DEFAULT_SETTINGS.awardCode)),
        refreshSeconds: Math.round(number('refreshSeconds', DEFAULT_SETTINGS.refreshSeconds, 15, 600)),
        scoreRefreshMinutes: Math.round(number('scoreRefreshMinutes', DEFAULT_SETTINGS.scoreRefreshMinutes, 5, 1440)),
    };
}

/** 操作员快照里登记的所有呼号（通常只有一个）。有效 ctx 调用期内直接读取并记入缓存；
 *  ctx 过期（如定时器回调 await 之后）时返回最近一次有效调用读到的缓存。 */
function operatorCallsigns() {
    try {
        const ops = ctxRef?.operator?.getOtherOperators?.() ?? [];
        const list = [];
        for (const op of ops) {
            const cs = normalizeCall(op?.callsign);
            if (cs && !list.includes(cs)) {
                list.push(cs);
            }
        }
        if (list.length) {
            operatorCallCache = list;
        }
        return list.length ? list : operatorCallCache;
    }
    catch {
        return operatorCallCache;
    }
}

/** 成绩页用哪个呼号：设置里填的优先（可用它查看别人的成绩），否则取第一个操作员呼号。 */
function primaryCallsign() {
    if (settings.callsign) {
        return settings.callsign;
    }
    return operatorCallsigns()[0] || '';
}

function clusterUrl() {
    return `${BASE_URL}/aw${settings.awardCode}?iframe=1&nojs=0&activator_call=WWA&awdwlbt=0`;
}

function scoreUrl(callsign) {
    return `${BASE_URL}/aw${settings.awardCode}?iframe=1&nojs=0&tab=4&activator_call=WWA&score=1`
        + `&callsign=${encodeURIComponent(callsign)}&country=&score_name=all_mix`;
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
    log?.info?.('WWA: QSY', { khz });
}

// ───────────────────────── 抓取 ─────────────────────────

async function fetchText(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PAGE_FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: {
                'User-Agent': 'TX-5DR-WWA/1.0',
                'Accept': 'text/html,application/xhtml+xml',
            },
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

/** 拉取并解析活动页（OnAir + spots）。失败时保留上一份成功数据；不会抛异常。 */
function refreshAward(force = false) {
    if (refreshInFlight) {
        return refreshInFlight;
    }
    const now = Date.now();
    if (!force && clusterState.at && now - clusterState.at < settings.refreshSeconds * 1000) {
        return Promise.resolve();
    }
    refreshInFlight = (async () => {
        try {
            const html = await fetchText(clusterUrl());
            const title = parsePageTitle(html);
            const live = pageLooksLive(html);
            const onair = parseOnAir(html);
            const spots = parseSpots(html);
            clusterState = { at: Date.now(), okAt: Date.now(), ok: true, error: '', title, live, onair, spots };
            log?.info?.('WWA: award page refreshed', { title, live, onair: onair.length, spots: spots.length });
        }
        catch (error) {
            clusterState = { ...clusterState, at: Date.now(), ok: false, error: errText(error) };
            log?.warn?.('WWA: award page fetch failed', { error: errText(error) });
        }
        finally {
            refreshInFlight = null;
        }
    })();
    return refreshInFlight;
}

/** 拉取并解析我的成绩页；不会抛异常。 */
function refreshScore(force = false) {
    if (scoreInFlight) {
        return scoreInFlight;
    }
    const cs = primaryCallsign();
    if (!cs) {
        return Promise.resolve();
    }
    const now = Date.now();
    if (!force && scoreState.at && scoreState.callsign === cs
        && now - scoreState.at < settings.scoreRefreshMinutes * 60000) {
        return Promise.resolve();
    }
    scoreInFlight = (async () => {
        try {
            const html = await fetchText(scoreUrl(cs));
            const title = parsePageTitle(html);
            const live = pageLooksLive(html);
            const totals = parseScoreTotals(html);
            scoreState = { at: Date.now(), callsign: cs, ok: !!totals, error: '', totals: totals || null, title, live };
            log?.info?.('WWA: score page refreshed', { callsign: cs, title, live, points: totals?.points ?? null });
        }
        catch (error) {
            scoreState = { ...scoreState, at: Date.now(), callsign: cs, ok: false, error: errText(error) };
            log?.warn?.('WWA: score page fetch failed', { error: errText(error) });
        }
        finally {
            scoreInFlight = null;
        }
    })();
    return scoreInFlight;
}

/** 定时器每次触发：活动页到期则刷、成绩页到期则刷。 */
async function tick() {
    // 在 onTimer 的调用期内同步刷新操作员呼号缓存（await 之后 ctx 过期就取不到了）。
    operatorCallsigns();
    await refreshAward(false);
    await refreshScore(false);
}

// ───────────────────────── 本地日志通联判断 / 今日积分 ─────────────────────────

/** QSO 记录的模式 → WWA 用的规范模式（CW / SSB / FT8 / FT4 / FT2 / RTTY / PSK）。 */
function modeFromRecord(qso) {
    const raw = String(qso?.mode ?? '').trim().toUpperCase();
    const sub = String(qso?.submode ?? '').trim().toUpperCase();
    if (raw === 'CW') {
        return 'CW';
    }
    if (raw === 'SSB' || raw === 'USB' || raw === 'LSB') {
        return 'SSB';
    }
    if (raw === 'FT8' || raw === 'FT4' || raw === 'FT2') {
        return raw;
    }
    if (raw === 'RTTY') {
        return 'RTTY';
    }
    if (/^PSK\d*$/.test(raw) || raw === 'BPSK' || raw === 'QPSK') {
        return 'PSK';
    }
    if (raw === 'MFSK') {
        return sub === 'FT4' ? 'FT4' : sub === 'FT2' ? 'FT2' : /^PSK/.test(sub) ? 'PSK' : '';
    }
    if (sub === 'USB' || sub === 'LSB') {
        return 'SSB';
    }
    if (sub === 'FT8' || sub === 'FT4' || sub === 'FT2' || sub === 'RTTY') {
        return sub;
    }
    if (/^PSK/.test(sub)) {
        return 'PSK';
    }
    return '';
}

function pointsForMode(mode) {
    return MODE_POINTS[mode] ?? 0;
}

/** 读取所有操作员（+设置里指定的呼号）的本地日志，算今日已通联集合与今日积分。 */
async function loadWorked(force = false) {
    const now = Date.now();
    const today = utcDateKey(now);
    if (!force && workedCache.at && workedCache.today === today && now - workedCache.at < WORKED_CACHE_MS) {
        return workedCache;
    }
    const callsigns = new Set();
    if (settings.callsign) {
        callsigns.add(settings.callsign);
    }
    for (const cs of operatorCallsigns()) {
        callsigns.add(cs);
    }
    const todaySet = new Set();
    const everSet = new Set();
    const cells = new Set();
    const todayByCall = new Map();
    const everCalls = new Set();
    const everBandCalls = new Set();
    let totalQso = 0;
    let readErrors = 0;
    for (const cs of callsigns) {
        try {
            const logbook = ctxRef?.logbook?.forCallsign?.(cs);
            if (!logbook) {
                continue;
            }
            const snapshot = await logbook.readQsoSnapshot();
            const records = snapshot?.records ?? [];
            for (const qso of records) {
                totalQso += 1;
                const call = normalizeCall(qso?.callsign);
                if (!call) {
                    continue;
                }
                const band = bandFromKhz((Number(qso?.frequency) || 0) / 1000);
                if (!band) {
                    continue;
                }
                const mode = modeFromRecord(qso);
                if (!mode) {
                    continue;
                }
                const key = `${call}|${band}|${mode}`;
                everSet.add(key);
                everCalls.add(call);
                everBandCalls.add(`${call}|${band}`);
                const dk = utcDateKey(Number(qso?.startTime) || 0);
                if (dk === today) {
                    todaySet.add(key);
                    let list = todayByCall.get(call);
                    if (!list) {
                        list = new Set();
                        todayByCall.set(call, list);
                    }
                    list.add(`${band}|${mode}`);
                }
                // 特别台规则：呼号以 WWA 结尾（WWA 2026/2027 的特设台呼号都是 *WWA）。
                if (dk === today && call.endsWith('WWA') && pointsForMode(mode) > 0) {
                    cells.add(key);
                }
            }
        }
        catch (error) {
            readErrors += 1;
            log?.warn?.('WWA: logbook read failed', { callsign: cs, error: errText(error) });
        }
    }
    let todayPoints = 0;
    const callSet = new Set();
    for (const c of cells) {
        const parts = c.split('|');
        todayPoints += pointsForMode(parts[2]);
        callSet.add(parts[0]);
    }
    workedCache = {
        at: now, today, todaySet, everSet, cells,
        todayByCall, everCalls, everBandCalls,
        todayPoints, todayCells: cells.size, todayCalls: callSet.size, totalQso, readErrors,
    };
    return workedCache;
}

/** 某个模式需要查哪些 log 模式：DIGI 组 → 5 种数字模式；OTHER/空 → 不限模式；其余精确。 */
function modesToCheck(mode) {
    const m = normalizeModeWord(mode);
    if (!m || m === 'OTHER') {
        return null;
    }
    if (m === 'DIGI') {
        return DIGI_MODES;
    }
    return [m];
}

function hasWorked(set, call, band, mode) {
    const list = modesToCheck(mode);
    if (!list) {
        const prefix = `${call}|${band}|`;
        for (const v of set) {
            if (v.startsWith(prefix)) {
                return true;
            }
        }
        return false;
    }
    for (const m of list) {
        if (set.has(`${call}|${band}|${m}`)) {
            return true;
        }
    }
    return false;
}

const MODE_SORT = ['CW', 'SSB', 'FT8', 'FT4', 'FT2', 'RTTY', 'PSK'];

/** 某呼号今日已通联的「波段 模式」列表（如 ['40m FT8', '20m FT4']），按波段+具体模式排序。 */
function todayCellsFor(call, worked) {
    const set = worked?.todayByCall?.get?.(call);
    if (!set) {
        return [];
    }
    return Array.from(set)
        .map((cell) => {
            const parts = cell.split('|');
            return { b: parts[0], m: parts[1], out: `${String(parts[0] || '').replace(/M$/, 'm')} ${parts[1]}` };
        })
        .sort((a, b) => {
            const d = WWA_BAND_ORDER.indexOf(a.b) - WWA_BAND_ORDER.indexOf(b.b);
            if (d !== 0) {
                return d;
            }
            const ia = MODE_SORT.indexOf(a.m);
            const ib = MODE_SORT.indexOf(b.m);
            return (ia < 0 ? MODE_SORT.length : ia) - (ib < 0 ? MODE_SORT.length : ib);
        })
        .map((x) => x.out);
}

// ───────────────────────── 状态装配 ─────────────────────────

async function buildState() {
    let worked;
    try {
        worked = await loadWorked();
    }
    catch (error) {
        log?.warn?.('WWA: cannot read local logbook', { error: errText(error) });
        worked = workedCache;
    }
    const targets = [];
    const seen = new Set();
    for (const x of clusterState.onair) {
        const call = normalizeCall(x.call);
        if (!call) {
            continue;
        }
        const band = x.band || '';
        const mode = normalizeModeWord(x.mode) || 'OTHER';
        const id = `onair|${call}|${band}|${mode}|${x.operator || ''}`;
        if (seen.has(id)) {
            continue;
        }
        seen.add(id);
        targets.push({
            kind: 'onair', id, call, band, mode, khz: 0, time: 0,
            operator: x.operator || '', spotter: '', comment: '',
            workedToday: hasWorked(worked.todaySet, call, band, mode),
            workedEver: hasWorked(worked.everSet, call, band, mode),
            todayCells: todayCellsFor(call, worked),
            newCall: !worked.everCalls.has(call),
            newOnBand: !worked.everBandCalls.has(`${call}|${band}`),
        });
    }
    for (const s of clusterState.spots) {
        const call = normalizeCall(s.call);
        const band = s.band || '';
        if (!call || !band) {
            continue;
        }
        const mode = normalizeModeWord(s.mode) || 'OTHER';
        const id = `spot|${call}|${band}|${mode}|${s.timeText || ''}|${s.khz}`;
        if (seen.has(id)) {
            continue;
        }
        seen.add(id);
        targets.push({
            kind: 'spot', id, call, band, mode, khz: s.khz, time: s.time || 0, timeText: s.timeText || '',
            operator: '', spotter: s.spotter || '', comment: s.comment || '',
            sources: Array.isArray(s.sources) ? s.sources : [],
            workedToday: hasWorked(worked.todaySet, call, band, mode),
            workedEver: hasWorked(worked.everSet, call, band, mode),
            todayCells: todayCellsFor(call, worked),
            newCall: !worked.everCalls.has(call),
            newOnBand: !worked.everBandCalls.has(`${call}|${band}`),
        });
    }
    targets.sort((a, b) => {
        if (a.workedToday !== b.workedToday) {
            return a.workedToday ? 1 : -1; // 今日未通的排前面
        }
        if (a.kind !== b.kind) {
            return a.kind === 'onair' ? -1 : 1;
        }
        const ia = WWA_BAND_ORDER.indexOf(a.band);
        const ib = WWA_BAND_ORDER.indexOf(b.band);
        if (ia !== ib) {
            return ia - ib;
        }
        return a.call.localeCompare(b.call);
    });
    const workedCount = targets.filter((t) => t.workedToday).length;
    const official = scoreState.totals
        ? { ...scoreState.totals, at: scoreState.at, callsign: scoreState.callsign || '' }
        : null;
    return {
        settings: { ...settings },
        callsign: primaryCallsign(),
        operatorCalls: operatorCallsigns(),
        event: { live: clusterState.live, title: clusterState.title, okAt: clusterState.okAt || 0, at: clusterState.at || 0 },
        today: worked.today,
        targets,
        totals: {
            onair: targets.filter((t) => t.kind === 'onair').length,
            spots: targets.filter((t) => t.kind === 'spot').length,
            total: targets.length,
            worked: workedCount,
            unworked: targets.length - workedCount,
        },
        my: {
            todayPoints: worked.todayPoints,
            todayCells: worked.todayCells,
            todayCalls: worked.todayCalls,
            totalQso: worked.totalQso,
            readErrors: worked.readErrors,
        },
        official,
        officialError: scoreState.error || '',
        officialAt: scoreState.at || 0,
        sources: [
            {
                id: 'award', name: 'hamaward.cloud', ok: clusterState.ok,
                error: clusterState.error || '', at: clusterState.at || 0,
            },
            {
                id: 'score', name: 'hamaward score', ok: scoreState.ok,
                error: scoreState.error || '', at: scoreState.at || 0,
            },
        ],
        lastRefreshAt: clusterState.okAt || 0,
        lastError: clusterState.error || '',
    };
}

// ───────────────────────── 面板 / 插件定义 ─────────────────────────

function panelDescriptor() {
    return [{
        id: 'wwa-panel',
        title: 'wwaTitle',
        component: 'iframe',
        pageId: PAGE_ID,
        slot: 'main-right',
        width: 'full',
        icon: 'award',
    }];
}

export default {
    apiVersion: 2,
    name: PLUGIN_NAME,
    version: VERSION,
    minPluginApiVersion: '2.6.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'World Wide Award panel on the main page: OnAir stations and DX cluster spots from hamaward.cloud, local worked-today check by band/mode, and my official WWA score.',
    permissions: ['network', 'logbook:read'],
    panels: [],
    settings: {
        callsign: {
            type: 'string',
            default: '',
            label: 'callsignLabel',
            description: 'callsignDescription',
            scope: 'global',
        },
        awardCode: {
            type: 'string',
            default: DEFAULT_SETTINGS.awardCode,
            label: 'awardCodeLabel',
            description: 'awardCodeDescription',
            scope: 'global',
        },
        refreshSeconds: {
            type: 'number',
            default: DEFAULT_SETTINGS.refreshSeconds,
            label: 'refreshSecondsLabel',
            description: 'refreshSecondsDescription',
            min: 15,
            max: 600,
            scope: 'global',
        },
        scoreRefreshMinutes: {
            type: 'number',
            default: DEFAULT_SETTINGS.scoreRefreshMinutes,
            label: 'scoreRefreshMinutesLabel',
            description: 'scoreRefreshMinutesDescription',
            min: 5,
            max: 1440,
            scope: 'global',
        },
    },
    ui: {
        dir: 'ui',
        pages: [{
            id: PAGE_ID,
            title: 'wwaTitle',
            entry: 'wwa.html',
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
                log.warn('WWA: DigitalRadioEngine export not found; QSY will be disabled');
            }
        }
        catch (error) {
            log.warn('WWA: cannot load DigitalRadioEngine', { error: errText(error) });
        }

        try {
            ctx.ui.setPanelContributions(PANEL_GROUP, panelDescriptor());
            ctx.ui.registerPageHandler({
                async onMessage(_pageId, action, payload) {
                    switch (action) {
                        case 'getState':
                            return buildState();
                        case 'refresh':
                            // 活动页/成绩页在慢网络下要几分钟到十几分钟才能下完；这里只发起抓取
                            // （refreshAward / refreshScore 有 in-flight 去重），马上带上当前状态返回，
                            // 避免页面请求超过反向代理超时。
                            void refreshAward(true);
                            void refreshScore(true);
                            await loadWorked(true);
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
            log.warn('WWA: UI registration failed', { error: errText(error) });
        }

        ctx.timers.set('wwa', Math.max(15, settings.refreshSeconds) * 1000);
        void tick();
        void refreshScore(true);
        log.info('WWA panel installed', { version: VERSION, ...settings });
    },

    hooks: {
        onTimer(timerId) {
            if (timerId === 'wwa') {
                void tick();
            }
        },
        onConfigChange(_changes, ctx) {
            settings = readSettings(ctx.config);
            ctx.timers.set('wwa', Math.max(15, settings.refreshSeconds) * 1000);
            void refreshAward(true);
            void refreshScore(true);
            log?.info?.('WWA config updated', { ...settings });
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
        refreshInFlight = null;
        scoreInFlight = null;
        clusterState = { at: 0, okAt: 0, ok: false, error: '', title: '', live: false, onair: [], spots: [] };
        scoreState = { at: 0, callsign: '', ok: false, error: '', totals: null, title: '', live: false };
        workedCache = { at: 0, today: '', todaySet: new Set(), everSet: new Set(), cells: new Set(), todayByCall: new Map(), everCalls: new Set(), everBandCalls: new Set(), todayPoints: 0, todayCells: 0, todayCalls: 0, totalQso: 0, readErrors: 0 };
        log?.info?.('WWA panel unloaded');
    },
};

// ───────────────────────── 面板页面文案 ─────────────────────────

const LOCALES = {
    zh: {
        wwaTitle: 'WWA 通联',
        refresh: '刷新',
        refreshing: '刷新中…',
        chipUnworked: '今日未通',
        chipWorked: '今日已通',
        chipOnAir: 'OnAir',
        chipSpots: 'Spots',
        chipOfficial: '官方积分',
        bandAll: '全部波段',
        modeAll: '全部模式',
        statusAll: '全部状态',
        statusUnworked: '今日未通',
        statusWorked: '今日已通',
        badgeWorked: '今日已通',
        badgeUnworked: '今日未通',
        badgeNewCall: '新呼号',
        newCallTip: '首次与你通联的呼号（此前从未通联过）',
        badgeNewBand: '本波段新台',
        newBandTip: '此前从未在此波段通联过该呼号',
        todayLabel: '今日已通',
        todayNone: '无',
        tagOnAir: 'OnAir',
        tagSpot: 'Spot',
        myToday: '今日本地：{cells} 格 / {points} 分 · 特设台 {calls} 个',
        officialLine: '官网：第 {rank}/{total} 名 · {points} 分 · {qso} QSO · {modes} 模式 · {bands} 波段',
        officialNone: '官网暂无成绩（活动未开始或尚无通联）',
        officialError: '成绩页读取失败：{msg}',
        noCallsign: '未获取到呼号',
        search: '搜索呼号 / 备注 / 操作员',
        empty: '暂无 OnAir 或 Spot',
        count: '显示 {shown} / 共 {total} 条',
        foot: '更新 {time} UTC · 今日 {today} UTC',
        srcOk: '正常',
        srcFail: '失败',
        srcOff: '—',
        eventIdle: '活动尚未开始或暂无 OnAir 数据（{title}）',
        loading: '加载中…',
        qsyFail: '转频失败：{msg}',
        qsyOk: '已转到 {khz} kHz',
        qsyTip: '点击转到该频率',
        qrzLookup: '在 QRZ.com 查看 {call}',
        hamqthLookup: '在 HamQTH 查看 {call}',
        opLabel: '操作员 {op}',
        spotterLabel: 'Spotter {call}',
    },
    en: {
        wwaTitle: 'WWA Panel',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        chipUnworked: 'Not worked today',
        chipWorked: 'Worked today',
        chipOnAir: 'OnAir',
        chipSpots: 'Spots',
        chipOfficial: 'Official score',
        bandAll: 'All bands',
        modeAll: 'All modes',
        statusAll: 'All status',
        statusUnworked: 'Not worked today',
        statusWorked: 'Worked today',
        badgeWorked: 'Worked today',
        badgeUnworked: 'Not worked today',
        badgeNewCall: 'New call',
        newCallTip: 'Never worked this callsign before',
        badgeNewBand: 'New on band',
        newBandTip: 'Never worked this callsign on this band before',
        todayLabel: 'Worked today',
        todayNone: 'none',
        tagOnAir: 'OnAir',
        tagSpot: 'Spot',
        myToday: 'Local today: {cells} cells / {points} pts · {calls} special stations',
        officialLine: 'Official: rank {rank}/{total} · {points} pts · {qso} QSO · {modes} modes · {bands} bands',
        officialNone: 'No official score yet (event not started or no QSOs)',
        officialError: 'Score page failed: {msg}',
        noCallsign: 'No callsign',
        search: 'Search call / comment / operator',
        empty: 'No OnAir or spots',
        count: 'Showing {shown} / {total} rows',
        foot: 'Updated {time} UTC · today {today} UTC',
        srcOk: 'OK',
        srcFail: 'failed',
        srcOff: '—',
        eventIdle: 'Event not started or no OnAir data yet ({title})',
        loading: 'Loading…',
        qsyFail: 'QSY failed: {msg}',
        qsyOk: 'QSY to {khz} kHz',
        qsyTip: 'Click to QSY',
        qrzLookup: 'Look up {call} on QRZ.com',
        hamqthLookup: 'Look up {call} on HamQTH',
        opLabel: 'Operator {op}',
        spotterLabel: 'Spotter {call}',
    },
};

function loadLocales(locale) {
    return String(locale ?? '').toLowerCase().startsWith('zh') ? LOCALES.zh : LOCALES.en;
}
