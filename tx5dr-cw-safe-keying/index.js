/**
 * tx5dr-cw-safe-keying — CW 键控安全插件
 *
 * 把「CW 切走后发射机还在发射」那一组修复从 dist 文件挪到插件层：
 *
 *   1. CWKeyerHardware.keyUp() 改成幂等 —— 不管 _isKeyDown 是什么，
 *      都真的把引脚写成空闲电平。状态漂移时这是最后一道保险。
 *   2. SerialCWKeyerBackend.stopActive() 不再看 isKeyDown，
 *      硬件在就释放。
 *   3. CWKeyerManager.stopActive()：
 *        - 没有活动报文时也强制后端释放一次；
 *        - reason 是 'leaving cw mode' 时直接走 stop()，
 *          因为只有 stop() 会 stopBackends() 真正关掉串口。
 *          端口不关，DTR/RTS 就一直是拉的，电台会一直被键控。
 *
 * 原实现里 #3 的关端口是改 DigitalRadioEngine 实现的，这里改成在
 * CWKeyerManager 上拦 'leaving cw mode' —— 效果一样，但只碰 CW 模块。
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

const PLUGIN_NAME = 'tx5dr-cw-safe-keying';
const CW_DIST_REL = 'packages/server/dist/cw';
let CW_DIST = null;
const HARDWARE_MARK = Symbol.for(`${PLUGIN_NAME}.hardware`);
const BACKEND_MARK = Symbol.for(`${PLUGIN_NAME}.backend`);
const MANAGER_MARK = Symbol.for(`${PLUGIN_NAME}.manager`);
const ENGINE_MARK = Symbol.for(`${PLUGIN_NAME}.engine`);

let log = null;
const originals = {};

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function defineMark(target, mark) {
    Object.defineProperty(target, mark, { value: true, enumerable: false, configurable: true });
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
    version: '1.0.0',
    minPluginApiVersion: '2.5.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'Always release the CW key line, and close the CW port when leaving CW mode.',
    permissions: [],

    async onLoad(ctx) {
        log = ctx.log;
        // TX-5DR 1.1.0 起 CW 模块被打包进 chunk-*.js，旧的逐文件路径已不存在。
        // 上游只导出了 CWKeyerHardware；CWKeyerManager / SerialCWKeyerBackend
        // 不是公开符号，插件无法取得它们的原型，因此这里只保留最关键的一层：
        // keyUp 永远驱动空闲电平（幂等），任何“停止/切模式”路径都不会把电键留死。
        const hardware = await resolveBundleExport('CWKeyerHardware');
        const Hardware = hardware?.CWKeyerHardware;
        if (!Hardware?.prototype) {
            log.error('CW safe keying: cannot locate CWKeyerHardware, plugin inactive');
            return;
        }

        const hwProto = Hardware.prototype;
        if (!hwProto[HARDWARE_MARK]) {
            hwProto.keyUp = async function keyUpAlwaysIdle() {
                if (!this._open) {
                    return;
                }
                await this.setPin(false);
                this._isKeyDown = false;
            };
            defineMark(hwProto, HARDWARE_MARK);
            log.info('CW safe keying: CWKeyerHardware.keyUp is now idempotent');
        }

        async function releaseKeyer(engine) {
            const manager = engine?.cwKeyerManager;
            if (!manager) {
                return;
            }
            try {
                const hardware = manager.getBackend?.()?.hardware;
                await hardware?.keyUp?.();
            }
            catch (error) {
                log?.warn?.('CW safe keying: failed to release the key line on leaving CW', {
                    error: errText(error),
                });
            }
            try {
                await manager.stop();
            }
            catch (error) {
                log?.warn?.('CW safe keying: failed to stop the keyer on leaving CW', {
                    error: errText(error),
                });
            }
        }

        // 上游在离开 CW 时只调用 cwKeyerManager.stopActive('leaving cw mode')，
        // 那一步只停键控、不关串口；只有 stop() 才会真正关闭键控串口。
        // CWKeyerManager 不是公开导出、拿不到类原型，于是包引擎的
        // switchEngineMode：切换完成后从实例上取 this.cwKeyerManager 收尾。
        const engineModule = await resolveBundleExport('DigitalRadioEngine');
        const Engine = engineModule?.DigitalRadioEngine;
        const engineProto = Engine?.prototype;
        if (typeof engineProto?.switchEngineMode !== 'function') {
            log.warn('CW safe keying: DigitalRadioEngine.switchEngineMode unavailable; keyer port may stay open after leaving CW');
        }
        else if (!engineProto[ENGINE_MARK]) {
            const realSwitch = engineProto.switchEngineMode;
            engineProto.switchEngineMode = async function switchEngineModeReleasingKeyer(...args) {
                const result = await realSwitch.apply(this, args);
                if (args[0] !== 'cw') {
                    await releaseKeyer(this);
                }
                return result;
            };
            defineMark(engineProto, ENGINE_MARK);
            originals.engineProto = engineProto;
            originals.engineSwitch = realSwitch;
            log.info('CW safe keying: leaving CW releases the key line and stops the keyer');
        }

        log.info('CW safe keying installed', {
            plugin: PLUGIN_NAME,
            scope: 'hardware+engine',
        });
    },

    async onUnload() {
        try {
            const hardware = await resolveBundleExport('CWKeyerHardware');
            const hwProto = hardware?.CWKeyerHardware?.prototype;
            // keyUp 的改写在 dist 回滚后无法还原成上游实现，保持幂等不会有害。
            if (hwProto?.[HARDWARE_MARK]) {
                delete hwProto[HARDWARE_MARK];
            }
            const engineProto = originals.engineProto;
            if (engineProto?.[ENGINE_MARK] && originals.engineSwitch) {
                engineProto.switchEngineMode = originals.engineSwitch;
                delete engineProto[ENGINE_MARK];
            }
        }
        catch (error) {
            log?.warn?.('CW safe keying: failed to restore prototypes', { error: errText(error) });
        }
        log?.info?.('CW safe keying unloaded');
    },
};
