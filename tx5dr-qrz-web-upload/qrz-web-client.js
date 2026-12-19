/**
 * QRZ.com 网页版（logbook.qrz.com）登录 + ADIF 上传客户端。
 *
 * 纯 fetch 实现（FormData / Blob / URLSearchParams / AbortSignal.timeout 均为 Node 22 内置），
 * 不依赖浏览器，也不使用 QRZ 的 XML/JSON API。
 *
 * 登录流程依据 QRZ 登录页的前端逻辑（2026-12 抓取）：
 *   1. GET  https://www.qrz.com/login  → 页面 JS 里有 loginTicket，以及隐藏字段 nojs / login_ref / target / flush
 *   2. POST https://www.qrz.com/login-handshake  (step=1: loginTicket + username)
 *   3. POST https://www.qrz.com/login-handshake  (step=2: + password) → twofactor=true 时下一步要 2fcode
 *   4. POST https://www.qrz.com/login  (隐藏字段 + username + password [+ 2fcode, trustdevice=yes])
 *   5. GET  https://logbook.qrz.com/logbook 验证已登录，并从页面取日志簿 ID（name="bookid"）
 *
 * 上传：POST https://logbook.qrz.com/adif  (multipart: upload_file / bid / sbook / op=upfile)
 *   响应 JSON：{ status: "ok", text: "..." } 或 { status: "error", msg: "..." }
 */

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const LOGIN_URL = "https://www.qrz.com/login";
const HANDSHAKE_URL = "https://www.qrz.com/login-handshake";
const LOGBOOK_URL = "https://logbook.qrz.com/logbook";
const ADIF_UPLOAD_URL = "https://logbook.qrz.com/adif";

export class QrzWebError extends Error {
  constructor(message, code = "qrz_web_error", extra = {}) {
    super(message);
    this.name = "QrzWebError";
    this.code = code;
    if (extra && typeof extra === "object") Object.assign(this, extra);
  }
}

function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent[0] === "#") {
      const code = ent[1].toLowerCase() === "x" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    const map = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
    return map[ent] ?? m;
  });
}

export function stripHtml(html) {
  const s = String(html ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  return decodeEntities(s).trim();
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(tag))) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

function wrapFetchError(err, stage) {
  if (err instanceof QrzWebError) return err;
  const name = err?.name;
  if (name === "TimeoutError" || name === "AbortError" || err?.code === "ABORT_ERR") {
    return new QrzWebError(`访问 QRZ.com 超时（${stage}）`, "qrz_timeout");
  }
  const detail = err?.cause?.message || err?.message || String(err);
  return new QrzWebError(`无法连接 QRZ.com（${stage}）：${detail}`, "qrz_network");
}

/* ------------------------------------------------------------------ */
/* Cookie jar                                                          */
/* ------------------------------------------------------------------ */

export class CookieJar {
  constructor(cookies = []) {
    this.map = new Map();
    if (Array.isArray(cookies)) {
      for (const c of cookies) {
        if (c && typeof c.name === "string" && c.name) {
          this.map.set(c.name, {
            name: c.name,
            value: String(c.value ?? ""),
            expires: Number.isFinite(c.expires) ? c.expires : 0,
          });
        }
      }
    }
  }

  get size() {
    return this.map.size;
  }

  /** 生成 Cookie 请求头；顺手清掉已过期的项。 */
  header() {
    const now = Date.now();
    const parts = [];
    for (const [name, c] of this.map) {
      if (c.expires && c.expires <= now) {
        this.map.delete(name);
        continue;
      }
      parts.push(`${c.name}=${c.value}`);
    }
    return parts.join("; ");
  }

  export() {
    return [...this.map.values()].map((c) => ({ ...c }));
  }

  clear() {
    this.map.clear();
  }

  applySetCookieLine(line) {
    if (!line || typeof line !== "string") return;
    const parts = line.split(";");
    const nv = parts.shift() ?? "";
    const eq = nv.indexOf("=");
    if (eq <= 0) return;
    const name = nv.slice(0, eq).trim();
    const value = nv.slice(eq + 1).trim();
    if (!name) return;

    let expires = 0;
    let expired = false;
    for (const attr of parts) {
      const i = attr.indexOf("=");
      const key = (i >= 0 ? attr.slice(0, i) : attr).trim().toLowerCase();
      const val = i >= 0 ? attr.slice(i + 1).trim() : "";
      if (key === "max-age") {
        const n = Number(val);
        if (Number.isFinite(n)) {
          expires = Date.now() + n * 1000;
          if (n <= 0) expired = true;
        }
      } else if (key === "expires") {
        const t = Date.parse(val);
        if (Number.isFinite(t)) {
          expires = t;
          if (t <= Date.now()) expired = true;
        }
      }
    }
    if (expired || value === "") {
      this.map.delete(name);
      return;
    }
    this.map.set(name, { name, value, expires });
  }

  applyResponse(res) {
    if (!res || !res.headers) return;
    let lines = [];
    try {
      if (typeof res.headers.getSetCookie === "function") lines = res.headers.getSetCookie();
    } catch {
      lines = [];
    }
    if (!lines || lines.length === 0) {
      const raw = res.headers.get("set-cookie");
      if (raw) lines = [raw];
    }
    for (const line of lines) this.applySetCookieLine(line);
  }
}

/* ------------------------------------------------------------------ */
/* Client                                                              */
/* ------------------------------------------------------------------ */

export class QrzWebClient {
  constructor({ fetchFn, jar = new CookieJar(), timeoutMs = 30000 } = {}) {
    if (typeof fetchFn !== "function") {
      throw new QrzWebError("缺少 fetch 能力（插件需要 network 权限）", "qrz_no_fetch");
    }
    this.fetchFn = fetchFn;
    this.jar = jar;
    this.timeoutMs = timeoutMs;
  }

  /**
   * 发一个请求（手动跟随重定向，逐步收集 Set-Cookie）。
   * @returns {Promise<{ res: Response, url: string, status: number }>}
   */
  async request(url, { method = "GET", headers = {}, body, follow = true, maxRedirects = 6, timeoutMs = this.timeoutMs } = {}) {
    let currentUrl = url;
    let currentMethod = method;
    let currentBody = body;
    const hopHeaders = { ...headers };
    let referer = null;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const h = { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", ...hopHeaders };
      if (referer) h.Referer = referer;
      const cookieHeader = this.jar.header();
      if (cookieHeader) h.Cookie = cookieHeader;

      let res;
      try {
        res = await this.fetchFn(currentUrl, {
          method: currentMethod,
          headers: h,
          body: currentBody,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw wrapFetchError(err, `${currentMethod} ${safePath(currentUrl)}`);
      }
      this.jar.applyResponse(res);
      const status = res.status;

      if (follow && status >= 300 && status < 400) {
        const loc = res.headers.get("location");
        if (loc) {
          let nextUrl;
          try {
            nextUrl = new URL(loc, currentUrl).toString();
          } catch {
            throw new QrzWebError("QRZ.com 返回了无效的跳转地址", "qrz_bad_redirect");
          }
          try {
            if (res.body && typeof res.body.cancel === "function") await res.body.cancel();
          } catch {
            /* ignore */
          }
          if (status === 303 || ((status === 301 || status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")) {
            currentMethod = "GET";
            currentBody = undefined;
            delete hopHeaders["Content-Type"];
            delete hopHeaders["content-type"];
          }
          referer = currentUrl;
          currentUrl = nextUrl;
          continue;
        }
      }
      return { res, url: currentUrl, status };
    }
    throw new QrzWebError("QRZ.com 重定向次数过多", "qrz_too_many_redirects");
  }

  /** 打开 QRZ 登录页，解析 loginTicket 与隐藏表单字段。 */
  async fetchLoginPage() {
    const { res, url } = await this.request(LOGIN_URL, {
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    const html = await res.text();
    if (res.status !== 200) {
      throw new QrzWebError(`打开 QRZ 登录页失败（HTTP ${res.status}）`, "qrz_login_page_failed");
    }
    const tm = /['"]loginTicket['"]\s*:\s*['"]([a-fA-F0-9]+)['"]/.exec(html);
    const hidden = {};
    const inputRe = /<input\b[^>]*>/gi;
    let m;
    while ((m = inputRe.exec(html))) {
      const a = parseAttrs(m[0]);
      if (a.name && a.type === "hidden" && a.value !== undefined && !(a.name in hidden)) {
        hidden[a.name] = a.value;
      }
    }
    return { html, url, ticket: tm ? tm[1] : "", hidden };
  }

  async handshake(ticket, username, password) {
    const post = async (fields) => {
      const { res } = await this.request(HANDSHAKE_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          Accept: "application/json, text/javascript, */*; q=0.01",
          Origin: "https://www.qrz.com",
          Referer: LOGIN_URL,
          "X-Requested-With": "XMLHttpRequest",
        },
        body: new URLSearchParams(fields).toString(),
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (!data || typeof data !== "object") {
        throw new QrzWebError(`QRZ 登录握手返回了无法解析的内容（HTTP ${res.status}）`, "qrz_handshake_failed");
      }
      return data;
    };

    const step1 = await post({ loginTicket: ticket, username, step: "1" });
    if (step1.error) {
      throw new QrzWebError(
        String(step1.message || "QRZ 账号不存在或用户名有误"),
        step1.errorType === "noUser" ? "qrz_user_not_found" : "qrz_handshake_failed",
      );
    }
    const step2 = await post({ loginTicket: ticket, username, password, step: "2" });
    if (step2.error) {
      throw new QrzWebError(
        String(step2.message || "QRZ 账号或密码不正确"),
        step2.errorType === "pwd" ? "qrz_auth_failed" : "qrz_handshake_failed",
      );
    }
    return {
      twofactor: step2.twofactor === true,
      info: typeof step2.twofactorInfo === "string" ? stripHtml(step2.twofactorInfo) : "",
      backupAvailable: Boolean(step2.twofactorBackup),
    };
  }

  /**
   * 完整登录流程。成功返回 fetchLogbookInfo() 的结果（authenticated=true, bookId 等）。
   * 若账号启用了两步验证而没提供 twofactorCode，会抛出 code=qrz_twofactor_required。
   */
  async login({ username, password, twofactorCode } = {}) {
    if (!username || !password) {
      throw new QrzWebError("缺少 QRZ 用户名或密码", "qrz_credentials_missing");
    }
    const page = await this.fetchLoginPage();
    let twoFactorRequired = false;
    let twoFactorInfo = "";
    if (page.ticket) {
      const hs = await this.handshake(page.ticket, username, password);
      twoFactorRequired = hs.twofactor;
      twoFactorInfo = hs.info || "";
    }
    if (twoFactorRequired && !twofactorCode) {
      throw new QrzWebError(
        "该 QRZ 账号开启了两步验证：请填写两步验证码（来自验证器 App 或邮箱）后再试。",
        "qrz_twofactor_required",
        { twofactor: true, twofactorInfo },
      );
    }

    const form = { ...page.hidden, username, password, login: "Login" };
    if (!("target" in form)) form.target = "/";
    if (!("flush" in form)) form.flush = "1";
    if (twofactorCode) {
      form["2fcode"] = String(twofactorCode).trim();
      form.trustdevice = "yes";
    }

    const { res } = await this.request(page.url || LOGIN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://www.qrz.com",
        Referer: LOGIN_URL,
        Accept: "text/html,application/xhtml+xml",
      },
      body: new URLSearchParams(form).toString(),
    });
    await res.text().catch(() => "");

    const info = await this.fetchLogbookInfo();
    if (!info.authenticated) {
      throw new QrzWebError(
        "QRZ 登录未成功：请检查用户名、密码（或两步验证码）是否正确。",
        "qrz_auth_failed",
      );
    }
    return info;
  }

  /** 打开 logbook.qrz.com/logbook：判断是否已登录，并尝试解析日志簿 ID。 */
  async fetchLogbookInfo() {
    const { res, url } = await this.request(LOGBOOK_URL, {
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    const html = await res.text();
    let path = "";
    try {
      path = new URL(url).pathname;
    } catch {
      path = "";
    }
    const isLoginPath = /^\/login(?:\/|$)/i.test(path);
    const hasLoginForm = /id=["']login-form["']/i.test(html);
    const authenticated = res.status === 200 && !isLoginPath && !hasLoginForm;

    let bookId = "";
    let account = "";
    if (authenticated) {
      let m;
      const inputRe = /<input\b[^>]*>/gi;
      while ((m = inputRe.exec(html))) {
        const a = parseAttrs(m[0]);
        if ((a.name === "bookid" || a.name === "bid") && /^\d+$/.test(a.value || "") && a.value !== "0") {
          bookId = a.value;
          break;
        }
      }
      if (!bookId) {
        const mm = /[?&;]bookid=(\d+)/i.exec(html) || /bookid["']?\s*[:=]\s*["']?(\d{2,})/i.exec(html);
        if (mm) bookId = mm[1];
      }
      const tm = /<title>([^<]*)<\/title>/i.exec(html);
      if (tm) account = stripHtml(tm[1]);
      if (!account) account = "QRZ.com Logbook";
    }
    return { authenticated, bookId, account, url, status: res.status };
  }

  /**
   * 把一段 ADIF 文本上传到 QRZ 日志簿（网页导入接口）。
   * 成功返回 { text }（QRZ 的导入结果文字，已去掉 HTML 标签）。
   */
  async uploadAdif({ bookId, adif, filename = "tx5dr-upload.adi", sbook = "0", timeoutMs = 180000 } = {}) {
    if (!bookId) throw new QrzWebError("缺少 QRZ 日志簿 ID（bookid）", "qrz_bookid_missing");
    const fd = new FormData();
    fd.append("upload_file", new Blob([adif], { type: "application/octet-stream" }), filename);
    fd.append("bid", String(bookId));
    fd.append("sbook", String(sbook));
    fd.append("op", "upfile");

    const { res } = await this.request(ADIF_UPLOAD_URL, {
      method: "POST",
      body: fd,
      follow: false,
      timeoutMs,
      headers: {
        Accept: "application/json, text/javascript, */*; q=0.01",
        Origin: "https://logbook.qrz.com",
        Referer: LOGBOOK_URL,
        "X-Requested-With": "XMLHttpRequest",
      },
    });

    if (res.status >= 300 && res.status < 400) {
      throw new QrzWebError("QRZ 登录会话已失效（上传时被重定向到登录页），请重新登录后再试。", "qrz_session_expired");
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      throw new QrzWebError("QRZ 拒绝了上传请求（HTTP " + res.status + "），登录会话可能已失效。", "qrz_session_expired");
    }
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!data || typeof data !== "object") {
      if (/login-form|login/i.test(text) && /qrz\.com/i.test(text) && text.length < 200000) {
        // 很可能是被重定向回登录页 HTML
        if (/id=["']login-form["']/i.test(text)) {
          throw new QrzWebError("QRZ 登录会话已失效，请重新登录后再试。", "qrz_session_expired");
        }
      }
      throw new QrzWebError(
        `QRZ 返回了无法解析的上传响应（HTTP ${res.status}）：${stripHtml(text).slice(0, 200) || "空响应"}`,
        "qrz_upload_bad_response",
      );
    }
    const status = String(data.status ?? "").toLowerCase();
    if (status !== "ok") {
      const msg = stripHtml(String(data.msg || data.message || data.text || "QRZ 拒绝了这次上传"));
      throw new QrzWebError(msg.slice(0, 500) || "QRZ 拒绝了这次上传", "qrz_upload_rejected", { responseText: msg });
    }
    return { text: stripHtml(String(data.text ?? "")) };
  }
}

function safePath(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return String(url);
  }
}
