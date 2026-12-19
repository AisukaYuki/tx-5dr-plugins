/**
 * TX-5DR · QRZ.com 网页上传（v2.0.0，仅上传）
 *
 * 用 QRZ 账号密码走 web 登录（https://www.qrz.com/login → https://logbook.qrz.com/logbook），
 * 把本地日志里尚未标记为已上传（qrzQslSent !== "Y"）的 QSO 以 ADIF 形式分批上传到 QRZ 日志簿；
 * 上传成功后把本地记录标记为已上传（qrzQslSent = "Y" + 日期）。
 *
 * 只上传：不下载 QRZ 日志、不读取/比对 QRZ 日志簿、不同步 QRZ 的确认状态（qrzQslReceived）。
 * 自动上传：每日定时 HH:MM（可留空）与“每隔 N 小时”两种方式，可同时启用。
 *
 * 兼容性：只依赖 Node.js (>=18) 标准能力（fetch / FormData / Blob / AbortSignal / fs / path / url）
 * 与宿主 @tx5dr/plugin-api（generateADIFFile、createSyncFailure、normalizeCallsign）；
 * 不含任何平台相关命令、原生模块或硬编码路径；宿主模块通过多候选目录探测（Linux / Windows / macOS）。
 */
import { QrzWebClient, CookieJar, QrzWebError } from "./qrz-web-client.js";

const PLUGIN_NAME = "tx5dr-qrz-web-upload";
const PROVIDER_ID = "qrz-web";
const PAGE_ID = "settings";
const CONFIG_PREFIX = "config:";
const SESSION_PREFIX = "session:";
const STATE_PREFIX = "state:";
const BATCH_SIZE = 200;
const SCHEDULER_POLL_MS = 20000;
const SCHEDULER_START_DELAY_MS = 12000;
/** 每批上传之间稍作停顿（毫秒），避免短时间内连续请求过快 */
const BATCH_PAUSE_MS = 600;

let activeSchedulerCancel = null;
let hostApi = null;
let hostApiPromise = null;

/* ------------------------------ 宿主 API 定位 ------------------------------ */

async function loadPluginApi() {
  if (hostApiPromise) return hostApiPromise;
  hostApiPromise = (async () => {
    const [fs, pathMod, urlMod] = await Promise.all([
      import("node:fs/promises"),
      import("node:path"),
      import("node:url"),
    ]);
    const path = pathMod.default ?? pathMod;
    const url = urlMod.default ?? urlMod;
    const roots = [];
    const push = (dir) => {
      if (dir && !roots.includes(dir)) roots.push(dir);
    };
    if (process.env.TX5DR_HOME) push(process.env.TX5DR_HOME);
    push("/usr/share/tx5dr");
    push("/opt/tx5dr");
    if (process.resourcesPath) {
      push(process.resourcesPath);
      push(path.join(process.resourcesPath, "app"));
      push(path.join(process.resourcesPath, "app.asar"));
      push(path.join(process.resourcesPath, "app.asar.unpacked"));
    }
    const selfDir = path.dirname(url.fileURLToPath(import.meta.url));
    for (const rel of ["..", "../..", "../../..", "../../../.."]) push(path.resolve(selfDir, rel));
    let dir = path.dirname(process.execPath);
    for (let i = 0; i < 5; i += 1) {
      push(dir);
      dir = path.dirname(dir);
    }
    if (process.argv[1]) {
      dir = path.dirname(process.argv[1]);
      for (let i = 0; i < 6; i += 1) {
        push(dir);
        dir = path.dirname(dir);
      }
    }
    dir = process.cwd();
    for (let i = 0; i < 5; i += 1) {
      push(dir);
      dir = path.dirname(dir);
    }
    const candidates = [];
    for (const root of roots) {
      candidates.push(path.join(root, "node_modules", "@tx5dr", "plugin-api", "dist", "index.js"));
      candidates.push(path.join(root, "packages", "plugin-api", "dist", "index.js"));
    }
    for (const file of candidates) {
      try {
        await fs.access(file);
        const mod = await import(url.pathToFileURL(file).href);
        return mod;
      } catch {
        /* 试下一个候选 */
      }
    }
    throw new Error("无法定位宿主的 @tx5dr/plugin-api 模块（已尝试 " + candidates.length + " 个路径）");
  })();
  try {
    hostApi = await hostApiPromise;
    return hostApi;
  } catch (err) {
    hostApiPromise = null;
    throw err;
  }
}

function normalizeCall(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (hostApi && typeof hostApi.normalizeCallsign === "function") return hostApi.normalizeCallsign(raw);
  return raw.toUpperCase();
}

function buildAdif(qsos) {
  if (!hostApi || typeof hostApi.generateADIFFile !== "function") {
    throw new Error("主机插件 API 缺少 generateADIFFile（无法生成 ADIF）");
  }
  return hostApi.generateADIFFile(qsos, { includeStationCallsign: false, programId: "TX5DR", programVersion: "1.0" });
}

function makeSyncFailure(input) {
  if (hostApi && typeof hostApi.createSyncFailure === "function") return hostApi.createSyncFailure(input);
  const { secrets: _secrets, ...rest } = input || {};
  return rest;
}

function summaryOfUploadResponse(res) {
  const raw = typeof res === "string" ? res : String(res?.text ?? "");
  const text = raw.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 200) : "";
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const cleanup = () => {
      clearTimeout(timer);
      try {
        signal?.removeEventListener?.("abort", onAbort);
      } catch {
        /* ignore */
      }
    };
    const onAbort = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    try {
      signal?.addEventListener?.("abort", onAbort, { once: true });
    } catch {
      /* ignore */
    }
  });
}

function dateKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function parseHm(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(mi) || h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function requireBoundCallsign(requestContext, data) {
  const resource = requestContext?.resource;
  if (resource?.kind === "callsign" && typeof resource.value === "string" && resource.value.trim()) {
    return normalizeCall(resource.value.trim());
  }
  if (data && typeof data.callsign === "string" && data.callsign.trim()) {
    return normalizeCall(data.callsign.trim());
  }
  throw new Error("Callsign binding is required");
}

function qrzPending(qso) {
  return qso.qrzQslSent !== "Y";
}

/* ------------------------------ Provider ------------------------------ */

class QrzWebUploadProvider {
  constructor(ctx) {
    this.ctx = ctx;
    this.id = PROVIDER_ID;
    this.displayName = "QRZ.com 网页上传";
    this.icon = "upload";
    this.accessScope = "operator";
    this.settingsPageId = PAGE_ID;
    this.actions = [
      {
        id: "upload",
        label: "上传（QRZ 网页）",
        description: "用 QRZ 账号密码登录网页并上传本地未上传的 QSO",
        icon: "upload",
        operation: "upload",
      },
    ];
    this.busyUploads = new Set();
    /** 设置页「立即上传」排队的呼号：由常驻调度循环取出执行（单次 HTTP 调用会被网关 60 秒超时截断）。 */
    this.manualUploads = new Set();
  }

  /* ------------------------------ 存储 ------------------------------ */

  configKey(callsign) {
    return CONFIG_PREFIX + callsign;
  }

  getConfig(callsign) {
    return this.ctx.store.global.get(this.configKey(callsign)) ?? null;
  }

  writeConfig(callsign, config) {
    this.ctx.store.global.set(this.configKey(callsign), config);
  }

  getSession(callsign) {
    return this.ctx.store.global.get(SESSION_PREFIX + callsign) ?? null;
  }

  async saveSession(callsign, cookies) {
    this.ctx.store.global.set(SESSION_PREFIX + callsign, { cookies, savedAt: Date.now() });
    await this.ctx.store.global.flush().catch(() => {});
  }

  getState(callsign) {
    return this.ctx.store.global.get(STATE_PREFIX + callsign) ?? {};
  }

  setState(callsign, patch) {
    const key = STATE_PREFIX + callsign;
    const prev = this.ctx.store.global.get(key) ?? {};
    this.ctx.store.global.set(key, { ...prev, ...patch });
  }

  /* ------------------------------ 失败对象 ------------------------------ */

  createFailure(code, message, options = {}) {
    return makeSyncFailure({
      code,
      message,
      source: options.source ?? "provider",
      operation: options.operation,
      providerId: this.id,
      httpStatus: options.httpStatus,
      retryable: options.retryable,
      detail: options.detail,
      secrets: options.secrets,
    });
  }

  toFailure(err, operation, config) {
    const secrets = config?.password ? [config.password] : undefined;
    if (err instanceof QrzWebError) {
      const network = err.code === "qrz_timeout" || err.code === "qrz_network";
      return this.createFailure(err.code || "qrz_web_failed", err.message, {
        source: network ? "network" : "remote",
        operation,
        retryable: network,
        secrets,
      });
    }
    return this.createFailure("qrz_web_failed", err instanceof Error ? err.message : String(err), {
      source: "provider",
      operation,
      secrets,
    });
  }

  /* ---------------------- LogbookSyncProvider 接口 ---------------------- */

  isConfigured(callsign) {
    const config = this.getConfig(callsign);
    return !!(config?.username && config?.password);
  }

  /** 供同步菜单的“测试连接”调用（会保存登录得到的会话 cookie）。 */
  async testConnection(callsign) {
    const config = this.getConfig(callsign);
    if (!config?.username || !config?.password) {
      return { success: false, message: "尚未配置 QRZ 账号和密码" };
    }
    try {
      const jar = new CookieJar();
      const client = new QrzWebClient({ fetchFn: this.ctx.fetch, jar });
      const info = await client.login({ username: config.username, password: config.password });
      await this.saveSession(callsign, jar.export());
      return { success: true, message: "QRZ.com 网页登录成功", details: { account: info.account, bookId: info.bookId } };
    } catch (err) {
      return { success: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  /* ------------------------------ 上传 ------------------------------ */

  async upload(callsignRaw, options = {}) {
    const callsign = normalizeCall(callsignRaw || "");
    const config = this.getConfig(callsign);
    if (!config?.username || !config?.password) {
      return {
        uploaded: 0,
        skipped: 0,
        failed: 0,
        failures: [
          this.createFailure("qrz_web_not_configured", "尚未配置 QRZ 网页上传的账号和密码（请到插件设置页填写）", {
            operation: "upload",
          }),
        ],
      };
    }
    if (this.busyUploads.has(callsign)) {
      return {
        uploaded: 0,
        skipped: 0,
        failed: 0,
        failures: [
          this.createFailure("qrz_web_busy", "已有上传任务正在进行，请稍后再试", { operation: "upload", retryable: true }),
        ],
      };
    }
    this.busyUploads.add(callsign);
    const startedAt = Date.now();
    const trigger = options?.trigger === "scheduled" || options?.trigger === "interval" ? options.trigger : "manual";
    let result;
    try {
      result = await this.uploadImpl(callsign, config);
    } catch (err) {
      result = {
        submitted: 0,
        uploaded: 0,
        skipped: 0,
        failed: 0,
        failures: [this.toFailure(err, "upload", config)],
      };
    } finally {
      this.busyUploads.delete(callsign);
    }
    const failedCount = result.failed ?? 0;
    const failureCount = Array.isArray(result.failures) ? result.failures.length : 0;
    const firstError = failureCount > 0 ? result.failures[0].message : "";
    try {
      this.setState(callsign, {
        lastAttemptAt: startedAt,
        lastFinishedAt: Date.now(),
        lastTrigger: trigger,
        lastUploaded: result.uploaded ?? 0,
        lastFailed: failedCount,
        lastError: failedCount > 0 || failureCount > 0 ? String(firstError || "上传失败") : "",
        ...(failedCount === 0 && failureCount === 0 ? { lastSuccessAt: Date.now() } : {}),
      });
      await this.ctx.store.global.flush().catch(() => {});
    } catch (err) {
      try {
        this.ctx.log.warn(`[${PLUGIN_NAME}] 记录上传状态失败: ${err instanceof Error ? err.message : String(err)}`);
      } catch {
        /* ignore */
      }
    }
    return result;
  }

  async uploadImpl(callsign, config) {
    const logbook = this.ctx.logbook.forCallsign(callsign);
    const snapshot = await logbook.readQsoSnapshot();
    const pending = snapshot.records.filter(qrzPending);
    if (pending.length === 0) {
      this.ctx.log.info(`[${PLUGIN_NAME}] 上传 ${callsign}: 没有待上传的 QSO（本地共 ${snapshot.records.length} 条）`);
      return { submitted: 0, uploaded: 0, skipped: 0, failed: 0 };
    }
    this.ctx.log.info(`[${PLUGIN_NAME}] 开始上传 ${callsign}: 待上传 ${pending.length} 条（本地共 ${snapshot.records.length} 条）`);

    const { client, info } = await this.getAuthedClient(callsign, config);
    if (!info.bookId) {
      throw new QrzWebError("登录成功，但无法从 QRZ 日志簿页面解析到日志簿 ID（bookid），可能页面结构变化。", "qrz_bookid_missing");
    }

    let uploaded = 0;
    let failed = 0;
    const failures = [];
    const acceptedIds = [];
    const startedStamp = Date.now();

    for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
      const batch = pending.slice(offset, offset + BATCH_SIZE);
      try {
        const adif = buildAdif(batch);
        const filename = `tx5dr-${callsign}-${startedStamp}-${offset}.adi`;
        const res = await client.uploadAdif({ bookId: info.bookId, adif, filename });
        uploaded += batch.length;
        for (const qso of batch) acceptedIds.push(qso.id);
        const summary = summaryOfUploadResponse(res);
        if (summary) {
          this.ctx.log.info(`[${PLUGIN_NAME}] 批次 ${offset / BATCH_SIZE + 1}: ${batch.length} 条 → ${summary}`);
        }
      } catch (err) {
        failed += batch.length;
        failures.push(this.toFailure(err, "upload", config));
        const remaining = pending.length - (offset + batch.length);
        if (remaining > 0) {
          failed += remaining;
          failures.push(
            this.createFailure("qrz_web_upload_aborted", `因上一批上传失败，剩余 ${remaining} 条 QSO 本次未上传`, {
              operation: "upload",
              secrets: [config.password],
            }),
          );
        }
        break;
      }
      if (offset + BATCH_SIZE < pending.length) {
        await sleep(BATCH_PAUSE_MS);
      }
    }

    if (acceptedIds.length === 0) {
      return { submitted: pending.length, uploaded: 0, skipped: 0, failed, failures: failures.length > 0 ? failures : undefined };
    }

    // 把 QRZ 已接受的批次写回本地（qrzQslSent=Y + 时间）
    let updated = 0;
    try {
      updated = await this.markUploaded(logbook, acceptedIds, Date.now());
    } catch (err) {
      failures.push(
        this.createFailure("qrz_web_logbook_update_failed", `QRZ 已接受上传（${acceptedIds.length} 条），但写入本地上传标记失败：${err instanceof Error ? err.message : String(err)}`, {
          operation: "upload",
          source: "logbook",
          retryable: true,
          secrets: [config.password],
        }),
      );
      return { submitted: pending.length, uploaded: 0, skipped: 0, failed: failed + acceptedIds.length, failures };
    }
    if (updated > 0) {
      try {
        await logbook.notifyUpdated();
      } catch (err) {
        failures.push(
          this.createFailure("qrz_web_notify_failed", `已更新本地 ${updated} 条上传标记，但通知日志簿刷新失败：${err instanceof Error ? err.message : String(err)}`, {
            operation: "upload",
            source: "host",
            secrets: [config.password],
          }),
        );
      }
    }
    if (failed === 0) {
      this.writeConfig(callsign, { ...config, lastSyncTime: Date.now() });
    }
    this.ctx.log.info(
      `[${PLUGIN_NAME}] 上传结束 ${callsign}: uploaded=${acceptedIds.length} failed=${failed} 本地已标记=${updated}`,
    );
    return {
      submitted: pending.length,
      uploaded: acceptedIds.length,
      skipped: 0,
      failed,
      failures: failures.length > 0 ? failures : undefined,
    };
  }

  /** 重新读取日志簿，分批把已上传的 QSO 标为 qrzQslSent=Y（处理 revision 冲突重试）。 */
  async markUploaded(logbook, ids, uploadedAt) {
    let updated = 0;
    for (let offset = 0; offset < ids.length; offset += 500) {
      const chunk = ids.slice(offset, offset + 500);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const snapshot = await logbook.readQsoSnapshot({ ids: chunk });
        const mutations = [];
        for (const record of snapshot.records) {
          if (record.qrzQslSent === "Y") continue;
          const updates = { qrzQslSent: "Y" };
          if (!record.qrzQslSentDate) updates.qrzQslSentDate = uploadedAt;
          mutations.push({ type: "update", qsoId: record.id, updates });
        }
        if (mutations.length === 0) break;
        try {
          const batch = await logbook.applyQsoBatch(mutations, { expectedRevision: snapshot.revision });
          const outcomes = Array.isArray(batch?.outcomes) ? batch.outcomes : null;
          updated += outcomes ? outcomes.filter((o) => o && o.status === "updated").length : mutations.length;
          break;
        } catch (err) {
          const code = err && typeof err === "object" ? err.code : undefined;
          if (code === "LOGBOOK_REVISION_CONFLICT" && attempt < 4) continue;
          throw err;
        }
      }
    }
    return updated;
  }

  /** 复用已保存的 QRZ 会话；失效则用账号密码重新登录并保存新会话。 */
  async getAuthedClient(callsign, config) {
    const fetchFn = this.ctx.fetch;
    if (typeof fetchFn !== "function") {
      throw new QrzWebError("无法访问网络：插件缺少 network 权限或宿主未提供 fetch", "qrz_no_fetch");
    }
    const session = this.getSession(callsign);
    if (session && Array.isArray(session.cookies) && session.cookies.length > 0) {
      try {
        const jar = new CookieJar(session.cookies);
        const client = new QrzWebClient({ fetchFn, jar });
        const info = await client.fetchLogbookInfo();
        if (info.authenticated && info.bookId) {
          return { client, info, reusedSession: true };
        }
      } catch (err) {
        this.ctx.log.warn(`[${PLUGIN_NAME}] 已保存的 QRZ 会话不可用，将重新登录: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const jar = new CookieJar();
    const client = new QrzWebClient({ fetchFn, jar });
    const info = await client.login({ username: config.username, password: config.password });
    await this.saveSession(callsign, jar.export());
    return { client, info, reusedSession: false };
  }

  /* ------------------------------ 定时调度 ------------------------------ */

  /**
   * 每 20 秒被常驻后台循环调用一次：
   *  - 每日定时：enabled !== false 且 scheduleTime 非空，到点且当天未触发 → 触发一次（当天补跑：过期未触发时会在之后首次检查补上）；
   *  - 间隔定时：intervalHours（1–168）> 0，以上次上传尝试时间（无则保存配置时的锚点）为基准，每 N 小时触发一次。
   * 两种方式互相独立，可同时启用；enabled=false 时都不自动触发（手动“立即上传”不受影响）。
   */
  async tickSchedule(now = new Date()) {
    const store = this.ctx.store.global;
    const all = store.getAll();
    const today = dateKey(now);
    const nowMin = now.getHours() * 60 + now.getMinutes();
    for (const key of Object.keys(all)) {
      if (!key.startsWith(CONFIG_PREFIX)) continue;
      const callsign = key.slice(CONFIG_PREFIX.length);
      const config = all[key];
      if (!config || !config.username || !config.password) continue;
      if (config.enabled === false) continue;
      if (this.busyUploads.has(callsign)) continue;
      const state = all[STATE_PREFIX + callsign] || {};

      // 1) 每日定时（scheduleTime 留空/null → 不启用每日定时）
      const target = parseHm(config.scheduleTime);
      if (target !== null && state.lastRunDate !== today && nowMin >= target) {
        // 先记下今天已触发，避免循环/重启导致重复触发
        this.setState(callsign, { lastRunDate: today, lastScheduledTriggerAt: now.getTime() });
        await this.ctx.store.global.flush().catch(() => {});
        await this.runScheduled(callsign, "scheduled");
        continue;
      }

      // 2) 每隔 N 小时
      const hours = Number(config.intervalHours ?? 0);
      if (Number.isFinite(hours) && hours > 0) {
        const intervalMs = hours * 3600 * 1000;
        const anchor = Number(state.lastAttemptAt || config.intervalAnchorAt || 0);
        if (!(anchor > 0) || now.getTime() - anchor >= intervalMs) {
          this.setState(callsign, { lastIntervalTriggerAt: now.getTime() });
          await this.ctx.store.global.flush().catch(() => {});
          await this.runScheduled(callsign, "interval");
        }
      }
    }
  }

  async runScheduled(callsign, trigger) {
    const label = trigger === "interval" ? "间隔定时" : "每日定时";
    try {
      const result = await this.upload(callsign, { trigger });
      this.ctx.log.info(`[${PLUGIN_NAME}] ${label}上传 ${callsign}: uploaded=${result?.uploaded ?? 0} failed=${result?.failed ?? 0}`);
    } catch (err) {
      this.ctx.log.warn(`[${PLUGIN_NAME}] ${label}上传异常 ${callsign}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 取出设置页排队的「立即上传」请求，在常驻调度循环（after-startup 调用）的上下文里执行。 */
  async drainManualRequests() {
    for (const callsign of Array.from(this.manualUploads)) {
      this.manualUploads.delete(callsign);
      if (this.busyUploads.has(callsign)) {
        this.manualUploads.add(callsign);
        continue;
      }
      try {
        const result = await this.upload(callsign, { trigger: "manual" });
        const failures = Array.isArray(result?.failures) ? result.failures : [];
        if (failures.length > 0 || (result?.failed ?? 0) > 0) {
          this.ctx.log.warn(
            `[${PLUGIN_NAME}] 手动上传未完全成功 ${callsign}: uploaded=${result?.uploaded ?? 0} failed=${result?.failed ?? 0} ${failures[0]?.message || ""}`,
          );
        }
      } catch (err) {
        this.ctx.log.warn(`[${PLUGIN_NAME}] 手动上传异常 ${callsign}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /* ------------------------------ 设置页动作 ------------------------------ */

  async getUiState(callsign) {
    const config = this.getConfig(callsign);
    const st = this.getState(callsign);
    const session = this.getSession(callsign);
    let totalCount = null;
    let pendingCount = null;
    try {
      const snapshot = await this.ctx.logbook.forCallsign(callsign).readQsoSnapshot();
      totalCount = snapshot.records.length;
      pendingCount = snapshot.records.filter(qrzPending).length;
    } catch {
      /* logbook 可能尚未就绪 */
    }
    return {
      callsign,
      username: config?.username || "",
      hasPassword: Boolean(config?.password),
      scheduleTime: config?.scheduleTime ?? "09:00",
      intervalHours: config?.intervalHours ?? 0,
      enabled: config ? config.enabled !== false : true,
      configured: Boolean(config?.username && config?.password),
      sessionSaved: Array.isArray(session?.cookies) && session.cookies.length > 0,
      sessionSavedAt: session?.savedAt || 0,
      lastSyncTime: config?.lastSyncTime || 0,
      lastAttemptAt: st.lastAttemptAt || 0,
      lastFinishedAt: st.lastFinishedAt || 0,
      lastTrigger: st.lastTrigger || "",
      lastUploaded: st.lastUploaded ?? 0,
      lastFailed: st.lastFailed ?? 0,
      lastError: st.lastError || "",
      lastSuccessAt: st.lastSuccessAt || 0,
      lastRunDate: st.lastRunDate || "",
      lastScheduledTriggerAt: st.lastScheduledTriggerAt || 0,
      lastIntervalTriggerAt: st.lastIntervalTriggerAt || 0,
      totalCount,
      pendingCount,
      busy: this.busyUploads.has(callsign) || this.manualUploads.has(callsign),
    };
  }

  async uiSaveConfig(callsign, d = {}) {
    const existing = this.getConfig(callsign) || {};
    const username = String(d.username ?? existing.username ?? "").trim();
    const typedPassword = typeof d.password === "string" ? d.password : "";
    const password = typedPassword.length > 0 ? typedPassword : existing.password || "";
    if (!username) return { success: false, message: "请填写 QRZ 用户名（呼号或注册用户名）。" };
    if (!password) return { success: false, message: "请填写 QRZ 密码。" };

    const rawSchedule = d.scheduleTime === undefined ? (existing.scheduleTime ?? "09:00") : d.scheduleTime;
    let scheduleTime = String(rawSchedule ?? "").trim();
    if (scheduleTime !== "") {
      const hm = parseHm(scheduleTime);
      if (hm === null) return { success: false, message: "每日定时时间格式应为 HH:MM（例如 09:30）；留空表示不启用每日定时。" };
      scheduleTime = `${String(Math.floor(hm / 60)).padStart(2, "0")}:${String(hm % 60).padStart(2, "0")}`;
    }

    const rawInterval = d.intervalHours === undefined ? (existing.intervalHours ?? 0) : d.intervalHours;
    const intervalHours = Number(rawInterval === "" ? 0 : rawInterval);
    if (!Number.isInteger(intervalHours) || intervalHours < 0 || intervalHours > 168) {
      return { success: false, message: "「每隔多少小时」应为 0–168 的整数（0 表示关闭）。" };
    }

    const enabled = d.enabled === undefined ? existing.enabled !== false : Boolean(d.enabled);
    const credentialsChanged = username !== (existing.username || "") || password !== (existing.password || "");

    const next = { ...existing, username, password, scheduleTime, enabled, intervalHours };
    if (intervalHours > 0) {
      if (!existing.intervalAnchorAt || Number(existing.intervalHours ?? 0) !== intervalHours) {
        // 新填或修改间隔：从保存时刻起算第一次
        next.intervalAnchorAt = Date.now();
      }
    } else {
      delete next.intervalAnchorAt;
    }
    if (credentialsChanged) {
      this.ctx.store.global.delete(SESSION_PREFIX + callsign);
    }
    this.writeConfig(callsign, next);

    // 保存时若今天的每日定时点已过，把今天视作已处理，避免刚保存就立刻跑一次（次日 HH:MM 起仍然每天跑）
    const now = new Date();
    const target = parseHm(scheduleTime);
    if (enabled && target !== null && now.getHours() * 60 + now.getMinutes() >= target) {
      this.setState(callsign, { lastRunDate: dateKey(now) });
    }
    await this.ctx.store.global.flush().catch(() => {});
    let message = "设置已保存。";
    if (credentialsChanged) message = "设置已保存（账号信息有变化，建议点一次“测试登录”确认）。";
    else if (enabled && scheduleTime === "" && intervalHours === 0) {
      message = "设置已保存。当前未设置每日定时且间隔为 0，“启用定时上传”虽已勾选但不会自动上传。";
    }
    return { success: true, message, state: await this.getUiState(callsign) };
  }

  async uiTestConnection(callsign, d = {}) {
    const touchesForm =
      typeof d.username === "string" ||
      typeof d.password === "string" ||
      typeof d.scheduleTime === "string" ||
      d.intervalHours !== undefined ||
      d.enabled !== undefined;
    if (touchesForm) {
      const saved = await this.uiSaveConfig(callsign, d);
      if (!saved.success) return saved;
    }
    const config = this.getConfig(callsign);
    if (!config?.username || !config?.password) {
      return { success: false, message: "请先填写并保存 QRZ 账号和密码。" };
    }
    const twofactorCode = String(d?.twofactorCode ?? "").trim();
    try {
      const jar = new CookieJar();
      const client = new QrzWebClient({ fetchFn: this.ctx.fetch, jar });
      const info = await client.login({
        username: config.username,
        password: config.password,
        twofactorCode: twofactorCode || undefined,
      });
      await this.saveSession(callsign, jar.export());
      this.setState(callsign, { lastLoginAt: Date.now(), lastError: "" });
      await this.ctx.store.global.flush().catch(() => {});
      this.ctx.log.info(`[${PLUGIN_NAME}] 登录测试成功 ${callsign} bookId=${info.bookId || "?"}`);
      const extra = info.bookId ? `（日志簿 ID ${info.bookId}）` : "";
      return {
        success: true,
        message: `登录成功：已进入 QRZ 日志簿${extra}。账号和密码有效，已保存本次登录会话。`,
        state: await this.getUiState(callsign),
      };
    } catch (err) {
      const failure = this.toFailure(err, "test_connection", config);
      return {
        success: false,
        code: failure.code,
        needTwoFactor: err instanceof QrzWebError && err.code === "qrz_twofactor_required",
        message: failure.message,
        state: await this.getUiState(callsign),
      };
    }
  }

  /**
   * 设置页「立即上传」：只把请求排队并立即返回。真正的上传可能要几分钟，超过网关对 /api/ 的 60 秒读超时，
   * 因此放到常驻的 after-startup 调度循环里执行，页面靠 5 秒轮询 getState 看到进度和最终结果。
   */
  async uiUploadNow(callsignRaw) {
    const callsign = normalizeCall(callsignRaw || "");
    const config = this.getConfig(callsign);
    if (!config?.username || !config?.password) {
      return { success: false, message: "尚未配置 QRZ 账号和密码，请先填写并保存。" };
    }
    if (this.busyUploads.has(callsign) || this.manualUploads.has(callsign)) {
      return { success: false, message: "正在上传中，请稍候。" };
    }
    this.manualUploads.add(callsign);
    return {
      success: true,
      started: true,
      message: "已开始上传，请稍候…（上传和本地标记可能需要几分钟，期间可关闭本页，状态会自动刷新）",
      state: await this.getUiState(callsign),
    };
  }
}

const pluginDefinition = {
  apiVersion: 2,
  name: PLUGIN_NAME,
  version: "2.0.0",
  minPluginApiVersion: "2.6.0",
  type: "utility",
  instanceScope: "global",
  description: "QRZ.com 日志簿网页上传（仅上传）：用 QRZ 账号密码登录网页，把本地未上传的 QSO 上传后标记为已上传；支持每日定时与每隔 N 小时自动上传。",
  permissions: ["network", "logbook:read", "logbook:write", "logbook:sync"],
  ui: {
    dir: "ui",
    pages: [
      {
        id: PAGE_ID,
        title: "QRZ.com 网页上传",
        entry: "settings.html",
        accessScope: "operator",
        resourceBinding: "callsign",
      },
    ],
  },
  async onLoad(ctx) {
    hostApi = await loadPluginApi();
    const provider = new QrzWebUploadProvider(ctx);
    ctx.logbookSync.register(provider);

    ctx.ui.registerPageHandler({
      async onMessage(_pageId, action, data, requestContext) {
        const d = data && typeof data === "object" ? data : {};
        switch (action) {
          case "getState": {
            const cs = requireBoundCallsign(requestContext, d);
            return provider.getUiState(cs);
          }
          case "saveConfig": {
            const cs = requireBoundCallsign(requestContext, d);
            return provider.uiSaveConfig(cs, d);
          }
          case "testConnection": {
            const cs = requireBoundCallsign(requestContext, d);
            return provider.uiTestConnection(cs, d);
          }
          case "uploadNow": {
            const cs = requireBoundCallsign(requestContext, d);
            return provider.uiUploadNow(cs);
          }
          default:
            throw new Error(`Unknown action: ${action}`);
        }
      },
    });

    // 后台定时循环：整个循环活在一次 after-startup 调用里（没有 5 秒超时限制）
    let cancelScheduler = null;
    try {
      cancelScheduler = ctx.lifecycle.scheduleAfterStartup("qrz-web-upload-scheduler", async (signal) => {
        await sleep(SCHEDULER_START_DELAY_MS, signal);
        while (!signal.aborted) {
          try {
            await provider.tickSchedule(new Date());
          } catch (err) {
            try {
              ctx.log.warn(`[${PLUGIN_NAME}] 调度检查出错: ${err instanceof Error ? err.message : String(err)}`);
            } catch {
              /* ignore */
            }
          }
          try {
            await provider.drainManualRequests();
          } catch (err) {
            try {
              ctx.log.warn(`[${PLUGIN_NAME}] 排队任务执行出错: ${err instanceof Error ? err.message : String(err)}`);
            } catch {
              /* ignore */
            }
          }
          await sleep(SCHEDULER_POLL_MS, signal);
        }
      });
    } catch (err) {
      ctx.log.warn(`[${PLUGIN_NAME}] 无法启动定时调度: ${err instanceof Error ? err.message : String(err)}`);
    }

    activeSchedulerCancel = typeof cancelScheduler === "function" ? cancelScheduler : null;
    ctx.log.info(`[${PLUGIN_NAME}] QRZ.com 网页上传插件已加载（provider id=${PROVIDER_ID}）`);
  },
  async onUnload(_ctx) {
    try {
      if (typeof activeSchedulerCancel === "function") activeSchedulerCancel();
    } catch {
      /* ignore */
    }
    activeSchedulerCancel = null;
  },
};

export default pluginDefinition;
