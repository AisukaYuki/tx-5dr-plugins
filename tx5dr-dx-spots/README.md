# tx5dr-dx-spots

**DX Spots Panel** — a standalone module that sits on the TX-5DR main page and shows live DX spots. Version **1.2.4** adds **QRZ.com** and **HamQTH** lookup links right after each spot's callsign (they open in a new tab and do not trigger QSY). It keeps the v1.2.3 badge logic (band-worked status is per **callsign**: New band = this call was worked on other bands but not on this spot's band, shown together with Unworked and without New call; DXCC judgment uses the **whole log**), the v1.2.2 page-height list, the v1.2.1 per-spot-band worked status, the v1.2.0 Telnet sources (DX cluster and RBN), the compact panel layout and bundled country-flag images.

> 中文说明见文末。

## What it does

The plugin contributes an iframe panel `dx-spots-panel` (page `dx-spots`, slot **`main-right`**, width `full`, icon `globe`) next to the main page. It is a read-only spot board: it never writes the logbook and never keys the transmitter.

### Spot sources
- Pulls spots from two public HTTP feeds in parallel (12 s timeout each):
  - HamQTH DX cluster CSV — `spotUrl` (default `https://www.hamqth.com/dxc_csv.php?limit=400`);
  - DX Summit JSON — `dxsummitEnabled` / `dxsummitUrl` (default `https://www.dxsummit.fi/api/v1/spots?limit=1000`).
- Plus two Telnet feeds (same parameters and defaults as the CQ WW CW plugin):
  - **DX cluster** (`clusterEnabled`, default on): `clusterHost` `dxc.w1nr.net`, `clusterPort` `23`. Logs in with `clusterLogin` or the operator callsign + a random `-SSID` (e.g. `BG5FRH-27`), sends `SET/DX` after `Hello` and, when `clusterSkimmer` is on (default), `SET/SKIMMER` so the cluster also pushes RBN CW skimmer spots. Reconnects 30 s after a disconnect and sends a newline after 90 s of silence.
  - **RBN direct** (`rbnEnabled`, default on): `rbnHost` `telnet.reversebeacon.net`, `rbnPort` `7000`, logs in with `rbnLogin` or the operator callsign. Raw CW skimmer spots from the Reverse Beacon Network.
  - Both parse the classic `DX de SPOTTER: 14025.0 CALL comment 1234Z` line, derive the band from the frequency (160 m–6 m only) and the mode from the comment text, and merge into the same spot pool (`source: "cluster"` / `"rbn"`).
- Spots are merged in memory keyed by **call + band** (newest time wins; comment, country, continent and ADIF number are merged from both sources), expire after `spotTtlMinutes`, and the newest `maxSpots` per band are kept. Refresh runs on the plugin timer (`refreshSeconds`, min 15 s) and on the **Refresh** button.
- **Band** is derived from the spot frequency (kHz): 160M, 80M, 60M, 40M, 30M, 20M, 17M, 15M, 12M, 10M, 6M. Spots outside these bands (e.g. 2 m / 70 cm) are ignored.
- **Mode** is inferred from the spotter's comment text first (`FT8`, `FT4`, `FT2`, `JS8`, `JT65`, `JT9`, `MSK144`, `WSPR`, `RTTY`, `PSK`, `OLIVIA`, `MFSK`, `THOR`, `SSTV`, `CW`, `SSB` / `USB` / `LSB` / `PHONE`, `FM`, `AM`, `DMR`, `C4FM`, `D-STAR`); if the text says nothing it falls back to the FT4 / FT8 dial frequencies (±2.5 kHz), the CW segments, the RTTY segments, the FM segments, and finally `SSB` on HF bands or `OTHER`.

### Worked / unworked and DXCC
- The plugin reads the local logbooks of all operators (`ctx.operator.getOtherOperators()` → `ctx.logbook.forCallsign(callsign).readQsoSnapshot()`, permission `logbook:read`). The result is cached for 10 s.
- From the log it builds four sets: calls worked (`any`), **call + band** (`band`), **DXCC entities** (`dxcc`) and **entity + band** (`dxccBand`). The entity of a QSO is `qso.dxccEntity`; if that is empty it is looked up from the callsign via cty.dat. The band of a QSO is computed from `frequency / 1000` (the logbook stores Hz and has no band field).
- **cty.dat**: downloaded from `https://www.country-files.com/cty/cty.dat` (the same source the CQ WW CW plugin uses) and cached at `<dataRoot>/plugin-data/tx5dr-dx-spots/cty.dat`; refreshed every 24 h, and the cached copy is reused when the download fails. Callsigns are matched by longest prefix after stripping `/P`, `/M`, etc. (`BG5FRH` → China, `DL1AA/P` → Fed. Rep. of Germany). If neither the download nor the cache is available, the plugin falls back to the spot's own `country` field.
- Every spot gets flags and badges:
  - **New DXCC** (`newDxcc`) — this DXCC entity has never been worked in the whole log (any band, any callsign); the DX judgment uses all records;
  - **New band** (`newBand`) — this **callsign** has been worked before, but only on other bands — not on this spot's band. Band-worked status is per callsign;
  - **Worked** (`workedBand`) — this call is already in the log **on this band**;
  - **Unworked** — this call is not in the log on this band (even if the entity or the call was worked on another band);
  - **New call** (`newCall`) — this call is not in the log on any band at all. Shown only on unworked spots; a call worked on another band but not on this band gets **New band + Unworked** without New call.
  - Order: New DXCC (if any), New band (if any), Worked / Unworked, New call (if any). Example: a call worked on 20 m and spotted on 40 m shows `New band` + `Unworked`, no New call.

### Panel UI (v1.1.1)
- **Header**: broadcast icon, title, and the first operator's callsign · grid.
- **Stat chips**: *New DXCC candidates* (orange, number of spots whose entity is new), *New band* (blue), *DXCC worked* (`dxccWorked / 340`), *Spots* (total in the pool). `340` is the fixed reference count of current DXCC entities (`TOTAL_DXCC`); the worked count comes from your log.
- **Refresh** button and error line; **source row** with a status dot per feed (green = last fetch OK, red = failed, grey = disabled) and the **log line** (`Log 128 DXCC / 7968 QSO`).
- **Tabs**: `New DXCC` (spots with `newDxcc`) and `All spots` (default). Checkbox **New targets only** keeps spots that are `newDxcc` or `newBand`. **Band** select, **Mode** select (only values present in the pool, plus *All*), and a search box (call / country / comment / spotter / localized country name).
- **Rows**: DX call, followed by **QRZ** and **HamQTH** lookup links (`https://www.qrz.com/db/<call>` and `https://www.hamqth.com/<call>`, opened in a new tab; clicking a link does not trigger QSY), frequency in MHz, band + mode, colored badge, UTC time; second line: flag image (bundled PNG from `ui/flags/`, file name = lower-case ISO code) + ISO code + country name + comment (ellipsis). Click a row to **QSY** to that frequency (toast shows success or the reason of failure). The row is a `div[role=button]` because a `<button>` cannot contain links.
- The page polls `getState` every 5 s and only rebuilds the list when spots, worked/DXCC sets, filters or language change. It reports its height to the host (`window.tx5dr.resize`) so the iframe fits its content. All spot text is written with `textContent` — nothing is injected as HTML. UI language follows `window.tx5dr.locale` (Chinese / English); country names are localized with `Intl.DisplayNames`.

### QSY
- The engine singleton is captured by wrapping `DigitalRadioEngine.prototype.getStatus` (the same approach as the CQ WW CW plugin).
- Clicking a spot calls `engine.radioManager.setFrequency(hz)` (Hz = kHz × 1000) when the radio is connected; otherwise a toast explains that the radio is not connected / the engine is not ready.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `refreshSeconds` | `60` (15–600) | How often to pull spots from HamQTH and DX Summit. |
| `maxSpots` | `100` (10–200) | Newest spots kept per band. |
| `spotTtlMinutes` | `30` (5–720) | Spots older than this are dropped from the pool. |
| `hamqthEnabled` | `true` | Use the HamQTH DX cluster CSV feed. |
| `spotUrl` | `https://www.hamqth.com/dxc_csv.php?limit=400` | HamQTH spot feed URL. |
| `dxsummitEnabled` | `true` | Use the DX Summit JSON snapshot as a second source. |
| `dxsummitUrl` | `https://www.dxsummit.fi/api/v1/spots?limit=1000` | DX Summit URL. |
| `clusterEnabled` | `true` | Connect to a Telnet DX cluster. |
| `clusterHost` | `dxc.w1nr.net` | DX cluster host (DXSpider). |
| `clusterPort` | `23` (1–65535) | DX cluster port. |
| `clusterSkimmer` | `true` | Send `SET/SKIMMER` after login (receive RBN spots through the cluster). |
| `clusterLogin` | `""` | Login call; empty = operator callsign + random `-SSID`. |
| `rbnEnabled` | `true` | Connect directly to the RBN Telnet stream. |
| `rbnHost` | `telnet.reversebeacon.net` | RBN host. |
| `rbnPort` | `7000` (1–65535) | RBN port (7001 also works). |
| `rbnLogin` | `""` | RBN login call; empty = operator callsign. |

## Compatibility and notes

- Requires **TX-5DR 1.1.0 or newer**, plugin API **≥ 2.6.0**. Type `utility`, instance scope `global`, permissions: `network`, `logbook:read`.
- **Cross-platform**: the plugin is plain ESM JavaScript, uses only Node built-ins and global `fetch` / `AbortSignal.timeout` (Node 18+), contains no native code and no platform-specific paths. The `DigitalRadioEngine` export is located at runtime by scanning the host's `packages/server/dist` / `packages/contracts/dist` directories (`resolveBundleExport()`), with candidate roots covering Linux, Windows and macOS (`TX5DR_HOME`, the plugin directory's parents, `process.resourcesPath`, the executable directory, `process.argv`, the working directory; `/opt/tx5dr` and `/usr/share/tx5dr` are appended as Linux defaults). The plugin data directory is derived from the plugin's own location (`<dataRoot>/plugin-data/tx5dr-dx-spots`), which follows the same layout on every platform.
- A newly copied plugin is **installed but not enabled**; enable it once in the TX-5DR plugin manager (this writes `plugins.configs['tx5dr-dx-spots'] = { "enabled": true, "settings": {} }` into the host config) and it then starts with the service.
- The panel appears on the **main page** in the `main-right` slot. If you use a narrow window the list scrolls inside a fixed-height area.
- Log lines use the `DX Spots` prefix: `DX Spots panel installed {…}` (version + effective settings), `DX Spots: cty.dat downloaded`, `DX Spots: cty table ready`, `DX Spots: refresh error`, `DX Spots: QSY`, `DX Spots: logbook read failed`, `DX Spots: DigitalRadioEngine export not found; QSY will be disabled`, `DX Spots: cluster connected`, `DX Spots: cluster logged in`, `DX Spots: rbn connected`, `DX Spots: rbn logged in`, `DX Spots: cluster error`, `DX Spots: rbn error`.
- If `DigitalRadioEngine` cannot be found, the plugin stays loaded: spots, filters, DXCC and worked status still work, only click-to-QSY is disabled. If cty.dat cannot be loaded at all, DXCC flags degrade to the spot's `country` field and `dxccWorked` stays at whatever the log provides.
- No personal data is stored by this plugin: it only reads the local logbook, fetches the public spot feeds (HamQTH, DX Summit and, when enabled, the configured Telnet cluster / RBN) and caches `cty.dat`. Spot text comes from third-party feeds and is displayed as plain text. Telnet login calls are sent only to the configured cluster / RBN host.

### Version notes
- **1.2.4** — Each spot's callsign is followed by two lookup links: **QRZ** (`https://www.qrz.com/db/<call>`) and **HamQTH** (`https://www.hamqth.com/<call>`). They open in a new tab (`target="_blank" rel="noopener noreferrer"`) and stop event propagation, so clicking a link never triggers the row's QSY. To allow `<a>` inside the row, spots are rendered as `div.spot[role=button][tabindex=0]` with Enter/Space key handling. Link labels/tooltips follow the UI language (`qrzLookup` / `hamqthLookup`).
- **1.2.3** — Badge logic fix. Band-worked state is per callsign: **New band** now means this callsign was worked before but not on this spot's band (shown with **Unworked**, and no **New call**); **New call** is only for calls never worked on any band. The DXCC judgment uses the whole log: **New DXCC** = the entity has never been worked on any band by any callsign; **Worked** = this call was worked on this spot's band.
- **1.2.2** — The spot list now follows the page height. The main-right panel is rendered with `fillHeight` (the iframe fills the pane), so the page becomes a full-height flex column: header, chips, source status and tabs stay fixed and the `.list` takes the remaining height (`flex: 1 1 auto; min-height: 0; max-height: none`) and scrolls inside when the spots overflow. When the page is embedded with `_autoHeight=1` elsewhere, the previous auto-height behaviour with a 470 px list cap is kept.
- **1.2.1** — Worked status now follows only the current spot's band: a call worked on another band but not on this band is shown as **Unworked** (the "Other band" badge is gone). Unworked spots whose callsign has never been worked on any band get an additional **New call** badge.
- **1.2.0** — Added two Telnet spot sources: a DX cluster (default `dxc.w1nr.net:23`, optional `SET/SKIMMER`) and a direct RBN stream (`telnet.reversebeacon.net:7000`), with settings and reconnect logic matching the CQ WW CW plugin. The footer now shows the count of each of the four sources.
- **1.1.1** — Removed the 2 m (2M) and 70 cm (70CM) bands; only 160 m–6 m spots are shown. Country flags are now bundled PNG images (`ui/flags/<iso>.png`, 205 ISO codes, 20×13 px, from flagcdn.com) instead of Unicode emoji, because Windows browsers do not render flag emoji.
- **1.1.0** — Screenshot-style panel: stat chips (new DXCC / new band / DXCC worked / spots), two tabs, "new targets only" checkbox, band / mode selects, search box, badge priority and click-to-QSY.

## 中文说明

**tx5dr-dx-spots（DX Spots 面板）v1.2.4**：挂在 TX-5DR **主页**右侧（iframe，slot `main-right`，page `dx-spots`）的独立小模块。v1.2.4 在每个 spot 的呼号后面加上 **QRZ** 与 **HamQTH** 查询链接（新标签页打开，点链接不会触发整行的 QSY）。v1.2.3 修正徽标逻辑：波段通联状态以**呼号**为单位（「新波段」= 这个呼号在别的波段通联过、当前 spot 的波段没通联过，与「未通联」一起显示、不加「新呼号」），DXCC 判断看**全记录**（「新 DXCC」= 该实体从未在任何波段被任何呼号通联过）。v1.2.2 起 spots 列表跟随页面高度：面板内的页面撑满 iframe，列表占满剩余高度，超出的部分在列表内滚动；v1.2.1 起「通联状态」只看当前 spot 的波段（本波段没通联就标「未通联」，别的波段通没通不影响），并给从未在任何波段通联过的呼号加「新呼号」标记；同时保留 v1.2.0 新增的两路 Telnet 报点来源（DX 集群与 RBN 直连）。界面模仿紧凑的报点面板：顶部标题 + 呼号·网格、四个统计 chip、刷新按钮、数据源状态点、日志统计行、两个页签 + “只看新目标” + 波段下拉、模式下拉 + 搜索框、圆角报点行。只读日志、只拉公共 spot 源，不写日志、不发射。

- **数据源（HTTP）**：并行拉取 HamQTH DX 集群 CSV（`spotUrl`，默认 `https://www.hamqth.com/dxc_csv.php?limit=400`）与 DX Summit JSON（`dxsummitEnabled` / `dxsummitUrl`，默认 `https://www.dxsummit.fi/api/v1/spots?limit=1000`），单路 12 s 超时。按「呼号 + 波段」合并去重（取时间较新者，备注/国家/大洲/ADIF 号互补），超过 `spotTtlMinutes` 过期，每个波段保留最新 `maxSpots` 条；定时刷新（`refreshSeconds`，最短 15 s）并支持「刷新」按钮。
- **数据源（Telnet，与 CQ WW CW 插件同一套参数）**：**DX 集群**（`clusterEnabled` 默认开）`clusterHost` `dxc.w1nr.net`、`clusterPort` `23`，用 `clusterLogin` 或本机操作员呼号 + 随机 `-SSID`（如 `BG5FRH-27`）登录，看到 `Hello` 后发 `SET/DX`，`clusterSkimmer`（默认开）再发 `SET/SKIMMER` 让集群推送 RBN 的 CW skimmer 报点；断线 30 s 后重连，90 s 无数据发换行保活。**RBN 直连**（`rbnEnabled` 默认开）`rbnHost` `telnet.reversebeacon.net`、`rbnPort` `7000`，用 `rbnLogin` 或操作员呼号登录。两路都解析经典 `DX de SPOTTER: 14025.0 CALL comment 1234Z` 行，按频率得出波段（仅 160 m–6 m）、按备注识别模式，并入同一个 spot 池（`source: "cluster"` / `"rbn"`）。
- **波段**由频率（kHz）得出：160M / 80M / 60M / 40M / 30M / 20M / 17M / 15M / 12M / 10M / 6M；不在这 11 个波段内（如 2 m / 70 cm）的 spot 直接忽略。
- **模式**先从备注文本识别（FT8、FT4、FT2、JS8、JT65、JT9、MSK144、WSPR、RTTY、PSK、OLIVIA、MFSK、THOR、SSTV、CW、SSB/USB/LSB/PHONE、FM、AM、DMR、C4FM、D-STAR）；文本认不出时依次按 FT4 / FT8 拨号频率（±2.5 kHz）、CW 段、RTTY 段、FM 段推断，HF 波段默认 SSB，其它为 OTHER。
- **通联 / DXCC 判断**：读取本机所有操作员的日志（`ctx.operator.getOtherOperators()` → `ctx.logbook.forCallsign(callsign).readQsoSnapshot()`，权限 `logbook:read`，缓存 10 秒），得到四组集合：呼号（any）、呼号 + 波段（band）、DXCC 实体（dxcc）、实体 + 波段（dxccBand）。QSO 的实体取 `qso.dxccEntity`，为空时用 cty.dat 按呼号查；波段由 `frequency / 1000` 计算（日志存 Hz，无 band 字段）。
- **cty.dat**：从 `https://www.country-files.com/cty/cty.dat` 下载（与 CQ WW CW 插件同源），缓存到 `<dataRoot>/plugin-data/tx5dr-dx-spots/cty.dat`，24 小时刷新一次，下载失败用缓存；按去掉 `/P`、`/M` 等后缀后的最长前缀匹配（`BG5FRH` → China，`DL1AA/P` → Fed. Rep. of Germany）。下载与缓存都没有时退回 spot 自带的 `country` 字段。
- **徽标**：**新 DXCC**（该 DXCC 实体在全部记录里从未通联过，任意波段、任意呼号都算 → DX 判断看全记录）、**新波段**（这个**呼号**以前在别的波段通联过，但当前 spot 的波段没通联过 → 波段通联状态以呼号为单位）在前；随后是**通联状态**（**已通联** = 这个呼号在当前 spot 的波段通联过；**未通联** = 当前波段没通联过）；未通联且这个呼号在任何波段都没通联过时再加**新呼号**。例：某呼号 20 m 通联过、出现在 40 m spot → 显示 `新波段` + `未通联`，不加「新呼号」。
- **统计 chip**：未通 DXCC 候选（橙，实体未通过的 spot 数）、新波段（蓝）、已通 DXCC（`dxccWorked / 340`）、报点（池内总数）。`340` 是当前 DXCC 实体参考总数（`TOTAL_DXCC`），已通数来自本地日志。
- **筛选**：页签「未通 DXCC」（`newDxcc` 的 spot）与「全部报点」（默认）；复选框「只看新目标」= `newDxcc || newBand`；波段下拉、模式下拉（只列池内出现的值 + 全部）、搜索框（呼号 / 国家 / 备注 / spotter / 本地化国家名）。
- **每行**：DX 呼号后面跟 **QRZ** 与 **HamQTH** 两个查询链接（`https://www.qrz.com/db/<呼号>` 与 `https://www.hamqth.com/<呼号>`，新标签页打开，点链接不会触发 QSY），接着是频率 MHz、波段 + 模式、彩色徽标、UTC 时间；第二行：国旗图片（插件自带 `ui/flags/<iso>.png`，小写 ISO2 文件名）+ ISO 代码 + 国家名 + 备注（截断）。**点击一行即 QSY**（`engine.radioManager.setFrequency(hz)`，kHz × 1000），成功/失败用底部 toast 提示。整行用 `div[role=button]` 实现（`<button>` 里不能嵌 `<a>`），回车 / 空格同样触发 QSY。
- **页面**：每 5 秒 `getState` 轮询，仅在 spot、通联/DXCC 集合、筛选或语言变化时重建列表；用 `window.tx5dr.resize` 上报高度让 iframe 自适应；所有外部文本都用 `textContent` 写入，不拼 HTML；界面语言跟随 `window.tx5dr.locale`（中 / 英），国家名用 `Intl.DisplayNames` 本地化。
- **QSY 引擎捕获**：与 CQ WW CW 插件相同，通过包装 `DigitalRadioEngine.prototype.getStatus` 捕获引擎单例。
- **兼容性**：要求 TX-5DR ≥ 1.1.0、插件 API ≥ 2.6.0；类型 `utility`、实例范围 `global`，权限 `network` + `logbook:read`。纯 ESM JavaScript，只用 Node 内置模块与全局 `fetch` / `AbortSignal.timeout`（Node 18+），**无原生代码、无平台相关路径**；`DigitalRadioEngine` 导出在运行时扫描宿主 `packages/server/dist`、`packages/contracts/dist` 定位（候选根覆盖 Linux / Windows / macOS：`TX5DR_HOME`、插件目录上级、`process.resourcesPath`、可执行文件目录、`process.argv`、工作目录，另追加 `/opt/tx5dr`、`/usr/share/tx5dr` 作为 Linux 默认值）。插件数据目录由插件自身位置推导（`<dataRoot>/plugin-data/tx5dr-dx-spots`），各平台布局一致。
- **启用**：新拷入的插件是「已安装、未启用」，需在 TX-5DR 插件管理里启用一次（等价于在宿主配置写入 `plugins.configs['tx5dr-dx-spots'] = { "enabled": true, "settings": {} }`），之后随服务自启。
- **日志**：`DX Spots panel installed {…}`（版本与生效设置）、`DX Spots: cty.dat downloaded`、`DX Spots: cty table ready`、`DX Spots: refresh error`、`DX Spots: QSY`、`DX Spots: logbook read failed`、`DX Spots: DigitalRadioEngine export not found; QSY will be disabled`、`DX Spots: cluster connected`、`DX Spots: cluster logged in`、`DX Spots: rbn connected`、`DX Spots: rbn logged in`、`DX Spots: cluster error`、`DX Spots: rbn error`。
- **降级**：找不到 `DigitalRadioEngine` 时插件仍加载，spot / 筛选 / DXCC / 通联状态可用，仅点击 QSY 失效；cty.dat 完全拿不到时 DXCC 判断退回 spot 的 `country` 字段，已通 DXCC 仍按日志统计。
- **隐私**：插件本身不保存任何个人数据——只读本机日志、只拉上述公共 spot 源（HamQTH、DX Summit 以及启用时配置的 Telnet 集群 / RBN）并缓存 `cty.dat`；spot 文本来自第三方，按纯文本显示。Telnet 登录呼号只发送给所配置的集群 / RBN 主机。

### 版本说明
- **1.2.4**：每个 spot 的呼号后面新增 **QRZ**（`https://www.qrz.com/db/<呼号>`）与 **HamQTH**（`https://www.hamqth.com/<呼号>`）查询链接，新标签页打开（`target="_blank" rel="noopener noreferrer"`），点击时阻止事件冒泡，不会触发整行的 QSY；报点行改为 `div.spot[role=button][tabindex=0]` 并支持回车 / 空格键。链接的提示文字跟随界面语言（`qrzLookup` / `hamqthLookup`）。
- **1.2.3**：徽标逻辑修正。波段通联状态以呼号为单位：**新波段** = 这个呼号以前通联过、但当前 spot 的波段没通联过（与**未通联**一起显示，不加**新呼号**）；**新呼号**只给从未在任何波段通联过的呼号。DXCC 判断看全记录：**新 DXCC** = 该实体从未在任何波段被任何呼号通联过；**已通联** = 这个呼号在当前 spot 的波段通联过。
- **1.2.2**：spots 列表跟随页面高度。主页右侧面板以 `fillHeight` 渲染（iframe 撑满面板），页面改为整高 flex 列：标题、统计 chip、来源状态、页签固定，`.list` 占满剩余高度（`flex: 1 1 auto; min-height: 0; max-height: none`），超出时列表内滚动；被别处以 `_autoHeight=1` 自动高度嵌入时保持原来的自然高度 + 470 px 列表上限。
- **1.2.1**：通联状态只跟随当前 spot 的波段——别的波段通联过但本波段没通联的，也标「未通联」（去掉「其他波段」徽标）；未通联且从未在任何波段通联过的呼号额外加「新呼号」徽标。
- **1.2.0**：新增两路 Telnet 报点来源——DX 集群（默认 `dxc.w1nr.net:23`，可选 `SET/SKIMMER`）与 RBN 直连（`telnet.reversebeacon.net:7000`），设置项与重连逻辑和 CQ WW CW 插件一致；页脚分别显示四路来源的条数。
- **1.1.1**：去掉 2 m（2M）与 70 cm（70CM）波段，只显示 160 m–6 m；国旗改为插件自带的 PNG 图片（`ui/flags/<iso>.png`，205 个 ISO 代码，20×13 px，来自 flagcdn.com），因为 Windows 浏览器不渲染国旗 emoji。
- **1.1.0**：截图风格面板——统计 chip（未通 DXCC / 新波段 / 已通 DXCC / 报点）、两个页签、「只看新目标」、波段 / 模式下拉、搜索框、徽标优先级与点击 QSY。
