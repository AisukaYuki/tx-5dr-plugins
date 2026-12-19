/**
 * tx5dr-tune-guard — 调谐保护插件
 *
 * 目的：把原先要改 dist 文件才能实现的两个调谐行为挪到插件层，
 * 这样 tx5dr 升级覆盖 dist 后行为不会丢。
 *
 *   1. 触发天调时临时把 rf_power 降到最低（FT-891 下限 5W，即 0.05），
 *      调谐结束后恢复原功率。
 *   2. 屏蔽调谐结束时必然出现的 "playback interrupted" —— 结束发射单音
 *      一定会中断播放，这不是故障，以前它把成功的调谐显示成失败。
 *   3. 顺手把看门狗宽限从 1s 放宽到 3s，让 15s 的单音能自己走完。
 *
 * 实现方式：插件与主进程共用同一个 ESM 模块实例，直接包 TuneToneController
 * 原型上的 start/stop。不依赖 dist 里是否已打补丁。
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

const PLUGIN_NAME = 'tx5dr-tune-guard';
const TUNE_REL = 'packages/server/dist/radio/TuneToneController.js';
let TUNE_MODULE_PATH = null;

/** rf_power 是 0..1 的比例；默认 5% 在 100W 机上就是 5W（FT-891 的下限）。 */
const DEFAULT_TUNE_POWER_PERCENT = 5;
/** 原版 watchdog 只给 1000ms 宽限，太紧。 */
const EXTRA_GRACE_MS = 3000;

const WRAPPED = Symbol.for(`${PLUGIN_NAME}.wrapped`);

let log = null;
/** 必须在 onLoad / onConfigChange 里取出来存成普通值：ctx 是带生命周期的代理，
 *  hook 返回后再访问 ctx.config 会抛 PluginInvocationExpiredError。 */
let tunePowerPercentValue = DEFAULT_TUNE_POWER_PERCENT;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function normalizePercent(raw) {
    const percent = typeof raw === 'number' ? raw : Number.parseFloat(raw);
    if (!Number.isFinite(percent)) {
        return DEFAULT_TUNE_POWER_PERCENT;
    }
    return Math.max(1, Math.min(100, Math.round(percent * 10) / 10));
}

/** 用户配置的是百分比，rf_power 要的是 0..1 的比例。 */
function tunePowerRatio() {
    return Math.max(0.01, Math.min(1, tunePowerPercentValue / 100));
}

function readPower(radioManager) {
    const snapshot = radioManager?.getCapabilitySnapshot?.();
    const capability = snapshot?.capabilities?.find((item) => item.id === 'rf_power');
    return typeof capability?.value === 'number' ? capability.value : null;
}

function installStatusFilter(controller) {
    const deps = controller?.deps;
    if (!deps || typeof deps.emitStatus !== 'function' || deps.__tx5drTuneGuardFiltered) {
        return;
    }
    try {
        const emit = deps.emitStatus;
        deps.emitStatus = function filteredEmitStatus(status) {
            if (status && typeof status.error === 'string' && status.error.includes('playback interrupted')) {
                log?.debug?.('TuneGuard dropped expected playback interruption', { error: status.error });
                const { error: _ignored, ...rest } = status;
                return emit.call(deps, rest);
            }
            return emit.apply(deps, arguments);
        };
        Object.defineProperty(deps, '__tx5drTuneGuardFiltered', { value: true, enumerable: false });
    }
    catch (error) {
        // deps 被冻结之类的意外：绝不因为装饰失败而挡住调谐
        log?.warn?.('TuneGuard: could not install status filter', { error: errText(error) });
    }
}

async function restorePower(controller) {
    const previous = controller.__tx5drTuneGuardPower;
    if (previous === null || previous === undefined) {
        return;
    }
    controller.__tx5drTuneGuardPower = null;
    const radioManager = controller.deps?.radioManager;
    if (!radioManager?.isConnected?.()) {
        log?.warn?.('TuneGuard: radio disconnected, pre-tune power not restored', { previous });
        return;
    }
    try {
        await radioManager.writeCapability('rf_power', previous);
        log?.info?.('TuneGuard power restored', { restored: previous });
    }
    catch (error) {
        log?.warn?.('TuneGuard: failed to restore power', { previous, error: errText(error) });
    }
}

function extendWatchdog(controller) {
    if (!controller.watchdog) {
        return;
    }
    clearTimeout(controller.watchdog);
    const budget = (Number(controller.maxDurationMs) || 15000) + EXTRA_GRACE_MS;
    controller.watchdog = setTimeout(() => {
        void controller.stop('timeout').catch((error) => {
            log?.error?.('TuneGuard: auto-stop after watchdog failed', { error: errText(error) });
        });
    }, budget);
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
    description: 'Lower RF power while tuning, restore afterwards, and ignore the expected playback interruption.',
    permissions: [],
    settings: {
        tunePowerPercent: {
            // 字符串：设置表单的数字框按 step=1 校验，5.5 这类值会被判为无效。
            type: 'string',
            default: String(DEFAULT_TUNE_POWER_PERCENT),
            label: 'tunePowerPercent',
            description: 'tunePowerPercentDescription',
            scope: 'global',
        },
    },

    hooks: {
        onConfigChange(_changes, ctx) {
            tunePowerPercentValue = normalizePercent(ctx.config?.tunePowerPercent);
            log?.info?.('TuneGuard config updated', {
                tunePowerPercent: Number((tunePowerRatio() * 100).toFixed(1)),
            });
        },
    },

    async onLoad(ctx) {
        log = ctx.log;
        tunePowerPercentValue = normalizePercent(ctx.config?.tunePowerPercent);
        TUNE_MODULE_PATH = (await resolveTx5drModule(TUNE_REL));
        log?.info?.('module path resolved', { path: TUNE_MODULE_PATH, platform: process.platform });
        let module;
        try {
            module = await resolveBundleExport('TuneToneController');
        }
        catch (error) {
            log.error('TuneGuard: cannot import TuneToneController, plugin inactive', {
                path: TUNE_MODULE_PATH,
                error: errText(error),
            });
            return;
        }
        const Controller = module?.TuneToneController ?? module?.default;
        const controllerUsable = typeof Controller === 'function'
            && typeof Controller.prototype?.start === 'function'
            && typeof Controller.prototype?.stop === 'function';

        // 补丁可以装在导出的类原型上，也可以装在引擎实例的
        // this.tuneToneController 原型上 —— 两者是同一个 prototype 对象。
        const installOn = (targetProto) => {
        const proto = targetProto;
        if (!proto) {
            return false;
        }
        if (proto[WRAPPED]) {
            log.warn('TuneGuard: already installed, skipping');
            return false;
        }

        // 闭包捕获真实实现，模块变量不参与调用链（热重载安全）。
        const realStart = proto.start;
        const realStop = proto.stop;

        proto.start = async function guardedStart(...args) {
            installStatusFilter(this);

            const radioManager = this.deps?.radioManager;
            const alreadyActive = this.active === true;
            let previous = null;
            if (!alreadyActive && radioManager?.isConnected?.()) {
                previous = readPower(radioManager);
                if (previous !== null) {
                    this.__tx5drTuneGuardPower = previous;
                    const ratio = tunePowerRatio();
                    try {
                        await radioManager.writeCapability('rf_power', ratio);
                        log?.info?.('TuneGuard power reduced', {
                            previous,
                            requested: ratio,
                            requestedPercent: Number((ratio * 100).toFixed(1)),
                            applied: readPower(radioManager) ?? undefined,
                        });
                    }
                    catch (error) {
                        this.__tx5drTuneGuardPower = null;
                        log?.warn?.('TuneGuard: failed to lower power, tuning at current power', {
                            error: errText(error),
                        });
                    }
                }
            }

            const result = await realStart.apply(this, args);
            extendWatchdog(this);
            return result;
        };

        proto.stop = async function guardedStop(...args) {
            try {
                return await realStop.apply(this, args);
            }
            finally {
                await restorePower(this);
            }
        };

        Object.defineProperty(proto, WRAPPED, {
            value: { start: proto.start, stop: proto.stop, realStart, realStop },
            enumerable: false,
            configurable: true,
        });
        return true;
        };

        if (controllerUsable) {
            installOn(Controller.prototype);
        }
        else {
            // TuneToneController 不是公开导出（1.1.0 起被打包进 chunk），
            // 改从 DigitalRadioEngine 实例上的 this.tuneToneController 取原型。
            const engineModule = await resolveBundleExport('DigitalRadioEngine');
            const Engine = engineModule?.DigitalRadioEngine;
            const engineProto = Engine?.prototype;
            if (typeof engineProto?.start !== 'function') {
                log.error('TuneGuard: neither TuneToneController nor DigitalRadioEngine.start is available, plugin inactive');
                return;
            }
            const realEngineStart = engineProto.start;
            engineProto.start = async function tuneGuardEngineStart(...args) {
                const result = await realEngineStart.apply(this, args);
                try {
                    if (this?.tuneToneController) {
                        if (installOn(Object.getPrototypeOf(this.tuneToneController))) {
                            log?.info?.('TuneGuard: attached to the engine tune controller');
                        }
                    }
                }
                catch (error) {
                    log?.warn?.('TuneGuard: failed to attach to the engine tune controller', {
                        error: errText(error),
                    });
                }
                return result;
            };
            log.info('TuneGuard: armed on DigitalRadioEngine.start (TuneToneController is not exported)');
            return;
        }
        const modulePath = new URL(import.meta.url).pathname;
        log.info('TuneGuard installed', {
            plugin: PLUGIN_NAME,
            entry: modulePath,
            tunePowerRatio: tunePowerRatio(),
            tunePowerPercent: Number((tunePowerRatio() * 100).toFixed(1)),
            extraGraceMs: EXTRA_GRACE_MS,
        });
    },

    async onUnload() {
        try {
            const module = await resolveBundleExport('TuneToneController');
            const Controller = module.TuneToneController ?? module.default;
            const proto = Controller.prototype;
            const rec = proto?.[WRAPPED];
            // 只有链上还是我们装的包装才还原，避免把别人的包装当成原函数。
            if (rec?.start && proto.start === rec.start) {
                proto.start = rec.realStart;
            }
            if (rec?.stop && proto.stop === rec.stop) {
                proto.stop = rec.realStop;
            }
            if (rec) {
                delete proto[WRAPPED];
            }
        }
        catch (error) {
            log?.warn?.('TuneGuard: failed to unwrap TuneToneController', { error: errText(error) });
        }
        log?.info?.('TuneGuard unloaded');
    },
};
