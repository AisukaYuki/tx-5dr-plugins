/**
 * tx5dr-digital-mode-enforce — 数字模式写入后回读校验 + 强制纠正
 *
 * 现象：CW -> FT8 有概率切不过去，电台还停在 CW。服务端日志却是
 * "Digital operating state applied" —— 写模式这一步报告成功，但电台没执行。
 *
 * 两种成因都要兜住：
 *   1. 预设没带 radioMode 且 digitalModeRadioMode 解析为空 —— 根本没写模式；
 *   2. 写了但 FT-891 没执行（CAT 忙 / 刚关 CW 口 / 队列里还有旧命令）。
 *
 * 做法：包里层的 applyDigitalPresetFrequency()，原始流程跑完后回读电台模式；
 * 如果还是 CW/CWR/RTTY/LSB/AM/FM 这类非数据模式，就直接再写一次
 * USB + intent=digital（Hamlib 会落到 PKTUSB）。
 *
 * 只在 FT8/FT4 预设上动作，只纠正"明显不对"的模式，不做别的判断。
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

const PLUGIN_NAME = 'tx5dr-digital-mode-enforce';
const ENGINE_REL = 'packages/server/dist/DigitalRadioEngine.js';
// 跨平台：运行时探测安装目录，Linux 默认值兜底。
let ENGINE_PATH = null;

const DIGITAL_MODES = new Set(['FT8', 'FT4']);
/** 这些模式出现说明数字模式没落到电台上。 */
const WRONG_MODES = new Set(['CW', 'CWR', 'RTTY', 'RTTYR', 'LSB', 'AM', 'FM', 'FMN', 'PKTLSB']);

const MARK = Symbol.for(`${PLUGIN_NAME}.wrapped`);
const READBACK_RETRY_MS = 200;

let log = null;
let original = null;
let probeCount = 0;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function normalize(mode) {
    return typeof mode === 'string' ? mode.trim().toUpperCase() : '';
}

async function readMode(radioManager) {
    const info = await radioManager.getMode();
    return normalize(info?.mode ?? info);
}

/** 回读校验：不是数字模式就重写一次。 */
async function enforce(engine, preset) {
    const radioManager = engine.radioManager;
    if (!radioManager?.isConnected?.() || typeof radioManager.getMode !== 'function') {
        return;
    }
    const presetMode = normalize(preset?.mode);
    if (!DIGITAL_MODES.has(presetMode)) {
        return;
    }

    const first = await readMode(radioManager);
    if (!first) {
        log?.warn?.('Digital mode verify: radio reported no mode');
        return;
    }
    if (!WRONG_MODES.has(first)) {
        return;
    }

    // 给电台一点时间把排队的命令执行完再判定，避免误判。
    await new Promise((resolve) => setTimeout(resolve, READBACK_RETRY_MS));
    const second = await readMode(radioManager);
    if (!WRONG_MODES.has(second)) {
        log?.info?.('Digital mode verify: settled on its own', { first, second });
        return;
    }

    log?.warn?.('Digital mode verify: radio still on a non-digital mode, forcing USB/data', {
        first,
        second,
        presetMode,
    });

    // 写一次不保险：CAT 队列/背压可能吞命令。最多试 3 次，每次写完等 500ms 再读。
    let after = second;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
            await radioManager.setMode('USB', 'nochange', { intent: 'digital' });
        }
        catch (error) {
            log?.warn?.('Digital mode verify: setMode threw', { attempt, error: errText(error) });
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
        after = await readMode(radioManager);
        if (!WRONG_MODES.has(after)) {
            log?.info?.('Digital mode verify: forced', { after, attempt });
            return;
        }
        log?.warn?.('Digital mode verify: still wrong after force', { after, attempt });
    }
    log?.error?.('Digital mode verify: could not switch radio out of CW', { after });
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
    description: 'Read back the radio mode after a digital preset and rewrite it when the rig did not follow.',
    permissions: [],

    async onLoad(ctx) {
        log = ctx.log;
        ENGINE_PATH = (await resolveTx5drModule(ENGINE_REL));
        log?.info?.('module path resolved', { path: ENGINE_PATH, platform: process.platform });
        let module;
        try {
            module = await resolveBundleExport('DigitalRadioEngine');
        }
        catch (error) {
            log.error('Digital mode enforce: cannot import DigitalRadioEngine, plugin inactive', {
                error: errText(error),
            });
            return;
        }
        const Engine = module.DigitalRadioEngine;
        const proto = Engine?.prototype;
        if (!proto?.applyDigitalPresetFrequency || typeof proto.applyDigitalPresetFrequency !== 'function') {
            log.error('Digital mode enforce: applyDigitalPresetFrequency is missing, plugin inactive');
            return;
        }
        if (proto[MARK]) {
            log.warn('Digital mode enforce: already installed, skipping');
            return;
        }

        original = proto.applyDigitalPresetFrequency;

        proto.applyDigitalPresetFrequency = async function applyDigitalPresetFrequencyVerified(preset, expectedConnectionGeneration) {
            const result = await original.call(this, preset, expectedConnectionGeneration);
            try {
                await enforce(this, preset);
                if (probeCount < 5) {
                    probeCount += 1;
                    log?.info?.('Digital mode verify: checked', {
                        presetMode: preset?.mode,
                        status: result?.status,
                    });
                }
            }
            catch (error) {
                log?.warn?.('Digital mode verify: readback failed', { error: errText(error) });
            }
            return result;
        };

        Object.defineProperty(proto, MARK, { value: true, enumerable: false, configurable: true });
        log.info('Digital mode enforce installed', { plugin: PLUGIN_NAME });
    },

    async onUnload() {
        if (!original) {
            log?.info?.('Digital mode enforce unloaded (never installed)');
            return;
        }
        try {
            const module = await resolveBundleExport('DigitalRadioEngine');
            const proto = module.DigitalRadioEngine?.prototype;
            if (proto?.[MARK]) {
                proto.applyDigitalPresetFrequency = original;
                delete proto[MARK];
            }
        }
        catch (error) {
            log?.warn?.('Digital mode enforce: failed to restore', { error: errText(error) });
        }
        // 不清空 original：热重载时链上可能还挂着本包装。
        log?.info?.('Digital mode enforce unloaded');
    },
};
