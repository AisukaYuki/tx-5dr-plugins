/**
 * tx5dr-cqww-cw — CQ WW CW 半自动比赛助手
 *
 * 定位：不接管发射决策，只把「发什么、往哪转、记了什么」三件事做快。
 *
 *   - Spots：定时拉 HamQTH 的 DX Cluster CSV，只留 CQ WW 六个波段（160/80/40/20/15/10）
 *     的 CW 频段，标注「未通联 / 已通联（dupe）/ 新国家」。
 *   - 点击 spot 直接 QSY 到该频率。
 *   - 宏按钮：CQ TEST / 呼叫对方 / 交换（599 + 分区）/ TU / AGN / QRL?，走 CW 键控。
 *   - 手动记一条 QSO（呼号 + 分区），自动判重，累计 QSO 数与已通分区数。
 *   - 导出 Cabrillo（CQ-WW-CW）。
 *
 * 为什么是工具型插件：插件 API 的 strategy 层只面向 FT8/FT4，
 * CW 没有策略钩子，只能直接驱动 CWKeyerManager 与 radioManager。
 */

import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_NAME = 'tx5dr-cqww-cw';

/**
 * TX-5DR 1.1.0 把 packages/server/dist 打成了一个 index.js + 多个 chunk-*.js，
 * 旧版的 dist/DigitalRadioEngine.js 单文件路径已经不存在。这里在运行时
 * 扫描安装目录下 server / contracts 的 dist，找到带 `export { ... DigitalRadioEngine ... }`
 * 的 chunk 再 import —— 不写死安装路径，Linux 和 Windows 的宿主都适用。
 * 插件加载时宿主可能还在求值自己的 chunk，import 失败会短暂重试。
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

const PAGE_ID = 'cqww-cw';
const PANEL_GROUP = 'cqww-cw-panel';

/** CQ WW 只有这六个波段，且只取 CW 段。单位 kHz。 */
const CW_SEGMENTS = [
    { band: '160M', low: 1800, high: 1840 },
    { band: '80M', low: 3500, high: 3570 },
    { band: '40M', low: 7000, high: 7040 },
    { band: '20M', low: 14000, high: 14070 },
    { band: '15M', low: 21000, high: 21070 },
    { band: '10M', low: 28000, high: 28070 },
];

const DEFAULT_SETTINGS = {
    myCall: 'BG5XXX',
    cqZone: '24',
    spotUrl: 'https://www.hamqth.com/dxc_csv.php?limit=400',
    refreshSeconds: 60,
    maxSpots: 100,
    cqTemplate: 'CQ TEST {MYCALL} {MYCALL}',
    exchangeTemplate: '599 {ZONE}',
    replyTemplate: '{HISCALL} 599 {ZONE}',
    location: 'DX',
    club: '',
    clusterEnabled: true,
    // DXSpider 节点，支持 SET/SKIMMER（RBN）。实测 20 秒 88 个 spot。
    clusterHost: 'dxc.w1nr.net',
    clusterPort: 23,
    clusterSkimmer: true,
    clusterLogin: '',
    dxsummitEnabled: true,
    dxsummitUrl: 'https://www.dxsummit.fi/api/v1/spots?limit=1000',
    spotTtlMinutes: 120,
};

const STORE_KEY = 'cqso';
const CALLS_KEY = 'calls';
/** 补全池上限：够用又不至于把状态广播撑大。 */
const MAX_SEEN_CALLS = 1000;
const CTY_URL = 'https://www.country-files.com/cty/cty.dat';
const SCP_URL = 'https://www.supercheckpartial.com/MASTER.SCP';
const CTY_REFRESH_MS = 24 * 60 * 60 * 1000;
const MARK = Symbol.for(`${PLUGIN_NAME}.engine`);

let log = null;
let ctxRef = null;
let engine = null;
let captured = false;

/** hook 里取出来的纯值快照，回调里只读这里。 */
let settings = { ...DEFAULT_SETTINGS };
/** 所有来源（HTTP + Telnet 集群）合并后的 spot 池。 */
const spotMap = new Map();
let lastSpotAt = 0;
let lastSpotError = null;
/**
 * 取消是异步的：stopActive() 结束时会清空 keyer 的 active。
 * 如果新的发报在它之前把 active 换掉，stopActive 收尾时会把新 active 也清掉，
 * 新的播放器看到 active 不匹配就静默退出（日志有 sent，电台没发）。
 * 所以发报前先等上一次取消真正完成。
 */
let stopBarrier = Promise.resolve();
/** 前缀表：prefix -> { country, cqZone, continent }，按前缀长度从长到短匹配。 */
let ctyTable = null;
let ctyLoadedAt = 0;
/** Super Check Partial：5 万个比赛呼号，用于输入补全。 */
let scpCalls = null;
let scpIndex = null;
let scpLoadedAt = 0;

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function normalizeCallsign(value) {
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
        myCall: normalizeCallsign(text('myCall', DEFAULT_SETTINGS.myCall)).replace(/[^A-Z0-9/]/g, ''),
        cqZone: text('cqZone', DEFAULT_SETTINGS.cqZone).replace(/[^0-9]/g, '') || DEFAULT_SETTINGS.cqZone,
        spotUrl: text('spotUrl', DEFAULT_SETTINGS.spotUrl),
        refreshSeconds: Math.round(number('refreshSeconds', DEFAULT_SETTINGS.refreshSeconds, 15, 600)),
        maxSpots: Math.round(number('maxSpots', DEFAULT_SETTINGS.maxSpots, 10, 200)),
        cqTemplate: text('cqTemplate', DEFAULT_SETTINGS.cqTemplate),
        exchangeTemplate: text('exchangeTemplate', DEFAULT_SETTINGS.exchangeTemplate),
        replyTemplate: text('replyTemplate', DEFAULT_SETTINGS.replyTemplate),
        location: text('location', DEFAULT_SETTINGS.location).toUpperCase(),
        club: text('club', DEFAULT_SETTINGS.club),
        clusterEnabled: config?.clusterEnabled !== false,
        clusterHost: text('clusterHost', DEFAULT_SETTINGS.clusterHost),
        clusterPort: Math.round(number('clusterPort', DEFAULT_SETTINGS.clusterPort, 1, 65535)),
        clusterSkimmer: config?.clusterSkimmer !== false,
        clusterLogin: text('clusterLogin', DEFAULT_SETTINGS.clusterLogin),
        dxsummitEnabled: config?.dxsummitEnabled !== false,
        dxsummitUrl: text('dxsummitUrl', DEFAULT_SETTINGS.dxsummitUrl),
        spotTtlMinutes: Math.round(number('spotTtlMinutes', DEFAULT_SETTINGS.spotTtlMinutes, 5, 720)),
    };
}

// ───────────────────────── 引擎实例 ─────────────────────────

function attach(instance) {
    if (!instance) {
        return;
    }
    engine = instance;
}

/** getStatus 会被 WebSocket 状态广播频繁调用，借它拿引擎单例最稳。 */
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

// ───────────────────────── QSO 记录 ─────────────────────────

function store() {
    return ctxRef?.store?.global;
}

function loadQsos() {
    const list = store()?.get(STORE_KEY, []);
    return Array.isArray(list) ? list : [];
}

function saveQsos(list) {
    store()?.set(STORE_KEY, list);
}

/** 插件数据目录：ctx 是有生命周期的代理，路径只能在这里按约定拼出来。 */
let dataRootCache = null;

function pluginDataDir() {
    if (!dataRootCache) {
        // 插件位置：<dataRoot>/plugins/<pluginName>/index.mjs
        try {
            const self = fileURLToPath(import.meta.url);
            dataRootCache = path.resolve(path.dirname(self), '..', '..');
        }
        catch {
            dataRootCache = process.env.TX5DR_DATA_DIR
                || path.join(process.cwd(), 'tx5dr-data');
        }
    }
    return `${dataRootCache}/plugin-data/${PLUGIN_NAME}`;
}

/**
 * 只补全「空着的」国家/洲，已有值一律不动。
 * 之前手输记录没带国家，导致新国家判断和统计都偏少。
 */
async function backfillQsoFields() {
    const list = loadQsos();
    let changed = 0;
    for (const qso of list) {
        const hit = lookupCall(qso.call);
        if (!hit) {
            continue;
        }
        if (!qso.country && hit.country) {
            qso.country = hit.country;
            changed += 1;
        }
        if (!qso.continent && hit.continent) {
            qso.continent = hit.continent;
            changed += 1;
        }
    }
    if (changed) {
        saveQsos(list);
        log?.info?.('CQWW CW: backfilled QSO fields', { changed, total: list.length });
    }
}

/** 清空日志前先落一份带时间戳的备份，误点也能找回。 */
async function backupQsos(list) {
    if (!list.length) {
        return null;
    }
    const fs = await import('node:fs/promises');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const path = `${pluginDataDir()}/backup-${stamp}.json`;
    await fs.mkdir(pluginDataDir(), { recursive: true });
    await fs.writeFile(path, JSON.stringify({ cqso: list }, null, 2), 'utf8');
    return path;
}

async function resetContest() {
    const list = loadQsos();
    let backup = null;
    try {
        backup = await backupQsos(list);
    }
    catch (error) {
        log?.warn?.('CQWW CW: backup before reset failed', { error: errText(error) });
    }
    saveQsos([]);
    log?.warn?.('CQWW CW: contest log reset', { cleared: list.length, backup });
    return { cleared: list.length, backup };
}

/**
 * cty.dat 里的国家名 → ISO 3166-1 alpha-2。只收常见 DXCC 实体，
 * 查不到就退回地球图标，不影响其他功能。
 */
const COUNTRY_ISO = {
    'China': 'CN', 'Hong Kong': 'HK', 'Macao': 'MO', 'Taiwan': 'TW',
    'Japan': 'JP', 'Republic of Korea': 'KR', 'South Korea': 'KR', 'North Korea': 'KP',
    'United States': 'US', 'Alaska': 'US', 'Hawaii': 'US', 'Canada': 'CA', 'Mexico': 'MX',
    'Fed. Rep. of Germany': 'DE', 'Germany': 'DE', 'France': 'FR', 'Italy': 'IT', 'Sicily': 'IT',
    'Sardinia': 'IT', 'Spain': 'ES', 'Balearic Islands': 'ES', 'Canary Islands': 'ES',
    'Ceuta & Melilla': 'ES', 'Portugal': 'PT', 'Madeira': 'PT', 'Azores': 'PT',
    'United Kingdom': 'GB', 'England': 'GB', 'Scotland': 'GB', 'Wales': 'GB',
    'Northern Ireland': 'GB', 'Guernsey': 'GG', 'Jersey': 'JE', 'Isle of Man': 'IM',
    'Ireland': 'IE', 'Norway': 'NO', 'Sweden': 'SE', 'Finland': 'FI', 'Denmark': 'DK',
    'Netherlands': 'NL', 'Belgium': 'BE', 'Luxembourg': 'LU', 'Switzerland': 'CH',
    'Austria': 'AT', 'Poland': 'PL', 'Czech Republic': 'CZ', 'Slovak Republic': 'SK',
    'Hungary': 'HU', 'Romania': 'RO', 'Bulgaria': 'BG', 'Greece': 'GR', 'Turkey': 'TR',
    'European Turkey': 'TR', 'Croatia': 'HR', 'Slovenia': 'SI', 'Serbia': 'RS',
    'Bosnia-Herzegovina': 'BA', 'Montenegro': 'ME', 'North Macedonia': 'MK', 'Albania': 'AL',
    'Ukraine': 'UA', 'Belarus': 'BY', 'Moldova': 'MD', 'Lithuania': 'LT', 'Latvia': 'LV',
    'Estonia': 'EE', 'European Russia': 'RU', 'Asiatic Russia': 'RU', 'Kaliningrad': 'RU',
    'Georgia': 'GE', 'Armenia': 'AM', 'Azerbaijan': 'AZ', 'Kazakhstan': 'KZ',
    'Uzbekistan': 'UZ', 'Turkmenistan': 'TM', 'Tajikistan': 'TJ', 'Kyrgyzstan': 'KG',
    'Israel': 'IL', 'Lebanon': 'LB', 'Jordan': 'JO', 'Syria': 'SY', 'Iraq': 'IQ',
    'Saudi Arabia': 'SA', 'United Arab Emirates': 'AE', 'Qatar': 'QA', 'Kuwait': 'KW',
    'Bahrain': 'BH', 'Oman': 'OM', 'Yemen': 'YE', 'Iran': 'IR', 'Afghanistan': 'AF',
    'Pakistan': 'PK', 'India': 'IN', 'Nepal': 'NP', 'Bangladesh': 'BD', 'Sri Lanka': 'LK',
    'Thailand': 'TH', 'Viet Nam': 'VN', 'Vietnam': 'VN', 'Laos': 'LA', 'Cambodia': 'KH',
    'Myanmar': 'MM', 'Malaysia': 'MY', 'Singapore': 'SG', 'Indonesia': 'ID',
    'Philippines': 'PH', 'Brunei': 'BN', 'Mongolia': 'MN',
    'Australia': 'AU', 'New Zealand': 'NZ', 'Papua New Guinea': 'PG', 'Fiji': 'FJ',
    'Solomon Islands': 'SB', 'Vanuatu': 'VU', 'New Caledonia': 'NC', 'Guam': 'GU',
    'Northern Mariana Islands': 'MP', 'Palau': 'PW', 'Micronesia': 'FM',
    'Marshall Islands': 'MH', 'Kiribati': 'KI', 'Samoa': 'WS', 'Tonga': 'TO',
    'American Samoa': 'AS', 'French Polynesia': 'PF', 'Cook Islands': 'CK',
    'South Africa': 'ZA', 'Namibia': 'NA', 'Botswana': 'BW', 'Zimbabwe': 'ZW',
    'Mozambique': 'MZ', 'Zambia': 'ZM', 'Malawi': 'MW', 'Tanzania': 'TZ', 'Kenya': 'KE',
    'Uganda': 'UG', 'Ethiopia': 'ET', 'Nigeria': 'NG', 'Ghana': 'GH', "Cote d'Ivoire": 'CI',
    'Senegal': 'SN', 'Morocco': 'MA', 'Algeria': 'DZ', 'Tunisia': 'TN', 'Libya': 'LY',
    'Egypt': 'EG', 'Sudan': 'SD', 'Madagascar': 'MG', 'Mauritius': 'MU', 'Reunion': 'RE',
    'Seychelles': 'SC', 'Angola': 'AO', 'Cameroon': 'CM', 'Gabon': 'GA', 'Congo': 'CG',
    'Dem. Rep. of the Congo': 'CD', 'Brazil': 'BR', 'Argentina': 'AR', 'Chile': 'CL',
    'Peru': 'PE', 'Colombia': 'CO', 'Venezuela': 'VE', 'Ecuador': 'EC', 'Bolivia': 'BO',
    'Paraguay': 'PY', 'Uruguay': 'UY', 'Guyana': 'GY', 'Suriname': 'SR',
    'Trinidad & Tobago': 'TT', 'Cuba': 'CU', 'Jamaica': 'JM', 'Haiti': 'HT',
    'Dominican Republic': 'DO', 'Puerto Rico': 'PR', 'Bahamas': 'BS', 'Barbados': 'BB',
    'Costa Rica': 'CR', 'Panama': 'PA', 'Guatemala': 'GT', 'Honduras': 'HN',
    'El Salvador': 'SV', 'Nicaragua': 'NI', 'Belize': 'BZ', 'Bermuda': 'BM',
    'Iceland': 'IS', 'Greenland': 'GL', 'Faroe Islands': 'FO', 'Malta': 'MT',
    'Cyprus': 'CY', 'Gibraltar': 'GI', 'Monaco': 'MC', 'Andorra': 'AD', 'San Marino': 'SM',
    'Liechtenstein': 'LI', 'Vatican City': 'VA', 'Kosovo': 'XK', 'Antarctica': 'AQ',
    'Corsica': 'FR', 'Galapagos Islands': 'EC', 'Madeira Islands': 'PT',
    'Christmas Island': 'CX', 'Cocos (Keeling) Islands': 'CC', 'Cocos Island': 'CC',
    'Norfolk Island': 'NF', 'Lord Howe Island': 'AU', 'Macquarie Island': 'AU',
    'Willis Island': 'AU', 'Chatham Islands': 'NZ', 'Kermadec Islands': 'NZ',
    'Auckland Islands': 'NZ', 'Antipodes Islands': 'NZ', 'Campbell Island': 'NZ',
    'Crete': 'GR', 'Dodecanese': 'GR', 'Mount Athos': 'GR', 'Rhodes': 'GR',
    'Shetland Islands': 'GB', 'Orkney Islands': 'GB', 'Hebrides': 'GB',
    'Svalbard': 'SJ', 'Jan Mayen': 'SJ', 'Bear Island': 'SJ', 'Market Reef': 'AX',
    'Aland Islands': 'AX', 'Republic of Srpska': 'BA', 'Franz Josef Land': 'RU',
    'Aruba': 'AW', 'Curacao': 'CW', 'Bonaire': 'BQ', 'Sint Maarten': 'SX',
    'Saba & St. Eustatius': 'BQ', 'Anguilla': 'AI', 'Montserrat': 'MS',
    'British Virgin Islands': 'VG', 'US Virgin Islands': 'VI',
    'Turks & Caicos Islands': 'TC', 'Cayman Islands': 'KY', 'Antigua': 'AG',
    'St. Kitts & Nevis': 'KN', 'Dominica': 'DM', 'St. Lucia': 'LC',
    'St. Vincent': 'VC', 'Grenada': 'GD', 'Tobago': 'TT',
    'Falkland Islands': 'FK', 'South Georgia': 'GS', 'South Sandwich Islands': 'GS',
    'Pitcairn Island': 'PN', 'Ducie Island': 'PN', 'Henderson Island': 'PN',
    'Marquesas Islands': 'PF', 'Austral Islands': 'PF', 'Tuamotu Islands': 'PF',
    'Revillagigedo': 'MX', 'Guadalupe Island': 'MX', 'San Andres & Providencia': 'CO',
    'Malpelo Island': 'CO', 'Juan Fernandez Islands': 'CL', 'Easter Island': 'CL',
    'Fernando de Noronha': 'BR', 'Trindade & Martim Vaz': 'BR',
    'Bouvet': 'BV', 'Heard Island': 'HM', 'Kerguelen Islands': 'TF',
    'Crozet Islands': 'TF', 'Amsterdam & St. Paul Islands': 'TF',
    'Rodriguez Island': 'MU', 'Agalega Islands': 'MU', 'St. Brandon': 'MU',
    'Pr. Edward & Marion Islands': 'ZA', 'South Shetland Islands': 'AQ',
    'South Orkney Islands': 'AQ', 'Peter I Island': 'AQ', 'Clipperton Island': 'FR',
};

/** ISO → 🇨🇳 这样的区域指示符。 */
function flagOf(iso) {
    if (!iso || iso.length !== 2) {
        return '🌐';
    }
    const code = iso.toUpperCase();
    return String.fromCodePoint(...[...code].map((ch) => 0x1F1E6 + ch.charCodeAt(0) - 65));
}

function countryIso(name) {
    if (!name) {
        return null;
    }
    const raw = String(name).trim();
    // cty.dat 里有些名字带括号注解，例如「Greenland (Kalaallit Nunaat)」。
    const clean = raw.replace(/\s*\([^)]*\)\s*/g, '').trim();
    return COUNTRY_ISO[clean] ?? COUNTRY_ISO[raw] ?? null;
}

/**
 * 解析 cty.dat。格式：
 *   Country: CQ: ITU: Cont: lat: lon: tz: prefix:
 *       别名1, 别名2(经纬度), =完整呼号, ...;
 * 续行以空格开头，以 ; 结尾。
 */
function parseCty(text) {
    const entries = [];
    let current = null;
    for (const rawLine of text.split(/\r?\n/)) {
        if (!rawLine.trim()) {
            continue;
        }
        if (!rawLine.startsWith(' ')) {
            const fields = rawLine.split(':');
            if (fields.length < 9) {
                current = null;
                continue;
            }
            current = {
                country: fields[0].trim(),
                cqZone: Number.parseInt(fields[1].trim(), 10),
                continent: fields[3].trim(),
            };
            continue;
        }
        if (!current) {
            continue;
        }
        const aliases = rawLine.replace(/;/g, '').split(',');
        for (const alias of aliases) {
            const raw = alias.trim().toUpperCase();
            if (!raw) {
                continue;
            }
            // cty.dat 的两种例外：
            //   =AA0BY(3)[6]  精确呼号，分区 3
            //   U9V(18)[31]   前缀 U9V，分区 18
            const exact = raw.match(/^=([A-Z0-9/]+)(?:\((\d+)\))?/);
            if (exact) {
                exactZones.set(exact[1], Number.parseInt(exact[2] ?? '', 10));
                continue;
            }
            const prefix = raw.match(/^([A-Z0-9/]+)(?:\((\d+)\))?/);
            if (!prefix) {
                continue;
            }
            const zone = Number.parseInt(prefix[2] ?? '', 10);
            entries.push({
                prefix: prefix[1],
                country: current.country,
                cqZone: Number.isFinite(zone) ? zone : current.cqZone,
                continent: current.continent,
            });
        }
    }
    entries.sort((a, b) => b.prefix.length - a.prefix.length);
    return entries;
}

function ctyCachePath() {
    return `${pluginDataDir()}/cty.dat`;
}

async function loadCty(force = false) {
    if (!force && ctyTable && Date.now() - ctyLoadedAt < CTY_REFRESH_MS) {
        return ctyTable;
    }
    const fs = await import('node:fs/promises');
    let text = null;
    try {
        const stat = await fs.stat(ctyCachePath());
        if (!force && Date.now() - stat.mtimeMs < CTY_REFRESH_MS) {
            text = await fs.readFile(ctyCachePath(), 'utf8');
        }
    }
    catch {
        // 没有缓存
    }
    if (!text) {
        try {
            const response = await fetch(CTY_URL, { headers: { 'User-Agent': `TX-5DR-CQWW-CW/1.0 (${settings.myCall})` } });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            text = await response.text();
            await fs.mkdir(pluginDataDir(), { recursive: true });
            await fs.writeFile(ctyCachePath(), text, 'utf8');
            log?.info?.('CQWW CW: cty.dat downloaded', { bytes: text.length });
        }
        catch (error) {
            log?.warn?.('CQWW CW: cty.dat download failed, using cache if any', { error: errText(error) });
            try {
                text = await fs.readFile(ctyCachePath(), 'utf8');
            }
            catch {
                text = null;
            }
        }
    }
    if (!text) {
        return null;
    }
    ctyTable = parseCty(text);
    ctyLoadedAt = Date.now();
    lookupCache.clear();
    log?.info?.('CQWW CW: cty table ready', { prefixes: ctyTable.length });
    return ctyTable;
}

function scpCachePath() {
    return `${pluginDataDir()}/master.scp`;
}

/** 拉 SCP 呼号库并建「前三字符」索引。约 5 万条，解析 20ms 级。 */
async function loadScp(force = false) {
    if (!force && scpCalls && Date.now() - scpLoadedAt < CTY_REFRESH_MS) {
        return scpCalls;
    }
    const fs = await import('node:fs/promises');
    let text = null;
    try {
        const stat = await fs.stat(scpCachePath());
        if (!force && Date.now() - stat.mtimeMs < 7 * 24 * 60 * 60 * 1000) {
            text = await fs.readFile(scpCachePath(), 'utf8');
        }
    }
    catch {
        // 无缓存
    }
    if (!text) {
        try {
            const response = await fetch(SCP_URL, { headers: { 'User-Agent': `TX-5DR-CQWW-CW/1.0 (${settings.myCall})` } });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            text = await response.text();
            await fs.mkdir(pluginDataDir(), { recursive: true });
            await fs.writeFile(scpCachePath(), text, 'utf8');
            log?.info?.('CQWW CW: master.scp downloaded', { bytes: text.length });
        }
        catch (error) {
            log?.warn?.('CQWW CW: master.scp download failed', { error: errText(error) });
            try {
                text = await fs.readFile(scpCachePath(), 'utf8');
            }
            catch {
                return scpCalls;
            }
        }
    }
    const calls = [];
    const index = new Map();
    for (const raw of text.split(/\r?\n/)) {
        const call = raw.trim().toUpperCase();
        if (!call || !/^[A-Z0-9/]+$/.test(call)) {
            continue;
        }
        calls.push(call);
        const key = call.slice(0, 3);
        const bucket = index.get(key);
        if (bucket) {
            bucket.push(call);
        }
        else {
            index.set(key, [call]);
        }
    }
    scpCalls = calls;
    scpIndex = index;
    scpLoadedAt = Date.now();
    log?.info?.('CQWW CW: SCP ready', { calls: calls.length, buckets: index.size });
    return scpCalls;
}

/** 前缀补全：>=3 字符走索引，1-2 字符退回全量扫描（也只几毫秒）。 */
function suggestCalls(prefix, limit = 20) {
    const query = String(prefix ?? '').trim().toUpperCase();
    if (!scpCalls || query.length < 1) {
        return [];
    }
    const pool = query.length >= 3 ? (scpIndex.get(query.slice(0, 3)) ?? []) : scpCalls;
    const out = [];
    for (const call of pool) {
        if (call.startsWith(query)) {
            out.push(call);
            if (out.length >= limit) {
                break;
            }
        }
    }
    return out;
}

/** 去掉 /P /M /QRP 之类的后缀，取主体呼号。 */
const PORTABLE_ONLY = new Set(['P', 'M', 'MM', 'AM', 'QRP', 'A', 'LH', 'R', 'T']);

// 俄罗斯按区号：R0=18、R2=15（加里宁格勒）、R8/R9=17、其余=16
const RU_AREA_ZONE = { 0: 18, 1: 16, 2: 15, 3: 16, 4: 16, 5: 16, 6: 16, 7: 16, 8: 17, 9: 17 };

function baseCall(call) {
    const value = String(call ?? '').trim().toUpperCase();
    return value.includes('/') ? resolvePortable(value).base : value;
}

/**
 * 拆解便携/跨区呼号：
 *   K5ABC/7   → 基呼号 K5ABC + 区号 7（美国换区）
 *   W6ABC/KH6 → 实际在夏威夷
 *   DL/AA1AA  → 实际在德国
 * 返回 { base, digit, alt }：alt 是「另一段」解析出的国家，优先于 base。
 */
function resolvePortable(value) {
    const parts = value.split('/').filter(Boolean);
    const meaningful = parts.filter((part) => !PORTABLE_ONLY.has(part));
    const pool = meaningful.length ? meaningful : parts;
    const digit = pool.find((part) => /^\d$/.test(part)) ?? null;
    const rest = pool.filter((part) => part !== digit);
    const base = [...rest].sort((a, b) => b.length - a.length)[0] ?? value;
    let alt = null;
    for (const part of rest) {
        if (part === base) {
            continue;
        }
        const hit = lookupBase(part);
        if (hit) {
            alt = hit;
            break;
        }
    }
    return { base, digit, alt };
}

/** 按区号修正分区（/7 这类），只对国家内多分区的有效。 */
function zoneByDigit(hit, digit) {
    const d = Number(digit);
    if (!Number.isFinite(d)) {
        return null;
    }
    const country = hit?.country ?? '';
    if (country === 'United States') {
        return US_AREA_ZONE[d] ?? null;
    }
    if (country === 'Canada') {
        return CA_AREA_ZONE[d] ?? null;
    }
    if (country.includes('Russia') || country === 'Kaliningrad') {
        return RU_AREA_ZONE[d] ?? null;
    }
    return null;
}

/** cty.dat 里的精确呼号例外（=CALL(zone)）。 */
const exactZones = new Map();

// 美国/加拿大在 cty.dat 里是一个国家一条记录，必须按呼号区号细分。
const US_AREA_ZONE = { 0: 4, 1: 5, 2: 5, 3: 5, 4: 5, 5: 4, 6: 3, 7: 3, 8: 4, 9: 4 };
const CA_AREA_ZONE = { 1: 5, 2: 5, 3: 4, 4: 4, 5: 4, 6: 4, 7: 3, 8: 1, 9: 5 };

/** 按国家 + 呼号区号细化分区；cty 已经拆开的（KH6/KL7/UA9 等）不会被误改。 */
function refineZone(base, entry) {
    if (!entry) {
        return null;
    }
    const country = entry.country;
    if (country === 'United States') {
        // 区号 = 呼号里第一个数字。不能要求紧跟 K/W/N —— KY7M、WB2ABC 这类
        // 两字母前缀的呼号，数字前面还有字母。
        const m = base.match(/(\d)/);
        if (m && US_AREA_ZONE[m[1]] !== undefined) {
            return US_AREA_ZONE[m[1]];
        }
    }
    else if (country === 'Canada') {
        // VY1 = 育空（1 区），VY2 = 爱德华王子岛（5 区），不能按数字套表。
        if (base.startsWith('VY1')) {
            return 1;
        }
        if (base.startsWith('VY2')) {
            return 5;
        }
        const m = base.match(/^(?:VE|VA)(\d)/);
        if (m && CA_AREA_ZONE[m[1]] !== undefined) {
            return CA_AREA_ZONE[m[1]];
        }
    }
    else if (country === 'Asiatic Russia') {
        // UA0（远东）在 cty 里只写了默认 17 区，实际是 18/19。
        // 19 区：堪察加/楚科奇/马加丹一带（C/D/K/Z），其余远东 18 区。
        // 覆盖 UA0/UB0/RU0/U0/R0/RW0/RZ0 等所有「字母+0+字母」的远东呼号。
        // 19 区字母表：C/D/F/K/L/Z（勘察加、楚科奇、马加丹、萨哈林、雅库特一带），
        // 其余字母归 18 区。这个表是实测校准的，遇到反例就改这一行。
        const m = base.match(/^[A-Z]{1,2}0([A-Z])/);
        if (m) {
            return ['C', 'D', 'F', 'K', 'L', 'Z'].includes(m[1]) ? 19 : 18;
        }
    }
    else if (country === 'Australia') {
        const m = base.match(/^VK(\d)/);
        if (m && (m[1] === '6' || m[1] === '8')) {
            return 29;
        }
    }
    return entry.cqZone;
}

// cty 表 7620 条，而每次面板刷新要对 600 个 spot 各查一次。
// 不缓存的话每秒几百万次 startsWith，直接把 CW 键控的定时器拖卡。
const lookupCache = new Map();

function lookupCall(call) {
    if (!ctyTable || !ctyTable.length) {
        return null;
    }
    const key = normalizeCallsign(call);
    if (!key) {
        return null;
    }
    if (lookupCache.has(key)) {
        return lookupCache.get(key);
    }
    let hit;
    if (key.includes('/')) {
        const { base, digit, alt } = resolvePortable(key);
        hit = alt ?? lookupBase(base);
        if (hit && digit) {
            const zone = zoneByDigit(hit, digit);
            if (zone) {
                hit = { ...hit, cqZone: zone };
            }
        }
    }
    else {
        hit = lookupBase(key);
    }
    if (lookupCache.size > 20000) {
        lookupCache.clear();
    }
    lookupCache.set(key, hit);
    return hit;
}

/** 单个呼号（不含 /）的国家与分区：精确例外 → 最长前缀 → 区号修正。 */
function lookupBase(input) {
    const base = String(input ?? '').trim().toUpperCase();
    if (!base) {
        return null;
    }
    let hit = null;
    // 1) cty.dat 的精确呼号例外优先
    if (exactZones.has(base)) {
        for (const entry of ctyTable) {
            if (base.startsWith(entry.prefix)) {
                hit = { ...entry, base, cqZone: exactZones.get(base) };
                break;
            }
        }
    }
    // 2) 最长前缀匹配
    if (!hit) {
        for (const entry of ctyTable) {
            if (base.startsWith(entry.prefix)) {
                hit = { ...entry, base };
                break;
            }
        }
    }
    // 3) 多分区国家按呼号区号修正
    if (hit) {
        const zone = refineZone(base, hit);
        if (zone !== null && zone !== undefined) {
            hit.cqZone = zone;
        }
    }
    return hit;
}

/** 补全池单独存一个文件，避免和主机的 global.json 互相覆盖。 */
let seenCallsCache = null;
let seenCallsLoading = null;

function seenCallsPath() {
    return `${pluginDataDir()}/seen-calls.json`;
}

async function loadSeenCalls() {
    if (seenCallsCache) {
        return seenCallsCache;
    }
    if (!seenCallsLoading) {
        seenCallsLoading = (async () => {
            try {
                const fs = await import('node:fs/promises');
                const text = await fs.readFile(seenCallsPath(), 'utf8');
                const parsed = JSON.parse(text);
                seenCallsCache = Array.isArray(parsed)
                    ? parsed.filter((call) => typeof call === 'string')
                    : [];
            }
            catch {
                seenCallsCache = [];
            }
            return seenCallsCache;
        })();
    }
    return seenCallsLoading;
}

/**
 * 把新看到的呼号并进池子：新的在前、去重、截断。
 * 走文件而不是 ctx.store —— 定时器回调里 ctx 会失效。
 */
let seenWriteTimer = null;

/** 5 秒合并一次写入，避免高频落盘阻塞事件循环。 */
function scheduleSeenCallsWrite() {
    if (seenWriteTimer) {
        return;
    }
    seenWriteTimer = setTimeout(async () => {
        seenWriteTimer = null;
        try {
            const fs = await import('node:fs/promises');
            await fs.mkdir(pluginDataDir(), { recursive: true });
            await fs.writeFile(seenCallsPath(), JSON.stringify(seenCallsCache ?? []), 'utf8');
        }
        catch (error) {
            log?.warn?.('CQWW CW: failed to persist seen calls', { error: errText(error) });
        }
    }, 5000);
    seenWriteTimer.unref?.();
}

async function rememberCalls(calls) {
    const existing = await loadSeenCalls();
    const known = new Set(existing);
    const fresh = [];
    for (const call of calls) {
        const value = normalizeCallsign(call);
        if (!value || known.has(value)) {
            continue;
        }
        known.add(value);
        fresh.push(value);
    }
    if (!fresh.length) {
        return existing;
    }
    seenCallsCache = [...fresh, ...existing].slice(0, MAX_SEEN_CALLS);
    // 落盘放到后台做：比赛时新呼号不断，每次同步 stringify 会打断 CW 键控。
    scheduleSeenCallsWrite();
    try {
        const fs = await import('node:fs/promises');
        await fs.mkdir(pluginDataDir(), { recursive: true });
    }
    catch (error) {
        log?.warn?.('CQWW CW: failed to ensure data dir', { error: errText(error) });
    }
    return seenCallsCache;
}

function qsoKey(call, band) {
    return `${normalizeCallsign(call)}|${band}`;
}

function dupeSet(list) {
    const set = new Set();
    for (const qso of list) {
        if (qso?.call && qso?.band) {
            set.add(qsoKey(qso.call, qso.band));
        }
    }
    return set;
}

// cty.dat 的条目名不完全等于 DXCC 实体：俄罗斯被拆成「欧洲俄罗斯 / 亚洲俄罗斯」，
// 但 DXCC 只有一个 Russia。统计、倍率、同国判定都按 DXCC 实体算。
const DXCC_MERGE = {
    'European Russia': 'Russia',
    'Asiatic Russia': 'Russia',
};

function dxccOf(name) {
    const text = String(name ?? '').trim();
    return text ? (DXCC_MERGE[text] ?? text) : '';
}

function statsOf(list) {
    const zones = new Set();
    const bands = new Set();
    const countries = new Set();
    for (const qso of list) {
        if (qso.zone) {
            zones.add(String(qso.zone));
        }
        if (qso.band) {
            bands.add(qso.band);
        }
        if (qso.country) {
            countries.add(dxccOf(qso.country));
        }
    }
    return {
        qsos: list.length,
        zones: zones.size,
        countries: countries.size,
        bands: bands.size,
    };
}

// ───────────────────────── Spots ─────────────────────────

/** 当前电台频率（kHz，取整），用于没选 spot 时补 Cabrillo 频率。 */
function currentKhz() {
    try {
        const hz = engine?.radioManager?.getKnownFrequency?.();
        // 保留 Hz 精度（14045750 Hz -> 14045.75 kHz），别取整到 1 kHz。
        return typeof hz === 'number' && hz > 0 ? Math.round(hz / 10) / 100 : 0;
    }
    catch {
        return 0;
    }
}

/** 当前电台频率落在哪个 CQ WW 波段（用于没选 spot 时补波段）。 */
function inferBand(khz) {
    const direct = Number(khz);
    if (Number.isFinite(direct) && direct > 0) {
        return bandOfKhz(direct);
    }
    try {
        const hz = engine?.radioManager?.getKnownFrequency?.();
        return typeof hz === 'number' && hz > 0 ? bandOfKhz(hz / 1000) : null;
    }
    catch {
        return null;
    }
}

function bandOfKhz(khz) {
    for (const segment of CW_SEGMENTS) {
        if (khz >= segment.low && khz <= segment.high) {
            return segment.band;
        }
    }
    return null;
}

/**
 * HamQTH CSV，一行 11 列：
 * 0 spotter | 1 kHz | 2 dx | 3 comment | 4 时间 | 5 L | 6 空 | 7 洲 | 8 波段 | 9 国家 | 10 ADIF
 */
function parseHamQth(text, dupes) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        const parts = line.split('^');
        if (parts.length < 11) {
            continue;
        }
        const khz = Number.parseFloat(parts[1]);
        if (!Number.isFinite(khz)) {
            continue;
        }
        const band = bandOfKhz(khz);
        if (!band) {
            continue;
        }
        const dxCall = normalizeCallsign(parts[2]);
        if (!dxCall) {
            continue;
        }
        out.push({
            call: dxCall,
            khz: Math.round(khz * 100) / 100,
            band,
            comment: (parts[3] || '').slice(0, 40),
            time: parts[4] || '',
            continent: parts[7] || '',
            country: parts[9] || '',
            adif: parts[10] || '',
            dupe: dupes.has(qsoKey(dxCall, band)),
        });
    }
    return out;
}

/** spot 池：同一呼号同一波段只留最新一条，30 分钟自然过期。 */


// 只有真正新增/频率变化才 +1，前端据此决定要不要重画列表。
let spotsVersion = 0;

function upsertSpots(list) {
    const now = Date.now();
    for (const spot of list) {
        if (!spot?.call || !spot?.band) {
            continue;
        }
        const key = qsoKey(spot.call, spot.band);
        const prev = spotMap.get(key);
        if (prev && prev.spot.khz === spot.khz) {
            // 又被报了一次（频率没变）：内容不动，但把它顶到列表最上面。
            prev.at = now;
            prev.sortAt = now;
            spotsVersion += 1;
            continue;
        }
        // 新呼号或频率变了：插入/替换，并顶到最上面。
        spotMap.set(key, { spot, at: now, sortAt: now });
        spotsVersion += 1;
    }
    for (const [key, value] of spotMap) {
        if (now - value.at > settings.spotTtlMinutes * 60 * 1000) {
            spotMap.delete(key);
            spotsVersion += 1;
        }
    }
    // 每个波段最多留 2 倍上限，超出丢该波段最旧的。
    const cap = Math.max(20, settings.maxSpots * 2);
    const perBand = new Map();
    for (const [key, value] of spotMap) {
        const band = value.spot.band || '??';
        if (!perBand.has(band)) {
            perBand.set(band, []);
        }
        perBand.get(band).push([key, value.at]);
    }
    for (const list of perBand.values()) {
        if (list.length <= cap) {
            continue;
        }
        list.sort((a, b) => a[1] - b[1]);
        for (let i = 0; i < list.length - cap; i += 1) {
            if (spotMap.delete(list[i][0])) {
                spotsVersion += 1;
            }
        }
    }
}

/** 每个波段各留 N 条最新的，互不挤占。 */
function currentSpots() {
    const perBand = Math.max(10, settings.maxSpots);
    const byBand = new Map();
    for (const entry of spotMap.values()) {
        const band = entry.spot.band || '??';
        if (!byBand.has(band)) {
            byBand.set(band, []);
        }
        byBand.get(band).push(entry);
    }
    const picked = [];
    for (const list of byBand.values()) {
        list.sort((a, b) => (b.sortAt ?? b.at) - (a.sortAt ?? a.at));
        picked.push(...list.slice(0, perBand));
    }
    return picked.sort((a, b) => (b.sortAt ?? b.at) - (a.sortAt ?? a.at)).map((entry) => entry.spot);
}

/** DXSummit 的 JSON 快照，作为 Telnet 之外的第二路来源。 */
async function refreshDxSummit() {
    if (!settings.dxsummitEnabled) {
        return;
    }
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        const response = await fetch(settings.dxsummitUrl, {
            headers: {
                'User-Agent': `TX-5DR-CQWW-CW/1.0 (${settings.myCall})`,
                Accept: 'application/json',
            },
            signal: controller.signal,
        });
        clearTimeout(timer);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const data = await response.json();
        if (!Array.isArray(data)) {
            return;
        }
        const list = [];
        for (const item of data) {
            const khz = Number(item?.frequency);
            const band = bandOfKhz(khz);
            if (!band) {
                continue;
            }
            const call = normalizeCallsign(item?.dx_call);
            if (!call || call === settings.myCall) {
                continue;
            }
            const hit = lookupCall(call);
            list.push({
                call,
                khz: Math.round(khz * 100) / 100,
                band,
                comment: String(item?.info ?? '').slice(0, 40),
                time: String(item?.time ?? '').slice(11, 16),
                continent: hit?.continent ?? '',
                country: item?.dx_country || hit?.country || '',
                adif: '',
                source: 'dxsummit',
            });
        }
        upsertSpots(list);
        void rememberCalls(list.map((spot) => spot.call));
        log?.debug?.('CQWW CW: dxsummit merged', { count: list.length });
    }
    catch (error) {
        log?.warn?.('CQWW CW: dxsummit failed', { error: errText(error) });
    }
}

async function refreshSpots() {
    if (!settings.spotUrl) {
        return;
    }
    const list = loadQsos();
    const dupes = dupeSet(list);
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        const response = await fetch(settings.spotUrl, {
            headers: { 'User-Agent': `TX-5DR-CQWW-CW/1.0 (${settings.myCall})` },
            signal: controller.signal,
        });
        clearTimeout(timer);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const text = await response.text();
        const parsed = parseHamQth(text, dupes);
        // 同一呼号同波段只留最新一条，避免刷屏。
        const seen = new Set();
        const deduped = parsed.filter((spot) => {
            const key = qsoKey(spot.call, spot.band);
            if (seen.has(key)) {
                return false;
            }
            seen.add(key);
            return true;
        }).slice(0, settings.maxSpots);
        void rememberCalls(deduped.map((spot) => spot.call));
        upsertSpots(deduped);
        lastSpotAt = Date.now();
        lastSpotError = null;
        log?.info?.('CQWW CW spots refreshed', {
            fromHttp: deduped.length,
            poolSize: spotMap.size,
            rawLines: text.split(/\r?\n/).length,
        });
    }
    catch (error) {
        lastSpotError = errText(error);
        log?.warn?.('CQWW CW: spot refresh failed', { error: lastSpotError });
    }
}

// ───────────────────────── Telnet DX Cluster ─────────────────────────

let clusterSocket = null;
let clusterConnected = false;
let clusterReconnectTimer = null;
let clusterBuffer = '';
let clusterSpotCount = 0;
let clusterStopping = false;
let clusterLoggedIn = false;
let clusterFirstSpotLogged = false;
let clusterDebugCount = 0;
let clusterDiagnosticCount = 0;
let clusterRawCount = 0;
let clusterLastDataAt = Date.now();

/** AR-Cluster 用呼号当会话键，撞名会直接拒绝登录，所以默认加 -15。 */
function clusterLoginName() {
    if (settings.clusterLogin) {
        return settings.clusterLogin;
    }
    // 每次连接随机一个 SSID：DXSpider 会保留旧会话，固定 SSID 重连会被拒绝。
    const suffix = 10 + Math.floor(Math.random() * 80);
    return `${settings.myCall}-${suffix}`;
}

function clusterStatus() {
    return {
        enabled: settings.clusterEnabled,
        host: settings.clusterHost,
        port: settings.clusterPort,
        connected: clusterConnected,
        spots: clusterSpotCount,
    };
}

function disconnectCluster() {
    clusterStopping = true;
    if (clusterReconnectTimer) {
        clearTimeout(clusterReconnectTimer);
        clusterReconnectTimer = null;
    }
    if (clusterSocket) {
        try {
            clusterSocket.destroy();
        }
        catch {
            // ignore
        }
        clusterSocket = null;
    }
    clusterConnected = false;
    clusterBuffer = '';
}

/** DX de SPOTTER:  14025.0  CALL   comment   1234Z */
// spotter 可能带 skimmer 的 -# 尾巴，字符集必须包含 #。
const CLUSTER_SPOT_RE = /^DX de\s+([A-Z0-9/#\-]+):\s+([\d.]+)\s+([A-Z0-9/]+)\s*(.*?)\s+(\d{4})Z\s*$/i;

function handleClusterLine(line) {
    const match = CLUSTER_SPOT_RE.exec(line.trim());
    if (!match) {
        return;
    }
    const [, , freqText, callText, comment, time] = match;
    const khz = Number.parseFloat(freqText);
    const call = normalizeCallsign(callText);
    if (!Number.isFinite(khz) || !call || call === settings.myCall) {
        return;
    }
    const band = bandOfKhz(khz);
    if (!band) {
        return;
    }
    const hit = lookupCall(call);
    clusterSpotCount += 1;
    if (!clusterFirstSpotLogged) {
        clusterFirstSpotLogged = true;
        log?.info?.('CQWW CW: first cluster spot received', { call, khz, band });
    }
    upsertSpots([{
        call,
        khz: Math.round(khz * 100) / 100,
        band,
        comment: (comment || '').slice(0, 40),
        time: `${time.slice(0, 2)}:${time.slice(2)}`,
        continent: hit?.continent ?? '',
        country: hit?.country ?? '',
        adif: '',
        source: 'cluster',
    }]);
}

function scheduleClusterReconnect() {
    if (clusterStopping || !settings.clusterEnabled || clusterReconnectTimer) {
        return;
    }
    clusterReconnectTimer = setTimeout(() => {
        clusterReconnectTimer = null;
        connectCluster();
    }, 30000);
}

function connectCluster() {
    if (!settings.clusterEnabled) {
        return;
    }
    disconnectCluster();
    clusterStopping = false;
    clusterBuffer = '';

    const socket = net.createConnection({ host: settings.clusterHost, port: settings.clusterPort });
    clusterSocket = socket;
    socket.setEncoding('utf8');
    socket.setTimeout(90000);

    socket.on('connect', () => {
        clusterConnected = true;
        clusterLoggedIn = false;
        clusterRawCount = 0;
        clusterLastDataAt = Date.now();
        clusterFirstSpotLogged = false;
        log?.info?.('CQWW CW: cluster connected', {
            host: settings.clusterHost,
            port: settings.clusterPort,
        });
        // 等 banner 出来再发呼号：连上瞬间写会被服务端丢掉。
        const sendLogin = () => {
            if (clusterSocket !== socket || clusterLoggedIn) {
                return;
            }
            socket.write(`${clusterLoginName()}\r\n`);
        };
        setTimeout(sendLogin, 700);
        setTimeout(sendLogin, 4000);
    });

    socket.on('data', (chunk) => {
        clusterLastDataAt = Date.now();
        clusterBuffer += chunk;
        const lines = clusterBuffer.split(/\r?\n/);
        clusterBuffer = lines.pop() ?? '';
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) {
                continue;
            }
            // 服务端在等呼号时补发一次，避免首行被 banner 吞掉。
            if (/^login: *$/i.test(trimmed) && !clusterLoggedIn) {
                socket.write(clusterLoginName() + '\r\n');
            }
            // 登录成功的提示形如 "login: Hello BG5XXX-15, this is W1NR ..."
            if (/hello\b/i.test(trimmed) && !clusterLoggedIn) {
                clusterLoggedIn = true;
                log?.info?.('CQWW CW: cluster logged in', { login: clusterLoginName() });
                setTimeout(() => {
                    if (clusterSocket === socket) {
                        socket.write('SET/DX\r\n');
                    }
                }, 600);
                if (settings.clusterSkimmer) {
                    setTimeout(() => {
                        if (clusterSocket === socket) {
                            socket.write('SET/SKIMMER\r\n');
                        }
                    }, 1400);
                }
            }
            if (/login refused/i.test(trimmed)) {
                log?.warn?.('CQWW CW: cluster login refused', { line: trimmed.slice(0, 160) });
            }
            handleClusterLine(trimmed);
        }
        // 防止异常数据把缓冲撑爆
        if (clusterBuffer.length > 8192) {
            clusterBuffer = '';
        }
    });

    // 空闲时定期换行保活
    socket.on('timeout', () => {
        try {
            socket.write('\r\n');
        }
        catch {
            // ignore
        }
    });

    socket.on('error', (error) => {
        log?.warn?.('CQWW CW: cluster error', { error: errText(error) });
    });

    socket.on('close', () => {
        clusterConnected = false;
        if (clusterSocket === socket) {
            clusterSocket = null;
        }
        log?.warn?.('CQWW CW: cluster disconnected, will retry in 30s');
        scheduleClusterReconnect();
    });
}

// ───────────────────────── 发报 / QSY ─────────────────────────

function requireCwEngine() {
    if (!engine) {
        throw new Error('engine not ready');
    }
    if (engine.engineMode !== 'cw') {
        throw new Error('not in CW mode');
    }
    if (!engine.radioManager?.isConnected?.()) {
        throw new Error('radio not connected');
    }
    return engine;
}

async function sendText(text, hisCall) {
    const instance = requireCwEngine();
    const body = String(text ?? '').trim();
    if (!body) {
        return;
    }
    const manager = instance.cwKeyerManager;
    if (!manager?.handleTextInput) {
        throw new Error('CW keyer unavailable');
    }
    // 占位符全在插件里展开，发出去的就是预览里看到的那串。
    const other = normalizeCallsign(hisCall);
    const expanded = body
        .replace(/\{MYCALL\}/gi, settings.myCall)
        .replace(/\{HISCALL\}/gi, other || '')
        .replace(/\{ZONE\}/gi, settings.cqZone)
        .replace(/\{TRST\}/gi, '599')
        .replace(/\{RRST\}/gi, '599')
        .replace(/\s+/g, ' ')
        .trim();
    const unresolved = expanded.match(/\{[A-Z]+\}/);
    if (unresolved) {
        throw new Error(`缺少占位符取值：${unresolved[0]}`);
    }
    // 等上一次「取消」收尾，避免它把这次的 active 一起清掉。
    await stopBarrier;
    await manager.handleTextInput(
        `${PLUGIN_NAME}-ui`,
        'contest',
        expanded,
        settings.myCall,
        { myCall: settings.myCall, trst: '599', rrst: '599' },
    );
    log?.info?.('CQWW CW: sent', { text: expanded });
}

async function stopCw() {
    const manager = engine?.cwKeyerManager;
    if (!manager?.stopActive) {
        return;
    }
    stopBarrier = (async () => {
        try {
            await manager.stopActive('contest cancel');
            log?.info?.('CQWW CW: transmission cancelled from panel');
        }
        catch (error) {
            log?.warn?.('CQWW CW: cancel failed', { error: errText(error) });
        }
    })();
    await stopBarrier;
}

async function qsy(khz) {
    const instance = requireCwEngine();
    const hz = Math.round(Number(khz) * 1000);
    if (!Number.isFinite(hz) || hz <= 0) {
        throw new Error('bad frequency');
    }
    await instance.radioManager.setFrequency(hz);
    log?.info?.('CQWW CW: QSY', { khz });
}

// ───────────────────────── Cabrillo ─────────────────────────

/**
 * CQ WW 计分：
 *   不同洲 3 分 / 同洲不同国 1 分 / 同国 0 分；
 *   倍率 = 每个波段各自的（CQ 分区数 + DXCC 国家数），波段之间相加。
 */
/** QSO 速率：最近 60 分钟内的个数，以及最近 10 个的时间跨度折成每小时。 */
function rateOf(list) {
    const now = Date.now();
    const hour = list.filter((qso) => now - (qso.at ?? 0) <= 3600e3).length;
    const recent = [...list].sort((a, b) => b.at - a.at).slice(0, 10);
    let last10 = null;
    if (recent.length >= 2) {
        const spanHours = (recent[0].at - recent[recent.length - 1].at) / 3600e3;
        if (spanHours > 0) {
            last10 = Math.round((recent.length - 1) / spanHours);
        }
    }
    return { hour, last10 };
}

function scoreOf(list) {
    const mine = lookupCall(settings.myCall);
    const myCountry = mine?.country ?? null;
    const myContinent = mine?.continent ?? null;
    const bands = new Map();
    let points = 0;

    for (const qso of list) {
        const band = qso.band || 'UNKNOWN';
        const entry = bands.get(band) ?? { points: 0, qsos: 0, zones: new Set(), countries: new Set() };
        let value = 1;
        if (myCountry && qso.country && dxccOf(qso.country) === dxccOf(myCountry)) {
            value = 0;
        }
        else if (myContinent && qso.continent && qso.continent !== myContinent) {
            value = 3;
        }
        entry.points += value;
        entry.qsos += 1;
        if (qso.zone) {
            entry.zones.add(String(qso.zone));
        }
        if (qso.country) {
            entry.countries.add(dxccOf(qso.country));
        }
        bands.set(band, entry);
        points += value;
    }

    let multipliers = 0;
    const perBand = [];
    for (const [band, entry] of bands) {
        const mult = entry.zones.size + entry.countries.size;
        multipliers += mult;
        perBand.push({ band, qsos: entry.qsos, points: entry.points, zones: entry.zones.size, countries: entry.countries.size, mult });
    }
    return { points, multipliers, score: points * multipliers, perBand };
}

function cabrillo(list) {
    const stats = statsOf(list);
    const claimed = scoreOf(list).score;
    const left = (value, width) => String(value ?? '').padEnd(width, ' ');
    const right = (value, width) => String(value ?? '').padStart(width, ' ');
    const zone2 = (value) => {
        const digits = String(value ?? '').replace(/[^0-9]/g, '');
        return digits ? digits.padStart(2, '0') : '';
    };

    // 头部与尾部固定；QSO 行必须夹在中间，END-OF-LOG 永远是最后一行。
    // 字段顺序按 Cabrillo 3.0 的推荐次序：CATEGORY-* → CLAIMED-SCORE → CLUB
    // → CREATED-BY → LOCATION → OPERATORS，再接 QSO 行，END-OF-LOG 收尾。
    const header = [
        'START-OF-LOG: 3.0',
        'CONTEST: CQ-WW-CW',
        `CALLSIGN: ${settings.myCall}`,
        'CATEGORY-OPERATOR: SINGLE-OP',
        'CATEGORY-ASSISTED: ASSISTED',
        'CATEGORY-BAND: ALL',
        'CATEGORY-MODE: CW',
        'CATEGORY-POWER: LOW',
        'CATEGORY-STATION: FIXED',
        'CATEGORY-TRANSMITTER: ONE',
        `CLAIMED-SCORE: ${claimed}`,
        ...(settings.club ? [`CLUB: ${settings.club}`] : []),
        'CREATED-BY: TX-5DR CQWW CW plugin',
        `LOCATION: ${settings.location || 'DX'}`,
        `OPERATORS: ${settings.myCall}`,
    ];

    const body = [];
    for (const qso of list) {
        const when = new Date(qso.at ?? Date.now());
        const date = `${when.getUTCFullYear()}-${String(when.getUTCMonth() + 1).padStart(2, '0')}-${String(when.getUTCDate()).padStart(2, '0')}`;
        const time = `${String(when.getUTCHours()).padStart(2, '0')}${String(when.getUTCMinutes()).padStart(2, '0')}`;
        // Cabrillo 的频率是整数 kHz、5 位右对齐；带小数会被判为格式错误。
        const khz = Math.round(Number(qso.khz) || 0);
        body.push([
            'QSO:',
            right(khz || 0, 5),
            'CW',
            date,
            time,
            left(settings.myCall, 13),
            '599',
            zone2(settings.cqZone).padEnd(2),
            left(qso.call, 13),
            '599',
            zone2(qso.zone),
        ].join(' ').replace(/\s+$/, ''));
    }

    const lines = [...header, ...body, 'END-OF-LOG:'].map((line) => line.replace(/\s+$/, ''));
    return `${lines.join('\n')}\n`;
}

/** ADIF 的 freq 单位是 MHz；5 位小数 = 0.1 kHz 精度，能保留 14045.75。 */
function adifFreq(khz) {
    const mhz = Number(khz) / 1000;
    if (!Number.isFinite(mhz) || mhz <= 0) {
        return '';
    }
    return mhz.toFixed(5).replace(/0+$/, '').replace(/\.$/, '');
}

/** ADIF 字段：长度必须是字符数，空值直接省略。 */
function adifField(tag, value) {
    const text = String(value ?? '').trim();
    if (!text) {
        return '';
    }
    return `<${tag}:${text.length}>${text}`;
}

function adif(list) {
    const head = [
        'TX-5DR CQ WW CW export',
        adifField('adif_ver', '3.1.4'),
        adifField('programid', 'TX-5DR CQWW CW'),
        '<EOH>',
    ].filter(Boolean).join(String.fromCharCode(10));

    const rows = list.map((qso) => {
        const when = new Date(qso.at ?? Date.now());
        const date = `${when.getUTCFullYear()}${String(when.getUTCMonth() + 1).padStart(2, '0')}${String(when.getUTCDate()).padStart(2, '0')}`;
        const time = `${String(when.getUTCHours()).padStart(2, '0')}${String(when.getUTCMinutes()).padStart(2, '0')}`;
        const freq = adifFreq(qso.khz);
        return [
            adifField('call', qso.call),
            adifField('qso_date', date),
            adifField('time_on', time),
            adifField('band', qso.band),
            adifField('freq', freq),
            adifField('mode', 'CW'),
            adifField('rst_sent', '599'),
            adifField('rst_rcvd', '599'),
            // 比赛交换：我是 599+分区，对方是 599+他的分区
            adifField('stx_string', settings.cqZone),
            adifField('srx_string', qso.zone),
            adifField('srx', qso.zone),
            adifField('cqz', qso.zone),
            adifField('station_callsign', settings.myCall),
            adifField('operator', settings.myCall),
            adifField('contest_id', 'CQ-WW-CW'),
            '<EOR>',
        ].filter(Boolean).join(' ');
    });

    return `${head}\n${rows.join('\n')}\n`;
}

// ───────────────────────── 面板 ─────────────────────────

function panelDescriptor() {
    return [{
            id: 'cqww-cw-panel',
            title: 'cqwwPanelTitle',
            component: 'iframe',
            pageId: PAGE_ID,
            slot: 'cw-right-top',
            width: 'full',
            icon: 'tower-broadcast',
        }];
}

export default {
    apiVersion: 2,
    name: PLUGIN_NAME,
    version: '1.0.0',
    minPluginApiVersion: '2.6.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'Semi-automatic CQ WW CW assistant: spots, QSY, CW macros, dupe check and Cabrillo export.',
    permissions: ['network'],
    panels: [],
    quickActions: [
        { id: 'resetContest', label: 'resetContestAction', icon: 'rotate-left' },
    ],
    settings: {
        myCall: {
            type: 'string',
            default: DEFAULT_SETTINGS.myCall,
            label: 'myCall',
            description: 'myCallDescription',
            scope: 'global',
        },
        cqZone: {
            type: 'string',
            default: DEFAULT_SETTINGS.cqZone,
            label: 'cqZone',
            description: 'cqZoneDescription',
            scope: 'global',
        },
        spotUrl: {
            type: 'string',
            default: DEFAULT_SETTINGS.spotUrl,
            label: 'spotUrl',
            description: 'spotUrlDescription',
            scope: 'global',
        },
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
        cqTemplate: {
            type: 'string',
            default: DEFAULT_SETTINGS.cqTemplate,
            label: 'cqTemplate',
            description: 'cqTemplateDescription',
            scope: 'global',
        },
        exchangeTemplate: {
            type: 'string',
            default: DEFAULT_SETTINGS.exchangeTemplate,
            label: 'exchangeTemplate',
            description: 'exchangeTemplateDescription',
            scope: 'global',
        },
        replyTemplate: {
            type: 'string',
            default: DEFAULT_SETTINGS.replyTemplate,
            label: 'replyTemplate',
            description: 'replyTemplateDescription',
            scope: 'global',
        },
        location: {
            type: 'string',
            default: DEFAULT_SETTINGS.location,
            label: 'location',
            description: 'locationDescription',
            scope: 'global',
        },
        club: {
            type: 'string',
            default: DEFAULT_SETTINGS.club,
            label: 'club',
            description: 'clubDescription',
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
        clusterEnabled: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.clusterEnabled,
            label: 'clusterEnabled',
            description: 'clusterEnabledDescription',
            scope: 'global',
        },
        clusterHost: {
            type: 'string',
            default: DEFAULT_SETTINGS.clusterHost,
            label: 'clusterHost',
            description: 'clusterHostDescription',
            scope: 'global',
        },
        clusterPort: {
            type: 'number',
            default: DEFAULT_SETTINGS.clusterPort,
            label: 'clusterPort',
            description: 'clusterPortDescription',
            min: 1,
            max: 65535,
            scope: 'global',
        },
        clusterLogin: {
            type: 'string',
            default: DEFAULT_SETTINGS.clusterLogin,
            label: 'clusterLogin',
            description: 'clusterLoginDescription',
            scope: 'global',
        },
        clusterSkimmer: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.clusterSkimmer,
            label: 'clusterSkimmer',
            description: 'clusterSkimmerDescription',
            scope: 'global',
        },
        resetContest: {
            type: 'boolean',
            default: false,
            label: 'resetContest',
            description: 'resetContestDescription',
            scope: 'global',
        },
    },
    ui: {
        dir: 'ui',
        pages: [{
                id: PAGE_ID,
                title: 'cqwwPanelTitle',
                entry: 'contest.html',
                accessScope: 'operator',
                resourceBinding: 'none',
            }],
    },

    async onLoad(ctx) {
        log = ctx.log;
        ctxRef = ctx;
        settings = readSettings(ctx.config);
        captured = false;

        try {
            const module = await resolveBundleExport('DigitalRadioEngine');
            const Engine = module?.DigitalRadioEngine;
            if (!Engine?.prototype) {
                log.error('CQWW CW: DigitalRadioEngine export not found; CW keying and QSY will be disabled');
            }
            else {
                captured = installCapture(Engine.prototype);
            }
        }
        catch (error) {
            log.error('CQWW CW: cannot load DigitalRadioEngine', { error: errText(error) });
        }

        try {
            ctx.ui.setPanelContributions(PANEL_GROUP, panelDescriptor());
            ctx.ui.registerPageHandler({
                async onMessage(_pageId, action, payload) {
                    switch (action) {
                        case 'getState': {
                            const list = loadQsos();
                            // 老记录可能没存国家/分区（手输那批），按呼号补一次。
                            const countries = new Set(
                                list.map((qso) => dxccOf(qso.country || lookupCall(qso.call)?.country)).filter(Boolean),
                            );
                            const loggedZones = new Set(
                                list.map((qso) => String(qso.zone ?? '') || String(lookupCall(qso.call)?.cqZone ?? ''))
                                    .filter(Boolean),
                            );
                            const mine = lookupCall(settings.myCall);
                            const myContinent = mine?.continent ?? null;
                            const myCountry = mine?.country ?? null;
                            const allSpots = currentSpots();
                            // 本波段已通的呼号，用来区分「已通(0分)」和「纯积分(可得分)」
                            const workedKeys = new Set(list.map((qso) => `${qso.call}|${qso.band}`));
                            const annotated = allSpots.map((spot) => {
                                const hit = lookupCall(spot.call);
                                // 集群 spot 本身不带国家，靠前缀库补。
                                const countryName = spot.country || hit?.country || '';
                                const iso = countryIso(countryName);
                                const prefixZone = hit?.cqZone ?? null;
                                return {
                                    ...spot,
                                    flag: flagOf(iso),
                                    iso,
                                    prefixZone,
                                    country: countryName,
                                    newCountry: Boolean(countryName) && !countries.has(dxccOf(countryName)),
                                    newZone: prefixZone !== null && !loggedZones.has(String(prefixZone)),
                                    dx: Boolean(myContinent && hit?.continent && hit.continent !== myContinent),
                                    // 同国 = 0 分且无倍率，界面上默认隐藏
                                    sameCountry: Boolean(myCountry && countryName && dxccOf(countryName) === dxccOf(myCountry)),
                                    // 这个呼号在本波段已经通过 → 再通 0 分
                                    dupBand: workedKeys.has(`${spot.call}|${spot.band}`),
                                };
                            });
                            return {
                                settings,
                                myCountry,
                                // 补全池在这里落盘：页面请求是活跃调用，能写 store。
                                calls: await rememberCalls(allSpots.map((spot) => spot.call)),
                                wpm: engine?.cwKeyerManager?.config?.wpm ?? null,
                                spots: annotated,
                                spotVersion: spotsVersion,
                                cluster: clusterStatus(),
                                lastSpotAt,
                                lastSpotError,
                                stats: statsOf(list),
                                score: scoreOf(list),
                                rate: rateOf(list),
                                log: list.slice(-40).reverse(),
                            };
                        }
                        case 'sendText':
                            // 不 await：CW 发报要等整段播完，会卡住整个 invoke。
                            void sendText(payload?.text, payload?.hisCall).catch((error) => {
                                log?.warn?.('CQWW CW: send failed', { error: errText(error) });
                            });
                            return { ok: true };
                        case 'stopCw':
                            await stopCw();
                            return { ok: true };
                        case 'qsy':
                            await qsy(payload?.khz);
                            return { ok: true };
                        case 'logQSO': {
                            const call = normalizeCallsign(payload?.call);
                            if (!call) {
                                throw new Error('callsign required');
                            }
                            const inferred = inferBand(payload?.khz);
                            const band = String(payload?.band || inferred || '');
                            const list = loadQsos();
                            const isDupe = dupeSet(list).has(qsoKey(call, band));
                            const hit = lookupCall(call);
                            const entry = {
                                id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                                call,
                                band,
                                // 没选 spot 时用当前电台频率补上，否则 Cabrillo 的频率会是 0。
                                khz: Number(payload?.khz) || currentKhz(),
                                // 手输时界面不会带国家和分区，按呼号补全，否则「新国家/新分区」全错。
                                zone: String(payload?.zone ?? '').trim() || (hit?.cqZone ? String(hit.cqZone) : ''),
                                country: String(payload?.country ?? '').trim() || hit?.country || '',
                                continent: String(payload?.continent ?? '').trim() || hit?.continent || '',
                                at: Date.now(),
                            };
                            list.push(entry);
                            saveQsos(list);
                            log?.info?.('CQWW CW: QSO logged', { call, band, zone: entry.zone, isDupe });
                            return { ok: true, isDupe };
                        }
                        case 'deleteQSO': {
                            const list = loadQsos().filter((qso) => qso.id !== payload?.id);
                            saveQsos(list);
                            return { ok: true };
                        }
                        case 'suggest': {
                            await loadScp();
                            return { calls: suggestCalls(payload?.prefix, Math.min(30, Number(payload?.limit) || 12)) };
                        }
                        case 'lookupCall': {
                            await loadCty();
                            const call = normalizeCallsign(payload?.call);
                            const hit = lookupCall(call);
                            // 历史通联（跨波段），供 Check 窗口用。
                            const worked = call
                                ? loadQsos()
                                    .filter((qso) => qso.call === call && qso.band)
                                    .map((qso) => ({ band: qso.band, zone: qso.zone || '', at: qso.at }))
                                    .sort((a, b) => b.at - a.at)
                                : [];
                            if (!hit && !worked.length) {
                                return null;
                            }
                            // 当前波段：手输呼号时靠它判断「本波段已通」。
                            const currentBand = inferBand();
                            return {
                                country: hit?.country ?? '',
                                iso: hit ? countryIso(hit.country) : null,
                                cqZone: hit?.cqZone ?? null,
                                continent: hit?.continent ?? '',
                                currentBand,
                                dupThisBand: Boolean(currentBand) && worked.some((w) => w.band === currentBand),
                                worked,
                            };
                        }
                        case 'resetContest':
                            return await resetContest();
                        case 'exportCabrillo':
                            return { text: cabrillo(loadQsos()) };
                        case 'exportAdif':
                            return { text: adif(loadQsos()) };
                        case 'getLocaleStrings':
                            return loadLocales(payload?.locale);
                        default:
                            throw new Error(`Unknown action: ${action}`);
                    }
                },
            });
        }
        catch (error) {
            log.warn('CQWW CW: UI registration failed', { error: errText(error) });
        }

        ctx.timers.set('spots', Math.max(15, settings.refreshSeconds) * 1000);
        ctx.timers.set('cty', CTY_REFRESH_MS);
        await loadCty();
        await backfillQsoFields();
        void loadScp();
        connectCluster();
        void refreshDxSummit();
        void refreshSpots();

        log.info('CQWW CW assistant installed', { version: '1.2.0', ...settings });
    },

    hooks: {
        async onUserAction(actionId) {
            if (actionId === 'resetContest') {
                const result = await resetContest();
                log?.warn?.('CQWW CW: contest reset from plugin action', result);
            }
        },
        onTimer(timerId) {
            if (timerId === 'spots') {
                void refreshSpots();
                void refreshDxSummit();
                // 集群连着但 5 分钟没数据：多半被打断或会话失效，主动重连。
                if (clusterConnected && Date.now() - clusterLastDataAt > 5 * 60 * 1000) {
                    log?.warn?.('CQWW CW: cluster silent for 5 min, reconnecting');
                    try {
                        clusterSocket?.destroy();
                    }
                    catch {
                        // ignore
                    }
                }
            }
            if (timerId === 'cty') {
                void loadCty(true);
                void loadScp(true);
            }
        },
        onConfigChange(changes, ctx) {
            const previous = settings;
            settings = readSettings(ctx.config);
            ctx.timers.set('spots', Math.max(15, settings.refreshSeconds) * 1000);
            void refreshSpots();
            // 集群连接参数变了才重连，避免每次改设置都断一次。
            if (previous.clusterEnabled !== settings.clusterEnabled
                || previous.clusterHost !== settings.clusterHost
                || previous.clusterPort !== settings.clusterPort
                || previous.clusterSkimmer !== settings.clusterSkimmer) {
                void loadCty();
                if (settings.clusterEnabled) {
                    connectCluster();
                }
                else {
                    disconnectCluster();
                }
            }
            log?.info?.('CQWW CW config updated', { ...settings });

            // 一次性开关：勾选并保存就清空比赛日志，然后自动复位。
            if (ctx.config?.resetContest === true) {
                void resetContest().then((result) => {
                    log?.warn?.('CQWW CW: contest reset from settings', result);
                    return ctx.updateConfig?.({ resetContest: false });
                }).catch((error) => {
                    log?.warn?.('CQWW CW: reset from settings failed', { error: errText(error) });
                });
            }
        },
    },

    async onUnload(ctx) {
        try {
            ctx?.ui?.clearPanelContributions?.(PANEL_GROUP);
        }
        catch {
            // ignore
        }
        disconnectCluster();
        engine = null;
        spotMap.clear();
        log?.info?.('CQWW CW assistant unloaded');
    },
};

// ───────────────────────── 文案 ─────────────────────────

const LOCALES = {
    zh: {
        cqwwPanelTitle: 'CQ WW CW',
        cqwwCq: 'CQ TEST',
        cqwwReply: '呼叫对方',
        cqwwExchange: '发交换',
        cqwwTu: 'TU',
        cqwwAgn: 'AGN',
        cqwwQrl: 'QRL?',
        cqwwCall: '呼号',
        cqwwZone: '分区',
        cqwwLog: '记录',
        cqwwSpots: 'Spots',
        cqwwLogList: '已记录',
        cqwwQsos: 'QSO',
        cqwwZones: '分区',
        cqwwCountries: 'DXCC',
        cqwwExport: 'Cabrillo',
        cqwwExportAdif: 'ADIF',
        cqwwEmpty: '暂无 spots',
        cqwwOnlyNew: '新倍率',
        cqwwOnlyPoints: '纯积分',
        cqwwDupe: 'DUPE',
        cqwwNewCountry: '新国家',
        cqwwNotCw: '请先切换到 CW 模式',
        cqwwCqLong: 'CQ 长',
        cqwwCqShort: 'CQ 短',
        cqwwRun: 'RUN 守频',
        cqwwSP: 'S&P 搜索',
        cqwwGeneral: '通用',
        cqwwRunExchange: '交换',
        cqwwExchange: '599',
        cqwwTuCq: 'TU+CQ',
        cqwwMyCall: '我的呼号',
        cqwwAnswer: '回应',
        cqwwNeedCall: '先填呼号',
        cqwwResetConfirm: '再点一次清空本次比赛日志',
        cqwwResetDone: '已清空',
        resetContestAction: '清空比赛日志',
        cqwwSend: '发送',
        cqwwStop: '停止',
        cqwwCancel: '停止',
        cqwwCopy: '复制',
    },
    en: {
        cqwwPanelTitle: 'CQ WW CW',
        cqwwCq: 'CQ TEST',
        cqwwReply: 'Reply',
        cqwwExchange: 'Exchange',
        cqwwTu: 'TU',
        cqwwAgn: 'AGN',
        cqwwQrl: 'QRL?',
        cqwwCall: 'Call',
        cqwwZone: 'Zone',
        cqwwLog: 'Log',
        cqwwSpots: 'Spots',
        cqwwLogList: 'Logged',
        cqwwQsos: 'QSOs',
        cqwwZones: 'Zones',
        cqwwCountries: 'DXCC',
        cqwwExport: 'Cabrillo',
        cqwwExportAdif: 'ADIF',
        cqwwEmpty: 'No spots yet',
        cqwwOnlyNew: 'New mult',
        cqwwOnlyPoints: 'Points',
        cqwwDupe: 'DUPE',
        cqwwNewCountry: 'NEW',
        cqwwNotCw: 'Switch to CW mode first',
        cqwwCqLong: 'CQ long',
        cqwwCqShort: 'CQ short',
        cqwwRun: 'RUN',
        cqwwSP: 'S&P',
        cqwwGeneral: 'General',
        cqwwRunExchange: 'Exchange',
        cqwwExchange: '599',
        cqwwTuCq: 'TU+CQ',
        cqwwMyCall: 'My call',
        cqwwHisCall: 'His call',
        sendHisCall: 'Send the other station callsign immediately',
        sendQuestion: 'Send a question mark to ask for a repeat',
        sendQrz: 'Send QRZ? to ask who is calling',
        cqwwAnswer: 'Answer',
        cqwwNeedCall: 'Fill the call first',
        cqwwResetConfirm: 'Click again to wipe this contest log',
        cqwwResetDone: 'Cleared',
        resetContestAction: 'Reset contest log',
        cqwwSend: 'Send',
        cqwwStop: 'Stop',
        cqwwCancel: 'Stop',
        cqwwCopy: 'Copy',
    },
};

function loadLocales(locale) {
    return LOCALES[locale] ?? LOCALES.en;
}
