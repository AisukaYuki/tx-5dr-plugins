# tx5dr-swr-guard

**SWR Guard** — stops transmitting when the standing-wave ratio goes above a safe limit, so a bad antenna, a disconnected connector or a wrong band does not keep hitting the radio with reflected power.

> 中文说明见文末。

## What it does

- Watches `meterData.swr` while transmitting (Yaesu newcat samples the SWR meter; `engine.on('meterData')`).
- After a short grace period at the beginning of a transmission (400 ms — the SWR meter has not settled yet), it counts consecutive samples above `swrLimit`. When **2 consecutive samples** (default) are above the limit it:
  1. hard-cuts the current transmission — `forceStopTransmission()`;
  2. by default also stops the engine (the same as clicking Stop in the UI): every automatic strategy pauses and the TX button stays disabled, so the next slot cannot immediately transmit again;
  3. writes an error to the log and stays **locked** until you manually start the engine again.
- During tuning (ATU active) the check is skipped: tuning itself creates a mismatch on purpose.
- Once SWR falls back below the limit for a while, the trip store re-arms for the next transmission.
- Optional **webhook**: when protection trips, POST a JSON payload to `webhookUrl`. `webhookFormat` = `auto` guesses DingTalk / WeCom / Feishu / Slack from the URL; `json` sends a generic JSON body; you can also force one of `dingtalk`, `wecom`, `feishu`, `slack`.

## Settings (global)

| Key | Default | Description |
| --- | --- | --- |
| `swrLimit` | `"2.8"` | SWR limit (a string holding a decimal number). Trip after two consecutive samples above it; re-arms when SWR recovers. |
| `pauseAutomation` | `true` | Also stop every operator after the cut (strategies halt, TX disabled; operators must be started manually again). Set `false` to only cut the current transmission and stay armed for the next one. |
| `webhookUrl` | `""` | Optional `http://` or `https://` URL. Empty disables the webhook. |
| `webhookFormat` | `"auto"` | `auto` / `json` / `dingtalk` / `wecom` / `feishu` / `slack`. |

## Compatibility / notes

- Permissions: `network` (only for the optional webhook). Minimum plugin API: **2.5.0**.
- Hooks `DigitalRadioEngine.prototype.handleCoordinatedPhysicalTxChanged`, `.forceStopTransmission` and `.start` at runtime; no files are modified.
- If the host's exports change, the plugin stays inactive and logs an error.
- With `pauseAutomation: true` (default) the station remains stopped after a trip — this is deliberate; check the antenna and then start the engine/operators again manually. The lock is released by that manual restart.
- A high SWR reading during tuning is ignored; the protection acts only on real transmit samples outside tuning.

## Log lines

`SWR guard installed`, `SWR guard tripped: hard-cutting transmission` (with measured SWR/limit), `SWR guard: automation paused`, webhook result lines (`SWR guard: webhook sent` / `webhook failed`), `SWR guard: SWR back to normal, protection re-armed`.

## 中文说明

**tx5dr-swr-guard（驻波保护）**：发射过程中驻波超过阈值（默认 2.8）时，硬切断当前发射（`forceStopTransmission()`），默认还会把引擎停掉（等同于点界面上的「停止」），所有自动策略暂停、发射按钮不可用，并写错误日志后保持锁定，直到你手动重新启动引擎；驻波恢复后判定重新武装。天调（ATU）调谐期间跳过判定。

- 连续 **2 个** 超限样本才动作；每次发射开始有 400 ms 宽限（SWR 表还没稳定）。
- 可选 **Webhook**：动作时向 `webhookUrl` POST JSON；`webhookFormat=auto` 按 URL 自动识别钉钉 / 企业微信 / 飞书 / Slack，也可显式指定 `json`、`dingtalk`、`wecom`、`feishu`、`slack`。
- 设置（全局）：`swrLimit` 默认 `"2.8"`（字符串形式的小数）；`pauseAutomation` 默认 `true`（同时停掉所有 operator，需手动重新启动）；`webhookUrl` 默认空（关闭）；`webhookFormat` 默认 `auto`。
- 权限：`network`（仅用于可选 Webhook）。最低插件 API 2.5.0。运行时包装 `DigitalRadioEngine` 的相关原型方法，不改任何文件。
