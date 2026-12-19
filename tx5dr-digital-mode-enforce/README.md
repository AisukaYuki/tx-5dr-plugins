# tx5dr-digital-mode-enforce

**Digital Mode Enforce** — after TX-5DR applies an FT8/FT4 preset, read the rig's mode back and force USB-data if the rig silently stayed on CW or another non-data mode.

> 中文说明见文末。

## The problem

Switching from CW to FT8 could occasionally leave the FT-891 on CW although the server log said "Digital operating state applied": either the preset carried no `radioMode` (and `digitalModeRadioMode` resolved to nothing), or the mode write was reported as successful but the rig never executed it (CAT busy, the CW port just closed, an older command still in the queue). The result was a "digital" transmission in CW.

## What it does

- Wraps `DigitalRadioEngine.prototype.applyDigitalPresetFrequency` (resolved at runtime from the host bundle) and only acts for **FT8 / FT4** presets.
- After the original flow runs, if the radio is connected and can report its mode (`radioManager.getMode()`):
  - read the mode once; if it is already anything other than `CW, CWR, RTTY, RTTYR, LSB, AM, FM, FMN, PKTLSB` (the "wrong modes" set) → do nothing;
  - wait **200 ms** (let queued CAT commands drain) and read again; if it has settled on its own, log `Digital mode verify: settled on its own` and stop;
  - otherwise write the digital data mode: `radioManager.setMode('USB', 'nochange', { intent: 'digital' })` (Hamlib maps that to PKTUSB), wait **500 ms** and read back. **Up to 3 attempts.**
  - log `Digital mode verify: forced { after, attempt }` on success; if it is still in a wrong mode after three tries, log an error `Digital mode verify: could not switch radio out of CW { after }`.
- Nothing else is changed: only the mode of an obviously wrong FT8/FT4 preset.

## Compatibility / notes

- Permissions: none. Minimum plugin API: **2.5.0**. Tested on TX-5DR 1.1.0 nightly (plugin API 2.8) + FT-891.
- If `DigitalRadioEngine.applyDigitalPresetFrequency` is missing from a future host the plugin logs and stays inactive. Readback/setMode errors are logged as warnings and never abort the preset flow.
- A stale cached radio mode in the host can still make this check see an old value (in one field case the host reported CW while `MD` over CAT already answered `MD02` = USB); restarting TX-5DR re-syncs the cached mode.

## Log lines

`Digital mode enforce installed { plugin }`, `Digital mode verify: radio still on a non-digital mode, forcing USB/data`, `Digital mode verify: forced { after, attempt }`.

## 中文说明

**tx5dr-digital-mode-enforce（数字模式强制校验）**：应用 FT8/FT4 预设后回读电台实际模式；若仍停在非数据模式（`CW, CWR, RTTY, RTTYR, LSB, AM, FM, FMN, PKTLSB`）就重新写入 `setMode('USB','nochange',{intent:'digital'})`（Hamlib 落到 PKTUSB）。

- 判断流程：回读一次 → 若为"错误模式"等 200 ms 再读（排除命令队列未执行完）→ 仍不对则最多尝试 3 次「写 USB/data + 等 500 ms 回读」，成功记 `Digital mode verify: forced { after, attempt }`，三次仍失败记错误 `could not switch radio out of CW`。
- 只对 FT8/FT4 预设生效、只纠正明显不对的模式；电台未连接或不能 `getMode()` 时直接跳过。
- 不申请权限；最低插件 API 2.5.0。电台已连接情况下若宿主缓存的模式陈旧（CAT 实际已是 USB 而宿主仍以为 CW），重启 TX-5DR 可重新同步。
