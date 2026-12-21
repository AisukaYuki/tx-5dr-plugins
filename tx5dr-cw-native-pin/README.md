# tx5dr-cw-native-pin

**CW Native Pin** — drives the CW key line (DTR/RTS) with bit-wise Linux serial ioctls (`TIOCMBIS` / `TIOCMBIC`) instead of `TIOCMGET` + `TIOCMSET`, fixing silent CW keying failures on CP2105 ECI interfaces.

> 中文说明见文末。

## Background

`@serialport/bindings-cpp`'s `port.set()` reads the modem bits with `TIOCMGET` and writes them back with `TIOCMSET`. On some USB-serial bridges — notably the second interface (ECI) of a Silicon Labs **CP2105** (often used as the CW keying port on FT-891 setups with a dual-UART cable) — `TIOCMSET` on that interface returns `ENOTTY` ("Inappropriate ioctl for device"), so `setControlLines()` fails and the CW key never closes. The bit-wise ioctls `TIOCMBIS` (set bits) and `TIOCMBIC` (clear bits) work on the same device.

The native addon `@tx5dr/cw-keyer-pin` — originally written for the earlier local patch, **not** part of the TX-5DR source repository and not shipped by TX-5DR — exposes `setPin(fd, 'dtr'|'rts', level)` that performs exactly that. This plugin swaps it in. A copy is bundled in this repository under `addon/cw-keyer-pin/`.

## What it does

- **Linux only.** On other platforms it logs `only supported on Linux, plugin inactive`.
- Loads `@tx5dr/cw-keyer-pin` at runtime: first the host copy (`<tx5dr>/node_modules/@tx5dr/cw-keyer-pin/index.js`), then the copy bundled in this repository (`addon/cw-keyer-pin/`). A host copy that exists but fails to load (or has no `setPin`) also falls through to the bundled copy.
- Replaces the class's control-line writer. TX-5DR **1.1.0** called it `CWKeyerHardware.prototype.setControlLines(signal)`; since **1.1.1** it is `writeControlLines(keyDown)` and the pin levels are derived from `keyDown` (`activePinState()` / `inactivePinState()`). The plugin detects which method exists (prefers `writeControlLines`) and patches that one:
  - takes the file descriptor by walking the `.port` chain (TX-5DR 1.1.1 wraps the port in `NodeSerialControlLines { port: SerialPortStream { port: LinuxPortBinding { fd } } }`, i.e. `this.port.port.port.fd`; earlier versions expose `SerialPortStream { port: LinuxPortBinding { fd } }`, and some serialport versions put `fd` directly on the instance or its `binding`), up to 6 levels deep;
  - `writeControlLines(keyDown)`: derives the same `{ dtr, rts }` signal as upstream (`this.method` line is active when `keyDown`, the other line stays idle) and calls `setPin(fd, 'dtr', …)` / `setPin(fd, 'rts', …)`;
  - legacy `setControlLines(signal)`: calls `setPin` for the keys present in `signal`;
  - **falls back to the original method** if there is no fd, the addon is missing, or the ioctl throws — so keying never goes completely silent.
- Logs `CW native pin: driving DTR/RTS via TIOCMBIS/TIOCMBIC` on first native use.
- Restores the original method on unload.

## Requirements

- Linux host.
- The `@tx5dr/cw-keyer-pin` addon: taken from the TX-5DR installation (`node_modules/@tx5dr/cw-keyer-pin`) when present; otherwise from the copy bundled in `addon/cw-keyer-pin/`. If neither yields a `setPin` function, the plugin logs an error and stays inactive.
- No settings; permissions: none. Minimum plugin API: **2.5.0**.

## Bundled addon (`addon/cw-keyer-pin/`)

TX-5DR does **not** ship `@tx5dr/cw-keyer-pin`: it is not referenced anywhere in the TX-5DR source repository or its server bundles. The author's host has it in `node_modules` only because the earlier patch-era build installed it there (`npm ls` reports it as `extraneous`). To make this plugin work on a clean TX-5DR installation, the addon is bundled here (source plus a prebuilt binary):

```
addon/cw-keyer-pin/
  binding.gyp            # node-gyp target "cw_keyer_pin"
  cw_keyer_pin.c         # N-API source: setPin(fd, 'dtr'|'rts', level) → TIOCMBIS / TIOCMBIC
  index.js               # loader (extended: also tries prebuilt/<platform>-<arch>/)
  index.d.ts             # TypeScript types
  package.json           # @tx5dr/cw-keyer-pin 1.0.0, MIT, devDependency node-gyp ^11.2.0
  package-lock.json
  prebuilt/linux-x64/cw_keyer_pin.node   # prebuilt Linux x64 binary (16,368 bytes)
```

**Load order** (Linux only): host `node_modules/@tx5dr/cw-keyer-pin/index.js` → `addon/cw-keyer-pin/index.js`. Inside the addon loader the binary is looked up as `./build/Release/cw_keyer_pin.node` → `./build/Debug/cw_keyer_pin.node` → `./prebuilt/<platform>-<arch>/cw_keyer_pin.node`. On Windows/macOS the plugin still logs `only supported on Linux, plugin inactive` and does nothing (the ioctls are Linux-specific).

**Prebuilt binary**: `prebuilt/linux-x64/cw_keyer_pin.node` — ELF 64-bit x86-64 shared object, built as an N-API addon (not tied to a specific Node.js major), SHA-256 `c9a1ab6ab08407cf6f437c88060ddb9cefeef91e000c704ebe468d7200057dbb`.

**Building from source** (other architectures, or to replace the prebuilt binary) — run on the target Linux machine with Node.js 18+, Python 3, `make` and a C compiler (e.g. `sudo apt install build-essential python3`):

```bash
cd <TX-5DR data dir>/plugins/tx5dr-cw-native-pin/addon/cw-keyer-pin
npm install          # installs node-gyp and runs its postinstall (node-gyp rebuild on Linux)
# or: npx node-gyp rebuild
ls build/Release/cw_keyer_pin.node
node -e "console.log(typeof require('./').setPin)"   # → function
```

The build output under `build/` is git-ignored; if you want to keep a locally built binary for your own architecture, copy it to `prebuilt/<platform>-<arch>/cw_keyer_pin.node`.

**Provenance / changes**: source files copied unmodified from the `@tx5dr/cw-keyer-pin@1.0.0` package built for the author's earlier local patch (installed at `node_modules/@tx5dr/cw-keyer-pin` on the HAM host); only its `index.js` loader was extended to try the `prebuilt/` path. License: MIT (as declared in its `package.json`).

## Notes

- This is the plugin-era replacement for the earlier `dist/cw/CWKeyerHardware.js` patch + native addon approach; nothing under `/usr/share/tx5dr` is modified.
- If your CW port is a normal UART where `TIOCMSET` works, this plugin is harmless (it still uses the same DTR/RTS semantics, just bit-wise).
- Combined with [`tx5dr-cw-safe-keying`](../tx5dr-cw-safe-keying) (release on leaving CW) it covers both the "cannot key" and the "stuck keyed" failure modes.

## Log lines

`module path resolved { dist, addon, bundledAddon }`, `CW native pin installed { plugin, addon, api }` (`api` is `writeControlLines` on TX-5DR 1.1.1+, `setControlLines` on 1.1.0), `CW native pin: driving DTR/RTS via TIOCMBIS/TIOCMBIC`, `CW native pin: ioctl failed, falling back to SerialPort.set()`.

## Version notes

- **1.1.1** — follows TX-5DR 1.1.1's new serial wrapper: `openSerialControlLines()` now returns `NodeSerialControlLines`, whose `.port` is the `SerialPort`, so the fd sits three levels down (`this.port.port.port.fd`). 1.1.0 patched `writeControlLines` correctly but `fdOf()` only looked two levels deep, logged `CW native pin: no fd on SerialPort instance, falling back to SerialPort.set()` and the reset then failed with `ENOTTY`. `fdOf()` now walks the `.port` chain (max 6 levels).
- **1.1.0** — supports TX-5DR 1.1.1's `writeControlLines(keyDown)` API (previously `1.0.0` only knew the 1.1.0 `setControlLines(signal)` name and went inactive on 1.1.1 with `setControlLines is missing`). Both APIs are handled at runtime.

## 中文说明

**tx5dr-cw-native-pin（CW 引脚原生 ioctl）**：`@serialport/bindings-cpp` 的 `port.set()` 用 `TIOCMGET + TIOCMSET` 整组回写 modem 位，CP2105 的 ECI 接口（常被用作 CW 键控口）对 `TIOCMSET` 返回 `ENOTTY`，导致 CW 键控静默失效；而按位操作的 `TIOCMBIS/TIOCMBIC` 是好的。

- 插件在运行时加载 `@tx5dr/cw-keyer-pin` 原生 addon，替换 `CWKeyerHardware.prototype` 上写控制线的方法：TX-5DR 1.1.0 里叫 `setControlLines(signal)`，1.1.1 起改名为 `writeControlLines(keyDown)`（由 `keyDown` 推导两路电平）。插件检测存在哪个方法（优先 `writeControlLines`）并替换：对串口 fd 的 `dtr` / `rts` 分别调用 `setPin(fd,'dtr'|'rts', level)`；新接口下的电平算法与上游一致（`method` 那条线在 `keyDown` 时取 `activePinState()`，另一条始终取 `inactivePinState()`）。
- 找不到 fd、addon 不可用或 ioctl 抛错时，自动退回原来的方法/`SerialPort.set()`，不会让键控彻底哑掉。
- 1.1.0 版插件增加了对 TX-5DR 1.1.1 `writeControlLines(keyDown)` 的支持（1.0.0 只认 1.1.0 的 `setControlLines`，在 1.1.1 上会报 `setControlLines is missing` 而保持 inactive）。
- 1.1.1 版插件修正了 fd 的查找：TX-5DR 1.1.1 新增了串口包装 `NodeSerialControlLines`（`openSerialControlLines()` 的返回值，其 `.port` 才是 `SerialPortStream`，再下一层 `.port` 是带 `fd` 的 `LinuxPortBinding`，即 `this.port.port.port.fd`）。1.1.0 虽已正确替换 `writeControlLines`，但 `fdOf()` 只找两层，日志报 `no fd on SerialPort instance, falling back to SerialPort.set()`，reset 仍因 `TIOCMSET` 报 `ENOTTY`。现在 `fdOf()` 沿 `.port` 链最多 6 层查找。
- **仅 Linux**。`@tx5dr/cw-keyer-pin` 不是 TX-5DR 官方源码的一部分（TX-5DR 源码仓库、npm 依赖里都没有它）；作者宿主机的 `node_modules` 里有它，只是之前本地补丁阶段自己编译装进去的（`npm ls` 显示 `extraneous`）。干净安装的 TX-5DR 没有它，所以本仓库随插件一起提供。addon 的查找顺序：先宿主 `node_modules/@tx5dr/cw-keyer-pin/index.js`（若存在），找不到或加载失败/没有 `setPin` 时用本仓库自带的 `addon/cw-keyer-pin/`（源码 + 预编译 Linux x64 二进制）。在 addon 的 `index.js` 里，二进制按 `build/Release` → `build/Debug` → `prebuilt/<platform>-<arch>/cw_keyer_pin.node` 依次尝试。
- **自带 addon 说明**（`addon/cw-keyer-pin/`）：`binding.gyp`、`cw_keyer_pin.c`（N-API，`setPin` 走 `TIOCMBIS/TIOCMBIC`）、`index.js`（加载器：额外尝试 `prebuilt/`）、`index.d.ts`、`package.json`（`@tx5dr/cw-keyer-pin@1.0.0`，MIT，devDependency `node-gyp ^11.2.0`）、`package-lock.json`、`prebuilt/linux-x64/cw_keyer_pin.node`（16,368 字节，ELF 64 位 x86-64，N-API 不绑定 Node 大版本，SHA-256 `c9a1ab6ab08407cf6f437c88060ddb9cefeef91e000c704ebe468d7200057dbb`）。
- **其他架构/平台**：在目标 Linux 机器上装好 Node.js 18+、Python 3、make、C 编译器（如 `sudo apt install build-essential python3`）后：`cd <插件目录>/addon/cw-keyer-pin && npm install`（或 `npx node-gyp rebuild`），产物为 `build/Release/cw_keyer_pin.node`（`build/` 已被 git 忽略）；可自行复制到 `prebuilt/<platform>-<arch>/`。源码与作者宿主机上旧补丁方案编译的 `@tx5dr/cw-keyer-pin@1.0.0` 一致（TX-5DR 并不自带），仅 `index.js` 增加了 `prebuilt/` 查找；许可证 MIT。
- 不需要设置项、不申请权限；最低插件 API 2.5.0。卸载时恢复原方法。启动日志 `module path resolved { dist, addon, bundledAddon }` 会显示实际使用的 addon 路径。
