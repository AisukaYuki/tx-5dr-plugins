/**
 * tx5dr-cw-native-pin — CW 引脚原生 ioctl 插件
 *
 * 背景：@serialport/bindings-cpp 的 port.set() 走 TIOCMGET + TIOCMSET（整体
 * 回写 modem 位寄存器），CP2105 的 ECI 接口（CW 口）对 TIOCMSET 返回 ENOTTY，
 * 于是 CW 键控静默失效。TIOCMBIS/TIOCMBIC 是按位设置，同一设备上是好的。
 *
 * 本插件用本地编译的 @tx5dr/cw-keyer-pin addon 直接对 serialport 的 fd 做
 * 按位 ioctl，替换写控制线的核心方法。TX-5DR 1.1.0 里这个方法叫
 * setControlLines(signal)；1.1.1 起改名为 writeControlLines(keyDown) 并改为
 * 由 keyDown 推导两路电平，两种名字都支持。addon 不可用或 ioctl 抛错时，
 * 退回上游原来的实现，行为与上游一致，不会让键控彻底哑掉。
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

const PLUGIN_NAME = 'tx5dr-cw-native-pin';
const CW_DIST_REL = 'packages/server/dist/cw';
const ADDON_REL = 'node_modules/@tx5dr/cw-keyer-pin/index.js';
// 宿主 node_modules 里没有可用的 addon 时（TX-5DR 并不自带它），使用插件目录里随仓库发布的副本。
const BUNDLED_ADDON_REL = 'addon/cw-keyer-pin/index.js';
let CW_DIST = null;
let ADDON_PATH = null;
const MARK = Symbol.for(`${PLUGIN_NAME}.wrapped`);

let log = null;
let setPin = null;
let original = null;
let originalWrite = null;
let loggedNativeUse = false;
let fallbackWarned = false;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 不同 serialport / TX-5DR 版本把 fd 放在不同层级，沿着 .port 链逐层找：
 * - TX-5DR 1.1.1: CWKeyerHardware.port = NodeSerialControlLines{ port: SerialPortStream{ port: LinuxPortBinding{ fd } } }
 * - TX-5DR 1.1.0 及更早: CWKeyerHardware.port = SerialPortStream{ port: LinuxPortBinding{ fd } }
 * - 某些 serialport 版本直接在实例或 binding 上暴露 fd。
 */
function fdOf(port) {
    const seen = new Set();
    let node = port;
    for (let depth = 0; depth < 6 && node && typeof node === 'object' && !seen.has(node); depth += 1) {
        seen.add(node);
        if (typeof node.fd === 'number' && node.fd >= 0) {
            return node.fd;
        }
        if (node.binding && typeof node.binding.fd === 'number' && node.binding.fd >= 0) {
            return node.binding.fd;
        }
        node = node.port;
    }
    return -1;
}

function setViaSerialport(port, signal) {
    return new Promise((resolve, reject) => {
        port.set(signal, (error) => {
            if (error) {
                reject(error);
            }
            else {
                resolve();
            }
        });
    });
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

/**
 * 解析插件自带（相对本文件）的 @tx5dr/cw-keyer-pin 副本。
 * 仓库里的 addon/cw-keyer-pin/ 含源码、package.json 与 Linux x64 预编译产
 * 物（prebuilt/linux-x64/cw_keyer_pin.node）；其它平台/架构请自行 node-gyp
 * rebuild（见 README）。仅在宿主 node_modules 里找不到 addon 时兜底。
 */
async function resolveBundledAddon() {
    try {
        const [fsMod, pathMod, urlMod] = await Promise.all([
            import('node:fs'),
            import('node:path'),
            import('node:url'),
        ]);
        const path = pathMod.default ?? pathMod;
        const selfDir = path.dirname(urlMod.fileURLToPath(import.meta.url));
        const candidate = path.join(selfDir, ...BUNDLED_ADDON_REL.split('/'));
        if (fsMod.existsSync(candidate)) {
            return urlMod.pathToFileURL(candidate).href;
        }
    }
    catch {
        // 忽略：按“没有自带副本”处理
    }
    return null;
}

export default {
    apiVersion: 2,
    name: PLUGIN_NAME,
    version: '1.1.1',
    minPluginApiVersion: '2.5.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'Drive CW key DTR/RTS with per-bit TIOCMBIS/TIOCMBIC instead of TIOCMSET.',
    permissions: [],

    async onLoad(ctx) {
        log = ctx.log;
        // 原生 ioctl（TIOCMBIS/TIOCMBIC）只存在于 Linux 串口，Windows/macOS 直接跳过。
        if (process.platform !== 'linux') {
            log.warn('CW native pin: only supported on Linux, plugin inactive', { platform: process.platform });
            return;
        }
        CW_DIST = (await resolveTx5drModule(CW_DIST_REL));

        // 依次尝试：宿主 node_modules 里的 @tx5dr/cw-keyer-pin（旧补丁方案留下的）→ 插件仓库里随附的副本。
        // 宿主副本存在但加载失败（ABI 不匹配、setPin 缺失等）时也会落到自带副本。
        const candidates = [];
        const hostAddon = await resolveTx5drModule(ADDON_REL);
        if (hostAddon) {
            candidates.push(hostAddon);
        }
        const bundledAddon = await resolveBundledAddon();
        if (bundledAddon && bundledAddon !== hostAddon) {
            candidates.push(bundledAddon);
        }
        let binding = null;
        for (const candidate of candidates) {
            try {
                const module = await import(candidate);
                const candidateBinding = module?.default ?? module;
                if (typeof candidateBinding?.setPin === 'function') {
                    binding = candidateBinding;
                    ADDON_PATH = candidate;
                    break;
                }
                log?.warn?.('CW native pin: addon loaded but setPin is missing, trying next candidate', {
                    path: candidate,
                });
            }
            catch (error) {
                log?.warn?.('CW native pin: cannot load addon candidate', {
                    path: candidate,
                    error: errText(error),
                });
            }
        }
        if (!binding) {
            log.error('CW native pin: cannot load @tx5dr/cw-keyer-pin, plugin inactive', {
                candidates,
            });
            return;
        }
        log?.info?.('module path resolved', {
            dist: CW_DIST,
            addon: ADDON_PATH,
            bundledAddon: ADDON_PATH === bundledAddon,
        });
        const nativeSetPin = binding.setPin;

        let module;
        try {
            module = await resolveBundleExport('CWKeyerHardware');
        }
        catch (error) {
            log.error('CW native pin: cannot import CWKeyerHardware, plugin inactive', {
                error: errText(error),
            });
            return;
        }
        const Hardware = module.CWKeyerHardware;
        const proto = Hardware?.prototype;
        // TX-5DR 1.1.1 renamed setControlLines(signal) -> writeControlLines(keyDown).
        // Prefer the new name; keep the legacy one so 1.1.0 installations still work.
        const hasWrite = typeof proto?.writeControlLines === 'function';
        const hasLegacy = typeof proto?.setControlLines === 'function';
        if (!hasWrite && !hasLegacy) {
            log.error('CW native pin: CWKeyerHardware.writeControlLines/setControlLines is missing, plugin inactive');
            return;
        }
        if (proto[MARK]) {
            log.warn('CW native pin: already installed, skipping');
            return;
        }

        const driveNative = (port, signal) => {
            if (!port) {
                return false;
            }
            const fd = fdOf(port);
            if (fd < 0) {
                if (!fallbackWarned) {
                    fallbackWarned = true;
                    log?.warn?.('CW native pin: no fd on SerialPort instance, falling back to SerialPort.set()');
                }
                return false;
            }
            try {
                if (typeof signal.dtr === 'boolean') {
                    nativeSetPin(fd, 'dtr', signal.dtr);
                }
                if (typeof signal.rts === 'boolean') {
                    nativeSetPin(fd, 'rts', signal.rts);
                }
                if (!loggedNativeUse) {
                    loggedNativeUse = true;
                    log?.info?.('CW native pin: driving DTR/RTS via TIOCMBIS/TIOCMBIC', {
                        fd,
                        signal,
                    });
                }
                return true;
            }
            catch (error) {
                if (!fallbackWarned) {
                    fallbackWarned = true;
                    log?.warn?.('CW native pin: ioctl failed, falling back to SerialPort.set()', {
                        fd,
                        signal,
                        error: errText(error),
                    });
                }
                return false;
            }
        };

        if (hasWrite) {
            originalWrite = proto.writeControlLines;
            proto.writeControlLines = async function writeControlLinesNative(keyDown) {
                if (!this.port) {
                    return;
                }
                const idle = this.inactivePinState();
                const active = this.activePinState();
                const signal = {
                    dtr: this.method === 'dtr' && keyDown ? active : idle,
                    rts: this.method === 'rts' && keyDown ? active : idle,
                };
                if (driveNative(this.port, signal)) {
                    return;
                }
                return originalWrite.call(this, keyDown);
            };
        }
        else {
            original = proto.setControlLines;
            proto.setControlLines = async function setControlLinesNative(signal) {
                if (!this.port) {
                    return;
                }
                if (driveNative(this.port, signal)) {
                    return;
                }
                await setViaSerialport(this.port, signal);
            };
        }

        Object.defineProperty(proto, MARK, { value: true, enumerable: false, configurable: true });
        log.info('CW native pin installed', {
            plugin: PLUGIN_NAME,
            addon: ADDON_PATH,
            api: hasWrite ? 'writeControlLines' : 'setControlLines',
        });
    },

    async onUnload() {
        try {
            const module = await resolveBundleExport('CWKeyerHardware');
            const proto = module.CWKeyerHardware?.prototype;
            if (proto?.[MARK]) {
                if (originalWrite) {
                    proto.writeControlLines = originalWrite;
                }
                if (original) {
                    proto.setControlLines = original;
                }
                delete proto[MARK];
            }
        }
        catch (error) {
            log?.warn?.('CW native pin: failed to restore setControlLines', { error: errText(error) });
        }
        // 不清空 original：热重载时链上可能还挂着本包装。
        log?.info?.('CW native pin unloaded');
    },
};
