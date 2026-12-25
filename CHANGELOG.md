# 变更记录

## 未发布

### 升级弹窗里的更新说明只显示摘要

- 原来弹窗里是这个版本在本文件里的整节内容，包括做法、实现和验证，又长又带着没渲染的 Markdown 记号。现在只取这一节开头的摘要（第一个小标题之前的几句话），细节留在发布页。
- 只改了发版脚本 `scripts/update-manifest.mjs`，不依赖已安装的版本；已发布的 1.2.1 的 `latest.json` 也换成了只含摘要的（升级包和签名没有动）。
- 摘要现在是中文、英文各一段同时显示；按界面语言只显示一段要改界面，留到以后。

## 1.2.1

安装包体积减半（macOS 的安装包从 26 MB 降到约 14 MB），升级下载更快。功能没有变化。

Installers are about half the size (the macOS one went from 26 MB to about 14 MB), so updates download faster. No change in features.

### 安装包体积减半

- macOS 的 dmg 从 26 MB 降到约 14 MB（本机实测）；Windows 和 Linux 的包按同样的做法缩小，具体数字待 CI 打包后确认。应用内升级下载的升级包约 10 MB。
- 原因和做法：
  - 安装包里原来有两份网关：界面程序里一份，旁边的命令行程序 `warden-gateway` 里又一份。现在安装包里的命令行程序是只向正在运行的网关发请求的精简版（1.3 MB，原来 22 MB），文件名和用法不变，已经配好的 AI 工具不用改。
  - release 构建改用整体优化（fat LTO、单个编译单元），完整的网关从 22 MB 降到 15 MB，界面程序从 29 MB 降到 20 MB。
- 行为变化：安装包里的 `warden-gateway` 不再有 `serve` 和 `service` 两条命令，运行它们会提示去下载独立网关。要不带界面运行网关的，用单独发布的“独立网关”压缩包（三个平台都有，原来只有 Linux 有）。
- 实现：`Cargo.toml` 的 `standalone` 特性（默认开）决定命令行程序带不带网关本体；三个打包脚本用 `--no-default-features` 另编一份放进安装包，并检查它不到完整版的一半大。Linux 上精简版约 7 MB（它还带着静态链接的 OpenSSL），以后可以再缩。
- 验证：本机实际打了一次 macOS 的包，解开核对了精简版能用、应用签名有效、独立网关是完整版；两种编法都过了 clippy，网关单测 137 项通过。Windows 和 Linux 的打包脚本没有在各自的系统上跑过。

## 1.2.0

界面支持中文和英文；有新版本时会提示，macOS 和 Windows 上可以在应用里一键升级。AI 收到的拒绝原因和提示改为英文，判定不变。从 1.1.0 升级需要手动安装这一次。

The interface is now available in Chinese and English. Warden tells you about new versions, and on macOS and Windows it can update itself. Refusal reasons and hints sent to the AI are now in English; what is allowed or refused has not changed. Updating from 1.1.0 is done by hand this once.

### 界面和网关支持中文和英文

做法：网关不再为人写句子，只报告“原因代码 + 参数 + 一句英文”。英文给 AI 和命令行看；界面按代码查自己的词条显示成用户的语言，没有词条时显示这句英文。这样网关核心不需要知道语言，英文只写一份，以后加语言只加词条。

用户能看到的变化：
- 设置页新增“语言”：跟随系统（默认；系统是中文用中文，其余英文）、中文、English。换语言立即生效（页面重新加载，不需要重新解锁）。
- 托盘菜单、Windows 安装程序跟着有了英文。
- AI 收到的拒绝原因、提示和工具说明从中文变成英文；放行还是拒绝的判定没有变。命令行输出改为英文。
- 一次保存改了多项设置时，审计里每项各记一行。
- 审计导出的文件里，结果说明和管理事件的描述是英文（另有原因代码）；升级前的旧记录保持当时的中文。
- 审计页的文字搜索按库里存的原文匹配：升级后的记录里，结果说明存的是英文，用中文搜不到它们；SQL、命令和连接名不受影响。

内部变化：
- 网关：`rust/src/reasons.rs` 和 `reasons/catalog.rs`（379 种原因）；`server.rs` 的报错只接受原因类型；审计库新增 `reason`、`params`、`summary` 三列，启动时自动补列，旧记录不动。
- 接口：报错多了 `reason` 和 `params`；成功结果里附带的提醒是 `{code, params, message}`；测试 SSH 登录只返回账号、组、sudo 状态这些数据；连接类型多了 `group`；管理事件的操作者名是 `Administrator` / `Gateway`。
- 界面：文案拆成 `messages/zh.ts` 和 `messages/en.ts`，由类型检查保证结构一致；`lib/reasons.ts` 按原因代码出句子，这一层放在 `lib/api.ts`；接入诊断和启动失败的识别改为按原因代码。

验证：网关单测 137 项、clippy、两套后端集成测试、界面类型检查、界面测试 184 项、界面壳 clippy、真实网关冒烟都通过；英文界面在浏览器预览里看过主要页面。

发布时没有验证的：
- 托盘菜单换语言、Windows 安装程序的英文没有在真机上实测。
- 英文文案约 900 条、网关的英文句子 379 条、英文文档 6 份，都没有人校对。

### 应用内升级

原来在“明确不做”的清单里，2026-12-25 用户重新提出。

用户能看到的变化：
- 有新版本时，侧栏底部出现一行提示；点开看更新说明，macOS 和 Windows 上可以一键升级，Linux 上给出下载页。
- 设置页“关于”里多了“软件更新”（手动检查）和“自动检查更新”（默认开）。自动检查在启动后和之后每天一次，只向 GitHub 查最新版本号，不带标识，不会自动下载或安装。
- 升级时 Warden 会退出并重新打开，正在执行的 AI 请求会中断，之后需要重新解锁；弹窗里写明了这一点。

做法：
- 检查、下载、验签用 Tauri 官方的更新插件（新增依赖 `tauri-plugin-updater`）。安装按平台分：macOS 由插件替换应用包；Windows 运行验过签的现有安装程序（`/SILENT /RELAUNCH`），它本来就会关掉旧版本、装完重开；Linux 只提醒。
- 页面不直接用插件，只经界面壳的四个命令（`update.rs`），不传版本号和下载地址；权限清单没有放开。
- 发布流程：macOS 打包多出一个只含 `Warden.app` 的 `.app.tar.gz`；`publish` 任务给三个平台的升级包签名并生成 `latest.json`（`scripts/update-manifest.mjs`），更新说明取自本文件对应版本的一节。

安全边界：
- 新的保证：升级包必须用项目的钥匙签过、且签名里的版本号与清单一致才会安装；永远不自动安装；页面无法指定下载地址。
- 签名私钥放在 GitHub 的 `release` 环境里，该环境需要仓库所有者批准，只有 `publish` 任务能拿到。
- 去不掉的风险：GitHub 账号被盗时，对方可以发布带签名的版本（已写进 README 的“它防什么，不防什么”）。

验证：界面类型检查和测试 190 项通过（新增 6 项升级界面的用例）；界面壳在 macOS 上编译并通过 clippy；清单脚本用本机钥匙试跑，签名里确实绑定了版本号。

发布时没有验证的（要有下一个版本才能测）：
- macOS 上替换应用包并重新打开；Windows 上静默运行安装程序并重新打开。计划用 1.2.1 验证从 1.2.0 升级的整条路。

## 1.1.0

首个公开的版本。此前的版本只在小范围内试用，没有公开的变更记录。

这一版的功能说明见 [macOS 试用说明](docs/macOS%20试用说明.md) 和 [Windows 试用说明](docs/Windows%20试用说明.md) 里的“这一版的主要变化”。
