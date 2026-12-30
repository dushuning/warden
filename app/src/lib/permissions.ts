// 令牌最终能做什么 = 连接自身的权限 × 令牌对该连接的收紧。两处弹窗和列表都要说同一句话，所以放一处。
import { isGuardedEnvironment, type AccessRules, type Connection, type Token } from "./api";
import { uiMessages as ui } from "./messages";
import { deniedColumnCount, hasAccessRules } from "./sqlRules";

export type AccessLevel = "readonly" | "writable" | "sshExtra" | "sshUnrestricted";

/** 令牌现在还能不能用：没吊销、没停用、没过期。到期时间也在这里再比一次，网关算好的 expired 可能是几分钟前的 */
export const tokenUsable = (t: Token, now = Date.now()) =>
  !t.revoked && !t.disabled && !t.expired && !(t.expiresAt && Date.parse(t.expiresAt) <= now);

export interface TokenAccess {
  token: Token;
  /** 令牌的范围是“全部连接”，不是单独勾选了这一条 */
  viaAllConnections: boolean;
  /** 令牌把这条连接收紧成了只读 */
  narrowed: boolean;
  /** 令牌在这条连接上另有自己的表和列限制 */
  restricted: boolean;
}

/** 哪些还能用的令牌可以访问这条连接；连接页用它回答“这条连接交给了谁” */
export const tokensWithAccess = (c: Connection, tokens: Token[]): TokenAccess[] =>
  tokens
    .filter((t) => tokenUsable(t) && (t.connections == null || t.connections.includes(c.id)))
    .map((token) => ({
      token,
      viaAllConnections: token.connections == null,
      narrowed: token.connectionModes?.[c.id] === "readonly",
      restricted: hasAccessRules(token.connectionRules?.[c.id]),
    }));

/** 一条连接在某个令牌下的实际访问级别；mode 是令牌对它的收紧（只能收紧为只读） */
export function effectiveAccess(c: Connection, mode?: "readonly"): AccessLevel {
  if (c.readonly || mode === "readonly") return "readonly";
  if (c.type !== "ssh") return "writable";
  return c.sshUnrestricted ? "sshUnrestricted" : "sshExtra";
}

/** 级别的名称。“只读外加 N 条命令”要带上条数，所以是函数而不是一张表 */
export const accessLabel = (level: AccessLevel, c: Connection): string =>
  level === "readonly"
    ? ui.accessReadonly
    : level === "writable"
      ? ui.accessWritable
      : level === "sshUnrestricted"
        ? ui.accessSshUnrestricted
        : ui.accessSshExtra(c.extraCommands?.length ?? 0);

/** 会写或不受限的级别，摘要里用警示色 */
export const isWideAccess = (level: AccessLevel) =>
  level === "writable" || level === "sshUnrestricted";

export interface AccessLine {
  connection: Connection;
  level: AccessLevel;
  /** 生产环境单独标出来，摘要里最该被看见 */
  production: boolean;
  /** 令牌在连接的限制之上另加的名单；连接类型不支持时即使存着也不算 */
  tokenRules?: AccessRules;
}

/** 按令牌范围（null = 全部）和收紧，给出每条可访问连接的最终级别；生产库排前面 */
export function accessLines(
  scope: Pick<Token, "connections" | "connectionModes" | "connectionRules">,
  all: Connection[],
): AccessLine[] {
  const allowed =
    scope.connections == null
      ? all
      : all.filter((c) => scope.connections!.includes(c.id));
  return allowed
    .map((c) => ({
      connection: c,
      level: effectiveAccess(c, scope.connectionModes?.[c.id]),
      production: isGuardedEnvironment(c.environment),
      tokenRules: scope.connectionRules?.[c.id],
    }))
    .sort(
      (a, b) =>
        Number(b.production) - Number(a.production) ||
        Number(isWideAccess(b.level)) - Number(isWideAccess(a.level)),
    );
}

/** 一行一条：「生产订单库（生产）：只读」；能用 sudo 和表列限制附在句尾 */
export function accessLineText(line: AccessLine): string {
  // 受保护环境（生产、准生产）在名字后标出来；名字本身已经带了同样的后缀就不重复
  const suffix =
    line.connection.environment === "staging" ? ui.stagingSuffix : ui.productionSuffix;
  const base = `${line.connection.name}${line.production && !line.connection.name.endsWith(suffix) ? suffix : ""}${ui.colon}${accessLabel(line.level, line.connection)}`;
  // sudo 不改变能跑哪些命令，只是可以用 root 身份跑；签发令牌时必须看得见
  const sudo = line.connection.allowSudo ? ui.accessSudoRoot : "";
  // 表和列限制会让一部分查询被拒或返回打码，签发令牌时应当看得见
  const deniedTables = line.connection.deniedTables?.length ?? 0;
  const deniedColumns = deniedColumnCount(line.connection.deniedColumns);
  const denied =
    deniedTables || deniedColumns ? ui.accessDenied(deniedTables, deniedColumns) : "";
  // 令牌自己加的单独说：两边各禁了什么，要在这一行里分得清
  const tokenTables = line.tokenRules?.deniedTables?.length ?? 0;
  const tokenColumns = deniedColumnCount(line.tokenRules?.deniedColumns);
  const deniedByToken =
    tokenTables || tokenColumns ? ui.accessDeniedByToken(tokenTables, tokenColumns) : "";
  return base + sudo + denied + deniedByToken;
}
