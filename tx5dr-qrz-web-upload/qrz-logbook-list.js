/**
 * QRZ.com 日志簿列表读取（网页 AJAX 接口 getlist） + 本地 QSO 对账去重。
 *
 * 思路：QRZ 的日志簿页面（/logbook）自带一个 AJAX 列表接口：
 *   GET https://logbook.qrz.com/logbook?op=getlist&qhash=..&bookid=..&...&rpp=200&page=N
 * 返回 JSON { list: "<table>…<tr class='lrow' data-rownum=..>…", logcount, counts, qnav, ... }
 * 每行带 date/time/call/freq/mode/grid 以及确认状态（td_status：C=已确认 / N=未确认，
 * span 的 title 里带确认来源与日期：LoTW 确认 / QRZ 用户互确认）。用它把整本 QRZ 日志簿拉下来，与本地 QSO 按
 * 「呼号 + UTC 时间（分钟级）+ 频率 + 模式」匹配：匹配上的记录标记 qrzQslSent=Y（去重核对），
 * 其中 QRZ 已确认（Confirmed）的记录再标记 qrzQslReceived=Y 并写入确认日期（确认状态同步）。
 *
 * 纯字符串解析、零依赖；只用传入的 QrzWebClient，走同一套 cookie 会话。
 */

const LB_URL = "https://logbook.qrz.com/logbook";
const AJAX_HEADERS = {
  Accept: "application/json, text/javascript, */*; q=0.01",
  "X-Requested-With": "XMLHttpRequest",
  Referer: LB_URL,
};

function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/g, "&")
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&quot;|&#0*34;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

/** 解析 getlist 返回的 list HTML 片段 → 行对象数组。 */
export function parseLogbookRows(html) {
  const rows = [];
  if (!html) return rows;
  const trRe = /<tr\b[^>]*class=["'][^"']*\blrow\b[^"']*["'][^>]*>/gi;
  let m;
  while ((m = trRe.exec(html))) {
    const start = m.index;
    const end = html.indexOf("</tr>", start);
    const chunk = html.slice(start, end < 0 ? undefined : end);
    const head = m[0];
    const id = (head.match(/data-rownum=["'](\d+)["']/) || [])[1] || "";
    const pos = (head.match(/data-pos=["'](\d+)["']/) || [])[1] || "";
    const pick = (cls) => {
      const mm = chunk.match(new RegExp(cls + "[^>]*?title=['\"]([^'\"]*)['\"]"));
      return mm ? decodeEntities(mm[1]).trim() : "";
    };
    const datetime = pick("td_date");
    const call = pick("td_call2").toUpperCase();
    const freqMHz = parseFloat(pick("td_freq2"));
    const mode = pick("td_mode2").toUpperCase();
    const grid = pick("td_grid2");
    if (!id || !datetime || !call) continue;
    // 确认状态列：<td class='td_status ' title='C'><span class="status-icon … [lotwConf]" data-status="C" title="
    // Confirmed by LoTW on 2026-12-18"></span></td>；QRZ 用户互确认的 title 为 "Confirmed on 2026-12-18 15:48:04"；
    // 未确认为 data-status="N" 且 title="Unconfirmed by …"。
    const statusCell = (chunk.match(/<td[^>]*class=['"][^'"]*\btd_status\b[^'"]*['"][^>]*>[\s\S]*?<\/td>/i) || [""])[0];
    const statusRaw = ((statusCell.match(/data-status=["']([^"']+)["']/i) || [])[1] || (statusCell.match(/\btd_status\b[^>]*\btitle=['"]([^'"]*)['"]/i) || [])[1] || "").trim().toUpperCase();
    const status = statusRaw.slice(0, 1);
    const confirmed = status === "C" || status === "Y";
    const confirmTitle = decodeEntities((statusCell.match(/<span[^>]*\btitle=["']([^"']*)["']/i) || [])[1] || "").trim();
    const confirmBy = confirmed ? (/by\s+lotw/i.test(confirmTitle) ? "lotw" : "qrz") : "";
    const dm = confirmed ? /(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(confirmTitle) : null;
    const confirmDateMs = dm ? Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(dm[4] || 0), Number(dm[5] || 0), Number(dm[6] || 0)) : null;
    rows.push({
      id, pos: pos === "" ? null : Number(pos), datetime, call,
      freqMHz: Number.isFinite(freqMHz) ? freqMHz : NaN, mode, grid,
      status, confirmed, confirmBy, confirmTitle, confirmDateMs,
    });
  }
  return rows;
}

/** "YYYY-MM-DD HH:MM:SS" (UTC) → 毫秒时间戳 */
export function qrzDateTimeToMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || ""));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || "0"));
}

/**
 * 用已登录的 QrzWebClient 拉取整本日志簿的列表行。
 * @param {import("./qrz-web-client.js").QrzWebClient} client
 * @param {{ rpp?: number, maxPages?: number, onProgress?: (loaded: number, total: number) => void }} [opts]
 * @returns {Promise<{ rows: Array, total: number, bookId: string, qhash: string, counts: object|null }>}
 */
export async function fetchQrzLogbookRows(client, { rpp = 200, maxPages = 100, onProgress } = {}) {
  const first = await client.request(LB_URL, { headers: { Accept: "text/html,application/xhtml+xml" } });
  const html = await first.res.text();
  const qhash = (html.match(/name=["']qhash["']\s+value=["']([^"']+)["']/) || [])[1] || "";
  const bookId = (html.match(/name=["']bookid["']\s+value=["'](\d+)["']/) || [])[1] || "";
  const totalGuess = Number((html.match(/id=["']logcount["'][^>]*value=["'](\d+)["']/) || [])[1] || 0);
  const ordertype = /<option value="([^"]+)"[^>]*selected/.exec((/<select[^>]*id="ordertype"[\s\S]*?<\/select>/.exec(html) || [""])[0])?.[1] || "date";
  // 页面里当前的行数偏好（隐藏 input name="rpp"），对账结束后复原，避免改动用户的显示设置
  const prevRpp = (html.match(/<input[^>]*name=["']rpp["'][^>]*value=["'](\d+)["']/) || [])[1] || "25";
  if (!qhash || !bookId) throw new Error("无法从 QRZ 日志簿页面解析 qhash/bookid（可能页面结构变化或会话已失效）");

  const all = [];
  let total = totalGuess;
  let counts = null;
  const setRpp = async (value) => {
    // QRZ 的行数偏好要经 https://logbook.qrz.com/ 的 op=getlist&set=rpp 才能生效；同时返回第 1 页
    const p = new URLSearchParams({
      rpp: String(value),
      set: "rpp",
      op: "getlist",
      ordertype,
      search: "",
      sbook: "0",
      bid: bookId,
      vid: "0",
    });
    const { res, status } = await client.request(`https://logbook.qrz.com/?${p.toString()}`, { headers: AJAX_HEADERS });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!data || typeof data.list !== "string") throw new Error(`QRZ 日志簿列表接口返回异常（HTTP ${status}）`);
    return data;
  };

  try {
    const firstData = await setRpp(rpp);
    if (firstData && firstData.counts && typeof firstData.counts === "object") counts = firstData.counts;
    const firstRows = parseLogbookRows(firstData.list);
    all.push(...firstRows);
    const lc0 = Number(firstData.logcount);
    if (Number.isFinite(lc0) && lc0 > 0) total = lc0;
    if (typeof onProgress === "function") {
      try {
        onProgress(all.length, total || all.length);
      } catch {
        /* ignore */
      }
    }
    for (let page = 2; page <= maxPages && all.length < (total || 1); page += 1) {
      const params = new URLSearchParams({
        qhash,
        page: String(page),
        ipage: String(page),
        dir: "page",
        rpp: String(rpp),
        op: "getlist",
        ordertype,
        search: "",
        sbook: "0",
        bid: bookId,
        vid: "0",
      });
      const { res, status } = await client.request(`${LB_URL}?${params.toString()}`, { headers: AJAX_HEADERS });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (!data || typeof data.list !== "string") {
        throw new Error(`QRZ 日志簿列表接口返回异常（HTTP ${status}，第 ${page} 页）`);
      }
      const rows = parseLogbookRows(data.list);
      if (rows.length === 0) break;
      all.push(...rows);
      if (typeof onProgress === "function") {
        try {
          onProgress(all.length, total || all.length);
        } catch {
          /* ignore */
        }
      }
    }
  } finally {
    try {
      await setRpp(Number(prevRpp) || 25);
    } catch {
      /* 复原行数偏好失败不影响对账结果 */
    }
  }
  return { rows: all, total: total || all.length, bookId, qhash, counts };
}

/** 本地 QSO 的有效模式：TX-5DR 把语音记成 SSB(+USB/LSB)，FT4 记成 MFSK(+FT4)。 */
function effectiveLocalMode(qso) {
  const base = String(qso.mode || "").toUpperCase();
  const sub = String(qso.submode || "").toUpperCase();
  if (sub && (base === "MFSK" || base === "SSB")) return sub;
  return base;
}

/** 归入同一“模式族”：SSB/USB/LSB/PHONE 同一族；FT4 与 MFSK+FT4 同一族；FM/NFM 同一族。 */
function modeGroup(mode) {
  const m = String(mode || "").toUpperCase();
  if (m === "SSB" || m === "USB" || m === "LSB" || m === "PHONE") return "PHONE";
  if (m === "MFSK" || m === "FT4") return "FT4";
  if (m === "FM" || m === "NFM") return "FM";
  return m;
}

function modeCompatible(qso, qrzMode) {
  const a = effectiveLocalMode(qso);
  const b = String(qrzMode || "").toUpperCase();
  if (!a || !b) return true;
  return modeGroup(a) === modeGroup(b);
}

function freqClose(localHz, qrzMHz, tolMHz = 0.02) {
  if (!Number.isFinite(localHz) || !Number.isFinite(qrzMHz)) return true;
  const diff = Math.abs(localHz / 1e6 - qrzMHz);
  return diff <= tolMHz;
}

/**
 * 本地 QSO（qrzQslSent !== "Y"）与 QRZ 日志簿行匹配。
 * 时间规则：QRZ 列表只到分钟；把该分钟视为 [rowMs, rowMs+60000)，本地 startTime 落在其中（±小容差）即视为同一 QSO；
 * 再用频率（±20 kHz）和模式做约束/裁决。
 *
 * @returns {{ matched: Array<{qsoId:string, row:object, diffSec:number, pass:string}>, duplicates: Array<{qsoId:string, row:object, diffSec:number}>, unmatched: Array<object> }}
 */
export function planQrzReconcile(localRecords, qrzRows) {
  const byCall = new Map();
  for (const row of qrzRows || []) {
    const k = String(row.call || "").toUpperCase();
    if (!byCall.has(k)) byCall.set(k, []);
    byCall.get(k).push({ row, used: false, ms: qrzDateTimeToMs(row.datetime) });
  }
  const pending = (localRecords || []).filter((q) => q && q.qrzQslSent !== "Y" && q.startTime);
  const taken = [];
  const matched = [];
  const duplicates = [];
  const tryMatch = (qso, rowObj, diffSec, pass) => {
    if (rowObj.used) return false;
    const okFreq = freqClose(qso.frequency, rowObj.row.freqMHz);
    const okMode = modeCompatible(qso, rowObj.row.mode);
    if (!okFreq) return false;
    if (!okMode) return false;
    rowObj.used = true;
    matched.push({ qsoId: qso.id, row: rowObj.row, diffSec, pass });
    taken.push(qso.id);
    return true;
  };

  const left = [];
  // 第一遍：呼号 + 同一分钟（本地 startTime 落在 QRZ 分钟显示所代表的 60s 窗口 + 前后 5s 容差）
  for (const qso of pending) {
    const list = byCall.get(String(qso.callsign || "").toUpperCase()) || [];
    let hit = false;
    for (const item of list) {
      if (item.used) continue;
      const d = Math.floor(qso.startTime / 1000) * 1000 - item.ms;
      if (d >= -5000 && d < 65000) {
        if (tryMatch(qso, item, d / 1000, "minute")) {
          hit = true;
          break;
        }
      }
    }
    if (!hit) left.push(qso);
  }

  // 第二遍：放宽到 ±2 分钟（仍要求频率+模式兼容），处理跨分钟或秒数取整差异
  const stillLeft = [];
  for (const qso of left) {
    const list = byCall.get(String(qso.callsign || "").toUpperCase()) || [];
    let hit = false;
    let best = null;
    for (const item of list) {
      if (item.used) continue;
      const d = qso.startTime - item.ms;
      if (d >= -5000 && d < 185000) {
        if (best === null || Math.abs(d) < Math.abs(best.d)) best = { item, d };
      }
    }
    if (best && tryMatch(qso, best.item, best.d / 1000, "window")) hit = true;
    if (!hit) stillLeft.push(qso);
  }

  // 重复匹配检测：同一呼号、同一分钟附近在本地有多条、QRZ 只有一条的部分（仅提示）
  return { matched, duplicates, unmatched: stillLeft, pendingCount: pending.length };
}

/**
 * 「同步 QRZ 确认状态」：把 QRZ 日志簿里已确认（status C/Y，含 LoTW 确认）的行与本地全部 QSO 匹配，
 * 命中且本地尚未确认的 → qrzQslReceived="Y"；确认日期不同的 → qrzQslReceivedDate=确认时间戳（毫秒）。
 * 匹配规则与 planQrzReconcile 相同（呼号 + 分钟窗口 + 频率 ±20 kHz + 模式族兼容，1:1 占用）。
 *
 * @returns {{ confirmedRows: number, matched: number, updates: Array<{ qsoId: string, updates: object }>, localCount: number }}
 */
export function planQrzConfirmSync(localRecords, qrzRows) {
  const byCall = new Map();
  let confirmedRows = 0;
  for (const row of qrzRows || []) {
    if (!row || row.confirmed !== true) continue;
    confirmedRows += 1;
    const k = String(row.call || "").toUpperCase();
    if (!byCall.has(k)) byCall.set(k, []);
    byCall.get(k).push({ row, used: false, ms: qrzDateTimeToMs(row.datetime) });
  }
  const records = (localRecords || []).filter((q) => q && q.startTime && String(q.callsign || "").trim());
  const matched = [];
  const updates = [];
  const decide = (qso, rowObj, pass) => {
    if (rowObj.used) return false;
    if (!freqClose(qso.frequency, rowObj.row.freqMHz)) return false;
    if (!modeCompatible(qso, rowObj.row.mode)) return false;
    rowObj.used = true;
    matched.push({ qsoId: qso.id, row: rowObj.row, pass });
    const u = {};
    if (qso.qrzQslReceived !== "Y") u.qrzQslReceived = "Y";
    const cd = rowObj.row.confirmDateMs;
    if (Number.isFinite(cd) && qso.qrzQslReceivedDate !== cd) u.qrzQslReceivedDate = cd;
    if (Object.keys(u).length > 0) updates.push({ qsoId: qso.id, updates: u });
    return true;
  };

  const left = [];
  for (const qso of records) {
    const list = byCall.get(String(qso.callsign || "").toUpperCase()) || [];
    let hit = false;
    for (const item of list) {
      if (item.used) continue;
      const d = Math.floor(qso.startTime / 1000) * 1000 - item.ms;
      if (d >= -5000 && d < 65000) {
        if (decide(qso, item, "minute")) {
          hit = true;
          break;
        }
      }
    }
    if (!hit) left.push(qso);
  }
  for (const qso of left) {
    const list = byCall.get(String(qso.callsign || "").toUpperCase()) || [];
    let best = null;
    for (const item of list) {
      if (item.used) continue;
      const d = qso.startTime - item.ms;
      if (d >= -5000 && d < 185000) {
        if (best === null || Math.abs(d) < Math.abs(best.d)) best = { item, d };
      }
    }
    if (best) decide(qso, best.item, "window");
  }
  return { confirmedRows, matched: matched.length, updates, localCount: records.length };
}

/** 从 ADIF 文本粗略解析（仅用于离线核对/调试，不用于插件运行路径）。 */
export function parseAdifForAnalysis(text) {
  const recs = [];
  const parts = String(text).split(/<eor>/i);
  for (const part of parts) {
    if (!/<call:/i.test(part)) continue;
    const get = (name) => {
      const m = new RegExp(`<${name}:[0-9]+(?::[A-Z])?>([^<]*)`, "i").exec(part);
      return m ? m[1].trim() : "";
    };
    const date = get("QSO_DATE");
    const time = get("TIME_ON").padEnd(6, "0");
    const startTime = Date.UTC(+date.slice(0, 4), +date.slice(4, 6) - 1, +date.slice(6, 8), +time.slice(0, 2), +time.slice(2, 4), +time.slice(4, 6));
    recs.push({
      id: `adif-${recs.length}`,
      callsign: get("CALL").toUpperCase(),
      startTime,
      frequency: Number(get("FREQ")) * 1e6,
      mode: get("MODE").toUpperCase(),
      submode: get("SUBMODE").toUpperCase(),
      qrzQslSent: get("APP_TX5DR_QRZ_QSL_SENT").toUpperCase() || "N",
      qrzQslSentDate: get("APP_TX5DR_QRZ_QSLSDATE"),
      qrzQslReceived: get("APP_TX5DR_QRZ_QSL_RCVD").toUpperCase() || "N",
      qrzQslReceivedDate: get("APP_TX5DR_QRZ_QSLRDATE"),
    });
  }
  return recs;
}
