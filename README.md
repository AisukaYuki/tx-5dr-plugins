# TX-5DR Plugins (Personal Collection)

A personal collection of [TX-5DR](https://tx5dr.com/) plugins, laid out in the same style as the official [`boybook/tx-5dr-plugins`](https://github.com/boybook/tx-5dr-plugins) repository. Only self-written plugins are included here; built-in/marketplace plugins are **not** part of this repository.

> 中文说明见 [README.zh-CN.md](./README.zh-CN.md)。

## Plugins

| Plugin | Version | Min. plugin API | What it does |
| --- | --- | --- | --- |
| [`tx5dr-qrz-web-upload`](./tx5dr-qrz-web-upload) | 2.0.0 | 2.6.0 | Uploads local QSOs to QRZ Logbook with a QRZ **website** login (account + password). Upload only (no download, no reconciliation); daily and every-N-hours scheduling. Independent of the built-in API-key `qrz-sync`. |
| [`tx5dr-cqww-cw`](./tx5dr-cqww-cw) | 1.0.0 | 2.6.0 | Semi-automatic CQ WW CW contest assistant: DX spots (HamQTH CSV, DX Summit, DX cluster / RBN), click-to-QSY, CW macros, dupe check, scored logging and Cabrillo / ADIF export. |
| [`tx5dr-dx-spots`](./tx5dr-dx-spots) | 1.2.4 | 2.6.0 | DX Spots panel on the main page (screenshot-style layout): live HamQTH / DX Summit / Telnet DX cluster / RBN spots with DXCC / new-band flags (New band = this call not yet worked on the spot's band, shown with Unworked; New call = never worked on any band; New DXCC = entity never worked in the whole log), band / mode / worked filters, stat chips, bundled flag images, QRZ / HamQTH lookup links after each call, and click-to-QSY (160 m–6 m only). |
| [`tx5dr-wwa`](./tx5dr-wwa) | 1.0.1 | 2.6.0 | World Wide Award (hamaward.cloud) main-page panel: OnAir special stations + DX cluster spots, worked-today badge / filter by band and mode (UTC day, checked against every operator's local logbook), my official WWA score (rank / points / QSO / modes / bands), click-to-QSY on spots. Award code is a setting (471 = WWA 2027, 405 = WWA 2026). |
| [`tx5dr-cw-native-pin`](./tx5dr-cw-native-pin) | 1.1.1 | 2.5.0 | Bit-wise native ioctl (TIOCMBIS/TIOCMBIC) for the CW key line — fixes `ENOTTY` on CP2105 ECI. |
| [`tx5dr-cw-safe-keying`](./tx5dr-cw-safe-keying) | 1.0.0 | 2.5.0 | Always release the CW key line and close the CW port when leaving CW mode. |
| [`tx5dr-hamlib-ptt-guard`](./tx5dr-hamlib-ptt-guard) | 2.0.0 | 2.5.0 | Hard timeout for every PTT write and retry for PTT-off, so a stuck CAT call can no longer hold PTT down. |
| [`tx5dr-digital-mode-enforce`](./tx5dr-digital-mode-enforce) | 1.0.0 | 2.5.0 | Reads the rig mode back after an FT8/FT4 preset and re-issues USB-data if the rig did not follow. |
| [`tx5dr-ft891-power`](./tx5dr-ft891-power) | 1.0.0 | 2.5.0 | Adds the Yaesu FT-891 to the list of radios that can be switched on/off over CAT. |
| [`tx5dr-alc-guard`](./tx5dr-alc-guard) | 1.1.0 | 2.6.0 | Closed-loop ALC control while transmitting: trims the TX audio gain to keep ALC near the target and below the limit. |
| [`tx5dr-swr-guard`](./tx5dr-swr-guard) | 1.1.0 | 2.5.0 | Cuts transmission and stops automation when SWR exceeds the limit; optional webhook notification. |
| [`tx5dr-tune-guard`](./tx5dr-tune-guard) | 1.1.0 | 2.5.0 | Lowers RF power while tuning (default 5 %), restores it afterwards and hides the expected "playback interrupted" message. |

Each plugin has its own README (`<plugin>/README.md`, English + 中文) with details, settings and activation logs.

## Repository layout

```text
tx-5dr-plugins/
  README.md                 # this file (English)
  README.zh-CN.md           # 中文说明
  .gitignore
  tx5dr-qrz-web-upload/
    package.json            # official-style tx5drPlugin metadata (no build needed)
    tx5dr-plugin.json       # runtime manifest read by TX-5DR
    index.js
    qrz-web-client.js
    ui/
    README.md
  tx5dr-cqww-cw/              # contest assistant (index.mjs, ui/, locales/)
  tx5dr-dx-spots/             # main-page DX Spots panel (index.mjs, ui/, locales/)
  tx5dr-wwa/                  # main-page WWA (hamaward.cloud) panel (index.mjs, wwa-parse.mjs, ui/, locales/)
  tx5dr-alc-guard/
  tx5dr-cw-native-pin/        # + addon/cw-keyer-pin/ (@tx5dr/cw-keyer-pin source & Linux x64 prebuilt)
  tx5dr-cw-safe-keying/
  tx5dr-digital-mode-enforce/
  tx5dr-ft891-power/
  tx5dr-hamlib-ptt-guard/
  tx5dr-swr-guard/
  tx5dr-tune-guard/
```

Every plugin directory is self-contained: source, runtime manifest, optional `ui/` and `locales/`, README, and a `package.json` that carries the same `tx5drPlugin` metadata block as the official repository.

## How these plugins work

- They are **runtime plugins** for the TX-5DR plugin API v2. There are no systemd drop-ins and no patched files under `/usr/share/tx5dr`. The only native binary in this repository is the bundled copy of the `@tx5dr/cw-keyer-pin` addon under `tx5dr-cw-native-pin/addon/cw-keyer-pin/` — an addon from the earlier local patch, **not** shipped by TX-5DR (used when the host has no usable copy, e.g. on a clean install).
- They are plain ESM JavaScript — **no build step**. In `package.json`, `scripts.build` is a no-op and `tx5drPlugin.entry` is `index.js` (or `index.mjs` for `tx5dr-cqww-cw`). TX-5DR itself reads the runtime manifest `tx5dr-plugin.json` (schema version 1).
- Hooks are installed at runtime onto the running host modules; they survive TX-5DR upgrades without re-applying anything.
- Where a symbol is not statically exported from the host's bundled server chunks, the plugins locate it at runtime (`resolveTx5drModule()` / `resolveBundleExport()`), exactly as the other self-written plugins do.

## Installation

On a Linux host (e.g. Debian/Ubuntu with TX-5DR installed from the package):

```bash
# from the repository root, copy the plugins you want into the host's data directory
sudo cp -r tx5dr-qrz-web-upload /var/lib/tx5dr/plugins/
sudo chown -R tx5dr:tx5dr /var/lib/tx5dr/plugins/tx5dr-qrz-web-upload
sudo systemctl restart tx5dr
```

Then open the TX-5DR web UI and enable the plugin in the plugin manager. A newly copied plugin is installed but inactive until enabled; after that it starts with the service.

On Windows, copy the plugin directory into TX-5DR's data directory `plugins` folder the same way and restart TX-5DR. Only the plugin files (not `package.json` or `README.md`) are needed at runtime.

## Compatibility

- Developed and tested against **TX-5DR 1.1.0 nightly** builds (plugin API 2.8) with a **Yaesu FT-891**; most hooks exist to work around FT-891 / CAT / CP2105 quirks.
- `tx5dr-cw-native-pin` is Linux-only (it uses Linux serial ioctls). It needs the `@tx5dr/cw-keyer-pin` native addon, which TX-5DR does not ship; it prefers a copy already present in the host's `node_modules` (left by the earlier patch) and otherwise uses the copy bundled with the plugin (`addon/cw-keyer-pin/`, sources plus a prebuilt Linux x64 binary; see the plugin README for how to rebuild it on other architectures).
- The other plugins wrap host classes by name. If a future TX-5DR version removes one of those symbols, the plugin stays inactive and writes a clear error to the journal instead of breaking anything.
- `tx5dr-alc-guard`, `tx5dr-qrz-web-upload`, `tx5dr-cqww-cw`, `tx5dr-dx-spots` and `tx5dr-wwa` require plugin API 2.6.0 or newer; the rest require 2.5.0.

## Security and privacy

- Nothing sensitive is stored in this repository: no credentials, API keys, callsigns or private host addresses.
- `tx5dr-qrz-web-upload` keeps the QRZ username, password and session cookies **only** in the local TX-5DR plugin data on your own host (`<data dir>/plugin-data/tx5dr-qrz-web-upload/global.json`, readable by the TX-5DR service account only). The password is never sent back to the settings page and goes nowhere except `qrz.com`; the two-factor code is not stored. Protect access to the host accordingly, and note that the password is stored in plain text as it must be sent to QRZ's login endpoint.
- Permissions requested: `tx5dr-qrz-web-upload` → `network`, `logbook:read`, `logbook:write`, `logbook:sync`; `tx5dr-swr-guard` → `network` (optional webhook only); `tx5dr-cqww-cw` → `network` (DX spots, prefix / callbook downloads, Telnet DX cluster); `tx5dr-dx-spots` → `network` (HamQTH / DX Summit spot feeds, Telnet DX cluster / RBN, cty.dat), `logbook:read` (worked / DXCC status); `tx5dr-wwa` → `network` (hamaward.cloud award / score pages), `logbook:read` (worked-today check). All other plugins request no permissions.
- `tx5dr-cqww-cw` keeps its contest log and caches in the local TX-5DR plugin data (`plugin-data/tx5dr-cqww-cw/`); it sends nothing except the requests needed to fetch spot / prefix data and to reach the DX cluster you configure.

## License

No license has been declared for this personal collection yet. Please contact the repository owner before redistributing. The bundled addon in `tx5dr-cw-native-pin/addon/cw-keyer-pin/` is MIT-licensed (see its `package.json`).
