# tx5dr-tune-guard

**Tune Guard** — makes ATU / tune-tone operation safer on rigs such as the FT-891: lowers RF power while the tune tone is being sent, restores the previous power afterwards, and hides the expected "playback interrupted" message that used to turn a successful tune into a failure.

> 中文说明见文末。

## What it does

- Wraps `TuneToneController.prototype.start` / `.stop` at runtime (the class is taken from the host bundle when exported, otherwise from the `DigitalRadioEngine` instance's `tuneToneController` prototype, via a `DigitalRadioEngine.prototype.start` wrapper).
- When tuning starts:
  - remembers the current `rf_power` (`radioManager.getCapabilitySnapshot()` → capability `rf_power`, a 0..1 ratio);
  - lowers power to `tunePowerPercent` % of full power (default **5 %** → 5 W on a 100 W rig, which is the FT-891 minimum) using `radioManager.writeCapability('rf_power', value)`;
  - extends the controller's auto-stop watchdog from its normal `maxDurationMs` to `maxDurationMs + 3000 ms`, so the 15-second tone can finish by itself.
- When tuning stops (or fails), restores the saved power; if the radio got disconnected meanwhile it logs that the pre-tune power was not restored.
- Installs a status filter on the controller's `deps.emitStatus`: if a status carries a `playback interrupted` error (which always happens when the tune tone is stopped by the end of the tune), that error field is removed before the status is emitted, so the UI no longer shows a failed tune.

## Settings (global)

| Key | Default | Description |
| --- | --- | --- |
| `tunePowerPercent` | `5` | Transmit power used while tuning, as a percentage of full power (1…100, decimals allowed). The FT-891 bottoms out at 5 % (5 W); a value below the rig's minimum is simply what the rig does. |

## Compatibility / notes

- Permissions: none. Minimum plugin API: **2.5.0**. Developed on TX-5DR 1.1.0 nightly (plugin API 2.8) with a Yaesu FT-891.
- On TX-5DR 1.1.0 the `TuneToneController` class is not exported from the server bundle; the plugin then logs `TuneGuard: armed on DigitalRadioEngine.start (TuneToneController is not exported)` and attaches when the engine starts the controller (`TuneGuard: attached to the engine tune controller`). Both paths install the same prototype wrappers.
- If the rig is disconnected at the end of tuning the old power cannot be written back; the warning `TuneGuard: radio disconnected, pre-tune power not restored` is logged.
- Nothing is written to disk; the plugin resets the prototypes on unload.

## Log lines

`TuneGuard installed`, `TuneGuard power reduced { power }`, `TuneGuard power restored { restored }`, `TuneGuard: attached to the engine tune controller`, `TuneGuard dropped expected playback interruption` (debug).

## 中文说明

**tx5dr-tune-guard（调谐保护）**：在发送天调单音时把发射功率临时降到设定百分比（默认 5%，即 100 W 机器的 5 W，FT-891 的下限），调谐结束时恢复原功率；把调谐结束必然出现的 `playback interrupted` 从状态里过滤掉（不再把成功的调谐显示成失败）；同时把单音看门狗宽限延长 3 秒，让 15 秒的单音自己走完。

- 实现：运行时包装 `TuneToneController` 的 `start/stop` 原型方法（1.1.0 中该类未导出时，通过包装 `DigitalRadioEngine.start`，在引擎创建 `tuneToneController` 后挂到同一原型）；电源读写走 `radioManager.getCapabilitySnapshot()` / `writeCapability('rf_power', …)`。
- 设置：`tunePowerPercent` 默认 5（1–100，允许小数）。
- 不申请权限；最低插件 API 2.5.0。若调谐结束时电台已断开，原功率无法写回并会记录警告。
