# tx5dr-wwa — World Wide Award panel

A TX-5DR main-page panel (right column, `main-right` slot) for the **World Wide Award** (WWA) event on [hamaward.cloud](https://hamaward.cloud/). It mirrors the layout of `tx5dr-dx-spots` but shows WWA-specific data: **OnAir special stations** and **DX cluster spots** parsed from the award's own page, a **worked-today check** against your local TX-5DR logbook by band and mode, and your **official score** from hamaward.cloud.

> 中文说明见下。

## What it shows

- **Chips**: today's not-worked targets, worked-today targets, OnAir count, spot count.
- **Source line**: whether the hamaward.cloud award page and the score page were read successfully.
- **My today**: locally computed cells / points / special stations worked today (WWA counts once per day per band and per mode), plus the number of local QSOs read.
- **Official score**: rank / total, points, QSO count, modes and bands read from the hamaward.cloud score page (tab 4) for your callsign.
- **Tabs**: All / Not worked today / Worked today, "OnAir only" checkbox, band and mode selects (incl. a combined `DIGI` filter), and a free-text search over call / operator / spotter / comment.
- **Rows**: callsign (click opens QRZ.com; the call itself is an `<a>`), frequency in MHz (spots only), band + mode, a **today worked / not worked** badge, and the spot time (UTC). Second line: `OnAir` / `Spot` tag, operator call (OnAir), spotter call and comment (spots). Third line: **every band + mode cell already worked with that callsign today** (e.g. `Worked today: 40m FT8 · 40m FT4`, or `none`), regardless of the row's own band/mode. WWDigi-style cues: a row already worked today has its callsign struck through; a callsign never worked before carries a `New call` badge; otherwise `New on band` appears when this band is new for that call.
- **QSY**: clicking a DX cluster spot row tunes the radio to the spot frequency (the same runtime hook as the DX Spots plugin). OnAir rows have no frequency so they are not clickable; tune manually or wait for a spot.

## How it works

- Reads `https://hamaward.cloud/aw<code>?iframe=1&nojs=0&activator_call=WWA&awdwlbt=0` (award page: OnAir list + DX cluster spots) and the hunter score page `...&tab=4&score=1&callsign=<call>&country=&score_name=all_mix`.
- The award page is plain server-rendered HTML; the plugin parses it with regular expressions (no DOM, no browser).
  - OnAir rows: `award_log_online_user_callsign_container` blocks → callsign (QRZ link), band text (`40 FT8`), operator in parentheses.
  - Spot rows: `cluster-resp-table-row` blocks → spotter, DX call, kHz, UTC time, source icons, comment. Mode is inferred from the comment or the frequency (same mode table as DX Spots).
- **Award code**: default `471` (WWA 2027). For WWA 2026 use `405`. `awardCode` is a plugin setting so you can follow the next edition without a code change. If the award has not started yet, the page is a generic landing page; the panel then shows the idle text instead of an empty list.
- **Worked-today check**: reads `ctx.logbook.forCallsign(call).readQsoSnapshot()` for all operator callsigns of this TX-5DR instance (permission `logbook:read`), converts frequency (Hz) to band and mode/submode to CW / SSB / FT8 / FT4 / FT2 / RTTY / PSK, and caches the result for 10 s. "Today" is the UTC day, matching WWA rules. A `DIGI`/unknown mode match checks every digital mode in that band.
- Refresh: award page every `refreshSeconds` (default 90 s, range 15–600) via a TX-5DR timer; score page every `scoreRefreshMinutes` (default 15 min, range 5–1440). The panel polls `getState` every 5 s and the **Refresh** button reloads everything immediately.
- No third-party npm packages, no build step: plain ES modules; HTTP through the global `fetch`, UI through the standard `window.tx5dr` bridge. Works on the same platforms as TX-5DR's web UI (Linux / Windows / macOS).

## Settings

| Key | Default | Description |
| --- | --- | --- |
| `callsign` | *(empty)* | Callsign for the official hamaward.cloud score. Empty = first TX-5DR operator callsign. |
| `awardCode` | `471` | Number after `/aw` in hamaward.cloud URLs (WWA 2027 = 471, WWA 2026 = 405). |
| `refreshSeconds` | `90` | How often to re-read OnAir + spots (15–600 s). |
| `scoreRefreshMinutes` | `15` | How often to re-read the official score page (5–1440 min). |

## Permissions

`network` (hamaward.cloud) and `logbook:read` (worked-today check). Nothing is uploaded or sent elsewhere; no credentials are stored.

## Files

```text
tx5dr-wwa/
  package.json          # official-style tx5drPlugin metadata
  tx5dr-plugin.json     # runtime manifest (schemaVersion 1)
  index.mjs             # plugin backend: fetch, parse, state, panel + page handler
  wwa-parse.mjs         # pure HTML parsers (OnAir, spots, score totals, band/mode helpers)
  ui/wwa.html|css|js    # panel page (window.tx5dr bridge, textContent only)
  locales/en.json|zh.json
  README.md
```

## Install

Copy this directory to `/var/lib/tx5dr/plugins/` on the TX-5DR host, `chown -R tx5dr:tx5dr` it, restart `tx5dr`, then enable **WWA** in the plugin manager. A new plugin is installed but inactive until enabled. The panel appears in the right column of the main page. In the plugin settings set your callsign (if different from the operator) and the award code (`471` for WWA 2027, `405` for WWA 2026).

## Activation log

```text
[Plugin:tx5dr-wwa] WWA panel installed { version: '1.1.0', callsign: '…', awardCode: '471', refreshSeconds: 90, scoreRefreshMinutes: 15 }
```

If the score page cannot be read, the panel shows `officialError` but keeps the OnAir / spot data. If the award page is temporary unreachable the last data is kept and the error appears after the Refresh button.

## Compatibility

- Requires TX-5DR plugin API **2.6.0** or newer (`minPluginApiVersion: 2.6.0`, apiVersion 2, `type: utility`, `instanceScope: global`).
- No platform-specific code. Uses the host's `DigitalRadioEngine` (resolved at runtime) only for QSY; when the export cannot be found, QSY is disabled and the rest of the panel works.
- Tested against TX-5DR 1.1.0 / 1.1.1 nightly on Linux (x64) with a Yaesu FT-891.

## Notes

- WWA 2027 rules (from hamaward.cloud/wwa/rules): 1–31 January 2027 UTC; 80/40/20/15/10 m; CW / SSB / DIGI (FT8, FT4, FT2, RTTY, PSK); points CW 10, SSB 5, FT8/FT4/FT2 2, RTTY/PSK 5; a special station counts once per day on each band and mode; minimum 100 points for the award. The panel's band list still includes all HF bands (160–10 m) because real WWA pages list stations on 30/17/12 m as well.
- hamaward.cloud can be very slow: the aw426 award page is ~420 KB and sometimes takes ten minutes to stream completely. The plugin's HTTP timeout is 15 minutes; a failed fetch keeps the last good data, and a new fetch is not started while the previous one is still running. Requests must carry a browser-like `User-Agent` (Node's default `node` UA is rejected with HTTP 403).
- **Daily marking is per specific mode** (v1.1.0): FT8, FT4, FT2, RTTY, PSK, CW and SSB are tracked separately, so a 40m FT8 contact only makes the 40m FT8 cell worked today; a 40m FT4 row stays "not worked" until you work FT4 too. The per-call cell list on every row still shows today's contacts in all modes, so CW / SSB / RTTY / PSK hunting is covered as well.

---

# 中文说明

主页右栏（`main-right`）的 **World Wide Award**（WWA，[hamaward.cloud](https://hamaward.cloud/)）面板。界面风格照 `tx5dr-dx-spots`，数据换成了 WWA 自己的：活动页上的 **OnAir 特设台** 与 **DX 集群 spot**、按波段和模式对照本地日志的 **今日是否已通联**，以及官网的 **正式成绩**。

## 面板内容

- **统计胶囊**：今日未通、今日已通、OnAir 数量、spot 数量。
- **数据源行**：hamaward 活动页、成绩页是否读取成功。
- **本地今日**：今天在本地日志里已通的「格数 / 积分 / 特设台个数」（WWA 每个特设台每天每波段每模式只算一次），以及读到的本地 QSO 总数。
- **官网成绩**：读成绩页（tab 4）得到的名次 / 总人数、积分、QSO、模式数、波段数。
- **页签与过滤**：全部 / 今日未通 / 今日已通，只看 OnAir 复选框，波段与模式下拉（含合并的 `DIGI`），呼号 / 操作员 / spotter / 备注的搜索框。
- **列表行**：呼号（点击打开 QRZ.com）、频率（仅 spot）、波段 + 模式、**今日已通 / 今日未通**徽标、时间（UTC）；第二行是 `OnAir` / `Spot` 标签、操作员（OnAir）、spotter 与备注（spot）；第三行是**该呼号今天已经通过的「波段 模式」格**（如「今日已通 40m FT8 · 40m FT4」，没有则显示「无」），与当前行的波段/模式无关，方便一眼看到这个台今天还差哪格。参考 WWDigi 的提示方式：今日已通的行呼号加删除线弱化；从未通联过的呼号显示「新呼号」徽标，否则在此前没通过的波段上显示「本波段新台」。
- **点击 QSY**：点击 DX spot 行把电台转到该频率（与 DX Spots 插件同一个运行时钩子）。OnAir 没有频率，不能点击转频。

## 实现要点

- 读取 `https://hamaward.cloud/aw<编号>?iframe=1&nojs=0&activator_call=WWA&awdwlbt=0`（活动页：OnAir 列表 + DX 集群 spot）和成绩页 `...&tab=4&score=1&callsign=<呼号>&country=&score_name=all_mix`。
- 活动页是服务端直接输出的 HTML，插件用正则解析（不用 DOM、不用浏览器）：
  - OnAir：`award_log_online_user_callsign_container` 块 → 呼号（QRZ 链接）、`40 FT8` 这样的波段文本、括号里的操作员；
  - Spot：`cluster-resp-table-row` 行 → spotter、DX 呼号、kHz、UTC 时间、来源图标、备注；模式从备注或频率推断（与 DX Spots 相同的模式表）。
- **活动编号**：默认 `471`（WWA 2027），WWA 2026 用 `405`。放在插件设置里，下届不用改代码。活动未开始时页面只是通用落地页，面板会显示未开始的提示而不是空列表。
- **今日已通判定**：对 TX-5DR 所有操作员呼号调用 `ctx.logbook.forCallsign(呼号).readQsoSnapshot()`（权限 `logbook:read`），把频率 Hz 换算成波段、mode/submode 归一成 CW / SSB / FT8 / FT4 / FT2 / RTTY / PSK，结果缓存 10 秒。「今天」按 UTC 日期，与 WWA 规则一致；`DIGI` / 未知模式会匹配该波段下所有数字模式。
- 刷新：活动页每 `refreshSeconds`（默认 90 秒，15–600）由 TX-5DR 定时器拉一次；成绩页每 `scoreRefreshMinutes`（默认 15 分钟，5–1440）。页面每 5 秒 `getState`，**刷新**按钮会立即把两者与本地日志全部重读。
- 纯 ES 模块，无第三方 npm 依赖，无构建步骤；HTTP 用全局 `fetch`，界面走标准的 `window.tx5dr` 桥。与 TX-5DR 网页端支持同样的平台（Linux / Windows / macOS）。

## 设置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `callsign` | （空） | 查询官网成绩用的呼号；留空 = TX-5DR 第一个操作员呼号。 |
| `awardCode` | `471` | hamaward.cloud 网址 `/aw` 后的数字（WWA 2027 = 471，WWA 2026 = 405）。 |
| `refreshSeconds` | `90` | 重新读取 OnAir + spot 的间隔（15–600 秒）。 |
| `scoreRefreshMinutes` | `15` | 重新读取官网成绩页的间隔（5–1440 分钟）。 |

## 权限

`network`（访问 hamaward.cloud）与 `logbook:read`（今日已通检查）。不上传、不向别处发送任何数据，不保存任何凭据。

## 文件

```text
tx5dr-wwa/
  package.json          # 官方风格 tx5drPlugin 元数据
  tx5dr-plugin.json     # 运行时清单（schemaVersion 1）
  index.mjs             # 插件后端：抓取、解析、状态、面板与页面处理
  wwa-parse.mjs         # 纯 HTML 解析（OnAir / spot / 成绩 / 波段模式工具）
  ui/wwa.html|css|js    # 面板页面（window.tx5dr 桥，全部 textContent）
  locales/en.json|zh.json
  README.md
```

## 安装

把目录拷到宿主机 `/var/lib/tx5dr/plugins/`，`chown -R tx5dr:tx5dr`，重启 `tx5dr`，然后在插件管理器里启用 **WWA**（新拷入的插件默认未启用）。面板会出现在主页右栏。在插件设置里确认呼号和活动编号（WWA 2027 用 `471`，WWA 2026 用 `405`）。

## 启动日志

```text
[Plugin:tx5dr-wwa] WWA panel installed { version: '1.1.0', callsign: '…', awardCode: '471', refreshSeconds: 90, scoreRefreshMinutes: 15 }
```

成绩页失败时面板显示 `officialError`，OnAir / spot 仍保留；活动页暂时连不上时保留上次数据，点刷新后错误会显示在刷新按钮旁。

## 兼容性

- 需要 TX-5DR 插件 API **2.6.0** 及以上（`minPluginApiVersion: 2.6.0`，apiVersion 2，`type: utility`，`instanceScope: global`）。
- 无平台相关代码。只有 QSY 用宿主的 `DigitalRadioEngine`（运行时解析）；找不到该导出时 QSY 禁用，面板其余功能照常。
- 在 Linux（x64）+ Yaesu FT-891 的 TX-5DR 1.1.0 / 1.1.1 nightly 上验证。

## 备注

- WWA 2027 规则（hamaward.cloud/wwa/rules）：2027 年 1 月 1–31 日 UTC；80/40/20/15/10 米；CW / SSB / DIGI（FT8、FT4、FT2、RTTY、PSK）；积分 CW 10、SSB 5、FT8/FT4/FT2 2、RTTY/PSK 5；特设台每天每波段每模式只算一次；至少 100 分。面板波段表仍保留全部 HF 波段（160–10 米），因为真实的 WWA 活动页也会出现 30/17/12 米的台。
- hamaward.cloud 有时非常慢：aw426 的活动页约 420 KB，本机网络下整页要几分钟到十分钟才下载完。插件 HTTP 超时设为 15 分钟；失败会保留上一次成功的数据，上一次抓取未结束时不会重复发起。请求必须带浏览器式 `User-Agent`（Node 默认的 `node` 会被 HTTP 403 拦截）。
- **每日标记按具体模式**（v1.1.0）：FT8、FT4、FT2、RTTY、PSK、CW、SSB 各自独立——今天 40m FT8 通了，只把 40m FT8 这一格标成今日已通，40m FT4 那行仍然是今日未通。每行第三行的「该呼号今日已通格」则列出今天所有模式的已通格，所以 CW / SSB / RTTY / PSK 的通联情况也一并显示。
