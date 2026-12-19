/**
 * tx5dr-ptt-guard — PTT 写入有界化（不再依赖 hamlib 执行模式）
 *
 * 背景：FT-891 发射时可能不回 CAT，PTT 写入会卡很久；卡死之后 PTT-off
 * 发不出去，发射机就一直挂着。
 *
 * 这里包的是服务进程里的 PhysicalRadioManager.prototype.setPTT ——
 * 无论 hamlib 跑在进程内还是独立进程，这一层都在主进程，插件都能生效。
 *
 *   - PTT-on  试 1 次，PTT-off 试 3 次；
 *   - 每次调用 PTT_DEADLINE_MS 硬超时（超时即抛错，不再无限等）；
 *   - 不修改任何文件，只在内存里换原型方法，重启即恢复。
 */

const PLUGIN_NAME = 'tx5dr-hamlib-ptt-guard';
const PTT_DEADLINE_MS = 2500;
const PTT_OFF_ATTEMPTS = 3;
const RETRY_DELAY_MS = 300;
const MARK = Symbol.for(`${PLUGIN_NAME}.wrapped`);

let log = null;
let wrappedProto = null;
let original = null;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 给一次 PTT 写入套硬超时；超时标记在 error 上，便于跳出重试。 */
function withDeadline(promise, enabled) {
    let timer;
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const error = new Error(`PTT ${enabled ? 'on' : 'off'} exceeded ${PTT_DEADLINE_MS}ms`);
            error.pttDeadlineExceeded = true;
            reject(error);
        }, PTT_DEADLINE_MS);
    });
    return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// ── 运行时推导 tx5dr 安装目录（不依赖任何写死的绝对路径）──────────
// 候选顺序：TX5DR_HOME → 插件自身位置推数据根 → Electron resourcesPath
//          → 可执行文件同级 resources/app → 进程参数入口上溯 → 工作目录上溯。
async function resolveTx5drModule(relPath) {
    const [fs, pathMod, urlMod] = await Promise.all([
        import('node:fs/promises'),
        import('node:path'),
        import('node:url'),
    ]);
    const path = pathMod.default ?? pathMod;
    const selfDir = path.dirname(urlMod.fileURLToPath(import.meta.url));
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
            return urlMod.pathToFileURL(full).href;
        }
        catch {
            // 试下一个候选
        }
    }
    return null;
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
    version: '2.0.0',
    minPluginApiVersion: '2.5.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'Bound every PTT write with a hard timeout and retry PTT-off, independent of the Hamlib execution mode.',
    permissions: [],

    async onLoad(ctx) {
        log = ctx.log;
        let module;
        try {
            module = await resolveBundleExport('PhysicalRadioManager');
        }
        catch (error) {
            log.error('PTT guard: cannot import PhysicalRadioManager, plugin inactive', {
                error: errText(error),
            });
            return;
        }
        const proto = module.PhysicalRadioManager?.prototype;
        if (typeof proto?.setPTT !== 'function') {
            log.error('PTT guard: PhysicalRadioManager.setPTT is missing, plugin inactive');
            return;
        }
        wrappedProto = proto;
        if (proto[MARK]) {
            log.warn('PTT guard: already installed, skipping');
            return;
        }

        const real = proto.setPTT;
        original = real;

        proto.setPTT = async function setPTTGuarded(state) {
            const enabled = Boolean(state);
            const attempts = enabled ? 1 : PTT_OFF_ATTEMPTS;
            let lastError;
            for (let attempt = 0; attempt < attempts; attempt += 1) {
                try {
                    await withDeadline(real.call(this, enabled), enabled);
                    return;
                }
                catch (error) {
                    lastError = error;
                    // 超时说明底层调用根本没回来，重试只会再排一次阻塞。
                    if (error?.pttDeadlineExceeded) {
                        break;
                    }
                    if (attempt + 1 < attempts) {
                        log?.warn?.(`PTT ${enabled ? 'on' : 'off'} attempt ${attempt + 1}/${attempts} failed, retrying`, {
                            error: errText(error),
                        });
                        await sleep(RETRY_DELAY_MS);
                    }
                }
            }
            const text = lastError ? errText(lastError) : 'unknown';
            log?.error?.(`PTT ${enabled ? 'on' : 'off'} failed after ${attempts} attempt(s)`, { error: text });
            throw lastError instanceof Error ? lastError : new Error(text);
        };

        Object.defineProperty(proto, MARK, { value: { wrapper: proto.setPTT, real }, enumerable: false, configurable: true });
        log.info('PTT guard installed', {
            plugin: PLUGIN_NAME,
            target: 'PhysicalRadioManager.setPTT',
            deadlineMs: PTT_DEADLINE_MS,
            offAttempts: PTT_OFF_ATTEMPTS,
        });
    },

    async onUnload() {
        try {
            const rec = wrappedProto?.[MARK];
            if (rec && wrappedProto.setPTT === rec.wrapper) {
                wrappedProto.setPTT = rec.real;
                delete wrappedProto[MARK];
            }
        }
        catch (error) {
            log?.warn?.('PTT guard: failed to restore setPTT', { error: errText(error) });
        }
        wrappedProto = null;
        original = null;
        log?.info?.('PTT guard unloaded');
    },
};
