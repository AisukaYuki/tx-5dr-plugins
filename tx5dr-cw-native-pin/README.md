# tx5dr-cw-native-pin

**CW Native Pin** — drives the CW key line (DTR/RTS) with bit-wise Linux serial ioctls (`TIOCMBIS` / `TIOCMBIC`) instead of `TIOCMGET` + `TIOCMSET`, fixing silent CW keying failures on CP2105 ECI interfaces.

> 中文说明见文末。

## Background

`@serialport/bindings-cpp`'s `port.set()` reads the modem bits with `TIOCMGET` and writes them back with `TIOCMSET`. On some USB-serial bridges — notably the second interface (ECI) of a Silicon Labs **CP2105** (often used as the CW keying port on FT-891 setups with a dual-UART cable) — `TIOCMSET` on that interface returns `ENOTTY` ("Inappropriate ioctl for device"), so `setControlLines()` fails and the CW key never closes. The bit-wise ioctls `TIOCMBIS` (set bits) and `TIOCMBIC` (clear bits) work on the same device.

TX-5DR ships the native addon `@tx5dr/cw-keyer-pin` whose `setPin(fd, 'dtr'|'rts', level)` performs exactly that. This plugin swaps it in.

## What it does

- **Linux only.** On other platforms it logs `only supported on Linux, plugin inactive`.
- Loads `<tx5dr>` `node_modules/@tx5dr/cw-keyer-pin/index.js` at runtime (the addon ships with the host; nothing is compiled here).
- Replaces `CWKeyerHardware.prototype.setControlLines(signal)` with a function that:
  - takes the file descriptor from `this.port` (tries the common property names used by different `serialport` versions);
  - calls `setPin(fd, 'dtr', signal.dtr)` and `setPin(fd, 'rts', signal.rts)` for the keys present in `signal`;
  - **falls back to the original `SerialPort.set()`** if there is no fd, the addon is missing, or the ioctl throws — so keying never goes completely silent.
- Logs `CW native pin: driving DTR/RTS via TIOCMBIS/TIOCMBIC` on first native use.
- Restores the original `setControlLines` on unload.

## Requirements

- Linux host.
- The `@tx5dr/cw-keyer-pin` addon present in the TX-5DR installation (`node_modules/@tx5dr/cw-keyer-pin`). If it cannot be loaded the plugin logs an error and stays inactive.
- No settings; permissions: none. Minimum plugin API: **2.5.0**.

## Notes

- This is the plugin-era replacement for the earlier `dist/cw/CWKeyerHardware.js` patch + native addon approach; nothing under `/usr/share/tx5dr` is modified.
- If your CW port is a normal UART where `TIOCMSET` works, this plugin is harmless (it still uses the same DTR/RTS semantics, just bit-wise).
- Combined with [`tx5dr-cw-safe-keying`](../tx5dr-cw-safe-keying) (release on leaving CW) it covers both the "cannot key" and the "stuck keyed" failure modes.

## Log lines

`CW native pin installed { plugin, addon }`, `CW native pin: driving DTR/RTS via TIOCMBIS/TIOCMBIC`, `CW native pin: ioctl failed, falling back to SerialPort.set()`.

## 中文说明

**tx5dr-cw-native-pin（CW 引脚原生 ioctl）**：`@serialport/bindings-cpp` 的 `port.set()` 用 `TIOCMGET + TIOCMSET` 整组回写 modem 位，CP2105 的 ECI 接口（常被用作 CW 键控口）对 `TIOCMSET` 返回 `ENOTTY`，导致 CW 键控静默失效；而按位操作的 `TIOCMBIS/TIOCMBIC` 是好的。

- 插件在运行时加载 TX-5DR 自带的 `@tx5dr/cw-keyer-pin` 原生 addon，替换 `CWKeyerHardware.prototype.setControlLines`：对串口 fd 的 `dtr` / `rts` 分别调用 `setPin(fd,'dtr'|'rts', level)`。
- 找不到 fd、addon 不可用或 ioctl 抛错时，自动退回原来的 `SerialPort.set()`，不会让键控彻底哑掉。
- **仅 Linux**；需要宿主 `node_modules/@tx5dr/cw-keyer-pin` 存在（TX-5DR 自带）。不需要设置项、不申请权限；最低插件 API 2.5.0。卸载时恢复原方法。
