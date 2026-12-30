# Warden

本机 AI 访问网关：替本机的 AI 工具加密保管数据库、Redis、Linux 服务器等连接的凭据。AI 只拿令牌，经网关访问；网关按连接和令牌的权限放行或拒绝，并审计每一次访问。个人项目。

## 开工前先读

- `docs/连接类型说明.md`：各类连接的权限语义（只读、SSH 的查看命令与额外允许的命令、管道、sudo、禁止路径、拒绝提示等）。
- `docs/测试说明.md`：测试入口和隔离规则。
- `README.md` 的“它防什么，不防什么”：已经定下的安全边界，不要推翻。
- 代码注释里提到的《开发记录》是公开之前的内部开发日志，不在这个仓库里；相关的结论已经写在注释本身和上面几份文档里。

## 结构

- `rust/src/`：网关 `warden-core`（库）和 `warden-gateway`（命令行程序）：HTTP 管理接口 + MCP + 命令行。操作系统差异集中在 `platform.rs`（`platform/unix.rs`、`platform/windows.rs`）；新的平台差异放进去，不在别的模块各写 `cfg`。现有的例外：连接器里“驱动怎么进隧道”的几处（`connectors.rs`、`data_connectors.rs`）、各 AI 工具的配置路径（`integrations.rs`）、ssh 配置的位置（`ssh_config.rs`）。
  - `server.rs` 路由、授权、审计落账；`policy.rs` 权限判定；`connectors.rs` / `data_connectors.rs` 各类连接的执行；`vault.rs` 加密保险箱；`audit.rs` 审计库；`integrations.rs` 写 AI 工具的配置；`ssh_config.rs` 解析本机 ssh 配置；`keychain.rs`、`service.rs`、`maintenance.rs` 是平台相关部分。
- `app/`：桌面界面（Tauri + SolidJS）。
  - `app/src-tauri`：界面壳。托盘、窗口生命周期、单实例；**网关在它的进程里运行**，页面经它转发管理接口（页面不直接请求网关）。
  - `app/src`：页面。`screens/` 页面，`ui/` 样式件，`lib/` 状态、接口、文案和纯逻辑；平台差异集中在 `lib/platform.ts`。连接、令牌、审计三页各分成界面（`screens/Xxx.tsx`）和状态与操作（`screens/xxx/model.ts`），连接页的弹窗也在 `screens/connections/` 下。`lib/reactive.ts` 和 `ui/View.tsx` 是页面写法的基础（信号、容器、函数子元素的隔离），改之前先读文件头的说明。
  - `app/tests`：vitest 测试；`fakeGateway.ts`、`harness.ts`、`nsh.ts` 是替身和操作助手。
- `vendor/tiny_http`：网关用的 HTTP 库的源码，带一处线程池的修复（上游已停止更新）。它是第三方代码，不按本项目的约定改；为什么在这里、改了什么见同目录的 `WARDEN.md`。
- `scripts/`：打包脚本和后端集成测试（Node 只用于这些，不是运行时）。

## 必须遵守

- **一律用中文回答**，文档和提交信息也用中文。
- **测试只用端口 7799 和临时数据目录**，绝不能碰 7788 上用户真实的网关和保险箱。手动起测试网关：
  `WARDEN_HOME=<临时目录> WARDEN_KEYCHAIN_MODE=disabled WARDEN_CLIENT_HOME=<临时目录>/ai-clients target/release/warden-gateway serve 7799`
  设置 `WARDEN_CLIENT_HOME` 是为了不改写本机真实的 AI 工具配置。
- **安全边界不能退让**：AI 永远拿不到任何凭据（密码、私钥、令牌原文）；凭据不进日志、审计和错误信息；授权检查在执行前，审计先落账再执行。涉及这些的改动要说明新的保证是什么。
- **提交信息格式**：`type(scope): 中文描述`，空一行写正文，最后一行 `Commit-By: AI`。功能改动按模块拆开提交。
- **提交与推送的授权**（2026-12-30 定）：改动做完、该跑的检查全过之后，AI 直接本地提交，不用等用户说；只改文档的不需要跑检查。检查没过或还有没验证的部分时不提交，在总结里说明。推送、打标签、发版仍然等用户明确说：推到公开仓库收不回来。
- 界面风格：按 macOS 系统自带软件的规范，克制、原生；颜色只用系统语义色，状态色只用于状态。具体规则（颜色、字号、样式件、动效、平台差异）见 `DESIGN.md`，改界面前先读。文案集中在 `app/src/lib/messages/`，不要在组件里写死显示文字。
- **中文和英文两种语言**，分工如下，改动时不要打破：
  - **网关不为人写句子，也不知道用户读哪种语言。** 它报告的每个结果都是“原因”：代码 + 参数 + 一句英文。新增一种结果时，在 `rust/src/reasons/catalog.rs` 加一行（代码名、参数、英文），在 `app/src/lib/reasons/zh.json` 加同名的中文模板，再用 `WARDEN_WRITE_CATALOG=1 cargo test --locked the_exported_catalogue` 更新导出的清单。`server.rs` 的报错函数只接受原因类型；数据库驱动和系统报的原文不翻译，经 `reasons::from_error` 作为参数带出去。
  - **只给 AI 看的文字**（MCP 接入说明、工具说明、拒绝后的提示）**和命令行输出只有英文**，直接写在代码里。
  - **界面文案**：先在 `app/src/lib/messages/zh.ts` 加，再在 `en.ts` 补同名的一项（结构不一致时类型检查不过）。组件从 `lib/messages` 取。拼句子用的标点也在文案里，不要在代码里写死“：”“、”。
  - **不要按文字做判断**：要区分是哪一类原因，用原因代码（审计记录的 `reason`、`ApiError.reason`），不要匹配中文或英文句子。
  - 用户自己写的内容（连接名、说明、分组、令牌名）、AI 写的任务标题、SQL 和命令，原样显示，不翻译。
  - 语言的选择存在界面的本地存储里（`lib/language.ts`），换语言整页重新加载；按语言取不同宽度用 `byLanguage`，组件里不各自判断语言。
- **SSH 权限只有两个问题**，改这一块时不要再长出第三个：可以用哪些命令（预设的查看命令始终是基础；`extraCommands` 在其上额外放行；`sshUnrestricted` 不再限制），以及能不能用 sudo（`allowSudo`，只决定身份）。“只读”不是单独的设置，由前两项算出。网关里只通过 `policy::SshAccess` 读这件事，界面里只通过 `lib/api.ts` 的 `SshAccess` / `sshReadonly`。不要再引入“名单替换查看命令”的模式或第二套读写概念（2026-12-29 定，旧的自定义命令模式、允许访问的目录、sudo 服务授权因此删除；旧数据在解锁时由 `migrate_ssh_access` 迁移）。
- 代码约定：不重复实现；数字和字面量要有名字；函数和关键逻辑的注释写“为什么”而不是“做了什么”；不随意加依赖。
- 每做完一项，在 `CHANGELOG.md` 里记一条：做了什么、为什么这样定。

## 常用命令

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo clippy --locked --no-default-features --all-targets -- -D warnings   # 安装包里的精简版命令行（不带 serve / service）也要过
npm run test:backend            # Rust 单测 + 构建 release + 两套协议集成测试（占用 7799，不能并行）
npm run version:set -- 1.2.0    # 发版时改版本号：十一个文件里的十四处一起改；npm run version:check 只核对是否一致
```

界面（在 `app/` 目录下运行；开发和手动运行一律经 `scripts/isolated.mjs`，它固定用 7799 和临时数据目录）：

```sh
npm run check                   # 类型检查
npm test                        # 组件与逻辑测试（假网关，不起真实网关）
npm run dev                     # 开发运行（隔离环境）
npm run test:smoke              # 真实网关冒烟：进程内网关 + 界面用的转发函数（占用 7799）
npx tauri build --bundles app   # 开发用的包（名字是 Warden Next，与已安装的正式版并存）
npm run package:app:macos       # 在仓库根运行：正式安装包（Warden.app 的 DMG，另有升级包和独立网关，输出到 dist/）
npm run package:app:windows     # 在仓库根运行（Windows）：单文件安装程序和压缩包，输出到 dist/；需要 Inno Setup 6
npm run package:app:linux       # 在仓库根运行（x64 Linux）：实验性的 deb 和命令行网关压缩包，输出到 dist/
cargo clippy --locked -p warden-app --all-targets -- -D warnings   # 界面壳（在仓库根运行）
```

## 升级

应用里可以检查新版本并一键升级（macOS、Windows；Linux 只提醒）。更新通道能让所有已安装的 Warden 运行新代码，改这一块时守住下面几条：

- **升级包必须验签才安装。** 验签用官方更新插件，不自己实现；公钥在 `app/src-tauri/tauri.conf.json`，签名里绑定版本号（`requireSignedVersion`）。不要加“跳过验签”“换下载地址”之类的开关或环境变量。
- **永远不自动安装。** 自动的只有“查一下有没有新版本”，可以在设置里关。
- **页面不直接用更新插件。** 只经 `app/src-tauri/src/update.rs` 的几个命令，不传版本号和地址；权限清单里不加 `updater:` 的权限。
- **签名私钥只在发布流程的 `release` 环境里**（GitHub 上设了需要仓库所有者批准），打包任务拿不到。私钥不进仓库、不进日志。
- 发版步骤：推 `v*` 标签 → 三个平台打包 → 在 Actions 里批准 `publish` 任务（它给升级包签名并生成 `latest.json`）→ 检查草稿 → 点发布。已安装的 Warden 只看“最新的已发布版本”，草稿阶段不会收到提示。
- 升级弹窗里的更新说明只取 `CHANGELOG.md` 里 `## <版本号>` 那一节开头的摘要（第一个 `###` 小标题之前）：一两句用户能看懂的话，中文一段、英文一段（段落之间空一行；弹窗按界面语言只显示其中一种，含汉字的段落算中文），不用 Markdown 记号（弹窗不渲染）。细节写在小标题下面。发版前把“未发布”改成版本号。

## 用户已明确不做的事

备份恢复、拒绝事件的系统通知、批量测试连接、独立审批收件箱、把 SSH 首次信任改成人工确认。除非用户重新提出，不要主动加。

讨论过、暂时不做的（用户重新提出时再做）：

- **SSH 文件上传**（2026-12-16）：手动 `scp` 虽然烦但能用，安装包这类文件本来就值得人过一眼；加了它，网关第一次要按 AI 的要求读本机文件，多一条要长期守的边界。
- **本机 WSL / 本机虚拟机连接**（2026-11-20）：本机的 AI 能直接运行 `wsl`，Warden 的限制管不住，界面上却会显示成受限。

以后再有“讨论过、决定不做”的事，在这一节加一行：是什么、哪天定的、为什么不做。这类决定不改代码，提交历史里留不下痕迹，只有这里能记住。

2026-12-25 起“应用内更新”从“不做”改为“要做”，已实现（见下面“升级”）。

2026-11-11 起有两项从“不做”改为“要做”，均已实现：系统托盘（点 × 缩到托盘，界面和网关同生同灭）；Windows 安装包覆盖升级时自动关闭旧版并重新打开。macOS 的升级仍由用户手动退出后安装。
