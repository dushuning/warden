# 变更记录

## 未发布

### 界面和网关支持英文（进行中，在 `feat/i18n` 分支）

做法：网关不再为人写句子，只报告“原因代码 + 参数 + 一句英文”。英文给 AI 和命令行看；界面按代码查自己的词条显示成用户的语言，没有词条时显示这句英文。审计库新增 `reason`、`params` 两列，旧记录保持原样。这样网关核心不需要知道语言，英文只写一份。

- 网关已完成：正式代码里的显示文字全部改成原因类型，共 379 种（清单在 `rust/src/reasons/catalog.rs`，导出副本在 `app/src/lib/reasons/catalog.json`，中文词条在 `app/src/lib/reasons/zh.json`）。只给 AI 的说明（接入说明、工具说明、拒绝后的提示）和命令行输出改为英文。保留中文的只有识别敏感列名用的四个关键词。
- 接口变化（界面要跟着改）：
  - 报错多了 `reason`（原因代码）和 `params`；`code` 仍是粗分类，`error` 是英文句子。
  - 成功结果里附带的提醒是 `{code, params, message}`：设置的 `warning`、改主密码后的 `warning`、测试连接的 `message` 和 `notes`、AI 工具配置的单项 `error`。
  - 测试 SSH 登录不再返回拼好的账号和 sudo 摘要，只返回 `capabilities` 数据。
  - 连接类型多了 `group`（分类代码），`label` 和 `categoryLabel` 是英文。
  - 审计记录多了 `reason`、`params`（结果说明）和 `summary`（管理事件的描述）；管理事件的操作者名是 `Administrator` / `Gateway`。
- 行为变化：
  - AI 收到的拒绝原因、提示和工具说明从中文变成英文；放行还是拒绝的判定没有变。
  - 一次保存改了多项设置时，审计里每项各记一行。
  - 执行失败时，审计和 AI 看到的是同一句。
- 验证：`cargo test --locked` 137 项、clippy、两套后端集成测试（`scripts/test-rust-backend.mjs`、`scripts/test-extra-connectors.mjs`）都通过。
- 还没做：界面的语言机制、英文文案、按原因代码显示；托盘菜单、Windows 安装程序、英文文档。**在界面改完之前，这个分支的界面显示是对不上的**（比如测试连接的结果）。

## 1.1.0

首个公开的版本。此前的版本只在小范围内试用，没有公开的变更记录。

这一版的功能说明见 [macOS 试用说明](docs/macOS%20试用说明.md) 和 [Windows 试用说明](docs/Windows%20试用说明.md) 里的“这一版的主要变化”。
