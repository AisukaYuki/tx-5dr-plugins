# tx5dr-cw-safe-keying

**CW Safe Keying** — makes sure the CW key line is really released (and the CW serial port is closed) when TX-5DR leaves CW mode, after a stop, or when the keyer's internal state has drifted.

> 中文说明见文末。

## The problem

With a serially keyed rig (DTR/RTS keying via a USB-serial bridge) the transmitter is keyed as long as the key line is asserted. If TX-5DR stops the CW keyer without closing the serial port, or its cached `_isKeyDown` state gets out of sync, the line stays asserted and the transmitter keeps transmitting after you have switched to another mode. Upstream 1.1.0 bundles the CW classes into the server chunks and only `CWKeyerHardware` is exported, so the earlier per-file approach (patching `CWKeyerHardware.js`, `SerialCWKeyerBackend`, `CWKeyerManager`) cannot be reproduced one-to-one.

## What this plugin does

1. **Idempotent `CWKeyerHardware.keyUp()`** — regardless of `_isKeyDown`, it writes the idle level (`setPin(false)`), clears `_isKeyDown`, and returns. Any stop path that calls `keyUp()` releases the line, even if the state says "not keyed". (This rewrite cannot be restored to the upstream implementation on unload; it only makes the method safer.)
2. **Leave-CW cleanup via `switchEngineMode`** — wraps `DigitalRadioEngine.prototype.switchEngineMode`. When a switch to anything other than `cw` finishes (`args[0] !== 'cw'`), it grabs `this.cwKeyerManager` of the engine and:
   - calls `hardware.keyUp()` on the current backend's hardware (releases the line), then
   - calls `manager.stop()` — the only path that actually closes the CW serial port (upstream's `stopActive('leaving cw mode')` merely stops the keyer).
   Failures are only logged; the mode switch itself never fails because of this.

Result: after leaving CW the DTR/RTS line is idle and the CW port is closed — the transmitter is no longer held keyed. Log: `CW safe keying: leaving CW releases the key line and stops the keyer`.

## Compatibility / notes

- Permissions: none. Minimum plugin API: **2.5.0**. Tested on TX-5DR 1.1.0 nightly (plugin API 2.8) with an FT-891.
- Uses `resolveBundleExport('CWKeyerHardware')` / `resolveBundleExport('DigitalRadioEngine')` to patch the same prototypes the running server uses. If a symbol is missing the plugin logs and stays inactive (or, for the engine wrap, warns that the keyer port may stay open after leaving CW).
- Does not need `@tx5dr/cw-keyer-pin`; it works with the normal `setPin` implementation. Pair it with [`tx5dr-cw-native-pin`](../tx5dr-cw-native-pin) if the CW port is a CP2105 ECI interface.
- Unload removes the engine wrapper and the plugin's markers; the idempotent `keyUp` is left in place on purpose.

## Log lines

`CW safe keying: CWKeyerHardware.keyUp is now idempotent`, `CW safe keying: leaving CW releases the key line and stops the keyer`, `CW safe keying installed { plugin, scope: "hardware+engine" }`, warnings `failed to release the key line on leaving CW` / `failed to stop the keyer on leaving CW`.

## 中文说明

**tx5dr-cw-safe-keying（CW 键控安全）**：解决「切走 CW 之后发射机仍在发射」的问题——上游只关键控不关串口、或 `_isKeyDown` 状态漂移时，DTR/RTS 键控线会一直保持。

- `CWKeyerHardware.keyUp()` 改为幂等：不管 `_isKeyDown` 是什么，都写空闲电平并复位状态。
- 包装 `DigitalRadioEngine.prototype.switchEngineMode`：当切换的**目标不是 `cw`** 时，在切换完成后通过实例的 `cwKeyerManager` 先调用后端的 `keyUp()` 释放键控线，再 `manager.stop()` 真正关闭 CW 串口（上游的 `stopActive('leaving cw mode')` 只停键控、不关串口）。此步失败只记日志，不影响模式切换。
- 不需要设置项、不申请权限；最低插件 API 2.5.0。1.1.0 起 CW 类被打包进 chunk，只导出 `CWKeyerHardware`，因此不再包装 `SerialCWKeyerBackend` / `CWKeyerManager`，改在引擎切换处收尾。与 `tx5dr-cw-native-pin` 搭配覆盖「键不了」与「放不开」两类故障。
