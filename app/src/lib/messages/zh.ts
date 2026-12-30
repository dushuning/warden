// 界面文案的中文版，也是结构的基准：英文版（en.ts）必须和这里逐项对应，由类型检查保证。
// 组件不直接引用这个文件，一律从 ../messages 取，由它按当前语言选一份。
// 新增文案：先在这里加，再到 en.ts 补上同名的一项，否则类型检查不过。
import { HOME_LABEL, IS_WINDOWS, MOD_KEY_LABEL, PATH_SEPARATOR } from "../platform";

export const uiMessages = {
  auditIncomplete: "本次运行中有审计记录写入失败，历史可能不完整。请检查磁盘空间和网关日志。",
  migrationFailed: "SSH 权限升级未保存。请检查磁盘空间和网关日志，处理后重新解锁。",
  listsFailed: "部分列表读取失败，请重新读取。",
  listsLoading: "正在读取列表…",
  tokenSyncFailed: "已保存，令牌列表尚未同步。",
  copied: "已复制",
  clearSelection: (name: string) => `清除${name}`,
  environmentLabel: "环境",
  environmentUnmarked: "未标记",
  environmentItems: [
    { value: "", title: "未标记" },
    { value: "development", title: "开发" },
    { value: "test", title: "测试" },
    { value: "staging", title: "准生产" },
    { value: "production", title: "生产" },
  ],
  narrowedScope: (count: number) => `${count} 个连接仅只读`,
  restrictedScope: (count: number) => `${count} 个连接另有表列限制`,
  // 令牌自己的表和列限制：叠加在连接的限制之上
  tokenRulesTitle: "这个令牌额外的表和列限制",
  tokenRulesHint: "可选：在连接的限制之上再多禁一些",
  tokenRulesActive: (count: number) => `${count} 条连接`,
  tokenRulesConnectionLabel: "连接",
  tokenRulesSet: (name: string) => `${name}（已设置）`,
  tokenRulesNone: "所选连接里没有可以设置表和列限制的数据库。",
  tokenRulesNote:
    "只对这个令牌生效，与连接自己的限制叠加：任何一边禁止的，这个令牌都读不到。连接上已经禁止的，在这里解除不了。",
  tokenRulesProblem: (name: string, problem: string) => `${name}：${problem}`,
  allScopeHint: "全部连接包含以后新增的连接；未单独收紧的连接跟随连接权限。",
  permissionLabel: "访问权限",
  permissionItems: [
    { value: "inherit", title: "跟随连接" },
    { value: "readonly", title: "仅只读" },
  ],
  descriptionLabel: "连接说明",
  descriptionHint:
    "AI 会看到说明与环境，请勿填写密码。生产环境默认只读，可按需调整。",
  descriptionPlaceholder: "如：订单测试库，可用于核对订单状态",
  // 令牌最终权限摘要
  accessReadonly: "只读",
  accessWritable: "读写",
  accessSshExtra: (count: number) => `只读，外加 ${count} 条命令`,
  accessSudoRoot: "；可加 sudo 以 root 身份执行",
  accessDenied: (tables: number, columns: number) =>
    `；${[tables ? `${tables} 张表` : "", columns ? `${columns} 列` : ""].filter(Boolean).join("、")}不可读`,
  accessDeniedByToken: (tables: number, columns: number) =>
    `；这个令牌另禁 ${[tables ? `${tables} 张表` : "", columns ? `${columns} 列` : ""].filter(Boolean).join("、")}`,
  accessSshUnrestricted: "不限制",
  // 令牌行上的权限标签：地方小，不写条数
  accessSshExtraTag: "额外命令",
  accessSudoTag: "sudo",
  accessNoneActive: "暂无可用连接",
  // 令牌行上只标它此刻最高的那一档；按环境的明细在悬停提示里
  accessHighest: (level: string) => `最高：${level}`,
  accessTagSeparator: " · ",
  productionSuffix: "（生产）",
  stagingSuffix: "（准生产）",
  accessSummaryTitle: "这个令牌实际能做什么",
  accessSummaryFuture: "以后新增的连接也会自动包含，按各自连接的权限。",
  accessSummaryEmpty: "没有可访问的连接。",
  // 首次使用引导（第一次进入主界面时的三步介绍弹窗）
  onboardingTitle: "开始使用 Warden",
  onboardingSteps: [
    {
      label: "连接",
      title: "把数据库和服务器交给 Warden 保管",
      body: "在「连接」里添加数据库、Redis 或 Linux 服务器，凭据加密保存在本机。建议先用测试环境和低权限账号，并保持只读。",
    },
    {
      label: "AI 令牌",
      title: "给 AI 工具发一张通行证",
      body: "在「AI 令牌」里点「接入 AI」，选择 Claude Code、Cursor 等工具并勾选它能访问的连接。AI 只拿到令牌，拿不到任何账号密码。",
    },
    {
      label: "审计",
      title: "AI 做过什么，这里都有记录",
      body: "AI 经 Warden 执行的每一条查询和命令都会记到「审计」里，包括被拒绝的操作。接入后让 AI 执行一次简单查询，就能在这里看到。",
    },
  ],
  onboardingAccess: "接入 AI",
  onboardingNext: "下一步",
  onboardingBack: "上一步",
  onboardingDone: "完成",
  onboardingAddFirst: "添加第一个连接…",
  onboardingSkip: "跳过",
  maskLabel: "敏感列打码",
  aboutTitle: "关于 Warden",
  versionLabel: "版本",

  showPassword: "显示密码",
  hidePassword: "隐藏密码",
  discardTitle: "放弃未保存的修改？",
  discardBody: "修改尚未保存，关闭后将丢失。",
  discard: "放弃修改",
  keepEditing: "继续编辑",
  retry: "重试",
  log: "查看网关日志",
  starting: "正在连接 Warden…",
  offline: "网关连接中断",
  reconnecting: "正在重新连接…",
  offlineHint: "暂时无法访问网关，已保留当前页面与草稿。请检查网关日志或重试。",
  uptime: (duration: string) => `已运行 ${duration}`,
  uptimeUnderMinute: "不足 1 分钟",
  uptimeMinutes: (minutes: number) => `${minutes} 分钟`,
  uptimeHours: (hours: number, minutes: number) =>
    `${hours} 小时 ${minutes} 分钟`,
  uptimeDays: (days: number, hours: number) => `${days} 天 ${hours} 小时`,
  online: "网关在线",
  // 侧栏：AI 此刻是不是在通过 Warden 干活
  aiWorking: (count: number) => (count > 1 ? `AI 正在访问 · ${count} 个请求` : "AI 正在访问"),
  aiRecent: "刚有 AI 访问",
  vaultUnlocked: "保险箱已解锁",
  lockAction: `锁定保险箱（${MOD_KEY_LABEL}L）`,
  lockShort: "锁定",
  healthOk: "测试成功",
  healthError: "测试失败",
  testing: "测试中…",
  name: "连接名",
  host: "主机",
  username: "用户名",
  password: "密码",
  passphrase: "私钥口令",
  description: "说明",
  searchTokens: "搜索令牌名称或连接范围",
  searchScope: "搜索连接名称、地址或类型",
  scopeNoMatch: "没有匹配的连接",
  noTokenMatch: "没有匹配的令牌",
  addConnection: "新增连接",
  // 各页通用的按钮和标签只留一份，免得同一个词在不同页面各改各的
  cancel: "取消",
  save: "保存",
  close: "关闭",
  masterPassword: "主密码",
  duplicateAction: "复制为新连接…",
  duplicateSuffix: " 副本",
  emptyConnections: "添加第一个连接，凭据将加密保存在本机。",
  scopeHint: "默认仅授权勾选的连接；以后新增的连接不会自动加入。",
  allConnections: "全部连接（含未来新增）",
  allConnectionsShort: "全部连接 · 含未来新增",
  scopeSummary: (count: number, writable: number) =>
    `已授权 ${count} 个连接 · 其中 ${writable} 个可写或允许额外命令`,
  selectScope: "请至少选择一个连接",
  tokenNameRequired: "请填写令牌名称",
  dataHint:
    "vault.json 中的连接凭据与令牌由主密码加密；audit.db 与网关日志未使用这层加密，可能包含 SQL、命令与连接信息。备份时请保护整个目录。",
  toolsMore: "查看 AI 工具清单",
  tokenEmpty: "为 AI 创建独立授权，选择它能访问的连接。",
  passwordTooShort: (length: number) => `主密码至少 ${length} 位`,
  passwordMismatch: "两次输入不一致",
  // 连接页与令牌页共用：保存提示、列表行的无障碍名称
  saved: "已保存",
  editItem: (name: string) => `编辑 ${name}`,
  itemActions: (name: string) => `操作 ${name}`,
  // 通用确认框的默认按钮
  confirmOk: "确定",
  // 系统文件对话框打不开时的报错
  pickFileFailed: (reason: string) => `打不开文件选择框：${reason}`,
  savePathFailed: (reason: string) => `打不开保存框：${reason}`,
  // 拼句子用的标点：两种语言不一样，不能写死在代码里
  colon: "：",
  listSeparator: "、",
  sentenceEnd: "。",
  // 网关把这些词当作参数值给出（改了哪几项规则、自动锁定的选项），界面按词显示
  terms: {
    "read-only": "只读",
    "command mode": "命令模式",
    "command list": "命令名单",
    sudo: "sudo",
    "sudo services": "sudo 服务",
    "denied paths": "禁止路径",
    "allowed directories": "允许目录",
    "table restrictions": "表限制",
    "column restrictions": "列限制",
    "masking of sensitive columns": "敏感列打码",
    "approval for writes": "写操作需人工确认",
    environment: "环境",
    never: "从不",
    sleep: "睡眠时",
    screen: "锁屏或睡眠时",
  } as Record<string, string>,
} as const;

export const auditMessages = {
  noMatchResult: "未匹配",
  exitNonzeroResult: "非零退出",
  approved: "已人工确认",
  resultLabels: {
    ok: "成功",
    denied: "拒绝",
    error: "失败",
    pending: "执行中",
    unknown: "结果未知",
    awaiting_approval: "等待审批",
  },
  allOperations: "所有操作",
  readOperations: "只读操作",
  writeOperations: "写入 / 待核实操作",
  writeOperationsHint: "包含可能写入或无法确认只读的操作；不代表实际执行成功。",
  returnedRows: (n: number) => `返回 ${n} 行`,
  affectedRows: (n: number) => `影响 ${n} 行`,
  resultCount: (n: number) => `结果 ${n} 项`,
  rowsLabel: "行数 / 结果数",

  showConnectionActivity: "显示接入活动",
  noExecutionEvents:
    "暂无执行或异常记录，可开启「显示接入活动」查看成功握手与工具列表读取",
  connectionActivity: (client: string) => `${client} · 接入活动`,
  connectionActivityCount: (count: number) => `本页 ${count} 条接入活动`,
  otherActivityCount: (count: number) => `${count} 条其他活动`,
  ai: "所有 AI",
  admin: "管理员操作",
  allEvents: "所有事件",
  unread: (count: number) => `${count} 条未读拒绝`,
  markRead: "标为已读",
  showDenied: "只看拒绝",
  deniedBadge: (count: number) => `未读拒绝 ${count} 条`,

  retry: "重试",
  search: "搜索 SQL、命令或错误信息",
  allTime: "全部时间",
  hour: "最近 1 小时",
  day: "最近 24 小时",
  week: "最近 7 天",
  customRange: "指定日期",
  rangeStart: "开始日期",
  rangeEnd: "结束日期",
  rangeTo: "至",
  allEnvironments: "全部环境",
  detailEnvironment: "环境",
  // 筛选收在标题栏的面板里；生效的条件在列表上方逐个列出
  filters: "筛选",
  // 详情面板里翻到相邻记录的两个按钮（读屏用的名字）
  previousEntry: "上一条",
  nextEntry: "下一条",
  filtersActive: (count: number) => `筛选 · ${count}`,
  filterChip: (kind: string, value: string) => `${kind}：${value}`,
  filterConnection: "连接",
  filterTime: "时间",
  filterResult: "结果",
  removeFilter: (title: string) => `去掉筛选「${title}」`,
  clearFilters: "清除筛选",
  noMatch: "没有符合筛选条件的访问记录",
  copy: "复制执行内容",
  openConnection: "查看连接",
  loadFailed: "读取失败，请重试；当前保留上次成功加载的记录。",
  // 任务归组：标题由 AI 自述；没有任务时按同一令牌的连续操作分段
  taskCount: (count: number) => `本页 ${count} 次`,
  deniedCount: (count: number) => `${count} 次拒绝`,
  segment: (client: string) => `${client} · 连续操作`,
  taskFilter: (title: string) => `当前仅查看任务「${title}」`,
  clearTaskFilter: "清除任务筛选",
  onlyTask: "只看此任务",
  taskLabel: "任务",
  taskSelfReported: "由 AI 自述，仅用于归类",
  collapse: "收起",
  expand: "展开",
  // 慢查询与导出
  slowFilter: "慢查询（≥ 5 秒）",
  slowBadge: "慢",
  exportAction: "导出…",
  exportPrompt: "导出当前筛选的审计记录",
  exported: (count: number, path: string) => `已导出 ${count} 条到 ${path}`,
  exportEmpty: "当前筛选没有记录可导出",
  // 任务筛选模式顶部的整任务汇总
  taskTotal: (count: number) => `共 ${count} 次`,
  taskErrors: (count: number) => `${count} 次失败`,
  taskUnknown: (count: number) => `${count} 次结果未知`,
  taskAwaiting: (count: number) => `等待审批 ${count} 次`,
  taskRunning: (count: number) => `${count} 次执行中`,
  // 执行中 vs 结果未知
  unknownHint:
    "执行已开始但结果没有写回，可能是网关中途退出或超时后失联。请先核查远端是否已执行，不要直接重试。",
  // 列表按天分组的标题：今天 / 昨天沿用工作回顾的词条，其余日期在这里拼
  weekdays: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
  yearPrefix: (year: number) => `${year}年`,
  dayTitle: (yearPrefix: string, month: number, day: number, weekday: string) =>
    `${yearPrefix}${month}月${day}日 ${weekday}`,
  dayCount: (count: number) => `${count} 条`,
  viaApp: "本机应用",
  viaCli: "命令行",
  refresh: "刷新",
  allResults: "所有结果",
  loading: "正在加载…",
  pageSummary: (total: number, page: number, pages: number) =>
    pages > 1 ? `共 ${total} 条 · 第 ${page} / ${pages} 页` : `共 ${total} 条`,
  prevPage: "上一页",
  nextPage: "下一页",
  // 访问详情弹窗
  detailTitle: "访问详情",
  detailTime: "时间",
  // 发起这条记录的是谁：AI 的记录写令牌名；界面里的管理操作和网关自己的动作不是 AI 做的。
  detailClient: "AI",
  detailOperator: "操作者",
  detailVia: "入口",
  detailDuration: "耗时",
  detailResult: "结果",
  detailContent: "执行的内容",
  // 不是令牌的操作者：新记录里网关写的是固定的英文名，旧记录里是当时的中文名，两种都认
  actorAdmin: "管理员",
  actorGateway: "网关",
} as const;

export const connectionMessages = {
  readwrite: "读写",
testShort: "测试",
  testAction: (name: string) => `测试连接 ${name}`,
    permissionAction: (name: string) => `修改权限 ${name}`,
  permissionUpdated: "连接权限已更新",
  permissionWidenTitle: "放宽连接权限？",
  permissionChangeTitle: "确认命令权限变更",
  permissionExtraTitle: "修改额外允许的命令",
  permissionExtraHint:
    "一行一条，在查看命令之外额外放行；留空保存就是只读。保存前会确认权限变化。",
  permissionWidenBody: (name: string, mode: string) =>
    `将「${name}」改为「${mode}」。使用此连接且跟随连接权限的令牌会同步生效；单独收紧为只读的令牌仍保持只读。`,
  permissionConfirm: "确认修改",
  permissionSaving: "正在保存权限…",

  // 说明、环境也在搜索范围里；占位文字只写最常用的三样，再长在窄窗口里放不下
  search: "搜索名称、地址或类型",
  chooseFile: "选择文件…",
  readonlyHints: {
    mysql: "只放行 SELECT / SHOW 等查询语句，并在只读事务里执行。",
    mariadb: "只放行 SELECT / SHOW 等查询语句，并在只读事务里执行。",
    postgres:
      "仅允许查询，并在 PostgreSQL 只读事务中执行；写入 CTE 也会被数据库拒绝。",
    // 如实写：SQL Server 没有只读事务，这里的保护比 MySQL / PostgreSQL 弱一档
    sqlserver:
      "只放行单条 SELECT / WITH 查询，并放在一个总会回滚的事务里执行。SQL Server 没有只读事务，数据库本身不会拒绝写入：要可靠的只读，请给这条连接用只有读权限的数据库账号。",
    sqlite:
      "以只读方式打开指定文件，启用 query_only，并禁止附加其他数据库与加载扩展。",
    http: "只放行 GET 和 HEAD 请求，且不能带请求体。有些接口用 GET 也会改数据，这一点 Warden 判断不了。",
    mongodb:
      "仅允许查询、计数、集合列表和不写出的聚合；禁止服务端 JavaScript。",
    clickhouse:
      "仅允许查询，服务端强制 readonly=1；禁止导出文件和覆盖运行设置。",
    elasticsearch:
      "仅开放搜索、计数、文档读取与指定元数据接口，拒绝索引写入和管理操作。",
    opensearch:
      "仅开放搜索、计数、文档读取与指定元数据接口，拒绝索引写入和管理操作。",
    redis: "只放行 GET / HGETALL / SCAN 等查询命令；KEYS、CONFIG 一律不放。",
  },
  writeHint:
    "已关闭只读：AI 可通过此连接写入或删除数据，请使用权限适当的服务端账号。",
  sqliteFile: "数据库文件",
  sqlitePlaceholder: IS_WINDOWS ? "C:\\绝对路径\\app.db" : "/绝对路径/app.db",
  sqliteHint:
    "选择本机已存在的 SQLite 文件。仅访问此文件，不支持跳板机；读写连接可修改其内容，建议先备份。",
  sqliteRequired: "请填写已存在的 SQLite 文件绝对路径",
  tls: "TLS 加密",
  tlsHint: "TLS 开启后校验服务端证书与主机名，远程服务建议开启。",
  // SQL Server 不开 TLS 时的说明：登录仍会尽量加密，但不核对对方身份，不能当成保证
  tlsHintSqlServer:
    "TLS 开启后全程加密，并校验服务端证书与主机名（SQL Server 默认的自签证书通不过校验，需要换成受信任的证书）。不开启时只在服务器支持的情况下加密登录过程，且不核对服务器身份。",
  tlsHintHttp:
    "开启即 HTTPS，校验服务端证书与主机名。关闭后是明文 HTTP：鉴权头会原样在网络上传输，只在可信的内网里用。",
  // 通用 HTTP 接口：Warden 保管一个鉴权头，AI 只给方法和路径
  httpBasePath: "基础路径",
  httpBasePathPlaceholder: "可选，如 /api",
  httpAuthTitle: "鉴权",
  httpAuthHeader: "鉴权头名称",
  httpAuthHeaderPlaceholder: "Authorization",
  httpAuthValue: "鉴权头的值",
  httpAuthValuePlaceholder: "如 Bearer xxxxxx",
  httpAuthHint:
    "Warden 发请求时加上这个头，AI 看不到它的值，也不能自己设置或改掉它。值按接口文档的写法填完整（包括 Bearer 这样的前缀）。接口不需要鉴权时两项都留空。",
  httpPathsLabel: "允许访问的路径",
  httpPathsPlaceholder: "/api/v1/query",
  httpPathsHint:
    "每行一个路径前缀，留空表示整个服务都能访问。填了之后 AI 只能请求这些前缀下面的路径（/api/v1 包括 /api/v1/x，不包括 /api/v10），读写都受它限制。",
  httpAdvancedHint: "允许的路径与请求超时",
  tlsNoJump:
    "MySQL / MariaDB 开启 TLS 时不能同时经跳板机：隧道里无法校验服务端证书。请改为直连，或关闭 TLS 并确认跳板到目标之间的网络可信。",
  httpHostPlaceholder: "IP 或域名，不含 http://",
  authDatabase: "认证数据库",
  mongoDirect:
    "仅支持指定节点直连，暂不支持副本集自动发现和 SSH 跳板；只读连接建议使用 read 角色账号。",
  serviceDatabase: "默认数据库",
  optional: "可选",
  required: "必填",

  all: "全部权限",
  allEnvironments: "全部环境",
  readonly: "只读",
  writable: "读写 / 不限制",
  reset: "清除筛选",
  noMatch: "没有匹配的连接，试试其他关键词或清除筛选。",
  nameRequired: "请填写连接名",
  nameDuplicate: "连接名已存在，请使用其他名称",
  hostRequired: "请填写 IP 或域名",
  usernameRequired: "请填写用户名",
  portInvalid: "端口须为 1–65535 的整数，留空使用默认端口",
  validationFailed: "请检查标红的字段后重试",
  sshUnrestrictedHint:
    "可执行修改文件、安装软件等操作，请仅向可信 AI 开放，并使用低权限远程账号。",
  sshUnrestricted: "不限制",
  sshUnrestrictedRow: "不限制命令",
  sshViewSummary: (count: number) =>
    `预设的 ${count} 条查看命令始终可用，并限制参数用法。`,
  sshExtraLabel: "额外允许的命令",
  sshExtraPlaceholder: "一行一条，如 systemctl restart nginx；留空就是只读",
  sshExtraHint:
    "在查看命令之外再放行这些命令。按开头匹配、不检查参数：写了 git branch 就也放行 git branch -D。它们可能改动服务器，只写确实需要的。",
  sshExtraShort: (count: number) => `只读 + ${count} 条命令`,
  sshExtraMenu: "额外允许的命令…",
  compactView: "紧凑视图",
  sshRulesText:
    "可以用管道、;、&& 串联，每一段都须是查看命令或上面列出的命令。引号里的内容原样交给命令，可以写正则；引号外不允许重定向和子命令。查看命令里会改系统的参数（如 git branch -D、journalctl --vacuum）会被拒绝。列出的命令若是 find、awk、curl 这类能执行其他命令或写文件的程序，AI 也就能通过它们做别的事；这些检查不是系统沙箱，请使用低权限的远程账号。",
  // 升级到“查看命令 + 额外命令”时被停用的内容，在连接表单里提示一次
  retiredTitle: "这条连接的权限在升级时调整过",
  retiredCommands: (count: number) =>
    `原来的自定义命令名单（${count} 条）不再生效，连接已改为只读。需要的话可以把它们填进下面的“额外允许的命令”。`,
  retiredEmptyList:
    "原来的自定义命令名单是空的（全部拒绝）。连接已改为只读，并且停用了，确认后请在列表里重新启用。",
  retiredSudoServices: (count: number) =>
    `原来的 sudo 服务授权（${count} 个服务）不再生效。需要的话，把对应的命令（如 systemctl restart nginx）写进“额外允许的命令”，并打开下面的 sudo。`,
  retiredConfigPaths: (count: number) =>
    `“允许访问的目录”功能已取消，原来的 ${count} 个目录不再限制这条连接，所以它被停用了。确认后请在列表里重新启用；要挡住的位置可以写进“更多选项”里的禁止路径。`,
  retiredRestore: "把原名单填入额外命令",
  retiredDismiss: "知道了",
  retiredTag: "权限已调整",
  sshViewCommands: "查看命令…",
  sshHideCommands: "收起命令",
  sshRules: "规则说明",
  sshAdvancedHint: "禁止路径与查询超时",
  testLogin: "测试登录",
  testExpand: "展开",
  testCollapse: "收起",
  accessNeeded: (name: string) =>
    `「${name}」已保存，但现有 AI 令牌的范围里还没有它，AI 暂时访问不到。`,
  accessNeededNoToken: (name: string) =>
    `「${name}」已保存。还没有 AI 令牌，AI 暂时访问不到它。`,
  accessGrant: "去授权",
  accessDismiss: "知道了",
  authLabel: "登录方式",
  authPassword: "密码登录",
  authKey: "私钥登录",
  loginPasswordPlaceholder: "登录密码",
  keyChoose: "请选择私钥",
  keyRequired: "请选择私钥文件",
  sudoPasswordLabel: "sudo 密码",
  sudoPasswordOptional: "仅 sudo 需要，可不填",
  passwordWillClear: "保存后移除已保存的密码",
  clearPasswordAction: "移除已保存的密码",
  switchToPasswordNote:
    "保存后会移除已保存的私钥，改用密码登录。",
  sshNamePlaceholder: "如 应用服务器",
  importTitle: "快速填写",
  importPaste: "粘贴 ssh 命令",
  importPlaceholder: "粘贴 ssh 命令，如 ssh -p 2222 deploy@10.0.1.30",
  importFromConfig: "从 ssh 配置选择",
  importHint: `粘贴一条 ssh 命令，或从 ${HOME_LABEL}.ssh${PATH_SEPARATOR}config 里选一个主机，自动填好下面的地址、用户名和私钥。`,
  importApplied: "已填入，请核对下面的内容。",
  importJumpMissing: (host: string) =>
    `这条命令经跳板 ${host} 连接，但还没有对应的连接：可在「通过跳板机」里选「新建跳板机…」。`,
  newJump: "新建跳板机…",
  newJumpTitle: "新建跳板机",
  jumpCreated: (name: string) => `跳板机「${name}」已保存并选中`,
  sudoSwitch: "允许使用 sudo",
  sudoModeHint: {
    readonly:
      "AI 可以在查看命令前加 sudo，以 root 身份读取日志、配置和服务状态。账号密码、sudo 规则和私钥这类文件除外。",
    extra:
      "查看命令和上面额外允许的命令都可以加 sudo 执行。",
    unrestricted: "AI 可以用 sudo 执行任何命令，等于拥有这台服务器的 root 权限。",
  },
  sudoPasswordNote:
    "网关用保存的登录密码完成 sudo 验证：密码只交给 sudo 的验证步骤，后面执行的命令读不到。",
  sudoNoPassword:
    "没有保存登录密码：只有服务器给这个账号配置了免密 sudo 时才能用。",
  // 私钥登录时密码一栏叫“sudo 密码”，提醒里用同一个叫法，用户才知道去填哪一栏
  sudoNoPasswordKey:
    "还没有填写 sudo 密码（上面「登录」里的「sudo 密码」）：只有服务器给这个账号配置了免密 sudo 时才能用。",
  sudoPasswordNoteKey:
    "网关用上面填写的 sudo 密码完成验证：密码只交给 sudo 的验证步骤，后面执行的命令读不到。",
  sudoRootConfirmTitle: "允许 AI 以 root 身份执行任何命令？",
  sudoRootConfirmBody: (name: string) =>
    `连接「${name}」不限制命令，打开 sudo 后 AI 可以用 root 权限执行任何命令，包括修改系统和读取所有文件。请确认只向可信的 AI 开放。`,
  summaryPrefix: "AI 可以：",
  summaryMode: {
    readonly: "执行查看类命令",
    extra: (count: number) => `执行查看类命令，外加 ${count} 条指定的命令`,
    unrestricted: "执行任何命令",
  },
  summarySudo: "，并可加 sudo 以 root 身份执行",
  summaryDenied: (count: number) => `；${count} 个路径被禁止`,
  removeRow: "移除",
  sudoBadge: " · sudo",
  rulesTitle: "表和列限制",
  rulesHint: "可选：不让 AI 读取指定的表或列",
  rulesActive: (tables: number, columns: number) =>
    [tables ? `${tables} 张表` : "", columns ? `${columns} 列` : ""].filter(Boolean).join("、"),
  rulesTablesLabel: "禁止访问的表",
  rulesTablesPlaceholder: "每行一个表名，例如\npayment_cards",
  rulesTablesHint: "语句里只要出现这些表名就会被拒绝，查看表结构也一样。",
  rulesColumnsLabel: "禁止读取的列",
  rulesColumnsPlaceholder: "每行一个 表名.列名，例如\nusers.phone\nusers.id_card",
  rulesColumnsHint:
    "涉及该表的语句里不能出现这些列名（包括查询条件和排序）。SELECT * 仍然可用，这些列返回 ******。",
  rulesNote:
    "按名称匹配，不区分库名和大小写。数据库里已有的视图、存储过程和分区子表不在检查范围内，需要时请把它们也填进来，或在数据库账号上收回权限。",
  rulesWritableNote:
    "这条连接允许写入：AI 可以先把数据复制到别的表再读取，此时限制只能起辅助作用。要可靠地保护这些数据，请打开只读。",
  rulesWidenNote: " 表和列限制有改动，原本读不到的数据可能变得可读。",
  rulesBadTable: (name: string) =>
    `表名「${name}」无效：只写表名本身，不带库名、引号或空格。`,
  rulesBadColumn: (line: string) =>
    `「${line}」无效：请写成 表名.列名，不带库名、引号或空格。`,
  connectionOptions: "连接选项",
  jumpLabel: "通过跳板机",
  direct: "直连",
  sshUnrestrictedShort: "不限制",
  permissionTitle: "AI 访问权限",
  advanced: "更多选项",
  advancedHintNoJump: "查询超时",
  timeoutLabel: "查询超时",
  timeoutUnit: "秒",
  timeoutPlaceholder: "60",
  timeoutHint:
    "单次查询或命令的上限，5 到 600 秒，留空用默认 60 秒。分析库可以放宽，线上库建议收紧。",
  missingJump: "原跳板机不可用，请重新选择或清除后使用直连。",
  deniedPathsLabel: "禁止路径（辅助检测）",
  deniedPathsHint:
    "每行一个绝对路径，检测显式路径及子目录。启用后，即使不限制命令也会拒绝引号未闭合等无法解析的命令。脚本、软链接、相对路径或编码可能绕过，不能替代远端账号权限与系统隔离。",
  jumpHint: "目标地址应能从跳板机访问；不选则直接连接。",
  count: (visible: number, total: number) =>
    `显示 ${visible} / ${total} 个连接`,
  // 连接列表
  viaJump: (address: string, jump: string) => `${address}（经 ${jump}）`,
  groupSubtitle: (category: string, count: number) => `${category} · ${count} 个`,
  // 自己起的分组
  groupLabel: "分组",
  groupPlaceholder: "可选，如 订单系统",
  ungrouped: "未分组",
  groupCount: (count: number) => `${count} 个`,
  // 单条连接的写确认
  approvalLabel: "写操作需人工确认",
  approvalHint:
    "开启后，AI 经这条连接做的写入或无法确认只读的操作要你逐次确认，其他连接不受影响。需保持 App 打开并解锁；30 秒未处理自动拒绝。",
  approvalEverywhere: "设置里已对所有连接开启了写操作确认，这条连接随之生效。",
  approvalTag: "写入需确认",
  testConnection: "测试连接",
  editAction: "编辑…",
  dragToReorder: "按住拖动调整顺序",
  // 多选与批量操作
  selectMode: "多选",
  selectDone: "完成",
  selectedCount: (count: number) => `已选 ${count} 条`,
  selectAll: "全选",
  selectNone: "取消全选",
  selectRow: (name: string) => `选择 ${name}`,
  bulkEnvironment: "设置环境",
  bulkUnmarked: "未标记",
  bulkDisable: "停用",
  bulkEnable: "启用",
  bulkDelete: "删除…",
  bulkDeleteTitle: (count: number) => `删除 ${count} 条连接`,
  bulkDeleteBody: (names: string[]) =>
    `删除这些连接？AI 将立即无法访问它们。\n${names.join("、")}`,
  bulkEnvironmentDone: (count: number, environment: string) =>
    `已把 ${count} 条连接的环境设为「${environment}」`,
  bulkEnvironmentTightened: (count: number, environment: string, tightened: number) =>
    `已把 ${count} 条连接的环境设为「${environment}」，其中 ${tightened} 条原来可写，已改为只读`,
  bulkDisabled: (count: number) => `已停用 ${count} 条连接，AI 暂时不能访问它们`,
  bulkEnabled: (count: number) => `已启用 ${count} 条连接`,
  bulkDeleted: (count: number) => `已删除 ${count} 条连接`,
  bulkPartial: (done: number, failed: number, names: string[], reason: string) =>
    `${done} 条已完成，${failed} 条没有成功（${names.join("、")}${failed > names.length ? " 等" : ""}）：${reason}`,
  viewAudit: "查看审计记录",
  disableAction: "停用",
  enableAction: "启用",
  disabledTag: "已停用",
  // 前面已经有“已停用”的标记，这里只说后果
  disabledAccess: "AI 不可访问",
  // 跳板机的名字就在下一行的地址里（“经 xx”），这里不重复
  disabledByJump: "跳板机已停用，AI 不可访问",
  disabledToast: (name: string) => `已停用「${name}」，AI 暂时不能访问它`,
  enabledToast: (name: string) => `已启用「${name}」`,
  // 连接行上“交给了谁”
  accessCount: (count: number) => `${count} 个令牌可访问`,
  accessNone: "没有令牌可访问",
  // 接在“N 个令牌可访问”后面：这条连接是不是还有人在用
  lastUsed: (time: string) => `最近使用 ${time}`,
  neverUsed: "暂无使用记录",
  lastUsedBy: (client: string, time: string) => `最近一次：${client}，${time}`,
  accessViaAll: "全部连接",
  accessNarrowed: "收紧为只读",
  accessRestricted: "另有表列限制",
  accessDetail: (name: string, notes: string[]) =>
    notes.length ? `${name}（${notes.join("，")}）` : name,
  deleteAction: "删除…",
  deleteTitle: "删除连接",
  deleteBody: (name: string) => `删除连接「${name}」？AI 将立即无法访问它。`,
  deleteConfirm: "删除",
  // 连接编辑弹窗
  editTitle: "编辑连接",
  connecting: "正在连接…",
  saving: "保存中…",
  typeLabel: "类型",
  typePlaceholder: "选择类型",
  namePlaceholder: "如 本地测试库",
  addressTitle: "地址",
  hostPlaceholder: "IP 或域名",
  port: "端口",
  loginTitle: "登录",
  keyLoginHint: (sshDir: string) =>
    `私钥从 ${sshDir} 里选，或选其他文件；网关读取内容后加密保存。sudo 密码只在需要 sudo 管理服务时填写。`,
  redisLoginHint:
    "Redis 6 以上用 ACL 账号时填用户名；只设了 requirepass 的只填密码；没密码都留空。",
  keyLabel: "私钥",
  keyPickPrompt: "选择 SSH 私钥文件",
  keyOtherFile: "选择其他文件…",
  keySaved: "已保存（不修改）",
  savedKeepBlank: "已保存，留空不修改",
  passphrasePlaceholder: "私钥有口令时填写",
  redisDatabase: "数据库编号",
  // 查看已保存的密码（要再验一次主密码）
  revealAction: "查看已保存的密码…",
  revealTitle: "查看已保存的密码",
  revealConfirm: "确认",
  revealHint: "密码平时只写不读，查看要确认是你本人在操作；这次查看会记入审计。",
  // 类型下拉里的分组名：按大类分，比网关给的细分类（本机数据库、分析数据库…）少，一眼能扫完
  typeGroups: {
    database: "数据库",
    cache: "缓存 / 消息",
    search: "搜索引擎",
    api: "接口",
    server: "服务器",
  } as Record<string, string>,
  // 改了地址或跳板，又要沿用已保存的凭据（要再验一次主密码）
  moveTitle: "验证主密码",
  moveHint: "已保存的凭据只会发往填写它时的地址。验证主密码表示是你本人要把它用到新地址上；保存时会记入审计。",
  sudoersAction: "sudoers 规则…",
  sudoersTitle: "服务器端的 sudo 规则",
  sudoersIntro:
    "把下面的规则装到服务器上，这个账号经 sudo 就只能运行这条连接允许的程序——由服务器自己把关，不依赖 Warden 的检查。程序路径是刚才在这台服务器上查到的。",
  sudoersInstall: (file: string) =>
    `安装：在服务器上执行 sudo visudo -f ${file}，粘贴后保存（visudo 会检查语法，写错不会生效）。`,
  sudoersPasswordless:
    "连接没有保存 sudo 密码，规则写成了免密（NOPASSWD）：只有这样 AI 才用得了 sudo。",
  sudoersPassword: "连接保存了 sudo 密码，规则保留输入密码的要求。",
  sudoersLimits:
    "两点限制：只写程序名的条目不限制参数，参数上的限制仍由 Warden 检查；规则只增加许可，账号若还在 sudo / wheel 组或另有 ALL 规则，要先去掉才起限制作用。",
  sudoersMissing: (names: string) =>
    `服务器的系统目录里没找到、没有写进规则：${names}。装上规则后，这些命令加 sudo 会被服务器拒绝。`,
  sudoersSkipped: (entries: string) => `含引号等特殊写法、没有写进规则：${entries}。`,
  sudoersCopy: "复制规则",
  // 网关按分类代码给出类型的细分类，这里是它们的叫法（typeGroups 是下拉里更粗的分组）
  typeGroupLabels: {
    database: "数据库",
    local_database: "本机数据库",
    document_database: "文档数据库",
    analytics_database: "分析数据库",
    cache: "缓存 / 消息",
    search: "搜索引擎",
    api: "接口",
    server: "服务器",
  } as Record<string, string>,
  // 产品名不翻译；只有这两个类型的名字里带普通词
  typeLabels: { http: "HTTP 接口", ssh: "Linux（SSH）" } as Record<string, string>,
  // 测试登录后，网关只给账号、组、sudo 状态这些数据，这里组织成句子
  loginAccount: (account: string, groups: string[]) =>
    `账号 ${account}（组：${groups.join("、")}）`,
  loginSudo: {
    passwordless: "sudo 免密可用",
    password: "sudo 可用（保存的密码已通过验证）",
    needs_password: "sudo 需要密码，但连接没有保存密码，AI 用不了 sudo",
    rejected: "保存的密码没有通过 sudo 验证，或该账号不在 sudoers 里，AI 用不了 sudo",
  } as Record<string, string>,
  loginNoLogs: "不在 adm / systemd-journal 组，读取系统日志可能需要打开「允许使用 sudo」",
  loginSeparator: "；",
} as const;

export const tokenMessages = {
  revokedTitle: "已吊销",
  revokedHint: (count: number) => `${count} 个，不能再访问任何连接`,
  expiryLabel: "有效期",
  durationMinutes: "有效分钟数",
  // 向导顶部的授权结论里带上有效期：“有效期 90 天”“有效期 60 分钟”
  expirySummary: (text: string) => `有效期 ${text}`,
  expiryMinutes: (minutes: string) => `${minutes} 分钟`,
  durationHint: "正整数分钟；60 为一小时，1440 为一天。",
  expiryInvalid: "请输入正整数分钟数（最长十年）",
  expiryItems: [
    { value: "30", title: "30 天" },
    { value: "90", title: "90 天" },
    { value: "0", title: "永久" },
    { value: "duration", title: "自定义时长" },
  ],
  expiryHint:
    "到期后 AI 用这个令牌会被拒绝，需要重新签发；永久令牌只能手动吊销。",
  expired: "已过期",
  renewAction: "续期…",
  setExpiryAction: "设置有效期…",
  renewTitle: (name: string) => `「${name}」的有效期`,
  renewCurrent: (state: string) => `当前：${state}`,
  permanent: "永久有效",
  renewHint: "从今天起重新计算。令牌本身不变，AI 工具里的配置不用改。",
  renew: "保存",
  renewing: "正在保存…",
  renewed: "有效期已更新",
  expiresInMinutes: (minutes: number) => `${minutes} 分钟后到期`,
  expiresInHours: (hours: number, minutes: number) =>
    minutes ? `${hours} 小时 ${minutes} 分钟后到期` : `${hours} 小时后到期`,
  expiresInDays: (days: number) => `${days} 天后到期`,
  expiresOn: (date: string) => `${date} 到期`,
  start: "接入 AI",
  namePlaceholder: "如 Cursor · 日常开发",
  steps: ["选择工具", "确认授权", "写入配置"],
  toolsTitle: "AI 工具",
  noScope: "无可访问连接",
  accessAction: "接入…",
  editAction: "编辑范围…",
  renameAction: "重命名…",
  renameTitle: "重命名令牌",
  renameLabel: "名称",
  renameHint: "名称只是给人看的标签，改名不影响已接入的 AI 工具，也不改动以前的审计记录。",
  renameEmpty: "请填写名称",
  renameTooLong: (max: number) => `名称最多 ${max} 个字`,
  renamed: "已重命名",
  disableAction: "停用",
  enableAction: "启用",
  disabledTitle: "已停用",
  disabledToast: (name: string) => `已停用「${name}」，该 AI 暂时不能访问`,
  enabledToast: (name: string) => `已启用「${name}」`,
  revokeAction: "吊销…",
  diagnoseAction: "诊断…",
  diagnoseTitle: (name: string) => `接入诊断 · ${name}`,
  diagnoseRunning: "正在检查…",
  diagnoseCopy: "复制诊断报告",
  diagnoseHint:
    "报告只含令牌前缀、连接名、配置路径和失败分类，不含令牌原文、密码、SQL、命令参数或远端错误原文，可以直接发给同事。",
  diagnoseVerdictOk: "正常",
  diagnoseVerdictProblem: "发现问题",
  diagnoseVerdictIncomplete: "检查未完成",
  chooseHint: "先选择要使用 Warden 的 AI 工具，再为它创建访问令牌。",
  nameLabel: "令牌名称",
  nameHint:
    "已按工具名称填写，用于在列表中识别这份授权。也可改成用途，如「Cursor · 日常开发」。",
  next: "下一步：确认授权",
  back: "上一步",
  createContinue: "创建令牌并继续",
  creating: "正在创建…",
  tokenReady: (name: string) => `令牌「${name}」已就绪`,
  later: "稍后接入",
  done: "完成",
  configuredDone: "已配置",
  access: "接入",
  accessTitle: "接入 AI 工具",
  obtainTitle: "验证后接入 AI 工具",
  masterPrompt: "再次输入主密码",
  legacyPrompt: "粘贴已保存的令牌",
  legacyHint:
    "旧版本只保存摘要，无法还原原文。未保存原文时请签发新令牌，旧令牌不会自动失效。",
  continue: "继续",
  invalidToken: "请填写完整的 Warden 令牌",
  storedHint: "令牌已加密保存，之后可从「接入」验证主密码后再次复制。",
  pastedHint: "这是手动粘贴的旧令牌，请继续妥善保管原文。",
  scopeHint:
    "全局接入：当前电脑用户的所有项目均可使用，无需逐项目配置。已有项目级同名配置可能优先于全局配置。",
  globalIntro:
    "仅创建令牌还没完成接入：选择 AI 工具，一键写入当前用户的全局 MCP 配置。不会安装 AI 工具本身。",
  scan: "重新检测",
  scanning: "正在检测 AI 工具…",
  noClients: "未发现常见安装，可选择工具写入默认用户配置，或使用手动方式。",
  detected: "已检测到安装",
  configOnly: "发现已有配置，未确认安装",
  notDetected: "未检测到",
  // 每个未检测到的工具都重复一遍太吵，列表下方统一说一次
  notDetectedHint: "未检测到的工具仍可写入默认配置，安装后即可使用。",
  configured: "已存在 warden 配置",
  configPath: "配置位置",
  profileHint:
    "仅检查常见安装与用户配置位置。VS Code 使用默认本地用户配置；便携版、自定义配置目录或其他工具请手动接入。JSON 配置写入会整理格式。每个工具保留最近一份备份，备份不保留 Warden 项与旧令牌。令牌将保存在所选工具的用户配置中。",
  install: "一键全局接入",
  installing: "正在写入配置…",
  success:
    "已写入全局配置。请在 AI 工具中检查并启用 warden；已打开的会话可能需要重启或重新连接。",
  backup: (path: string) => `原配置备份：${path}`,
  replaceTitle: "更新已有 Warden 配置",
  replaceBody: (name: string) =>
    `${name} 已有名为 warden 的 MCP 配置。是否用当前令牌更新它？其他 MCP 服务保持不变，原文件会备份。`,
  replace: "更新配置",
  manual: "手动接入 / 查看令牌",
  manualTitle: "Claude Code 全局接入命令",
  scanFailed: "检测失败，请重新检测或使用手动方式",
  installFailed: "接入失败，其他工具的配置不会受影响",
  // 令牌列表与范围编辑
  chooseClient: (name: string) => `选择 ${name}`,
  activeCount: (count: number) => `${count} 个`,
  rowTooltip: (name: string, prefix: string, createdAt: string) =>
    `${name} · ${prefix}… · 签发于 ${createdAt}`,
  scopeLabel: "可访问的连接",
  scopeTitle: (name: string) => `修改「${name}」的范围`,
  revokeTitle: "吊销令牌",
  revokeBody: (name: string) => `吊销「${name}」的令牌？吊销后该 AI 立即无法访问。`,
  revokeConfirm: "吊销",
  copyCommand: "复制接入命令",
  copyToken: "复制令牌",
  tokenPlaceholder: "wd_…",
  // 接入诊断报告的正文。报告会被整段复制发给别人，措辞集中在这里便于统一核对；
  // “已吊销 / 已过期 / 未检测到”沿用上面已有的词条。
  diagnoseReport: {
    title: (time: string) => `Warden 接入诊断 · ${time}`,
    gatewayLine: (state: string) => `网关：${state}`,
    gatewayOnline: (baseUrl: string, version: string, service: string, uptime: string) =>
      `在线 · ${baseUrl} · 版本 ${version} · ${service}${uptime}`,
    gatewayUptime: (duration: string) => ` · 运行 ${duration}`,
    gatewayOffline: "未连接",
    vaultLine: (state: string) => `保险箱：${state}`,
    vaultUnlocked: "已解锁",
    vaultLocked: "已锁定",
    tokenLine: (name: string, prefix: string, state: string, scope: string, usage: string) =>
      `令牌：${name}（${prefix}…）· ${state} · 范围 ${scope}${usage}`,
    tokenValid: "有效",
    scopeAll: "全部连接",
    scopeCount: (count: number) => `${count} 个连接`,
    lastUsed: (time: string, via: string) => ` · 最近使用 ${time}（${via}）`,
    neverUsed: " · 还没有收到过这个令牌的请求",
    clientsHeading: "AI 工具配置：",
    clientLine: (name: string, state: string) => `  ${name}：${state}`,
    clientUnreadable: (reason: string) => `无法读取（${reason}）`,
    clientConfigured: (path: string) => `已配置 · ${path}`,
    clientNotConfigured: "已安装，未配置 Warden",
    failuresHeading: (max: number) => `最近失败（最多 ${max} 条）：`,
    failuresNone: "  无",
    incompleteLine: (items: string[]) => `未能完成的检查：${items.join("；")}`,
    incompleteItem: (name: string, reason: string) => `${name}（${reason}）`,
    checkClients: "AI 工具检测",
    checkActivity: "令牌活动",
    checkAudit: (status: string) => `审计（${status}）`,
    // 失败只报固定分类，不带远端原文
    categories: {
      rateLimited: "触发限速",
      outOfScope: "连接不在令牌范围内",
      connectionMissing: "连接不存在",
      typeMismatch: "连接类型与工具不符",
      readonlyDenied: "只读规则拒绝",
      commandDenied: "命令或参数不在允许范围",
      policyDenied: "策略拒绝（原因见审计页）",
      unreachable: "连接不上目标（疑似 VPN 未连接或地址不可达）",
      tooLarge: "结果超过大小上限",
      remoteError: "目标服务返回错误（原文见审计页）",
      unknownResult: "网关中途退出，结果未知",
    },
    conclusionLine: (conclusion: string) => `结论：${conclusion}`,
    conclusions: {
      gatewayDown:
        "网关没有响应：确认 Warden 正在运行，后台服务模式可在终端执行 warden-gateway status。",
      locked: "Warden 处于锁定状态，所有 AI 请求都会被拒绝：在 App 里解锁即可。",
      revoked: "这个令牌已吊销，需要重新签发并接入。",
      disabled: "这个令牌已被停用，所有请求都会被拒绝：在令牌菜单里选「启用」即可恢复。",
      expired: "这个令牌已过期：在令牌菜单里续期，或重新签发。",
      incomplete: (count: number) =>
        `检查未完成：${count} 项信息没拿到，下面的结论不完整，请稍后重试。`,
      notConfigured: "没有任何 AI 工具配置了 Warden：在令牌菜单选「接入…」写入配置。",
      neverUsed:
        "配置已写入但客户端还没来过：重启 AI 工具或在其中重连 MCP（Claude Code 用 /mcp）。",
      unknownResults:
        "有执行结果未知的记录（网关中途退出或失联）：先到审计页核查远端是否已执行，再决定是否重试。",
      networkErrors: "最近有连接超时或解析失败：多半是 VPN 没连上，或目标地址不可达。",
      otherErrors:
        "最近有目标服务返回的错误：到审计页看原文，通常是 SQL 或账号权限问题，不是接入问题。",
      denials:
        "链路正常，最近有被策略拒绝的请求：看拒绝原因，必要时调整连接权限或令牌范围。",
      ok: "链路正常：配置已写入，客户端已访问，最近没有失败。",
    },
  },
} as const;

export const guideMessages = {
  quickTitle: "一键接入 AI 工具",
  quickBody:
    "自动检测本机的 Claude Code、Cursor、Codex 和 VS Code，签发令牌并写入它们的全局 MCP 配置，所有项目都能用。令牌能访问哪些连接由你单独勾选。",
  quickAction: "接入 AI…",
  toolsTitle: "AI 可以调用的工具",
  tools: [
    ["list_connections", "列出这个令牌能用的连接（不含地址和密码）"],
    ["mysql_query / mariadb_query", "在 MySQL / MariaDB 上执行单条 SQL"],
    [
      "postgres_query / sqlserver_query / sqlite_query / clickhouse_query",
      "在对应数据库执行单条 SQL",
    ],
    ["mongodb_command", "查询、聚合、计数、集合列表；读写连接上还可增删改"],
    ["redis_command", "执行 Redis 命令，写法同 redis-cli"],
    ["http_request", "向保存了鉴权头的 HTTP 接口发请求，只给方法和路径"],
    [
      "elasticsearch_request / opensearch_request",
      "搜索与元数据查询；读写连接上还可写入数据",
    ],
    ["ssh_exec", "在 Linux 服务器上执行命令，受命令权限限制"],
  ] as [string, string][],
  manualTitle: "手动接入",
  claudeTitle: "Claude Code",
  claudeHint:
    "在终端执行（把令牌换成你的；令牌列表「⋯ › 接入…」可复制带真实令牌的命令）：",
  cliTitle: "命令行（不支持 MCP 的工具、脚本）",
  example:
    "接好之后直接对 AI 说，比如「用 warden 查一下 某连接 里 某表 有多少行」。",
  notesTitle: "使用须知",
  serviceSupport:
    "支持 MySQL、MariaDB、PostgreSQL、SQLite、MongoDB、Redis、ClickHouse、Elasticsearch、OpenSearch 与 Linux（SSH）。新增连接默认只读。",
  scope:
    "--scope user 表示当前用户所有项目全局可用，只需配置一次；已有项目级同名配置可能优先于全局配置。",
  resume:
    "已打开的会话可能不会加载新增的 MCP 配置：退出后用 claude --continue 或 claude --resume 恢复会话（不会丢聊天记录），再用 /mcp 检查连接。",
  appClosed:
    "关闭窗口后 Warden 留在后台，AI 照常可用；退出 Warden 后网关停止，AI 随即无法访问。",
  reconnect:
    "AI 工具启动时 Warden 没有打开，会连不上：打开 Warden 后在 Claude Code 里输入 /mcp，选中 warden 再选 Reconnect；其他工具重启一次即可。Warden 开着但还没解锁时可以正常连上，解锁后直接可用，不用重连。想省掉这一步，在「设置」里打开「登录时启动」。",
  locked: "网关重启后处于锁定状态，要在 App 里解锁，AI 才能使用。",
  isolate: (dataDir: string) =>
    `建议在 AI 工具里禁止它直接执行 mysql、ssh 等命令，以及读取 Warden 的数据目录（${dataDir}），确保它只通过 Warden 访问。`,
  pageDescription: "把 AI 工具接到 Warden：推荐一键接入，也可以手动配置。",
  copy: "复制",
  // 示例命令里代替真实令牌的占位
  tokenPlaceholder: "wd_你的令牌",
  // 命令行示例的参数部分；前面的程序路径按平台在页面里拼
  cliCommands: [
    "ls",
    'sql 连接名 "select count(*) from 表名"',
    'postgres PostgreSQL连接名 "select 1"',
    'sqlite SQLite连接名 "select name from sqlite_master"',
    'redis 连接名 "GET user:1"',
    'ssh 连接名 "df -h"',
  ],
} as const;

export const securityMessages = {
  title: "SSH 服务器指纹",
  manage: "管理…",
  row: "已记录的服务器",
  count: (n: number) => (n ? `${n} 台` : "暂无"),
  hint: "首次连接时记录指纹并加密保存，后续变化会阻止连接。首次信任无法排除当时的中间人，请通过可信渠道核对服务器指纹。",
  empty: "还没有已记录的 SSH 服务器指纹",
  loading: "正在读取指纹…",
  failed: "读取失败，请关闭后重试",
  forget: "移除信任",
  forgetHint:
    "仅在已通过可信渠道核实服务器确实更换密钥后操作。移除后，下次连接会重新记录服务器指纹；此操作不会自动重连。",
  removed: "已移除指纹信任，下次连接将重新记录",
  back: "返回",
  busy: "正在移除…",
} as const;

export const unlockMessages = {
  loadFailed: "已解锁，但连接和令牌列表没有读到，正在重试…",
  remember: "记住主密码",
  rememberHint: "主密码保存在 macOS 钥匙串中",
  keychain: "使用钥匙串解锁",
  confirming: "等待 macOS 确认…",
  initialHint:
    "主密码无法找回：忘记后保险箱将永远打不开。建议同时存入钥匙串，并另外记在安全的地方。",
  // 没有钥匙串的平台（Windows）不提一个不存在的选项
  initialHintWithoutKeychain:
    "主密码无法找回：忘记后保险箱将永远打不开。请另外记在安全的地方（如密码管理器）。",
  manualHint: "解锁后，AI 工具可访问已授权的连接。",
  keychainRow: "钥匙串",
  keychainSaved: "已保存主密码",
  keychainMissing: "未保存",
  forget: "移除",
  forgotten: "已从钥匙串移除，当前保持解锁",
  forgetLabel: "移除钥匙串中的主密码",
} as const;

export const settingsMessages = {
  loadFailed: (reason: string) => `设置读取失败，下面的选项暂时不可修改：${reason}`,
  reload: "重新加载",
  securityTitle: "安全",
  masterChange: "修改…",
  autoLockRow: "自动锁定",
  autoLockItems: [
    { value: "never", title: "从不" },
    { value: "sleep", title: "Mac 睡眠时" },
    { value: "screen", title: "Mac 锁屏或睡眠时" },
  ],
  securityHint:
    "锁定后 AI 无法通过 Warden 访问任何连接，直到在 App 里解锁。锁屏后还要让 AI 继续干活时请选「从不」。",
  // 没有自动锁定的平台（Windows）不提那个不存在的选项
  securityHintWithoutAutoLock:
    "锁定后 AI 无法通过 Warden 访问任何连接，直到在 App 里解锁。",
  auditTitle: "审计",
  retentionRow: "保留审计记录",
  retentionItems: [
    { value: "7", title: "7 天" },
    { value: "15", title: "15 天" },
    { value: "30", title: "30 天" },
    { value: "90", title: "90 天" },
    { value: "0", title: "永久" },
  ],
  auditHint:
    "超过保留时间的记录每天自动删除，改短后立即清理一次。网关日志超过 5 MB 自动轮转，保留最近 2 份。",
  addressRow: "网关地址",
  saved: "设置已保存",
  changeTitle: "修改主密码",
  currentPassword: "当前主密码",
  newPassword: "新主密码",
  newPasswordPlaceholder: "至少 8 位",
  confirmPassword: "再输入一次",
  changeHint:
    "修改后旧主密码立即失效，已存入钥匙串的会自动更新。主密码无法找回，请记牢新密码。",
  // 没有钥匙串的平台（Windows）不提钥匙串
  changeHintWithoutKeychain:
    "修改后旧主密码立即失效。主密码无法找回，请记牢新密码。",
  tooShort: "新主密码至少 8 位",
  mismatch: "两次输入的新主密码不一致",
  same: "新主密码不能和当前主密码相同",
  change: "修改",
  changing: "正在修改…",
  changed: "主密码已修改",
  autostartRow: "登录时启动",
  autostartHint:
    "登录电脑后自动打开 Warden。打开后仍是锁定的，解锁后 AI 才能访问——网关随 Warden 运行，没打开时 AI 工具连不上。",
  autostartOn: "已设为登录时启动",
  autostartOff: "已取消登录时启动",
  autostartFailed: "没能修改登录时启动的设置，请稍后重试；原因见网关日志。",
  pageDescription: "外观、安全、审计保留与数据位置。",
  appearanceRow: "外观",
  appearanceSystem: "跟随系统",
  appearanceLight: "浅色",
  appearanceDark: "深色",
  dataTitle: "数据",
  dataDirRow: "数据目录",
  logRow: "网关日志",
  logOpen: "在默认程序中打开",
  languageRow: "语言",
  languageSystem: "跟随系统",
  // 语言名用它自己的写法，不随界面语言变：读不懂当前语言的人也要能认出来
  languageZh: "中文",
  languageEn: "English",
} as const;

export const requestMessages = {
  offline: "连不上 Warden 网关，请检查运行状态后重试。",
  sessionChanged: "会话已变化，操作可能已生效。请刷新确认结果，勿重复提交。",
  readTimeout: "请求超时，网关响应较慢，请稍后重试。",
  writeTimeout: "请求超时，操作可能已经生效。请先刷新确认结果，勿重复提交。",
  invalidResponse: "网关响应格式异常，请重试。",
  elapsed: (seconds: number) => `已等待 ${seconds} 秒`,
  waiting: "正在等待网关响应…",
} as const;

export const activityMessages = {
  loading: "正在读取使用记录…",
  never: "暂无使用记录",
  recent: (time: string, via: string) =>
    `最近使用 ${time} · ${via.toUpperCase()}`,
  auditAction: "查看访问记录…",
  refresh: "刷新使用状态",
  loadFailed: "使用记录暂时无法更新，保留上次结果。",
  configured: "配置已写入",
  waiting: "等待客户端请求",
  waitingHint:
    "在 AI 工具中重载 MCP，再请求列出 Warden 连接；这里会自动确认是否收到新请求。",
  received: "已收到客户端请求",
  receivedHint:
    "这表示令牌已到达网关；具体连接能否查询，请查看访问记录中的执行结果。",
  checked: (time: string) => `最近请求 ${time}`,
  verifyAgain: "检查请求状态",
  filter: (name: string) => `当前仅查看令牌「${name}」的记录`,
  records: "查看访问记录",
  grants: "令牌",
  clearFilter: "清除令牌筛选",
  chooseAnother: "选择其他 AI 工具",
  configDetails: "配置位置与注意事项",
} as const;

export const approvalMessages = {
  preview: (length: number) =>
    `内容已截断为预览，原文共 ${length} 字符；请查看全文后再确认`,
  viewFull: "查看完整内容",
  fullLength: (length: number) => `已加载全文，共 ${length} 字符`,
  title: "写操作需人工确认",
  enable: "写操作需人工确认",
  hint: "开启后，可能写入或无法确认只读的操作须逐次审批。需保持 App 打开并解锁；30 秒未处理自动拒绝。审批不能越过原有权限。",
  deny: "拒绝",
  allowOnce: "允许本次",
  titleQueued: (count: number) => `写操作需人工确认（第 1 条，共 ${count} 条）`,
  target: "要在",
  operationStatement: "要执行的语句",
  operationCommand: "要执行的命令",
  footnote: "Esc 拒绝。允许只对这一条请求有效；回车不会放行，须点击「允许本次」。",
  intent: "AI 声明的意图（仅供参考）",
  noIntent: "未提供",
  production: "生产环境",
  environment: "环境未标记",
  taskHint: "任务 id 仅供归类，不代表可信会话，本次许可不延续到下一次请求。",
  waiting: "等待人工确认",
  remaining: (seconds: number) =>
    seconds > 0 ? `还剩 ${seconds} 秒` : "审批已到期",
} as const;

// Critical transitions share wording across lock, connection and token flows.
export const workflowMessages = {
  networkRefused: "目标拒绝连接，请检查服务是否启动、端口是否正确。",
  networkDns: "无法解析服务器地址，请检查域名、DNS 或 VPN。",
  networkTimeout: "连接超时，请检查网络、VPN 和目标服务。",
  manualToken: "跳过检测，手动接入",
  manualName: "手动接入",
  manualHint: "令牌创建后可复制到支持 MCP 的工具；无需先通过自动检测。",
  changeTool: "更换工具",
  lockedReason:
    "保险箱已锁定，或网关已重启。AI 访问已停止；请重新解锁。未保存的编辑已清除。",
  sessionReason: "当前管理会话已失效，请重新验证身份。未保存的编辑已清除。",
  guardedReadonly: (environment: string) =>
    `已将${environment}环境默认设为只读；放宽权限时需再次确认。`,
  guardedWriteTitle: (environment: string) => `允许写入${environment}环境？`,
  guardedWrite: (name: string, environment: string) =>
    `连接「${name}」将允许写入${environment}环境。AI 可能修改数据或系统，请确认连接和权限设置。`,
  typeFixed: "已保存连接的类型不可修改；需要其他类型时请新增连接。",
  deleted: "连接已删除",
  revoked: "令牌已吊销，AI 无法再使用它访问连接。",
  renewedInline: "续期",
  onboardingRow: "使用引导",
  showOnboarding: "重新显示",
  startTimeout: (port: number) =>
    `Warden 启动超时：请检查端口 ${port} 是否被其他程序占用，或网关进程是否启动失败。`,
  log: "查看日志位置",
} as const;

export const reviewMessages = {
  tokenLabel: "AI 令牌",
  connectionLabel: "连接",
  title: "工作回顾",
  presets: {
    today: "今天",
    yesterday: "昨天",
    thisWeek: "本周",
    lastWeek: "上周",
    last7: "近 7 天",
  },
  start: "开始日期",
  end: "结束日期",
  datePlaceholder: "YYYY-MM-DD",
  dateError: "请填写有效日期（YYYY-MM-DD），结束日期不能早于开始日期。",
  generate: "生成回顾",
  generating: "正在汇总…",
  copy: "复制 Markdown",
  allTokens: "所有 AI 令牌",
  allConnections: "所有连接",
  empty: "所选区间没有 AI 执行记录。",
  intro:
    "统计所选日期（含首尾两天）内的 AI 执行记录，不含接入活动和管理操作。成功仅指单次操作，不代表需求已完成。",
  scope:
    "基于当前保留的审计数据，仅统计区间内操作；需求归属和标题由 AI 提供，不代表需求已完成。未带任务 ID 的操作单独列出。",
  ungrouped: "未归组操作",
  untitled: "未命名需求",
  created: "生成时间",
  connections: "涉及连接",
  openTask: "查看记录",
  totals: (tasks: number, count: number) => `${tasks} 个需求 · ${count} 次操作`,
  operations: (n: number) => `${n} 次操作`,
  // 每项单独成词：界面和 Markdown 只列出非零项，再按含义分行
  counts: {
    success: "成功",
    noMatch: "未匹配",
    pending: "执行中",
    awaitingApproval: "待审批",
    errors: "失败",
    denied: "拒绝",
    unknown: "结果未知",
    reads: "只读",
    writes: "写入/待核实",
    approved: "人工确认",
  },
} as const;

/** 新界面骨架（启动、锁屏、侧栏）的文案；NSH 版里这些字是散写在组件里的，迁移时收到这里。 */
export const shellMessages = {
  appName: "Warden",
  tagline: "本机 AI 访问网关",
  nav: {
    connections: "连接",
    tokens: "AI 令牌",
    audit: "审计",
    settings: "设置",
    guide: "接入说明",
  },
  serviceLabel: {
    app: "随 Warden 运行",
    launchd: "后台服务",
    manual: "手动启动",
  },
  unlockPrompt: "输入主密码以解锁",
  setupPrompt: "首次使用，请设置主密码",
  newPasswordPlaceholder: (length: number) => `主密码（至少 ${length} 位）`,
  confirmPlaceholder: "再输入一次",
  busy: "请稍候…",
  unlock: "解锁",
  createVault: "创建保险箱",
  portBusy: (port: number) =>
    `端口 ${port} 已被占用，网关没有启动。可能是旧版 Warden 或另一个网关还在运行：请先退出它，再点重试。`,
  dataDirBusy: "这个数据目录已有另一个网关在使用。请先退出它，再点重试。",
  startFailed: (reason: string) => `网关没有启动：${reason}`,
  startTimeout: "网关迟迟没有就绪。请查看网关日志，或点重试。",
  openLogFailed: "打不开网关日志",
};

export const updateMessages = {
  lostProgress: "暂时无法读取进度。收起窗口不会取消安装。",
  hide: "收起",
  // 侧栏底部的提醒，要短
  available: (version: string) => `有新版本 ${version}`,
  title: (version: string) => `升级到 Warden ${version}`,
  current: (version: string) => `当前版本 ${version}`,
  notesTitle: "更新说明",
  notesEmpty: "这个版本没有写更新说明。",
  restartHint:
    "升级时 Warden 会退出并重新打开：正在执行的 AI 请求会中断，重新打开后需要再解锁一次。",
  verifyHint: "安装包下载后先验证签名，验证不通过不会安装。",
  manualHint: "这个系统上需要手动安装：到下载页下载新版本的安装包，装上即可，数据不受影响。",
  later: "以后再说",
  install: "立即升级",
  retry: "重试",
  openPage: "打开下载页",
  downloading: (megabytes: string, total: string | null) =>
    total ? `正在下载… ${megabytes} / ${total} MB` : `正在下载… ${megabytes} MB`,
  installing: "正在安装，装好后会自动重新打开…",
  // 按 Rust 侧给的失败代号取；不认识的代号用 other
  failed: {
    update_download_failed:
      "下载或签名验证没有成功，什么都没有安装。请检查网络后重试，或到下载页手动下载。",
    update_install_failed: "安装没有成功，当前版本没有变化。可以到下载页手动下载安装。",
    other: "升级没有成功，当前版本没有变化。",
  } as Record<string, string>,
  autoCheckRow: "自动检查更新",
  autoCheckHint:
    "开启后，Warden 启动时和之后每天向 GitHub 查询一次最新版本号。只查询，不带任何标识，也不会自动下载或安装。",
  checkRow: "软件更新",
  checkNow: "检查更新",
  checking: "正在检查…",
  upToDate: "已是最新版本",
  checkFailed: "没有查到，请检查网络后重试",
  viewUpdate: (version: string) => `升级到 ${version}…`,
} as const;
