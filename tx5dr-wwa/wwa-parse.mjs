/**
 * TX-5DR · WWA 面板：hamaward.cloud 页面解析（纯函数，无依赖）。
 *
 * 支持：
 *   - 活动页 OnAir 列表（`award_log_online_user_callsign_container` 块）
 *   - 活动页 DX Cluster spots 表（`cluster-resp-table-row` 行）
 *   - 我的成绩页（`hamaward.cloud/aw<code>?...&score=1&callsign=...`）的总分摘要
 */

/** HF 波段（kHz）。WWA 2027 规则写的是 80–10m 五个波段，但页面/其它届次会出现其他 HF 波段，这里一并识别。 */
export const WWA_BANDS = [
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
];
export const WWA_BAND_ORDER = WWA_BANDS.map((b) => b.band);
export const WWA_MODES = ['CW', 'SSB', 'FT8', 'FT4', 'FT2', 'RTTY', 'PSK', 'OTHER'];
export const DIGI_MODES = ['FT8', 'FT4', 'FT2', 'RTTY', 'PSK'];

export function decodeEntities(text) {
    let s = String(text ?? '');
    s = s.replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
    s = s.replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
    const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', deg: '°' };
    s = s.replace(/&([a-z]+);/gi, (m, name) => (Object.prototype.hasOwnProperty.call(map, name.toLowerCase()) ? map[name.toLowerCase()] : m));
    return s;
}

export function stripHtml(html) {
    let s = String(html ?? '');
    s = s.replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
    s = s.replace(/<style\b[\s\S]*?<\/style>/gi, ' ');
    s = s.replace(/<br\s*\/?>/gi, ' ');
    s = s.replace(/<[^>]+>/g, ' ');
    s = decodeEntities(s);
    return s.replace(/\s+/g, ' ').trim();
}

export function bandFromKhz(khz) {
    if (!Number.isFinite(khz) || khz <= 0) {
        return '';
    }
    for (const b of WWA_BANDS) {
        if (khz >= b.low && khz <= b.high) {
            return b.band;
        }
    }
    return '';
}

/** 把 WWA 页面的模式写法（FT8 / SSB / CW / FT4 / DIGI …）规范成内部模式名。 */
export function normalizeModeWord(word) {
    const w = String(word ?? '').trim().toUpperCase().replace(/[\s_-]+/g, '');
    if (!w) {
        return '';
    }
    if (w === 'FT8' || w === 'FT4' || w === 'FT2') {
        return w;
    }
    if (w === 'RTTY' || w === 'RTTY45' || w === 'RTTY75') {
        return 'RTTY';
    }
    if (w.startsWith('PSK') || w === 'BPSK' || w === 'QPSK') {
        return 'PSK';
    }
    if (w === 'CW') {
        return 'CW';
    }
    if (w === 'SSB' || w === 'USB' || w === 'LSB' || w === 'PHONE') {
        return 'SSB';
    }
    if (w === 'DIGI' || w === 'DIGITAL') {
        return 'DIGI';
    }
    return w;
}

/** 从自由文本（spot 备注）里认模式。 */
export function modeFromText(text) {
    const s = String(text ?? '');
    if (!s) {
        return '';
    }
    const rules = [
        [/\bFT8\b/i, 'FT8'], [/\bFT4\b/i, 'FT4'], [/\bFT2\b/i, 'FT2'], [/\bJS8\b/i, 'JS8'],
        [/\bJT65\b/i, 'JT65'], [/\bJT9\b/i, 'JT9'], [/\bMSK144\b/i, 'MSK144'], [/\bWSPR\b/i, 'WSPR'],
        [/\bRTTY\b/i, 'RTTY'], [/\bPSK\s?(?:31|63|125)\b|\bBPSK\b|\bQPSK\b|\bPSK\b/i, 'PSK'],
        [/\bMFSK\b/i, 'MFSK'], [/\bOLIVIA\b/i, 'OLIVIA'], [/\bTHOR\b/i, 'THOR'], [/\bSSTV\b/i, 'SSTV'],
        [/\bCW\b/i, 'CW'], [/\bSSB\b|\bUSB\b|\bLSB\b|\bPHONE\b/i, 'SSB'],
        [/\bFM\b/i, 'FM'], [/\bAM\b/i, 'AM'], [/\bDMR\b/i, 'DMR'], [/\bC4FM\b/i, 'C4FM'],
    ];
    for (const [re, mode] of rules) {
        if (re.test(s)) {
            return mode;
        }
    }
    return '';
}

const FT8_DIALS = [1840, 3573, 5357, 7074, 10136, 14074, 18100, 21074, 24915, 28074, 50313];
const FT4_DIALS = [3575, 7047.5, 10140, 14080, 18104, 21140, 24919, 28180, 50318];
const CW_SEGMENTS = {
    '80M': [3500, 3580], '40M': [7000, 7040], '20M': [14000, 14070], '15M': [21000, 21070], '10M': [28000, 28070],
};
const RTTY_SEGMENTS = {
    '80M': [3580, 3620], '40M': [7040, 7060], '20M': [14080, 14100], '15M': [21080, 21120], '10M': [28080, 28120],
};

function near(khz, dial, tol) {
    return Math.abs(khz - dial) <= tol;
}

/** 备注文本认不出时按频率推断（FT4 / FT8 拨号 → CW 段 → RTTY 段 → 默认 SSB）。 */
export function inferMode(comment, khz, band) {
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
    return 'SSB';
}

/**
 * OnAir 列表。每个块：
 *   <div class='award_log_online_user_callsign_container'>…<a href='.../db/CALL'> CALL </a>…
 *   <div class='award_log_online_user_band'> 40 FT8 <span>(<a …>OP</a>)</span></div>
 * 返回去重后的 [{ call, band, mode, operator }]；活动未开始/页面为落地页时返回 []。
 */
export function parseOnAir(html) {
    const text = String(html ?? '');
    const blocks = text.split(/<div\s+class=['"]award_log_online_user_callsign_container['"][^>]*>/i);
    const out = [];
    const seen = new Set();
    for (let i = 1; i < blocks.length; i += 1) {
        const seg = blocks[i].slice(0, 1500);
        const mCall = /<a[^>]*href=['"]https?:\/\/www\.qrz\.com\/db\/([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/i.exec(seg);
        if (!mCall) {
            continue;
        }
        const call = (stripHtml(mCall[2]) || decodeURIComponent(mCall[1]) || '').toUpperCase().trim();
        const mBand = /award_log_online_user_band[^>]*>([\s\S]*?)<\/div>/i.exec(seg);
        const bandText = mBand ? stripHtml(mBand[1]) : '';
        const m = /^(\d{1,2})\s+([A-Za-z0-9]+)\b([\s\S]*)$/.exec(bandText);
        if (!call || !m) {
            continue;
        }
        const band = `${m[1]}M`;
        const mode = normalizeModeWord(m[2]);
        const opMatch = /\(([^()]+)\)\s*$/.exec(m[3] || '');
        const operator = opMatch ? opMatch[1].trim().toUpperCase() : '';
        const key = `${call}|${band}|${mode}|${operator}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        out.push({ call, band, mode, operator });
    }
    return out;
}

function parseSpotTime(text) {
    const m = /(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})\s*UTC/i.exec(String(text ?? ''));
    if (!m) {
        return 0;
    }
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * DX Cluster spots 表。每行 6 个 cell：spotter / DX call / 频率(kHz) / 时间 / 图标 / 备注。
 * 返回 [{ spotter, call, khz, band, mode, time, timeText, comment, sources }]（去重）。
 */
export function parseSpots(html) {
    const text = String(html ?? '');
    const rowRe = /<div\s+class=['"]cluster-resp-table-row[^'"]*['"][^>]*>/gi;
    const starts = [];
    let m;
    while ((m = rowRe.exec(text)) !== null) {
        starts.push(m.index);
        rowRe.lastIndex = m.index + m[0].length;
    }
    const out = [];
    const seen = new Set();
    for (let i = 0; i < starts.length; i += 1) {
        const end = Math.min(starts[i + 1] ?? text.length, starts[i] + 4000);
        const seg = text.slice(starts[i], end);
        const links = [...seg.matchAll(/<a[^>]*href=['"]https?:\/\/www\.qrz\.com\/db\/([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi)];
        const nobrs = [...seg.matchAll(/<nobr>([\s\S]*?)<\/nobr>/gi)]
            .map((x) => stripHtml(x[1]))
            .filter((s) => s !== '');
        let spotter = '';
        let call = '';
        if (links.length >= 1) {
            spotter = stripHtml(links[0][2]).toUpperCase();
        }
        if (links.length >= 2) {
            call = stripHtml(links[1][2]).toUpperCase();
        }
        if (!call) {
            // 有的页面/布局里 DX 呼号只出现在 <nobr> 中
            const idx = links.length >= 1 ? 1 : 0;
            call = (nobrs[idx] || '').toUpperCase();
        }
        if (!call) {
            continue;
        }
        let khz = 0;
        let timeText = '';
        let comment = '';
        for (let k = 0; k < nobrs.length; k += 1) {
            const s = nobrs[k];
            if (!khz && /^\d+(?:\.\d+)?$/.test(s)) {
                khz = Number(s);
                continue;
            }
            if (!timeText && /UTC$/i.test(s) && /\d{4}\//.test(s)) {
                timeText = s;
                continue;
            }
            if (k > 0 && s.toUpperCase() !== call && !/^\d+(?:\.\d+)?$/.test(s) && !/UTC$/i.test(s)) {
                comment = comment ? `${comment} ${s}` : s;
            }
        }
        if (!khz) {
            continue;
        }
        const band = bandFromKhz(khz);
        const mode = inferMode(comment, khz, band || '');
        const time = parseSpotTime(timeText);
        const titles = [...seg.matchAll(/title=['"]([^'"]+)['"]/gi)].map((x) => decodeEntities(x[1]));
        const sources = titles.filter((t) => /HamAward|DxFun|RBN|Cluster|Skimmer/i.test(t));
        const key = `${call}|${khz}|${timeText}|${comment}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        out.push({ spotter, call, khz, band, mode, time, timeText, comment, sources });
    }
    return out;
}

/** 页面标题 `<title>`。 */
export function parsePageTitle(html) {
    const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html ?? ''));
    return m ? stripHtml(m[1]) : '';
}

/** 是否是活动进行中的页面（含 OnAir / cluster 区块）；预落地页 / 404 返回 false。 */
export function pageLooksLive(html) {
    const s = String(html ?? '');
    return /OnAir stations|award_log_online_user_callsign_container|award_cluster_list_container|cluster-resp-table-body/i.test(s);
}

/**
 * 成绩页总分摘要。去标签后的文本形如：
 *   "263° of 32653 BG5ABC 353 Points 244 Qso 4 Modes 6 Bands"
 *   "1° of 173128 9A1AR 79799 Points 11427 Qso 112 S.E.S. 5 Modes 8 Bands"
 * 解析不到返回 null（例如活动未开始时的落地页）。
 */
export function parseScoreTotals(html) {
    const text = stripHtml(html);
    const m = /(\d+)\s*°\s*of\s*(\d+)\s+([A-Z0-9/-]+)\s+(\d+)\s*Points\s+(\d+)\s*Qso(?:\s+([\d.,]+)\s*S\.E\.S\.)?\s+(\d+)\s*Modes\s+(\d+)\s*Bands/i.exec(text);
    if (!m) {
        return null;
    }
    return {
        rank: Number(m[1]),
        total: Number(m[2]),
        callsign: m[3].toUpperCase(),
        points: Number(m[4]),
        qso: Number(m[5]),
        ses: m[6] === undefined ? null : Number(String(m[6]).replace(/,/g, '')),
        modes: Number(m[7]),
        bands: Number(m[8]),
    };
}

/** UTC 日期键 YYYY-MM-DD（"今日"以 UTC 为准，WWA 规则也是 UTC）。 */
export function utcDateKey(ms) {
    const n = Number(ms);
    const d = new Date(Number.isFinite(n) ? n : Date.now());
    return d.toISOString().slice(0, 10);
}
