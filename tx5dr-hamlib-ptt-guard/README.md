# tx5dr-hamlib-ptt-guard

**Hamlib PTT Guard** — puts a hard timeout on every PTT write and retries releasing PTT, so an unanswered CAT/Hamlib call can no longer leave the transmitter keyed.

> 中文说明见文末。

## Background

With the FT-891 it can happen that the radio does not answer a CAT command while transmitting (or the CAT interface is busy / just went away), and a PTT write then takes a very long time or hangs. Once PTT-off is stuck behind such a call, the transmitter stays keyed. In one observed case `Post-connect PTT release failed … newcat_set_cmd_validate: 'TX0;' != '' … read timeout` blocked the engine start; the PTT call had been waiting on a Hamlib operation for 9 seconds or more.

This used to be two patches to `HamlibRuntime.js` / `PhysicalRadioManager.js`. Since TX-5DR 1.1.0 those files are bundled; this plugin wraps the one method that is in the main process regardless of whether Hamlib runs in-process or as a separate `rigctld`: **`PhysicalRadioManager.prototype.setPTT`**.

## What it does (all in memory, nothing written to disk)

- Replaces `PhysicalRadioManager.prototype.setPTT(state)` with a guarded version:
  - `state = true` (**PTT on**): **1 attempt**;
  - `state = false` (**PTT off**): up to **3 attempts**, separated by `RETRY_DELAY_MS = 300 ms`;
  - every attempt runs inside `Promise.race` against a **2500 ms** hard timeout (`PTT_DEADLINE_MS`). If the deadline fires, the call is rejected with `Error("PTT on|off exceeded 2500ms")` carrying `pttDeadlineExceeded = true` — the upper layers see a PTT failure instead of hanging forever;
  - **no retry after a deadline timeout** (the underlying call is still blocked; retrying would only queue another blocked call). Non-timeout errors are retried for PTT-off;
  - logs a warning per failed attempt (`PTT off attempt 1/3 failed, retrying`) and an error when all attempts fail (`PTT off failed after 3 attempt(s)`), then throws the last error.
- Logs `PTT guard installed { plugin, target: 'PhysicalRadioManager.setPTT', deadlineMs: 2500, offAttempts: 3 }`.
- On unload, restores the original `setPTT` (only if the wrapped function is still the installed one).

The original method is still what actually talks to Hamlib; the wrapper only bounds the waiting time and adds retries.

## Compatibility / notes

- Permissions: none. No settings. Minimum plugin API: **2.5.0**. Tested on TX-5DR 1.1.0 nightly (plugin API 2.8) + FT-891.
- If `PhysicalRadioManager` (or its `setPTT`) is not present in the host bundle, the plugin logs `PTT guard: cannot import PhysicalRadioManager, plugin inactive` / `…setPTT is missing` and does nothing.
- It does not distinguish radio models: the timeout applies to any rig driven through `PhysicalRadioManager.setPTT`.
- Combined with the TX-5DR connect flow: if the post-connect PTT release still fails after the bounded wait, the engine will report the PTT error; but it will no longer be stuck for an unbounded time.

## Log lines

`PTT guard installed { plugin, target, deadlineMs, offAttempts }`, `PTT off attempt 1/3 failed, retrying { error }`, `PTT off failed after 3 attempt(s) { error }`, `PTT guard unloaded`.

## 中文说明

**tx5dr-hamlib-ptt-guard（PTT 写入有界化）**：FT-891 发射时可能不回 CAT 或 CAT 正忙，PTT 写入会卡很久；一旦 `PTT-off` 被堵在后面，发射机就会一直保持键控。此插件在运行时包装**主进程**里的 `PhysicalRadioManager.prototype.setPTT`（无论 Hamlib 跑在进程内还是独立 `rigctld` 都经过这里）：

- **PTT-on**：只试 1 次；**PTT-off**：最多试 3 次，间隔 300 ms；
- 每次调用用 `Promise.race` 加 **2500 ms 硬超时**；超时抛出 `PTT on/off exceeded 2500ms`（error 上带 `pttDeadlineExceeded`），上层不会无限等待；
- 已经超时的调用**不再重试**（底层还堵着，重试只会再排一次阻塞）；非超时的错误在 PTT-off 时重试；
- 每次失败记警告（`PTT off attempt n/3 failed, retrying`），全部失败记错误（`PTT off failed after 3 attempt(s)`）并抛出最后的错误。

不申请权限、无设置项；最低插件 API 2.5.0。1.1.0 起不再改 `HamlibRuntime.js` / `PhysicalRadioManager.js` 文件，卸载即恢复原方法；找不到 `PhysicalRadioManager.setPTT` 时插件保持 inactive 并记录错误。
