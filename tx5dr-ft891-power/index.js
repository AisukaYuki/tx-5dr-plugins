/**
 * tx5dr-ft891-power — 让 FT-891 出现在「可 CAT 开关机」的机型白名单里
 *
 * tx5dr 的 radio-power-support 里有一张 POWER_CAPABLE_RIGS 表，决定哪些机型
 * 支持通过 CAT 指令关/开机。FT-891（hamlib rig 1036）实测 PS0;/PS1; 可用，
 * 但不支持 standby，所以只声明 'off'。
 *
 * 原来这条是改 contracts/dist/schema/radio-power-support.js 里的数组，
 * 升级必丢。这里改成运行时往导出的数组里 push 一条，效果一样。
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

const PLUGIN_NAME = 'tx5dr-ft891-power';
const MODULE_REL = 'packages/contracts/dist/schema/radio-power-support.js';
let MODULE_PATH = null;

const ENTRY = {
    mfg: /^yaesu$/i,
    model: /^FT-?891$/i,
    supportedStates: ['off'],
};

let log = null;
let pushed = false;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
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
    description: 'Register Yaesu FT-891 as power-controllable (CAT PS0;/PS1;).',
    permissions: [],

    async onLoad(ctx) {
        log = ctx.log;
        MODULE_PATH = (await resolveTx5drModule(MODULE_REL));
        log?.info?.('module path resolved', { path: MODULE_PATH, platform: process.platform });
        let module;
        try {
            module = await resolveBundleExport('POWER_CAPABLE_RIGS');
        }
        catch (error) {
            log.error('FT-891 power: cannot import radio-power-support, plugin inactive', {
                path: MODULE_PATH,
                error: errText(error),
            });
            return;
        }
        const list = module.POWER_CAPABLE_RIGS;
        if (!Array.isArray(list)) {
            log.error('FT-891 power: POWER_CAPABLE_RIGS is not an array, plugin inactive');
            return;
        }
        const exists = list.some((entry) => {
            try {
                return entry?.model?.test?.('FT-891') === true;
            }
            catch {
                return false;
            }
        });
        if (exists) {
            log.info('FT-891 power: entry already present, nothing to do');
            return;
        }
        list.push(ENTRY);
        pushed = true;
        log.info('FT-891 power: registered as power-controllable via CAT', {
            states: ENTRY.supportedStates,
            total: list.length,
        });
    },

    async onUnload() {
        if (!pushed) {
            return;
        }
        try {
            const module = await resolveBundleExport('POWER_CAPABLE_RIGS');
            const list = module.POWER_CAPABLE_RIGS;
            if (Array.isArray(list)) {
                const index = list.indexOf(ENTRY);
                if (index >= 0) {
                    list.splice(index, 1);
                }
            }
        }
        catch (error) {
            log?.warn?.('FT-891 power: failed to remove entry', { error: errText(error) });
        }
        pushed = false;
        log?.info?.('FT-891 power unloaded');
    },
};
