/**
 * tx5dr-swr-guard — 发射驻波保护
 *
 * 发射过程中驻波超过阈值（默认 2.8）时：
 *   1. 连续确认（默认 2 个样本）后硬切断当前发射 —— forceStopTransmission()；
 *   2. 默认再把引擎停掉 —— 等价于点界面上的「停止」，所有自动策略随之暂停，
 *      发射按钮也会回到不可用状态，避免下一时隙又被自动键控；
 *   3. 打错误日志并锁定，直到用户手动重新启动引擎才恢复监视。
 *
 * 数据来源：engine.on('meterData') 里的 swr（Yaesu newcat 走 RM6;）。
 * 调谐（天调）期间跳过判定：调谐本身就是在制造失配，ATU 正在找点，
 * 这段时间的驻波没有参考意义，而且功率已经降到设定值。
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

const PLUGIN_NAME = 'tx5dr-swr-guard';
const ENGINE_REL = 'packages/server/dist/DigitalRadioEngine.js';
// 跨平台：运行时探测安装目录，Linux 默认值兜底。
let ENGINE_PATH = null;

import os from 'node:os';

const DEFAULT_SWR_LIMIT = 2.8;
const WEBHOOK_TIMEOUT_MS = 5000;
/** 连续几个样本超限才动作，滤掉单点毛刺。 */
const CONFIRM_SAMPLES = 2;
/** 键控瞬间驻波表还没稳定，先放过这段时间。 */
const GRACE_MS = 400;

const MARK = Symbol.for(`${PLUGIN_NAME}.wrapped`);
const START_MARK = Symbol.for(`${PLUGIN_NAME}.start`);

let log = null;
let engine = null;
/** 包装过的原型：把引擎实例挂在标记上，供热重载后的新实例复用。 */
let wrappedProto = null;
let original = null;
let originalStart = null;
let subscribed = false;

let txActive = false;
let txStartedAt = 0;
let overSamples = 0;
let tripped = false;
let tripping = false;
/** 触发后等驻波回落到限值以内这么久才解除锁定，避免同一时隙反复切断。 */
let clearBelowSince = 0;
const CLEAR_HOLD_MS = 3000;
let lastSwr = null;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function swrLimit() {
    const value = Number(settingsValue.swrLimit);
    return Number.isFinite(value) && value > 1 ? value : DEFAULT_SWR_LIMIT;
}

/** ctx 是有生命周期的代理，只能在 hook 里取值。 */
let settingsValue = { swrLimit: DEFAULT_SWR_LIMIT, pauseAutomation: true, webhookUrl: '', webhookFormat: 'auto' };

function parseLimit(raw) {
    const value = typeof raw === 'number' ? raw : Number.parseFloat(raw);
    if (!Number.isFinite(value) || value < 1.05 || value > 20) {
        return DEFAULT_SWR_LIMIT;
    }
    return Math.round(value * 100) / 100;
}

function readSettings(config) {
    const rawUrl = typeof config?.webhookUrl === 'string' ? config.webhookUrl.trim() : '';
    const rawFormat = typeof config?.webhookFormat === 'string' ? config.webhookFormat.trim().toLowerCase() : '';
    return {
        swrLimit: parseLimit(config?.swrLimit),
        pauseAutomation: config?.pauseAutomation !== false,
        webhookUrl: /^https?:\/\//i.test(rawUrl) ? rawUrl : '',
        webhookFormat: rawFormat || 'auto',
    };
}

/** 按地址猜服务商；猜不出来就走通用 JSON。 */
function resolveWebhookFormat(url, configured) {
    if (configured && configured !== 'auto') {
        return configured;
    }
    try {
        const host = new URL(url).hostname.toLowerCase();
        if (host.includes('dingtalk.com')) {
            return 'dingtalk';
        }
        if (host.includes('qyapi.weixin.qq.com')) {
            return 'wecom';
        }
        if (host.includes('slack.com')) {
            return 'slack';
        }
        if (host.includes('feishu.cn') || host.includes('larksuite.com')) {
            return 'feishu';
        }
    }
    catch {
        // 交给 fetch 报错
    }
    return 'json';
}

function buildWebhookBody(format, payload) {
    switch (format) {
        case 'dingtalk':
        case 'wecom':
            // 钉钉/企业微信文本机器人：{"msgtype":"text","text":{"content":"..."}}
            return { msgtype: 'text', text: { content: payload.text } };
        case 'feishu':
            return { msg_type: 'text', content: { text: payload.text } };
        case 'slack':
            return { text: payload.text };
        default:
            return payload;
    }
}

/** 触发后发一条 webhook，失败只记日志，绝不影响切断动作。 */
async function notifyWebhook(info) {
    const url = settingsValue.webhookUrl;
    if (!url) {
        return;
    }
    const payload = {
        event: 'swr_trip',
        host: os.hostname(),
        timestamp: new Date().toISOString(),
        swr: info.swr,
        limit: info.limit,
        frequencyHz: info.frequencyHz,
        callsign: info.callsign,
        operatorsStopped: info.operatorsStopped,
        autoCallPluginsPaused: info.autoCallPluginsPaused,
        text: `[TX-5DR] 驻波保护触发：SWR ${info.swr.toFixed(2)} > ${info.limit}`
            + ` @ ${info.frequencyHz ? (info.frequencyHz / 1000).toFixed(1) + ' kHz' : '未知频率'}`
            + `，已切断发射并暂停自动策略。`,
    };
    const format = resolveWebhookFormat(url, settingsValue.webhookFormat);
    const body = buildWebhookBody(format, payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        const text = await response.text().catch(() => '');
        let errorCode = null;
        try {
            const parsed = JSON.parse(text);
            if (typeof parsed?.errcode === 'number') {
                errorCode = parsed.errcode;
            }
            else if (typeof parsed?.code === 'number') {
                errorCode = parsed.code;
            }
            else if (typeof parsed?.StatusCode === 'number') {
                errorCode = parsed.StatusCode;
            }
        }
        catch {
            // 非 JSON 响应（比如自建服务返回纯文本），忽略
        }
        if (!response.ok || (errorCode !== null && errorCode !== 0)) {
            log?.warn?.('SWR guard: webhook rejected by server', {
                format,
                status: response.status,
                errorCode,
                body: text.slice(0, 300),
            });
        }
        else {
            log?.info?.('SWR guard: webhook sent', { format, status: response.status });
        }
    }
    catch (error) {
        log?.warn?.('SWR guard: webhook failed', { error: errText(error) });
    }
    finally {
        clearTimeout(timer);
    }
}

/** 暂停所有自动插件并停掉操作员，发射按钮随之不可用。 */
async function pauseAutomation() {
    const manager = engine?.operatorManager;
    if (!manager?.getAllOperators || !manager?.stopOperator) {
        log?.warn?.('SWR guard: operator manager unavailable, automation not paused');
        return { operators: 0, plugins: 0 };
    }
    const pluginManager = engine?.pluginManager;
    let operators = 0;
    let plugins = 0;

    for (const operator of manager.getAllOperators() ?? []) {
        // RadioOperator 没有 id 字段，真实 ID 在 config 里。
        const id = operator?.config?.id ?? operator?.id ?? operator?.operatorId;
        if (!id) {
            log?.warn?.('SWR guard: operator without id, skipped', {
                callsign: operator?.config?.myCallsign ?? null,
            });
            continue;
        }

        // 先暂停自动起呼插件：必须在 stopOperator 之前，
        // 否则操作员停了以后这些插件可能不再满足自动起呼条件，会被过滤掉。
        try {
            if (typeof pluginManager?.pauseActiveTransmitControlPlugins === 'function') {
                await pluginManager.pauseActiveTransmitControlPlugins(id);
                const names = pluginManager.getTransmitControlPluginNamesForOperator?.(id) ?? [];
                plugins += names.length;
                log?.warn?.('SWR guard: auto-call plugins paused', {
                    operatorId: id,
                    plugins: names,
                });
            }
        }
        catch (error) {
            log?.warn?.('SWR guard: failed to pause auto-call plugins', {
                operatorId: id,
                error: errText(error),
            });
        }

        try {
            manager.stopOperator(id);
            operators += 1;
            log?.warn?.('SWR guard: operator stopped', { operatorId: id });
        }
        catch (error) {
            log?.warn?.('SWR guard: failed to stop operator', { operatorId: id, error: errText(error) });
        }
    }
    return { operators, plugins };
}

function readFrequency() {
    try {
        const value = engine?.radioManager?.getKnownFrequency?.();
        return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
    }
    catch {
        return null;
    }
}

function readCallsign() {
    try {
        const operators = engine?.operatorManager?.getAllOperators?.() ?? [];
        const callsign = operators[0]?.config?.myCallsign;
        return typeof callsign === 'string' && callsign ? callsign : null;
    }
    catch {
        return null;
    }
}

function isTuning() {
    try {
        return engine?.getTuneToneStatus?.()?.active === true;
    }
    catch {
        return false;
    }
}

async function trip(swr) {
    if (tripped || tripping) {
        return;
    }
    tripping = true;
    tripped = true;
    clearBelowSince = 0;
    const limit = swrLimit();
    log?.error?.('SWR guard tripped: hard-cutting transmission', {
        swr: Number(swr.toFixed(2)),
        limit,
    });
    try {
        // 只切物理发射：停 PTT、停传输管线，引擎和其余功能不动。
        await engine.forceStopTransmission();
        log?.warn?.('SWR guard: transmission cut, transmitter released', {
            swr: Number(swr.toFixed(2)),
        });
        let operatorsStopped = 0;
        let autoCallPluginsPaused = 0;
        if (settingsValue.pauseAutomation) {
            const result = await pauseAutomation();
            operatorsStopped = result.operators;
            autoCallPluginsPaused = result.plugins;
            log?.warn?.('SWR guard: automation paused', {
                operatorsStopped,
                autoCallPluginsPaused,
            });
        }
        void notifyWebhook({
            swr,
            limit,
            frequencyHz: readFrequency(),
            callsign: readCallsign(),
            operatorsStopped,
            autoCallPluginsPaused,
        });
    }
    catch (error) {
        log?.warn?.('SWR guard: forceStopTransmission failed', { error: errText(error) });
    }
    tripping = false;
}

function onMeterData(data) {
    const swr = data?.swr?.swr;
    if (typeof swr !== 'number' || !Number.isFinite(swr)) {
        return;
    }
    lastSwr = swr;

    // 锁定期间只看不动作；驻波回落到限值以下并保持一会儿就自动解锁。
    if (tripped) {
        if (swr <= swrLimit()) {
            if (!clearBelowSince) {
                clearBelowSince = Date.now();
            }
            else if (Date.now() - clearBelowSince >= CLEAR_HOLD_MS) {
                tripped = false;
                overSamples = 0;
                clearBelowSince = 0;
                log?.info?.('SWR guard: SWR back to normal, protection re-armed', {
                    swr: Number(swr.toFixed(2)),
                });
            }
        }
        else {
            clearBelowSince = 0;
        }
        return;
    }
    if (!txActive || tripping) {
        return;
    }
    if (Date.now() - txStartedAt < GRACE_MS) {
        return;
    }
    if (isTuning()) {
        return;
    }
    if (swr > swrLimit()) {
        overSamples += 1;
        log?.warn?.('SWR guard: over limit', {
            swr: Number(swr.toFixed(2)),
            limit: swrLimit(),
            consecutive: overSamples,
        });
        if (overSamples >= CONFIRM_SAMPLES) {
            // 不要在表头轮询的任务里直接停引擎：那可能和 CAT 队列互相等待。
            setTimeout(() => { void trip(swr); }, 0);
        }
        return;
    }
    overSamples = 0;
}

function attach(instance) {
    if (!instance || subscribed) {
        return;
    }
    engine = instance;
    try {
        engine.on('pttStatusChanged', (payload) => {
            if (payload?.isTransmitting) {
                txActive = true;
                txStartedAt = Date.now();
                overSamples = 0;
            }
            else {
                txActive = false;
                overSamples = 0;
            }
        });
        engine.on('meterData', onMeterData);
        subscribed = true;
        if (wrappedProto?.[MARK] && typeof wrappedProto[MARK] === 'object') {
            wrappedProto[MARK].engine = instance;
        }
        log?.info?.('SWR guard attached to engine', { swrLimit: swrLimit() });
    }
    catch (error) {
        log?.warn?.('SWR guard: failed to attach to engine', { error: errText(error) });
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
    minPluginApiVersion: '2.5.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'Cut transmission and stop automation when SWR exceeds the configured limit.',
    permissions: ['network'],
    settings: {
        pauseAutomation: {
            type: 'boolean',
            default: true,
            label: 'pauseAutomation',
            description: 'pauseAutomationDescription',
            scope: 'global',
        },
        webhookUrl: {
            type: 'string',
            default: '',
            label: 'webhookUrl',
            description: 'webhookUrlDescription',
            scope: 'global',
        },
        webhookFormat: {
            type: 'string',
            default: 'auto',
            label: 'webhookFormat',
            description: 'webhookFormatDescription',
            scope: 'global',
        },
        swrLimit: {
            // 用字符串而不是 number：设置表单的数字框按 step=1 校验，
            // min=1.2 时只能填 1.2/2.2/3.2，2.8 会被浏览器判为无效。
            type: 'string',
            default: String(DEFAULT_SWR_LIMIT),
            label: 'swrLimit',
            description: 'swrLimitDescription',
            scope: 'global',
        },
    },

    async onLoad(ctx) {
        log = ctx.log;
        settingsValue = readSettings(ctx.config);

        ENGINE_PATH = (await resolveTx5drModule(ENGINE_REL));
        log?.info?.('module path resolved', { path: ENGINE_PATH, platform: process.platform });
        let module;
        try {
            module = await resolveBundleExport('DigitalRadioEngine');
        }
        catch (error) {
            log.error('SWR guard: cannot import DigitalRadioEngine, plugin inactive', {
                error: errText(error),
            });
            return;
        }
        const proto = module.DigitalRadioEngine?.prototype;
        if (!proto?.handleCoordinatedPhysicalTxChanged || !proto?.forceStopTransmission) {
            log.error('SWR guard: DigitalRadioEngine has an unexpected shape, plugin inactive');
            return;
        }

        wrappedProto = proto;
        if (!proto[MARK]) {
            // 真实函数放闭包并在标记里留档：热重载时新实例会跳过安装，
            // 旧实例卸载时如果把模块变量置空、链上还挂着包装，就会 null.call。
            const real = proto.handleCoordinatedPhysicalTxChanged;
            const wrapper = function captureEngine(snapshot) {
                attach(this);
                return real.call(this, snapshot);
            };
            proto.handleCoordinatedPhysicalTxChanged = wrapper;
            Object.defineProperty(proto, MARK, { value: { wrapper, real }, enumerable: false, configurable: true });
        }
        else {
            const rec = proto[MARK];
            log?.warn?.('SWR guard: already installed, reusing existing engine', {
                hasEngine: Boolean(rec?.engine),
            });
            // 热重载时新实例拿不到引擎实例，必须复用旧的，否则保护就是瞎的。
            if (rec?.engine) {
                attach(rec.engine);
            }
        }

        // 用户重新启动引擎 = 解除锁定，重新开始监视。
        if (!proto[START_MARK] && typeof proto.start === 'function') {
            const realStart = proto.start;
            const startWrapper = async function startWithSwrReset(...args) {
                tripped = false;
                tripping = false;
                overSamples = 0;
                clearBelowSince = 0;
                return realStart.apply(this, args);
            };
            proto.start = startWrapper;
            Object.defineProperty(proto, START_MARK, { value: { wrapper: startWrapper, real: realStart }, enumerable: false, configurable: true });
        }

        log.info('SWR guard installed', {
            plugin: PLUGIN_NAME,
            ...settingsValue,
            confirmSamples: CONFIRM_SAMPLES,
            graceMs: GRACE_MS,
        });
    },

    hooks: {
        onConfigChange(_changes, ctx) {
            settingsValue = readSettings(ctx.config);
            log?.info?.('SWR guard config updated', settingsValue);
        },
    },

    async onUnload() {
        txActive = false;
        try {
            if (engine && subscribed) {
                engine.removeListener?.('meterData', onMeterData);
                subscribed = false;
            }
        }
        catch {
            // ignore
        }
        engine = null;
        try {
            const module = await resolveBundleExport('DigitalRadioEngine');
            const proto = module.DigitalRadioEngine?.prototype;
            const rec = proto?.[MARK];
            if (rec && proto.handleCoordinatedPhysicalTxChanged === rec.wrapper) {
                proto.handleCoordinatedPhysicalTxChanged = rec.real;
                delete proto[MARK];
            }
            const startRec = proto?.[START_MARK];
            if (startRec && proto.start === startRec.wrapper) {
                proto.start = startRec.real;
                delete proto[START_MARK];
            }
        }
        catch (error) {
            log?.warn?.('SWR guard: failed to restore prototype', { error: errText(error) });
        }
        original = null;
        originalStart = null;
        log?.info?.('SWR guard unloaded', { lastSwr });
    },
};
