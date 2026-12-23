# Warden 1.1.0 · 本机 AI 访问网关

**让 AI 编程助手帮你查数据库、看服务器日志，但不把密码交给它。**

Warden 是装在你自己电脑上的一个网关程序。数据库和服务器的账号密码只交给 Warden，加密存在本机；AI 工具只拿到一个令牌，通过 Warden 去访问。Warden 按每条连接的设置放行或拒绝，并记录每一次访问。

支持 Claude Code、Cursor、Codex、VS Code，运行在 macOS 和 Windows 上，Linux 版是实验性的。

<p align="center">
  <img src="docs/screenshots/connections.png" width="760" alt="连接列表：每条连接的地址、环境标记、权限和可访问的令牌数" />
</p>

<table>
  <tr>
    <td><img src="docs/screenshots/audit.png" alt="审计：AI 执行过的每条语句，包括被拒绝的写操作" /></td>
    <td><img src="docs/screenshots/tokens.png" alt="AI 令牌：每个令牌能访问哪些连接、何时到期" /></td>
  </tr>
  <tr>
    <td align="center">审计：每次访问都有记录，包括被拒绝的</td>
    <td align="center">令牌：限定每个 AI 工具能访问的连接</td>
  </tr>
</table>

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

各类连接的权限细节见 [连接类型说明](docs/连接类型说明.md)。发现安全问题请按 [SECURITY.md](SECURITY.md) 报告。

## 安装

安装包在 [Releases](https://github.com/dushuning/warden/releases) 页面。

| 系统 | 下载 |
|---|---|
| macOS（Apple Silicon，14 及以上） | `.dmg` |
| Windows 10 / 11（x64） | `-setup.exe` |
| Linux（x64） | `.deb`（Debian / Ubuntu 系），**实验性**：界面还没有在真实的 Linux 桌面上验证过 |

安装包没有签名：macOS 的包没有经过 Apple 公证，Windows 的包没有代码签名，首次打开会被系统拦截，需要手动允许。每个文件旁边有 `.sha256` 可以核对。

## 从源码运行

需要 Rust 工具链和 Node 22.13+。

```bash
npm install                 # 仅开发用：后端集成测试的协议夹具与打包脚本
cargo build --release       # 命令行网关 warden-gateway
cd app && npm install
npm run dev                 # 桌面界面（Tauri + SolidJS），在隔离环境里运行：端口 7799、临时数据目录
```

桌面界面把网关直接跑在自己的进程里：点窗口的 × 只是收起窗口，Warden 留在托盘（菜单栏）里，网关继续工作；退出 Warden 时网关一起停止。

首次打开设置主密码。**主密码无法找回**：忘记后保险箱打不开，只能删掉数据目录重新配置。网关每次重新启动后都处于锁定状态。

- 网关也可以不带界面前台运行：`npm start`（或 `target/release/warden-gateway serve [端口]`，默认 7788）
- 数据目录：`~/.warden`（Windows 是 `%USERPROFILE%\.warden`；可用环境变量 `WARDEN_HOME` 改）
- 连接配置加密保存在 `vault.json`，审计记录在 `audit.db`

安装后的使用步骤见 [macOS 试用说明](docs/macOS%20试用说明.md) 和 [Windows 试用说明](docs/Windows%20试用说明.md)。

## 接入 AI

推荐在 App「AI 令牌」签发后选择 Claude Code、Cursor、Codex 或 VS Code，点击「一键全局接入」。程序检测常见安装与配置位置，并写入当前用户全局配置。已有同名 Warden 配置会先确认更新，其他服务保留，原文件另存备份。

手动备用（Claude Code）：

```bash
claude mcp add --scope user --transport http warden http://127.0.0.1:7788/mcp --header "Authorization: Bearer <令牌>"
```

不支持 MCP 的工具用命令行：`WARDEN_TOKEN=<令牌> target/release/warden-gateway sql <连接名> "<SQL>"`。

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

Windows 与 macOS 的差别：没有钥匙串解锁和自动锁定；跳板隧道改用短暂的回环监听口（独占、只接受网关本进程的连接）。

## 关于开发方式

这个项目由我独立设计，在 AI 编程助手的协助下完成开发。我负责需求定义、方案取舍、验证和发布。仓库里的 `CLAUDE.md` 是给 AI 助手看的项目说明和约束。

## 许可证

[MIT](LICENSE)

---

以下是实现层面的说明，供想了解细节或参与开发的人阅读。

## Rust 后端结构与验证

`warden-core` 是可复用的 Rust library，`warden-gateway` 是复用它的命令行程序；桌面界面（`app/`，Tauri + SolidJS）把同一个库链接进自己的进程运行，页面经界面壳转发访问管理接口。网关的库与命令行程序在同一 Cargo 包中，源码位于 `rust/src/`；界面壳是同一工作区里的另一个包（`app/src-tauri`），两者共用一个锁文件。

保险箱继续使用 version 1：scrypt（N=131072/r=8/p=1）和 AES-256-GCM；沿用 `vault.json`、SQLite 审计表和现有 API/MCP 入口，无需重新配置。每个数据目录只允许一个 Rust 网关写入；退出后重新打开仍需解锁。SQL 每次仅允许一条语句，分号检查保持保守策略，字符串内的分号使用 `CHAR(59)` 表示。

```bash
cargo test
node scripts/test-rust-backend.mjs  # 先 cargo build --release；7799 必须空闲
node scripts/test-rust-service.mjs  # macOS：专属 7799 launchd 测试代理，结束后清理
```

网关、界面组件测试和真实网关冒烟的入口见 [测试说明](docs/测试说明.md)。CI 自动执行网关的格式、clippy、单元与协议集成检查，以及界面的类型检查、组件测试和界面壳的 clippy。

集成测试使用临时目录、协议夹具和官方 MCP 客户端，覆盖 v1 保险箱互读（`scripts/legacy-vault.mjs` 按早期 Node 网关的格式写入和回读）、权限与审计、MySQL 只读事务、Redis AUTH/SELECT、SSH 密码/加密私钥及三层跳板。早期的 Node 实现已移除，后端只有 Rust 一套；命令行直接使用 `target/release/warden-gateway`。

### 令牌再次接入与配置范围

在 AI 令牌列表点击「接入」可再次为所选工具配置全局 MCP。新令牌原文存入现有加密保险箱，读取需再次验证主密码并记录审计；普通列表不返回原文。旧令牌摘要无法逆向还原，可粘贴已保存的令牌或另行签发，现有授权不会自动失效。

默认全局接入；手动命令也使用 `--scope user`，适用于本机当前用户所有项目。已有项目级同名配置可能覆盖全局配置，需要在 AI 工具中检查。外部新增配置后，已有 Claude Code 会话建议退出并用 `claude --continue` 恢复，再检查 `/mcp`。参考 [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)。

SSH 提供默认查看、自定义允许名单、不限制三种策略；自定义空名单拒绝全部命令。命令词前缀匹配与 shell 元字符拦截仅为网关限制，不构成系统沙箱；请配合低权限远程账号。

### 全局 AI 工具接入实现

`rust/src/integrations.rs` 负责固定位置检测与配置合并，不执行 shell，不递归扫描用户文件。Claude Code 写入 `~/.claude.json` 的 `mcpServers`，Cursor 写入 `~/.cursor/mcp.json`，Codex 写入 `~/.codex/config.toml`（尊重 `CODEX_HOME`），VS Code 写入 macOS 默认本地用户的 `Library/Application Support/Code/User/mcp.json`（`servers`）。

检测只返回工具名、来源、配置路径与是否存在 Warden；不返回配置原文或令牌。配置写入要求已解锁管理会话、有效未吊销令牌与匹配的配置修订值；错误格式、符号链接和并发变化均拒绝覆盖。新文件与备份权限 0600，临时文件同步后原子替换。TOML 保留注释；JSON/JSONC 整理为标准 JSON，原注释保留在备份。工具中的令牌以其支持的静态认证配置存储，锁定/吊销仍由网关实时执行。

这是本机默认用户配置接入，不保证自动识别便携安装、自定义配置目录或远程执行环境；未检测到的工具仍可选中后写入默认配置。只发现残留配置会单独标记。VS Code 非默认 Profile 或自定义 Agent harness 需检查其实际 MCP 来源。已打开的 AI 会话可能需重启或重新连接，并在工具中确认启用；写入成功不等同于客户端已成功连接。

自动化协议测试设置 `WARDEN_CLIENT_HOME` 指向临时 AI 配置根目录（禁用真实路径检测），与独立的 `WARDEN_HOME` / 7799 网关配合。测试绝不调用真实用户配置写入。

格式依据：[Claude Code](https://code.claude.com/docs/en/mcp)、[Cursor](https://cursor.com/docs/context/mcp)、[Codex](https://developers.openai.com/codex/mcp/)、[VS Code](https://code.visualstudio.com/docs/copilot/customization/mcp-servers)。

### SSH 身份与 MCP 配置备份

SSH 主机指纹采用 TOFU，保存在加密保险箱中，校验早于凭据发送；首次连接仍需通过可信渠道核对指纹。设置页提供指纹查看和验证主密码后的移除入口。跳板传输在 macOS 上不暴露本机 TCP 监听口，MySQL 的 Unix socket 适配验证连接进程身份；Windows 上改用短暂的回环监听口，同样只接受网关本进程的连接。

MCP 配置每个工具只保留最近一份备份，备份不保留 Warden 项及其旧令牌，恢复其他配置后可在 App 内重新接入。旧版已生成的备份会在下一次成功配置对应工具时清理，本轮测试不扫描或修改真实用户配置目录。

### 钥匙串解锁

钥匙串使用当前用户的 macOS 登录钥匙串，记录绑定保险箱目录和随机 salt。读取前每次调用系统身份验证，不会自动解锁或向界面返回主密码。写入失败不影响保险箱创建或手动解锁，会显示错误提示。测试设置 `WARDEN_KEYCHAIN_MODE=disabled`，不访问真实登录钥匙串。

旧版界面有“退出后保持运行”（把网关装成 launchd 后台服务，并在两种运行方式之间交接解锁状态）。新界面关窗口后本来就留在后台，这个选项已经取消；新版启动时会自动卸载旧版留下的后台服务。命令行网关仍保留 `service install` 等子命令。

### 扩展连接类型（1.0.0 build 8）

新增 MariaDB、PostgreSQL、SQLite、MongoDB、ClickHouse、Elasticsearch、OpenSearch，连同原有 MySQL、Redis、Linux SSH，共 10 种连接。1.1.0 又加了 SQL Server 和通用的 HTTP 接口，现在是 12 种；MySQL、MariaDB、Redis 也可以开启 TLS。各类型的权限语义和限制以《连接类型说明》为准。所有类型经过现有令牌范围、锁定与审计检查，新增连接默认只读。原有 MCP 工具名称和 CLI `sql` 命令继续兼容。

- MariaDB 复用 MySQL 原生协议和只读规则。
- PostgreSQL 原生驱动支持密码 / SCRAM、单条 SQL、只读事务与 TLS；查询值用文本保留精度。
- SQLite 使用本机已有文件，不创建数据库；原生只读打开、query_only 和 authorizer 限制禁止 ATTACH、加载扩展、文件函数及危险 PRAGMA。
- MongoDB 使用官方 Rust 驱动，支持指定节点直连、密码 / SCRAM、认证数据库和 TLS，以及 find、aggregate、count、listCollections、insertOne、updateMany、deleteMany。暂不支持 SRV、副本集自动发现或 SSH 跳板；聚合写出与服务端 JavaScript 一律禁止。
- ClickHouse 使用 HTTP / HTTPS SQL 接口，默认端口 8123 / 8443；只读请求带服务器 readonly=1。查询不能覆盖输出格式、运行设置或导出文件。
- Elasticsearch / OpenSearch 使用 HTTP / HTTPS 与 Basic Auth，默认端口 9200。只读仅开放搜索、计数、文档读取和指定元数据接口；读写连接支持结构化 CRUD 请求。无外部 URL、代理、重定向或自定义查询参数。

除 SQLite 和 MongoDB 外，新增网络类型支持已有最多三跳 SSH 链，未增加本机 TCP 监听口。TLS 开启时校验证书及主机名，不提供跳过验证开关。建议使用服务端只读 / 最小权限账号：Warden 的语句策略不是数据库自定义函数、外部插件或服务器权限的沙箱。

调用格式和示例见 [连接类型说明](docs/连接类型说明.md)。回归：`cargo test --locked`、`node scripts/test-extra-connectors.mjs`、`node scripts/test-rust-backend.mjs`。脚本使用临时保险箱、7799 网关与本机协议模拟服务，不接触真实凭据；真实部署的版本、证书和账号策略仍需在试用中核验。
