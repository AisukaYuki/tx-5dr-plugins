# TX-5DR 插件（个人收藏）

个人的 [TX-5DR](https://tx5dr.com/) 插件集合，目录结构和文档风格参照官方仓库 [`boybook/tx-5dr-plugins`](https://github.com/boybook/tx-5dr-plugins)。这里**只包含自己编写的插件**，不包含 TX-5DR 内置插件或市场插件。

> English version: [README.md](./README.md)

## 插件列表

| 插件 | 版本 | 最低插件 API | 作用 |
| --- | --- | --- | --- |
| [`tx5dr-qrz-web-upload`](./tx5dr-qrz-web-upload) | 2.0.0 | 2.6.0 | 用 QRZ **网页账号密码**登录把本地 QSO 上传到 QRZ Logbook；只上传（不下载、不去重核对），支持每日定时与每隔 N 小时定时；与内置的 API Key 版 `qrz-sync` 相互独立。 |
| [`tx5dr-cqww-cw`](./tx5dr-cqww-cw) | 1.0.0 | 2.6.0 | CQ WW CW 半自动比赛助手：DX spots（HamQTH CSV、DX Summit、DX 集群 / RBN）、点击 QSY、CW 宏、判重、实时计分记日志，导出 Cabrillo / ADIF。 |
| [`tx5dr-dx-spots`](./tx5dr-dx-spots) | 1.2.4 | 2.6.0 | 主页右侧的 DX Spots 面板（v1.2.4）：实时 HamQTH / DX Summit / Telnet DX 集群 / RBN spot；新 DXCC 看全记录；新波段 / 已通联以呼号按当前 spot 波段判断（新波段 + 未通联；新呼号 = 从未在任何波段通联过），按波段、模式、只看新目标过滤，自带国旗图片，呼号后有 QRZ / HamQTH 查询链接，点击 QSY；仅 160 m–6 m。 |
| [`tx5dr-wwa`](./tx5dr-wwa) | 1.1.0 | 2.6.0 | 主页右栏的 World Wide Award（hamaward.cloud）面板：OnAir 特设台 + DX 集群 spot；按波段 / 模式显示并过滤「今日已通 / 今日未通」（UTC 日，对照所有操作员的本地日志）；显示官网成绩（名次 / 积分 / QSO / 模式 / 波段）；spot 点击 QSY。活动编号可在设置里改（471 = WWA 2027，405 = WWA 2026）。 |
| [`tx5dr-cw-native-pin`](./tx5dr-cw-native-pin) | 1.1.1 | 2.5.0 | 用原生位操作 ioctl（TIOCMBIS/TIOCMBIC）驱动 CW 键控引脚，修 CP2105 ECI 接口的 `ENOTTY`。 |
| [`tx5dr-cw-safe-keying`](./tx5dr-cw-safe-keying) | 1.0.0 | 2.5.0 | 离开 CW 模式时总是释放键控线并关闭 CW 串口，避免发射机被一直键控。 |
| [`tx5dr-hamlib-ptt-guard`](./tx5dr-hamlib-ptt-guard) | 2.0.0 | 2.5.0 | 给每次 PTT 写入加硬超时，PTT-off 自动重试——CAT 卡住时 PTT 不会再挂死。 |
| [`tx5dr-digital-mode-enforce`](./tx5dr-digital-mode-enforce) | 1.0.0 | 2.5.0 | 应用 FT8/FT4 预设后回读电台模式，若还停在非数据模式则重新写入 USB 数据模式。 |
| [`tx5dr-ft891-power`](./tx5dr-ft891-power) | 1.0.0 | 2.5.0 | 把 Yaesu FT-891 加入「可通过 CAT 开关机」的机型白名单。 |
| [`tx5dr-alc-guard`](./tx5dr-alc-guard) | 1.1.0 | 2.6.0 | 发射时闭环控制 ALC：自动调整发射音频增益，让 ALC 稳定在目标值附近且不超过上限。 |
| [`tx5dr-swr-guard`](./tx5dr-swr-guard) | 1.1.0 | 2.5.0 | 驻波超过阈值时硬切断发射并停止自动策略；可选用 Webhook 通知。 |
| [`tx5dr-tune-guard`](./tx5dr-tune-guard) | 1.1.0 | 2.5.0 | 调谐时把发射功率降到设定值（默认 5%），结束后恢复，并屏蔽必然出现的 "playback interrupted"。 |

每个插件目录下都有独立的 `README.md`（中英双语），包含详细说明、设置项和启动日志。

## 仓库结构

```text
tx-5dr-plugins/
  README.md                 # 英文说明
  README.zh-CN.md           # 本文件
  .gitignore
  tx5dr-qrz-web-upload/
    package.json            # 官方风格的 tx5drPlugin 元数据（无需构建）
    tx5dr-plugin.json       # TX-5DR 运行时清单
    index.js
    qrz-web-client.js
    ui/
    README.md
  tx5dr-cqww-cw/              # 比赛助手（index.mjs、ui/、locales/）
  tx5dr-dx-spots/             # 主页 DX Spots 面板（index.mjs、ui/、locales/）
  tx5dr-wwa/                  # 主页 WWA（hamaward.cloud）面板（index.mjs、wwa-parse.mjs、ui/、locales/）
  tx5dr-alc-guard/
  tx5dr-cw-native-pin/        # 另含 addon/cw-keyer-pin/（@tx5dr/cw-keyer-pin 源码与 Linux x64 预编译版）
  tx5dr-cw-safe-keying/
  tx5dr-digital-mode-enforce/
  tx5dr-ft891-power/
  tx5dr-hamlib-ptt-guard/
  tx5dr-swr-guard/
  tx5dr-tune-guard/
```

每个插件目录都是自包含的：源码、运行时清单、可选的 `ui/` 与 `locales/`、README，以及带官方 `tx5drPlugin` 元数据块的 `package.json`。

## 这些插件是怎么工作的

- 全部是 TX-5DR **插件 API v2 的运行时插件**：不写 systemd drop-in，不改 `/usr/share/tx5dr` 下的文件。仓库里唯一的原生二进制是 `tx5dr-cw-native-pin/addon/cw-keyer-pin/` 里随附的 `@tx5dr/cw-keyer-pin` addon 副本——它来自之前的本地补丁，**不是 TX-5DR 自带的**（当宿主没有可用副本（如干净安装）时才会用到）。
- 纯 ESM JavaScript，**没有构建步骤**：`package.json` 里的 `scripts.build` 是空操作，`tx5drPlugin.entry` 一般是 `index.js`（`tx5dr-cqww-cw` 为 `index.mjs`）；TX-5DR 实际读取的是运行时清单 `tx5dr-plugin.json`（schema 版本 1）。
- 所有钩子都在运行时装到宿主已加载的模块原型上，TX-5DR 升级后无需重新打补丁。
- 对于宿主打包成 chunk、没有静态导出的符号，插件会在运行时定位（`resolveTx5drModule()` / `resolveBundleExport()`），和其他自写插件做法一致。

## 安装方法

Linux 宿主（以 deb/rpm 安装 TX-5DR 为例）：

```bash
# 在仓库根目录，把需要的插件拷进宿主数据目录
sudo cp -r tx5dr-qrz-web-upload /var/lib/tx5dr/plugins/
sudo chown -R tx5dr:tx5dr /var/lib/tx5dr/plugins/tx5dr-qrz-web-upload
sudo systemctl restart tx5dr
```

然后打开 TX-5DR 网页，在插件管理里启用。新拷入的插件是「已安装、未启用」状态，启用一次后随服务自启。Windows 上把插件目录拷到 TX-5DR 数据目录的 `plugins` 下并重启即可；运行时只需要插件文件，`package.json`、`README.md` 可以不拷。

## 兼容性

- 在 **TX-5DR 1.1.0 nightly**（插件 API 2.8）+ **Yaesu FT-891** 上开发和验证；多数钩子是为了绕开 FT-891 / CAT / CP2105 的具体问题。
- `tx5dr-cw-native-pin` 仅支持 Linux（使用 Linux 串口 ioctl）。它需要的 `@tx5dr/cw-keyer-pin` 原生 addon 不是 TX-5DR 自带的；插件优先用宿主 `node_modules` 里已有的副本（旧补丁留下的），没有或加载失败时使用插件自带的副本（`addon/cw-keyer-pin/`：源码 + 预编译 Linux x64 二进制；其它架构的重新编译方法见该插件 README）。
- 其余插件按名称包装宿主类；如果以后 TX-5DR 移除了对应符号，插件会保持 inactive 并在日志里写明确错误，不会破坏其他功能。
- `tx5dr-alc-guard`、`tx5dr-qrz-web-upload`、`tx5dr-cqww-cw`、`tx5dr-dx-spots` 与 `tx5dr-wwa` 要求插件 API ≥ 2.6.0，其余要求 ≥ 2.5.0。

## 安全与隐私

- 仓库里**不包含任何敏感信息**：没有账号、密码、API Key、个人呼号或内网地址。
- `tx5dr-qrz-web-upload` 的 QRZ 用户名、密码和会话 Cookie 只保存在你自己宿主机的 TX-5DR 插件数据里（`<数据目录>/plugin-data/tx5dr-qrz-web-upload/global.json`，仅 TX-5DR 服务账号可读）。密码不会回显到设置页，只会发往 `qrz.com`；两步验证码不保存。由于登录接口需要明文密码，它在本地是按明文存放的，请自行限制宿主机访问权限。
- 申请的权限：`tx5dr-qrz-web-upload` → `network`、`logbook:read`、`logbook:write`、`logbook:sync`；`tx5dr-swr-guard` → `network`（仅用于可选 Webhook）；`tx5dr-cqww-cw` → `network`（拉取 DX spots、前缀库 / callbook 以及连接你配置的 Telnet DX 集群）；`tx5dr-dx-spots` → `network`（拉取 HamQTH / DX Summit spot、Telnet DX 集群 / RBN、cty.dat）、`logbook:read`（判断已通联 / DXCC 状态）；`tx5dr-wwa` → `network`（hamaward.cloud 活动 / 成绩页）、`logbook:read`（今日已通检查）。其余插件不申请任何权限。
- `tx5dr-cqww-cw` 的比赛日志与缓存都只保存在本机 TX-5DR 插件数据里（`plugin-data/tx5dr-cqww-cw/`）；除了拉取 spot / 前缀数据和连接你配置的 DX 集群，不会向外发送任何内容。

## 许可证

本个人集合暂未声明许可证。再分发前请联系仓库所有者。`tx5dr-cw-native-pin/addon/cw-keyer-pin/` 里随附的 addon 采用 MIT 许可证（见其 `package.json`）。
