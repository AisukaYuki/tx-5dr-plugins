# tx5dr-qrz-web-upload

Upload local TX-5DR logbook QSOs to [QRZ Logbook](https://logbook.qrz.com/) using your **QRZ website account and password** — the same login you use in a browser — instead of the QRZ API. It registers its own logbook-sync provider (`qrz-web`) and is completely independent of the built-in `qrz-sync` plugin (which uses an API key); both can coexist.

> 中文说明见文末 [中文说明](#中文说明)。

## Features

- **Website login** — fetches the QRZ login page, completes QRZ's login handshake with your username and password, and reuses the resulting session cookies. If your account uses two-step verification, the 6-digit code can be entered in the settings page for the login test; it is used once and never stored.
- **Upload (upload only, never downloads)** — sends every local QSO whose QRZ upload status (`qrzQslSent`) is not `Y`, as ADIF in batches of 200, with a multipart `POST https://logbook.qrz.com/adif`. When QRZ answers `status: ok`, those local records are marked `qrzQslSent = Y` (plus the upload date if it was missing).
- **De-duplication reconciliation** — reads the complete QRZ logbook list (the web logbook's `getlist` AJAX, 200 rows per page) and matches it against local QSOs: same callsign, start time within the same minute (±5 s / +65–185 s tolerance window for rig-clock skew), frequency within 20 kHz, and a compatible mode group (`SSB/USB/LSB`, `MFSK/FT4`, `FM/NFM`). Local QSOs that already exist on QRZ are marked as uploaded locally without uploading them again. It runs automatically before each upload and on demand.
- **Confirmation sync** — from the same QRZ list, every record shown as **Confirmed** (including LoTW confirmations) that matches a local QSO is written back locally as `qrzQslReceived = Y` with the confirmation date (`qrzQslReceivedDate`).
- **Daily schedule** — one automatic run per day at the configured `HH:MM` (server local time), checked every 20 seconds. If the time has already passed today when you save the settings, the first run is tomorrow. State is tracked per local date, so one day never runs twice.
- **Manual controls** — Save settings, Test login, Upload now, Reconcile now. Long operations (full upload, a 5,000-row reconcile takes a couple of minutes) are queued and executed in the plugin's background loop, so the buttons return immediately, the settings page may be closed, and the page auto-refreshes state every 5 seconds.

## Settings

The settings page is served inside the TX-5DR logbook-sync settings under the provider name **QRZ.com 网页上传** (`QRZ.com Web Upload`). It stores everything in the TX-5DR plugin data store under the normalized callsign of the operator:

| Field | Meaning |
| --- | --- |
| QRZ username | QRZ callsign or registered user name (used as the login name) |
| QRZ password | QRZ login password. After saving it is never sent back to the page; leave the field empty to keep the stored password |
| Daily upload time (server local time) | `HH:MM`, 24-hour clock |
| Enable daily scheduled upload | on / off (on by default once saved) |
| Two-step verification code | only shown/needed when "Test login" returns `twofactor_required`; not saved |

Buttons: **保存设置** (save), **测试登录** (test login), **立即上传** (upload now), **去重核对** (reconcile against QRZ; read-only on the QRZ side — marks local status only), **关闭** (close page).

Status area: configured/not configured, saved QRZ session or not, background busy chip, logbook callsign, local counts (`共 N 条，待上传 M 条`), local confirmed count (`本地已确认`), last upload (manual/scheduled + result counts), last success, daily schedule state (每天 HH:MM — 今日已执行 / 待补跑 / 待执行), last reconcile summary (QRZ rows read, matched/updated, `QRZ 已确认 N 条，匹配 M 条，新标记已确认 K 条`), and the last error if any.

## Permissions and requirements

- Permissions: `network`, `logbook:read`, `logbook:write`, `logbook:sync`.
- Minimum plugin API: **2.6.0** (TX-5DR 1.1.0 or newer; verified on 1.1.0 nightly, plugin API 2.8).
- No API key is needed and no other plugin is required. Built-in `qrz-sync` is not disturbed.
- Uses QRZ's public website endpoints (`www.qrz.com/login`, `/login-handshake`, `logbook.qrz.com/logbook`, `logbook.qrz.com/adif`). The web login flow is not an officially documented API; if QRZ changes its login page or upload form, the plugin may need an update.

## Data storage and privacy

- Settings, session cookies and runtime state live only on your host in `<TX-5DR data dir>/plugin-data/tx5dr-qrz-web-upload/global.json` (normally `/var/lib/tx5dr/plugin-data/tx5dr-qrz-web-upload/global.json`), readable only by the TX-5DR service account. This repository contains no credentials.
- **The QRZ password is stored in plain text** in that local file, because it has to be sent to QRZ's login endpoint. It is never returned to the settings page, never logged, and is only sent to `qrz.com`. Session cookies are kept locally and reused until they stop working. Saving changed credentials discards the saved session. The two-factor code is never stored. Limit host access accordingly.
- Logs written by the plugin mention counts, batch numbers and error texts — not passwords or cookies.

## Notes

- Only local QSOs with `qrzQslSent !== "Y"` are candidates for upload. If your logbook already has many QSOs that were uploaded manually on the QRZ website before this plugin existed, run **去重核对** once: it marks all of them locally as uploaded (and also syncs the QRZ confirmation flags) without sending anything.
- QRZ processes uploaded ADIF batches asynchronously ("We will now process these records and insert them into your logbook…"). The local status is set as soon as QRZ accepts the upload; the QRZ logbook list may lag behind for a short while.
- An upload sends one ADIF file per batch of 200 QSOs; each batch is marked locally right after QRZ accepts it, so an interrupted upload can be resumed by clicking again without producing duplicates.
- If your TN logbook was never uploaded and you use the API `qrz-sync` plugin too, disable auto-upload in one of them to avoid double uploads.

## Log lines to look for

- `[Plugin:tx5dr-qrz-web-upload] QRZ.com 网页上传插件已加载（provider id=qrz-web）`
- `[LogbookSyncHost] Logbook sync provider registered { id: 'qrz-web', … }`
- `开始上传 BG5XXX: 待上传 N 条（本地共 M 条）` / `批次 k: 200 条 → …uploaded successfully…`
- `已向 QRZ 确认状态：…（QRZ 已确认 N 条 / DXCC n）… 本次新标记“已确认” K 条`

## 中文说明

**tx5dr-qrz-web-upload（QRZ.com 网页上传）** 使用你的 QRZ **网站账号和密码**（等同于在浏览器登录 logbook.qrz.com），把本地 TX-5DR 日志中尚未上传的 QSO 以 ADIF 批量上传到 QRZ Logbook；不需要 QRZ API Key，独立于内置的 API 版 `qrz-sync`（两者可同时保留）。

- **只上传、不下载。**
- **上传**：本地 `qrzQslSent !== "Y"` 的 QSO，每 200 条一批，multipart POST 到 `logbook.qrz.com/adif`；QRZ 返回 `status: ok` 后立即把本批记录标记为已上传（`qrzQslSent=Y` 并补日期）。
- **去重核对**：读取 QRZ 日志簿网页列表（getlist，全部页），按「呼号 + 同一分钟（对电台时钟误差留了余量）+ 频率 ±20 kHz + 兼容的模式组」与本地全部 QSO 匹配；QRZ 上已有的直接在本地标记为已上传（不再重复上传，也不改 QRZ 数据）。每次上传前自动做一次，也可手动点「去重核对」。
- **确认状态同步**：同一份列表里 QRZ 已确认（Confirmed，含 LoTW 确认）的 QSO，匹配到本地后写入确认标记和确认日期（`qrzQslReceived=Y`、`qrzQslReceivedDate`）。
- **每日定时**：按设置的 HH:MM（服务器本地时间）每天自动跑一次；保存时若当天该时刻已过，则从次日开始。每日最多自动一次。
- **后台执行**：上传/核对在插件后台循环里跑，按钮立刻返回，可关闭设置页，状态每 5 秒自动刷新（一次全量核对约 2 分钟）。

**设置项**：QRZ 用户名、密码（保存后不回显，留空表示不改）、每日定时时间、启用定时开关、两步验证码（仅「测试登录」需要、不保存）。页面在日志同步设置的「QRZ.com 网页上传」提供方页里。

**使用步骤**：安装并启用插件 → 打开日志同步设置里的「QRZ.com 网页上传」→ 填账号密码与定时 → 保存设置 → 测试登录（如需两步验证码按提示填）→ 点「立即上传」或等每日定时。若此前曾在 QRZ 网页手动上传过很多 QSO，先点一次「去重核对」，本地状态会自动对齐。

**存储与隐私**：账号、密码、会话 Cookie 只保存在本机 `<TX-5DR 数据目录>/plugin-data/tx5dr-qrz-web-upload/global.json`（仅 TX-5DR 服务账号可读）。由于登录接口需要明文，密码在该文件中为明文存储，但不会回显到页面、不会写日志、只会发往 qrz.com；两步验证码不保存。更改账号密码会清除已存会话。请自行限制宿主机访问权限。

**权限**：`network`、`logbook:read`、`logbook:write`、`logbook:sync`；最低插件 API 2.6.0。
