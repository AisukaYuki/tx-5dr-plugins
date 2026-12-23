/**
 * tx5dr-dx-spots — DX Spots 面板
 *
 * 独立的小模块，挂在主页面右侧（slot: main-right）。
 *   - 定时拉取 HamQTH DX Cluster CSV 与 DX Summit JSON 两路 spot，合并、去重（呼号+波段）、按 TTL 过期。
 *   - 由频率算波段，由备注文本 + 频率推断模式（CW / SSB / FT8 / FT4 / RTTY / FM / AM / …）。
 *   - 读本地日志簿（ctx.logbook.forCallsign(...).readQsoSnapshot()），把每条 spot 标成
 *     未通联 / 其他波段已通联 / 本波段已通联，供界面按波段、模式、已通联未通联过滤。
 *   - 点击 spot 直接 QSY 到该频率（通过 DigitalRadioEngine 单例的 radioManager）。
 *
 * 只读日志簿，不写任何 QSO；不接管发射。
 */

import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_NAME = 'tx5dr-dx-spots';
const PAGE_ID = 'dx-spots';
const PANEL_GROUP = 'dx-spots-panel';
const VERSION = '1.2.4';

const DEFAULT_SETTINGS = {
    refreshSeconds: 60,
    maxSpots: 100,
    spotTtlMinutes: 30,
    hamqthEnabled: true,
    spotUrl: 'https://www.hamqth.com/dxc_csv.php?limit=400',
    dxsummitEnabled: true,
    dxsummitUrl: 'https://www.dxsummit.fi/api/v1/spots?limit=1000',
    clusterEnabled: true,
    // DXSpider 节点，支持 SET/SKIMMER（RBN）。与 CQ WW CW 插件同一默认。
    clusterHost: 'dxc.w1nr.net',
    clusterPort: 23,
    clusterSkimmer: true,
    clusterLogin: '',
    rbnEnabled: true,
    // 直连 Reverse Beacon Network 的原始 CW skimmer 报点流。
    rbnHost: 'telnet.reversebeacon.net',
    rbnPort: 7000,
    rbnLogin: '',
};

/**
 * TX-5DR 1.1.0 起 packages/server/dist 被打包成 index.js + chunk-*.js，
 * 不再有 dist/DigitalRadioEngine.js 单文件。运行时扫描安装目录下 server / contracts
 * 的 dist，找到带 `export { ... DigitalRadioEngine ... }` 的 chunk 再 import。
 * （与 tx5dr-cqww-cw 相同的做法；不写死安装路径，Linux / Windows 宿主都适用。）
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

// ───────────────────────── 波段 / 模式 ─────────────────────────

/** 业余波段范围（kHz，含边缘的常用扩展）。顺序即界面里的波段顺序。 */
const BANDS = [
    { band: '160M', low: 1800, high: 2000 },
    { band: '80M', low: 3500, high: 4000 },
    { band: '60M', low: 5351.5, high: 5366.5 },
    { band: '40M', low: 7000, high: 7300 },
    { band: '30M', low: 10100, high: 10150 },
    { band: '20M', low: 14000, high: 14350 },
    { band: '17M', low: 18068, high: 18168 },
    { band: '15M', low: 21000, high: 21450 },
    { band: '12M', low: 24890, high: 24990 },
    { band: '10M', low: 28000, high: 29700 },
    { band: '6M', low: 50000, high: 54000 },
];
const BAND_ORDER = BANDS.map((b) => b.band);
const MODE_ORDER = ['CW', 'SSB', 'FT8', 'FT4', 'RTTY', 'PSK', 'FM', 'AM', 'OTHER'];
const HF_BANDS = new Set(['160M', '80M', '60M', '40M', '30M', '20M', '17M', '15M', '12M', '10M']);

function bandFromKhz(khz) {
    if (!Number.isFinite(khz) || khz <= 0) {
        return '';
    }
    for (const b of BANDS) {
        if (khz >= b.low && khz <= b.high) {
            return b.band;
        }
    }
    return '';
}

function normalizeBand(value) {
    const s = String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
    return BAND_ORDER.includes(s) ? s : '';
}

/** FT8 / FT4 常用拨号频率（kHz）。 */
const FT8_DIALS = [1840, 3573, 5357, 7074, 10136, 14074, 18100, 21074, 24915, 28074, 50313];
const FT4_DIALS = [3575, 7047.5, 10140, 14080, 18104, 21140, 24919, 28180, 50318];
/** CW 段（kHz）。 */
const CW_SEGMENTS = {
    '160M': [1800, 1840], '80M': [3500, 3580], '40M': [7000, 7040], '30M': [10100, 10130],
    '20M': [14000, 14070], '17M': [18068, 18095], '15M': [21000, 21070], '12M': [24890, 24915],
    '10M': [28000, 28070], '6M': [50000, 50100],
};
/** 常见 RTTY 段（kHz）。 */
const RTTY_SEGMENTS = {
    '80M': [3580, 3620], '40M': [7040, 7060], '30M': [10130, 10150], '20M': [14080, 14100],
    '15M': [21080, 21120], '10M': [28080, 28120],
};
/** FM 段（kHz）。 */
const FM_SEGMENTS = {
    '10M': [29500, 29700], '6M': [51000, 54000],
};

function near(khz, dial, tol) {
    return Math.abs(khz - dial) <= tol;
}

/** 从备注文本里认模式（"FT8 -16 dB"、"CW"、"USB" …）。 */
function modeFromText(text) {
    const s = String(text ?? '');
    if (!s) {
        return '';
    }
    const rules = [
        [/\bFT8\b/i, 'FT8'], [/\bFT4\b/i, 'FT4'], [/\bFT2\b/i, 'FT2'], [/\bJS8\b/i, 'JS8'],
        [/\bJT65\b/i, 'JT65'], [/\bJT9\b/i, 'JT9'], [/\bMSK144\b/i, 'MSK144'], [/\bWSPR\b/i, 'WSPR'],
        [/\bRTTY\b/i, 'RTTY'], [/\bPSK\s?(?:31|63|125)\b|\bBPSK\b|\bQPSK\b|\bPSK\b/i, 'PSK'],
        [/\bOLIVIA\b/i, 'OLIVIA'], [/\bMFSK\b/i, 'MFSK'], [/\bTHOR\b/i, 'THOR'], [/\bSSTV\b/i, 'SSTV'],
        [/\bCW\b/i, 'CW'], [/\bSSB\b|\bUSB\b|\bLSB\b|\bPHONE\b/i, 'SSB'],
        [/\bFM\b/i, 'FM'], [/\bAM\b/i, 'AM'], [/\bDMR\b/i, 'DMR'], [/\bC4FM\b/i, 'C4FM'],
        [/\bDSTAR\b|\bD-STAR\b/i, 'D-STAR'],
    ];
    for (const [re, mode] of rules) {
        if (re.test(s)) {
            return mode;
        }
    }
    return '';
}

/** 文本认不出时按频率推断：FT8/FT4 拨号 → CW 段 → RTTY 段 → FM 段 → HF 默认 SSB。 */
function inferMode(comment, khz, band) {
    const fromText = modeFromText(comment);
    if (fromText) {
        return fromText;
    }
    if (FT4_DIALS.some((d) => near(khz, d, 2.5))) {
        return 'FT4';
    }
    if (FT8_DIALS.some((d) => near(khz, d, 2.5))) {
        return 'FT8';
    }
    const cw = CW_SEGMENTS[band];
    if (cw && khz >= cw[0] && khz <= cw[1]) {
        return 'CW';
    }
    const rtty = RTTY_SEGMENTS[band];
    if (rtty && khz >= rtty[0] && khz <= rtty[1]) {
        return 'RTTY';
    }
    const fm = FM_SEGMENTS[band];
    if (fm && khz >= fm[0] && khz <= fm[1]) {
        return 'FM';
    }
    if (HF_BANDS.has(band)) {
        return 'SSB';
    }
    return 'OTHER';
}

// ───────────────────────── 运行时状态 ─────────────────────────

let log = null;
let ctxRef = null;
let engine = null;
let telnetStartTimer = null;
let operatorCallCache = '';
let settings = { ...DEFAULT_SETTINGS };

/** 合并后的 spot 池：key = `${call}|${band}`。 */
const spotMap = new Map();
let spotsVersion = 0;
let lastRefreshAt = 0;
let lastError = null;
let refreshInFlight = null;
/** 已通联集合缓存（读日志簿较贵，缓存 10 秒）。 */
let workedCache = { at: 0, any: new Set(), band: new Set(), stamp: '', callsigns: '' };
const WORKED_CACHE_MS = 10000;
const FETCH_TIMEOUT_MS = 12000;
/** 每个数据源最近一次抓取是否成功。 */
const sourceStatus = {
    hamqth: { ok: true, error: '' },
    dxsummit: { ok: true, error: '' },
};

function errText(error) {
    return error instanceof Error ? error.message : String(error);
}

function normalizeCall(value) {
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
        refreshSeconds: Math.round(number('refreshSeconds', DEFAULT_SETTINGS.refreshSeconds, 15, 600)),
        maxSpots: Math.round(number('maxSpots', DEFAULT_SETTINGS.maxSpots, 10, 200)),
        spotTtlMinutes: Math.round(number('spotTtlMinutes', DEFAULT_SETTINGS.spotTtlMinutes, 5, 720)),
        hamqthEnabled: config?.hamqthEnabled !== false,
        spotUrl: text('spotUrl', DEFAULT_SETTINGS.spotUrl),
        dxsummitEnabled: config?.dxsummitEnabled !== false,
        dxsummitUrl: text('dxsummitUrl', DEFAULT_SETTINGS.dxsummitUrl),
        clusterEnabled: config?.clusterEnabled !== false,
        clusterHost: text('clusterHost', DEFAULT_SETTINGS.clusterHost),
        clusterPort: Math.round(number('clusterPort', DEFAULT_SETTINGS.clusterPort, 1, 65535)),
        clusterSkimmer: config?.clusterSkimmer !== false,
        clusterLogin: text('clusterLogin', ''),
        rbnEnabled: config?.rbnEnabled !== false,
        rbnHost: text('rbnHost', DEFAULT_SETTINGS.rbnHost),
        rbnPort: Math.round(number('rbnPort', DEFAULT_SETTINGS.rbnPort, 1, 65535)),
        rbnLogin: text('rbnLogin', ''),
    };
}

// ───────────────────────── DXCC（cty.dat） ─────────────────────────
//
// 统计“已通 DXCC”“未通 DXCC 候选”“新波段”需要知道每个呼号属于哪个 DXCC 实体。
// 用 country-files.com 的 cty.dat（与 cqww 插件同一份数据源），缓存到插件数据目录，
// 24 小时刷新一次；拉不到时用缓存，再没有就退回 spot 自带的 country 字段。

const CTY_URL = 'https://www.country-files.com/cty/cty.dat';
const CTY_REFRESH_MS = 24 * 60 * 60 * 1000;
const TOTAL_DXCC = 340;

/** cty.dat 里的国家名 → ISO 3166-1 alpha-2（查不到就退回地球图标）。 */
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

function countryIso(name) {
    if (!name) {
        return '';
    }
    const raw = String(name).trim();
    const clean = raw.replace(/\s*\([^)]*\)\s*/g, '').trim();
    return COUNTRY_ISO[clean] ?? COUNTRY_ISO[raw] ?? '';
}

let dataRootCache = null;

/** 插件数据目录：<dataRoot>/plugin-data/<pluginName>（与宿主约定一致，路径按插件位置推）。 */
function pluginDataDir() {
    if (!dataRootCache) {
        try {
            const self = fileURLToPath(import.meta.url);
            dataRootCache = path.resolve(path.dirname(self), '..', '..');
        }
        catch {
            dataRootCache = process.env.TX5DR_DATA_DIR || path.join(process.cwd(), 'tx5dr-data');
        }
    }
    return `${dataRootCache}/plugin-data/${PLUGIN_NAME}`;
}

let ctyTable = null;
let ctyLoadedAt = 0;
let ctyLoading = null;
const ctyLookupCache = new Map();

/**
 * 解析 cty.dat。实体行：Country: CQ: ITU: Cont: lat: lon: tz: prefix: ；
 * 前缀行以空格开头、以 ; 结尾，逗号分隔，可能带 (分区)[分区] 后缀或 = 精确呼号。
 */
function parseCty(text) {
    const entries = [];
    let current = null;
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
        if (!rawLine.trim()) {
            continue;
        }
        if (!rawLine.startsWith(' ')) {
            const fields = rawLine.split(':');
            if (fields.length < 9) {
                current = null;
                continue;
            }
            current = { country: fields[0].trim(), continent: fields[3].trim() };
            continue;
        }
        if (!current) {
            continue;
        }
        for (const alias of rawLine.replace(/;/g, '').split(',')) {
            const raw = alias.trim().toUpperCase();
            if (!raw || raw.startsWith('=')) {
                continue;
            }
            const m = raw.match(/^([A-Z0-9/]+)/);
            if (!m) {
                continue;
            }
            entries.push({ prefix: m[1], country: current.country, continent: current.continent });
        }
    }
    entries.sort((a, b) => b.prefix.length - a.prefix.length);
    return entries;
}

async function loadCty() {
    if (ctyTable && Date.now() - ctyLoadedAt < CTY_REFRESH_MS) {
        return ctyTable;
    }
    if (ctyLoading) {
        return ctyLoading;
    }
    ctyLoading = (async () => {
        const fs = await import('node:fs/promises');
        let text = null;
        try {
            const stat = await fs.stat(`${pluginDataDir()}/cty.dat`);
            if (Date.now() - stat.mtimeMs < CTY_REFRESH_MS) {
                text = await fs.readFile(`${pluginDataDir()}/cty.dat`, 'utf8');
            }
        }
        catch {
            // 没有缓存
        }
        if (!text) {
            try {
                const res = await fetch(CTY_URL, {
                    signal: AbortSignal.timeout(15000),
                    headers: { 'User-Agent': `TX-5DR-DX-Spots/${VERSION}` },
                });
                if (!res.ok) {
                    throw new Error(`HTTP ${res.status}`);
                }
                text = await res.text();
                await fs.mkdir(pluginDataDir(), { recursive: true });
                await fs.writeFile(`${pluginDataDir()}/cty.dat`, text, 'utf8');
                log?.info?.('DX Spots: cty.dat downloaded', { bytes: text.length });
            }
            catch (error) {
                log?.warn?.('DX Spots: cty.dat download failed', { error: errText(error) });
                try {
                    text = await fs.readFile(`${pluginDataDir()}/cty.dat`, 'utf8');
                }
                catch {
                    text = null;
                }
            }
        }
        if (text) {
            ctyTable = parseCty(text);
            ctyLoadedAt = Date.now();
            ctyLookupCache.clear();
            log?.info?.('DX Spots: cty table ready', { prefixes: ctyTable.length });
        }
        return ctyTable;
    })().finally(() => {
        ctyLoading = null;
    });
    return ctyLoading;
}

/** 按呼号查 DXCC 实体：去掉 /P 之类的后缀，最长前缀匹配（cty 表已按前缀长度倒序）。 */
function lookupCall(call) {
    if (!ctyTable || !ctyTable.length) {
        return null;
    }
    const key = normalizeCall(call);
    if (!key) {
        return null;
    }
    if (ctyLookupCache.has(key)) {
        return ctyLookupCache.get(key);
    }
    let probe = key;
    if (key.includes('/')) {
        const parts = key.split('/').filter(Boolean);
        const withDigit = parts.filter((x) => /\d/.test(x));
        const pool = withDigit.length ? withDigit : parts;
        probe = pool.slice().sort((a, b) => b.length - a.length)[0] || key;
    }
    let hit = null;
    for (const entry of ctyTable) {
        if (probe.startsWith(entry.prefix)) {
            hit = entry;
            break;
        }
    }
    if (ctyLookupCache.size > 5000) {
        ctyLookupCache.clear();
    }
    ctyLookupCache.set(key, hit);
    return hit;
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
    log?.info?.('DX Spots: QSY', { khz });
}

// ───────────────────────── 抓取与解析 ─────────────────────────

async function fetchText(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(url, {
            signal: controller.signal,
            headers: { 'User-Agent': 'TX-5DR-DX-Spots/1.0' },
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

/** HamQTH CSV：spotter^kHz^dx^comment^HHMM YYYY-MM-DD^L^E^continent^band^country^adif */
function parseHamQthTime(value) {
    const m = /^(\d{1,2})(\d{2})\s+(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim());
    if (!m) {
        return Date.now();
    }
    const ms = Date.UTC(Number(m[3]), Number(m[4]) - 1, Number(m[5]), Number(m[1]), Number(m[2]));
    return Number.isFinite(ms) ? ms : Date.now();
}

function parseHamQth(text) {
    const out = [];
    for (const raw of String(text ?? '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) {
            continue;
        }
        const cols = line.split('^');
        if (cols.length < 9) {
            continue;
        }
        const khz = Number.parseFloat(cols[1]);
        if (!Number.isFinite(khz) || khz <= 0) {
            continue;
        }
        const call = String(cols[2] ?? '').trim().toUpperCase();
        if (!call) {
            continue;
        }
        const band = bandFromKhz(khz) || normalizeBand(cols[8]);
        if (!band) {
            continue;
        }
        const comment = String(cols[3] ?? '').trim();
        out.push({
            call,
            khz,
            band,
            comment,
            spotter: String(cols[0] ?? '').trim().toUpperCase(),
            continent: String(cols[7] ?? '').trim(),
            country: String(cols[9] ?? '').trim(),
            adif: String(cols[10] ?? '').trim(),
            time: parseHamQthTime(cols[4]),
            source: 'hamqth',
            mode: inferMode(comment, khz, band),
        });
    }
    return out;
}

function parseUtcTime(value) {
    const s = String(value ?? '').trim();
    if (!s) {
        return Date.now();
    }
    // DX Summit 的 "2026-12-23T05:34:55" 是 UTC，但没带 Z；不带时区时 Date.parse 会按本地时间算。
    const iso = /T\d{2}:\d{2}(?::\d{2})?$/.test(s) ? `${s}Z` : s;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : Date.now();
}

/** DX Summit JSON：[{ dx_call, de_call, frequency(kHz), info, time, dx_country, ... }] */
function parseDxSummit(payload) {
    const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.spots) ? payload.spots : []);
    const out = [];
    for (const item of list) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const call = String(item.dx_call ?? item.call ?? '').trim().toUpperCase();
        const khz = Number(item.frequency ?? item.freq ?? NaN);
        if (!call || !Number.isFinite(khz) || khz <= 0) {
            continue;
        }
        const band = bandFromKhz(khz);
        if (!band) {
            continue;
        }
        const comment = String(item.info ?? '').trim();
        out.push({
            call,
            khz,
            band,
            comment,
            spotter: String(item.de_call ?? '').trim().toUpperCase(),
            country: String(item.dx_country ?? '').trim(),
            time: parseUtcTime(item.time),
            source: 'dxsummit',
            mode: inferMode(comment, khz, band),
        });
    }
    return out;
}

function upsertSpots(list) {
    let changed = false;
    for (const spot of list) {
        if (!spot.call || !spot.band) {
            continue;
        }
        const key = `${spot.call}|${spot.band}`;
        const prev = spotMap.get(key);
        if (!prev) {
            spotMap.set(key, spot);
            changed = true;
            continue;
        }
        if ((spot.time || 0) >= (prev.time || 0)) {
            const merged = { ...prev, ...spot };
            merged.comment = spot.comment || prev.comment || '';
            merged.country = spot.country || prev.country || '';
            merged.continent = spot.continent || prev.continent || '';
            merged.adif = spot.adif || prev.adif || '';
            spotMap.set(key, merged);
            changed = true;
        }
        else if (!prev.comment && spot.comment) {
            spotMap.set(key, { ...prev, comment: spot.comment });
            changed = true;
        }
    }
    if (changed) {
        spotsVersion += 1;
    }
}

function pruneSpots(now = Date.now()) {
    const ttlMs = Math.max(5, settings.spotTtlMinutes) * 60 * 1000;
    for (const [key, spot] of spotMap) {
        if (now - (spot.time || now) > ttlMs) {
            spotMap.delete(key);
        }
    }
}

/** 每个波段按时间倒序取前 maxSpots 条，再按 BAND_ORDER 排好。 */
function currentSpots() {
    const byBand = new Map();
    for (const spot of spotMap.values()) {
        const arr = byBand.get(spot.band);
        if (arr) {
            arr.push(spot);
        }
        else {
            byBand.set(spot.band, [spot]);
        }
    }
    const out = [];
    for (const band of BAND_ORDER) {
        const arr = byBand.get(band);
        if (!arr) {
            continue;
        }
        arr.sort((a, b) => (b.time || 0) - (a.time || 0));
        out.push(...arr.slice(0, Math.max(10, settings.maxSpots)));
    }
    return out;
}

async function refreshSpots() {
    if (refreshInFlight) {
        return refreshInFlight;
    }
    refreshInFlight = (async () => {
        const jobs = [];
        const errors = [];
        const mark = (id, ok, error) => {
            sourceStatus[id] = { ok, error: error ? String(error) : '' };
        };
        if (settings.hamqthEnabled && settings.spotUrl) {
            jobs.push(fetchText(settings.spotUrl)
                .then((text) => { upsertSpots(parseHamQth(text)); mark('hamqth', true); })
                .catch((error) => { const msg = errText(error); mark('hamqth', false, msg); errors.push(`HamQTH: ${msg}`); }));
        }
        if (settings.dxsummitEnabled && settings.dxsummitUrl) {
            jobs.push(fetchText(settings.dxsummitUrl)
                .then((text) => { upsertSpots(parseDxSummit(JSON.parse(text))); mark('dxsummit', true); })
                .catch((error) => { const msg = errText(error); mark('dxsummit', false, msg); errors.push(`DXSummit: ${msg}`); }));
        }
        await Promise.all(jobs);
        pruneSpots();
        lastRefreshAt = Date.now();
        lastError = errors.length ? errors.join('; ') : null;
        if (errors.length) {
            log?.warn?.('DX Spots: refresh error', { error: lastError });
        }
    })().finally(() => {
        refreshInFlight = null;
    });
    return refreshInFlight;
}

// ───────────────────────── Telnet：DX Cluster 与 RBN ─────────────────────────

/** DX de SPOTTER:  14025.0  CALL   comment   1234Z（spotter 可能带 skimmer 的 -# 尾巴） */
const CLUSTER_SPOT_RE = /^DX de\s+([A-Z0-9/#\-]+):\s+([\d.]+)\s+([A-Z0-9/]+)\s*(.*?)\s+(\d{4})Z\s*$/i;

function operatorCall() {
    try {
        const ops = ctxRef?.operator?.getOtherOperators?.() ?? [];
        for (const op of ops) {
            const cs = normalizeCall(op?.callsign);
            if (cs) {
                operatorCallCache = cs;
                return cs;
            }
        }
    }
    catch {
        // 在 onLoad / 定时钩子之外（socket 回调、setTimeout）ctx 已失效，用上次在有效调用里读到的呼号。
    }
    return operatorCallCache;
}

/**
 * 一路 Telnet spot 源（DX Cluster 或 RBN）。两路共用同一套实现：
 *   - 连上后等 banner 再发登录呼号，遇到 "login:" / "Please enter your call:" 也补发；
 *   - 看到 "Hello" 视为登录成功；cluster 再发 SET/DX，可选 SET/SKIMMER 收 RBN；
 *   - 解析 "DX de SPOTTER: 14025.0 CALL comment 1234Z"，并入同一个 spot 池；
 *   - 断开后 30 秒自动重连，90 秒无数据发换行保活。
 */
function createTelnetFeed(id) {
    const isCluster = id === 'cluster';
    const state = {
        socket: null,
        connected: false,
        loggedIn: false,
        buffer: '',
        reconnectTimer: null,
        stopping: false,
        count: 0,
        lastError: '',
    };
    const config = () => (isCluster
        ? { enabled: settings.clusterEnabled, host: settings.clusterHost, port: settings.clusterPort, skimmer: settings.clusterSkimmer }
        : { enabled: settings.rbnEnabled, host: settings.rbnHost, port: settings.rbnPort, skimmer: false });

    function loginName() {
        const custom = isCluster ? settings.clusterLogin : settings.rbnLogin;
        if (custom) {
            return custom;
        }
        const base = operatorCall();
        if (!base) {
            // 宿主的操作员还没加载出来：先不发呼号，稍后重试。
            return '';
        }
        if (isCluster) {
            // 每次随机一个 SSID：DXSpider 会保留旧会话，固定 SSID 重连会被拒绝。
            return `${base}-${10 + Math.floor(Math.random() * 80)}`;
        }
        return base;
    }

    function handleLine(line) {
        const m = CLUSTER_SPOT_RE.exec(line.trim());
        if (!m) {
            return;
        }
        const khz = Number.parseFloat(m[2]);
        const call = normalizeCall(m[3]);
        if (!Number.isFinite(khz) || khz <= 0 || !call) {
            return;
        }
        const band = bandFromKhz(khz);
        if (!band) {
            return;
        }
        const comment = (m[4] || '').trim().slice(0, 60);
        const hhmm = m[5];
        const now = new Date();
        let time = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), Number(hhmm.slice(0, 2)), Number(hhmm.slice(2)));
        if (time > now.getTime() + 5 * 60 * 1000) {
            time -= 24 * 60 * 60 * 1000;
        }
        state.count += 1;
        const mode = inferMode(comment, khz, band);
        if (state.count === 1) {
            log?.info?.(`DX Spots: ${id} first spot`, { call, khz, band, mode, spotter: m[1] });
        }
        upsertSpots([{
            call,
            khz: Math.round(khz * 100) / 100,
            band,
            comment,
            spotter: normalizeCall(m[1]),
            time,
            source: id,
            mode,
        }]);
    }

    function scheduleReconnect() {
        const c = config();
        if (state.stopping || !c.enabled || state.reconnectTimer) {
            return;
        }
        state.reconnectTimer = setTimeout(() => {
            state.reconnectTimer = null;
            connect();
        }, 30000);
    }

    function disconnect() {
        state.stopping = true;
        if (state.reconnectTimer) {
            clearTimeout(state.reconnectTimer);
            state.reconnectTimer = null;
        }
        if (state.socket) {
            try {
                state.socket.destroy();
            }
            catch {
                // ignore
            }
            state.socket = null;
        }
        state.connected = false;
        state.loggedIn = false;
        state.buffer = '';
    }

    function connect() {
        const c = config();
        if (!c.enabled) {
            return;
        }
        disconnect();
        state.stopping = false;
        state.buffer = '';
        state.lastError = '';
        let socket;
        try {
            socket = net.createConnection({ host: c.host, port: c.port });
        }
        catch (error) {
            state.lastError = errText(error);
            scheduleReconnect();
            return;
        }
        state.socket = socket;
        socket.setEncoding('utf8');
        socket.setTimeout(90000);

        socket.on('connect', () => {
            state.connected = true;
            state.loggedIn = false;
            log?.info?.(`DX Spots: ${id} connected`, { host: c.host, port: c.port });
            // 等 banner 出来再发呼号：连上瞬间写会被服务端丢掉。
            const sendLogin = () => {
                if (state.socket === socket && !state.loggedIn) {
                    const name = loginName();
                    if (name) {
                        socket.write(`${name}\r\n`);
                    }
                }
            };
            setTimeout(sendLogin, 700);
            setTimeout(sendLogin, 4000);
            setTimeout(sendLogin, 10000);
            setTimeout(sendLogin, 20000);
        });

        socket.on('data', (chunk) => {
            state.buffer += chunk;
            const lines = state.buffer.split(/\r?\n/);
            state.buffer = lines.pop() ?? '';
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) {
                    continue;
                }
                if (/^(login:|please enter your call:|call:)/i.test(trimmed) && !state.loggedIn) {
                    const name = loginName();
                    if (name) {
                        socket.write(`${name}\r\n`);
                    }
                }
                if (/hello\b/i.test(trimmed) && !state.loggedIn) {
                    state.loggedIn = true;
                    log?.info?.(`DX Spots: ${id} logged in`, { login: loginName() });
                    if (isCluster) {
                        setTimeout(() => {
                            if (state.socket === socket) {
                                socket.write('SET/DX\r\n');
                            }
                        }, 600);
                        if (c.skimmer) {
                            setTimeout(() => {
                                if (state.socket === socket) {
                                    socket.write('SET/SKIMMER\r\n');
                                }
                            }, 1400);
                        }
                    }
                }
                if (/login refused/i.test(trimmed)) {
                    state.lastError = 'login refused';
                    log?.warn?.(`DX Spots: ${id} login refused`, { line: trimmed.slice(0, 160) });
                }
                handleLine(trimmed);
            }
            if (state.buffer.length > 8192) {
                state.buffer = '';
            }
        });

        socket.on('timeout', () => {
            try {
                socket.write('\r\n');
            }
            catch {
                // ignore
            }
        });

        socket.on('error', (error) => {
            state.lastError = errText(error);
            log?.warn?.(`DX Spots: ${id} error`, { error: state.lastError });
        });

        socket.on('close', () => {
            state.connected = false;
            state.loggedIn = false;
            if (state.socket === socket) {
                state.socket = null;
            }
            if (!state.stopping) {
                if (!state.lastError) {
                    state.lastError = 'disconnected';
                }
                scheduleReconnect();
            }
        });
    }

    return { connect, disconnect, state };
}

const telnetFeeds = {
    cluster: createTelnetFeed('cluster'),
    rbn: createTelnetFeed('rbn'),
};

function startTelnetFeeds() {
    try {
        log?.info?.('DX Spots: telnet feeds starting', {
            operator: operatorCall() || '(none)',
            cluster: settings.clusterEnabled,
            rbn: settings.rbnEnabled,
        });
        if (settings.clusterEnabled) {
            telnetFeeds.cluster.connect();
        }
        if (settings.rbnEnabled) {
            telnetFeeds.rbn.connect();
        }
    }
    catch (error) {
        log?.warn?.('DX Spots: telnet start failed', { error: errText(error) });
    }
}

/**
 * 等宿主把操作员（呼号）加载出来再连 Telnet；最多等 2 分钟，之后仍用 N0CALL 兜底连上。
 * 轮询而不是固定延时：引擎启动耗时和配置有关。
 */
function scheduleTelnetStart() {
    if (telnetStartTimer) {
        clearInterval(telnetStartTimer);
    }
    let tries = 0;
    const tryStart = () => {
        tries += 1;
        if (operatorCall() || tries >= 24) {
            if (telnetStartTimer) {
                clearInterval(telnetStartTimer);
                telnetStartTimer = null;
            }
            startTelnetFeeds();
        }
    };
    telnetStartTimer = setInterval(tryStart, 5000);
    tryStart();
}

function stopTelnetFeeds() {
    telnetFeeds.cluster.disconnect();
    telnetFeeds.rbn.disconnect();
}

// ───────────────────────── 已通联判断 ─────────────────────────

async function loadWorked(force = false) {
    const now = Date.now();
    if (!force && workedCache.at && now - workedCache.at < WORKED_CACHE_MS) {
        return workedCache;
    }
    const any = new Set();
    const band = new Set();
    const dxcc = new Set();
    const dxccBand = new Set();
    const names = [];
    let qsoCount = 0;
    let operator = { callsign: '', grid: '' };
    try {
        const ops = ctxRef?.operator?.getOtherOperators?.() ?? [];
        for (const op of ops) {
            const cs = normalizeCall(op?.callsign);
            if (cs && !operator.callsign) {
                operator = { callsign: cs, grid: String(op?.grid ?? '').trim().toUpperCase() };
            }
        }
        const callsigns = [...new Set(ops.map((op) => normalizeCall(op?.callsign)).filter(Boolean))];
        names.push(...callsigns);
        for (const cs of callsigns) {
            try {
                const logbook = ctxRef?.logbook?.forCallsign?.(cs);
                if (!logbook) {
                    continue;
                }
                const snapshot = await logbook.readQsoSnapshot();
                const records = snapshot?.records ?? [];
                for (const qso of records) {
                    const call = normalizeCall(qso?.callsign);
                    const b = bandFromKhz((Number(qso?.frequency) || 0) / 1000);
                    qsoCount += 1;
                    if (!call) {
                        continue;
                    }
                    any.add(call);
                    if (b) {
                        band.add(`${call}|${b}`);
                    }
                    let entity = String(qso?.dxccEntity ?? '').trim().toUpperCase();
                    if (!entity) {
                        entity = String(lookupCall(call)?.country ?? '').trim().toUpperCase();
                    }
                    if (entity) {
                        dxcc.add(entity);
                        if (b) {
                            dxccBand.add(`${entity}|${b}`);
                        }
                    }
                }
            }
            catch (error) {
                log?.warn?.('DX Spots: logbook read failed', { callsign: cs, error: errText(error) });
            }
        }
    }
    catch (error) {
        log?.warn?.('DX Spots: cannot enumerate operators', { error: errText(error) });
    }
    workedCache = {
        at: now, any, band, dxcc, dxccBand, qsoCount, operator,
        stamp: `${any.size}:${band.size}:${dxcc.size}:${dxccBand.size}:${qsoCount}`,
        callsigns: names.join(','),
    };
    return workedCache;
}

async function buildState() {
    const worked = await loadWorked();
    try {
        await loadCty();
    }
    catch (error) {
        log?.warn?.('DX Spots: cty lookup unavailable', { error: errText(error) });
    }
    const spots = currentSpots().map((spot) => {
        const key = `${spot.call}|${spot.band}`;
        const hit = lookupCall(spot.call);
        const dxcc = String(hit?.country || spot.country || '').trim();
        const dxccKey = dxcc.toUpperCase();
        const dxccWorked = dxccKey ? worked.dxcc.has(dxccKey) : false;
        // DXCC 是否通联过：看全部记录（任意波段、任意呼号，同一实体都算）。
        const newDxcc = !!dxccKey && !dxccWorked;
        // 通联波段状态：以呼号为单位。
        const workedBand = worked.band.has(key);
        const workedAny = worked.any.has(spot.call);
        const newCall = !workedAny;
        // 新波段：这个呼号以前通联过（别的波段），但当前 spot 的波段没通联过。
        const newBand = workedAny && !workedBand;
        return {
            ...spot,
            dxcc,
            iso: countryIso(dxcc),
            newDxcc,
            newBand,
            newTarget: newDxcc || newBand,
            newCall,
            worked: workedAny,
            workedBand,
            // 通联状态只看当前 spot 的波段：本波段没通联就是未通联（别的波段通没通不影响）。
            status: workedBand ? 'worked' : 'unworked',
        };
    }).sort((a, b) => (b.time || 0) - (a.time || 0));
    const bandSet = new Set(spots.map((s) => s.band));
    const modeSet = new Set(spots.map((s) => s.mode || 'OTHER'));
    const sourceCounts = { hamqth: 0, dxsummit: 0, cluster: 0, rbn: 0 };
    for (const s of spots) {
        if (Object.prototype.hasOwnProperty.call(sourceCounts, s.source)) {
            sourceCounts[s.source] += 1;
        }
    }
    return {
        settings: {
            refreshSeconds: settings.refreshSeconds,
            maxSpots: settings.maxSpots,
            spotTtlMinutes: settings.spotTtlMinutes,
            hamqthEnabled: settings.hamqthEnabled,
            dxsummitEnabled: settings.dxsummitEnabled,
            clusterEnabled: settings.clusterEnabled,
            rbnEnabled: settings.rbnEnabled,
        },
        spots,
        bands: BAND_ORDER.filter((b) => bandSet.has(b)),
        modes: MODE_ORDER.filter((m) => modeSet.has(m)),
        totals: {
            total: spots.length,
            worked: spots.filter((s) => s.workedBand).length,
            unworked: spots.filter((s) => !s.workedBand).length,
            newCall: spots.filter((s) => s.newCall).length,
            newDxcc: spots.filter((s) => s.newDxcc).length,
            newBand: spots.filter((s) => s.newBand).length,
            newTarget: spots.filter((s) => s.newTarget).length,
        },
        dxccWorked: worked.dxcc.size,
        totalDxcc: TOTAL_DXCC,
        qsoCount: worked.qsoCount,
        operator: worked.operator,
        sources: [
            { id: 'hamqth', name: 'HamQTH', enabled: settings.hamqthEnabled, ok: sourceStatus.hamqth.ok, error: sourceStatus.hamqth.error },
            { id: 'dxsummit', name: 'DX Summit', enabled: settings.dxsummitEnabled, ok: sourceStatus.dxsummit.ok, error: sourceStatus.dxsummit.error },
            { id: 'cluster', name: 'DX Cluster', enabled: settings.clusterEnabled, ok: telnetFeeds.cluster.state.connected, error: telnetFeeds.cluster.state.lastError },
            { id: 'rbn', name: 'RBN', enabled: settings.rbnEnabled, ok: telnetFeeds.rbn.state.connected, error: telnetFeeds.rbn.state.lastError },
        ],
        sourceCounts,
        ctyReady: !!(ctyTable && ctyTable.length),
        operators: worked.callsigns,
        lastRefreshAt,
        lastError,
        spotVersion: spotsVersion,
        workedStamp: worked.stamp,
    };
}

// ───────────────────────── 面板 / 定义 ─────────────────────────

function panelDescriptor() {
    return [{
        id: 'dx-spots-panel',
        title: 'dxSpotsTitle',
        component: 'iframe',
        pageId: PAGE_ID,
        slot: 'main-right',
        width: 'full',
        icon: 'globe',
    }];
}

export default {
    apiVersion: 2,
    name: PLUGIN_NAME,
    version: VERSION,
    minPluginApiVersion: '2.6.0',
    type: 'utility',
    instanceScope: 'global',
    description: 'DX Spots panel on the main page: live HamQTH / DX Summit / Telnet DX cluster / RBN spots with band, mode and worked / unworked filters and click-to-QSY.',
    permissions: ['network', 'logbook:read'],
    panels: [],
    settings: {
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
        spotTtlMinutes: {
            type: 'number',
            default: DEFAULT_SETTINGS.spotTtlMinutes,
            label: 'spotTtlMinutes',
            description: 'spotTtlMinutesDescription',
            min: 5,
            max: 720,
            scope: 'global',
        },
        hamqthEnabled: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.hamqthEnabled,
            label: 'hamqthEnabled',
            description: 'hamqthEnabledDescription',
            scope: 'global',
        },
        spotUrl: {
            type: 'string',
            default: DEFAULT_SETTINGS.spotUrl,
            label: 'spotUrl',
            description: 'spotUrlDescription',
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
        clusterSkimmer: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.clusterSkimmer,
            label: 'clusterSkimmer',
            description: 'clusterSkimmerDescription',
            scope: 'global',
        },
        clusterLogin: {
            type: 'string',
            default: DEFAULT_SETTINGS.clusterLogin,
            label: 'clusterLogin',
            description: 'clusterLoginDescription',
            scope: 'global',
        },
        rbnEnabled: {
            type: 'boolean',
            default: DEFAULT_SETTINGS.rbnEnabled,
            label: 'rbnEnabled',
            description: 'rbnEnabledDescription',
            scope: 'global',
        },
        rbnHost: {
            type: 'string',
            default: DEFAULT_SETTINGS.rbnHost,
            label: 'rbnHost',
            description: 'rbnHostDescription',
            scope: 'global',
        },
        rbnPort: {
            type: 'number',
            default: DEFAULT_SETTINGS.rbnPort,
            label: 'rbnPort',
            description: 'rbnPortDescription',
            min: 1,
            max: 65535,
            scope: 'global',
        },
        rbnLogin: {
            type: 'string',
            default: DEFAULT_SETTINGS.rbnLogin,
            label: 'rbnLogin',
            description: 'rbnLoginDescription',
            scope: 'global',
        },
    },
    ui: {
        dir: 'ui',
        pages: [{
            id: PAGE_ID,
            title: 'dxSpotsTitle',
            entry: 'spots.html',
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
                log.warn('DX Spots: DigitalRadioEngine export not found; QSY will be disabled');
            }
        }
        catch (error) {
            log.warn('DX Spots: cannot load DigitalRadioEngine', { error: errText(error) });
        }

        try {
            ctx.ui.setPanelContributions(PANEL_GROUP, panelDescriptor());
            ctx.ui.registerPageHandler({
                async onMessage(_pageId, action, payload) {
                    operatorCall(); // ctx 有效：刷新缓存的操作员呼号（供 Telnet 登录用）
                    switch (action) {
                        case 'getState':
                            return buildState();
                        case 'refresh':
                            await refreshSpots();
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
            log.warn('DX Spots: UI registration failed', { error: errText(error) });
        }

        ctx.timers.set('spots', Math.max(15, settings.refreshSeconds) * 1000);
        void refreshSpots();
        // 等宿主把操作员（呼号）加载好再连 Telnet，否则登录呼号只能拿到 N0CALL。
        scheduleTelnetStart();
        log.info('DX Spots panel installed', { version: VERSION, ...settings });
    },

    hooks: {
        onTimer(timerId) {
            if (timerId === 'spots') {
                operatorCall(); // 定时钩子里 ctx 有效：刷新缓存的操作员呼号（供 Telnet 登录用）
                void refreshSpots();
            }
        },
        onConfigChange(_changes, ctx) {
            settings = readSettings(ctx.config);
            ctx.timers.set('spots', Math.max(15, settings.refreshSeconds) * 1000);
            pruneSpots();
            void refreshSpots();
            if (telnetStartTimer) {
                clearInterval(telnetStartTimer);
                telnetStartTimer = null;
            }
            stopTelnetFeeds();
            startTelnetFeeds();
            log?.info?.('DX Spots config updated', { ...settings });
        },
    },

    async onUnload(ctx) {
        try {
            ctx?.ui?.clearPanelContributions?.(PANEL_GROUP);
        }
        catch {
            // ignore
        }
        if (telnetStartTimer) {
            clearInterval(telnetStartTimer);
            telnetStartTimer = null;
        }
        stopTelnetFeeds();
        engine = null;
        spotMap.clear();
        log?.info?.('DX Spots panel unloaded');
    },
};

// ───────────────────────── 面板页面文案 ─────────────────────────

const LOCALES = {
    zh: {
        dxSpotsTitle: 'DX 报点',
        refresh: '刷新',
        refreshing: '刷新中…',
        chipNewDxcc: '未通 DXCC 候选',
        chipNewBand: '新波段',
        chipWorkedDxcc: '已通 DXCC',
        chipSpots: '报点',
        tabNewDxcc: '未通 DXCC',
        tabAll: '全部报点',
        onlyNew: '只看新目标',
        bandAll: '全部波段',
        modeAll: '全部模式',
        badgeNewDxcc: '新 DXCC',
        badgeNewBand: '新波段',
        badgeWorked: '已通联',
        badgeOtherBand: '其他波段',
        badgeUnworked: '未通联',
        badgeNewCall: '新呼号',
        logLine: '日志 {dxcc} DXCC / {qso} QSO',
        srcOk: '正常',
        srcFail: '失败',
        srcOff: '关闭',
        footLine: 'HamQTH {h} 条 · DX Summit {d} 条 · DX Cluster {c} 条 · RBN {r} 条 · 更新 {time} UTC',
        search: '搜索呼号 / 国家 / 备注',
        empty: '暂无 spot',
        count: '显示 {shown} / 共 {total} 条',
        updatedAt: '更新 {time} UTC',
        loading: '加载中…',
        qsyFail: '转频失败：{msg}',
        qsyOk: '已转到 {khz} kHz',
        qsyTip: '点击转到该频率',
        qrzLookup: '在 QRZ.com 查看 {call}',
        hamqthLookup: '在 HamQTH 查看 {call}',
    },
    en: {
        dxSpotsTitle: 'DX Spots',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        chipNewDxcc: 'New DXCC candidates',
        chipNewBand: 'New band',
        chipWorkedDxcc: 'DXCC worked',
        chipSpots: 'Spots',
        tabNewDxcc: 'New DXCC',
        tabAll: 'All spots',
        onlyNew: 'New targets only',
        bandAll: 'All bands',
        modeAll: 'All modes',
        badgeNewDxcc: 'New DXCC',
        badgeNewBand: 'New band',
        badgeWorked: 'Worked',
        badgeOtherBand: 'Other band',
        badgeUnworked: 'Unworked',
        badgeNewCall: 'New call',
        logLine: 'Log {dxcc} DXCC / {qso} QSO',
        srcOk: 'OK',
        srcFail: 'failed',
        srcOff: 'off',
        footLine: 'HamQTH {h} · DX Summit {d} · DX Cluster {c} · RBN {r} · updated {time} UTC',
        search: 'Search call / country / comment',
        empty: 'No spots',
        count: 'Showing {shown} / {total} spots',
        updatedAt: 'Updated {time} UTC',
        loading: 'Loading…',
        qsyFail: 'QSY failed: {msg}',
        qsyOk: 'QSY to {khz} kHz',
        qsyTip: 'Click to QSY',
        qrzLookup: 'Look up {call} on QRZ.com',
        hamqthLookup: 'Look up {call} on HamQTH',
    },
};

function loadLocales(locale) {
    return String(locale ?? '').toLowerCase().startsWith('zh') ? LOCALES.zh : LOCALES.en;
}
