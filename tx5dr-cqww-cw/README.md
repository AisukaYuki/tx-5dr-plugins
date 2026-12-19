# tx5dr-cqww-cw

**CQ WW CW Contest Assistant** — a semi-automatic operating panel for the CQ WW CW contest: live DX spots, click-to-QSY, CW macros with a preview, dupe checking, scored logging and Cabrillo / ADIF export.

> 中文说明见文末。

## What it does

The plugin contributes an iframe panel (`cqww-cw-panel`, slot `cw-right-top`, page `cqww-cw`) that is shown in CW mode. It does not make transmit decisions on its own: it makes "what to send, where to tune, what has been logged" fast while you operate.

### Spots
- Pulls CW spots from up to three sources: HamQTH DX cluster CSV (`spotUrl`), DX Summit JSON (`dxsummitEnabled` / `dxsummitUrl`) and a Telnet DX cluster (`clusterEnabled`, default `dxc.w1nr.net:23`, optional `SET/SKIMMER` for RBN spots, optional login callsign).
- Keeps only the CW segments of the six CQ WW bands: 160 m 1800–1840, 80 m 3500–3570, 40 m 7000–7040, 20 m 14000–14070, 15 m 21000–21070, 10 m 28000–28070 kHz.
- Deduplicates spots, expires them after `spotTtlMinutes`, and tags each one as worked (dupe), new country or new zone. Band tabs plus the "New multipliers only" (新倍率) and "Points only" (纯积分) filters narrow the list.
- Click a spot to QSY the radio to that frequency.

### CW macros
- RUN / S&P mode switch, a row of macro buttons (CQ, "send his call" / 发对方, exchange 599 + zone, TU, AGN, …) and a preview of the exact text that will be keyed.
- Templates understand `{MYCALL}`, `{HISCALL}`, `{ZONE}`, `{TRST}`, `{RRST}`. Texts are expanded inside the plugin and sent through the host CW keyer manager, so the preview equals what is sent. The Stop button aborts the current message safely (a serialised stop barrier keeps the next message from being cancelled by the previous stop).

### Callsign and prefix tools
- `cty.dat` (country-files.com) is downloaded and cached for prefix → DXCC entity / CQ zone / continent lookups, including portable calls (`/P`); the zone can be refined from a digit in the call.
- `MASTER.SCP` (supercheckpartial.com) provides call-completion suggestions for the call entry box; calls you work are remembered for later completion.
- Both caches and the seen-call list live in `<TX-5DR data dir>/plugin-data/tx5dr-cqww-cw`.

### Logging and export
- Logs call + zone with one click (zone/country filled from the prefix lookup where possible); dupe check is per band + call. Live statistics show QSOs, zones, DXCC countries, points and score per band and in total, using the CQ WW model: same DXCC = 0 points, different continent = 3, same continent = 1; multipliers = zones + countries per band; score = points × multipliers.
- Export **Cabrillo** (CQ-WW-CW 3.0, integer-kHz frequencies) or **ADIF**.
- "Reset contest" clears the in-plugin contest log after writing a timestamped backup; it is available both as a settings toggle and as a quick action.
- Contest QSOs are stored in the TX-5DR global plugin store key `cqso`; the normal TX-5DR logbook is not modified.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `myCall` | `BG5XXX` | Your contest callsign (CQ and exchange; also Cabrillo header). **Set this before operating.** |
| `cqZone` | `24` | Your CQ zone sent in the exchange (China is 23/24; Hubei 24). |
| `spotUrl` | `https://www.hamqth.com/dxc_csv.php?limit=400` | HamQTH DX cluster CSV spot feed. |
| `refreshSeconds` | `60` (15–600) | Spot refresh interval. |
| `maxSpots` | `100` (10–200) | Spots kept per band. |
| `cqTemplate` | `CQ TEST {MYCALL} {MYCALL}` | CQ macro template. |
| `exchangeTemplate` | `599 {ZONE}` | Exchange template. |
| `replyTemplate` | `{HISCALL} 599 {ZONE}` | Template for answering a running station. |
| `location` | `DX` | Cabrillo `LOCATION` field (DX outside the US). |
| `club` | *(empty)* | Cabrillo `CLUB` field; written only when non-empty. |
| `spotTtlMinutes` | `120` (5–720) | How long a spot stays in the pool (240 during the contest). |
| `dxsummitEnabled` | `true` | Use the DX Summit JSON snapshot as a second source. |
| `dxsummitUrl` | `https://www.dxsummit.fi/api/v1/spots?limit=1000` | DX Summit URL (larger limit → more CW spots). |
| `clusterEnabled` | `true` | Log in to a Telnet DX cluster for real-time / RBN spots. |
| `clusterHost` | `dxc.w1nr.net` | DX cluster host (DXSpider with RBN skimmer). |
| `clusterPort` | `23` | Cluster port (e.g. w1nr 23, nc7j 7373). |
| `clusterSkimmer` | `true` | Send `SET/SKIMMER` after login to receive RBN CW spots. |
| `clusterLogin` | *(empty)* | Cluster login callsign; empty means `CALLSIGN-15`. |
| `resetContest` | toggle | Check + save to erase the contest log (a backup is written first). |

## Compatibility and notes

- Requires **TX-5DR 1.1.0 or newer**, plugin API **≥ 2.6.0** (tested on 1.1.0 nightly). Type `utility`, instance scope `global`, permissions: `network` only.
- The engine singleton is reached by wrapping `DigitalRadioEngine.prototype.getStatus`. TX-5DR 1.1.0 bundles the server into chunks, so the class is located at runtime by scanning the host's `packages/server/dist` and `packages/contracts/dist` directories via `resolveBundleExport()` (same candidate roots on Linux, Windows and macOS: `TX5DR_HOME`, the install/data directories derived from `process.resourcesPath`, the executable directory and the plugin directory). Nothing is hard-coded to a Linux path; the only Linux/macOS default roots are added after the cross-platform ones.
- If the `DigitalRadioEngine` export cannot be found, the plugin logs `CQWW CW: DigitalRadioEngine export not found; CW keying and QSY will be disabled` and stays loaded — spots, logging and export still work, but CW sending and click-to-QSY do not.
- CW macros and QSY need CW mode, a connected radio and the host CW keyer; otherwise the panel shows an error.
- Using DX cluster / RBN spots puts your CQ WW entry in the **Assisted** category — submit accordingly.
- Log lines use the `CQWW CW:` prefix (`cty.dat downloaded`, `master.scp downloaded`, `cannot load DigitalRadioEngine`, cluster connect / disconnect, …).
- No personal data is baked in: default `myCall` is the placeholder `BG5XXX`; all contest data stays in your local TX-5DR plugin data.

## 中文说明

**tx5dr-cqww-cw（CQ WW CW 半自动比赛助手）**：在「CW 模式」右侧面板（iframe，slot `cw-right-top`）提供比赛操作台，不接管发射决策，只把「发什么、往哪转、记了什么」做快。

- **Spots**：从 HamQTH DX 集群 CSV、DX Summit JSON、Telnet DX 集群（默认 `dxc.w1nr.net:23`，可 `SET/SKIMMER` 收 RBN，可设登录呼号）三路拉 CW spot；只保留 CQ WW 六个波段的 CW 段（160/80/40/20/15/10 m）；自动去重、按 `spotTtlMinutes` 过期，并标注「已通联（dupe）/ 新国家 / 新分区」；支持按波段分页与「新倍率」「纯积分」筛选；**点击 spot 即 QSY**。
- **CW 宏**：RUN / S&P 切换、CQ、发对方、交换（599 + 分区）、TU、AGN 等按钮，输入框上方有展开后的**预览**；模板占位符 `{MYCALL}`、`{HISCALL}`、`{ZONE}`、`{TRST}`、`{RRST}` 在插件内展开后交给宿主 CW keyer，预览即所发；「停止」按钮安全打断当前报文（串行 stop 栅栏避免新报文被旧 stop 误清）。
- **呼号 / 前缀工具**：下载并缓存 `cty.dat`（country-files.com）做前缀→DXCC/分区/大洲查询（含 `/P` 便携呼号，可按呼号里的数字细化分区）；下载 `MASTER.SCP` 做呼号补全；通联过的呼号会被记住。缓存与数据都在 `<数据目录>/plugin-data/tx5dr-cqww-cw`。
- **记日志与导出**：一键记「呼号 + 分区」（分区/国家可自动带出），按波段+呼号判重；实时统计 QSO 数、分区数、DXCC 国家数、分值与总分（CQ WW 规则：同 DXCC 0 分、不同大洲 3 分、同大洲 1 分；倍率 = 各波段分区 + 国家；分数 = 分值 × 倍率）；可导出 **Cabrillo（CQ-WW-CW 3.0，整数 kHz）** 与 **ADIF**；「重置比赛」会先写带时间戳的备份再清空（设置里的勾选项与 quick action 都有）。比赛日志存在 TX-5DR 全局插件存储 `cqso`，不改动正常日志本。
- **兼容性**：要求 TX-5DR ≥ 1.1.0、插件 API ≥ 2.6.0；权限仅 `network`。引擎单例通过包装 `DigitalRadioEngine.prototype.getStatus` 获取；1.1.0 把服务端打成了 chunk，插件用 `resolveBundleExport()` 在运行时扫描宿主的 `packages/server/dist`、`packages/contracts/dist` 定位 `DigitalRadioEngine` 导出，候选根目录覆盖 Linux / Windows / macOS（`TX5DR_HOME`、`process.resourcesPath` 推导的安装目录、可执行文件目录、插件目录等），没有写死的 Linux 路径；找不到导出时会记 `CQWW CW: DigitalRadioEngine export not found; CW keying and QSY will be disabled`，插件仍加载、spot/记日志/导出可用。使用集群 / RBN spot 在 CQ WW 中属于 **Assisted** 组别，请按此报名。默认 `myCall` 为占位符 `BG5XXX`，使用前请在插件设置里改成自己的呼号。
