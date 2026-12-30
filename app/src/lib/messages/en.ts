// 界面文案的英文版。结构必须和 zh.ts 逐项对应（同样的键、同样的函数参数、同样长度的列表），
// 由类型检查保证（每个导出都 satisfies SameShape<typeof zh.xxx>）。
// 新增文案：先加在 zh.ts，再到这里补上同名的一项。
import { HOME_LABEL, IS_WINDOWS, MOD_KEY_LABEL, PATH_SEPARATOR } from "../platform";
import type { SameShape } from "./shape";
import type * as zh from "./zh";

// 英文的数量要分单复数：1 connection / 2 connections
const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

// 审计列表按天分组的标题里用的月份缩写（中文版直接写“3月”，不需要这张表）
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export const uiMessages = {
  auditIncomplete: "Some audit entries were not saved during this run. Check disk space and the gateway log.",
  migrationFailed: "SSH permission migration was not saved. Check disk space and the gateway log, then unlock again.",
  listsFailed: "Some lists could not be loaded. Retry to refresh them.",
  listsLoading: "Loading lists…",
  tokenSyncFailed: "Changes saved. The token list is out of date.",
  copied: "Copied",
  clearSelection: (name: string) => `Clear ${name}`,
  environmentLabel: "Environment",
  environmentUnmarked: "Not set",
  environmentItems: [
    { value: "", title: "Not set" },
    { value: "development", title: "Development" },
    { value: "test", title: "Test" },
    { value: "staging", title: "Staging" },
    { value: "production", title: "Production" },
  ],
  narrowedScope: (count: number) => `${plural(count, "connection")} read-only`,
  restrictedScope: (count: number) =>
    `${plural(count, "connection")} with extra table and column restrictions`,
  // The token's own table and column restrictions, on top of the connection's
  tokenRulesTitle: "Extra table and column restrictions for this token",
  tokenRulesHint: "Optional: deny more than the connection already does",
  tokenRulesActive: (count: number) => plural(count, "connection"),
  tokenRulesConnectionLabel: "Connection",
  tokenRulesSet: (name: string) => `${name} (set)`,
  tokenRulesNone: "None of the selected connections is a database that supports table and column restrictions.",
  tokenRulesNote:
    "Applies to this token only and adds to the connection's own restrictions: what either side denies, this token cannot read. What the connection denies cannot be lifted here.",
  tokenRulesProblem: (name: string, problem: string) => `${name}: ${problem}`,
  allScopeHint:
    "All connections includes connections added later. Connections not narrowed individually follow the connection's permission.",
  permissionLabel: "Access",
  permissionItems: [
    { value: "inherit", title: "Follow connection" },
    { value: "readonly", title: "Read-only" },
  ],
  descriptionLabel: "Description",
  descriptionHint:
    "AI sees the description and the environment. Do not enter passwords here. Production defaults to read-only; adjust as needed.",
  descriptionPlaceholder: "e.g. Orders test database, for checking order status",
  accessReadonly: "Read-only",
  accessWritable: "Read-write",
  accessSshExtra: (count: number) => `Read-only, plus ${plural(count, "command")}`,
  accessSudoRoot: "; can run with sudo as root",
  accessDenied: (tables: number, columns: number) =>
    `; ${[tables ? plural(tables, "table") : "", columns ? plural(columns, "column") : ""].filter(Boolean).join(", ")} not readable`,
  accessDeniedByToken: (tables: number, columns: number) =>
    `; this token also denies ${[tables ? plural(tables, "table") : "", columns ? plural(columns, "column") : ""].filter(Boolean).join(", ")}`,
  accessSshUnrestricted: "Unrestricted",
  // The permission tags on a token row: space is tight, so no count
  accessSshExtraTag: "Extra commands",
  accessSudoTag: "sudo",
  accessNoneActive: "No active connections",
  // A token row shows only the highest level it has right now; the per-environment breakdown is in the tooltip
  accessHighest: (level: string) => `Up to: ${level}`,
  accessTagSeparator: " · ",
  productionSuffix: " (production)",
  stagingSuffix: " (staging)",
  accessSummaryTitle: "What this token can actually do",
  accessSummaryFuture:
    "Connections added later are included automatically, each with its own permission.",
  accessSummaryEmpty: "No accessible connections.",
  onboardingTitle: "Get started with Warden",
  onboardingSteps: [
    {
      label: "Connections",
      title: "Let Warden keep your databases and servers",
      body: 'Add databases, Redis or Linux servers under "Connections". Credentials are encrypted and stored on this computer. Start with a test environment and a low-privilege account, and keep it read-only.',
    },
    {
      label: "AI Tokens",
      title: "Give your AI tool a pass",
      body: 'Under "AI Tokens", click "Connect AI", choose a tool such as Claude Code or Cursor, and select the connections it may access. AI gets only a token, never any account or password.',
    },
    {
      label: "Audit",
      title: "Everything AI did is recorded here",
      body: 'Every query and command AI runs through Warden is recorded under "Audit", including denied operations. After setup, have AI run a simple query and it will show up here.',
    },
  ],
  onboardingAccess: "Connect AI",
  onboardingNext: "Next",
  onboardingBack: "Back",
  onboardingDone: "Done",
  onboardingAddFirst: "Add first connection…",
  onboardingSkip: "Skip",
  maskLabel: "Mask sensitive columns",
  aboutTitle: "About Warden",
  versionLabel: "Version",

  showPassword: "Show password",
  hidePassword: "Hide password",
  discardTitle: "Discard unsaved changes?",
  discardBody: "Your changes have not been saved and will be lost if you close.",
  discard: "Discard changes",
  keepEditing: "Keep editing",
  retry: "Retry",
  log: "View gateway log",
  starting: "Connecting to Warden…",
  offline: "Gateway connection lost",
  reconnecting: "Reconnecting…",
  offlineHint:
    "The gateway cannot be reached right now. The current page and drafts are kept. Check the gateway log or retry.",
  uptime: (duration: string) => `Up ${duration}`,
  uptimeUnderMinute: "less than 1 min",
  uptimeMinutes: (minutes: number) => `${minutes} min`,
  uptimeHours: (hours: number, minutes: number) => `${hours} hr ${minutes} min`,
  uptimeDays: (days: number, hours: number) => `${plural(days, "day")} ${hours} hr`,
  online: "Gateway online",
  aiWorking: (count: number) =>
    count > 1 ? `AI is active · ${count} requests` : "AI is active",
  aiRecent: "AI was just active",
  vaultUnlocked: "Vault unlocked",
  lockAction: `Lock vault (${MOD_KEY_LABEL}L)`,
  lockShort: "Lock",
  healthOk: "Test succeeded",
  healthError: "Test failed",
  testing: "Testing…",
  name: "Name",
  host: "Host",
  username: "Username",
  password: "Password",
  passphrase: "Key passphrase",
  description: "Description",
  searchTokens: "Search token name or scope",
  searchScope: "Search connection name, address or type",
  scopeNoMatch: "No matching connections",
  noTokenMatch: "No matching tokens",
  addConnection: "Add connection",
  cancel: "Cancel",
  save: "Save",
  close: "Close",
  masterPassword: "Master password",
  duplicateAction: "Duplicate as new connection…",
  duplicateSuffix: " copy",
  emptyConnections:
    "Add your first connection. Credentials are encrypted and stored on this computer.",
  scopeHint:
    "Only the selected connections are authorized by default. Connections added later are not included automatically.",
  allConnections: "All connections (including future ones)",
  allConnectionsShort: "All connections · including future ones",
  scopeSummary: (count: number, writable: number) =>
    `${plural(count, "connection")} authorized · ${writable} writable or allowing extra commands`,
  selectScope: "Select at least one connection",
  tokenNameRequired: "Enter a token name",
  dataHint:
    "Connection credentials and tokens in vault.json are encrypted with the master password. audit.db and the gateway log do not have this encryption and may contain SQL, commands and connection details. Protect the whole directory when you back it up.",
  toolsMore: "View AI tool list",
  tokenEmpty: "Create a separate authorization for an AI and choose the connections it can access.",
  passwordTooShort: (length: number) =>
    `Master password must be at least ${length} characters`,
  passwordMismatch: "The two entries do not match",
  saved: "Saved",
  editItem: (name: string) => `Edit ${name}`,
  itemActions: (name: string) => `Actions for ${name}`,
  confirmOk: "OK",
  pickFileFailed: (reason: string) => `Could not open the file picker: ${reason}`,
  savePathFailed: (reason: string) => `Could not open the save dialog: ${reason}`,
  colon: ": ",
  listSeparator: ", ",
  sentenceEnd: ". ",
  terms: {
    "read-only": "read-only",
    "command mode": "command mode",
    "command list": "command list",
    sudo: "sudo",
    "sudo services": "sudo services",
    "denied paths": "denied paths",
    "allowed directories": "allowed directories",
    "table restrictions": "table restrictions",
    "column restrictions": "column restrictions",
    "masking of sensitive columns": "masking of sensitive columns",
    "approval for writes": "approval for writes",
    environment: "environment",
    never: "never",
    sleep: "on sleep",
    screen: "on screen lock or sleep",
  } as Record<string, string>,
} satisfies SameShape<typeof zh.uiMessages>;

export const auditMessages = {
  noMatchResult: "No match",
  exitNonzeroResult: "Non-zero exit",
  approved: "Approved",
  resultLabels: {
    ok: "OK",
    denied: "Denied",
    error: "Failed",
    pending: "Running",
    unknown: "Result unknown",
    awaiting_approval: "Awaiting approval",
  },
  allOperations: "All operations",
  readOperations: "Read-only operations",
  writeOperations: "Writes / unverified operations",
  writeOperationsHint:
    "Includes operations that may write or cannot be confirmed as read-only. It does not mean they actually succeeded.",
  returnedRows: (n: number) => `${plural(n, "row")} returned`,
  affectedRows: (n: number) => `${plural(n, "row")} affected`,
  resultCount: (n: number) => plural(n, "result"),
  rowsLabel: "Rows / results",

  // “接入活动”指握手和读取工具列表这类不执行任何操作的记录，英文叫 client activity
  showConnectionActivity: "Show client activity",
  noExecutionEvents:
    'No executions or errors yet. Turn on "Show client activity" to see successful handshakes and tool list reads',
  connectionActivity: (client: string) => `${client} · client activity`,
  connectionActivityCount: (count: number) =>
    `${plural(count, "client activity record")} on this page`,
  otherActivityCount: (count: number) => `${plural(count, "other record")}`,
  ai: "All AI",
  admin: "Admin actions",
  allEvents: "All events",
  unread: (count: number) => plural(count, "unread denial"),
  markRead: "Mark as read",
  showDenied: "Denied only",
  deniedBadge: (count: number) => plural(count, "unread denial"),

  retry: "Retry",
  search: "Search SQL, commands or errors",
  allTime: "All time",
  hour: "Last hour",
  day: "Last 24 hours",
  week: "Last 7 days",
  customRange: "Custom dates",
  rangeStart: "Start date",
  rangeEnd: "End date",
  rangeTo: "to",
  allEnvironments: "All environments",
  detailEnvironment: "Environment",
  filters: "Filters",
  // The two buttons in the detail panel that step to the neighbouring record (names for screen readers)
  previousEntry: "Previous entry",
  nextEntry: "Next entry",
  filtersActive: (count: number) => `Filters · ${count}`,
  filterChip: (kind: string, value: string) => `${kind}: ${value}`,
  filterConnection: "Connection",
  filterTime: "Time",
  filterResult: "Result",
  removeFilter: (title: string) => `Remove filter "${title}"`,
  clearFilters: "Clear filters",
  noMatch: "No access records match the filters",
  copy: "Copy content",
  openConnection: "View connection",
  loadFailed: "Could not load. Retry; the last records loaded successfully are still shown.",
  taskCount: (count: number) => `${count} on this page`,
  deniedCount: (count: number) => `${count} denied`,
  segment: (client: string) => `${client} · consecutive operations`,
  taskFilter: (title: string) => `Showing only task "${title}"`,
  clearTaskFilter: "Clear task filter",
  onlyTask: "Show only this task",
  taskLabel: "Task",
  taskSelfReported: "Reported by the AI itself, used only for grouping",
  collapse: "Collapse",
  expand: "Expand",
  slowFilter: "Slow queries (≥ 5 s)",
  slowBadge: "Slow",
  exportAction: "Export…",
  exportPrompt: "Export the audit records in the current filter",
  exported: (count: number, path: string) => `Exported ${plural(count, "record")} to ${path}`,
  exportEmpty: "The current filter has no records to export",
  taskTotal: (count: number) => `${count} total`,
  taskErrors: (count: number) => `${count} failed`,
  taskUnknown: (count: number) => `${count} result unknown`,
  taskAwaiting: (count: number) => `${count} awaiting approval`,
  taskRunning: (count: number) => `${count} running`,
  unknownHint:
    "Execution started but the result was never written back. The gateway may have quit midway, or lost contact after a timeout. Check whether it ran on the remote side first; do not retry right away.",
  weekdays: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"],
  // 英文里年份放在日期后面：参数名仍叫 yearPrefix，这里产出的是“, 2026”这样的后缀
  yearPrefix: (year: number) => `, ${year}`,
  dayTitle: (yearPrefix: string, month: number, day: number, weekday: string) =>
    `${weekday}, ${MONTHS[month - 1]} ${day}${yearPrefix}`,
  dayCount: (count: number) => plural(count, "record"),
  viaApp: "Local app",
  viaCli: "Command line",
  refresh: "Refresh",
  allResults: "All results",
  loading: "Loading…",
  pageSummary: (total: number, page: number, pages: number) =>
    pages > 1
      ? `${plural(total, "record")} · Page ${page} of ${pages}`
      : plural(total, "record"),
  prevPage: "Previous page",
  nextPage: "Next page",
  detailTitle: "Access details",
  detailTime: "Time",
  detailClient: "AI",
  detailOperator: "Operator",
  detailVia: "Via",
  detailDuration: "Duration",
  detailResult: "Result",
  detailContent: "Content",
  actorAdmin: "Administrator",
  actorGateway: "Gateway",
} satisfies SameShape<typeof zh.auditMessages>;

export const connectionMessages = {
  readwrite: "Read-write",
  testShort: "Test",
  testAction: (name: string) => `Test connection ${name}`,
  permissionAction: (name: string) => `Change permission of ${name}`,
  permissionUpdated: "Connection permission updated",
  permissionWidenTitle: "Widen connection permission?",
  permissionChangeTitle: "Confirm command permission change",
  permissionExtraTitle: "Edit extra commands",
  permissionExtraHint:
    "One per line, allowed on top of the view commands; save it empty for read-only. The permission change is confirmed before saving.",
  permissionWidenBody: (name: string, mode: string) =>
    `Change "${name}" to "${mode}". Tokens that use this connection and follow its permission are affected at once; tokens narrowed to read-only stay read-only.`,
  permissionConfirm: "Confirm change",
  permissionSaving: "Saving permission…",

  search: "Search connections",
  chooseFile: "Choose file…",
  readonlyHints: {
    mysql:
      "Only query statements such as SELECT / SHOW are allowed, and they run in a read-only transaction.",
    mariadb:
      "Only query statements such as SELECT / SHOW are allowed, and they run in a read-only transaction.",
    postgres:
      "Only queries are allowed, and they run in a PostgreSQL read-only transaction; a writing CTE is also rejected by the database.",
    sqlserver:
      "Only a single SELECT / WITH query is allowed, and it runs in a transaction that is always rolled back. SQL Server has no read-only transactions, so the database itself does not reject writes: for dependable read-only access, give this connection a database account that has read permission only.",
    sqlite:
      "Opens the given file read-only, turns on query_only, and forbids attaching other databases and loading extensions.",
    http: "Only GET and HEAD requests are allowed, and they cannot carry a body. Some APIs change data on GET; Warden cannot tell.",
    mongodb:
      "Only queries, counts, collection listing and aggregations that do not write out are allowed; server-side JavaScript is forbidden.",
    clickhouse:
      "Only queries are allowed, with readonly=1 enforced on the server; exporting to files and overriding runtime settings are forbidden.",
    elasticsearch:
      "Only search, count, document reads and selected metadata APIs are open; index writes and management operations are denied.",
    opensearch:
      "Only search, count, document reads and selected metadata APIs are open; index writes and management operations are denied.",
    redis:
      "Only query commands such as GET / HGETALL / SCAN are allowed; KEYS and CONFIG are never allowed.",
  },
  writeHint:
    "Read-only is off: AI can write or delete data through this connection. Use a server account with suitable permissions.",
  sqliteFile: "Database file",
  sqlitePlaceholder: IS_WINDOWS ? "C:\\absolute\\path\\app.db" : "/absolute/path/app.db",
  sqliteHint:
    "Choose a SQLite file that already exists on this computer. Only this file is accessed; jump hosts are not supported. A read-write connection can change its contents, so back it up first.",
  sqliteRequired: "Enter the absolute path of an existing SQLite file",
  tls: "TLS encryption",
  tlsHint:
    "With TLS on, the server certificate and host name are verified. Recommended for remote services.",
  tlsHintSqlServer:
    "With TLS on, the whole session is encrypted and the server certificate and host name are verified (SQL Server's default self-signed certificate fails verification and must be replaced with a trusted one). With TLS off, only the login is encrypted, and only if the server supports it; the server's identity is not checked.",
  tlsHintHttp:
    "On means HTTPS, with the server certificate and host name verified. Off means plain HTTP: the auth header travels over the network as is, so use it only on a trusted internal network.",
  httpBasePath: "Base path",
  httpBasePathPlaceholder: "Optional, e.g. /api",
  httpAuthTitle: "Authentication",
  httpAuthHeader: "Auth header name",
  httpAuthHeaderPlaceholder: "Authorization",
  httpAuthValue: "Auth header value",
  httpAuthValuePlaceholder: "e.g. Bearer xxxxxx",
  httpAuthHint:
    "Warden adds this header when sending requests. AI cannot see its value, and cannot set or change it. Enter the full value as the API documentation writes it (including a prefix such as Bearer). Leave both fields empty if the API needs no authentication.",
  httpPathsLabel: "Allowed paths",
  httpPathsPlaceholder: "/api/v1/query",
  httpPathsHint:
    "One path prefix per line; leave empty to allow the whole service. Once filled in, AI can only request paths under these prefixes (/api/v1 includes /api/v1/x but not /api/v10). This limits both reads and writes.",
  httpAdvancedHint: "Allowed paths and request timeout",
  tlsNoJump:
    "MySQL / MariaDB with TLS on cannot also go through a jump host: the server certificate cannot be verified inside the tunnel. Connect directly, or turn TLS off and make sure the network between the jump host and the target is trusted.",
  httpHostPlaceholder: "IP or domain, without http://",
  authDatabase: "Auth database",
  mongoDirect:
    "Only a direct connection to a given node is supported; replica set discovery and SSH jump hosts are not supported yet. For read-only connections, use an account with the read role.",
  serviceDatabase: "Default database",
  optional: "Optional",
  required: "Required",

  all: "All permissions",
  allEnvironments: "All environments",
  readonly: "Read-only",
  writable: "Read-write / unrestricted",
  reset: "Clear filters",
  noMatch: "No matching connections. Try other keywords or clear the filters.",
  nameRequired: "Enter a connection name",
  nameDuplicate: "This connection name already exists. Use another name",
  hostRequired: "Enter an IP or domain",
  usernameRequired: "Enter a username",
  portInvalid: "Port must be an integer from 1 to 65535; leave empty to use the default port",
  validationFailed: "Check the fields marked in red and try again",
  sshUnrestrictedHint:
    "Can modify files, install software and more. Open this only to an AI you trust, and use a low-privilege remote account.",
  sshUnrestricted: "Unrestricted",
  sshUnrestrictedRow: "Unrestricted commands",
  sshViewSummary: (count: number) =>
    `The ${count} built-in view commands are always available, with limits on their arguments.`,
  sshExtraLabel: "Extra commands",
  sshExtraPlaceholder: "One per line, such as systemctl restart nginx; leave empty for read-only",
  sshExtraHint:
    "Allowed on top of the view commands. Matched by how they start, without checking arguments: git branch also allows git branch -D. They may change the server, so list only what is needed.",
  sshExtraShort: (count: number) => `Read-only + ${plural(count, "command")}`,
  sshExtraMenu: "Extra commands…",
  compactView: "Compact view",
  sshRulesText:
    "Commands can be chained with pipes, ; and &&, and every stage must be a view command or one listed above. Text inside quotes is passed to the command as is, so regular expressions work; outside quotes, redirection and command substitution are not allowed. Arguments of view commands that change the system (such as git branch -D or journalctl --vacuum) are denied. If a listed command is a program that can run other commands or write files, such as find, awk or curl, AI can do other things through it; these checks are not a system sandbox, so use a low-privilege remote account.",
  // 升级到“查看命令 + 额外命令”时被停用的内容，在连接表单里提示一次
  retiredTitle: "The permissions of this connection were adjusted by an upgrade",
  retiredCommands: (count: number) =>
    `The custom command list (${plural(count, "command")}) no longer applies, and the connection is now read-only. You can put the commands back as extra commands below.`,
  retiredEmptyList:
    "The custom command list was empty (everything denied). The connection is now read-only and disabled; enable it again in the list once you have checked it.",
  retiredSudoServices: (count: number) =>
    `The sudo service list (${plural(count, "service")}) no longer applies. If needed, add the commands (such as systemctl restart nginx) as extra commands and turn on sudo below.`,
  retiredConfigPaths: (count: number) =>
    `Allowed directories are no longer supported, so the ${plural(count, "directory", "directories")} set here no longer limit this connection and it was disabled. Enable it again in the list once you have checked it; places to keep out of can go into the denied paths under More options.`,
  retiredRestore: "Add the old list as extra commands",
  retiredDismiss: "Got it",
  retiredTag: "Permissions adjusted",
  sshViewCommands: "View commands…",
  sshHideCommands: "Hide commands",
  sshRules: "Rules",
  sshAdvancedHint: "Denied paths and query timeout",
  testLogin: "Test login",
  testExpand: "Expand",
  testCollapse: "Collapse",
  accessNeeded: (name: string) =>
    `"${name}" is saved, but no existing AI token includes it in its scope, so AI cannot access it yet.`,
  accessNeededNoToken: (name: string) =>
    `"${name}" is saved. There are no AI tokens yet, so AI cannot access it.`,
  accessGrant: "Authorize",
  accessDismiss: "Got it",
  authLabel: "Sign-in method",
  authPassword: "Password",
  authKey: "Private key",
  loginPasswordPlaceholder: "Login password",
  keyChoose: "Choose a private key",
  keyRequired: "Choose a private key file",
  sudoPasswordLabel: "sudo password",
  sudoPasswordOptional: "Only needed for sudo; may be left empty",
  passwordWillClear: "The saved password will be removed on save",
  clearPasswordAction: "Remove saved password",
  switchToPasswordNote:
    "On save, the saved private key is removed and password login is used instead.",
  sshNamePlaceholder: "e.g. App server",
  importTitle: "Quick fill",
  importPaste: "Paste ssh command",
  importPlaceholder: "Paste an ssh command, e.g. ssh -p 2222 deploy@10.0.1.30",
  importFromConfig: "Choose from ssh config",
  importHint: `Paste an ssh command, or pick a host from ${HOME_LABEL}.ssh${PATH_SEPARATOR}config, to fill in the address, username and private key below.`,
  importApplied: "Filled in. Check the details below.",
  importJumpMissing: (host: string) =>
    `This command connects through jump host ${host}, but there is no matching connection yet: choose "New jump host…" under "Via jump host".`,
  newJump: "New jump host…",
  newJumpTitle: "New jump host",
  jumpCreated: (name: string) => `Jump host "${name}" saved and selected`,
  sudoSwitch: "Allow sudo",
  sudoModeHint: {
    readonly:
      "AI can put sudo before view commands to read logs, configuration and service status as root. Files such as account passwords, sudo rules and private keys are excluded.",
    extra:
      "View commands and the extra commands above can be run with sudo.",
    unrestricted:
      "AI can run any command with sudo, which amounts to having root on this server.",
  },
  sudoPasswordNote:
    "The gateway uses the saved login password to complete sudo authentication: the password is given only to sudo's authentication step, and the command that runs afterwards cannot read it.",
  sudoNoPassword:
    "No login password is saved: sudo works only if the server gives this account passwordless sudo.",
  sudoNoPasswordKey:
    'No sudo password entered yet ("sudo password" under "Login" above): sudo works only if the server gives this account passwordless sudo.',
  sudoPasswordNoteKey:
    "The gateway uses the sudo password entered above to authenticate: the password is given only to sudo's authentication step, and the command that runs afterwards cannot read it.",
  sudoRootConfirmTitle: "Allow AI to run any command as root?",
  sudoRootConfirmBody: (name: string) =>
    `Connection "${name}" does not restrict commands. With sudo on, AI can run any command as root, including changing the system and reading every file. Make sure you open this only to an AI you trust.`,
  summaryPrefix: "AI can: ",
  summaryMode: {
    readonly: "run view commands",
    extra: (count: number) =>
      `run view commands, plus ${plural(count, "listed command")}`,
    unrestricted: "run any command",
  },
  summarySudo: ", and run them with sudo as root",
  summaryDenied: (count: number) => `; ${plural(count, "path")} denied`,
  removeRow: "Remove",
  sudoBadge: " · sudo",
  rulesTitle: "Table and column restrictions",
  rulesHint: "Optional: keep AI from reading certain tables or columns",
  rulesActive: (tables: number, columns: number) =>
    [tables ? plural(tables, "table") : "", columns ? plural(columns, "column") : ""]
      .filter(Boolean)
      .join(", "),
  rulesTablesLabel: "Denied tables",
  rulesTablesPlaceholder: "One table name per line, e.g.\npayment_cards",
  rulesTablesHint:
    "Any statement that mentions one of these table names is denied, including viewing the table structure.",
  rulesColumnsLabel: "Unreadable columns",
  rulesColumnsPlaceholder: "One table.column per line, e.g.\nusers.phone\nusers.id_card",
  rulesColumnsHint:
    "Statements involving the table cannot mention these column names (including in conditions and ordering). SELECT * still works; these columns come back as ******.",
  rulesNote:
    "Matched by name, ignoring database name and case. Views, stored procedures and partition child tables that already exist in the database are not checked; add them here too if needed, or take the permission away from the database account.",
  rulesWritableNote:
    "This connection allows writes: AI could copy the data into another table and read it from there, so the restrictions are only a supporting measure. To protect this data dependably, turn on read-only.",
  rulesWidenNote:
    " Table and column restrictions have changed; data that could not be read before may become readable.",
  rulesBadTable: (name: string) =>
    `Table name "${name}" is not valid: write the table name only, without database name, quotes or spaces.`,
  rulesBadColumn: (line: string) =>
    `"${line}" is not valid: write it as table.column, without database name, quotes or spaces.`,
  connectionOptions: "Connection options",
  jumpLabel: "Via jump host",
  direct: "Direct",
  sshUnrestrictedShort: "Unrestricted",
  permissionTitle: "AI access",
  advanced: "More options",
  advancedHintNoJump: "Query timeout",
  timeoutLabel: "Query timeout",
  timeoutUnit: "seconds",
  timeoutPlaceholder: "60",
  timeoutHint:
    "Upper limit for a single query or command, 5 to 600 seconds; leave empty for the default of 60. Loosen it for analytics databases; tighten it for live databases.",
  missingJump: "The original jump host is not available. Choose another, or clear it to connect directly.",
  deniedPathsLabel: "Denied paths (best-effort check)",
  deniedPathsHint:
    "One absolute path per line; checks explicit paths and their subdirectories. Once on, commands that cannot be parsed, such as those with unclosed quotes, are denied even when commands are unrestricted. Scripts, symlinks, relative paths or encoding may get around it; it is no substitute for the permissions of the remote account and system isolation.",
  jumpHint: "The target address should be reachable from the jump host; leave unselected to connect directly.",
  count: (visible: number, total: number) => `Showing ${visible} of ${plural(total, "connection")}`,
  viaJump: (address: string, jump: string) => `${address} (via ${jump})`,
  groupSubtitle: (category: string, count: number) => `${category} · ${count}`,
  groupLabel: "Group",
  groupPlaceholder: "Optional, e.g. Order system",
  ungrouped: "Ungrouped",
  groupCount: (count: number) => plural(count, "connection"),
  approvalLabel: "Require approval for writes",
  approvalHint:
    "When on, you confirm one by one each operation AI makes through this connection that writes or cannot be confirmed as read-only. Other connections are not affected. The app must stay open and unlocked; a request not handled within 30 seconds is refused automatically.",
  approvalEverywhere:
    "Approval for writes is turned on for all connections in Settings, so it applies to this connection too.",
  approvalTag: "Writes need approval",
  testConnection: "Test connection",
  editAction: "Edit…",
  dragToReorder: "Drag to reorder",
  selectMode: "Select",
  selectDone: "Done",
  selectedCount: (count: number) => `${count} selected`,
  selectAll: "Select all",
  selectNone: "Deselect all",
  selectRow: (name: string) => `Select ${name}`,
  bulkEnvironment: "Set environment",
  bulkUnmarked: "Not set",
  bulkDisable: "Disable",
  bulkEnable: "Enable",
  bulkDelete: "Delete…",
  bulkDeleteTitle: (count: number) => `Delete ${plural(count, "connection")}`,
  bulkDeleteBody: (names: string[]) =>
    `Delete these connections? AI will lose access to them at once.\n${names.join(", ")}`,
  bulkEnvironmentDone: (count: number, environment: string) =>
    `Environment of ${plural(count, "connection")} set to "${environment}"`,
  bulkEnvironmentTightened: (count: number, environment: string, tightened: number) =>
    `Environment of ${plural(count, "connection")} set to "${environment}"; ${tightened} that ${tightened === 1 ? "was" : "were"} writable ${tightened === 1 ? "is" : "are"} now read-only`,
  bulkDisabled: (count: number) =>
    `${plural(count, "connection")} disabled; AI cannot access ${count === 1 ? "it" : "them"} for now`,
  bulkEnabled: (count: number) => `${plural(count, "connection")} enabled`,
  bulkDeleted: (count: number) => `${plural(count, "connection")} deleted`,
  bulkPartial: (done: number, failed: number, names: string[], reason: string) =>
    `${done} done, ${failed} failed (${names.join(", ")}${failed > names.length ? " and more" : ""}): ${reason}`,
  viewAudit: "View audit records",
  disableAction: "Disable",
  enableAction: "Enable",
  disabledTag: "Disabled",
  disabledAccess: "AI cannot access",
  disabledByJump: "Jump host disabled; AI cannot access",
  disabledToast: (name: string) => `"${name}" disabled; AI cannot access it for now`,
  enabledToast: (name: string) => `"${name}" enabled`,
  accessCount: (count: number) =>
    count === 1 ? "1 token has access" : `${count} tokens have access`,
  accessNone: "No token has access",
  lastUsed: (time: string) => `Last used ${time}`,
  neverUsed: "No usage yet",
  lastUsedBy: (client: string, time: string) => `Last used by ${client}, ${time}`,
  accessViaAll: "All connections",
  accessNarrowed: "Narrowed to read-only",
  accessRestricted: "Extra table and column restrictions",
  accessDetail: (name: string, notes: string[]) =>
    notes.length ? `${name} (${notes.join(", ")})` : name,
  deleteAction: "Delete…",
  deleteTitle: "Delete connection",
  deleteBody: (name: string) =>
    `Delete connection "${name}"? AI will lose access to it at once.`,
  deleteConfirm: "Delete",
  editTitle: "Edit connection",
  connecting: "Connecting…",
  saving: "Saving…",
  typeLabel: "Type",
  typePlaceholder: "Choose type",
  namePlaceholder: "e.g. Local test database",
  addressTitle: "Address",
  hostPlaceholder: "IP or domain",
  port: "Port",
  loginTitle: "Login",
  keyLoginHint: (sshDir: string) =>
    `Pick a private key from ${sshDir}, or choose another file; the gateway reads its contents and stores them encrypted. Enter the sudo password only if sudo is needed to manage services.`,
  redisLoginHint:
    "For Redis 6 and later with an ACL account, enter the username; with only requirepass set, enter the password only; with no password, leave both empty.",
  keyLabel: "Private key",
  keyPickPrompt: "Choose an SSH private key file",
  keyOtherFile: "Choose another file…",
  keySaved: "Saved (unchanged)",
  savedKeepBlank: "Saved; leave empty to keep",
  passphrasePlaceholder: "Enter if the key has a passphrase",
  redisDatabase: "Database number",
  revealAction: "Show saved password…",
  revealTitle: "Show saved password",
  revealConfirm: "Confirm",
  revealHint:
    "Passwords are normally write-only. Showing one requires confirming that it is you; this is recorded in the audit.",
  typeGroups: {
    database: "Databases",
    cache: "Cache / messaging",
    search: "Search engines",
    api: "APIs",
    server: "Servers",
  } as Record<string, string>,
  moveTitle: "Verify master password",
  moveHint:
    "Saved credentials are sent only to the address they were entered for. Verifying the master password confirms that it is you who wants to use them at the new address; this is recorded in the audit on save.",
  sudoersAction: "sudoers rules…",
  sudoersTitle: "sudo rules on the server",
  sudoersIntro:
    "Install the rules below on the server, and this account can run through sudo only the programs this connection allows. The server itself enforces this, without relying on Warden's checks. The program paths were just looked up on this server.",
  sudoersInstall: (file: string) =>
    `Install: on the server, run sudo visudo -f ${file}, paste, then save (visudo checks the syntax; a mistake will not take effect).`,
  sudoersPasswordless:
    "The connection has no saved sudo password, so the rules are written as passwordless (NOPASSWD): only then can AI use sudo.",
  sudoersPassword:
    "The connection has a saved sudo password, so the rules keep the password requirement.",
  sudoersLimits:
    "Two limits: entries with only a program name do not restrict arguments, so argument limits are still checked by Warden; and rules only add permissions, so if the account is still in the sudo / wheel group or has another ALL rule, remove that first or the rules restrict nothing.",
  sudoersMissing: (names: string) =>
    `Not found in the server's system directories and left out of the rules: ${names}. Once the rules are installed, the server will refuse these commands with sudo.`,
  sudoersSkipped: (entries: string) =>
    `Uses quotes or other special syntax and left out of the rules: ${entries}.`,
  sudoersCopy: "Copy rules",
  typeGroupLabels: {
    database: "Database",
    local_database: "Local database",
    document_database: "Document database",
    analytics_database: "Analytics database",
    cache: "Cache / messaging",
    search: "Search engine",
    api: "API",
    server: "Server",
  } as Record<string, string>,
  typeLabels: { http: "HTTP API", ssh: "Linux (SSH)" } as Record<string, string>,
  loginAccount: (account: string, groups: string[]) =>
    `Account ${account} (groups: ${groups.join(", ")})`,
  loginSudo: {
    passwordless: "passwordless sudo works",
    password: "sudo works (the saved password was verified)",
    needs_password:
      "sudo needs a password but the connection has none saved, so the AI cannot use sudo",
    rejected:
      "the saved password was not accepted by sudo, or the account is not in sudoers, so the AI cannot use sudo",
  } as Record<string, string>,
  loginNoLogs:
    "not in the adm / systemd-journal group, so reading system logs may need \"Allow sudo\" turned on",
  loginSeparator: "; ",
} satisfies SameShape<typeof zh.connectionMessages>;

export const tokenMessages = {
  revokedTitle: "Revoked",
  revokedHint: (count: number) =>
    `${plural(count, "token")}, no longer able to access any connection`,
  expiryLabel: "Expires",
  durationMinutes: "Minutes valid",
  // The expiry in the summary at the top of the wizard: "expires: 90 days", "expires: 60 minutes"
  expirySummary: (text: string) => `expires: ${text}`,
  expiryMinutes: (minutes: string) => `${minutes} minutes`,
  durationHint: "A whole number of minutes; 60 is one hour, 1440 is one day.",
  expiryInvalid: "Enter a whole number of minutes (ten years at most)",
  expiryItems: [
    { value: "30", title: "30 days" },
    { value: "90", title: "90 days" },
    { value: "0", title: "Never" },
    { value: "duration", title: "Custom duration" },
  ],
  expiryHint:
    "After it expires, AI is denied when using this token and a new one must be issued. A token that never expires can only be revoked by hand.",
  expired: "Expired",
  renewAction: "Renew…",
  setExpiryAction: "Set expiry…",
  renewTitle: (name: string) => `Expiry of "${name}"`,
  renewCurrent: (state: string) => `Current: ${state}`,
  permanent: "Never expires",
  renewHint:
    "Counted again from today. The token itself does not change, so the configuration in AI tools needs no change.",
  renew: "Save",
  renewing: "Saving…",
  renewed: "Expiry updated",
  expiresInMinutes: (minutes: number) => `Expires in ${minutes} min`,
  expiresInHours: (hours: number, minutes: number) =>
    minutes ? `Expires in ${hours} hr ${minutes} min` : `Expires in ${hours} hr`,
  expiresInDays: (days: number) => `Expires in ${plural(days, "day")}`,
  expiresOn: (date: string) => `Expires ${date}`,
  start: "Connect AI",
  namePlaceholder: "e.g. Cursor · daily development",
  steps: ["Choose tool", "Confirm access", "Write config"],
  toolsTitle: "AI tools",
  noScope: "No accessible connections",
  accessAction: "Connect…",
  editAction: "Edit scope…",
  renameAction: "Rename…",
  renameTitle: "Rename token",
  renameLabel: "Name",
  renameHint:
    "The name is only a label for people. Renaming does not affect AI tools already connected and does not change earlier audit records.",
  renameEmpty: "Enter a name",
  renameTooLong: (max: number) => `Name can be at most ${max} characters`,
  renamed: "Renamed",
  disableAction: "Disable",
  enableAction: "Enable",
  disabledTitle: "Disabled",
  disabledToast: (name: string) => `"${name}" disabled; this AI cannot access for now`,
  enabledToast: (name: string) => `"${name}" enabled`,
  revokeAction: "Revoke…",
  diagnoseAction: "Diagnose…",
  diagnoseTitle: (name: string) => `Setup diagnosis · ${name}`,
  diagnoseRunning: "Checking…",
  diagnoseCopy: "Copy diagnosis report",
  diagnoseHint:
    "The report contains only the token prefix, connection names, config paths and failure categories. It has no token text, passwords, SQL, command arguments or raw remote errors, so it can be sent to a colleague as is.",
  diagnoseVerdictOk: "OK",
  diagnoseVerdictProblem: "Problem found",
  diagnoseVerdictIncomplete: "Check incomplete",
  chooseHint: "First choose the AI tool that will use Warden, then create an access token for it.",
  nameLabel: "Token name",
  nameHint:
    'Filled in from the tool name; it identifies this authorization in the list. You can change it to a purpose, such as "Cursor · daily development".',
  next: "Next: confirm access",
  back: "Back",
  createContinue: "Create token and continue",
  creating: "Creating…",
  tokenReady: (name: string) => `Token "${name}" is ready`,
  later: "Connect later",
  done: "Done",
  configuredDone: "Configured",
  access: "Connect",
  accessTitle: "Connect AI tool",
  obtainTitle: "Verify to connect AI tool",
  masterPrompt: "Enter the master password again",
  legacyPrompt: "Paste the saved token",
  legacyHint:
    "Older versions stored only a digest, so the token text cannot be restored. If you did not keep it, issue a new token; the old token does not expire on its own.",
  continue: "Continue",
  invalidToken: "Enter the complete Warden token",
  storedHint:
    'The token is stored encrypted. You can copy it again later from "Connect" after verifying the master password.',
  pastedHint: "This is an old token pasted by hand. Keep its text somewhere safe.",
  scopeHint:
    "Global setup: every project of the current computer user can use it, with no per-project configuration. An existing project-level configuration of the same name may take precedence over the global one.",
  globalIntro:
    "Creating a token does not finish setup: choose an AI tool and write the current user's global MCP configuration in one click. The AI tool itself is not installed.",
  scan: "Detect again",
  scanning: "Detecting AI tools…",
  noClients:
    "No common installations found. Choose a tool to write its default user configuration, or set up by hand.",
  detected: "Installation detected",
  configOnly: "Configuration found, installation not confirmed",
  notDetected: "Not detected",
  notDetectedHint:
    "Tools that were not detected can still have the default configuration written; it works once they are installed.",
  configured: "warden configuration exists",
  configPath: "Config location",
  profileHint:
    "Only common installation and user configuration locations are checked. VS Code uses the default local user configuration; for portable builds, custom configuration directories or other tools, set up by hand. Writing a JSON configuration tidies its formatting. One most recent backup is kept per tool; backups do not keep the Warden entry or old tokens. The token is stored in the user configuration of the chosen tool.",
  install: "Set up globally",
  installing: "Writing configuration…",
  success:
    "Global configuration written. Check and enable warden in the AI tool; sessions already open may need a restart or a reconnect.",
  backup: (path: string) => `Backup of original configuration: ${path}`,
  replaceTitle: "Update existing Warden configuration",
  replaceBody: (name: string) =>
    `${name} already has an MCP configuration named warden. Update it with the current token? Other MCP servers stay unchanged, and the original file is backed up.`,
  replace: "Update configuration",
  manual: "Manual setup / view token",
  manualTitle: "Claude Code global setup command",
  scanFailed: "Detection failed. Detect again or set up by hand",
  installFailed: "Setup failed. Configurations of other tools are not affected",
  chooseClient: (name: string) => `Choose ${name}`,
  activeCount: (count: number) => `${count} active`,
  rowTooltip: (name: string, prefix: string, createdAt: string) =>
    `${name} · ${prefix}… · issued ${createdAt}`,
  scopeLabel: "Accessible connections",
  scopeTitle: (name: string) => `Edit scope of "${name}"`,
  revokeTitle: "Revoke token",
  revokeBody: (name: string) =>
    `Revoke the token "${name}"? Once revoked, this AI loses access at once.`,
  revokeConfirm: "Revoke",
  copyCommand: "Copy setup command",
  copyToken: "Copy token",
  tokenPlaceholder: "wd_…",
  diagnoseReport: {
    title: (time: string) => `Warden setup diagnosis · ${time}`,
    gatewayLine: (state: string) => `Gateway: ${state}`,
    gatewayOnline: (baseUrl: string, version: string, service: string, uptime: string) =>
      `online · ${baseUrl} · version ${version} · ${service}${uptime}`,
    gatewayUptime: (duration: string) => ` · up ${duration}`,
    gatewayOffline: "not connected",
    vaultLine: (state: string) => `Vault: ${state}`,
    vaultUnlocked: "unlocked",
    vaultLocked: "locked",
    tokenLine: (name: string, prefix: string, state: string, scope: string, usage: string) =>
      `Token: ${name} (${prefix}…) · ${state} · scope ${scope}${usage}`,
    tokenValid: "valid",
    scopeAll: "all connections",
    scopeCount: (count: number) => plural(count, "connection"),
    lastUsed: (time: string, via: string) => ` · last used ${time} (${via})`,
    neverUsed: " · no request has been received with this token yet",
    clientsHeading: "AI tool configuration:",
    clientLine: (name: string, state: string) => `  ${name}: ${state}`,
    clientUnreadable: (reason: string) => `cannot be read (${reason})`,
    clientConfigured: (path: string) => `configured · ${path}`,
    clientNotConfigured: "installed, Warden not configured",
    failuresHeading: (max: number) => `Recent failures (up to ${max}):`,
    failuresNone: "  none",
    incompleteLine: (items: string[]) => `Checks that could not be completed: ${items.join("; ")}`,
    incompleteItem: (name: string, reason: string) => `${name} (${reason})`,
    checkClients: "AI tool detection",
    checkActivity: "token activity",
    checkAudit: (status: string) => `audit (${status})`,
    categories: {
      rateLimited: "rate limit hit",
      outOfScope: "connection not in the token's scope",
      connectionMissing: "connection does not exist",
      typeMismatch: "connection type does not match the tool",
      readonlyDenied: "denied by read-only rules",
      commandDenied: "command or arguments not allowed",
      policyDenied: "denied by policy (see the Audit page for the reason)",
      unreachable: "cannot reach the target (VPN may be disconnected, or the address unreachable)",
      tooLarge: "result exceeds the size limit",
      remoteError: "target service returned an error (see the Audit page for the text)",
      unknownResult: "gateway quit midway, result unknown",
    },
    conclusionLine: (conclusion: string) => `Conclusion: ${conclusion}`,
    conclusions: {
      gatewayDown:
        "The gateway is not responding: make sure Warden is running. In background service mode, run warden-gateway status in a terminal.",
      locked: "Warden is locked and every AI request is denied: unlock it in the app.",
      revoked: "This token has been revoked. Issue a new one and set it up again.",
      disabled:
        'This token is disabled and every request is denied: choose "Enable" in the token menu to restore it.',
      expired: "This token has expired: renew it from the token menu, or issue a new one.",
      incomplete: (count: number) =>
        `Check incomplete: ${plural(count, "item")} could not be obtained, so the conclusion below is partial. Try again later.`,
      notConfigured:
        'No AI tool has Warden configured: choose "Connect…" in the token menu to write the configuration.',
      neverUsed:
        "The configuration is written but the client has not connected yet: restart the AI tool or reconnect MCP in it (in Claude Code, use /mcp).",
      unknownResults:
        "Some records have an unknown result (the gateway quit midway or lost contact): check on the Audit page whether they ran on the remote side before deciding whether to retry.",
      networkErrors:
        "Recent connection timeouts or name resolution failures: most likely the VPN is not connected, or the target address is unreachable.",
      otherErrors:
        "Recent errors returned by the target service: see the text on the Audit page. These are usually SQL or account permission problems, not setup problems.",
      denials:
        "The path works. Some recent requests were denied by policy: check the reasons, and adjust the connection permission or token scope if needed.",
      ok: "The path works: configuration written, client has connected, no recent failures.",
    },
  },
} satisfies SameShape<typeof zh.tokenMessages>;

export const guideMessages = {
  quickTitle: "Connect AI tools in one click",
  quickBody:
    "Detects Claude Code, Cursor, Codex and VS Code on this computer, issues a token and writes it to their global MCP configuration, so every project can use it. You choose separately which connections the token can access.",
  quickAction: "Connect AI…",
  toolsTitle: "Tools AI can call",
  tools: [
    ["list_connections", "List the connections this token can use (without addresses or passwords)"],
    ["mysql_query / mariadb_query", "Run a single SQL statement on MySQL / MariaDB"],
    [
      "postgres_query / sqlserver_query / sqlite_query / clickhouse_query",
      "Run a single SQL statement on the matching database",
    ],
    [
      "mongodb_command",
      "Query, aggregate, count, list collections; also insert, update and delete on read-write connections",
    ],
    ["redis_command", "Run a Redis command, written as in redis-cli"],
    [
      "http_request",
      "Send a request to an HTTP API whose auth header is saved, giving only the method and path",
    ],
    [
      "elasticsearch_request / opensearch_request",
      "Search and metadata queries; also write data on read-write connections",
    ],
    ["ssh_exec", "Run a command on a Linux server, subject to the command permission"],
  ] as [string, string][],
  manualTitle: "Manual setup",
  claudeTitle: "Claude Code",
  claudeHint:
    'Run in a terminal (replace the token with yours; "⋯ › Connect…" in the token list copies the command with the real token):',
  cliTitle: "Command line (for tools without MCP support, and scripts)",
  example:
    'Once set up, just tell the AI what you want, for example "use warden to count the rows of some table in some connection".',
  notesTitle: "Good to know",
  serviceSupport:
    "Supports MySQL, MariaDB, PostgreSQL, SQLite, MongoDB, Redis, ClickHouse, Elasticsearch, OpenSearch and Linux (SSH). New connections are read-only by default.",
  scope:
    "--scope user means it is available globally to all projects of the current user and needs configuring only once; an existing project-level configuration of the same name may take precedence over the global one.",
  resume:
    "Sessions already open may not load a newly added MCP configuration: quit, resume the session with claude --continue or claude --resume (the chat history is not lost), then check the connection with /mcp.",
  appClosed:
    "After the window is closed, Warden stays in the background and AI keeps working; after Warden quits, the gateway stops and AI loses access at once.",
  reconnect:
    'If Warden is not open when an AI tool starts, the tool cannot connect: open Warden, then type /mcp in Claude Code, select warden and choose Reconnect; other tools need one restart. If Warden is open but not yet unlocked, tools connect normally and work as soon as you unlock, with no reconnect. To skip this step, turn on "Open at login" in "Settings".',
  locked:
    "After the gateway restarts it is locked. Unlock it in the app before AI can use it.",
  isolate: (dataDir: string) =>
    `In your AI tool, consider forbidding it from running commands such as mysql and ssh directly and from reading Warden's data directory (${dataDir}), so that it reaches things only through Warden.`,
  pageDescription: "Connect AI tools to Warden: one-click setup is recommended; manual configuration also works.",
  copy: "Copy",
  tokenPlaceholder: "wd_your_token",
  // 示例里的连接名、表名是给人看的占位，换成英文；子命令（sql、postgres…）和 SQL 原样保留
  cliCommands: [
    "ls",
    'sql my-connection "select count(*) from my_table"',
    'postgres my-postgres "select 1"',
    'sqlite my-sqlite "select name from sqlite_master"',
    'redis my-connection "GET user:1"',
    'ssh my-connection "df -h"',
  ],
} satisfies SameShape<typeof zh.guideMessages>;

export const securityMessages = {
  title: "SSH server fingerprints",
  manage: "Manage…",
  row: "Recorded servers",
  count: (n: number) => (n ? plural(n, "server") : "None"),
  hint: "The fingerprint is recorded on first connection and stored encrypted; a later change blocks the connection. Trust on first use cannot rule out a man-in-the-middle at that moment, so verify the server fingerprint through a trusted channel.",
  empty: "No SSH server fingerprints recorded yet",
  loading: "Reading fingerprints…",
  failed: "Could not read. Close and try again",
  forget: "Remove trust",
  forgetHint:
    "Do this only after verifying through a trusted channel that the server really changed its key. After removal, the next connection records the server fingerprint again; this does not reconnect automatically.",
  removed: "Fingerprint trust removed; it will be recorded again on the next connection",
  back: "Back",
  busy: "Removing…",
} satisfies SameShape<typeof zh.securityMessages>;

export const unlockMessages = {
  loadFailed: "Unlocked, but the connection and token lists could not be read. Retrying…",
  remember: "Remember master password",
  rememberHint: "The master password is stored in the macOS Keychain",
  keychain: "Unlock with Keychain",
  confirming: "Waiting for macOS to confirm…",
  initialHint:
    "The master password cannot be recovered: if you forget it, the vault can never be opened. Save it to the Keychain as well, and also write it down somewhere safe.",
  initialHintWithoutKeychain:
    "The master password cannot be recovered: if you forget it, the vault can never be opened. Also write it down somewhere safe (such as a password manager).",
  manualHint: "Once unlocked, AI tools can access the authorized connections.",
  keychainRow: "Keychain",
  keychainSaved: "Master password saved",
  keychainMissing: "Not saved",
  forget: "Remove",
  forgotten: "Removed from the Keychain; still unlocked for now",
  forgetLabel: "Remove the master password from the Keychain",
} satisfies SameShape<typeof zh.unlockMessages>;

export const settingsMessages = {
  loadFailed: (reason: string) =>
    `Settings could not be read, so the options below cannot be changed for now: ${reason}`,
  reload: "Reload",
  securityTitle: "Security",
  masterChange: "Change…",
  autoLockRow: "Auto-lock",
  autoLockItems: [
    { value: "never", title: "Never" },
    { value: "sleep", title: "When Mac sleeps" },
    { value: "screen", title: "When Mac locks or sleeps" },
  ],
  securityHint:
    'Once locked, AI cannot access any connection through Warden until you unlock it in the app. Choose "Never" if AI should keep working after the screen locks.',
  securityHintWithoutAutoLock:
    "Once locked, AI cannot access any connection through Warden until you unlock it in the app.",
  auditTitle: "Audit",
  retentionRow: "Keep audit records",
  retentionItems: [
    { value: "7", title: "7 days" },
    { value: "15", title: "15 days" },
    { value: "30", title: "30 days" },
    { value: "90", title: "90 days" },
    { value: "0", title: "Forever" },
  ],
  auditHint:
    "Records older than the retention period are deleted automatically every day; shortening it cleans up once right away. The gateway log rotates automatically past 5 MB, keeping the 2 most recent files.",
  addressRow: "Gateway address",
  saved: "Settings saved",
  changeTitle: "Change master password",
  currentPassword: "Current master password",
  newPassword: "New master password",
  newPasswordPlaceholder: "At least 8 characters",
  confirmPassword: "Enter again",
  changeHint:
    "After the change, the old master password stops working at once; one saved in the Keychain is updated automatically. The master password cannot be recovered, so remember the new one well.",
  changeHintWithoutKeychain:
    "After the change, the old master password stops working at once. The master password cannot be recovered, so remember the new one well.",
  tooShort: "New master password must be at least 8 characters",
  mismatch: "The two entries of the new master password do not match",
  same: "The new master password cannot be the same as the current one",
  change: "Change",
  changing: "Changing…",
  changed: "Master password changed",
  autostartRow: "Open at login",
  autostartHint:
    "Opens Warden automatically after you log in to the computer. It opens locked, and AI gets access only after you unlock it. The gateway runs with Warden, so AI tools cannot connect while it is not open.",
  autostartOn: "Set to open at login",
  autostartOff: "Open at login turned off",
  autostartFailed:
    "Could not change the open at login setting. Try again later; see the gateway log for the reason.",
  pageDescription: "Appearance, security, audit retention and data location.",
  appearanceRow: "Appearance",
  appearanceSystem: "Automatic",
  appearanceLight: "Light",
  appearanceDark: "Dark",
  dataTitle: "Data",
  dataDirRow: "Data directory",
  logRow: "Gateway log",
  logOpen: "Open in default app",
  languageRow: "Language",
  languageSystem: "Automatic",
  languageZh: "中文",
  languageEn: "English",
} satisfies SameShape<typeof zh.settingsMessages>;

export const requestMessages = {
  offline: "Cannot reach the Warden gateway. Check that it is running and try again.",
  sessionChanged: "The session changed. Refresh to check the result before submitting again.",
  readTimeout: "Request timed out; the gateway is responding slowly. Try again later.",
  writeTimeout:
    "Request timed out; the operation may already have taken effect. Refresh to confirm the result first, and do not submit again.",
  invalidResponse: "The gateway response has an unexpected format. Try again.",
  elapsed: (seconds: number) => `Waited ${seconds} s`,
  waiting: "Waiting for the gateway to respond…",
} satisfies SameShape<typeof zh.requestMessages>;

export const activityMessages = {
  loading: "Reading usage…",
  never: "No usage yet",
  recent: (time: string, via: string) => `Last used ${time} · ${via.toUpperCase()}`,
  auditAction: "View access records…",
  refresh: "Refresh usage",
  loadFailed: "Usage cannot be updated right now; the last result is kept.",
  configured: "Configuration written",
  waiting: "Waiting for a client request",
  waitingHint:
    "Reload MCP in the AI tool, then ask it to list Warden connections; this confirms automatically whether a new request arrived.",
  received: "Client request received",
  receivedHint:
    "This means the token reached the gateway. Whether a given connection can be queried shows in the results under access records.",
  checked: (time: string) => `Last request ${time}`,
  verifyAgain: "Check request status",
  filter: (name: string) => `Showing only records of token "${name}"`,
  records: "View access records",
  grants: "Tokens",
  clearFilter: "Clear token filter",
  chooseAnother: "Choose another AI tool",
  configDetails: "Config location and notes",
} satisfies SameShape<typeof zh.activityMessages>;

export const approvalMessages = {
  preview: (length: number) =>
    `Content is truncated to a preview; the original is ${length} characters. View the full content before confirming`,
  viewFull: "View full content",
  fullLength: (length: number) => `Full content loaded, ${length} characters`,
  // 弹窗标题说的是“这一条写操作在等你批”，开关标签说的是规则，英文分成两种写法
  title: "Write needs approval",
  enable: "Require approval for writes",
  hint: "When on, operations that may write or cannot be confirmed as read-only must be approved one by one. The app must stay open and unlocked; a request not handled within 30 seconds is refused automatically. Approval cannot go beyond the existing permissions.",
  deny: "Refuse",
  allowOnce: "Allow once",
  titleQueued: (count: number) => `Write needs approval (1 of ${count})`,
  // 界面上排成“令牌名 on 连接名”
  target: "on",
  operationStatement: "Statement to run",
  operationCommand: "Command to run",
  footnote:
    'Esc refuses. Allowing applies to this one request only; Return does not approve, you must click "Allow once".',
  intent: "Intent stated by the AI (for reference only)",
  noIntent: "Not provided",
  production: "Production",
  environment: "Environment not set",
  taskHint:
    "The task id is for grouping only and does not stand for a trusted session; this approval does not carry over to the next request.",
  waiting: "Waiting for approval",
  remaining: (seconds: number) =>
    seconds > 0 ? `${seconds} s left` : "Approval expired",
} satisfies SameShape<typeof zh.approvalMessages>;

export const workflowMessages = {
  networkRefused:
    "The target refused the connection. Check that the service is running and the port is correct.",
  networkDns: "The server address could not be resolved. Check the domain, DNS or VPN.",
  networkTimeout: "Connection timed out. Check the network, VPN and the target service.",
  manualToken: "Skip detection, set up by hand",
  manualName: "Manual setup",
  manualHint:
    "Once created, the token can be copied into any tool that supports MCP; automatic detection is not required first.",
  changeTool: "Change tool",
  lockedReason:
    "The vault is locked, or the gateway has restarted. AI access has stopped; unlock again. Unsaved edits were cleared.",
  sessionReason:
    "The current admin session is no longer valid. Verify your identity again. Unsaved edits were cleared.",
  // 传进来的是环境的显示名（Production、Staging），放进句子里用小写
  guardedReadonly: (environment: string) =>
    `The ${environment.toLowerCase()} environment is set to read-only by default; widening the permission needs another confirmation.`,
  guardedWriteTitle: (environment: string) =>
    `Allow writes to the ${environment.toLowerCase()} environment?`,
  guardedWrite: (name: string, environment: string) =>
    `Connection "${name}" will allow writes to the ${environment.toLowerCase()} environment. AI may modify data or the system. Check the connection and its permission settings.`,
  typeFixed:
    "The type of a saved connection cannot be changed; add a new connection if you need another type.",
  deleted: "Connection deleted",
  revoked: "Token revoked. AI can no longer use it to access connections.",
  renewedInline: "Renew",
  onboardingRow: "Introduction",
  showOnboarding: "Show again",
  startTimeout: (port: number) =>
    `Warden timed out while starting: check whether port ${port} is in use by another program, or whether the gateway process failed to start.`,
  log: "Show log location",
} satisfies SameShape<typeof zh.workflowMessages>;

export const reviewMessages = {
  tokenLabel: "AI token",
  connectionLabel: "Connection",
  title: "Work review",
  presets: {
    today: "Today",
    yesterday: "Yesterday",
    thisWeek: "This week",
    lastWeek: "Last week",
    last7: "Last 7 days",
  },
  start: "Start date",
  end: "End date",
  datePlaceholder: "YYYY-MM-DD",
  dateError:
    "Enter valid dates (YYYY-MM-DD); the end date cannot be earlier than the start date.",
  generate: "Generate review",
  generating: "Summarizing…",
  copy: "Copy Markdown",
  allTokens: "All AI tokens",
  allConnections: "All connections",
  empty: "No AI executions in the selected range.",
  intro:
    "Counts AI executions within the selected dates (first and last day included), without client activity or admin actions. Success refers to a single operation only and does not mean the task is complete.",
  scope:
    "Based on the audit data currently retained, counting only operations within the range. Task grouping and titles come from the AI and do not mean the task is complete. Operations without a task ID are listed separately.",
  ungrouped: "Ungrouped operations",
  untitled: "Untitled task",
  created: "Generated",
  connections: "Connections",
  openTask: "View records",
  totals: (tasks: number, count: number) =>
    `${plural(tasks, "task")} · ${plural(count, "operation")}`,
  operations: (n: number) => plural(n, "operation"),
  counts: {
    success: "Succeeded",
    noMatch: "No match",
    pending: "Running",
    awaitingApproval: "Awaiting approval",
    errors: "Failed",
    denied: "Denied",
    unknown: "Result unknown",
    reads: "Read-only",
    writes: "Writes/unverified",
    approved: "Approved",
  },
} satisfies SameShape<typeof zh.reviewMessages>;

export const shellMessages = {
  appName: "Warden",
  tagline: "Local AI gateway",
  nav: {
    connections: "Connections",
    tokens: "AI Tokens",
    audit: "Audit",
    settings: "Settings",
    guide: "Setup guide",
  },
  serviceLabel: {
    app: "Runs with Warden",
    launchd: "Background service",
    manual: "Started manually",
  },
  unlockPrompt: "Enter the master password to unlock",
  setupPrompt: "First use: set a master password",
  newPasswordPlaceholder: (length: number) =>
    `Master password (at least ${length} characters)`,
  confirmPlaceholder: "Enter again",
  busy: "One moment…",
  unlock: "Unlock",
  createVault: "Create vault",
  portBusy: (port: number) =>
    `Port ${port} is already in use, so the gateway did not start. An older Warden or another gateway may still be running: quit it first, then click Retry.`,
  dataDirBusy:
    "Another gateway is already using this data directory. Quit it first, then click Retry.",
  startFailed: (reason: string) => `The gateway did not start: ${reason}`,
  startTimeout: "The gateway is taking too long to become ready. Check the gateway log, or click Retry.",
  openLogFailed: "Could not open the gateway log",
} satisfies SameShape<typeof zh.shellMessages>;

export const updateMessages = {
  lostProgress: "Progress unavailable. Hiding this window will not cancel installation.",
  hide: "Hide",
  available: (version: string) => `Version ${version} available`,
  title: (version: string) => `Update to Warden ${version}`,
  current: (version: string) => `Current version ${version}`,
  notesTitle: "Release notes",
  notesEmpty: "No release notes were written for this version.",
  restartHint:
    "Warden quits and reopens during the update: AI requests that are running are interrupted, and you need to unlock again afterwards.",
  verifyHint:
    "The download is checked against its signature first, and nothing is installed if the check fails.",
  manualHint:
    "On this system the update is installed by hand: download the new installer from the download page and install it. Your data is not affected.",
  later: "Later",
  install: "Update now",
  retry: "Try again",
  openPage: "Open download page",
  downloading: (megabytes: string, total: string | null) =>
    total ? `Downloading… ${megabytes} / ${total} MB` : `Downloading… ${megabytes} MB`,
  installing: "Installing. Warden reopens when it is done…",
  failed: {
    update_download_failed:
      "The download or the signature check did not succeed, and nothing was installed. Check the network and try again, or download it from the download page.",
    update_install_failed:
      "The installation did not succeed, and the current version is unchanged. You can download and install it from the download page.",
    other: "The update did not succeed, and the current version is unchanged.",
  } as Record<string, string>,
  autoCheckRow: "Check for updates automatically",
  autoCheckHint:
    "When on, Warden asks GitHub for the latest version number at launch and once a day after that. It only asks: no identifier is sent, and nothing is downloaded or installed automatically.",
  checkRow: "Software update",
  checkNow: "Check for updates",
  checking: "Checking…",
  upToDate: "Up to date",
  checkFailed: "Could not check; check the network and try again",
  viewUpdate: (version: string) => `Update to ${version}…`,
} satisfies SameShape<typeof zh.updateMessages>;
