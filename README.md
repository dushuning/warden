# Warden 1.2.1 · 本机 AI 访问网关

**中文** | [English](README.en.md)

**让 AI 编程助手帮你查数据库、看服务器日志，但不把密码交给它。**

Warden 是装在你自己电脑上的一个网关程序。数据库和服务器的账号密码只交给 Warden，加密存在本机；AI 工具只拿到一个令牌，通过 Warden 去访问。Warden 按每条连接的设置放行或拒绝，并记录每一次访问。

支持 Claude Code、Cursor、Codex、VS Code，运行在 macOS 和 Windows 上，Linux 版是实验性的。

**[下载安装包](https://github.com/dushuning/warden/releases/latest)** · [开始使用](#开始使用) · [它防什么，不防什么](#它防什么不防什么)

<p align="center">
  <img src="docs/screenshots/connections.png" width="820" alt="连接列表：每条连接的地址、环境标记、权限、可访问的令牌数和最近使用时间" />
  <br />
  <sub>连接：每条连接单独设权限，新建的默认只读</sub>
</p>

<p align="center">
  <img src="docs/screenshots/approval.png" width="820" alt="写操作确认弹窗：显示哪个令牌要在哪条连接上执行什么命令，30 秒内由人点允许或拒绝" />
  <br />
  <sub>写操作确认：AI 要改东西时先问你，30 秒内没人点就拒绝</sub>
</p>

<p align="center">
  <img src="docs/screenshots/audit.png" width="820" alt="审计：AI 执行过的每条语句按任务归组，包括被拒绝的写操作" />
  <br />
  <sub>审计：每次访问都有记录，包括被拒绝的；同一件事里跨连接的操作归在一组</sub>
</p>

截图里是演示数据。

## 为什么需要它

让 AI 帮忙排查线上问题时，常见的做法是把数据库密码直接写进 AI 工具的配置里。这样有三个问题：

- AI 拿到了密码，可以绕开任何限制直接连数据库。
- AI 想执行什么就能执行什么，包括删改数据。
- 事后不知道它做过什么。

Warden 对应地做三件事：

- **凭据不给 AI**：密码、私钥加密保存在本机的保险箱里，AI 只持有令牌。令牌泄露了可以单独吊销，数据库密码不用改。
- **按连接限制能做什么**：新建的连接默认只读；可以限定 SSH 能执行的命令、数据库里禁止访问的表和列；写操作可以要求人工逐次确认。
- **每次访问都留记录**：包括被拒绝的请求。先写审计记录，再执行。

## 工作方式

```
AI 工具 ──令牌──▶ Warden（本机 127.0.0.1）──凭据──▶ 数据库 / 服务器
                    │
                    ├─ 核对令牌、限速
                    ├─ 判断这条连接上这个操作是否允许
                    ├─ 需要时弹窗让人确认
                    ├─ 先写审计记录
                    └─ 执行，把结果交回 AI
```

AI 工具通过 MCP（AI 工具调用外部功能的通用协议）接入；不支持 MCP 的工具可以用命令行，命令行内部走的是同一个入口，权限和审计完全一样。

## 功能

- **12 种连接**：MySQL、MariaDB、PostgreSQL、SQLite、SQL Server、ClickHouse、MongoDB、Redis、Elasticsearch、OpenSearch、HTTP 接口、Linux 服务器（SSH）
- **加密保险箱**：主密码经 scrypt 派生密钥，AES-256-GCM 整体加密；macOS 上可用钥匙串解锁
- **只读保护**：Warden 检查语句，数据库支持的再由数据库自己拒绝写入（只读事务等）
- **SSH 命令限制**：仅查看、自定义命令名单、不限制三种模式
- **写操作人工确认**：可对全部连接或单条连接开启，30 秒内无人确认即拒绝
- **令牌**：可限定能访问的连接、可收紧为只读、可设有效期、可停用和吊销
- **跳板机**：最多三级，不在本机开放端口
- **审计**：时间、令牌、连接、原文、结果、耗时，可筛选和导出
- **一键接入**：把配置写进 AI 工具的全局配置文件，改之前自动备份

## 它防什么，不防什么

这一节请在使用前读完。

**Warden 防的是**：AI 误操作、AI 越权、事后无据可查。

**Warden 不是沙箱。** 它和 AI 工具运行在同一台电脑、同一个用户身份下，下面这些它做不到：

- **防不了已经控制你电脑的攻击者。** 保险箱解锁期间，密钥在 Warden 进程的内存里。能读其他进程内存的恶意程序可以拿到它。
- **审计记录没有加密，也没有防篡改。** `audit.db` 是本机的普通文件，本机程序（包括 AI 自己的终端）可以修改或删除它。
- **SSH 命令限制是按命令文字做的检查，不是系统级的隔离。** 自定义名单里如果有 `find`、`awk`、`sed`、`xargs` 这类能执行其他命令的程序，AI 可以借它们执行名单以外的命令。真正的限制要放在服务器上：低权限账号，加上只允许特定命令的 sudo 规则。
- **只读的强度因连接类型而异。** MySQL、PostgreSQL、SQLite、ClickHouse 由数据库自己把关，较强；SQL Server 较弱；Redis、MongoDB、Elasticsearch、HTTP 接口只靠 Warden 的规则判断。最可靠的只读，是给连接配一个本身只有读权限的账号。
- **令牌以明文保存在 AI 工具的配置文件里。** 泄露后的危害限于这个令牌被授权的范围，但不是零。
- **SSH 首次连接时记下的服务器指纹，不等于验证了服务器身份。** 请通过可信渠道核对。
- **应用内升级信任的是这个项目的发布流程。** 升级包要用项目的签名钥匙签过才会安装，但钥匙保存在 GitHub 上、由发布流程使用：项目的 GitHub 账号被盗的话，对方可以发布带签名的恶意版本。不想承担这一点，可以在设置里关掉自动检查，自己核对后手动安装。

各类连接的权限细节见 [连接类型说明](docs/连接类型说明.md)。发现安全问题请按 [SECURITY.md](SECURITY.md) 报告。

## 安装

安装包在 [Releases](https://github.com/dushuning/warden/releases) 页面。

| 系统 | 下载 |
|---|---|
| macOS（Apple Silicon，14 及以上） | `.dmg` |
| Windows 10 / 11（x64） | `-setup.exe` |
| Linux（x64） | `.deb`（Debian / Ubuntu 系），**实验性**：界面还没有在真实的 Linux 桌面上验证过 |

安装包没有签名：macOS 的包没有经过 Apple 公证，Windows 的包没有代码签名，首次打开会被系统拦截，需要手动允许。每个文件旁边有 `.sha256` 可以核对。

装好之后，Warden 会提示有新版本，macOS 和 Windows 上可以在应用里一键升级（Linux 只提示，需要自己下载安装）。升级包下载后先验证签名。可以在「设置」里关掉自动检查。这个功能从 1.2.0 开始有，1.1.0 需要手动升级一次。

平台之间的差别：钥匙串解锁和自动锁定只有 macOS 有；Linux 版另外没有开机启动。

## 开始使用

1. **设置主密码。** 首次打开时设置，至少 8 位。**主密码无法找回**：忘记后保险箱打不开，只能删掉数据目录重新配置。macOS 上可以同时存进钥匙串，以后用系统的身份验证解锁。
2. **添加连接。** 在「连接」页点「新增连接」，填地址和账号，先保留默认的「只读」，点「测试连接」后保存。第一次用建议拿测试环境和低权限账号试。
3. **签发令牌并接入 AI 工具。** 在「AI 令牌」页点「接入 AI」，勾选这个令牌能访问的连接，然后选择 Claude Code、Cursor、Codex 或 VS Code，点「一键全局接入」。已经打开的 AI 会话需要重新连接 MCP。
4. **让 AI 查一次，再看审计。** 让 AI 执行一条简单查询，到「审计」页确认这次访问被记下来了。

几件要知道的事：

- 点窗口的 × 只是收起窗口，Warden 留在托盘（菜单栏）里继续工作；退出 Warden 时网关一起停止。
- 每次重新启动后都是锁定状态，解锁前 AI 的请求一律被拒绝。
- 数据在 `~/.warden`（Windows 是 `%USERPROFILE%\.warden`）：连接和令牌加密保存在 `vault.json`，审计记录在 `audit.db`。备份就是退出后复制这个目录。

更详细的步骤和各项功能的说明：[macOS](docs/macOS%20试用说明.md) · [Windows](docs/Windows%20试用说明.md)。

## 接入 AI

推荐在 App「AI 令牌」签发后选择 Claude Code、Cursor、Codex 或 VS Code，点击「一键全局接入」。程序检测常见安装与配置位置，并写入当前用户全局配置。已有同名 Warden 配置会先确认更新，其他服务保留，原文件另存备份。

手动备用（Claude Code）：

```bash
claude mcp add --scope user --transport http warden http://127.0.0.1:7788/mcp --header "Authorization: Bearer <令牌>"
```

不支持 MCP 的工具用命令行（`warden-gateway` 随安装包一起提供，在界面程序旁边；它只向正在运行的 Warden 发请求）：`WARDEN_TOKEN=<令牌> warden-gateway sql <连接名> "<SQL>"`。

## 关于开发方式

这个项目由我独立设计，在 AI 编程助手的协助下完成开发。我负责需求定义、方案取舍、验证和发布。仓库里的 `CLAUDE.md` 是给 AI 助手看的项目说明和约束。

## 许可证

[MIT](LICENSE)

---

以下供想自己构建或参与开发的人阅读。

## 从源码运行

需要 Rust 工具链和 Node 22.13+。

```bash
npm install                 # 仅开发用：后端集成测试的协议夹具与打包脚本
cargo build --release       # 命令行网关 warden-gateway
cd app && npm install
npm run dev                 # 桌面界面（Tauri + SolidJS），在隔离环境里运行：端口 7799、临时数据目录
```

网关也可以不带界面前台运行：`npm start`（或 `target/release/warden-gateway serve [端口]`，默认 7788）。不想自己编译的话，Releases 页面有各平台的“独立网关”压缩包（`warden-gateway-<版本>-…`）；安装包里那个同名程序是精简版，不含 `serve`。数据目录可用环境变量 `WARDEN_HOME` 改。

测试入口见 [测试说明](docs/测试说明.md)；代码结构、保险箱格式、各 AI 工具配置的写法等实现细节见 [实现说明](docs/实现说明.md)。

## 打包

推送 `v` 开头的标签时，GitHub Actions 会在三个平台上各打一份包，传到草稿发布里（见 `.github/workflows/release.yml`）。下面是在本机打包的方式。

**macOS（Apple Silicon）**

```bash
npm run package:app:macos
```

需要 Apple Silicon macOS、Xcode Command Line Tools、Rust 工具链及 Node 22.13+。输出在 `dist/`：ZIP 和 DMG 各一份，内含 Warden.app（界面程序和命令行网关）与试用说明。要求 macOS 14+。使用本地 ad-hoc 签名，**没有 Developer ID 签名和 Apple 公证**，首次打开会被系统拦截。构建仅复制代码和依赖，不会复制 `~/.warden` 或 SSH 私钥。

**Windows（x64）**

```bash
npm run package:app:windows
```

需要 x64 Windows 10/11、Rust（MSVC 工具链）、Node 22.13+、NASM、Strawberry Perl（从源码编 OpenSSL 用）；生成安装程序还需要 Inno Setup 6。安装程序只为当前用户安装、不需要管理员权限，卸载时保留数据目录。**没有代码签名**，首次运行要在 SmartScreen 里点“仍要运行”。

**Linux（x64，实验性）**

```bash
npm run package:app:linux
```

需要 x64 Linux、Rust 工具链、Node 22.13+，以及 Tauri 依赖的系统库（Debian / Ubuntu 上的包名见 `.github/workflows/release.yml` 里 linux 任务的 `apt-get install` 一行）。输出在 `dist/`：界面程序的 `.deb` 和单独的命令行网关压缩包。界面没有在真实的 Linux 桌面上验证过。
