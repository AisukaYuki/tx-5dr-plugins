# tx5dr-qrz-web-upload

Upload local TX-5DR logbook QSOs to [QRZ Logbook](https://logbook.qrz.com/) using your **QRZ website account and password** — the same login you use in a browser — instead of the QRZ API. It registers its own logbook-sync provider (`qrz-web`) and is completely independent of the built-in `qrz-sync` plugin (which uses an API key); both can coexist.

> 中文说明见文末 [中文说明](#中文说明)。

## Features

- **Website login** — fetches the QRZ login page, completes QRZ's login handshake with your username and password, and reuses the resulting session cookies. If your account uses two-step verification, the 6-digit code can be entered in the settings page for the login test; it is used once and never stored.
- **Upload only** — sends every local QSO whose QRZ upload status (`qrzQslSent`) is not `Y`, as ADIF in batches of 200, with a multipart `POST https://logbook.qrz.com/adif`. When QRZ answers `status: ok`, those local records are marked `qrzQslSent = Y` (plus the upload date if it was missing).
- **No download, no reconciliation** — it never downloads QSOs, never reads the QRZ logbook list, and never writes `qrzQslReceived` / `qrzQslReceivedDate` (QRZ "confirmed" flags) into the local log. Confirmation statistics in TX-5DR are therefore based on LoTW only. Local QSOs that already exist on QRZ are simply skipped by QRZ's own duplicate check.
- **Daily schedule** — one automatic upload per day at the configured `HH:MM` (server local time), checked every 20 seconds. Leave the time empty to disable the daily run. If the time has already passed today when you save the settings, the first run is tomorrow; if the service was off at that time, the run catches up later the same day. State is tracked per local date, so one day never runs twice.
- **Interval schedule** — "every N hours" (`1`–`168`), independent of the daily time. `0` disables it. The countdown starts from the last upload attempt (`lastAttemptAt`) or, before any upload, from the moment the interval was saved/changed; both schedules can be enabled at the same time, and the master "Enable scheduled upload" switch controls both.
- **Manual controls** — Save settings, Test login, Upload now. An upload is queued and runs in the plugin's background loop, so the button returns immediately, the settings page may be closed, and the page auto-refreshes state every 5 seconds.

## Settings

The settings page is served inside the TX-5DR logbook-sync settings under the provider name **QRZ.com 网页上传**. It stores everything in the TX-5DR plugin data store under the normalized callsign of the operator:

| Field | Meaning |
| --- | --- |
| QRZ username | QRZ callsign or registered user name (used as the login name) |
| QRZ password | QRZ login password. After saving it is never sent back to the page; leave the field empty to keep the stored password |
| Daily upload time (server local time) | `HH:MM`, 24-hour clock; empty = daily run disabled |
| Upload every N hours | integer `1`–`168`; `0` = disabled |
| Enable scheduled upload | master switch for the daily and interval schedules |
| Two-step verification code | only shown/needed when "Test login" returns `twofactor_required`; not saved |

Buttons: **保存设置** (save), **测试登录** (test login), **立即上传** (upload now), **关闭** (close page).

Status area: configured/not configured, saved QRZ session or not, background busy chip, logbook callsign, local counts (`共 N 条，待上传 M 条`), last upload (manual / 每日定时 / 间隔定时 + result counts), last success, daily schedule state (`每天 HH:MM` — 今日已执行 / 今日待补跑 / 今日待执行 / 已关闭), interval schedule state (`每 N 小时` + last trigger time), and the last error if any.

## Permissions and requirements

- Permissions: `network`, `logbook:read`, `logbook:write`, `logbook:sync`.
- Minimum plugin API: **2.6.0** (TX-5DR 1.1.0 or newer; verified on 1.1.0 nightly, plugin API 2.8).
- No API key is needed and no other plugin is required. Built-in `qrz-sync` is not disturbed.
- **Platform support** — the plugin is plain ESM JavaScript with no native code or shell commands. It only uses Node.js ≥ 18 built-ins (`fetch`, `FormData`, `Blob`, `URLSearchParams`, `AbortSignal.timeout`) and `node:fs` / `node:path` / `node:url` with forward-slash URL paths, so the same code runs on Linux and Windows TX-5DR hosts. Host modules are located at runtime through `TX5DR_HOME`, `process.resourcesPath` / `app.asar`, the executable path or ancestors of the plugin directory, so it does not depend on a fixed install path. (Verified on Linux; the same files pass Node 24 on Windows.)
- Uses QRZ's public website endpoints (`www.qrz.com/login`, `/login-handshake`, `logbook.qrz.com/logbook`, `logbook.qrz.com/adif`). The web login flow is not an officially documented API; if QRZ changes its login page or upload form, the plugin may need an update.

## Data storage and privacy

- Settings, session cookies and runtime state live only on your host in `<TX-5DR data dir>/plugin-data/tx5dr-qrz-web-upload/global.json` (normally `/var/lib/tx5dr/plugin-data/tx5dr-qrz-web-upload/global.json`), readable only by the TX-5DR service account. This repository contains no credentials.
- **The QRZ password is stored in plain text** in that local file, because it has to be sent to QRZ's login endpoint. It is never returned to the settings page, never logged, and is only sent to `qrz.com`. Session cookies are kept locally and reused until they stop working. Saving changed credentials discards the saved session. The two-factor code is never stored. Limit host access accordingly.
- Logs written by the plugin mention counts, batch numbers and error texts — not passwords or cookies.

## Notes

- Only local QSOs with `qrzQslSent !== "Y"` are candidates for upload.
- QRZ processes uploaded ADIF batches asynchronously ("We will now process these records and insert them into your logbook…"). The local status is set as soon as QRZ accepts the upload; the QRZ logbook list may lag behind for a short while.
- An upload sends one ADIF file per batch of 200 QSOs; each batch is marked locally right after QRZ accepts it, so an interrupted upload can be resumed by clicking again without producing duplicates.
- If your TX-5DR logbook was never uploaded and you also use the API `qrz-sync` plugin, disable auto-upload in one of them to avoid double uploads.
- Upgrading from an older version of this plugin: previously stored Reconcile / confirmation fields in the plugin state are simply ignored from v2.0.0 on; nothing is deleted from the local log automatically by this plugin.

## Log lines to look for

- `[Plugin:tx5dr-qrz-web-upload] QRZ.com 网页上传插件已加载（provider id=qrz-web）`
- `[LogbookSyncHost] Logbook sync provider registered { id: 'qrz-web', … }`
- `开始上传 BG5XXX: 待上传 N 条（本地共 M 条）` / `批次 k: 200 条 → …uploaded successfully…` / `上传结束 BG5XXX: uploaded=… failed=…`
- `每日定时上传 BG5XXX: …` / `间隔定时上传 BG5XXX: …`

## 中文说明

**tx5dr-qrz-web-upload（QRZ.com 网页上传）** 使用你的 QRZ **网站账号和密码**（等同于在浏览器登录 logbook.qrz.com），把本地 TX-5DR 日志中尚未上传的 QSO 以 ADIF 批量上传到 QRZ Logbook；不需要 QRZ API Key，独立于内置的 API 版 `qrz-sync`（两者可同时保留）。

- **只上传**：本地 `qrzQslSent !== "Y"` 的 QSO，每 200 条一批，multipart POST 到 `logbook.qrz.com/adif`；QRZ 返回 `status: ok` 后立即把本批记录标记为已上传（`qrzQslSent=Y` 并补日期）。
- **不下载、不核对**：不读取 QRZ 日志簿列表、不做去重核对，也不写入 `qrzQslReceived` / `qrzQslReceivedDate` 等 QRZ 确认标记——TX-5DR 的确认统计因此只统计 LoTW。QRZ 上已有的记录由 QRZ 自己的去重机制忽略。
- **每日定时**：按设置的 HH:MM（服务器本地时间）每天自动上传一次；留空表示关闭每日定时。保存时若当天该时刻已过，则从次日开始；到点时服务未运行会在当天晚些时候补跑。每日最多自动一次。
- **间隔定时**：可另设「每隔 N 小时」（1–168，0 关闭），与每日定时相互独立、可同时生效。倒计时以上次上传尝试时间（`lastAttemptAt`）为起点；尚未上传过时从保存/修改间隔设置的那一刻起算。总开关「启用定时上传」同时管两项。
- **后台执行**：上传在插件后台循环里排队执行，点「立即上传」后按钮立即返回，可关闭设置页，状态每 5 秒自动刷新。
- **平台兼容**：纯 ESM JavaScript，无原生代码、无 shell 命令，只用 Node ≥18 内置能力（fetch/FormData/Blob/URLSearchParams/AbortSignal.timeout 及 fs/path/url），Linux 与 Windows 的 TX-5DR 宿主都能运行；宿主模块按 `TX5DR_HOME`、`process.resourcesPath`/`app.asar`、可执行文件或插件目录逐级查找，不依赖固定安装路径。（已在 Linux 上运行验证；同一份代码通过 Windows Node 24 的本地测试。）

**设置项**：QRZ 用户名、密码（保存后不回显，留空表示不改）、每日定时时间（可留空）、每隔多少小时（1–168，0 关闭）、启用定时上传（总开关）、两步验证码（仅「测试登录」需要、不保存）。页面在日志同步设置的「QRZ.com 网页上传」提供方页里。

**使用步骤**：安装并启用插件 → 打开日志同步设置里的「QRZ.com 网页上传」→ 填账号密码与定时（每日 HH:MM 和/或间隔 N 小时）→ 保存设置 → 测试登录（如需两步验证码按提示填）→ 点「立即上传」或等待定时触发。

**存储与隐私**：账号、密码、会话 Cookie 只保存在本机 `<TX-5DR 数据目录>/plugin-data/tx5dr-qrz-web-upload/global.json`（仅 TX-5DR 服务账号可读）。由于登录接口需要明文，密码在该文件中为明文存储，但不会回显到页面、不会写日志、只会发往 qrz.com；两步验证码不保存。更改账号密码会清除已存会话。请自行限制宿主机访问权限。

**权限**：`network`、`logbook:read`、`logbook:write`、`logbook:sync`；最低插件 API 2.6.0。
