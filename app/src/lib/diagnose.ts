// 接入诊断：把"配置写了没、客户端来过没、为什么失败"拼成一段人能看懂、能直接发给别人的文字。
// 全部用现有接口在 App 侧拼装。远端驱动的错误原文可能带 SQL 片段或业务数据，拒绝原因会把被拒的
// 参数原样写进去（"不允许 ss 带 --password=…"），所以失败一律只放固定分类，原文留在审计页。
import { admin, type AiClient, type AuditItem, type Status, type Token, type TokenActivity } from "./api";
import { formatTime, formatUptime } from "./format";
import { auditMessages as am, shellMessages as sm, tokenMessages as tm } from "./messages";

const m = tm.diagnoseReport;

const RECENT_FAILURES = 5;
// 直接用侧栏的那份：自己列一份时漏了 app，现在网关都随界面运行，报告里会露出英文的 app
const SERVICE_LABEL: Record<string, string> = sm.serviceLabel;
const STATUS_LABEL: Record<string, string> = { denied: am.resultLabels.denied, error: am.resultLabels.error, unknown: am.resultLabels.unknown, pending: am.resultLabels.pending };
// Warden 自己在错误里追加的提示片段，据此分类而不是照抄驱动原文
const NETWORK_HINT = /请确认 VPN 已连接/;
const SIZE_HINT = /结果超过 16 MB/;

export type DiagnosisVerdict = "ok" | "problem" | "incomplete";

export interface Diagnosis {
  lines: string[];
  verdict: DiagnosisVerdict;
  /** 最关键的一条结论，界面上单独加粗 */
  conclusion: string;
  report: string;
}

/** 隐去用户名目录，报告发给别人时少泄露一点本机信息 */
const tidyPath = (path: string) => path.replace(/^\/Users\/[^/]+/, "~");

// 拒绝原因按 Warden 自己的措辞分类；分类词里没有任何来自请求的内容
const DENIAL_CATEGORIES: [RegExp, string][] = [
  [/每分钟最多|请求执行中/, m.categories.rateLimited],
  [/令牌无权访问/, m.categories.outOfScope],
  [/没有名为/, m.categories.connectionMissing],
  [/类型不匹配/, m.categories.typeMismatch],
  [/只读连接|只读事务/, m.categories.readonlyDenied],
  [/允许名单|默认查看模式|受限命令/, m.categories.commandDenied],
];
/** 失败记录只保留分类，原文留在审计页 */
function describeFailure(a: AuditItem): string {
  const when = formatTime(a.ts).slice(5, 16);
  const where = a.connection || "-";
  const message = a.message ?? "";
  const category =
    a.status === "error"
      ? NETWORK_HINT.test(message) ? m.categories.unreachable : SIZE_HINT.test(message) ? m.categories.tooLarge : m.categories.remoteError
      : a.status === "denied"
        ? (DENIAL_CATEGORIES.find(([pattern]) => pattern.test(message))?.[1] ?? m.categories.policyDenied)
        : m.categories.unknownResult;
  return `  ${when} ${STATUS_LABEL[a.status] ?? a.status} ${where} · ${category}`;
}

export async function diagnose(token: Token, status: Status | null, baseUrl: string): Promise<Diagnosis> {
  // 某项检查拿不到数据时记下来，结论要说"检查未完成"，不能装作一切正常
  const incomplete: string[] = [];
  const guard = <T,>(name: string, promise: Promise<T>, fallback: T) => promise.catch((e: Error) => { incomplete.push(m.incompleteItem(name, e.message)); return fallback; });
  const [clients, activity, failures] = await Promise.all([
    guard(m.checkClients, admin.aiClients(), [] as AiClient[]),
    guard(m.checkActivity, admin.tokenActivity(), {} as Record<string, TokenActivity>),
    Promise.all((["denied", "error", "unknown"] as const).map((s) => guard(m.checkAudit(STATUS_LABEL[s]), admin.audit({ limit: RECENT_FAILURES, offset: 0, tokenId: token.id, status: s }).then((p) => p.items ?? []), [] as AuditItem[]))),
  ]);
  const recent = failures.flat().sort((a, b) => b.id - a.id).slice(0, RECENT_FAILURES);
  const used = activity[token.id];
  const expired = !!token.expired || (!!token.expiresAt && Date.parse(token.expiresAt) <= Date.now());
  const scopeText = token.connections == null ? m.scopeAll : m.scopeCount(token.connections.length);
  const configured = clients.filter((c) => c.configured);
  const lines = [
    m.gatewayLine(status ? m.gatewayOnline(baseUrl, status.version ?? "?", SERVICE_LABEL[status.service] ?? status.service, formatUptime(status.uptimeSeconds) ? m.gatewayUptime(formatUptime(status.uptimeSeconds)) : "") : m.gatewayOffline),
    m.vaultLine(status?.unlocked ? m.vaultUnlocked : m.vaultLocked),
    m.tokenLine(token.name, token.prefix, token.revoked ? tm.revokedTitle : token.disabled ? tm.disabledTitle : expired ? tm.expired : m.tokenValid, scopeText, used?.lastUsedAt ? m.lastUsed(formatTime(used.lastUsedAt), used.via.toUpperCase()) : m.neverUsed),
    m.clientsHeading,
    ...clients.map((c) => m.clientLine(c.name, c.error ? m.clientUnreadable(c.error) : c.configured ? m.clientConfigured(tidyPath(c.configPath)) : c.detected ? m.clientNotConfigured : tm.notDetected)),
    m.failuresHeading(RECENT_FAILURES),
    ...(recent.length ? recent.map(describeFailure) : [m.failuresNone]),
    ...(incomplete.length ? [m.incompleteLine(incomplete)] : []),
  ];
  const networkErrors = recent.some((a) => a.status === "error" && NETWORK_HINT.test(a.message ?? ""));
  const otherErrors = recent.some((a) => a.status === "error" && !NETWORK_HINT.test(a.message ?? ""));
  const unknownResults = recent.some((a) => a.status === "unknown");
  const denials = recent.some((a) => a.status === "denied");
  let verdict: DiagnosisVerdict = "problem";
  let conclusion: string;
  if (!status) conclusion = m.conclusions.gatewayDown;
  else if (!status.unlocked) conclusion = m.conclusions.locked;
  else if (token.revoked) conclusion = m.conclusions.revoked;
  else if (token.disabled) conclusion = m.conclusions.disabled;
  else if (expired) conclusion = m.conclusions.expired;
  else if (incomplete.length) { verdict = "incomplete"; conclusion = m.conclusions.incomplete(incomplete.length); }
  else if (configured.length === 0) conclusion = m.conclusions.notConfigured;
  else if (!used?.lastUsedAt) conclusion = m.conclusions.neverUsed;
  else if (unknownResults) conclusion = m.conclusions.unknownResults;
  else if (networkErrors) conclusion = m.conclusions.networkErrors;
  else if (otherErrors) conclusion = m.conclusions.otherErrors;
  else if (denials) conclusion = m.conclusions.denials;
  else { verdict = "ok"; conclusion = m.conclusions.ok; }
  const report = [m.title(formatTime(new Date().toISOString())), ...lines, m.conclusionLine(conclusion)].join("\n");
  return { lines, verdict, conclusion, report };
}
