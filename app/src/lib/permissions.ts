// 令牌最终能做什么 = 连接自身的权限 × 令牌对该连接的收紧。两处弹窗和列表都要说同一句话，所以放一处。
import { isGuardedEnvironment, type Connection, type Token } from "./api";
import { uiMessages as ui } from "./messages";
import { deniedColumnCount } from "./sqlRules";

export type AccessLevel =
  | "readonly"
  | "writable"
  | "sshView"
  | "sshAllowlist"
  | "sshNarrowed"
  | "sshNone"
  | "sshUnrestricted";

/** 令牌现在还能不能用：没吊销、没停用、没过期。到期时间也在这里再比一次，网关算好的 expired 可能是几分钟前的 */
export const tokenUsable = (t: Token, now = Date.now()) =>
  !t.revoked && !t.disabled && !t.expired && !(t.expiresAt && Date.parse(t.expiresAt) <= now);

export interface TokenAccess {
  token: Token;
  /** 令牌的范围是“全部连接”，不是单独勾选了这一条 */
  viaAllConnections: boolean;
  /** 令牌把这条连接收紧成了只读 */
  narrowed: boolean;
}

/** 哪些还能用的令牌可以访问这条连接；连接页用它回答“这条连接交给了谁” */
export const tokensWithAccess = (c: Connection, tokens: Token[]): TokenAccess[] =>
  tokens
    .filter((t) => tokenUsable(t) && (t.connections == null || t.connections.includes(c.id)))
    .map((token) => ({
      token,
      viaAllConnections: token.connections == null,
      narrowed: token.connectionModes?.[c.id] === "readonly",
    }));

/** 一条连接在某个令牌下的实际访问级别；mode 是令牌对它的收紧（只能收紧为只读） */
export function effectiveAccess(c: Connection, mode?: "readonly"): AccessLevel {
  if (c.type !== "ssh")
    return c.readonly || mode === "readonly" ? "readonly" : "writable";
  // 自定义模式但名单为空：网关按原名单校验，一条普通命令都放不过去。
  // 令牌再收紧为只读也一样——收紧是在原名单之上叠加，不会把空名单变成默认查看命令
  if (c.sshPolicy === "allowlist" && !c.commandAllowlist?.length)
    return "sshNone";
  const customList = c.sshPolicy === "allowlist";
  // 网关对收紧的 SSH 连接同时校验原名单和默认查看规则，所以是交集
  if (mode === "readonly") return customList ? "sshNarrowed" : "sshView";
  if (c.readonly) return customList ? "sshAllowlist" : "sshView";
  return customList ? "sshAllowlist" : "sshUnrestricted";
}

/** 这个级别下 sudo 是否只剩查看类操作（连接仅查看，或被令牌收紧为只读） */
const sudoViewOnly = (c: Connection, mode?: "readonly") =>
  mode === "readonly" || !!c.readonly;

export const ACCESS_LABEL: Record<AccessLevel, string> = {
  readonly: ui.accessReadonly,
  writable: ui.accessWritable,
  sshView: ui.accessSshView,
  sshAllowlist: ui.accessSshAllowlist,
  sshNarrowed: ui.accessSshNarrowed,
  sshNone: ui.accessSshNone,
  sshUnrestricted: ui.accessSshUnrestricted,
};

/** 会写或不受限的级别，摘要里用警示色 */
export const isWideAccess = (level: AccessLevel) =>
  level === "writable" || level === "sshUnrestricted";

/** 两条命令前缀兼容：一条是另一条按词的前缀（"git" 与 "git status"、"ls" 与 "ls -la"） */
const compatible = (a: string, b: string) =>
  a === b || b.startsWith(`${a} `) || a.startsWith(`${b} `);

/** 交集是否确定为空：名单里没有一条与默认查看命令前缀兼容。非空时具体几条能用还取决于
 * 默认查看模式的参数规则（如 git branch -D 会被拒），前端算不准，只给"有 / 无"。拿不到默认名单返回 null */
export function narrowedHasCandidates(
  c: Connection,
  defaults: string[],
): boolean | null {
  if (!defaults.length) return null;
  return (c.commandAllowlist ?? []).some((entry) =>
    defaults.some((d) => compatible(entry, d)),
  );
}

export interface AccessLine {
  connection: Connection;
  level: AccessLevel;
  /** 生产环境单独标出来，摘要里最该被看见 */
  production: boolean;
  /** 交集模式下名单里是否还有候选命令；false 表示这个令牌在该连接上什么都执行不了 */
  hasCandidates: boolean | null;
  /** sudo 在这个令牌下是否只剩查看类操作 */
  sudoViewOnly: boolean;
}

/** 按令牌范围（null = 全部）和收紧，给出每条可访问连接的最终级别；生产库排前面 */
export function accessLines(
  scope: Pick<Token, "connections" | "connectionModes">,
  all: Connection[],
  sshDefaults: string[] = [],
): AccessLine[] {
  const allowed =
    scope.connections == null
      ? all
      : all.filter((c) => scope.connections!.includes(c.id));
  return allowed
    .map((c) => {
      const level = effectiveAccess(c, scope.connectionModes?.[c.id]);
      return {
        connection: c,
        level,
        production: isGuardedEnvironment(c.environment),
        sudoViewOnly: sudoViewOnly(c, scope.connectionModes?.[c.id]),
        hasCandidates:
          level === "sshNarrowed"
            ? narrowedHasCandidates(c, sshDefaults)
            : null,
      };
    })
    .sort(
      (a, b) =>
        Number(b.production) - Number(a.production) ||
        Number(isWideAccess(b.level)) - Number(isWideAccess(a.level)),
    );
}

/** 一行一条：「生产订单库（生产）：只读」；交集模式说明还受参数规则约束，确定为空时直接点明；有 sudo 授权时附在句尾 */
export function accessLineText(line: AccessLine): string {
  // 受保护环境（生产、准生产）在名字后标出来；名字本身已经带了同样的后缀就不重复
  const suffix =
    line.connection.environment === "staging" ? ui.stagingSuffix : ui.productionSuffix;
  const base = `${line.connection.name}${line.production && !line.connection.name.endsWith(suffix) ? suffix : ""}${ui.colon}${ACCESS_LABEL[line.level]}`;
  // sudo 授权在命令模式之外额外放行，签发令牌时必须看得见；只读时只剩查看类操作，要按实际生效的说
  const VIEW_OPS = ["status", "is-active", "is-enabled", "show"];
  const services = line.connection.sudoServices ?? [];
  const usable = line.sudoViewOnly
    ? services.filter((s) => s.operations.some((op) => VIEW_OPS.includes(op)))
    : services;
  // 新的 sudo 开关：能跑的命令不变，只是可以用 root 身份跑；旧的服务授权此时不再起作用
  const sudo = line.connection.allowSudo
    ? ui.accessSudoRoot
    : usable.length
    ? line.sudoViewOnly
      ? ui.accessSudoView(usable.length)
      : ui.accessSudo(usable.length)
    : "";
  const paths = line.connection.configPaths?.length
    ? ui.accessPaths(line.connection.configPaths.length)
    : "";
  // 表和列限制会让一部分查询被拒或返回打码，签发令牌时应当看得见
  const deniedTables = line.connection.deniedTables?.length ?? 0;
  const deniedColumns = deniedColumnCount(line.connection.deniedColumns);
  const denied =
    deniedTables || deniedColumns ? ui.accessDenied(deniedTables, deniedColumns) : "";
  const extras = sudo + paths + denied;
  if (line.level !== "sshNarrowed") return base + extras;
  return `${base}${line.hasCandidates === false ? ui.accessNoCommands : ui.accessNarrowedNote}${extras}`;
}
