/**
 * tx5dr-alc-guard — 发射时按 ALC 自动调整发射音频增益
 *
 * 目标：发射过程中 ALC 维持在目标值附近（默认 0.8%），不超过上限（默认 5%）。
 * ALC 一高就说明数字音频推过头了：功率不再增加，只是把互调产物推上去。
 *
 * 数据来源（都是现成的，不需要改 dist）：
 *   - ALC：Hamlib 表头轮询 emit 的 meterData.alc.percent（Yaesu newcat 走 RM4，
 *     300ms 一次）。engine.on('meterData') 就能拿到。
 *   - 增益：audioStreamManager.setVolumeGainDb()，就是 UI 上那个音量滑块。
 *   - 发射状态：engine.on('pttStatusChanged', { isTransmitting })。
 *
 * 控制策略（按「检测时长」窗口内的平均值判断，避免被单点毛刺带跑）：
 *   平均 ALC > maxPercent   → 按超出程度降 1～3 dB
 *   target ~ max            → 不动（死区）
 *   平均 ALC < targetPercent → 每 300ms 加 0.25 dB，且只在本轮发射里见过
 *                             非零 ALC 才加（防止电台不报表时一路推满）
 * 范围限制在本轮发射起始增益的 -18 dB ~ +3 dB 之内。
 *
 * 配置项：targetPercent / maxPercent / windowMs（毫秒，检测时长）。
 * 指示部件：电台控制工具栏上的 ALC 小浮层，显示实时 ALC、平均值和当前增益。
 */



// ── 运行时推导 tx5dr 安装目录（不依赖任何写死的绝对路径）──────────
// 候选顺序：TX5DR_HOME → 插件自身位置推数据根 → Electron resourcesPath
//          → 进程参数的入口文件逐级上溯 → 工作目录逐级上溯。
// 全都找不到就让插件保持 inactive，绝不退回到可能错误的固定路径。
async function resolveTx5drModule(relPath) {
    const [fs, pathMod, urlMod] = await Promise.all([
        import('node:fs/promises'),
        import('node:path'),
        import('node:url'),
    ]);
    const path = pathMod.default ?? pathMod;
    const selfDir = path.dirname(urlMod.fileURLToPath(import.meta.url));
    // 插件位置：<dataRoot>/plugins/<pluginName>/index.js
    const dataRoot = path.resolve(selfDir, '..', '..');
    const roots = [];
    const push = (dir) => {
        if (dir && !roots.includes(dir)) {
            roots.push(dir);
        }
    };
    if (process.env.TX5DR_HOME) {
        push(process.env.TX5DR_HOME);
    }
    for (const sub of ['', 'app', 'resources', 'resources/app', 'resources/app.asar.unpacked', 'app.asar.unpacked']) {
        push(path.join(dataRoot, sub));
    }
    if (process.resourcesPath) {
        push(process.resourcesPath);
        push(path.join(process.resourcesPath, 'app'));
        push(path.join(process.resourcesPath, 'app.asar.unpacked'));
    }
    // 打包成 Electron 应用时：<exe 所在目录>/resources/app
    const exeDir = path.dirname(process.execPath);
    push(exeDir);
    push(path.join(exeDir, 'resources'));
    push(path.join(exeDir, 'resources', 'app'));
    push(path.join(exeDir, 'resources', 'app.asar.unpacked'));
    for (const arg of process.argv.slice(1)) {
        if (!arg || !arg.includes(path.sep)) {
            continue;
        }
        let dir = path.dirname(arg);
        for (let i = 0; i < 6; i += 1) {
            push(dir);
            dir = path.dirname(dir);
        }
    }
    let cwd = process.cwd();
    for (let i = 0; i < 4; i += 1) {
        push(cwd);
        cwd = path.dirname(cwd);
    }
    for (const root of roots) {
        const full = path.join(root, relPath);
        try {
            await fs.access(full);
            // 统一返回 file:// URL：Windows 上 import('D:////...') 会被当成 d: 协议。
            return urlMod.pathToFileURL(full).href;
        }
        catch {
            // 试下一个候选
        }
    }
    return null;
}

const PLUGIN_NAME = 'tx5dr-alc-guard';
const ENGINE_REL = 'packages/server/dist/DigitalRadioEngine.js';
// 跨平台：运行时探测安装目录，Linux 默认值兜底。
let ENGINE_PATH = null;
const PAGE_ID = 'alc-meter';
const PANEL_GROUP = 'alc-guard-panel';

const DEFAULTS = {
    targetPercent: 1.2,
    maxPercent: 5,
    windowMs: 600,
    // 输出功率离设定功率还差多少个百分点以上才继续加增益。
    powerDeadbandPct: 5,
    // 没有功率表时，自动加增益的上限（相对本轮起始增益）。保守点，别一路推满。
    maxBoostDb: 2,
};

const DOWN_STEP_SMALL = 1;
const DOWN_STEP_MEDIUM = 2;
const DOWN_STEP_LARGE = 3;
const UP_STEP = 0.3;
const UP_STEP_FAST = 0.5;
const UP_INTERVAL_MS = 700;
const MAX_CUT_DB = 18;
const MAX_BOOST_DB = 6;
/** 改完增益后等这么久再看表头，否则会拿旧读数继续加。 */
const SETTLE_MS = 600;
const ABS_MIN_DB = -50;
const ABS_MAX_DB = 0;
const LOG_INTERVAL_MS = 1000;

const MARK = Symbol.for(`${PLUGIN_NAME}.wrapped`);

let log = null;
/** 同 tune-guard：ctx 是有生命周期的代理，只能在 hook 里取值，之后用快照。 */
let configValues = { ...DEFAULTS };
let engine = null;
/** 被包装的原型，用来把引擎实例挂到标记上，供热重载后的新实例复用。 */
let wrappedProto = null;
let original = null;
let subscribed = false;

let txActive = false;
/** 仅 FT8/FT4/RTTY 数字模式才允许自动调增益。 */
let digitalTx = false;
/** 电台设定功率（百分比，0..100）。 */
let setPowerPercent = null;
let baselineDb = null;
let currentDb = null;
let sawNonZeroAlc = false;
let lastAdjustAt = 0;
let lastUpAt = 0;
let lastChangeAt = 0;
let ceilingLogged = false;
let samples = 0;
let maxAlcSeen = 0;
let window = [];
let powerWindow = [];

const status = {
    txActive: false,
    alcPercent: null,
    averagePercent: null,
    gainDb: null,
    maxAlcPercent: 0,
    samples: 0,
    adjustments: 0,
    digitalTx: false,
    powerPercent: null,
    setPowerPercent: null,
};

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function num(value, fallback) {
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
}

function parsePercent(raw, fallback, min, max) {
    const value = typeof raw === 'number' ? raw : Number.parseFloat(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
        return fallback;
    }
    return Math.round(value * 100) / 100;
}

function readConfig(config) {
    return {
        targetPercent: parsePercent(config?.targetPercent, DEFAULTS.targetPercent, 0, 50),
        maxPercent: parsePercent(config?.maxPercent, DEFAULTS.maxPercent, 0.2, 50),
        windowMs: Math.max(0, num(config?.windowMs, DEFAULTS.windowMs)),
        powerDeadbandPct: num(config?.powerDeadbandPct, DEFAULTS.powerDeadbandPct),
        maxBoostDb: num(config?.maxBoostDb, DEFAULTS.maxBoostDb),
    };
}

function settings() {
    return { ...configValues };
}

function normalizeMode(value) {
    return typeof value === 'string' ? value.trim().toUpperCase() : '';
}

function clampDb(db, baseDb, maxBoost = MAX_BOOST_DB) {
    const low = Math.max(ABS_MIN_DB, baseDb - MAX_CUT_DB);
    const high = Math.min(ABS_MAX_DB, baseDb + maxBoost);
    return Math.max(low, Math.min(high, db));
}

function stream(instance) {
    return instance?.audioStreamManager;
}

/** 电台当前的设定功率，换算成 0..100 百分比（rf_power 是 0..1 比例）。 */
function readSetPowerPercent(instance) {
    const snapshot = instance?.radioManager?.getCapabilitySnapshot?.();
    const capability = snapshot?.capabilities?.find((item) => item.id === 'rf_power');
    const value = capability?.value;
    return typeof value === 'number' && Number.isFinite(value) ? value * 100 : null;
}

function readDb(instance) {
    const value = stream(instance)?.getVolumeGainDb?.();
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function writeDb(instance, db) {
    stream(instance)?.setVolumeGainDb?.(db);
}

function average(list) {
    if (!list.length) {
        return null;
    }
    return list.reduce((sum, item) => sum + item.pct, 0) / list.length;
}

function averagePower(list) {
    const valid = list.filter((item) => typeof item.pct === 'number');
    if (!valid.length) {
        return null;
    }
    return valid.reduce((sum, item) => sum + item.pct, 0) / valid.length;
}

function onTransmitStart() {
    if (txActive) {
        return;
    }
    const db = readDb(engine);
    if (db === null) {
        log?.warn?.('ALC guard: cannot read current gain, skipping this transmission');
        return;
    }
    txActive = true;
    const mode = normalizeMode(engine?.getEngineMode?.());
    // engineMode 枚举：digital(FT8/FT4) / rtty / voice / cw / image。
    digitalTx = mode === 'DIGITAL' || mode === 'RTTY';
    setPowerPercent = readSetPowerPercent(engine);
    baselineDb = db;
    currentDb = db;
    sawNonZeroAlc = false;
    samples = 0;
    maxAlcSeen = 0;
    lastAdjustAt = 0;
    lastUpAt = 0;
    lastChangeAt = 0;
    ceilingLogged = false;
    window = [];
    powerWindow = [];
    status.txActive = true;
    status.samples = 0;
    status.maxAlcPercent = 0;
    status.adjustments = 0;
    log?.info?.('ALC guard: transmission started', {
        baselineDb: Number(db.toFixed(1)),
        digitalTx,
        setPowerPercent: setPowerPercent === null ? null : Number(setPowerPercent.toFixed(1)),
    });
}

function onTransmitEnd() {
    if (!txActive) {
        return;
    }
    txActive = false;
    const db = readDb(engine);
    log?.info?.('ALC guard: transmission ended', {
        samples,
        maxAlcPercent: Number(maxAlcSeen.toFixed(2)),
        startDb: baselineDb === null ? null : Number(baselineDb.toFixed(1)),
        endDb: db === null ? null : Number(db.toFixed(1)),
        adjustments: status.adjustments,
    });
    // 一次发射只落盘一次，避免每 300ms 写配置。
    if (db !== null && baselineDb !== null && Math.abs(db - baselineDb) >= 0.05) {
        try {
            engine?.audioVolumeController?.setVolumeGainDb?.(db);
        }
        catch (error) {
            log?.warn?.('ALC guard: failed to persist final gain', { error: errText(error) });
        }
    }
    baselineDb = null;
    currentDb = null;
    window = [];
    powerWindow = [];
    status.txActive = false;
    status.averagePercent = null;
    status.gainDb = db === null ? null : Number(db.toFixed(1));
}

function onMeterData(data) {
    if (!txActive || !engine) {
        return;
    }
    const percent = data?.alc?.percent;
    if (typeof percent !== 'number' || !Number.isFinite(percent)) {
        return;
    }
    const now = Date.now();
    if (samples === 0) {
        log?.info?.('ALC guard: meter sample', {
            hasPower: data?.power !== null && data?.power !== undefined,
            powerPercent: typeof data?.power?.percent === 'number' ? data.power.percent : null,
            powerWatts: typeof data?.power?.watts === 'number' ? data.power.watts : null,
        });
    }
    samples += 1;
    if (percent > maxAlcSeen) {
        maxAlcSeen = percent;
    }
    if (percent > 0) {
        sawNonZeroAlc = true;
    }

    const config = settings();
    window.push({ t: now, pct: percent });
    while (window.length && now - window[0].t > Math.max(config.windowMs, 0)) {
        window.shift();
    }
    const avg = average(window);

    // 功率也按同一窗口取平均，避免被单点毛刺（WSJT-X 每个符号间隙功率会掉到 0）带跑。
    const powerPct = typeof data?.power?.percent === 'number' ? data.power.percent : null;
    powerWindow.push({ t: now, pct: powerPct });
    while (powerWindow.length && now - powerWindow[0].t > Math.max(config.windowMs, 0)) {
        powerWindow.shift();
    }
    const avgPowerPct = averagePower(powerWindow);

    status.alcPercent = Number(percent.toFixed(2));
    status.averagePercent = avg === null ? null : Number(avg.toFixed(2));
    status.maxAlcPercent = Number(maxAlcSeen.toFixed(2));
    status.samples = samples;


    const db = currentDb ?? readDb(engine);
    if (db === null) {
        return;
    }
    status.gainDb = Number(db.toFixed(1));
    status.digitalTx = digitalTx;
    status.setPowerPercent = setPowerPercent === null ? null : Number(setPowerPercent.toFixed(1));
    status.powerPercent = avgPowerPct === null ? null : Number(avgPowerPct.toFixed(1));

    // 自动调整只在 FT8/FT4/RTTY 数字模式下启用；其它模式只显示，不动增益。
    if (!digitalTx) {
        return;
    }

    // 表头实际间隔可能比 windowMs 还长（300ms 配置 / ~600ms 实际），
    // 这时窗口里永远只有一个样本，不能等「攒满」才动手。有 2 个样本就够，
    // 甚至连 2 个都没有时，只要单点高得离谱也立刻处理（安全阀）。
    // 上一次改增益之后的一小段时间里，表头还是旧值，直接跳过。
    if (now - lastChangeAt < SETTLE_MS) {
        return;
    }

    const windowReady = config.windowMs <= 0
        || window.length >= 2
        || now - window[0].t >= config.windowMs;
    const spike = percent > config.maxPercent * 3;
    if (!windowReady && !spike) {
        return;
    }

    const judge = spike ? percent : (avg ?? percent);
    let next = db;
    if (judge > config.maxPercent) {
        const step = judge > config.maxPercent * 5
            ? DOWN_STEP_LARGE
            : judge > config.maxPercent * 2 ? DOWN_STEP_MEDIUM : DOWN_STEP_SMALL;
        next = db - step;
    }
    // ALC 在 [target, max] 之间 = 死区：功率哪怕因驻波略低也不动。
    else if (judge < config.targetPercent) {
        // 只有 ALC 也偏低、且功率确实低于设定功率时才加增益追功率。
        const powerLow = avgPowerPct !== null && setPowerPercent !== null
            && avgPowerPct < setPowerPercent - config.powerDeadbandPct
            // 功率接近 0 说明可能根本没发射（或驻波折返），不靠加音量去追。
            && avgPowerPct >= setPowerPercent * 0.1;
        // 没有功率表时才退回旧的「ALC 贴 0 且见过非零」。
        const fallbackBoost = avgPowerPct === null && sawNonZeroAlc;
        if (powerLow || fallbackBoost) {
            if (now - lastUpAt < UP_INTERVAL_MS) {
                return;
            }
            const gap = powerLow && setPowerPercent !== null ? setPowerPercent - avgPowerPct : 0;
            next = db + (gap > 15 || judge < 0.1 ? UP_STEP_FAST : UP_STEP);
        }
    }

    const limit = clampDb(next, baselineDb ?? db, config.maxBoostDb);
    if (limit === next && judge < config.targetPercent && !ceilingLogged) {
        ceilingLogged = true;
        log?.info?.('ALC guard: boost ceiling reached', {
            gainDb: Number(next.toFixed(1)),
            alcPercent: Number(percent.toFixed(2)),
            target: config.targetPercent,
        });
    }
    next = limit;
    if (Math.abs(next - db) < 0.01) {
        return;
    }

    writeDb(engine, Number(next.toFixed(2)));
    currentDb = Number(next.toFixed(2));
    lastChangeAt = now;
    status.gainDb = currentDb;
    status.adjustments += 1;
    if (judge > config.maxPercent) {
        lastAdjustAt = now;
    }
    else {
        lastUpAt = now;
    }

    if (now - lastAdjustAt >= LOG_INTERVAL_MS || Math.abs(next - db) >= 1) {
        log?.info?.('ALC guard: gain adjusted', {
            alcPercent: Number(percent.toFixed(2)),
            averagePercent: avg === null ? null : Number(avg.toFixed(2)),
            windowSamples: window.length,
            windowMs: config.windowMs,
            fromDb: Number(db.toFixed(1)),
            toDb: currentDb,
            target: config.targetPercent,
            max: config.maxPercent,
        });
    }
}

function buildPanel() {
    return [{
            id: 'alc-meter-button',
            title: 'alcPanelTitle',
            component: 'iframe',
            pageId: PAGE_ID,
            slot: 'radio-control-toolbar',
            icon: 'gauge-high',
            openMode: 'popover',
            uiSize: 'sm',
        }];
}

function attach(instance) {
    if (!instance || subscribed) {
        return;
    }
    engine = instance;
    try {
        engine.on('pttStatusChanged', (payload) => {
            if (payload?.isTransmitting) {
                onTransmitStart();
            }
            else {
                onTransmitEnd();
            }
        });
        engine.on('meterData', onMeterData);
        subscribed = true;
        if (wrappedProto?.[MARK] && typeof wrappedProto[MARK] === 'object') {
            wrappedProto[MARK].engine = instance;
        }
        log?.info?.('ALC guard attached to engine');
    }
    catch (error) {
        log?.warn?.('ALC guard: failed to attach to engine', { error: errText(error) });
    }
}

// ── bundle symbol resolver ──────────────────────────────────────────────────
// TX-5DR 1.1.0 bundles packages/*/dist into chunk-*.js, so the per-file paths
// this plugin used before (dist/cw/CWKeyerHardware.js, ...) no longer exist.
// Scan the bundle for the `export { ... }` that names the symbol and import
// only that file. Chunks the host already loaded resolve from the module cache,
// so the plugin patches the same class instance the server is using.
//
// Plugins load while the host is still evaluating its own chunks, so a first
// import can fail transiently; retry briefly instead of giving up.
async function resolveBundleExport(symbol) {
    const [fs, pathMod, urlMod] = await Promise.all([
        import('node:fs/promises'),
        import('node:path'),
        import('node:url'),
    ]);
    const path = pathMod.default ?? pathMod;
    const selfDir = path.dirname(urlMod.fileURLToPath(import.meta.url));
    const roots = [];
    if (process.env.TX5DR_HOME) {
        roots.push(process.env.TX5DR_HOME);
    }
    for (const rel of ['..', '../..', '../../..', '../../../..']) {
        roots.push(path.resolve(selfDir, rel));
    }
    if (process.argv[1]) {
        let dir = path.dirname(process.argv[1]);
        for (let i = 0; i < 6; i += 1) {
            roots.push(dir);
            dir = path.dirname(dir);
        }
    }
    roots.push('/opt/tx5dr', '/usr/share/tx5dr');

    const dirs = [];
    for (const root of roots) {
        dirs.push(path.join(root, 'packages/server/dist'));
        dirs.push(path.join(root, 'packages/contracts/dist'));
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
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isFile() || !entry.name.endsWith('.js')) {
                continue;
            }
            const file = path.join(dir, entry.name);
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

    for (let attempt = 0; attempt < 6; attempt += 1) {
        for (const file of candidates) {
            try {
                return await import(urlMod.pathToFileURL(file).href);
            }
            catch {
                // Chunk still being evaluated by the host; retry below.
            }
        }
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    return null;
}

export default {
    apiVersion: 2,
    name: PLUGIN_NAME,
    version: '1.1.0',
    minPluginApiVersion: '2.6.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'Keep ALC near the configured target while transmitting by trimming the TX audio gain.',
    permissions: [],
    panels: [],
    settings: {
        targetPercent: {
            // 字符串：设置表单的数字框按 step=1 校验，1.2 这类小数会被判为无效。
            type: 'string',
            default: String(DEFAULTS.targetPercent),
            label: 'targetPercent',
            description: 'targetPercentDescription',
            scope: 'global',
        },
        maxPercent: {
            type: 'string',
            default: String(DEFAULTS.maxPercent),
            label: 'maxPercent',
            description: 'maxPercentDescription',
            scope: 'global',
        },
        windowMs: {
            type: 'number',
            default: DEFAULTS.windowMs,
            label: 'windowMs',
            description: 'windowMsDescription',
            min: 0,
            max: 5000,
            scope: 'global',
        },
        powerDeadbandPct: {
            type: 'number',
            default: DEFAULTS.powerDeadbandPct,
            label: 'powerDeadbandPct',
            description: 'powerDeadbandPctDescription',
            min: 0,
            max: 50,
            scope: 'global',
        },
        maxBoostDb: {
            type: 'number',
            default: DEFAULTS.maxBoostDb,
            label: 'maxBoostDb',
            description: 'maxBoostDbDescription',
            min: 0,
            max: 18,
            scope: 'global',
        },
    },
    ui: {
        dir: 'ui',
        pages: [{
                id: PAGE_ID,
                title: 'alcPanelTitle',
                entry: 'alc.html',
                accessScope: 'operator',
                resourceBinding: 'none',
            }],
    },

    async onLoad(ctx) {
        log = ctx.log;
        configValues = readConfig(ctx.config);
        ENGINE_PATH = (await resolveTx5drModule(ENGINE_REL));
        log?.info?.('module path resolved', { path: ENGINE_PATH, platform: process.platform });
        let module;
        try {
            module = await resolveBundleExport('DigitalRadioEngine');
        }
        catch (error) {
            log.error('ALC guard: cannot import DigitalRadioEngine, plugin inactive', {
                error: errText(error),
            });
            return;
        }
        const proto = module.DigitalRadioEngine?.prototype;
        if (!proto?.handleCoordinatedPhysicalTxChanged) {
            log.error('ALC guard: handleCoordinatedPhysicalTxChanged is missing, plugin inactive');
            return;
        }
        wrappedProto = proto;
        if (proto[MARK]) {
            const rec = proto[MARK];
            log.warn('ALC guard: already installed, reusing existing engine', {
                hasEngine: Boolean(rec?.engine),
            });
            // 热重载时旧实例可能还留着标记：复用它的引擎实例，否则新实例的
            // 状态永远是空的，指示面板就会「有图标没数据」。
            if (rec?.engine) {
                attach(rec.engine);
            }
        }
        else {
            // 闭包捕获真实函数，模块变量不再参与调用链（热重载安全）。
            const real = proto.handleCoordinatedPhysicalTxChanged;
            const wrapper = function captureEngine(snapshot) {
                attach(this);
                return real.call(this, snapshot);
            };
            proto.handleCoordinatedPhysicalTxChanged = wrapper;
            Object.defineProperty(proto, MARK, { value: { wrapper, real }, enumerable: false, configurable: true });
        }

        try {
            ctx.ui.setPanelContributions(PANEL_GROUP, buildPanel());
            log?.info?.('ALC guard: panel registered', { slot: 'radio-control-toolbar', pageId: PAGE_ID });
            ctx.ui.registerPageHandler({
                async onMessage(pageId, action, payload) {
                    if (action === 'getStatus') {
                        return { ...status, ...settings(), pageId };
                    }
                    if (action === 'getLocaleStrings') {
                        return loadLocales(payload?.locale);
                    }
                    throw new Error(`Unknown action: ${action}`);
                },
            });
        }
        catch (error) {
            log.warn('ALC guard: UI registration failed', { error: errText(error) });
        }

        log.info('ALC guard installed', {
            plugin: PLUGIN_NAME,
            ...settings(),
        });
    },

    hooks: {
        onConfigChange(_changes, ctx) {
            configValues = readConfig(ctx.config);
            log?.info?.('ALC guard config updated', settings());
        },
    },

    async onUnload(ctx) {
        txActive = false;
        try {
            if (engine && subscribed) {
                engine.removeListener?.('meterData', onMeterData);
                subscribed = false;
            }
        }
        catch (error) {
            log?.warn?.('ALC guard: failed to detach listeners', { error: errText(error) });
        }
        engine = null;
        try {
            ctx?.ui?.clearPanelContributions?.(PANEL_GROUP);
        }
        catch {
            // ignore
        }
        try {
            const module = await resolveBundleExport('DigitalRadioEngine');
            const proto = module.DigitalRadioEngine?.prototype;
            const rec = proto?.[MARK];
            if (rec && proto.handleCoordinatedPhysicalTxChanged === rec.wrapper) {
                proto.handleCoordinatedPhysicalTxChanged = rec.real;
                delete proto[MARK];
            }
        }
        catch (error) {
            log?.warn?.('ALC guard: failed to restore prototype', { error: errText(error) });
        }
        original = null;
        log?.info?.('ALC guard unloaded');
    },
};

// 惰性读取 locales，避免顶层再引一次文件系统。
let localeCache = null;
function loadLocales(locale) {
    if (!localeCache) {
        localeCache = {
            zh: {
                alcPanelTitle: 'ALC 指示',
                alcStateTx: '发射中',
                alcStateIdle: '空闲',
                alcCurrent: '当前',
                alcAverage: '平均',
                alcGain: '增益',
                alcTarget: '目标',
                alcMax: '上限',
                alcPower: '功率',
                alcSetPower: '设定',
                alcNonDigital: '非数字模式，不自动调整',
            },
            en: {
                alcPanelTitle: 'ALC Meter',
                alcStateTx: 'Transmitting',
                alcStateIdle: 'Idle',
                alcCurrent: 'Current',
                alcAverage: 'Average',
                alcGain: 'Gain',
                alcTarget: 'Target',
                alcMax: 'Max',
                alcPower: 'Power',
                alcSetPower: 'Set',
                alcNonDigital: 'Non-digital mode, no auto adjust',
            },
        };
    }
    return localeCache[locale] ?? localeCache.en;
}
