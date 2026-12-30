import { tokenQuery } from "../../lib/listView";
// 令牌页的全部状态和操作（不含界面）：签发向导、授权范围、再次接入、续期、改名、诊断。
// 页面和各个弹窗共用同一份，所以放在一处创建；界面在 screens/Tokens.tsx。
import { signal, effect } from "../../lib/reactive";
import {
  admin,
  type AiClient,
  type AiInstallResult,
  type IssuedToken,
  type Token,
  type TokenActivity,
  type TokenRules,
  type TokenScope,
} from "../../lib/api";
import {
  formatDeniedColumns,
  formatDeniedTables,
  hasAccessRules,
  parseAccessRules,
  supportsAccessRules,
} from "../../lib/sqlRules";
import {
  tokenMessages as m,
  workflowMessages as w,
  uiMessages as ui,
  activityMessages as am,
} from "../../lib/messages";
import { confirm, createDiscardGuard } from "../../lib/confirm";
import { formatTime } from "../../lib/format";
import { diagnose, type Diagnosis } from "../../lib/diagnose";
import { createTokenManagement, syncTokens } from "./management";
import { BASE } from "../../lib/gateway";
import {
  connections,
  page,
  issueResume,
  pendingIssue,
  status,
  toast,
  toastError,
  tokens,
  pendingAuditToken,
} from "../../lib/store";
import { FLAT_LIST_LIMIT } from "../connections/shared";
import { expiryRequest } from "../../ui/ExpiryFields";
import {
  DANGER_TEXT,
  WARNING_TEXT,
} from "../../ui/theme";

export const ALL_CONNECTIONS_LABEL = ui.allConnections;

/** 范围显示成连接名；已删除的连接 id 不显示。空范围单独标出来，免得以为它能用 */
export function scopeLabel(scope: TokenScope | undefined): {
  text: string;
  empty: boolean;
} {
  if (scope == null) return { text: ui.allConnectionsShort, empty: false };
  const names = scope
    .map((id) => connections().find((c) => c.id === id)?.name)
    .filter((n): n is string => !!n);
  return names.length
    ? { text: names.join(ui.listSeparator), empty: false }
    : { text: m.noScope, empty: true };
}

// 到期前这么多天开始用黄色提醒
export const EXPIRY_WARNING_DAYS = 7;
export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Local deadlines keep an open page accurate; a server-declared expiry always wins. */
export function tokenExpired(t: Token, now: number = Date.now()): boolean {
  return (
    !!t.expired ||
    (t.expiresAt != null &&
      (!Number.isFinite(Date.parse(t.expiresAt)) ||
        Date.parse(t.expiresAt) <= now))
  );
}

/**
 * 该不该在行上直接给“续期”：已经过期，或进入了到期提醒的那几天。只在过期后才给的话，
 * 行上已经用提醒色写着“3 天后到期”，要续期却得去「⋯」里找；等它过期，AI 是在干活中途被拒的。
 */
export function renewalDue(t: Token, now: number): boolean {
  if (!t.expiresAt || t.revoked) return false;
  return Date.parse(t.expiresAt) - now <= EXPIRY_WARNING_DAYS * DAY_MS;
}

/** 列表第二行的到期说明；永久令牌返回 null */
export function expiryLabel(
  t: Token,
  now: number,
): { text: string; className: string } | null {
  if (!t.expiresAt) return null;
  if (tokenExpired(t, now)) return { text: m.expired, className: DANGER_TEXT };
  const remaining = Date.parse(t.expiresAt) - now;
  const minutes = Math.max(1, Math.ceil(remaining / MINUTE_MS));
  if (minutes < 60)
    return { text: m.expiresInMinutes(minutes), className: WARNING_TEXT };
  if (remaining < DAY_MS)
    return {
      text: m.expiresInHours(Math.floor(minutes / 60), minutes % 60),
      className: WARNING_TEXT,
    };
  const days = Math.ceil(remaining / DAY_MS);
  return days <= EXPIRY_WARNING_DAYS
    ? { text: m.expiresInDays(days), className: WARNING_TEXT }
    : {
        text: m.expiresOn(formatTime(t.expiresAt).slice(0, 10)),
        className: "text-muted-foreground",
      };
}

// 新令牌的默认有效期（天）与自定义分钟数：表单初值和“是否改过”的判断共用
export const DEFAULT_EXPIRY = "90";
export const DEFAULT_CUSTOM_MINUTES = "60";

export type WizardStep = "tool" | "permissions" | "install";
export const STEPS: WizardStep[] = ["tool", "permissions", "install"];

// 与网关的上限一致：先在界面上拦住，免得提交后才报错
export { TOKEN_NAME_MAX_CHARS } from "./management";
// 连接达到这么多条，授权范围里才出现搜索框（与连接页开始按类型分组是同一个数）
export const SCOPE_SEARCH_MIN = FLAT_LIST_LIMIT;

/** 令牌页的全部状态和操作。在页面里创建一次，界面从它取用。 */
export function createTokensModel() {
  // Only labels observe this clock: updating time must not rebuild an in-progress wizard.
  const expiryNow = signal(Date.now());
  const EXPIRY_REFRESH_MS = 1000;
  effect(() => {
    const timer = setInterval(
      () => expiryNow.set(Date.now()),
      EXPIRY_REFRESH_MS,
    );
    return () => clearInterval(timer);
  });
  const activity = signal<Record<string, TokenActivity>>({});
  const activityLoaded = signal(false);
  const activityError = signal("");
  const activityBusy = signal(false);
  let disposed = false;

  /** Poll only usage metadata: replacing the token list would rebuild rows and disturb open editors. */
  async function refreshActivity() {
    if (activityBusy() || disposed) return;
    activityBusy.set(true);
    try {
      const next = await admin.tokenActivity();
      if (disposed) return;
      activity.set(next);
      activityLoaded.set(true);
      activityError.set("");
    } catch (e) {
      if (!disposed)
        activityError.set(`${am.loadFailed} ${(e as Error).message}`);
    } finally {
      if (!disposed) activityBusy.set(false);
    }
  }
  effect(() => {
    disposed = false;
    const ACTIVITY_POLL_MS = 5000;
    const timer = setInterval(refreshActivity, ACTIVITY_POLL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  });
  void refreshActivity();

  function showAudit(t: Token) {
    pendingAuditToken.set({ id: t.id, name: t.name });
    page.set("audit");
  }
  // 接入向导：新签发走 选工具 → 确认授权 → 写入配置；已有令牌验证后直接进「写入配置」
  const wizardOpen = signal(false);
  const step = signal<WizardStep>("tool");
  const fresh = signal(false);
  // 是否是“新签发”向导：签发后更换工具会把 fresh 关掉以显示工具列表，步骤条不能跟着消失
  const issuing = signal(false);
  const issued = signal<IssuedToken | null>(null);
  const name = signal("");
  const nameEdited = signal(false);
  const all = signal(false);
  const query = tokenQuery;
  const actionError = signal("");
  const canDiscard = createDiscardGuard();
  let originalScope = "";
  const selected = signal<string[]>([]);
  // 授权范围里按名称、地址、类型找连接
  const scopeQuery = signal("");
  const modes = signal<Record<string, "readonly">>({});
  // 令牌自己的表和列限制：每条连接两段原文（和连接表单一样保留原文，写错的行不丢）。
  // 取消勾选的连接原文还留着，重新勾上不用再填；发给网关的只有仍在范围内的。
  const rulesText = signal<Record<string, { tables: string; columns: string }>>({});
  const showTokenRules = signal(false);
  const rulesTarget = signal<string | null>(null);
  /** 范围内、类型支持这项限制的连接 */
  const ruleCandidates = () =>
    connections().filter(
      (c) => supportsAccessRules(c.type) && (all() || selected().includes(c.id)),
    );
  const parsedRules = () =>
    ruleCandidates().map((connection) => {
      const text = rulesText()[connection.id];
      return { connection, parsed: parseAccessRules(text?.tables ?? "", text?.columns ?? "") };
    });
  const tokenRules = (): TokenRules =>
    Object.fromEntries(
      parsedRules()
        .filter(({ parsed }) => hasAccessRules(parsed))
        .map(({ connection, parsed }) => [
          connection.id,
          { deniedTables: parsed.deniedTables, deniedColumns: parsed.deniedColumns },
        ]),
    );
  const setRulesText = (id: string, tables: string, columns: string) => {
    actionError.set("");
    rulesText.update((all) => ({ ...all, [id]: { tables, columns } }));
  };
  const scopeState = () =>
    JSON.stringify({ connections: scope(), modes: modes(), rules: rulesText() });
  const busy = signal(false);
  // 编辑已有令牌的范围
  const editTarget = signal<Token | null>(null);
  // 再次接入前验证主密码（或粘贴旧令牌原文）
  const accessTarget = signal<Token | null>(null);
  const masterPassword = signal("");
  const savedToken = signal("");
  const clients = signal<AiClient[]>([]);
  const chosenClient = signal<string | null>(null);
  const scanning = signal(false);
  const scanError = signal("");
  const installing = signal(false);
  const installResult = signal<AiInstallResult | null>(null);
  const installedSince = signal<number | null>(null);
  const manual = signal(false);
  const configDetails = signal(false);
  let scanGeneration = 0;
  const selectedClient = () =>
    clients().find((c) => c.id === chosenClient()) ?? null;
  // 吊销过的令牌越积越多，默认收起，免得把有效的淹没
  const showRevoked = signal(false);
  // 新令牌有效期（天）；"0" 表示永久
  const expiry = signal(DEFAULT_EXPIRY);
  const customMinutes = signal("60");
  const management = createTokenManagement();

  function resetScope(t?: Token) {
    scopeQuery.set("");
    all.set(t ? t.connections == null : false);
    selected.set(t?.connections ?? []);
    modes.set(t?.connectionModes ?? {});
    rulesText.set(
      Object.fromEntries(
        Object.entries(t?.connectionRules ?? {}).map(([id, rules]) => [
          id,
          {
            tables: formatDeniedTables(rules.deniedTables),
            columns: formatDeniedColumns(rules.deniedColumns),
          },
        ]),
      ),
    );
    // 已有限制时直接展开并停在第一条带限制的连接上，否则收起
    const ruled = ruleCandidates().find((c) => hasAccessRules(t?.connectionRules?.[c.id]));
    showTokenRules.set(!!ruled);
    rulesTarget.set(ruled?.id ?? null);
    originalScope = scopeState();
    actionError.set("");
  }

  function openIssue() {
    name.set("");
    nameEdited.set(false);
    expiry.set(DEFAULT_EXPIRY);
    customMinutes.set(DEFAULT_CUSTOM_MINUTES);
    resetScope();
    issued.set(null);
    installResult.set(null);
    manual.set(false);
    clients.set([]);
    chosenClient.set(null);
    configDetails.set(false);
    fresh.set(true);
    issuing.set(true);
    step.set("tool");
    wizardOpen.set(true);
    scanClients();
  }

  async function closeWizard() {
    if (busy() || installing()) return;
    if (
      fresh() &&
      !issued() &&
      !(await canDiscard(
        nameEdited() ||
          scopeState() !== originalScope ||
          // 有效期也是用户填的内容，改过同样要先确认再放弃
          expiry() !== DEFAULT_EXPIRY ||
          customMinutes() !== DEFAULT_CUSTOM_MINUTES,
      ))
    )
      return;
    ++scanGeneration;
    wizardOpen.set(false);
    issued.set(null);
    clients.set([]);
    chosenClient.set(null);
    installResult.set(null);
    scanning.set(false);
    scanError.set("");
    actionError.set("");
    manual.set(false);
  }

  function skipDetection() {
    ++scanGeneration;
    scanning.set(false);
    chosenClient.set(null);
    scanError.set("");
    manual.set(true);
    if (!nameEdited()) name.set(w.manualName);
    step.set("permissions");
  }
  function chooseClient(id: string) {
    chosenClient.set(id);
    installResult.set(null);
    if (!nameEdited()) name.set(selectedClient()?.name ?? "");
  }

  const toggle = (id: string, on: boolean) => {
    actionError.set("");
    selected.update((list) =>
      on ? [...list, id] : list.filter((x) => x !== id),
    );
  };
  const scope = (): TokenScope => (all() ? null : selected());

  function checkScope(): boolean {
    if (!all() && selected().length === 0) {
      actionError.set(ui.selectScope);
      return false;
    }
    // 写错的行不能悄悄丢掉（那等于少保护一张表）：停在出错的那条连接上，让人看见
    const broken = parsedRules().find(({ parsed }) => parsed.problem);
    if (broken) {
      showTokenRules.set(true);
      rulesTarget.set(broken.connection.id);
      actionError.set(ui.tokenRulesProblem(broken.connection.name, broken.parsed.problem!));
      return false;
    }
    return true;
  }

  async function createToken() {
    if (busy()) return;
    actionError.set("");
    if (!name().trim()) return actionError.set(ui.tokenNameRequired);
    if (!checkScope()) return;
    busy.set(true);
    try {
      const validity = expiryRequest(expiry(), customMinutes());
      const created = await admin.createToken(
        name().trim(),
        scope(),
        validity.days,
        modes(),
        validity.at,
        tokenRules(),
      );
      console.log("[tokens] 已签发", created.name);
      // Never put the newly issued secret in the global list.
      const { token: _secret, ...summary } = created;
      tokens.update((items) => [summary, ...items.filter((item) => item.id !== summary.id)]);
      issued.set(created);
      step.set("install");
      await syncTokens();
    } catch (e) {
      actionError.set((e as Error).message);
    } finally {
      busy.set(false);
    }
  }

  function openScope(t: Token) {
    resetScope(t);
    editTarget.set(t);
  }

  async function closeScope() {
    if (busy() || !(await canDiscard(scopeState() !== originalScope))) return;
    editTarget.set(null);
    actionError.set("");
  }

  async function saveScope() {
    const t = editTarget();
    if (!t || busy() || !checkScope()) return;
    actionError.set("");
    busy.set(true);
    const nextScope = scope();
    const nextRules = tokenRules();
    try {
      await admin.setTokenScope(t.id, nextScope, modes(), nextRules);
      // 服务端确认后更新当前授权，刷新请求失败不能让界面继续展示旧范围。
      tokens.update((items) =>
        items.map((item) =>
          item.id === t.id
            ? {
                ...item,
                connections: nextScope,
                connectionModes: modes(),
                connectionRules: nextRules,
              }
            : item,
        ),
      );
      console.log("[tokens] 已改范围", t.name);
      toast(ui.saved, "success");
      editTarget.set(null);
    } catch (e) {
      actionError.set((e as Error).message);
    } finally {
      busy.set(false);
    }
  }

  // 接入诊断：一个弹窗把状态、配置、最近失败和结论摆在一起，可一键复制发给别人
  const diagnoseTarget = signal<Token | null>(null);
  const diagnosis = signal<Diagnosis | null>(null);
  async function openDiagnose(t: Token) {
    diagnoseTarget.set(t);
    diagnosis.set(null);
    try {
      const result = await diagnose(t, status(), BASE);
      if (diagnoseTarget()?.id === t.id) diagnosis.set(result);
    } catch (e) {
      console.warn("[tokens] diagnose_failed", (e as Error).message);
      toastError(e);
      diagnoseTarget.set(null);
    }
  }
  function openAccess(t: Token) {
    if (tokenExpired(t)) return toast(m.expired, "error");
    actionError.set("");
    masterPassword.set("");
    savedToken.set("");
    accessTarget.set(t);
  }

  function closeAccess() {
    if (busy()) return;
    accessTarget.set(null);
    actionError.set("");
    masterPassword.set("");
    savedToken.set("");
  }

  async function revealAccess() {
    const t = accessTarget();
    if (!t || busy()) return;
    actionError.set("");
    busy.set(true);
    try {
      const token = t.hasSecret
        ? (await admin.revealToken(t.id, masterPassword())).token
        : savedToken().trim();
      if (!/^wd_[A-Za-z0-9_-]+$/.test(token))
        return actionError.set(m.invalidToken);
      accessTarget.set(null);
      actionError.set("");
      masterPassword.set("");
      savedToken.set("");
      issued.set({ ...t, token });
      installResult.set(null);
      manual.set(false);
      fresh.set(false);
      issuing.set(false);
      step.set("install");
      wizardOpen.set(true);
      scanClients();
    } catch (e) {
      actionError.set((e as Error).message);
    } finally {
      busy.set(false);
    }
  }

  /** Discard late detection results after closing or switching tokens. */
  async function scanClients() {
    const generation = ++scanGeneration;
    scanning.set(true);
    scanError.set("");
    try {
      const found = await admin.aiClients();
      if (generation !== scanGeneration || !wizardOpen()) return;
      clients.set(found);
      if (!found.some((c) => c.id === chosenClient()))
        chosenClient.set(
          found.find((c) => c.detected && !c.error)?.id ?? found[0]?.id ?? null,
        );
      if (!issued() && !nameEdited()) name.set(selectedClient()?.name ?? "");
    } catch (e) {
      if (generation === scanGeneration && wizardOpen())
        scanError.set((e as Error).message || m.scanFailed);
    } finally {
      if (generation === scanGeneration) scanning.set(false);
    }
  }

  async function installClient() {
    const client = selectedClient();
    const token = issued();
    if (!client || !token || client.error || installing() || scanning()) return;
    if (
      client.configured &&
      !(await confirm(m.replaceTitle, m.replaceBody(client.name), m.replace))
    )
      return;
    installing.set(true);
    installResult.set(null);
    const started = Date.now();
    try {
      const result = await admin.installAiClient(
        client,
        token,
        client.configured,
      );
      installedSince.set(started);
      installResult.set(result);
      void refreshActivity();
      console.log("[tokens] global_mcp_configured", { client: client.id });

      await scanClients();
    } catch (e) {
      toastError(e);
      scanError.set((e as Error).message || m.installFailed);
    } finally {
      installing.set(false);
    }
  }

  // 接入说明页的「接入 AI…」跳过来时直接打开向导。
  // 必须放在上面所有状态都声明之后：打开向导会用到 scope 等后面才声明的常量，放早了组件一挂载就抛错。
  if (pendingIssue()) {
    pendingIssue.set(false);
    openIssue();
    // 从向导里出去新增连接、存好后回来的：恢复当时的选择，勾上新连接，停在“确认授权”这一步
    const resume = issueResume();
    issueResume.set(null);
    if (resume?.connectionId) {
      chosenClient.set(resume.clientId);
      manual.set(resume.manual);
      name.set(resume.name);
      nameEdited.set(resume.nameEdited);
      expiry.set(resume.expiry);
      customMinutes.set(resume.customMinutes);
      selected.set([resume.connectionId]);
      step.set("permissions");
    }
  }

  return {
    expiryNow,
    EXPIRY_REFRESH_MS,
    activity,
    activityLoaded,
    activityError,
    activityBusy,
    refreshActivity,
    showAudit,
    wizardOpen,
    step,
    fresh,
    issuing,
    issued,
    name,
    nameEdited,
    all,
    query,
    actionError,
    canDiscard,
    selected,
    scopeQuery,
    modes,
    rulesText,
    showTokenRules,
    rulesTarget,
    ruleCandidates,
    tokenRules,
    setRulesText,
    scopeState,
    busy,
    editTarget,
    ...management,
    accessTarget,
    masterPassword,
    savedToken,
    clients,
    chosenClient,
    scanning,
    scanError,
    installing,
    installResult,
    installedSince,
    manual,
    configDetails,
    selectedClient,
    showRevoked,
    expiry,
    customMinutes,
    resetScope,
    openIssue,
    closeWizard,
    skipDetection,
    chooseClient,
    toggle,
    scope,
    checkScope,
    createToken,
    openScope,
    closeScope,
    saveScope,
    diagnoseTarget,
    diagnosis,
    openDiagnose,
    openAccess,
    closeAccess,
    revealAccess,
    scanClients,
    installClient,
  };
}

export type TokensModel = ReturnType<typeof createTokensModel>;
