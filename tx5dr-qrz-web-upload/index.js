/**
 * TX-5DR 插件：QRZ.com 日志簿「网页账密上传」
 *
 * 与内置 qrz-sync（QRZ XML/JSON API + API Key）完全独立：
 *   - 自有 provider id：qrz-web
 *   - 用 QRZ 账号 + 密码走 logbook.qrz.com 的网页登录流程（等同于浏览器打开 QRZ 并导入 ADIF）
 *   - 可选两步验证码（仅“测试登录”时需要，不会保存）
 *   - 设置页可设每日定时上传时间（HH:MM，服务器本地时区）；到点后自动上传本地 qrzQslSent !== "Y" 的 QSO
 *   - 只上传，不下载；上传成功（QRZ 返回 status=ok）后把本地 QSO 标记为 qrzQslSent="Y"（并补 qrzQslSentDate）
 *   - 去重核对：读取 QRZ 日志簿网页列表（getlist AJAX），与本地待上传 QSO 按呼号+分钟级时间+频率+模式匹配，
 *     已在 QRZ 上的直接本地标记为已上传（不上传、不修改 QRZ）；上传前也会自动先做一次对账
 *   - 确认状态同步：同一份 QRZ 日志簿列表里，QRZ 已确认（Confirmed，含 LoTW 确认）的行与本地全部 QSO 匹配后，
 *     把本地记录标记为 qrzQslReceived="Y" 并写入确认日期（qrzQslReceivedDate）
 *
 * 生命周期要点（TX-5DR 1.1.0 / 插件 API 2.8）：
 *   - onTimer hooks 只有 5 秒超时，不能用来跑长上传；Scheduler 用 ctx.lifecycle.scheduleAfterStartup 启动一个常驻循环
 *   - onMessage（插件页 invoke）没有超时，可直接同步完成整次上传
 *   - ctx.fetch / ctx.logbook / ctx.store 等受保护的能力只在有效调用期间可用（后台循环整个生命周期持有一次调用）
 */
import { QrzWebClient, CookieJar, QrzWebError } from "./qrz-web-client.js";
import { fetchQrzLogbookRows, planQrzReconcile, planQrzConfirmSync } from "./qrz-logbook-list.js";

const PLUGIN_NAME = "tx5dr-qrz-web-upload";
const PROVIDER_ID = "qrz-web";
const PAGE_ID = "settings";
const CONFIG_PREFIX = "config:";
const SESSION_PREFIX = "session:";
const STATE_PREFIX = "state:";
const BATCH_SIZE = 200;
const SCHEDULER_POLL_MS = 20000;
const SCHEDULER_START_DELAY_MS = 12000;
/** 去重核对读到的 QRZ 日志簿列表在该时间（毫秒）内复用，避免连续操作反复全量拉取 */
const RECONCILE_REUSE_MS = 10 * 60 * 1000;

/** 当前实例的调度取消函数（全局单例插件，onUnload 时调用） */
let activeSchedulerCancel = null;

/** 宿主的 @tx5dr/plugin-api 模块（插件装在 /var/lib/tx5dr/plugins，不能静态解析包名，需运行时按安装目录找） */
let hostApi = null;
let hostApiPromise = null;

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
      push(path.join(process.resourcesPath, "app.asar.unpacked"));
    }
    const selfDir = path.dirname(url.fileURLToPath(import.meta.url));
    for (const rel of ["..", "../..", "../../..", "../../../.."]) push(path.resolve(selfDir, rel));
    let dir = path.dirname(process.execPath);
    for (let i = 0; i < 4; i += 1) {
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
    this.busyReconciles = new Set();
    /** 设置页「立即上传 / 去重核对」排队的呼号：由常驻调度循环取出执行（单次 HTTP 调用会被网关 60 秒超时截断）。 */
    this.manualUpload = new Set();
    this.manualReconcile = new Set();
    /** callsign → { at, fetched }：本次插件运行期间缓存的 QRZ 日志簿列表（10 分钟内复用） */
    this.qrzListCache = new Map();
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
    const trigger = options?.trigger === "scheduled" ? "scheduled" : "manual";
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
    const firstError = Array.isArray(result.failures) && result.failures.length > 0 ? result.failures[0].message : "";
    try {
      this.setState(callsign, {
        lastAttemptAt: startedAt,
        lastFinishedAt: Date.now(),
        lastTrigger: trigger,
        lastUploaded: result.uploaded ?? 0,
        lastFailed: failedCount,
        lastError: failedCount > 0 || (Array.isArray(result.failures) && result.failures.length > 0) ? String(firstError || "上传失败") : "",
        ...(failedCount === 0 && !(result.failures && result.failures.length > 0) ? { lastSuccessAt: Date.now() } : {}),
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
    let snapshot = await logbook.readQsoSnapshot();
    let pending = snapshot.records.filter((qso) => qso.qrzQslSent !== "Y");
    if (pending.length > 0) {
      // 上传前先去重核对：已经在 QRZ 日志簿里的记录直接本地标记，避免重复上传
      try {
        const auto = await this.reconcilePending(callsign, config, logbook);
        if (auto.matched > 0) {
          this.ctx.log.info(
            `[${PLUGIN_NAME}] 上传前去重核对：待上传 ${pending.length} 条中 ${auto.matched} 条已在 QRZ 日志簿，本地标记 updated=${auto.updated}，剩余 ${auto.unmatched} 条将上传`,
          );
        }
        snapshot = await logbook.readQsoSnapshot();
        pending = snapshot.records.filter((qso) => qso.qrzQslSent !== "Y");
      } catch (err) {
        this.ctx.log.warn(`[${PLUGIN_NAME}] 上传前去重核对失败（继续直接上传）: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (pending.length === 0) {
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
        if (res?.text) {
          this.ctx.log.info(`[${PLUGIN_NAME}] 批次 ${offset / BATCH_SIZE + 1}: ${batch.length} 条 → ${res.text.replace(/\s+/g, " ").slice(0, 200)}`);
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
        await sleep(600);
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
    // 上传后 QRZ 日志簿已变化，下次核对需重新读取列表
    this.qrzListCache.delete(callsign);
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

  /** 重新读取日志簿，分批把 QRZ 已确认（Confirmed）的 QSO 标为 qrzQslReceived="Y" 并写入确认日期（处理 revision 冲突重试）。 */
  async markReceived(logbook, updatesList) {
    const byId = new Map();
    for (const item of updatesList || []) {
      if (item && item.qsoId && item.updates) byId.set(item.qsoId, item.updates);
    }
    const ids = Array.from(byId.keys());
    let updated = 0;
    for (let offset = 0; offset < ids.length; offset += 500) {
      const chunk = ids.slice(offset, offset + 500);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const snapshot = await logbook.readQsoSnapshot({ ids: chunk });
        const mutations = [];
        for (const record of snapshot.records) {
          const desired = byId.get(record.id);
          if (!desired) continue;
          const updates = {};
          if (desired.qrzQslReceived && record.qrzQslReceived !== desired.qrzQslReceived) {
            updates.qrzQslReceived = desired.qrzQslReceived;
          }
          if (desired.qrzQslReceivedDate !== undefined && record.qrzQslReceivedDate !== desired.qrzQslReceivedDate) {
            updates.qrzQslReceivedDate = desired.qrzQslReceivedDate;
          }
          if (Object.keys(updates).length > 0) mutations.push({ type: "update", qsoId: record.id, updates });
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

  /**
   * 去重核对（内部）：读取 QRZ 日志簿列表，与本地尚未标记已上传的 QSO 比对，
   * 把 QRZ 里已经存在的记录在本地标记为 qrzQslSent="Y"。不向 QRZ 上传或修改任何数据。
   */
  async reconcilePending(callsign, config, logbook, { force = false } = {}) {
    let fetched;
    let cacheAgeMs = 0;
    const cached = this.qrzListCache.get(callsign);
    if (!force && cached && Date.now() - cached.at < RECONCILE_REUSE_MS) {
      fetched = cached.fetched;
      cacheAgeMs = Date.now() - cached.at;
    } else {
      const { client } = await this.getAuthedClient(callsign, config);
      fetched = await fetchQrzLogbookRows(client);
      this.qrzListCache.set(callsign, { at: Date.now(), fetched });
    }
    const snapshot = await logbook.readQsoSnapshot();
    const pending = snapshot.records.filter((qso) => qrzPending(qso));
    const plan = planQrzReconcile(pending, fetched.rows);
    const matchedIds = plan.matched.map((m) => m.qsoId);
    let updated = 0;
    if (matchedIds.length > 0) {
      updated = await this.markUploaded(logbook, matchedIds, Date.now());
      if (updated > 0) {
        try {
          await logbook.notifyUpdated();
        } catch (err) {
          this.ctx.log.warn(`[${PLUGIN_NAME}] 去重核对后刷新日志簿通知失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // 同步 QRZ 确认状态：QRZ 日志簿里 Confirmed（含 LoTW 确认）的 QSO → 本地 qrzQslReceived="Y" + 确认日期
    let confirmPlan = null;
    let confirmUpdated = 0;
    let confirmError = "";
    let receivedCount = null;
    try {
      const fresh = await logbook.readQsoSnapshot();
      receivedCount = fresh.records.filter((qso) => qso.qrzQslReceived === "Y").length;
      confirmPlan = planQrzConfirmSync(fresh.records, fetched.rows);
      if (confirmPlan.updates.length > 0) {
        confirmUpdated = await this.markReceived(logbook, confirmPlan.updates);
        if (confirmUpdated > 0) {
          try {
            await logbook.notifyUpdated();
          } catch (err) {
            this.ctx.log.warn(`[${PLUGIN_NAME}] 确认状态同步后刷新日志簿通知失败: ${err instanceof Error ? err.message : String(err)}`);
          }
          try {
            const after = await logbook.readQsoSnapshot();
            receivedCount = after.records.filter((qso) => qso.qrzQslReceived === "Y").length;
          } catch {
            /* 保持同步前的计数 */
          }
        }
      }
    } catch (err) {
      confirmError = err instanceof Error ? err.message : String(err);
      this.ctx.log.warn(`[${PLUGIN_NAME}] 同步 QRZ 确认状态失败: ${confirmError}`);
    }
    return {
      qrzRows: fetched.rows.length,
      qrzTotal: fetched.total,
      pendingBefore: pending.length,
      matched: matchedIds.length,
      updated,
      unmatched: plan.unmatched.length,
      cacheAgeMs,
      localTotal: snapshot.records.length,
      newestRow: fetched.rows[0] || null,
      counts: fetched.counts || null,
      confirmRows: confirmPlan ? confirmPlan.confirmedRows : null,
      confirmMatched: confirmPlan ? confirmPlan.matched : null,
      confirmUpdated,
      confirmError,
      receivedCount,
    };
  }

  /** 设置页「去重核对」：与 QRZ 日志簿比对，把本地已在 QRZ 上的 QSO 标记为已上传（不上传）。 */
  async reconcile(callsignRaw) {
    const callsign = normalizeCall(callsignRaw || "");
    const config = this.getConfig(callsign);
    if (!config?.username || !config?.password) {
      return { success: false, message: "尚未配置 QRZ 账号和密码，请先填写并保存。" };
    }
    if (this.busyUploads.has(callsign)) {
      return { success: false, message: "正在上传中，请等上传结束后再去重核对。" };
    }
    if (this.busyReconciles.has(callsign)) {
      return { success: false, message: "去重核对正在进行，请稍候。" };
    }
    this.busyReconciles.add(callsign);
    const startedAt = Date.now();
    try {
      const logbook = this.ctx.logbook.forCallsign(callsign);
      // 手动触发：始终向 QRZ 重新读取日志簿列表并确认当前状态（不使用缓存、不因 pending=0 而跳过）
      this.ctx.log.info(`[${PLUGIN_NAME}] 开始去重核对 ${callsign}: 读取 QRZ 日志簿列表…`);
      const r = await this.reconcilePending(callsign, config, logbook, { force: true });
      this.setState(callsign, {
        lastReconcileAt: startedAt,
        lastReconcileFinishedAt: Date.now(),
        lastReconcileQrzRows: r.qrzRows,
        lastReconcileMatched: r.matched,
        lastReconcileUpdated: r.updated,
        lastReconcileUnmatched: r.unmatched,
        lastReconcileConfirmedRows: r.confirmRows ?? 0,
        lastReconcileConfirmMatched: r.confirmMatched ?? 0,
        lastReconcileConfirmUpdated: r.confirmUpdated ?? 0,
        lastReconcileConfirmError: r.confirmError || "",
        lastReconcileError: "",
      });
      await this.ctx.store.global.flush().catch(() => {});
      const cacheNote = r.cacheAgeMs > 0 ? `（复用 ${Math.round(r.cacheAgeMs / 1000)} 秒前读取的 QRZ 列表，未重新请求）` : "";
      const nr = r.newestRow;
      const latestNote = nr
        ? `；QRZ 最新一条：${nr.datetime} UTC ${nr.call} ${nr.mode}${Number.isFinite(nr.freqMHz) ? " " + nr.freqMHz.toFixed(3) + " MHz" : ""}`
        : "";
      const countsNote = r.counts && r.counts.total_conf !== undefined ? `（QRZ 已确认 ${r.counts.total_conf} 条 / DXCC ${r.counts.total_dxcc ?? "?"}）` : "";
      const baseMessage = r.pendingBefore === 0
        ? `已向 QRZ 确认状态：本地 ${r.localTotal} 条均为“已上传”，没有待核对的记录；QRZ 日志簿当前共 ${r.qrzTotal} 条（实际读取 ${r.qrzRows} 条）${countsNote}${latestNote}${cacheNote}。`
        : `去重核对完成：QRZ 日志簿共 ${r.qrzTotal} 条（读取 ${r.qrzRows} 条）${countsNote}${latestNote}${cacheNote}；本地待上传 ${r.pendingBefore} 条中有 ${r.matched} 条已存在于 QRZ，已把其中 ${r.updated} 条本地记录标记为已上传；剩余 ${r.unmatched} 条未在 QRZ 找到。`;
      const confirmNote = r.confirmError
        ? `同步 QRZ 确认状态失败：${r.confirmError}`
        : r.confirmRows === null
          ? ""
          : r.confirmRows > 0
            ? `QRZ 确认状态：日志簿中已确认 ${r.confirmRows} 条，匹配到本地 ${r.confirmMatched} 条，本次新标记“已确认” ${r.confirmUpdated} 条（本地已确认共 ${r.receivedCount ?? "—"} 条）。`
            : "QRZ 日志簿中暂未发现已确认（Confirmed）的记录。";
      const message = confirmNote ? `${baseMessage} ${confirmNote}` : baseMessage;
      this.ctx.log.info(`[${PLUGIN_NAME}] ${message}`);
      return { success: true, message, state: await this.getUiState(callsign) };
    } catch (err) {
      const failure = this.toFailure(err, "download", config);
      try {
        this.setState(callsign, {
          lastReconcileAt: startedAt,
          lastReconcileFinishedAt: Date.now(),
          lastReconcileError: failure.message,
        });
        await this.ctx.store.global.flush().catch(() => {});
      } catch {
        /* ignore */
      }
      this.ctx.log.warn(`[${PLUGIN_NAME}] 去重核对失败 ${callsign}: ${failure.message}`);
      return { success: false, message: `去重核对失败：${failure.message}`, state: await this.getUiState(callsign) };
    } finally {
      this.busyReconciles.delete(callsign);
    }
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

  /** 每分钟（实际 20 秒一次）被后台循环调用：检查是否有到了定时点的已配置呼号。 */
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
      const target = parseHm(config.scheduleTime || "09:00");
      if (target === null) continue;
      const state = all[STATE_PREFIX + callsign] || {};
      if (state.lastRunDate === today) continue;
      if (nowMin < target) continue;
      // 先记下今天已触发，避免循环/重启导致重复触发
      this.setState(callsign, { lastRunDate: today, lastScheduledTriggerAt: now.getTime() });
      await this.ctx.store.global.flush().catch(() => {});
      try {
        const result = await this.upload(callsign, { trigger: "scheduled" });
        this.ctx.log.info(
          `[${PLUGIN_NAME}] 定时上传 ${callsign}: uploaded=${result.uploaded ?? 0} failed=${result.failed ?? 0}`,
        );
      } catch (err) {
        this.ctx.log.warn(`[${PLUGIN_NAME}] 定时上传异常 ${callsign}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** 取出设置页排队的「立即上传 / 去重核对」请求，在常驻调度循环（after-startup 调用）的上下文里执行。 */
  async drainManualRequests() {
    for (const callsign of Array.from(this.manualReconcile)) {
      this.manualReconcile.delete(callsign);
      if (this.busyRolebusy(callsign)) {
        this.manualReconcile.add(callsign);
        continue;
      }
      try {
        const r = await this.reconcile(callsign);
        if (!r?.success) {
          this.ctx.log.warn(`[${PLUGIN_NAME}] 手动去重核对未执行 ${callsign}: ${r?.message || "unknown"}`);
        }
      } catch (err) {
        this.ctx.log.warn(`[${PLUGIN_NAME}] 手动去重核对异常 ${callsign}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const callsign of Array.from(this.manualUpload)) {
      this.manualUpload.delete(callsign);
      if (this.busyUploads.has(callsign) || this.busyReconciles.has(callsign) || this.manualReconcile.has(callsign)) {
        this.manualUpload.add(callsign);
        continue;
      }
      try {
        const result = await this.upload(callsign, { trigger: "manual" });
        const failures = Array.isArray(result.failures) ? result.failures : [];
        if (failures.length > 0 || (result.failed ?? 0) > 0) {
          this.ctx.log.warn(
            `[${PLUGIN_NAME}] 手动上传未完全成功 ${callsign}: uploaded=${result.uploaded ?? 0} failed=${result.failed ?? 0} ${failures[0]?.message || ""}`,
          );
        }
      } catch (err) {
        this.ctx.log.warn(`[${PLUGIN_NAME}] 手动上传异常 ${callsign}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** 当前是否有上传或去重核对（含排队中）在进行，drainManualRequests 用。 */
  busyRolebusy(callsign) {
    return (
      this.busyUploads.has(callsign) ||
      this.manualUpload.has(callsign) ||
      this.busyReconciles.has(callsign) ||
      this.manualReconcile.has(callsign)
    );
  }

  /* ------------------------------ 设置页动作 ------------------------------ */

  async getUiState(callsign) {
    const config = this.getConfig(callsign);
    const st = this.getState(callsign);
    const session = this.getSession(callsign);
    let totalCount = null;
    let pendingCount = null;
    let receivedCount = null;
    try {
      const snapshot = await this.ctx.logbook.forCallsign(callsign).readQsoSnapshot();
      totalCount = snapshot.records.length;
      pendingCount = snapshot.records.filter((qso) => qrzPending(qso)).length;
      receivedCount = snapshot.records.filter((qso) => qso.qrzQslReceived === "Y").length;
    } catch {
      /* logbook 可能尚未就绪 */
    }
    return {
      callsign,
      username: config?.username || "",
      hasPassword: Boolean(config?.password),
      scheduleTime: config?.scheduleTime || "09:00",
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
      lastReconcileAt: st.lastReconcileAt || 0,
      lastReconcileFinishedAt: st.lastReconcileFinishedAt || 0,
      lastReconcileQrzRows: st.lastReconcileQrzRows ?? 0,
      lastReconcileMatched: st.lastReconcileMatched ?? 0,
      lastReconcileUpdated: st.lastReconcileUpdated ?? 0,
      lastReconcileUnmatched: st.lastReconcileUnmatched ?? 0,
      lastReconcileConfirmedRows: st.lastReconcileConfirmedRows ?? 0,
      lastReconcileConfirmMatched: st.lastReconcileConfirmMatched ?? 0,
      lastReconcileConfirmUpdated: st.lastReconcileConfirmUpdated ?? 0,
      lastReconcileConfirmError: st.lastReconcileConfirmError || "",
      lastReconcileError: st.lastReconcileError || "",
      totalCount,
      pendingCount,
      receivedCount,
      busy: this.busyUploads.has(callsign) || this.manualUpload.has(callsign),
      reconciling: this.busyReconciles.has(callsign) || this.manualReconcile.has(callsign),
    };
  }

  async uiSaveConfig(callsign, d = {}) {
    const existing = this.getConfig(callsign) || {};
    const username = String(d.username ?? existing.username ?? "").trim();
    const typedPassword = typeof d.password === "string" ? d.password : "";
    const password = typedPassword.length > 0 ? typedPassword : existing.password || "";
    if (!username) return { success: false, message: "请填写 QRZ 用户名（呼号或注册用户名）。" };
    if (!password) return { success: false, message: "请填写 QRZ 密码。" };
    const scheduleTime = String(d.scheduleTime ?? existing.scheduleTime ?? "09:00").trim() || "09:00";
    if (parseHm(scheduleTime) === null) return { success: false, message: "定时同步时间格式应为 HH:MM（例如 09:30）。" };
    const enabled = d.enabled === undefined ? existing.enabled !== false : Boolean(d.enabled);
    const credentialsChanged = username !== (existing.username || "") || password !== (existing.password || "");

    const next = { ...existing, username, password, scheduleTime, enabled };
    if (credentialsChanged) {
      this.ctx.store.global.delete(SESSION_PREFIX + callsign);
    }
    this.writeConfig(callsign, next);

    // 保存时若今天的定时点已过，把今天视作已处理，避免刚保存就立刻跑一次（次日 HH:MM 起仍然每天跑）
    const now = new Date();
    const target = parseHm(scheduleTime);
    if (enabled && target !== null && now.getHours() * 60 + now.getMinutes() >= target) {
      this.setState(callsign, { lastRunDate: dateKey(now) });
    }
    await this.ctx.store.global.flush().catch(() => {});
    let message = "设置已保存。";
    if (credentialsChanged) message = "设置已保存（账号信息有变化，建议点一次“测试登录”确认）。";
    return { success: true, message, state: await this.getUiState(callsign) };
  }

  async uiTestConnection(callsign, d = {}) {
    const existing = this.getConfig(callsign) || {};
    const touchesForm =
      typeof d.username === "string" ||
      typeof d.password === "string" ||
      typeof d.scheduleTime === "string" ||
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
   * 设置页「立即上传」：只把请求排队并立即返回。真正的上传/核对可能要几分钟，超过网关对 /api/ 的 60 秒读超时，
   * 因此放到常驻的 after-startup 调度循环里执行，页面靠 5 秒轮询 getState 看到进度和最终结果。
   */
  async uiUploadNow(callsignRaw) {
    const callsign = normalizeCall(callsignRaw || "");
    const config = this.getConfig(callsign);
    if (!config?.username || !config?.password) {
      return { success: false, message: "尚未配置 QRZ 账号和密码，请先填写并保存。" };
    }
    if (this.busyUploads.has(callsign) || this.manualUpload.has(callsign)) {
      return { success: false, message: "正在上传中，请稍候。" };
    }
    if (this.busyReconciles.has(callsign) || this.manualReconcile.has(callsign)) {
      return { success: false, message: "正在去重核对中，请等核对结束后再上传。" };
    }
    this.manualUpload.add(callsign);
    return {
      success: true,
      started: true,
      message: "已开始上传，请稍候…（上传和本地标记可能需要几分钟，期间可关闭本页，状态会自动刷新）",
      state: await this.getUiState(callsign),
    };
  }

  /** 设置页「去重核对」：只把请求排队并立即返回；核对与确认状态同步在常驻调度循环里执行。 */
  async uiReconcileNow(callsignRaw) {
    const callsign = normalizeCall(callsignRaw || "");
    const config = this.getConfig(callsign);
    if (!config?.username || !config?.password) {
      return { success: false, message: "尚未配置 QRZ 账号和密码，请先填写并保存。" };
    }
    if (this.busyUploads.has(callsign) || this.manualUpload.has(callsign)) {
      return { success: false, message: "正在上传中，请等上传结束后再去重核对。" };
    }
    if (this.busyReconciles.has(callsign) || this.manualReconcile.has(callsign)) {
      return { success: false, message: "去重核对正在进行，请稍候。" };
    }
    this.manualReconcile.add(callsign);
    return {
      success: true,
      started: true,
      message: "已开始去重核对并同步 QRZ 确认状态…（读取 QRZ 列表约 15 秒，写入本地约 1–3 分钟，期间可关闭本页，状态会自动刷新）",
      state: await this.getUiState(callsign),
    };
  }
}

function qrzPending(qso) {
  return qso.qrzQslSent !== "Y";
}

const pluginDefinition = {
  apiVersion: 2,
  name: PLUGIN_NAME,
  version: "1.2.1",
  minPluginApiVersion: "2.6.0",
  type: "utility",
  instanceScope: "global",
  description: "QRZ.com 日志簿网页上传：用 QRZ 账号密码登录（独立于内置 API 同步），支持每日定时上传本地未上传的 QSO。",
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
          case "reconcileNow": {
            const cs = requireBoundCallsign(requestContext, d);
            return provider.uiReconcileNow(cs);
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
