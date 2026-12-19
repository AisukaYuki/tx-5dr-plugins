# tx5dr-ft891-power

**FT-891 Power Button** — adds the Yaesu **FT-891** to TX-5DR's list of radios whose power can be switched on and off over CAT, so the power button in the UI works for this rig.

> 中文说明见文末。

## Background

TX-5DR decides which rigs can be powered off/on over CAT from the `POWER_CAPABLE_RIGS` table (exported by the contracts bundle, `packages/contracts/dist/schema/radio-power-support.js`). The FT-891 (hamlib rig 1036) was not listed, so the power button reported "not supported". On the FT-891, `PS1;` / `PS0;` do work and were verified over CAT (rigctld `set_powerstat 1` turns the radio on, `0` turns it off); the FT-891 has no CAT standby command, so only `off` is advertised.

Previously this was an edit to the `POWER_CAPABLE_RIGS` array in a dist file — lost on every upgrade. This plugin pushes the entry at runtime, with the same effect and no file changes.

## What it does

- Resolves `POWER_CAPABLE_RIGS` from the running server's bundles at load time (retries briefly while the host is still loading chunks).
- If no existing entry already matches `model.test('FT-891')`, it pushes:

```js
{ mfg: /^yaesu$/i, model: /^FT-?891$/i, supportedStates: ['off'] }
```

- On unload it removes the entry it added (cutting the array short to its pre-push length, as the entry was appended at the end).
- Logs `FT-891 power: registered as power-controllable via CAT { states: ["off"], total }`.

After enabling it, the FT-891 appears as power-controllable in the radio power UI: turning power off sends the CAT power-off command; turning it on uses the radio-power flow (TX-5DR reconnects and restores the last frequency/mode afterwards).

## Compatibility / notes

- Permissions: none. No settings. Minimum plugin API: **2.5.0**. Tested on TX-5DR 1.1.0 nightly (plugin API 2.8) + FT-891.
- If `POWER_CAPABLE_RIGS` cannot be found or is not an array, the plugin logs an error and stays inactive.
- Only the Yaesu FT-891 model is matched; other rigs are untouched.
- With the radio off, opening the connection naturally fails (e.g. PTT release / getLevel errors in the log until the rig is powered on) — that is the rig being off, not a plugin fault.

## Log lines

`FT-891 power: module path resolved`, `FT-891 power: registered as power-controllable via CAT`, `FT-891 power: entry already present, nothing to do`, `FT-891 power unloaded`.

## 中文说明

**tx5dr-ft891-power（FT-891 开关机白名单）**：TX-5DR 用 `POWER_CAPABLE_RIGS` 表决定哪些机型支持 CAT 开关机，FT-891（hamlib rig 1036）原本不在表里，界面上的开关机按钮显示不支持。实测 FT-891 支持 `PS1;/PS0;`（rigctld `set_powerstat 1/0` 可开/关机），但没有 standby，所以只声明 `off`。

- 插件在运行时从宿主合约 bundle 里取到 `POWER_CAPABLE_RIGS` 数组，若没有条目匹配 `FT-891` 就 push `{ mfg: /^yaesu$/i, model: /^FT-?891$/i, supportedStates: ['off'] }`；卸载时移除。不改任何文件，升级不丢。
- 启用后电台电源按钮即可用：关机走 CAT 关机；开机后 TX-5DR 会重新连接并恢复上次频率/模式。
- 不申请权限、无设置项；最低插件 API 2.5.0。电台关闭时连接失败的报错（PTT/getLevel 等）属正常现象。
