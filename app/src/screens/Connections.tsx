import { compactPreference, connectionView } from "../lib/listView";
import { Popover } from "../ui/Popover";
import { Checkbox } from "../ui/Checkbox";
// 连接页：列表、筛选和行操作。状态在 connections/model.ts，弹窗在 connections/ 下各自的文件里。
import { Text, View } from "../ui/View";
import { type Connection, type Environment, isGuardedEnvironment } from "../lib/api";
import { auditMessages as audit, connectionMessages as m, shellMessages as sm, uiMessages as ui } from "../lib/messages";
import {
  connectionActivity,
  tokenListUnavailable,
  connections,
  page,
  pendingAuditConnection,
  pendingIssue,
  refreshConnectionActivity,
  tokens,
} from "../lib/store";
import { formatTime, recentTime } from "../lib/format";
import { effect } from "../lib/reactive";
import { tokensWithAccess } from "../lib/permissions";
import { Button } from "../ui/Button";
import { PendingText } from "../ui/PendingText";
import { SearchInput } from "../ui/SearchInput";
import { Page } from "../ui/Page";
import { Select } from "../ui/Select";
import { ListEmpty, ListRow, ListSection } from "../ui/List";
import { TypeIcon } from "../ui/TypeIcon";
import { Tooltip } from "../ui/Tooltip";
import { Tag, TAG_SURFACE, TAG_TEXT } from "../ui/Tag";
import { DANGER_TEXT, SUCCESS_TEXT } from "../ui/theme";
import {
  permissionTone,
  permissionLabel,
  UNMARKED_ENVIRONMENT,
  address,
  disabledHop,
} from "./connections/shared";
import { createConnectionsModel } from "./connections/model";
import { ConnectionDialog } from "./connections/ConnectionDialog";
import { ExtraCommandsDialog } from "./connections/ExtraCommandsDialog";
import { MoveConfirmDialog, RevealDialog } from "./connections/RevealDialog";
import { SudoersDialog } from "./connections/SudoersDialog";

// “最近使用”只是辅助信息，不需要像审批那样跟得很紧
const ACTIVITY_POLL_MS = 30000;
// 少于这么多条连接时不提供多选：一两条逐个操作更直接
const MULTI_SELECT_MIN = 2;
// 连接名、环境和权限提醒留在首行。地址与访问记录分行，长名称悬停可读。
const NAME_CLASS = "min-w-0 max-w-[60%] text-[14px] font-semibold line-clamp-1";
const ACCESS_NOTE_CLASS = "min-w-0 text-xs text-muted-foreground line-clamp-1";
// 窄窗口单独一行放搜索和筛选，搜索框占剩余宽度。
const SEARCH_WIDTH_CLASS = "w-[176px]";
export function Connections() {
  const model = createConnectionsModel();
  const { compact, change } = compactPreference();
  const { folded } = connectionView;
  const toggleGroup = (key: string) => {
    const next = new Set(folded());
    if (next.has(key)) next.delete(key);
    else next.add(key);
    folded.set(next);
  };
  const filterCount = () => Number(!!model.permission()) + Number(!!model.environmentFilter());
  effect(() => {
    void refreshConnectionActivity();
    const timer = setInterval(refreshConnectionActivity, ACTIVITY_POLL_MS);
    return () => clearInterval(timer);
  });
  const {
    permissionBusy,
    extraTarget,
    permissionError,
    permissionMenu,
    query,
    permission,
    needsAccess,
    health,
    resetFilters,
    filtered,
    environmentFilter,
    sections,
    selecting,
    selected,
    bulkBusy,
    chosen,
    allShownSelected,
    startSelecting,
    finishSelecting,
    toggleSelected,
    toggleAllSelected,
    bulkSetEnvironment,
    bulkSetEnabled,
    bulkRemove,
    setEnabled,
    dragging,
    dragStart,
    dragOver,
    dragEnd,
    canReorder,
    openDialog,
    remove,
    test,
    filtering,
  } = model;
  // 名称、地址纵向排列，让长地址获得剩余宽度；单击整行编辑，测试和删除收进「⋯」与右键菜单。
  const renderRow = (c: Connection) => (
    <ListRow
      compact={compact()}
      label={ui.editItem(c.name)}
      onPress={() => openDialog(c)}
      actionsLabel={ui.itemActions(c.name)}
      selection={
        selecting()
          ? {
              checked: selected().has(c.id),
              label: m.selectRow(c.name),
              onToggle: () => toggleSelected(c.id),
            }
          : undefined
      }
      reorder={
        // 多选时不拖：行首的位置给了复选框，点整行是勾选
        !selecting() && canReorder(c)
          ? {
              id: c.id,
              hint: m.dragToReorder,
              active: dragging() === c.id,
              onStart: () => dragStart(c.id),
              onOver: dragOver,
              onEnd: (commit) => void dragEnd(commit),
            }
          : undefined
      }
      actions={() => [
        {
          label: m.testConnection,
          disabled: health()[c.id]?.state === "testing",
          onSelect: () => test(c),
        },
        { label: m.editAction, onSelect: () => openDialog(c) },
        { label: ui.duplicateAction, onSelect: () => openDialog(c, true) },
        {
          label: m.viewAudit,
          onSelect: () => {
            pendingAuditConnection.set(c.name);
            page.set("audit");
          },
        },
        null,
        // 多选的入口在行菜单里：平时不为它单独占一行（窗口矮的时候，那一行会把列表往下挤）
        ...(connections().length >= MULTI_SELECT_MIN && !selecting()
          ? [
              {
                label: m.selectMode,
                onSelect: () => {
                  startSelecting();
                  // 从哪一行进来的，多半就是要选它
                  toggleSelected(c.id);
                },
              },
              null,
            ]
          : []),
        {
          label: c.disabled ? m.enableAction : m.disableAction,
          onSelect: () => setEnabled(c, !!c.disabled),
        },
        { label: m.deleteAction, onSelect: () => remove(c) },
      ]}
    >
      <TypeIcon type={c.type} />
      <View class={compact() ? "flex-1 min-w-0 gap-0.5" : "flex-1 min-w-0 gap-1"}>
        <View class="flex-row flex-wrap items-center gap-2">
          <Text
            title={c.name}
            class={`${NAME_CLASS} ${c.disabled ? "text-muted-foreground" : "text-foreground"}`}
          >
            {c.name}
          </Text>
          {c.disabled ? <Tag>{m.disabledTag}</Tag> : null}
          {compact() && !c.disabled && disabledHop(c) ? <Tag tone="warning">{m.disabledByJump}</Tag> : null}
          {/* 升级时改过权限、还没被人看过的连接：打开编辑就能看到改了什么 */}
          {c.sshRetired ? <Tag tone="warning">{m.retiredTag}</Tag> : null}
          {c.environment ? (
            <Tag tone={isGuardedEnvironment(c.environment) ? "warning" : "neutral"}>
              {ui.environmentItems.find((item) => item.value === c.environment)
                ?.title ?? c.environment}
            </Tag>
          ) : null}
          {/* 只在这条连接单独开了、而且它确实能写的时候标出来；总开关开着时每条都一样，不必逐条标 */}
          {c.requireWriteApproval && !c.readonly ? <Tag>{m.approvalTag}</Tag> : null}
        </View>
        <Text
          class="font-mono text-xs text-muted-foreground line-clamp-1"
          tooltip={
            <Tooltip>
              <Text class="text-xs text-popover-foreground">{address(c)}</Text>
            </Tooltip>
          }
        >
          {address(c)}
        </Text>
        <View class={compact() ? "sr-only" : "flex-row flex-wrap items-center gap-x-2 gap-y-1"}>
          {/* 这条连接交给了谁：新建的连接默认不在任何令牌的范围里，这里一眼能看出来 */}
          {() => {
            // 停用优先于“谁能访问”：授权还在，但现在谁也访问不了
            const blocked = disabledHop(c);
            if (blocked)
              return (
                <Text class={ACCESS_NOTE_CLASS}>
                  {blocked.id === c.id ? m.disabledAccess : m.disabledByJump}
                </Text>
              );
            if (tokenListUnavailable()) return null;
            const access = tokensWithAccess(c, tokens());
            return (
              <Text
                class={ACCESS_NOTE_CLASS}
                tooltip={
                  access.length ? (
                    <Tooltip>
                      <View class="gap-1">
                        {access.map((item) => (
                          <Text class="text-xs text-popover-foreground">
                            {m.accessDetail(item.token.name, [
                              ...(item.viaAllConnections ? [m.accessViaAll] : []),
                              ...(item.narrowed ? [m.accessNarrowed] : []),
                              ...(item.restricted ? [m.accessRestricted] : []),
                            ])}
                          </Text>
                        ))}
                      </View>
                    </Tooltip>
                  ) : undefined
                }
              >
                {access.length ? m.accessCount(access.length) : m.accessNone}
              </Text>
            );
          }}
          {/* 有没有人还在用：授权给了几个令牌说明不了这一点，早就没人用的连接可以收回授权 */}
          {() => {
            const all = connectionActivity();
            if (!all || disabledHop(c) || tokenListUnavailable()) return null;
            const used = all[c.id];
            return (
              <>
                <Text class="shrink-0 text-xs text-muted-foreground">·</Text>
                <Text
                  class={`shrink-0 ${ACCESS_NOTE_CLASS}`}
                  title={used ? m.lastUsedBy(used.client, formatTime(used.lastUsedAt)) : undefined}
                >
                  {used ? m.lastUsed(recentTime(used.lastUsedAt)) : m.neverUsed}
                </Text>
              </>
            );
          }}
        </View>
        {c.description && !compact() ? (
          <Text class="text-xs text-muted-foreground line-clamp-1">
            {c.description}
          </Text>
        ) : null}
        {/* 测试结果只存在本次运行的内存里：没测过就不占一行 */}
        {() => {
          const result = health()[c.id];
          if (result?.state === "testing")
            return <span role="status"><PendingText label={ui.testing} /></span>;
          return result ? (
            <Text
              title={result.message}
              class={`text-xs leading-5 line-clamp-2 ${result.state === "error" ? DANGER_TEXT : result.state === "ok" ? SUCCESS_TEXT : "text-muted-foreground"}`}
            >
              {`${result.state === "ok" ? ui.healthOk : ui.healthError}${result.at ? ` · ${result.at}` : ""}${result.message ? ` · ${result.message}` : ""}`}
            </Text>
          ) : null;
        }}
      </View>
      {/* 添加或修改连接后最常做的事，不必进「⋯」菜单找 */}
      <Button
        variant="link"
        size="sm"
        label={m.testAction(c.name)}
        disabled={health()[c.id]?.state === "testing"}
        onPress={() => test(c)}
      >
        {m.testShort}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        label={m.permissionAction(c.name)}
        disabled={permissionBusy()}
        class={`shrink-0 rounded-full ${TAG_SURFACE[permissionTone(c)]}`}
        onPress={() => permissionMenu(c)}
      >
        <Text class={`text-xs ${TAG_TEXT[permissionTone(c)]}`}>
          {permissionLabel(c)} ▾
        </Text>
      </Button>
    </ListRow>
  );

  return (
    <Page
      remember="connections"
      splitToolbar
      title={sm.nav.connections}
      search={
        <>
          <SearchInput
            value={query()}
            onChange={(value) => query.set(value)}
            placeholder={m.search}
            widthClass={SEARCH_WIDTH_CLASS}
          />
          <Popover
            label={audit.filters}
            title={() => filterCount() ? audit.filtersActive(filterCount()) : audit.filters}
            widthClass="w-56"
          >
            <Select
              items={[
                { value: "readonly", title: m.readonly },
                { value: "writable", title: m.writable },
              ]}
              value={permission()}
              onChange={(value) => permission.set(value)}
              placeholder={m.all}
              widthClass="w-full"
            />
            <Select
              items={[
                ...ui.environmentItems.filter((item) => item.value),
                { value: UNMARKED_ENVIRONMENT, title: ui.environmentUnmarked },
              ]}
              value={environmentFilter()}
              onChange={(value) => environmentFilter.set(value)}
              placeholder={m.allEnvironments}
              widthClass="w-full"
            />
            <Checkbox checked={compact()} label={m.compactView} onChange={change} />
          </Popover>
        </>
      }
      actions={<Button onPress={() => openDialog()}>{ui.addConnection}</Button>}
    >
      {() => {
        const pending = needsAccess();
        return pending ? (
          <View class="flex-row flex-wrap items-center gap-3">
            <Text class="flex-1 text-xs leading-5 text-muted-foreground">
              {pending.hasTokens
                ? m.accessNeeded(pending.name)
                : m.accessNeededNoToken(pending.name)}
            </Text>
            <Button
              variant="link"
              size="sm"
              onPress={() => {
                needsAccess.set(null);
                // 还没有令牌就直接开接入向导；已有令牌则去令牌页把它加进某个令牌的范围
                if (!pending.hasTokens) pendingIssue.set(true);
                page.set("tokens");
              }}
            >
              {pending.hasTokens ? m.accessGrant : ui.onboardingAccess}
            </Button>
            <Button
              variant="link"
              size="sm"
              onPress={() => needsAccess.set(null)}
            >
              {m.accessDismiss}
            </Button>
          </View>
        ) : null;
      }}
      {() =>
        permissionError() && !extraTarget() ? (
          <Text class={`text-xs ${DANGER_TEXT}`}>{permissionError()}</Text>
        ) : null
      }
      {/* 列表上方的一行：只在筛选或多选时出现。筛选时是计数、清除筛选和多选入口（“把测试环境的都选上”）；
          没筛选时不占这一行，多选从行尾「⋯」或右键菜单进 */}
      {() =>
        selecting() ? (
          <View class="flex-row flex-wrap items-center gap-x-4 gap-y-2">
            <Text class="text-xs text-muted-foreground">
              {m.selectedCount(chosen().length)}
            </Text>
            <Button variant="link" size="sm" disabled={bulkBusy()} onPress={toggleAllSelected}>
              {allShownSelected() ? m.selectNone : m.selectAll}
            </Button>
            {/* 筛选之后再多选是常见做法（“把测试环境的都选上”）：这里也要能清掉筛选 */}
            {() =>
              filtering() ? (
                <Button variant="link" size="sm" onPress={resetFilters}>
                  {m.reset}
                </Button>
              ) : null
            }
            <View class="flex-1" />
            {/* 选了才有意义的操作：没选时置灰，而不是点了没反应 */}
            <Select
              items={[
                ...ui.environmentItems.filter((item) => item.value),
                { value: UNMARKED_ENVIRONMENT, title: ui.environmentUnmarked },
              ]}
              value={null}
              onChange={(value) =>
                value &&
                void bulkSetEnvironment(
                  value === UNMARKED_ENVIRONMENT ? null : (value as Environment),
                )
              }
              placeholder={m.bulkEnvironment}
              widthClass="w-28"
              disabled={bulkBusy() || !chosen().length}
              required
            />
            <Button
              variant="link"
              size="sm"
              disabled={bulkBusy() || !chosen().some((c) => !c.disabled)}
              onPress={() => void bulkSetEnabled(false)}
            >
              {m.bulkDisable}
            </Button>
            <Button
              variant="link"
              size="sm"
              disabled={bulkBusy() || !chosen().some((c) => c.disabled)}
              onPress={() => void bulkSetEnabled(true)}
            >
              {m.bulkEnable}
            </Button>
            <Button
              variant="dangerLink"
              size="sm"
              disabled={bulkBusy() || !chosen().length}
              onPress={() => void bulkRemove()}
            >
              {m.bulkDelete}
            </Button>
            <Button variant="secondary" size="sm" disabled={bulkBusy()} onPress={finishSelecting}>
              {m.selectDone}
            </Button>
          </View>
        ) : filtering() ? (
          <View class="flex-row items-center gap-4">
            {() =>
              filtering() ? (
                <Text class="text-xs text-muted-foreground">
                  {m.count(filtered().length, connections().length)}
                </Text>
              ) : null
            }
            <View class="flex-1" />
            {() =>
              filtering() && filtered().length ? (
                <Button variant="link" size="sm" onPress={resetFilters}>
                  {m.reset}
                </Button>
              ) : null
            }
            {() =>
              connections().length >= MULTI_SELECT_MIN ? (
                <Button variant="link" size="sm" onPress={startSelecting}>
                  {m.selectMode}
                </Button>
              ) : null
            }
          </View>
        ) : null
      }
      {() => {
        // 每个分段一张卡片：自己起的分组优先，否则连接多了按类型分（规则在 model 的 sections 里）
        const groups = sections();
        return groups.length === 0 ? (
          <ListSection>
            <ListEmpty
              text={connections().length ? m.noMatch : ui.emptyConnections}
              actionLabel={connections().length ? m.reset : ui.addConnection}
              onAction={
                connections().length ? resetFilters : () => openDialog()
              }
            />
          </ListSection>
        ) : (
          groups.map((g) => (
            <ListSection
              title={g.title}
              collapsed={!filtering() && !selecting() && folded().has(g.key)}
              accessory={g.title && !filtering() && !selecting() ? (
                <Button variant="link" size="sm"
                  label={[folded().has(g.key) ? audit.expand : audit.collapse, g.title].join(" ")}
                  onPress={() => toggleGroup(g.key)}>
                  {folded().has(g.key) ? audit.expand : audit.collapse}
                </Button>
              ) : undefined}
              subtitle={
                !g.title
                  ? undefined
                  : g.category
                    ? m.groupSubtitle(g.category, g.items.length)
                    : m.groupCount(g.items.length)
              }
            >
              {g.items.map(renderRow)}
            </ListSection>
          ))
        );
      }}
      <ConnectionDialog model={model} />
      <ExtraCommandsDialog model={model} />
      <RevealDialog model={model} />
      <MoveConfirmDialog model={model} />
      <SudoersDialog model={model} />
    </Page>
  );
}
