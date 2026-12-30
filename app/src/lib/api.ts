// 管理接口的调用封装：JSON、会话头、错误统一成当前语言的 Error。
// 网关返回的“原因”（代码 + 参数 + 英文）也在这一层换成当前语言的文字，页面拿到的都是可以直接显示的字符串。
// 会话只放内存：App 关了就得重新输主密码，和网关"重启即锁定"的设计一致。
import { adminRequest } from "./bridge";
import { connectionMessages as cm, requestMessages as rm, uiMessages as ui } from "./messages";
import { actorName, reasonOf, reasonText, type Reason } from "./reasons";

export const SESSION_HEADER = "X-Warden-Session";
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;
/** Rust 侧转发在网关回复不是 JSON 时给的错误代号。 */
const BRIDGE_INVALID_RESPONSE = "invalid_response";
const HTTP_UNAUTHORIZED = 401;
const HTTP_LOCKED = 423;
const STATUS_TIMEOUT_MS = 4000;
const REQUEST_TIMEOUT_MS = 15000;
const TEST_TIMEOUT_MS = 90000;
const KEYCHAIN_TIMEOUT_MS = 130000;
/** 网关的错误代号：改了连接的地址又要沿用已保存的凭据，需要再验证一次主密码。 */
export const MASTER_REQUIRED_CODE = "master_required";
/** 上面那次验证没有通过（主密码不对，或错太多次被暂时锁住）。 */
export const MASTER_REJECTED_CODE = "master_rejected";

/** Long-running native operations get their own deadlines instead of disabling timeouts globally. */
function requestTimeout(path: string): number {
  if (path.endsWith("/test")) return TEST_TIMEOUT_MS;
  if (path.endsWith("/unlock-keychain")) return KEYCHAIN_TIMEOUT_MS;
  return REQUEST_TIMEOUT_MS;
}

let session: string | null = null;
let onAuthLost: (() => void) | null = null;

/** 网关重启或锁定后旧会话失效，由 App 决定切回锁屏（接口层不碰界面） */
export function setAuthLostHandler(fn: () => void) {
  onAuthLost = fn;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly kind: "http" | "network" | "timeout" | "session" = "http",
    /** 网关给的错误代号；界面要按错误种类走不同流程时用它，不解析文字。 */
    readonly code?: string,
    /** 具体原因的代码（比 code 细）；文字已经按它换成当前语言，这里留着给测试和日志用。 */
    readonly reason?: string,
  ) {
    super(message);
  }
}

/** 网关报错时的内容：error 是英文句子，reason 和 params 用来显示成当前语言。 */
interface GatewayError {
  error?: string;
  code?: string;
  reason?: string;
  params?: Record<string, unknown>;
}

export async function api<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  timeoutMs?: number,
): Promise<T> {
  const sentSession = session;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 转发通道没有“取消”，到期就不再等：迟到的结果被丢弃，界面不会一直卡在等待里。
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error("timeout"));
    }, timeoutMs ?? requestTimeout(path));
  });
  let res: { status: number; ok: boolean };
  let data: GatewayError & T;
  try {
    const response = await Promise.race([
      adminRequest<GatewayError & T>(method, path, body, session),
      deadline,
    ]);
    res = {
      status: response.status,
      ok: response.status >= HTTP_OK_MIN && response.status <= HTTP_OK_MAX,
    };
    data = response.body;
  } catch (e) {
    const kind = timedOut ? "timeout" : "network";
    console.error("[api] request_failed", { method, path, kind });
    if (timedOut)
      throw new ApiError(
        method === "GET" ? rm.readTimeout : rm.writeTimeout,
        0,
        "timeout",
      );
    if (e === BRIDGE_INVALID_RESPONSE)
      throw new ApiError(rm.invalidResponse, 0, "network");
    throw new ApiError(rm.offline, 0, "network");
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    console.warn("[api] request_rejected", { method, path, status: res.status });
    if (
      (res.status === HTTP_UNAUTHORIZED || res.status === HTTP_LOCKED) &&
      session &&
      session === sentSession
    ) {
      session = null;
      onAuthLost?.();
    }
    throw new ApiError(
      reasonText(data.reason, data.params, data.error) || `HTTP ${res.status}`,
      res.status,
      "http",
      data.code,
      data.reason,
    );
  }
  // The previous session may have completed a write while the next one was opening.
  if (sentSession && sentSession !== session && method !== "GET") {
    throw new ApiError(rm.sessionChanged, 0, "session");
  }
  return data;
}

// ---------- 数据类型（与 rust/src/server.rs 的返回一致） ----------

/** app：网关在界面程序的进程里运行（新界面）；其余三种是独立网关的运行方式。 */
export type ServiceMode = "app" | "launchd" | "manual";

/** 网关按连接的命令名单和服务器上程序的实际位置生成的 sudoers 规则；由用户自己装到服务器上。 */
export interface SudoersRules {
  rules: string;
  /** 建议保存到服务器上的文件路径 */
  file: string;
  /** 规则是否免密：连接没有保存密码时只有免密规则能用 */
  passwordless: boolean;
  /** 服务器的系统目录里没找到的程序 */
  missing: string[];
  /** 含引号等特殊写法、没法写进规则的名单条目 */
  skipped: string[];
}
export interface TestResult {
  message: string;
  /** 只有 Linux 连接的登录测试返回 */
  capabilities?: LoginCapabilities;
}
/** 登录测试探到的情况：网关只给数据，句子由界面组织（见 testSummary）。 */
export interface LoginCapabilities {
  account?: string;
  groups?: string[];
  readsSystemLogs?: boolean;
  /** 只有连接打开了“允许使用 sudo”才会探测 */
  sudo?: "passwordless" | "password" | "needs_password" | "rejected";
  sudoers?: SudoersRules;
}
interface RawTestResult {
  message: Reason;
  /** 测试之外顺带发生的事，比如首次连接时记下了服务器指纹 */
  notes?: Reason[];
  capabilities?: LoginCapabilities;
}
/** T 在网关原样返回时的形状：其中 K 这些字段是原因，页面用的时候已经换成文字。 */
type Worded<T, K extends keyof T> = Omit<T, K> & { [P in K]?: Reason | null };
/** 把结果里的一个原因字段换成当前语言的文字；没有就是 undefined。 */
function worded<T, K extends keyof T>(raw: Worded<T, K>, key: K): T {
  return { ...raw, [key]: reasonOf(raw[key]) || undefined } as unknown as T;
}
/** 把测试结果组织成一段话：结论、登录账号能做什么、顺带的提醒。 */
function testSummary(raw: RawTestResult): TestResult {
  const parts = [reasonOf(raw.message)];
  const c = raw.capabilities;
  if (c?.account) {
    const login = [cm.loginAccount(c.account, c.groups ?? [])];
    if (c.sudo) login.push(cm.loginSudo[c.sudo] ?? c.sudo);
    else if (c.readsSystemLogs === false) login.push(cm.loginNoLogs);
    parts.push(login.join(cm.loginSeparator));
  }
  for (const note of raw.notes ?? []) parts.push(reasonOf(note));
  return { message: parts.join(ui.sentenceEnd), capabilities: c };
}
interface SessionResult {
  session: string;
  /** 解锁成功，但顺带的一步没做成（比如没能存进钥匙串） */
  warning?: string;
}
export interface Status {
  auditIncomplete?: boolean;
  migrationFailed?: boolean;
  requireWriteApproval: boolean;
  /** 总开关开着，或有连接单独开了写确认：这时界面要轮询待审批的请求 */
  approvalsInUse?: boolean;
  /** AI 此刻的活动；只有已登录的会话才拿得到 */
  aiActivity?: { active: number; recent: boolean } | null;
  initialized: boolean;
  unlocked: boolean;
  loggedIn: boolean;
  dataDir: string;
  /** 网关怎么跑起来的：app 随界面在同一进程里运行；launchd 常驻后台；manual 手动 serve */
  service: ServiceMode;
  /** Optional for compatibility with gateways that predate service uptime reporting. */
  uptimeSeconds?: number;
  /** 网关版本与实现（rust）；诊断报告用 */
  version?: string;
  backend?: string;
  keychainSupported?: boolean;
  /** 以下两项旧网关不返回，缺省按支持处理；Windows 网关返回 false，界面隐藏对应入口 */
  serviceSupported?: boolean;
  autoLockSupported?: boolean;
  /** 网关程序的绝对路径，接入说明里的命令行示例用 */
  executable?: string;
  keychainSaved?: boolean;
}

/** 环境标记。准生产和生产是“受保护”的：新建时默认只读，放宽写权限要再确认一次（网关侧同样默认只读）。 */
export type Environment = "development" | "test" | "staging" | "production";
const GUARDED_ENVIRONMENTS: readonly Environment[] = ["staging", "production"];

/** 一条 SSH 连接能运行哪些命令，界面里凡是要读或改这件事的地方都用这一个形状。 */
export interface SshAccess {
  sshUnrestricted: boolean;
  extraCommands: string[];
}
/** 没有额外命令、也没有放开限制，就是只读；网关用同一条规则算 readonly。 */
export const sshReadonly = (access: SshAccess) =>
  !access.sshUnrestricted && !access.extraCommands.length;
export const sshAccessOf = (c: {
  sshUnrestricted?: boolean | null;
  extraCommands?: string[] | null;
}): SshAccess => ({
  sshUnrestricted: !!c.sshUnrestricted,
  extraCommands: c.extraCommands ?? [],
});
/**
 * 升级到“查看命令 + 额外命令”的权限模型时，旧模型里没有对应物的内容。它们已经不生效，
 * 留着是为了告诉用户改了什么，并让原来的命令名单可以一键填回“额外允许的命令”。
 */
export interface SshRetired {
  /** 原来的自定义命令名单（它当时替换了查看命令）；空数组表示原来是“全部拒绝” */
  commands?: string[];
  sudoServices?: { name: string; operations: string[] }[];
  /** 原来的“允许访问的目录”。取消它是放宽，所以带着它的连接升级后是停用的 */
  configPaths?: { path: string; access: string }[];
}
export const isGuardedEnvironment = (environment: Environment | null | undefined | "") =>
  !!environment && GUARDED_ENVIRONMENTS.includes(environment);

export type ConnectionType =
  | "mysql"
  | "mariadb"
  | "postgres"
  | "sqlserver"
  | "sqlite"
  | "mongodb"
  | "redis"
  | "clickhouse"
  | "elasticsearch"
  | "opensearch"
  | "http"
  | "ssh";

/** 连接类型及其所属类别（类别只用于界面分组） */
export interface TypeInfo {
  value: ConnectionType;
  label: string;
  category: string;
  categoryLabel: string;
  /** SSH：只读时默认放行的命令 */
  defaultCommands?: string[];
  defaultPort?: number;
  supportsJump?: boolean;
}

export interface Connection {
  id: string;
  name: string;
  /** 这条连接上的写操作要人工确认，即使设置里的总开关没开 */
  requireWriteApproval?: boolean;
  /** 自己起的分组名；列表按它分段，不影响任何权限 */
  group?: string;
  /** 管理员临时停用：AI 看不到也访问不了，配置和授权都还在 */
  disabled?: boolean;
  type: ConnectionType;
  host: string;
  port: string | number;
  username: string;
  database?: string;
  filePath?: string;
  tls?: boolean;
  authDatabase?: string;
  readonly?: boolean;
  /** 返回给 AI 的结果里，列名像 password / token 的值替换为 ******；默认开 */
  maskSecrets?: boolean;
  /** 单次查询 / 命令的超时秒数，5–600；空 = 默认 60 */
  timeoutSecs?: number | null;
  description?: string;
  environment?: Environment | null;
  /** 跳板机（SSH 连接）的 id；空 = 直连 */
  via?: string | null;
  /** SSH：命令里不能出现的路径（辅助检测） */
  deniedPaths?: string[] | null;
  /** HTTP 接口：接在地址后面的固定前缀；保存的鉴权头名称；只允许访问的路径前缀 */
  basePath?: string | null;
  authHeader?: string | null;
  httpPaths?: string[] | null;
  /**
   * SSH 能运行哪些命令：预设的查看命令始终可用；extraCommands 是在它们之上额外放行的命令
   * （按写法的前缀匹配）；sshUnrestricted 为真时不再限制。两者都没有就是只读，readonly 由网关据此算出。
   */
  extraCommands?: string[] | null;
  sshUnrestricted?: boolean | null;
  /** 允许在命令前加 sudo：只决定以谁的身份运行，不改变能运行哪些命令。 */
  allowSudo?: boolean | null;
  /** 升级时从旧的权限模型里停用的内容，只用来提示和一键恢复；见 SshRetired */
  sshRetired?: SshRetired | null;
  /** SQL 连接：语句里不能出现的表名；空 = 不限制 */
  deniedTables?: string[] | null;
  /** SQL 连接：涉及该表的语句里不能出现的列名；最外层 SELECT * 带出来的值返回打码 */
  deniedColumns?: { table: string; columns: string[] }[] | null;
  // 敏感字段接口永远不返回，只告诉有没有
  hasPassword: boolean;
  hasPrivateKey: boolean;
  hasPassphrase: boolean;
  createdAt: string;
  updatedAt?: string;
}

/** 新增/编辑连接时提交的字段；敏感字段留空表示不修改 */
export interface ConnectionInput {
  id?: string;
  requireWriteApproval?: boolean;
  group?: string;
  /** 只在网关要求确认“改地址并沿用已保存的凭据”时带上；网关验证后即丢弃，不保存。 */
  masterPassword?: string;
  name: string;
  type: ConnectionType;
  host: string;
  port: string | number;
  username: string;
  password: string;
  database?: string;
  filePath?: string;
  tls?: boolean;
  authDatabase?: string;
  readonly?: boolean;
  maskSecrets?: boolean;
  /** 表单里是文本，空串 = 用默认；网关负责转成数字并校验范围 */
  timeoutSecs?: number | string | null;
  privateKey?: string;
  /** 选的私钥文件路径；网关读内容存进保险箱 */
  privateKeyPath?: string;
  passphrase?: string;
  /** 明确要求移除的已保存凭据；留空字段只表示“不修改”，移除必须单独声明 */
  clearSecrets?: ("password" | "privateKey" | "passphrase")[];
  description?: string;
  environment?: Environment | null;
  via?: string | null;
  deniedPaths?: string[] | null;
  /** HTTP 接口：接在地址后面的固定前缀；保存的鉴权头名称；只允许访问的路径前缀 */
  basePath?: string | null;
  authHeader?: string | null;
  httpPaths?: string[] | null;
  /**
   * SSH 能运行哪些命令：预设的查看命令始终可用；extraCommands 是在它们之上额外放行的命令
   * （按写法的前缀匹配）；sshUnrestricted 为真时不再限制。两者都没有就是只读，readonly 由网关据此算出。
   */
  extraCommands?: string[] | null;
  sshUnrestricted?: boolean | null;
  /** 允许在命令前加 sudo：只决定以谁的身份运行，不改变能运行哪些命令。 */
  allowSudo?: boolean | null;
  /** 只能传 null：表示用户已经看过升级留下的提示，把它去掉。内容由网关写，界面写不进去。 */
  sshRetired?: null;
  /** SQL 连接：语句里不能出现的表名；空 = 不限制 */
  deniedTables?: string[] | null;
  /** SQL 连接：涉及该表的语句里不能出现的列名；最外层 SELECT * 带出来的值返回打码 */
  deniedColumns?: { table: string; columns: string[] }[] | null;
}

export interface SshKeyFile {
  path: string;
  name: string;
}

/** ~/.ssh/config 里的一个主机，按 ssh 的规则解析好；只有名字、地址和路径，没有任何密钥内容 */
export interface SshConfigHost {
  alias: string;
  host: string;
  port: number;
  user: string | null;
  identityFile: string | null;
  proxyJump: string | null;
}

export interface Token {
  id: string;
  name: string;
  /** 管理员临时停用：和吊销不同，可以重新启用 */
  disabled?: boolean;
  prefix: string;
  hasSecret?: boolean;
  createdAt: string;
  revoked?: boolean;
  /** 到期时间；null / 缺省表示永久有效 */
  expiresAt?: string | null;
  /** 网关按当前时间算好的是否已过期 */
  expired?: boolean;
  /** 允许访问的连接 id；null 表示全部 */
  connections?: string[] | null;
  connectionModes?: Record<string, "readonly">;
  /** 令牌自己额外禁止的表和列，按连接 id；只能在连接的限制之上再加 */
  connectionRules?: TokenRules;
}

/** 一份表和列的禁止名单：连接上存一份；令牌可以按连接 id 各存一份，叠加在连接的那份之上 */
export type AccessRules = Pick<ConnectionInput, "deniedTables" | "deniedColumns">;
/** 令牌自己的限制，按连接 id */
export type TokenRules = Record<string, AccessRules>;

/** 不加密的网关偏好：网关锁定时也要能读到（启动时清理审计、自动锁定）。 */
export type AutoLock = "never" | "sleep" | "screen";
export interface GatewaySettings {
  warning?: string;
  /** 审计保留天数；0 表示永久 */
  auditRetentionDays: number;
  autoLock: AutoLock;
  requireWriteApproval: boolean;
}

/** Detection exposes paths/status only; credentials never appear in the inventory. */
export interface AiClient {
  id: string;
  name: string;
  detected: boolean;
  evidence: "app" | "cli" | "config" | "none";
  configured: boolean;
  configPath: string;
  revision: string;
  error?: string;
}
export type SshHostKeys = Record<
  string,
  { fingerprint: string; firstSeenAt: string }
>;

export interface AiInstallResult {
  backupCleanupWarning?: string | null;
  ok: boolean;
  client: string;
  configPath: string;
  backupPath?: string | null;
  revision: string;
}

export type TokenScope = string[] | null;

/** 普通列表仅返回前缀；签发或验证主密码后可读取完整令牌 */
export interface IssuedToken extends Token {
  token: string;
}

/** pending：执行中，结果还没写回；unknown：网关中途退出，结果永远拿不到了 */
export type AuditStatus =
  | "ok"
  | "denied"
  | "error"
  | "pending"
  | "unknown"
  | "awaiting_approval";

export interface AuditItem {
  id: number;
  /** 访问发生时连接的环境标记；加这一列之前的旧记录没有 */
  environment?: string | null;
  ts: string;
  client: string;
  via: string;
  connection: string;
  /** query / command / exec 是真正的执行；list_connections、initialize 等是接入动作 */
  action?: string;
  content: string;
  status: AuditStatus;
  rows?: number | null;
  connectionActivity?: boolean;
  operation?: "read" | "write" | "activity" | null;
  rows_kind?: "returned" | "affected" | "none" | "count" | null;
  duration_ms?: number | null;
  outcome?: "no_match" | "exit_nonzero" | null;
  approvedAt?: string | null;
  message?: string | null;
  /** message 的原因代码：要按“是哪一类原因”做判断时用它，不去匹配文字。旧记录没有。 */
  reason?: string | null;
  tokenId?: string | null;
  /** AI 自述的任务：只用于审计归类，id 仅在同一令牌内有意义 */
  taskId?: string | null;
  taskTitle?: string | null;
  /** 该任务最新一条的描述（可能在别的页），组头用它；taskTitle 是这条记录当时的说法 */
  taskCurrentTitle?: string | null;
  /** 变更序号：新增或结果写回都会递增 */
  rev?: number | null;
}

/** 网关原样返回的审计记录：结果说明和事件描述各带一份代码和参数。 */
interface RawAuditItem extends AuditItem {
  /** 结果说明（message）的参数；加这一列之前的旧记录没有 */
  params?: Record<string, unknown> | null;
  /** 管理员或网关做了什么（content）的代码和参数；AI 提交的语句没有 */
  summary?: { code: string; params?: Record<string, unknown> | null } | null;
}
/**
 * 换成当前语言：结果说明、管理事件的描述、操作者的名字。AI 提交的 SQL 和命令原样保留。
 * 旧记录没有代码，显示的是写入时的文字。
 */
function auditItem(raw: RawAuditItem): AuditItem {
  const { params, summary, ...item } = raw;
  const { reason } = item;
  return {
    ...item,
    client: actorName(item.client, item.tokenId),
    content: summary ? reasonText(summary.code, summary.params, item.content) : item.content,
    message: item.message == null ? item.message : reasonText(reason, params, item.message),
  };
}

export interface ReviewCounts {
  count: number;
  success: number;
  noMatch: number;
  errors: number;
  denied: number;
  unknown: number;
  pending: number;
  awaitingApproval: number;
  approved: number;
  reads: number;
  writes: number;
}
export interface ReviewGroup extends ReviewCounts {
  tokenId: string | null;
  taskId: string | null;
  title: string | null;
  client: string;
  first: string;
  last: string;
  connections: string[];
}
export interface WorkReview {
  since: string;
  until: string;
  generatedAt: string;
  taskCount: number;
  totals: ReviewCounts;
  groups: ReviewGroup[];
}

export interface TaskSummary {
  count: number;
  first?: string | null;
  last?: string | null;
  denied: number;
  errors: number;
  unknown: number;
  pending: number;
  awaitingApproval?: number;
  title?: string | null;
}

export interface AuditPage {
  total: number;
  items: AuditItem[];
}

export interface TokenActivity {
  lastUsedAt: string;
  via: "mcp" | "http" | "cli";
}

/** 一条连接最近一次被 AI 用到（真正执行到了，不算被拒绝的）的时间，和当时用的令牌名。 */
export interface ConnectionActivity {
  lastUsedAt: string;
  client: string;
}

export interface AuditQuery {
  operation?: "read" | "write";
  /** 只隐藏成功的握手和工具列表读取，异常仍可见；在分页前筛选 */
  hideConnectionActivity?: boolean;
  actor?: "ai" | "admin" | "all";
  tokenId?: string;
  /** 与 tokenId 一起传：任务 id 由 AI 生成，跨令牌可能重复 */
  taskId?: string;
  limit: number;
  offset: number;
  client?: string;
  connection?: string;
  status?: string;
  q?: string;
  since?: string;
  until?: string;
  /** 访问发生时连接的环境标记 */
  environment?: string;
  /** 慢查询筛选：耗时不低于这个毫秒数 */
  minDurationMs?: number;
}

// ---------- 各接口 ----------

export const admin = {
  status: () =>
    api<Status>("GET", "/api/admin/status", undefined, STATUS_TIMEOUT_MS),
  async setup(password: string, remember = false) {
    const r = worded(
      await api<Worded<SessionResult, "warning">>("POST", "/api/admin/setup", {
        password,
        remember,
      }),
      "warning",
    );
    session = r.session;
    return r;
  },
  async unlock(password: string, remember = false) {
    const r = worded(
      await api<Worded<SessionResult, "warning">>("POST", "/api/admin/unlock", {
        password,
        remember,
      }),
      "warning",
    );
    session = r.session;
    return r;
  },
  async unlockKeychain() {
    const r = await api<{ session: string }>(
      "POST",
      "/api/admin/unlock-keychain",
      {},
    );
    session = r.session;
  },
  forgetKeychain: () => api("POST", "/api/admin/keychain/forget", {}),
  async lock() {
    await api("POST", "/api/admin/lock");
    session = null;
  },
  // 类型名和分类名按代码换成界面的叫法；网关给的英文是没有对应叫法时的后备。
  types: async () =>
    (await api<(TypeInfo & { group?: string })[]>("GET", "/api/admin/types")).map(
      (t): TypeInfo => ({
        ...t,
        label: cm.typeLabels[t.value] ?? t.label,
        categoryLabel: cm.typeGroupLabels[t.group ?? ""] ?? t.categoryLabel,
      }),
    ),
  connections: () => api<Connection[]>("GET", "/api/admin/connections"),
  /** 列表上的快捷修改。SSH 传的是两项访问字段，readonly 只是它们的结论，网关会核对两边一致。 */
  setConnectionPermissions: (c: Connection, next: SshAccess | { readonly: boolean }) =>
    api<Connection>(
      "POST",
      `/api/admin/connections/${encodeURIComponent(c.id)}/permissions`,
      {
        ...("extraCommands" in next
          ? {
              readonly: sshReadonly(next),
              sshUnrestricted: next.sshUnrestricted,
              extraCommands: next.extraCommands,
            }
          : next),
        expected: {
          readonly: !!c.readonly,
          sshUnrestricted: !!c.sshUnrestricted,
          extraCommands: c.extraCommands ?? [],
        },
      },
    ),
  saveConnection: (c: ConnectionInput) =>
    api<Connection>("POST", "/api/admin/connections", c),
  setConnectionEnabled: (id: string, enabled: boolean) =>
    api<Connection>("POST", `/api/admin/connections/${id}/enabled`, { enabled }),
  /** 保存列表的排列；ids 必须是全部连接的完整排列，否则网关按“列表已变化”拒绝 */
  reorderConnections: (ids: string[]) =>
    api("POST", "/api/admin/connections/order", { ids }),
  deleteConnection: (id: string) =>
    api("DELETE", `/api/admin/connections/${id}`),
  testConnection: async (id: string) =>
    testSummary(await api<RawTestResult>("POST", `/api/admin/connections/${id}/test`)),
  /** ~/.ssh 里已有的私钥文件 */
  sshHostKeys: () => api<SshHostKeys>("GET", "/api/admin/ssh-hostkeys"),
  forgetSshHost: (identity: string, fingerprint: string, password: string) =>
    api("POST", "/api/admin/ssh-hostkeys/forget", {
      identity,
      fingerprint,
      password,
    }),
  sshKeys: () => api<SshKeyFile[]>("GET", "/api/admin/ssh-keys"),
  sshConfig: () => api<SshConfigHost[]>("GET", "/api/admin/ssh-config"),
  /** 查看已保存的密码：要再输一次主密码；网关会记审计 */
  revealSecrets: (id: string, password: string) =>
    api<{ password: string; privateKey: string; passphrase: string }>(
      "POST",
      `/api/admin/connections/${id}/reveal`,
      { password },
    ),
  /** 按表单内容测试，保存前就能测 */
  testConnectionDraft: async (c: ConnectionInput) =>
    testSummary(await api<RawTestResult>("POST", "/api/admin/connections/test", c)),
  aiClients: async () =>
    (await api<Worded<AiClient, "error">[]>("GET", "/api/admin/ai-clients")).map(
      (client): AiClient => ({ ...client, error: reasonOf(client.error) || undefined }),
    ),
  installAiClient: async (client: AiClient, token: IssuedToken, replace: boolean) =>
    worded(
      await api<Worded<AiInstallResult, "backupCleanupWarning">>(
        "POST",
        `/api/admin/ai-clients/${client.id}/install`,
        {
          tokenId: token.id,
          token: token.hasSecret ? undefined : token.token,
          revision: client.revision,
          replace,
        },
      ),
      "backupCleanupWarning",
    ),
  tokenActivity: () =>
    api<Record<string, TokenActivity>>("GET", "/api/admin/token-activity"),
  connectionActivity: () =>
    api<Record<string, ConnectionActivity>>("GET", "/api/admin/connection-activity"),
  tokens: () => api<Token[]>("GET", "/api/admin/tokens"),
  /** expiresInDays 为 null 表示永久有效 */
  createToken: (
    name: string,
    connections: TokenScope,
    expiresInDays: number | null = null,
    connectionModes: Record<string, "readonly"> = {},
    expiresAt?: string,
    connectionRules: TokenRules = {},
  ) =>
    api<IssuedToken>("POST", "/api/admin/tokens", {
      name,
      connections,
      expiresInDays,
      connectionModes,
      connectionRules,
      expiresAt,
    }),
  /** 续期 / 修改有效期：从现在起算；null 为永久。令牌原文不变 */
  renewToken: (id: string, expiresInDays: number | null, expiresAt?: string) =>
    api<{ ok: boolean; expiresAt: string | null }>(
      "POST",
      `/api/admin/tokens/${id}/expiry`,
      { expiresInDays, expiresAt },
    ),
  approvalDetail: (id: string) =>
    api<ApprovalRequest>(
      "GET",
      `/api/admin/approvals/${encodeURIComponent(id)}`,
    ),
  approvals: () => api<ApprovalRequest[]>("GET", "/api/admin/approvals"),
  decideApproval: (id: string, allow: boolean) =>
    api("POST", `/api/admin/approvals/${encodeURIComponent(id)}`, { allow }),
  settings: async () =>
    worded(await api<Worded<GatewaySettings, "warning">>("GET", "/api/admin/settings"), "warning"),
  saveSettings: async (patch: Partial<GatewaySettings>) =>
    worded(
      await api<Worded<GatewaySettings, "warning">>("POST", "/api/admin/settings", patch),
      "warning",
    ),
  /** 修改主密码；已存入钥匙串的由网关同步更新，失败时返回 warning */
  changeMasterPassword: async (password: string, newPassword: string) =>
    worded(
      await api<Worded<{ ok: boolean; warning?: string }, "warning">>(
        "POST",
        "/api/admin/master-password",
        { password, newPassword },
      ),
      "warning",
    ),
  setTokenScope: (
    id: string,
    connections: TokenScope,
    connectionModes: Record<string, "readonly"> = {},
    connectionRules: TokenRules = {},
  ) =>
    api("POST", `/api/admin/tokens/${id}/scope`, {
      connections,
      connectionModes,
      connectionRules,
    }),
  revealToken: (id: string, password: string) =>
    api<{ token: string }>("POST", `/api/admin/tokens/${id}/reveal`, {
      password,
    }),
  revokeToken: (id: string) => api("POST", `/api/admin/tokens/${id}/revoke`),
  setTokenEnabled: (id: string, enabled: boolean) =>
    api<Token>("POST", `/api/admin/tokens/${id}/enabled`, { enabled }),
  renameToken: (id: string, name: string) =>
    api<Token>("POST", `/api/admin/tokens/${id}/name`, { name }),
  /** 停掉 launchd 后台服务（网关自己 bootout 自己） */
  /** 切换运行模式：装成后台服务 / 卸掉回到 App 绑定；两者都会换网关进程 */
  /** latest 是变更序号而不是记录 id：未完成的记录之后被拒绝也算新的未读 */
  auditDenials: (after: number) =>
    api<{ latest: number; count: number }>(
      "GET",
      `/api/admin/audit-denials?after=${after}`,
    ),
  async audit(q: AuditQuery) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q))
      if (v !== undefined && v !== "") params.set(k, String(v));
    const page = await api<{ total: number; items: RawAuditItem[] }>(
      "GET",
      `/api/admin/audit?${params}`,
    );
    return { total: page.total, items: page.items.map(auditItem) } satisfies AuditPage;
  },
  async workReview(q: {
    since: string;
    until: string;
    tokenId?: string;
    connection?: string;
  }) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v) params.set(k, v);
    const review = await api<WorkReview>("GET", `/api/admin/audit-review?${params}`);
    return {
      ...review,
      groups: review.groups.map((g) => ({ ...g, client: actorName(g.client, g.tokenId) })),
    } satisfies WorkReview;
  },
  /** 整个任务的汇总（页面只看得到 50 条，任务可能跨页） */
  auditTask: (tokenId: string, taskId: string) =>
    api<TaskSummary>(
      "GET",
      `/api/admin/audit-task?tokenId=${encodeURIComponent(tokenId)}&taskId=${encodeURIComponent(taskId)}`,
    ),
  /** 网关把当前筛选结果写到用户选的路径（.csv 或 .json） */
  auditExport(path: string, q: Omit<AuditQuery, "limit" | "offset">) {
    const body: Record<string, string> = { path };
    for (const [k, v] of Object.entries(q))
      if (v !== undefined && v !== "") body[k] = String(v);
    return api<{ count: number; path: string }>(
      "POST",
      "/api/admin/audit/export",
      body,
    );
  },
};

export interface ApprovalRequest {
  contentLength?: number;
  contentTruncated?: boolean;
  id: string;
  token: string;
  connection: string;
  kind: string;
  environment?: string;
  content: string;
  intent?: string;
  taskId?: string;
  via: string;
  expiresAt: string;
}
