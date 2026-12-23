# tx5dr-openwebrx-sync

**OpenWebRX SDR panel** — a standalone module that sits on the TX-5DR main page (slot `main-right`, next to the main page) and embeds an OpenWebRX+ (OpenWebRX Plus) receiver in an iframe. The plugin server also keeps a WebSocket connection to OpenWebRX, so it knows the active OWRX profile and can follow the TX-5DR frequency and mode — optionally the other way round too.

> 中文说明见文末。

## What it does

- Contributes an iframe panel `openwebrx-sync-panel` (page `openwebrx`, entry `panel.html`, slot **`main-right`**, width `full`, icon `radio`). The panel is a thin toolbar + one iframe; the iframe points at `iframeUrl` (default `/openwebrx/`, filled by a same-origin nginx reverse proxy to OWRX on port 8073).
- **TX-5DR → OWRX (one-way, default on)**:
  - The engine singleton is captured by wrapping `DigitalRadioEngine.prototype.getStatus` (same approach as the CQ WW CW and DX Spots plugins).
  - Every 2.5 s the panel asks the plugin for the TX-5DR state: frequency from `slotPackManager.getFrequencyContext()`, falling back to `radioManager.getKnownFrequency()` and the last `frequencyChanged` event; engine mode, digital mode name and radio mode from `engine.getStatus()`.
  - The TX-5DR mode is mapped to the OpenWebRX `modulation` name: CW → `cw`, RTTY → `rtty450`, FT8/FT4/JT65/… → the digimode, SSTV/FAX → `sstv`/`fax`, USB/LSB/AM/FM → `usb`/`lsb`/`am`/`nfm`, unknown digital modes → `usbd`.
  - The panel changes the hash of the embedded OWRX page (`#freq=<Hz>,mod=<mod>`) — OpenWebRX's own hash tuning — only when the target differs from the last one sent.
- **OWRX WebSocket client (plugin side, `permissions: ["network"]`)**: connects to OWRX (`serverWsUrl`, or derived from `iframeUrl`: `ws://127.0.0.1:8073/ws/`), sends `SERVER DE CLIENT type=receiver` and `dspcontrol start`, and listens for the `config` message (`profile_id`, `center_freq`, `samp_rate`, `start_freq`, `start_mod`) and the `profiles` list (names like `SDRPlay HF 短波 · 8.2–16.2 MHz` are parsed to MHz ranges). Auto-reconnects with back-off; all errors are surfaced in the panel tooltip.
- **Auto profile switching** (`autoProfile`, default on): if the TX-5DR frequency falls outside the current OWRX profile (center ± samp_rate/2, 50 Hz margin), the plugin sends `{type:"selectprofile", profile:"<id>"}` for a profile whose name range covers the frequency (e.g. `hf_low` 0.5–8.5 MHz, `hf_mid` 8.2–16.2 MHz, `hf_high` 14.5–22.5 MHz, `hf_top` 22–30 MHz …). The page only applies the hash tuning once the OWRX state reports the frequency as covered; at most one switch per 6 s.
- **Two-way tuning** (`twoWaySync`, default off): in OWRX, when the user clicks the waterfall / changes the hash, the panel watches the iframe hash (hashchange + poll, same-origin only) and calls `tuneFromOwrx(freq, mod)` after a 500 ms debounce. The plugin maps OWRX modulation back to TX-5DR (`usb`/`lsb`/`am` → VOICE + radio mode; `nfm`/`fm` → VOICE/FM; `cw` → CW; `rtty*` → RTTY; `sstv`/`fax` → IMAGE; digimodes → DIGITAL) and sets the radio frequency with `radioManager.setFrequency(hz)` when the radio is connected. Refused while TX-5DR is transmitting (`isPTTActive`), and ignored when two-way sync is off. Analog-mode mappings are untested — use with care.
- The toolbar shows two chips: `TX <freq> · <mode>` (green when the radio is connected, amber otherwise) and `OWRX <profile>` (green = connected & frequency covered, amber = connected but out of the current profile, red = offline); a ⟳ button reloads the OWRX iframe. All UI strings follow `window.tx5dr.locale`, with a small built-in zh/en dictionary.
- Read-only towards TX-5DR state; does not key the transmitter, does not touch the logbook. The OWRX iframe is same-origin with TX-5DR only when the `/openwebrx/` proxy is configured (see below).

## Prerequisites

1. **OpenWebRX+** (OpenWebRX Plus) reachable from the TX-5DR host. Its WebSocket is the standard `/ws/` endpoint on the OWRX HTTP port (8073 by default).
2. **Same-origin reverse proxy** so the iframe can be embedded without CORS/mixed-content trouble. Example nginx server block, next to TX-5DR's own `location /`:

   ```nginx
   map $http_upgrade $connection_upgrade { default upgrade; '' close; }

   server {
       # ... TX-5DR existing locations ...
       location = /openwebrx { return 301 /openwebrx/; }
       location /openwebrx/ {
           proxy_pass http://127.0.0.1:8073/;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection $connection_upgrade;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
           proxy_read_timeout 1d;
           proxy_buffering off;
       }
   }
   ```

3. OWRX SDR profiles named with their frequency range in MHz (e.g. `SDRPlay HF 短波 · 8.2–16.2 MHz`) for auto profile switching; if names do not contain a range, auto switching just does nothing.
4. Node.js 22+ on the TX-5DR host (uses the built-in global `WebSocket`; older Node needs a polyfill — this plugin has **no npm dependencies**).

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `syncEnabled` | `true` | TX-5DR → OWRX sync on/off. When off the panel is a standalone OWRX view. |
| `twoWaySync` | `false` | OWRX tuning → TX-5DR (frequency + mapped mode). Ignored while TX-5DR transmits. |
| `autoProfile` | `true` | Ask OWRX to switch to a profile covering the TX-5DR frequency. |
| `iframeUrl` | `/openwebrx/` | URL embedded in the panel iframe. |
| `serverWsUrl` | *(empty)* | WebSocket URL used by the plugin server; empty = derived (`/openwebrx/` → `ws://127.0.0.1:8073/ws/`). |

Settings are edited in the TX-5DR plugin settings page (global scope); changing `iframeUrl` / `serverWsUrl` reconnects the WebSocket and reloads the iframe immediately.

## Files

```
tx5dr-openwebrx-sync/
├─ index.mjs            plugin definition: engine capture, OWRX WS client, state, page handler
├─ tx5dr-plugin.json    manifest (permissions: network)
├─ package.json         official-style tx5drPlugin metadata
├─ locales/{zh,en}.json settings labels / descriptions
└─ ui/
   ├─ panel.html        toolbar + iframe
   ├─ panel.css         fill-height layout (main-right panel)
   └─ panel.js          bridge client: getState polling, hash tuning, two-way detection
```

## Compatibility

- Written against the TX-5DR **plugin API 2.6** / TX-5DR **1.1.x** bundle layout (`DigitalRadioEngine` found by `resolveBundleExport` in `packages/server/dist/chunk-*.js`; no static import of `@tx5dr/plugin-api`).
- Pure Node built-ins (`node:fs/promises`, `node:path`, `node:url`, global `WebSocket`, `URL`). Paths are built with `path.join` and imports use `pathToFileURL`, so it also runs on Windows TX-5DR hosts; the iframe/WS defaults are host-agnostic.
- OWRX protocol: standard OpenWebRX/OWRX+ websocket messages (`SERVER DE CLIENT`, `dspcontrol`, `selectprofile`, `config`, `profiles`), as implemented by OpenWebRX+ 1.x.

## Notes

- One-way sync changes the OWRX front-end hash only; the plugin's own OWRX WebSocket connection is used for profile/center info and profile switching, never for audio.
- Two-way tuning relies on reading the iframe hash — it only works when OWRX is same-origin (the `/openwebrx/` proxy). With a cross-origin `iframeUrl` the one-way sync still works.
- You can always disable `twoWaySync` to make the panel strictly one-way.

---

## 中文说明

**OpenWebRX SDR 面板** —— 挂在 TX-5DR 主页面右侧（`main-right` 插槽）的独立小模块，把 OpenWebRX+ 接收机嵌进 iframe；插件服务端另开一条 OWRX WebSocket，读取当前 profile / 中心频率，并让 OWRX 跟随 TX-5DR 的频率与模式（可选双向）。

- **TX-5DR → OWRX（默认开）**：每 2.5 秒从插件取状态——频率（`engine.slotPackManager.getFrequencyContext()`，退回 `radioManager.getKnownFrequency()`、最近的 `frequencyChanged` 事件）、引擎模式、数字模式名、电台模式；把模式映射成 OWRX 的 `modulation`（CW、rtty450、ft8/ft4/…、sstv/fax、usb/lsb/am/nfm，未知数字模式用 usbd），通过改写 iframe 的 hash（`#freq=<Hz>,mod=<mod>`）让 OWRX 调谐。
- **OWRX WebSocket 客户端（插件侧）**：连 OWRX 的 `/ws/`（`serverWsUrl` 留空则按 `iframeUrl` 推导为 `ws://127.0.0.1:8073/ws/`），收 `config`（`profile_id`、`center_freq`、`samp_rate`）与 `profiles` 列表；断线退避重连。
- **自动切 profile**（`autoProfile`，默认开）：TX-5DR 频率超出当前 OWRX profile 覆盖（中心 ± 采样率/2）时，按 profile 名称里的 MHz 范围（如 `0.5–8.5 MHz`）发 `{type:"selectprofile", profile:"<id>"}`，切到覆盖该频率的 profile；最多 6 秒一次；未覆盖前页面不写 hash。
- **双向调谐**（`twoWaySync`，默认关）：OWRX 里点瀑布图/改 hash 后（同源时监听 hashchange + 轮询，500 ms 防抖），页面调 `tuneFromOwrx(freq, mod)`；插件把 OWRX 模式映射回 TX-5DR（usb/lsb/am → VOICE+电台模式；fm/nfm → FM；cw → CW；rtty* → RTTY；sstv/fax → IMAGE；数字模式 → DIGITAL），并在电台已连接时 `radioManager.setFrequency(Hz)`。TX-5DR 发射中（`isPTTActive`）或双向关闭时会被忽略；模拟模式映射未实测，谨慎使用。
- 工具栏两个状态条：`TX 频率 · 模式`、`OWRX profile`（绿=已连且覆盖、黄=已连但超出当前 profile、红=离线）和一个 ⟳ 重载按钮。
- 只读 TX-5DR 状态，不发射、不写日志；不需要 npm 依赖（Node 22+ 自带 `WebSocket`）。

### 前置条件

1. 本机可访问的 **OpenWebRX+**（默认 HTTP 8073，WS `/ws/`）。
2. 同源反向代理（否则 iframe 会被 CORS/混合内容拦住）——示例见上文英文部分的 nginx 片段（`location /openwebrx/` → `http://127.0.0.1:8073/`，带 WebSocket 升级头）。
3. OWRX 的 SDR profile 名称包含频率范围（如 `SDRPlay HF 短波 · 8.2–16.2 MHz`），不包含时自动切 profile 不生效。
4. TX-5DR 宿主为 Node 22+。

### 设置项

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `syncEnabled` | `true` | 启用 TX-5DR → OWRX 同步；关闭后只是独立面板。 |
| `twoWaySync` | `false` | 双向：OWRX 调谐回写 TX-5DR（频率 + 模式）；TX-5DR 发射中忽略。 |
| `autoProfile` | `true` | 频率超出当前 profile 时自动让 OWRX 切 profile。 |
| `iframeUrl` | `/openwebrx/` | 面板 iframe 地址。 |
| `serverWsUrl` | 空 | 插件服务端连 OWRX 的 WebSocket 地址；空则从 `iframeUrl` 推导。 |

### 兼容性

- 面向 TX-5DR 插件 API 2.6 / 1.1.x 的打包布局（用 `resolveBundleExport` 动态找 `DigitalRadioEngine`，不静态 import `@tx5dr/plugin-api`）。
- 只用 Node 内置模块（`node:fs/promises`、`node:path`、`node:url`、全局 `WebSocket`、`URL`），路径用 `path.join`、动态 import 用 `pathToFileURL`，Windows 宿主也可用。
- OWRX 侧使用标准 OpenWebRX/OWRX+ WebSocket 消息（`SERVER DE CLIENT`、`dspcontrol`、`selectprofile`、`config`、`profiles`）。
- 双向调谐依赖读取 iframe 的 hash（同源）；跨源 `iframeUrl` 时仅单向可用。可把 `twoWaySync` 关掉即严格单向。
