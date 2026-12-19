# tx5dr-alc-guard

**ALC Auto Gain** — closed-loop ALC control while transmitting: trims the transmit audio gain so ALC stays close to a configurable target and never exceeds a configurable limit.

> 中文说明见文末。

## What it does

On many rigs (the FT-891 in particular) pushing too much digital audio into the data input stops increasing useful power and only raises the intermodulation products — you see that as ALC climbing. This plugin watches ALC while you transmit and backs the TX audio gain (`audioStreamManager.setVolumeGainDb`, the same gain as the audio slider) off when ALC is too high, and raises it gently when it is too low.

- **Data sources** (all runtime hooks, nothing patched on disk):
  - ALC: `engine.on('meterData')` → `meterData.alc.percent` (Yaesu newcat polls RM4 roughly every 300 ms);
  - Gain: `audioStreamManager.setVolumeGainDb()`;
  - TX state: `engine.on('pttStatusChanged', { isTransmitting })`.
- **Control logic** (decisions use the average over `windowMs` so a single spike does not drive the gain):
  - average ALC above `maxPercent` → cut 1 / 2 / 3 dB depending on how far above;
  - between `targetPercent` and `maxPercent` → dead band, no change;
  - average ALC below `targetPercent` → add 0.3 dB per step (up to 0.5 dB when far below), at most once per 700 ms, and **only** if a non-zero ALC reading was seen during this transmission round — so a rig that does not report ALC is never boosted to maximum;
  - the gain is bounded within the start-of-transmission gain: −18 dB … +6 dB maximal changes; settings add an extra power-based dead band and boost cap.
- **Panel**: adds an **ALC Meter** panel to the radio control toolbar showing live ALC, the window average, and the current gain adjustment.

It is a safety/comfort helper for digital-mode operation; it does not key or unkey the transmitter.

## Settings (global)

| Key | Default | Description |
| --- | --- | --- |
| `targetPercent` | `1.2` | Target ALC level in %; gain is raised when average ALC is below this. |
| `maxPercent` | `5` | ALC limit in %; average ALC above this starts cutting gain. |
| `windowMs` | `600` | Detection/averaging window in ms; `0` means judge per sample. |
| `powerDeadbandPct` | `5` | Only add gain if the output power is more than this many percentage points below the set power. |
| `maxBoostDb` | `2` | Cap for automatic gain boost (dB above the gain at the start of the transmission) when no power meter is available. |

## Compatibility / notes

- Permissions: none. Minimum plugin API: **2.6.0**. Tested with TX-5DR 1.1.0 nightly (plugin API 2.8) and a Yaesu FT-891.
- Hooks `DigitalRadioEngine` prototype methods at runtime; if the host's shape changes the plugin logs an error and stays inactive.
- Adjustments are remembered only for the current transmission round and reset on the next start; the audio gain slider itself keeps the final value.
- The plugin touches only the TX audio gain. If your rig reports ALC differently (or not at all), the plugin logs and makes no boost.

## Log lines

`[Plugin:tx5dr-alc-guard] ALC guard installed …` / `ALC meter panel …`; periodic summary lines contain the current average ALC and applied gain.

## 中文说明

**tx5dr-alc-guard（ALC 自动增益）**：发射时根据电台回报的 ALC 闭环调整发射音频增益（就是界面上的音量/增益滑块），让 ALC 稳定在目标值附近且不超过上限，避免数字模式把音频推过头只增加互调产物。

- 数据来源：`meterData.alc.percent`（Yaesu newcat 约 300 ms 的 RM4）、`audioStreamManager.setVolumeGainDb()`、`pttStatusChanged`。
- 策略：对 `windowMs` 窗口的平均 ALC 做判断；超过 `maxPercent` 按超出量降 1/2/3 dB；在目标与上限之间不动；低于目标时每 700 ms 慢慢加 0.3 dB（差得多时 0.5 dB），并且本轮发射从未见到非零 ALC 时不加，防止不报表的电台被推满；总调整限制在本轮起始增益的 −18 dB ~ +6 dB 之内。
- 电台控制工具栏上会增加一个 **ALC Meter** 小面板，显示实时 ALC、平均值和当前增益。
- 设置（全局）：`targetPercent` 默认 1.2（%）、`maxPercent` 默认 5、`windowMs` 默认 600（0=逐样本）、`powerDeadbandPct` 默认 5、`maxBoostDb` 默认 2。
- 不申请任何权限；最低插件 API 2.6.0；仅调整发射音频增益，不参与 PTT/键控。
