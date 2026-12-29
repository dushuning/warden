// 连接页各文件共用的常量和纯函数：默认值、表单与连接的互转、权限和地址的显示文字。
import {
  type Connection,
  type ConnectionInput,
  type ConnectionType,
  type Environment,
  type TypeInfo,
} from "../../lib/api";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { HOME_LABEL } from "../../lib/platform";
import { connections } from "../../lib/store";
import { type TagTone } from "../../ui/Tag";

export const SUDOERS_NOTE = "text-xs leading-5 text-muted-foreground";

// 端口留空时按类型补默认值，和网页版行为一致
export const DEFAULT_PORT: Record<ConnectionType, number> = {
  mysql: 3306,
  mariadb: 3306,
  postgres: 5432,
  sqlserver: 1433,
  sqlite: 0,
  mongodb: 27017,
  redis: 6379,
  clickhouse: 8123,
  elasticsearch: 9200,
  opensearch: 9200,
  // 开着 TLS 时的默认端口；不开 TLS 是 80，由表单按开关决定
  http: 443,
  ssh: 22,
};
/** HTTP 接口不开 TLS 时的默认端口 */
export const HTTP_PLAIN_PORT = 80;
/** 通用 HTTP 接口这一种类型：表单的地址、鉴权和权限都和数据库不一样 */
export const HTTP_API: ConnectionType = "http";

export const emptyForm = (): ConnectionInput => ({
  type: "mysql",
  name: "",
  host: "",
  port: "",
  username: "",
  password: "",
  readonly: true,
  maskSecrets: true,
  privateKeyPath: "",
  deniedTables: [],
  deniedColumns: [],
});

// 有「默认数据库」的类型及其占位；Redis 是数据库编号，单独处理
export const DATABASE_PLACEHOLDER: Partial<Record<ConnectionType, string>> = {
  mysql: m.optional,
  mariadb: m.optional,
  postgres: "postgres",
  sqlserver: "master",
  mongodb: "test",
  clickhouse: "default",
};
export const USERNAME_REQUIRED: ConnectionType[] = [
  "mysql",
  "mariadb",
  "postgres",
  "sqlserver",
  "ssh",
];
// 走 HTTP 的类型，主机容易被填成 URL
export const HTTP_TYPES: ConnectionType[] = [
  "http",
  "clickhouse",
  "elasticsearch",
  "opensearch",
];

// 权限用标签表达，成功／失败颜色只用于实际测试结果。
/**
 * 只读用中性灰（默认、安全）；能写的用提醒色：数据库读写、SSH 只读外加几条命令（里面可能有重启服务这类写操作）；
 * 红色只留给管不住的两种：SSH 不限制命令，或者以 root 身份运行（sudo）。
 */
export const permissionTone = (c: Connection): TagTone =>
  c.allowSudo || (c.type === "ssh" && !c.readonly && c.sshUnrestricted)
    ? "danger"
    : c.readonly ? "neutral" : "warning";
// sudo 让同样的命令以 root 身份运行，列表上要看得出来
export const permissionLabel = (c: Connection): string =>
  permissionModeLabel(c) + (c.allowSudo ? m.sudoBadge : "");
export const permissionModeLabel = (c: Connection): string =>
  c.readonly
    ? m.readonly
    : c.type !== "ssh"
      ? m.readwrite
      : c.sshUnrestricted
        ? m.sshUnrestrictedShort
        : m.sshExtraShort(c.extraCommands?.length ?? 0);

export const PORT_MIN = 1;
export const PORT_MAX = 65535;
export type FormErrors = Partial<
  Record<"name" | "host" | "port" | "username" | "privateKey", string>
>;
// 弹窗底栏两行大约能放下的字数；更长才提供展开
export const TEST_RESULT_PREVIEW_CHARS = 70;
export type SshAuth = "password" | "key";
/** 就地新建跳板机时，被打断的那份连接草稿：表单字段之外的界面状态也要一起存 */
export interface DraftSnapshot {
  form: ConnectionInput;
  type: ConnectionType;
  unrestricted: boolean;
  retiredAcknowledged: boolean;
  auth: SshAuth;
  clearPassword: boolean;
  editing: Connection | null;
  advanced: boolean;
  extraDraft: string | null;
  deniedPathsDraft: string | null;
  deniedTablesDraft: string | null;
  deniedColumnsDraft: string | null;
  showAccessRules: boolean;
  attempted: boolean;
  revealed: boolean;
  initialDraft: string;
}

export const OTHER_KEY_FILE = "__other__";
export const SSH_DIR_HINT = `${HOME_LABEL}.ssh`;
export const fileName = (p: string) => p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);

/** 已保存的连接转成表单：敏感字段永远不回填，留空就是不改 */
export const toForm = (c: Connection): ConnectionInput => ({
  id: c.id,
  type: c.type,
  name: c.name,
  host: c.host,
  port: String(c.port),
  username: c.username,
  password: "",
  database: c.database ?? "",
  filePath: c.filePath ?? "",
  tls: c.tls ?? false,
  authDatabase: c.authDatabase ?? "",
  readonly: c.readonly ?? false,
  maskSecrets: c.maskSecrets ?? true,
  requireWriteApproval: c.requireWriteApproval ?? false,
  group: c.group ?? "",
  timeoutSecs: c.timeoutSecs ?? "",
  privateKey: "",
  privateKeyPath: "",
  passphrase: "",
  description: c.description ?? "",
  environment: c.environment ?? null,
  via: c.via ?? null,
  deniedPaths: c.deniedPaths ?? [],
  basePath: c.basePath ?? "",
  authHeader: c.authHeader ?? "",
  httpPaths: c.httpPaths ?? [],
  allowSudo: c.allowSudo ?? false,
  extraCommands: c.extraCommands ?? [],
  sshUnrestricted: c.sshUnrestricted ?? false,
  deniedTables: c.deniedTables ?? [],
  deniedColumns: c.deniedColumns ?? [],
});

export const FLAT_LIST_LIMIT = 8;
/** 环境筛选里“未标记”那一项的取值；下拉框用 null 表示没选，所以要一个不会和环境名撞上的值 */
export const UNMARKED_ENVIRONMENT = "__unmarked__";
// 新增连接时默认用上次新增的类型：连续加几台服务器时不用每次从 MySQL 切过来
export const LAST_TYPE_KEY = "connections:last-type";
export const FALLBACK_TYPE: ConnectionType = "mysql";
// 跳板机下拉里的“新建”项，不是一条真实的连接
export const NEW_JUMP = "__new_jump__";

/** 环境标记给人看的名字（生产、准生产…），确认框和提示里用。 */
export const environmentTitle = (environment: Environment | null | undefined) =>
  ui.environmentItems.find((item) => item.value === environment)?.title ?? "";

// 与网关的跳板层数上限一致；这里只用来防止数据异常时绕圈
const MAX_JUMP_DEPTH = 3;
/**
 * 让 AI 访问不了这条连接的那一条：它自己被停用，或者它经过的某台跳板机被停用。
 * 与网关的判断一致——停用跳板机会连带挡住它后面的连接。
 */
export function disabledHop(c: Connection): Connection | undefined {
  let current: Connection | undefined = c;
  for (let depth = 0; current && depth <= MAX_JUMP_DEPTH; depth++) {
    if (current.disabled) return current;
    const via: string | null | undefined = current.via;
    current = via ? connections().find((item) => item.id === via) : undefined;
  }
  return undefined;
}

export const jumpName = (via: string | null | undefined) =>
  via ? connections().find((c) => c.id === via)?.name : null;

/**
 * 一条连接是否匹配搜索词（已转小写）。类型和环境也算：输入“mysql”“ssh”“生产”就能筛出来，
 * 不必为它们各放一个下拉。连接页的搜索和令牌授权范围里的搜索共用这一条规则。
 */
export const matchesConnection = (c: Connection, needle: string, typeList: TypeInfo[]) =>
  !needle ||
  [
    c.name,
    address(c),
    c.description ?? "",
    c.type,
    typeList.find((t) => t.value === c.type)?.label ?? "",
    environmentTitle(c.environment),
  ].some((v) => v.toLocaleLowerCase().includes(needle));

export const address = (c: Connection) => {
  if (c.type === "sqlite") return c.filePath ?? "";
  const user = c.username ? `${c.username}@` : "";
  const db =
    c.type === "redis"
      ? Number(c.database || 0)
        ? ` / db${c.database}`
        : ""
      : c.database
        ? ` / ${c.database}`
        : "";
  const base = `${user}${c.host}:${c.port}${db}`;
  const jump = jumpName(c.via);
  return jump ? m.viaJump(base, jump) : base;
};

