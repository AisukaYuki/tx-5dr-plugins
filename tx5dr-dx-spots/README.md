# tx5dr-dx-spots

**DX Spots Panel** — a standalone module that sits on the TX-5DR main page and shows live DX spots, filtered by band, mode and worked / unworked status, with click-to-QSY.

> 中文说明见文末。

## What it does

The plugin contributes an iframe panel `dx-spots-panel` (page `dx-spots`, slot **`main-right`**, width `full`, icon `globe`) next to the main page. It is a read-only spot board: it never writes the logbook and never keys the transmitter.

### Spot sources
- Pulls spots from two public feeds in parallel (12 s timeout each):
  - HamQTH DX cluster CSV — `spotUrl` (default `https://www.hamqth.com/dxc_csv.php?limit=400`);
  - DX Summit JSON — `dxsummitEnabled` / `dxsummitUrl` (default `https://www.dxsummit.fi/api/v1/spots?limit=1000`).
- Spots are merged in memory keyed by **call + band** (newest time wins; comment, country, continent and ADIF number are merged from both sources), expire after `spotTtlMinutes`, and the newest `maxSpots` per band are kept. Refresh runs on the plugin timer (`refreshSeconds`, min 15 s) and on the **Refresh** button.
- **Band** is derived from the spot frequency (kHz): 160M, 80M, 60M, 40M, 30M, 20M, 17M, 15M, 12M, 10M, 6M, 2M, 70CM.
- **Mode** is inferred from the spotter's comment text first (`FT8`, `FT4`, `FT2`, `JS8`, `JT65`, `JT9`, `MSK144`, `WSPR`, `RTTY`, `PSK`, `OLIVIA`, `MFSK`, `THOR`, `SSTV`, `CW`, `SSB` / `USB` / `LSB` / `PHONE`, `FM`, `AM`, `DMR`, `C4FM`, `D-STAR`); if the text says nothing it falls back to the FT4 / FT8 dial frequencies (±2.5 kHz), the CW segments, the RTTY segments, the FM segments, and finally `SSB` on HF bands or `OTHER`.

### Worked / unworked
- The plugin reads the local logbooks of all operators (`ctx.operator.getOtherOperators()` → `ctx.logbook.forCallsign(callsign).readQsoSnapshot()`, permission `logbook:read`). The result is cached for 10 s.
- Every spot is labelled relative to **your log**:
  - **Worked** (已通联) — this call is already in the log on the **same band**;
  - **Other band** (其他波段) — this call is in the log, but only on another band;
  - **New** (未通联) — this call is not in the log at all.
- The logbook stores frequencies in Hz and has no band field, so the QSO band is computed from `frequency / 1000`.

### Panel UI
- Filter rows: **band tabs** (only bands that currently have spots, plus *All*), **mode tabs** (only modes present, plus *All*), **worked filter** (*All / Unworked / Worked*), and a search box (call / country / comment / spotter).
- Each row shows: UTC time, DX call, frequency (kHz), band chip, mode chip, worked badge, country, comment and the spotter. Click a row to **QSY** to that frequency.
- The page polls `getState` every 5 s (skipped while the tab is hidden) and only rebuilds the list when spots, worked status, filters or language change. The panel reports its height to the host (`window.tx5dr.resize`) so the iframe fits its content. All spot text is written with `textContent` — nothing is injected as HTML.
- UI language follows `window.tx5dr.locale` (Chinese / English).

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

## Compatibility and notes

- Requires **TX-5DR 1.1.0 or newer**, plugin API **≥ 2.6.0**. Type `utility`, instance scope `global`, permissions: `network`, `logbook:read`.
- **Cross-platform**: the plugin is plain ESM JavaScript, uses only Node built-ins and global `fetch` / `AbortController` (Node 18+), contains no native code and no platform-specific paths. The `DigitalRadioEngine` export is located at runtime by scanning the host's `packages/server/dist` / `packages/contracts/dist` directories (`resolveBundleExport()`), with candidate roots covering Linux, Windows and macOS (`TX5DR_HOME`, the plugin directory's parents, `process.resourcesPath`, the executable directory, `process.argv`, the working directory; `/opt/tx5dr` and `/usr/share/tx5dr` are appended as Linux defaults).
- A newly copied plugin is **installed but not enabled**; enable it once in the TX-5DR plugin manager (this writes `plugins.configs['tx5dr-dx-spots'] = { "enabled": true, "settings": {} }` into the host config) and it then starts with the service.
- The panel appears on the **main page** in the `main-right` slot. If you use a narrow window the list scrolls inside a fixed-height area.
- Log lines use the `DX Spots` prefix: `DX Spots panel installed {…}` (version + effective settings), `DX Spots: refresh error`, `DX Spots: QSY`, `DX Spots: logbook read failed`, `DX Spots: DigitalRadioEngine export not found; QSY will be disabled`.
- If `DigitalRadioEngine` cannot be found, the plugin stays loaded: spots, filters and worked status still work, only click-to-QSY is disabled.
- No personal data is stored by this plugin: it only reads the local logbook and fetches the two public spot feeds. Spot text comes from third-party feeds and is displayed as plain text.

## 中文说明

**tx5dr-dx-spots（DX Spots 面板）**：挂在 TX-5DR **主页**右侧（iframe，slot `main-right`，page `dx-spots`）的独立小模块，展示实时 DX spot，可按**波段 / 模式 / 已通联·未通联**过滤，**点击某条 spot 即 QSY** 到该频率。只读日志、只拉公共 spot 源，不写日志、不发射。

- **数据源**：并行拉取 HamQTH DX 集群 CSV（`spotUrl`，默认 `https://www.hamqth.com/dxc_csv.php?limit=400`）与 DX Summit JSON（`dxsummitEnabled` / `dxsummitUrl`，默认 `https://www.dxsummit.fi/api/v1/spots?limit=1000`），单路 12 s 超时。按「呼号 + 波段」合并去重（取时间较新者，备注/国家/大洲/ADIF 号互补），超过 `spotTtlMinutes` 过期，每个波段保留最新 `maxSpots` 条；定时刷新（`refreshSeconds`，最短 15 s）并支持「刷新」按钮。
- **波段**由频率（kHz）得出：160M / 80M / 60M / 40M / 30M / 20M / 17M / 15M / 12M / 10M / 6M / 2M / 70CM。
- **模式**先从备注文本识别（FT8、FT4、FT2、JS8、JT65、JT9、MSK144、WSPR、RTTY、PSK、OLIVIA、MFSK、THOR、SSTV、CW、SSB/USB/LSB/PHONE、FM、AM、DMR、C4FM、D-STAR）；文本认不出时依次按 FT4 / FT8 拨号频率（±2.5 kHz）、CW 段、RTTY 段、FM 段推断，HF 波段默认 SSB，其它为 OTHER。
- **已通联 / 未通联**：读取本机所有操作员的日志（`ctx.operator.getOtherOperators()` → `ctx.logbook.forCallsign(callsign).readQsoSnapshot()`，权限 `logbook:read`，结果缓存 10 秒），据此把每条 spot 标成 **已通联**（本波段已通联）、**其他波段**（呼号通过，但只在别的波段）、**未通联**（从未通联）。日志里频率单位是 Hz 且没有 band 字段，波段由 `frequency / 1000` 计算。
- **面板**：波段 tab（只列当前有 spot 的波段 + 全部）、模式 tab（只列当前出现的模式 + 全部）、通联筛选（全部 / 未通联 / 已通联）、搜索框（呼号 / 国家 / 备注 / spotter）。每行显示 UTC 时间、DX 呼号、频率 kHz、波段、模式、通联徽标、国家、备注、spotter；**点击一行即 QSY**。页面每 5 秒 `getState` 轮询（隐藏时跳过），仅在 spot、通联状态、筛选或语言变化时重建列表；用 `window.tx5dr.resize` 上报高度让 iframe 自适应；所有外部文本都用 `textContent` 写入，不拼 HTML。界面语言跟随 `window.tx5dr.locale`（中 / 英）。
- **QSY**：与 CQ WW CW 插件相同，通过包装 `DigitalRadioEngine.prototype.getStatus` 捕获引擎单例；点击时调用 `engine.radioManager.setFrequency(hz)`（kHz × 1000），电台未连接或引擎未就绪时用 toast 提示失败原因。
- **兼容性**：要求 TX-5DR ≥ 1.1.0、插件 API ≥ 2.6.0；类型 `utility`、实例范围 `global`，权限 `network` + `logbook:read`。纯 ESM JavaScript，只用 Node 内置模块与全局 `fetch` / `AbortController`（Node 18+），**无原生代码、无平台相关路径**；`DigitalRadioEngine` 导出在运行时扫描宿主 `packages/server/dist`、`packages/contracts/dist` 定位（候选根覆盖 Linux / Windows / macOS：`TX5DR_HOME`、插件目录上级、`process.resourcesPath`、可执行文件目录、`process.argv`、工作目录，另追加 `/opt/tx5dr`、`/usr/share/tx5dr` 作为 Linux 默认值）。
- **启用**：新拷入的插件是「已安装、未启用」，需在 TX-5DR 插件管理里启用一次（等价于在宿主配置写入 `plugins.configs['tx5dr-dx-spots'] = { "enabled": true, "settings": {} }`），之后随服务自启。
- **日志**：`DX Spots panel installed {…}`（版本与生效设置）、`DX Spots: refresh error`、`DX Spots: QSY`、`DX Spots: logbook read failed`、`DX Spots: DigitalRadioEngine export not found; QSY will be disabled`（找不到引擎导出时插件仍加载，spot / 过滤 / 通联状态可用，仅点击 QSY 失效）。
- **隐私**：插件本身不保存任何个人数据——只读本机日志、只拉上述两个公共 spot 源；spot 文本来自第三方，按纯文本显示。
