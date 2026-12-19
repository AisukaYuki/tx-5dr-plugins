(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const el = {
    chipConfigured: $("chipConfigured"),
    chipSession: $("chipSession"),
    chipBusy: $("chipBusy"),
    username: $("username"),
    password: $("password"),
    passwordHint: $("passwordHint"),
    scheduleTime: $("scheduleTime"),
    enabled: $("enabled"),
    twofaRow: $("twofaRow"),
    twofactorCode: $("twofactorCode"),
    btnSave: $("btnSave"),
    btnTest: $("btnTest"),
    btnUpload: $("btnUpload"),
    btnReconcile: $("btnReconcile"),
    btnClose: $("btnClose"),
    message: $("message"),
    stCallsign: $("stCallsign"),
    stCounts: $("stCounts"),
    stLast: $("stLast"),
    stSuccess: $("stSuccess"),
    stSchedule: $("stSchedule"),
    stReconcile: $("stReconcile"),
    stReceived: $("stReceived"),
    stError: $("stError"),
  };

  let callsign = "";
  let state = null;
  let busyAction = ""; // "" | "save" | "test" | "upload" | "reconcile"
  let formFilled = false;
  let resizeTimer = null;
  let pollTimer = null;

  function invoke(action, data) {
    const payload = Object.assign({ callsign }, data && typeof data === "object" ? data : {});
    return window.tx5dr.invoke(action, payload);
  }

  function errText(e) {
    if (!e) return "未知错误";
    if (typeof e === "string") return e;
    return e.message || String(e);
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function dateKey(d) {
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  function fmtTime(ms) {
    if (!ms) return "—";
    try {
      return new Date(ms).toLocaleString("zh-CN", { hour12: false });
    } catch (e) {
      return new Date(ms).toISOString();
    }
  }

  function triggerLabel(t) {
    if (t === "scheduled") return "定时";
    if (t === "manual") return "手动";
    return "";
  }

  function scheduleResize() {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      resizeTimer = null;
      try {
        const h = Math.ceil(document.documentElement.scrollHeight);
        if (h > 0 && typeof window.tx5dr.resize === "function") window.tx5dr.resize(h);
      } catch (e) {
        /* ignore */
      }
    }, 40);
  }

  function showMessage(text, kind) {
    if (!text) {
      el.message.hidden = true;
      el.message.textContent = "";
      return;
    }
    el.message.hidden = false;
    el.message.className = "qw-msg qw-msg--" + (kind || "info");
    el.message.textContent = String(text);
    scheduleResize();
  }

  function setBusy(action) {
    busyAction = action || "";
    updateButtons();
  }

  function updateButtons() {
    const busy = busyAction !== "";
    const remoteBusy = !!(state && state.busy);
    const remoteReconciling = !!(state && state.reconciling);
    const lockActions = busy || remoteBusy || remoteReconciling;
    el.btnSave.disabled = busy;
    el.btnTest.disabled = lockActions;
    el.btnUpload.disabled = lockActions;
    el.btnReconcile.disabled = lockActions;
    el.btnSave.textContent = busyAction === "save" ? "保存中…" : "保存设置";
    el.btnTest.textContent = busyAction === "test" ? "登录中…" : "测试登录";
    el.btnUpload.textContent = busyAction === "upload" ? "上传中…" : "立即上传";
    el.btnReconcile.textContent = busyAction === "reconcile" ? "核对中…" : "去重核对";
    const uploading = remoteBusy || busyAction === "upload";
    const reconciling = remoteReconciling || busyAction === "reconcile";
    el.chipBusy.hidden = !(uploading || reconciling);
    if (!el.chipBusy.hidden) el.chipBusy.textContent = uploading ? "上传中…" : "核对中…";
  }

  function fillForm(st, force) {
    if (force || !formFilled) {
      el.username.value = st.username || "";
      el.scheduleTime.value = st.scheduleTime || "09:00";
      el.enabled.checked = st.enabled !== false;
      el.password.value = "";
      formFilled = true;
    }
    el.password.placeholder = st.hasPassword ? "已保存，留空表示不修改" : "QRZ 登录密码";
    el.passwordHint.textContent = st.hasPassword ? "已保存" : "";
  }

  function collectForm() {
    return {
      username: el.username.value.trim(),
      password: el.password.value,
      scheduleTime: el.scheduleTime.value || "09:00",
      enabled: !!el.enabled.checked,
      twofactorCode: el.twofactorCode.value.trim(),
    };
  }

  function renderState(st) {
    state = st;
    fillForm(st, false);

    el.chipConfigured.textContent = st.configured ? "已配置" : "未配置";
    el.chipConfigured.className = "tx5dr-chip qw-chip" + (st.configured ? " tx5dr-chip--success" : "");

    el.chipSession.textContent = st.sessionSaved ? "QRZ 会话：已保存" : "QRZ 会话：未保存";
    el.chipSession.className = "tx5dr-chip qw-chip" + (st.sessionSaved ? " tx5dr-chip--success" : "");

    el.stCallsign.textContent = st.callsign ? "日志簿呼号 " + st.callsign : "";

    if (st.totalCount === null || st.totalCount === undefined) {
      el.stCounts.textContent = "—";
    } else {
      el.stCounts.textContent = "共 " + st.totalCount + " 条，待上传 " + (st.pendingCount === null || st.pendingCount === undefined ? "—" : st.pendingCount) + " 条";
    }

    if (st.lastAttemptAt) {
      const label = triggerLabel(st.lastTrigger);
      el.stLast.textContent =
        fmtTime(st.lastAttemptAt) +
        (label ? " · " + label : "") +
        " · 成功 " + (st.lastUploaded || 0) + " 条 / 失败 " + (st.lastFailed || 0) + " 条";
    } else {
      el.stLast.textContent = "—";
    }

    el.stSuccess.textContent = st.lastSuccessAt ? fmtTime(st.lastSuccessAt) : "—";

    let sched = st.enabled ? "每天 " + (st.scheduleTime || "09:00") : "已关闭";
    if (st.enabled) {
      const today = dateKey(new Date());
      if (st.lastRunDate === today) {
        sched += "（今日已执行）";
      } else {
        const parts = String(st.scheduleTime || "09:00").split(":");
        const target = Number(parts[0]) * 60 + Number(parts[1] || 0);
        const now = new Date();
        const nowMin = now.getHours() * 60 + now.getMinutes();
        sched += nowMin >= target ? "（今日待补跑）" : "（今日待执行）";
      }
    }
    el.stSchedule.textContent = sched;

    if (st.lastReconcileError) {
      el.stReconcile.textContent = fmtTime(st.lastReconcileFinishedAt || st.lastReconcileAt) + " · 失败：" + st.lastReconcileError;
    } else if (st.lastReconcileAt) {
      let rec =
        fmtTime(st.lastReconcileAt) +
        " · QRZ 命中 " + (st.lastReconcileMatched || 0) + " 条，本地标记 " + (st.lastReconcileUpdated || 0) + " 条，未找到 " + (st.lastReconcileUnmatched || 0) + " 条";
      if (st.lastReconcileConfirmError) {
        rec += " · 确认同步失败：" + st.lastReconcileConfirmError;
      } else if (st.lastReconcileConfirmedRows) {
        rec += " · QRZ 已确认 " + st.lastReconcileConfirmedRows + " 条，匹配 " + (st.lastReconcileConfirmMatched || 0) + " 条，新标记已确认 " + (st.lastReconcileConfirmUpdated || 0) + " 条";
      }
      el.stReconcile.textContent = rec;
    } else {
      el.stReconcile.textContent = "—";
    }

    el.stReceived.textContent = st.receivedCount === null || st.receivedCount === undefined ? "—" : String(st.receivedCount);

    if (st.lastError) {
      el.stError.hidden = false;
      el.stError.textContent = "最近错误：" + st.lastError;
    } else {
      el.stError.hidden = true;
      el.stError.textContent = "";
    }

    updateButtons();
    scheduleResize();
  }

  async function refresh() {
    if (busyAction) return;
    try {
      const st = await invoke("getState", {});
      if (st) renderState(st);
    } catch (e) {
      /* 页面关闭/短暂失败时忽略 */
    }
  }

  async function onSave() {
    if (busyAction) return;
    const payload = collectForm();
    setBusy("save");
    try {
      const r = await invoke("saveConfig", payload);
      if (r && r.state) {
        renderState(r.state);
        fillForm(r.state, true);
      }
      showMessage(r && r.message ? r.message : r && r.success ? "设置已保存。" : "保存失败。", r && r.success ? "success" : "danger");
    } catch (e) {
      showMessage("保存失败：" + errText(e), "danger");
    } finally {
      setBusy("");
    }
  }

  async function onTest() {
    if (busyAction) return;
    const payload = collectForm();
    setBusy("test");
    showMessage("正在用 QRZ 网页登录流程验证账号…", "info");
    try {
      const r = await invoke("testConnection", payload);
      if (r && r.state) {
        renderState(r.state);
        fillForm(r.state, true);
      }
      if (r && r.needTwoFactor) {
        el.twofaRow.hidden = false;
        showMessage((r.message || "需要两步验证码") + " 请输入两步验证码后再次点击“测试登录”。", "danger");
        try {
          el.twofactorCode.focus();
        } catch (e) {
          /* ignore */
        }
        scheduleResize();
      } else if (r && r.success) {
        el.twofaRow.hidden = true;
        el.twofactorCode.value = "";
        el.password.value = "";
        showMessage(r.message || "登录成功。", "success");
        scheduleResize();
      } else {
        showMessage(r && r.message ? r.message : "登录测试失败。", "danger");
      }
    } catch (e) {
      showMessage("登录测试失败：" + errText(e), "danger");
    } finally {
      setBusy("");
    }
  }

  async function onUpload() {
    if (busyAction) return;
    setBusy("upload");
    showMessage("正在提交上传请求…", "info");
    try {
      const r = await invoke("uploadNow", {});
      if (r && r.state) renderState(r.state);
      if (r && r.started) {
        showMessage(r.message || "已开始上传，请稍候…", "info");
      } else {
        showMessage(r && r.message ? r.message : r && r.success ? "上传完成。" : "上传失败。", r && r.success ? "success" : "danger");
      }
      refresh();
    } catch (e) {
      showMessage("上传失败：" + errText(e), "danger");
    } finally {
      setBusy("");
    }
  }

  async function onReconcile() {
    if (busyAction) return;
    setBusy("reconcile");
    showMessage("正在提交去重核对请求…", "info");
    try {
      const r = await invoke("reconcileNow", {});
      if (r && r.state) renderState(r.state);
      if (r && r.started) {
        showMessage(r.message || "已开始去重核对…", "info");
      } else {
        showMessage(r && r.message ? r.message : r && r.success ? "去重核对完成。" : "去重核对失败。", r && r.success ? "success" : "danger");
      }
      refresh();
    } catch (e) {
      showMessage("去重核对失败：" + errText(e), "danger");
    } finally {
      setBusy("");
    }
  }

  async function init() {
    try {
      await window.tx5dr.ready;
    } catch (e) {
      /* ignore */
    }
    const params = window.tx5dr.params || {};
    callsign = String(params.callsign || "").trim();
    if (!callsign) {
      showMessage("无法确定当前日志簿呼号（页面参数缺少 callsign）。请从“同步”菜单的“设置”进入本页面。", "danger");
    }

    el.btnSave.addEventListener("click", onSave);
    el.btnTest.addEventListener("click", onTest);
    el.btnUpload.addEventListener("click", onUpload);
    el.btnReconcile.addEventListener("click", onReconcile);
    el.btnClose.addEventListener("click", function () {
      try {
        if (typeof window.tx5dr.requestClose === "function") window.tx5dr.requestClose();
      } catch (e) {
        /* ignore */
      }
    });
    el.password.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        onSave();
      }
    });
    el.twofactorCode.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter") {
        ev.preventDefault();
        onTest();
      }
    });
    window.addEventListener("resize", scheduleResize);

    if (callsign) {
      await refresh();
      pollTimer = setInterval(refresh, 5000);
    }
    updateButtons();
    scheduleResize();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
