import { createMemo, Show } from "solid-js";
import { AccessSummary } from "./tokens/AccessSummary";
// AI 令牌页：签发、验证主密码后再次接入、限定连接范围与吊销。
import { Text, View } from "../ui/View";
import {
  type AiClient,
  type Token,
} from "../lib/api";
import {
  tokenMessages as m,
  workflowMessages as w,
  uiMessages as ui,
  activityMessages as am,
  connectionMessages as cm,
  shellMessages as sm,
} from "../lib/messages";
import { copyText } from "../lib/clipboard";
import { formatTime, recentTime } from "../lib/format";
import { accessLineText, accessLines, isWideAccess, tokenUsable } from "../lib/permissions";
import { mcpAddCommand } from "../lib/gateway";
import { hasAccessRules } from "../lib/sqlRules";
import {
  connections,
  page,
  issueResume,
  pendingNewConnection,
  tokens,
  types,
} from "../lib/store";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { Dialog } from "../ui/Dialog";
import { Disclosure } from "../ui/Disclosure";
import { Field, Input } from "../ui/Input";
import { PendingText } from "../ui/PendingText";
import { SearchInput } from "../ui/SearchInput";
import { matchesConnection } from "./connections/shared";
import { AccessRulesInputs, RULES_NOTE_CLASS } from "./connections/AccessRulesSection";
import { Page } from "../ui/Page";
import { ListEmpty, ListRow, ListSection } from "../ui/List";
import { Tooltip } from "../ui/Tooltip";
import { ExpiryFields } from "../ui/ExpiryFields";
import { Select } from "../ui/Select";
import { StepBar } from "../ui/StepBar";
import {
  ACCENT_BORDER,
  DANGER_TEXT,
  SUCCESS_TEXT,
  WARNING_TEXT,
} from "../ui/theme";

import {
  createTokensModel,
  ALL_CONNECTIONS_LABEL,
  scopeLabel,
  tokenExpired,
  renewalDue,
  expiryLabel,
  STEPS,
  SCOPE_SEARCH_MIN,
} from "./tokens/model";

/** AI 工具单选列表：检测状态和配置位置一眼看全，代替下拉框加一行灰字 */
function ClientList(props: {
  clients: AiClient[];
  chosen: string | null;
  disabled: boolean;
  scanning: boolean;
  onChoose: (id: string) => void;
  onRescan: () => void;
}) {
  return (
    <ListSection
      title={m.toolsTitle}
      subtitle={props.scanning ? m.scanning : undefined}
      accessory={
        <Button
          variant="link"
          size="sm"
          disabled={props.disabled}
          onPress={props.onRescan}
        >
          {m.scan}
        </Button>
      }
    >
      {props.clients.length === 0 ? (
        <ListEmpty text={props.scanning ? m.scanning : m.noClients} />
      ) : (
        props.clients.map((c) => {
          const chosen = c.id === props.chosen;
          return (
            <ListRow
              compact
              label={m.chooseClient(c.name)}
              radioChecked={chosen}
              onPress={props.disabled ? undefined : () => props.onChoose(c.id)}
            >
              <View
                class={`h-4 w-4 rounded-full ${chosen ? `border-[5px] ${ACCENT_BORDER}` : "border border-border"}`}
              />
              <View class="flex-1 min-w-0 gap-1">
                <View class="flex-row items-center gap-3">
                  <Text class="text-[13px] font-medium text-foreground">
                    {c.name}
                  </Text>
                  <Badge
                    tone={
                      c.detected && c.evidence !== "config"
                        ? "success"
                        : "muted"
                    }
                  >
                    {c.evidence === "config"
                      ? m.configOnly
                      : c.detected
                        ? m.detected
                        : m.notDetected}
                  </Badge>
                  {c.configured ? (
                    <Badge tone="muted">{m.configured}</Badge>
                  ) : null}
                </View>
                <Text
                  class="font-mono text-xs text-muted-foreground line-clamp-1"
                  style={{ userSelect: "text" }}
                >
                  {c.configPath}
                </Text>
                {c.error ? (
                  <Text class={`text-xs ${DANGER_TEXT}`}>{c.error}</Text>
                ) : null}
              </View>
            </ListRow>
          );
        })
      )}
    </ListSection>
  );
}

export function Tokens() {
  // 状态和操作在 tokens/model.ts；这里只有界面
  const {
    expiryNow,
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
    selected,
    scopeQuery,
    modes,
    rulesText,
    showTokenRules,
    rulesTarget,
    ruleCandidates,
    tokenRules,
    setRulesText,
    busy,
    editTarget,
    renewTarget,
    renewExpirySelection,
    renewing,
    renewError,
    renameTarget,
    renameValue,
    renameBusy,
    renameError,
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
    renewMinutes,
    openIssue,
    closeWizard,
    skipDetection,
    chooseClient,
    toggle,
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
    openRenew,
    closeRenew,
    renew,
    openRename,
    closeRename,
    rename,
    setEnabled,
    revoke,
  } = createTokensModel();
  // 有效令牌：单击整行编辑范围，接入和吊销收进「⋯」与右键菜单；吊销的只读展示
  const renderRow = (t: Token) => {
    const s = scopeLabel(t.connections);
    return (
      <ListRow
        label={t.revoked ? undefined : ui.editItem(t.name)}
        onPress={t.revoked ? undefined : () => openScope(t)}
        actionsLabel={ui.itemActions(t.name)}
        actions={
          t.revoked
            ? () => [{ label: am.auditAction, onSelect: () => showAudit(t) }]
            : () => [
                {
                  label: m.accessAction,
                  disabled: tokenExpired(t),
                  onSelect: () => openAccess(t),
                },
                { label: am.auditAction, onSelect: () => showAudit(t) },
                { label: m.diagnoseAction, onSelect: () => openDiagnose(t) },
                { label: m.editAction, onSelect: () => openScope(t) },
                { label: m.renameAction, onSelect: () => openRename(t) },
                null,
                {
                  label: t.expiresAt ? m.renewAction : m.setExpiryAction,
                  onSelect: () => openRenew(t),
                },
                null,
                {
                  label: t.disabled ? m.enableAction : m.disableAction,
                  onSelect: () => setEnabled(t, !!t.disabled),
                },
                { label: m.revokeAction, onSelect: () => revoke(t) },
              ]
        }
      >
        {/* 区分配置的范围和此刻实际可用的权限。 */}
        <View
          class="flex-1 min-w-0 gap-1"
          tooltip={
            <Tooltip>
              <Text class="text-xs text-popover-foreground">{m.rowTooltip(t.name, t.prefix, formatTime(t.createdAt))}</Text>
            </Tooltip>
          }
        >
          <View class="flex-row flex-wrap items-center gap-2">
            <Text
              class={`text-[14px] font-semibold line-clamp-1 ${t.revoked || t.disabled ? "text-muted-foreground" : "text-foreground"}`}
            >
              {t.name}
            </Text>
            <Show when={tokenUsable(t, expiryNow())}>
              <AccessSummary token={t} />
            </Show>
          </View>
          <View class="flex-row flex-wrap items-center gap-x-1.5">
            <Text
              class={`text-xs ${!t.revoked && s.empty ? WARNING_TEXT : "text-muted-foreground"}`}
            >
              {s.text}
            </Text>
            <Text class="text-xs text-muted-foreground">·</Text>
            {() => {
              const used = activity()[t.id];
              return (
                <Text class="text-xs text-muted-foreground" title={formatTime(used?.lastUsedAt)}>
                  {used?.lastUsedAt
                    ? am.recent(
                        recentTime(used.lastUsedAt, expiryNow()),
                        used.via,
                      )
                    : activityLoaded()
                      ? am.never
                      : am.loading}
                </Text>
              );
            }}
            {Object.keys(t.connectionModes ?? {}).length ? (
              <>
                <Text class="text-xs text-muted-foreground">·</Text>
                <Text class="text-xs text-muted-foreground">
                  {ui.narrowedScope(Object.keys(t.connectionModes ?? {}).length)}
                </Text>
              </>
            ) : null}
            {Object.values(t.connectionRules ?? {}).some(hasAccessRules) ? (
              <>
                <Text class="text-xs text-muted-foreground">·</Text>
                <Text class="text-xs text-muted-foreground">
                  {ui.restrictedScope(
                    Object.values(t.connectionRules ?? {}).filter(hasAccessRules).length,
                  )}
                </Text>
              </>
            ) : null}
            {() => {
              const e = t.revoked ? null : expiryLabel(t, expiryNow()) ?? {
                text: m.permanent, className: "text-muted-foreground",
              };
              return e ? (
                <>
                  <Text class="text-xs text-muted-foreground">·</Text>
                  <Text class={`text-xs ${e.className}`}>{e.text}</Text>
                </>
              ) : null;
            }}
          </View>
        </View>
        {/* 行内操作统一放在右侧，紧挨「⋯」；放在名称左边会把过期令牌的名称挤离对齐线 */}
        <Show when={renewalDue(t, expiryNow())}>
          <Button variant="secondary" size="sm" onPress={() => openRenew(t)}>
            {w.renewedInline}
          </Button>
        </Show>
        {t.revoked ? (
          <Badge tone="muted">{m.revokedTitle}</Badge>
        ) : t.disabled ? (
          <Badge tone="muted">{m.disabledTitle}</Badge>
        ) : null}
      </ListRow>
    );
  };

  // 授权结论固定在弹窗顶部：连接一多，列表下方的摘要要滚动才看得到，而它正是确认前最该看的一句
  const scopeSummaryLine = (includeExpiry = false) => {
    const allowed = connections().filter(
      (c) => all() || selected().includes(c.id),
    );
    const writable = allowed.filter(
      (c) => !c.readonly && modes()[c.id] !== "readonly",
    ).length;
    return (
      <Text
        class={`text-xs leading-5 ${writable ? WARNING_TEXT : "text-muted-foreground"}`}
      >
        {ui.scopeSummary(allowed.length, writable)}
        {includeExpiry ? (
          <span class="text-muted-foreground">
            {" · "}
            {m.expirySummary(
              expiry() === "duration"
                ? m.expiryMinutes(customMinutes())
                : (m.expiryItems.find((item) => item.value === expiry())?.title ?? ""),
            )}
          </span>
        ) : null}
      </Text>
    );
  };
  // 正在填哪条连接的限制：选过的那条不在范围里了（取消勾选、换了范围）就落到第一条。
  // 只取 id 并缓存，下面的输入框只在换连接时重建，敲字和勾选别的连接都不动它。
  const rulesTargetId = createMemo(() => {
    const candidates = ruleCandidates();
    return (candidates.find((c) => c.id === rulesTarget()) ?? candidates[0])?.id ?? null;
  });
  // 令牌自己的表和列限制：连接再多也只占一个下拉框加两段文本，不随连接数变长
  const tokenRulesEditor = () => (
    <View class="gap-2">
      <Disclosure
        title={ui.tokenRulesTitle}
        hint={
          Object.keys(tokenRules()).length
            ? ui.tokenRulesActive(Object.keys(tokenRules()).length)
            : ui.tokenRulesHint
        }
        open={showTokenRules()}
        disabled={busy()}
        onToggle={() => showTokenRules.update((v) => !v)}
      />
      {() => {
        if (!showTokenRules()) return null;
        const id = rulesTargetId();
        if (!id) return <Text class={RULES_NOTE_CLASS}>{ui.tokenRulesNone}</Text>;
        return (
          <View class="gap-3 pl-6">
            <Field label={ui.tokenRulesConnectionLabel}>
              <Select
                required
                items={ruleCandidates().map((c) => ({
                  value: c.id,
                  title: c.id in tokenRules() ? ui.tokenRulesSet(c.name) : c.name,
                }))}
                value={id}
                disabled={busy()}
                onChange={(value) => rulesTarget.set(value)}
                placeholder={ui.tokenRulesConnectionLabel}
                widthClass="w-full"
              />
            </Field>
            <AccessRulesInputs
              tables={rulesText()[id]?.tables ?? ""}
              columns={rulesText()[id]?.columns ?? ""}
              disabled={busy()}
              onChange={(tables, columns) => setRulesText(id, tables, columns)}
            />
            <Text class={RULES_NOTE_CLASS}>{ui.tokenRulesNote}</Text>
          </View>
        );
      }}
    </View>
  );
  // 连接范围勾选：签发第 2 步和编辑范围共用
  const scopePicker = () => (
    <Field label={m.scopeLabel} hint={all() ? ui.allScopeHint : ui.scopeHint}>
      <Checkbox
        disabled={busy()}
        checked={all()}
        label={ALL_CONNECTIONS_LABEL}
        onChange={(v) => {
          all.set(v);
          actionError.set("");
        }}
      />
      {/* 连接多了才出现：十来条以内一眼能扫完，多一个框反而是干扰 */}
      {() =>
        connections().length >= SCOPE_SEARCH_MIN ? (
          <View class="pl-6">
            <SearchInput
              value={scopeQuery()}
              onChange={(value) => scopeQuery.set(value)}
              placeholder={ui.searchScope}
              widthClass="w-full"
            />
          </View>
        ) : null
      }
      <View class="gap-1 pl-6">
        {() => {
          // 搜索只决定显示哪些行；已经勾上的连接即使不在结果里也仍然勾着，上面的摘要始终按全部勾选来算
          const needle = scopeQuery().trim().toLocaleLowerCase();
          const shown = connections().filter((c) => matchesConnection(c, needle, types()));
          return shown.length === 0 && connections().length ? (
            <Text class="py-1 text-xs text-muted-foreground">{ui.scopeNoMatch}</Text>
          ) : (
          shown.map((c) => (
            <View class="flex-row items-center gap-3">
              <View class="flex-1">
                <Checkbox
                  checked={all() || selected().includes(c.id)}
                  disabled={all() || busy()}
                  label={c.name}
                  onChange={(v) => toggle(c.id, v)}
                />
              </View>
              {all() || selected().includes(c.id) ? (
                <Select
                  required
                  items={[...ui.permissionItems]}
                  value={modes()[c.id] ?? "inherit"}
                  disabled={busy()}
                  onChange={(v) => {
                    const next = { ...modes() };
                    if (v === "readonly") next[c.id] = "readonly";
                    else delete next[c.id];
                    modes.set(next);
                  }}
                  placeholder={`${ui.permissionLabel} ${c.name}`}
                  widthClass="w-32"
                />
              ) : null}
            </View>
          ))
          );
        }}
      </View>
      {tokenRulesEditor()}
      {/* 最终权限 = 连接权限 × 令牌收紧，签发前把每条连接实际能做什么列出来 */}
      {() => {
        const lines = accessLines(
          {
            connections: all() ? null : selected(),
            connectionModes: modes(),
            connectionRules: tokenRules(),
          },
          connections(),
        );
        return (
          <View class="gap-1 rounded-lg border border-border bg-background px-3 py-2">
            <Text class="text-xs font-medium text-foreground">
              {ui.accessSummaryTitle}
            </Text>
            {lines.length === 0 ? (
              <Text class="text-xs text-muted-foreground">
                {ui.accessSummaryEmpty}
              </Text>
            ) : (
              lines.map((line) => (
                <Text
                  class={`text-xs leading-5 ${isWideAccess(line.level) || line.production ? WARNING_TEXT : "text-muted-foreground"}`}
                >
                  {accessLineText(line)}
                </Text>
              ))
            )}
            {all() ? (
              <Text class="text-xs leading-5 text-muted-foreground">
                {ui.accessSummaryFuture}
              </Text>
            ) : null}
          </View>
        );
      }}
      {() =>
        !connections().length ? (
          <Button
            variant="link"
            onPress={() => {
              // 向导里出去的：记下走到哪了，连接存好后回来接着走（第一次用正是这条路）
              issueResume.set(
                issuing() && wizardOpen()
                  ? {
                      clientId: chosenClient(),
                      manual: manual(),
                      name: name(),
                      nameEdited: nameEdited(),
                      expiry: expiry(),
                      customMinutes: customMinutes(),
                    }
                  : null,
              );
              wizardOpen.set(false);
              editTarget.set(null);
              // 直接打开新增表单；只切页的话用户还得自己再找一次「新增连接」
              pendingNewConnection.set(true);
              page.set("connections");
            }}
          >
            {ui.addConnection}
          </Button>
        ) : null
      }
      {() =>
        actionError() ? (
          <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>
            {actionError()}
          </Text>
        ) : null
      }
    </Field>
  );

  const clientList = (disabled: () => boolean) => (
    <>
      {() => (
        <ClientList
          clients={clients()}
          chosen={chosenClient()}
          disabled={disabled()}
          scanning={scanning()}
          onChoose={chooseClient}
          onRescan={scanClients}
        />
      )}
      {() => (scanning() ? <PendingText label={m.scanning} /> : null)}
      {() =>
        scanError() ? (
          <Text class={`text-xs ${DANGER_TEXT}`}>{scanError()}</Text>
        ) : null
      }
    </>
  );

  const toolBlocked = () =>
    scanning() || !selectedClient() || !!selectedClient()?.error;

  return (
    <Page
      remember="tokens"
      title={sm.nav.tokens}
      search={
        <SearchInput
          value={query()}
          onChange={(value) => query.set(value)}
          placeholder={ui.searchTokens}
        />
      }
      actions={<Button onPress={openIssue}>{m.start}</Button>}
    >
      {() =>
        activityError() ? (
          <View class="gap-1">
            <Text class={`text-xs leading-5 ${WARNING_TEXT}`}>
              {activityError()}
            </Text>
            <Button
              variant="link"
              size="sm"
              disabled={activityBusy()}
              onPress={refreshActivity}
            >
              {am.refresh}
            </Button>
          </View>
        ) : null
      }
      {() => {
        const needle = query().trim().toLocaleLowerCase();
        const matches = (t: Token) =>
          `${t.name} ${scopeLabel(t.connections).text}`
            .toLocaleLowerCase()
            .includes(needle);
        const active = tokens().filter((t) => !t.revoked && matches(t));
        const revoked = tokens().filter((t) => t.revoked && matches(t));
        return (
          <>
            <ListSection title={am.grants} subtitle={m.activeCount(active.length)}>
              {active.length === 0 ? (
                <ListEmpty
                  text={needle ? ui.noTokenMatch : ui.tokenEmpty}
                  actionLabel={needle ? cm.reset : m.start}
                  onAction={needle ? () => query.set("") : openIssue}
                />
              ) : (
                active.map(renderRow)
              )}
            </ListSection>
            {revoked.length ? (
              <View class="gap-2">
                <Disclosure
                  title={m.revokedTitle}
                  hint={m.revokedHint(revoked.length)}
                  fullWidth
                  open={showRevoked()}
                  onToggle={() => showRevoked.update((v) => !v)}
                />
                <ListSection collapsed={!showRevoked()}>
                  {revoked.map(renderRow)}
                </ListSection>
              </View>
            ) : null}
          </>
        );
      }}

      {/* 接入向导：一个弹窗走完三步，标题不变，内容切换 */}
      <Dialog
        open={wizardOpen()}
        title={m.accessTitle}
        size="standard"
        onClose={closeWizard}
        summary={
          issuing() ? (
            <View class="gap-1.5">
              <StepBar labels={m.steps} index={STEPS.indexOf(step())} />
              {() => (step() === "permissions" ? scopeSummaryLine(true) : null)}
            </View>
          ) : undefined
        }
        footer={
          <>
            {() =>
              step() === "install" ? (
                <>
                  <Button
                    variant="secondary"
                    disabled={installing()}
                    onPress={closeWizard}
                  >
                    {installResult() ? m.done : m.later}
                  </Button>
                  <Button
                    disabled={
                      installing() || toolBlocked() || !!installResult()
                    }
                    onPress={installClient}
                  >
                    {() =>
                      installResult()
                        ? m.configuredDone
                        : installing()
                          ? m.installing
                          : m.install
                    }
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    variant="secondary"
                    disabled={busy()}
                    onPress={closeWizard}
                  >
                    {ui.cancel}
                  </Button>
                  {step() === "permissions" ? (
                    <Button
                      variant="secondary"
                      disabled={busy()}
                      onPress={() => step.set("tool")}
                    >
                      {m.back}
                    </Button>
                  ) : null}
                  {step() === "tool" ? (
                    <>
                      <Button
                        variant="secondary"
                        disabled={busy()}
                        onPress={skipDetection}
                      >
                        {w.manualToken}
                      </Button>
                      <Button
                        disabled={toolBlocked()}
                        onPress={() => step.set("permissions")}
                      >
                        {m.next}
                      </Button>
                    </>
                  ) : (
                    <Button disabled={busy()} onPress={createToken}>
                      {() => (busy() ? m.creating : m.createContinue)}
                    </Button>
                  )}
                </>
              )
            }
          </>
        }
      >
        {() =>
          step() === "tool" ? (
            <View class="gap-3">
              <Text class="text-[13px] leading-5 text-foreground">
                {m.chooseHint}
              </Text>
              {clientList(() => scanning())}
              {() =>
                clients().some((c) => !c.detected) ? (
                  <Text class="text-xs leading-5 text-muted-foreground">
                    {m.notDetectedHint}
                  </Text>
                ) : null
              }
            </View>
          ) : step() === "permissions" ? (
            <View class="gap-4">
              <Field label={m.nameLabel} hint={m.nameHint}>
                <Input
                  label={m.nameLabel}
                  disabled={busy()}
                  value={name()}
                  onChange={(v) => {
                    actionError.set("");
                    nameEdited.set(true);
                    name.set(v);
                  }}
                  placeholder={m.namePlaceholder}
                  onSubmit={createToken}
                  autoFocus
                />
              </Field>
              <ExpiryFields
                selection={expiry()}
                minutes={customMinutes()}
                disabled={busy()}
                hint={m.expiryHint}
                onSelection={(v) => expiry.set(v)}
                onMinutes={(v) => customMinutes.set(v)}
              />
              {scopePicker()}
            </View>
          ) : (
            <View class="gap-3">
              <View class="gap-1">
                <Text class="text-[13px] font-medium text-foreground">
                  {m.tokenReady(issued()?.name ?? "")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {m.globalIntro}
                </Text>
              </View>
              {() =>
                installResult() ? (
                  <View class="flex-row items-center gap-3">
                    <Text class="flex-1 text-[13px] font-medium text-foreground">
                      {selectedClient()?.name ?? ""}
                    </Text>
                    <Button
                      variant="link"
                      size="sm"
                      onPress={() => {
                        installResult.set(null);
                        installedSince.set(null);
                      }}
                    >
                      {am.chooseAnother}
                    </Button>
                  </View>
                ) : fresh() && selectedClient() ? (
                  <View class="flex-row items-center gap-3">
                    <Text class="flex-1 text-sm text-foreground">
                      {selectedClient()!.name}
                    </Text>
                    <Button
                      variant="link"
                      size="sm"
                      onPress={() => {
                        fresh.set(false);
                        void scanClients();
                      }}
                    >
                      {w.changeTool}
                    </Button>
                  </View>
                ) : manual() && !selectedClient() ? (
                  <Text class="text-xs text-muted-foreground">
                    {w.manualHint}
                  </Text>
                ) : (
                  clientList(() => scanning() || installing())
                )
              }
              {() =>
                installing() ? <PendingText label={m.installing} /> : null
              }
              {() =>
                installResult() ? (
                  <View class="gap-2 rounded-lg border border-border px-3 py-3">
                    <Text class="text-[13px] font-medium text-foreground">
                      {am.configured}
                    </Text>
                    {() => {
                      const used = activity()[issued()?.id ?? ""];
                      const received =
                        !!used?.lastUsedAt &&
                        Date.parse(used.lastUsedAt) >=
                          (installedSince() ?? Infinity);
                      return (
                        <View class="gap-1">
                          <Text
                            class={`text-[13px] font-medium ${received ? SUCCESS_TEXT : "text-foreground"}`}
                          >
                            {received ? am.received : am.waiting}
                          </Text>
                          <Text class="text-xs leading-5 text-muted-foreground">
                            {received ? am.receivedHint : am.waitingHint}
                          </Text>
                          {received ? (
                            <Text class="text-xs text-muted-foreground">
                              {am.checked(formatTime(used.lastUsedAt))}
                            </Text>
                          ) : null}
                        </View>
                      );
                    }}
                    <View class="flex-row flex-wrap gap-3">
                      <Button
                        variant="link"
                        size="sm"
                        disabled={activityBusy()}
                        onPress={refreshActivity}
                      >
                        {am.verifyAgain}
                      </Button>
                      <Button
                        variant="link"
                        size="sm"
                        onPress={async () => {
                          const t = issued();
                          if (t) {
                            await closeWizard();
                            showAudit(t);
                          }
                        }}
                      >
                        {am.records}
                      </Button>
                    </View>
                    {installResult()?.backupCleanupWarning ? (
                      <Text class={`text-xs ${WARNING_TEXT}`}>
                        {installResult()!.backupCleanupWarning}
                      </Text>
                    ) : null}
                    {installResult()?.backupPath ? (
                      <Text
                        class="text-xs text-muted-foreground"
                        style={{ userSelect: "text" }}
                      >
                        {m.backup(installResult()!.backupPath!)}
                      </Text>
                    ) : null}
                  </View>
                ) : null
              }
              <Disclosure
                title={am.configDetails}
                open={configDetails()}
                onToggle={() => configDetails.update((value) => !value)}
              />
              {() =>
                configDetails() ? (
                  <Text class="text-xs leading-5 text-muted-foreground">
                    {m.scopeHint}
                    {"\n"}
                    {m.profileHint}
                  </Text>
                ) : null
              }
              <Disclosure
                title={m.manual}
                open={manual()}
                disabled={installing()}
                onToggle={() => manual.update((v) => !v)}
              />
              {() =>
                manual() ? (
                  <View class="gap-2 pl-5">
                    <Text class="text-xs text-muted-foreground">
                      {issued()?.hasSecret ? m.storedHint : m.pastedHint}
                    </Text>
                    <Text
                      class="font-mono text-xs text-foreground"
                      style={{ userSelect: "text" }}
                    >
                      {issued()?.token ?? ""}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {m.manualTitle}
                    </Text>
                    <Text
                      class="font-mono text-xs text-foreground"
                      style={{ userSelect: "text" }}
                    >
                      {mcpAddCommand(issued()?.token ?? "")}
                    </Text>
                    <View class="flex-row gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        onPress={() =>
                          copyText(mcpAddCommand(issued()?.token ?? ""))
                        }
                      >
                        {m.copyCommand}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onPress={() => copyText(issued()?.token ?? "")}
                      >
                        {m.copyToken}
                      </Button>
                    </View>
                  </View>
                ) : null
              }
            </View>
          )
        }
      </Dialog>

      <Dialog
        open={!!editTarget()}
        title={m.scopeTitle(editTarget()?.name ?? "")}
        size="compact"
        onClose={closeScope}
        summary={editTarget() ? scopeSummaryLine() : undefined}
        footer={
          <>
            <Button variant="secondary" disabled={busy()} onPress={closeScope}>
              {ui.cancel}
            </Button>
            <Button disabled={busy()} onPress={saveScope}>
              {ui.save}
            </Button>
          </>
        }
      >
        {() => (editTarget() ? scopePicker() : null)}
      </Dialog>

      <Dialog
        open={!!renameTarget()}
        title={m.renameTitle}
        size="compact"
        onClose={closeRename}
        footer={
          <>
            <Button variant="secondary" disabled={renameBusy()} onPress={closeRename}>
              {ui.cancel}
            </Button>
            <Button disabled={renameBusy()} onPress={rename}>
              {ui.save}
            </Button>
          </>
        }
      >
        <Field label={m.renameLabel} hint={m.renameHint}>
          <Input
            label={m.renameLabel}
            disabled={renameBusy()}
            value={renameValue()}
            onChange={(v) => {
              renameError.set("");
              renameValue.set(v);
            }}
            onSubmit={rename}
            autoFocus
          />
        </Field>
        {() =>
          renameError() ? (
            <Text class={`text-xs ${DANGER_TEXT}`}>{renameError()}</Text>
          ) : null
        }
      </Dialog>

      <Dialog
        open={!!renewTarget()}
        title={m.renewTitle(renewTarget()?.name ?? "")}
        size="compact"
        onClose={closeRenew}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={renewing()}
              onPress={closeRenew}
            >
              {ui.cancel}
            </Button>
            <Button disabled={renewing()} onPress={renew}>
              {() => (renewing() ? m.renewing : m.renew)}
            </Button>
          </>
        }
      >
        {() => {
          const t = renewTarget();
          if (!t) return null;
          const state = expiryLabel(t, Date.now());
          return (
            <Text
              class={`text-[13px] ${state?.className ?? "text-foreground"}`}
            >
              {m.renewCurrent(state?.text ?? m.permanent)}
            </Text>
          );
        }}
        <ExpiryFields
          selection={renewExpirySelection()}
          minutes={renewMinutes()}
          disabled={renewing()}
          hint={m.renewHint}
          onSelection={(v) => renewExpirySelection.set(v)}
          onMinutes={(v) => renewMinutes.set(v)}
        />
        {() =>
          renewError() ? (
            <Text class={`text-xs ${DANGER_TEXT}`}>{renewError()}</Text>
          ) : null
        }
      </Dialog>

      <Dialog
        open={!!accessTarget()}
        title={m.obtainTitle}
        size="compact"
        onClose={closeAccess}
        footer={
          <>
            <Button variant="secondary" disabled={busy()} onPress={closeAccess}>
              {ui.cancel}
            </Button>
            <Button disabled={busy()} onPress={revealAccess}>
              {m.continue}
            </Button>
          </>
        }
      >
        {() =>
          actionError() ? (
            <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>
              {actionError()}
            </Text>
          ) : null
        }
        {() =>
          accessTarget()?.hasSecret ? (
            <Field label={m.masterPrompt}>
              <Input
                disabled={busy()}
                value={masterPassword()}
                onChange={(v) => {
                  masterPassword.set(v);
                  actionError.set("");
                }}
                masked
                autoFocus
                placeholder={ui.masterPassword}
                onSubmit={revealAccess}
              />
            </Field>
          ) : (
            <Field label={m.legacyPrompt} hint={m.legacyHint}>
              <Input
                disabled={busy()}
                value={savedToken()}
                onChange={(v) => {
                  savedToken.set(v);
                  actionError.set("");
                }}
                masked
                autoFocus
                placeholder={m.tokenPlaceholder}
                onSubmit={revealAccess}
              />
            </Field>
          )
        }
      </Dialog>
      <Dialog
        open={!!diagnoseTarget()}
        title={m.diagnoseTitle(diagnoseTarget()?.name ?? "")}
        size="wide"
        onClose={() => diagnoseTarget.set(null)}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={!diagnosis()}
              onPress={() => {
                if (diagnosis()) void copyText(diagnosis()!.report);
              }}
            >
              {m.diagnoseCopy}
            </Button>
            <Button
              variant="secondary"
              onPress={() => diagnoseTarget.set(null)}
            >
              {ui.close}
            </Button>
          </>
        }
      >
        {() => {
          const d = diagnosis();
          if (!d)
            return (
              <Text class="text-[13px] text-muted-foreground">
                {m.diagnoseRunning}
              </Text>
            );
          return (
            <>
              <View class="flex-row items-center gap-2">
                <Badge
                  tone={
                    d.verdict === "ok"
                      ? "success"
                      : d.verdict === "incomplete"
                        ? "warning"
                        : "danger"
                  }
                >
                  {d.verdict === "ok"
                    ? m.diagnoseVerdictOk
                    : d.verdict === "incomplete"
                      ? m.diagnoseVerdictIncomplete
                      : m.diagnoseVerdictProblem}
                </Badge>
                <Text
                  class="flex-1 text-[13px] font-medium text-foreground"
                  style={{ userSelect: "text" }}
                >
                  {d.conclusion}
                </Text>
              </View>
              <View class="rounded-lg border border-border bg-background px-3 py-2">
                {d.lines.map((line) => (
                  <Text
                    class="font-mono text-xs leading-5 text-foreground"
                    style={{ userSelect: "text" }}
                  >
                    {line}
                  </Text>
                ))}
              </View>
              <Text class="text-xs leading-5 text-muted-foreground">
                {m.diagnoseHint}
              </Text>
            </>
          );
        }}
      </Dialog>
    </Page>
  );
}
