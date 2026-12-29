import { computed } from "../lib/reactive";
import { onCleanup } from "solid-js";
// 审计页：按 AI / 连接 / 结果筛选，分页看每一次访问。
import { WorkReviewDialog } from "../ui/WorkReview";
import { reviewMessages as review } from "../lib/messages";
import { Text, View } from "../ui/View";
import { unreadDenials, markDenialsRead } from "../lib/auditActivity";
import { formatTime, networkErrorSummary } from "../lib/format";
import {
  connectionSearch,
  connections,
  page,
  tokens,
} from "../lib/store";
import {
  auditMessages as m,
  activityMessages as am,
  shellMessages as sm,
  uiMessages as ui,
} from "../lib/messages";
import { copyText } from "../lib/clipboard";
import { Badge } from "../ui/Badge";
import { Checkbox } from "../ui/Checkbox";
import { Chip } from "../ui/Chip";
import { Popover } from "../ui/Popover";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { SearchInput } from "../ui/SearchInput";
import { Input } from "../ui/Input";
import { Page } from "../ui/Page";
import { Select } from "../ui/Select";
import { ListEmpty, ListRow, ListSection } from "../ui/List";
import { DANGER_TEXT, WARNING_TEXT } from "../ui/theme";
import { Tag } from "../ui/Tag";

import {
  createAuditModel,
  ADMIN_ACTOR,
  ALL_ACTORS,
  CUSTOM_RANGE,
  RANGES,
  SEARCH_WIDTH_CLASS,
  FILTER_PANEL_WIDTH,
  STATUS_TONE,
  displayStatus,
  STATUS_ITEMS,
  STATUS_TEXT,
  resultLabel,
  resultStatus,
  STATUS_TAG,
  groupByDay,
  groupByTask,
  groupSubtitle,
  rowSummary,
  meta,
  formatDuration,
  DETAIL_CELL,
  DETAIL_LABEL,
  isSlow,
} from "./audit/model";

export function Audit() {
  // 状态和操作在 audit/model.ts；这里只有界面
  const {
    reviewOpen,
    selectedToken,
    selectedTask,
    taskSummary,
    collapsedKeys,
    client,
    actor,
    connection,
    status,
    slowOnly,
    operation,
    pageNo,
    total,
    items,
    loading,
    search,
    range,
    rangeStart,
    rangeEnd,
    rangeError,
    environment,
    showConnectionActivity,
    loadError,
    filtering,
    chips,
    resetFilters,
    detail,
    pageCount,
    load,
    filter,
    taskSummaryText,
    toggleCollapsed,
    exportCurrent,
  } = createAuditModel();
  // 跟随屏幕上的任务顺序，跳过收起的任务，翻看详情不会重排原始列表。
  const visible = computed(() => !detail() ? [] : groupByDay(items()).flatMap((day) =>
    groupByTask(day.items).flatMap((group) => collapsedKeys().has(group.key) ? [] : group.items),
  ));
  const index = computed(() => visible().findIndex((item) => item.id === detail()?.id));
  const rows = new Map<ReturnType<typeof items>[number]["id"], HTMLDivElement>();
  function navigate(step: -1 | 1) {
    if (index() < 0) return;
    const next = visible()[index() + step];
    if (!next) return;
    detail.set(next);
    rows.get(next.id)?.scrollIntoView?.({ block: "nearest" });
  }
  return (
    <Page
      remember="audit"
      contentReady={!loading()}
      title={sm.nav.audit}
      search={
        <SearchInput
          value={search()}
          onChange={(value) => search.set(value)}
          placeholder={m.search}
          widthClass={SEARCH_WIDTH_CLASS}
        />
      }
      actions={
        <>
          <Popover
            label={m.filters}
            title={() => (chips().length ? m.filtersActive(chips().length) : m.filters)}
            widthClass={FILTER_PANEL_WIDTH}
          >
            {/* 两列：六个下拉排成三行，面板不至于比列表还高；时间放最后，指定日期的两个框紧跟在它下面 */}
            <div class="grid grid-cols-2 gap-2">
              <Select
                items={[
                  { value: ADMIN_ACTOR, title: m.admin },
                  { value: ALL_ACTORS, title: m.allEvents },
                  ...tokens().map((t) => ({ value: t.id, title: t.name })),
                ]}
                value={
                  actor() === "admin"
                    ? ADMIN_ACTOR
                    : actor() === "all"
                      ? ALL_ACTORS
                      : (selectedToken()?.id ?? null)
                }
                onChange={(value) => {
                  const t = tokens().find((item) => item.id === value);
                  actor.set(
                    value === ADMIN_ACTOR
                      ? "admin"
                      : value === ALL_ACTORS
                        ? "all"
                        : "ai",
                  );
                  selectedToken.set(t ? { id: t.id, name: t.name } : null);
                  selectedTask.set(null);
                  client.set(null);
                  void load(1);
                }}
                placeholder={m.ai}
                widthClass="w-full"
              />
              <Select
                items={connections().map((c) => ({ value: c.name, title: c.name }))}
                value={connection()}
                onChange={filter(connection)}
                placeholder={review.allConnections}
                widthClass="w-full"
              />
              <Select
                items={ui.environmentItems.filter((item) => item.value)}
                value={environment()}
                onChange={filter(environment)}
                placeholder={m.allEnvironments}
                widthClass="w-full"
              />
              <Select
                items={[
                  { value: "read", title: m.readOperations },
                  { value: "write", title: m.writeOperations },
                ]}
                value={operation()}
                onChange={(value) => {
                  operation.set(value as "read" | "write" | null);
                  void load(1);
                }}
                placeholder={m.allOperations}
                widthClass="w-full"
              />
              <Select
                items={STATUS_ITEMS}
                value={status()}
                onChange={filter(status)}
                placeholder={m.allResults}
                widthClass="w-full"
              />
              <Select
                items={RANGES}
                value={range()}
                onChange={filter(range)}
                placeholder={m.allTime}
                widthClass="w-full"
              />
            </div>
            {() =>
              range() === CUSTOM_RANGE ? (
                <View class="flex-row items-center gap-2">
                  <View class="flex-1">
                    <Input
                      label={m.rangeStart}
                      value={rangeStart()}
                      placeholder={review.datePlaceholder}
                      invalid={!!rangeError()}
                      onChange={(value) => {
                        rangeStart.set(value);
                        void load(1);
                      }}
                    />
                  </View>
                  <Text class="text-xs text-muted-foreground">{m.rangeTo}</Text>
                  <View class="flex-1">
                    <Input
                      label={m.rangeEnd}
                      value={rangeEnd()}
                      placeholder={review.datePlaceholder}
                      invalid={!!rangeError()}
                      onChange={(value) => {
                        rangeEnd.set(value);
                        void load(1);
                      }}
                    />
                  </View>
                </View>
              ) : null
            }
            {() =>
              rangeError() ? (
                <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>{rangeError()}</Text>
              ) : null
            }
            <Checkbox
              checked={slowOnly()}
              label={m.slowFilter}
              onChange={(checked) => {
                slowOnly.set(checked);
                void load(1);
              }}
            />
            <Checkbox
              checked={showConnectionActivity()}
              label={m.showConnectionActivity}
              onChange={(checked) => {
                showConnectionActivity.set(checked);
                void load(1);
              }}
            />
          </Popover>
          <Button
            variant="secondary"
            size="md"
            onPress={() => reviewOpen.set(true)}
          >
            {review.title}
          </Button>
          <Button
            variant="secondary"
            size="md"
            // 加载失败时可见记录与当前筛选可能对不上，先重试成功再导出
            disabled={loading() || items().length === 0 || !!loadError()}
            onPress={() => void exportCurrent()}
          >
            {m.exportAction}
          </Button>
          <Button
            variant="ghost"
            label={m.refresh}
            class="w-8"
            disabled={loading()}
            onPress={() => load()}
          >
            ↻
          </Button>
        </>
      }
    >
      {() =>
        unreadDenials() > 0 ? (
          <View class="flex-row flex-wrap items-center gap-3">
            <Text class={`flex-1 text-xs ${WARNING_TEXT}`}>
              {m.unread(unreadDenials())}
            </Text>
            <Button
              variant="link"
              size="sm"
              onPress={() => {
                resetFilters(false);
                status.set("denied");
                void load(1);
                // 点开看了就算读过，不必再回来点一次「标为已读」；之后新来的拒绝仍会重新计数
                void markDenialsRead();
              }}
            >
              {m.showDenied}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onPress={() => void markDenialsRead()}
            >
              {m.markRead}
            </Button>
          </View>
        ) : null
      }
      {() =>
        selectedToken() ? (
          <View class="flex-row items-center justify-between gap-3">
            <Text class="flex-1 text-xs text-muted-foreground">
              {am.filter(selectedToken()!.name)}
            </Text>
            <Button
              variant="link"
              size="sm"
              onPress={() => {
                selectedToken.set(null);
                void load(1);
              }}
            >
              {am.clearFilter}
            </Button>
          </View>
        ) : null
      }
      {() =>
        selectedTask() ? (
          <View class="flex-row items-center justify-between gap-3">
            <View class="flex-1 gap-0.5">
              <Text class="text-xs text-muted-foreground line-clamp-1">
                {m.taskFilter(taskSummary()?.title || selectedTask()!.title)}
              </Text>
              {() =>
                taskSummary() ? (
                  <Text
                    class={`text-xs ${taskSummary()!.denied || taskSummary()!.errors || taskSummary()!.unknown ? WARNING_TEXT : "text-muted-foreground"}`}
                  >
                    {taskSummaryText(taskSummary()!)}
                  </Text>
                ) : null
              }
            </View>
            <Button
              variant="link"
              size="sm"
              onPress={() => {
                selectedTask.set(null);
                taskSummary.set(null);
                void load(1);
              }}
            >
              {m.clearTaskFilter}
            </Button>
          </View>
        ) : null
      }
      {() =>
        !chips().length && items().length ? (
          <View class="flex-row items-center gap-2">
            {(["denied", "error"] as const).map((value) => (
              <Button variant="secondary" size="sm" onPress={() => filter(status)(value)}>
                {value === "denied" ? m.quickDenied : m.quickErrors}
              </Button>
            ))}
            <Button variant="secondary" size="sm" onPress={() => {
              operation.set("write");
              void load(1);
            }}>{m.quickWrites}</Button>
          </View>
        ) : chips().length ? (
          <View class="flex-row flex-wrap items-center gap-1.5">
            {chips().map((chip) => (
              <Chip
                title={chip.title}
                removeLabel={m.removeFilter(chip.title)}
                onRemove={() => {
                  chip.clear();
                  void load(1);
                }}
              />
            ))}
            <Button variant="link" size="sm" onPress={() => resetFilters()}>
              {m.clearFilters}
            </Button>
          </View>
        ) : null
      }
      {() =>
        operation() === "write" ? (
          <Text class="text-xs text-muted-foreground">
            {m.writeOperationsHint}
          </Text>
        ) : null
      }
      {() =>
        loadError() ? (
          <View class="gap-2">
            <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>
              {loadError()}
            </Text>
            <Button
              variant="secondary"
              size="sm"
              disabled={loading()}
              onPress={() => load()}
            >
              {m.retry}
            </Button>
          </View>
        ) : null
      }
      {() =>
        items().length === 0 ? (
          <ListSection>
            <ListEmpty
              text={
                loading()
                  ? m.loading
                  : filtering()
                    ? m.noMatch
                    : m.noExecutionEvents
              }
            />
          </ListSection>
        ) : (
          groupByDay(items()).map((g) => (
            <View class="gap-3">
              {/* 天是外层层级，画成小号灰字；任务 / 连续操作才是卡片标题 */}
              <View class="flex-row items-baseline gap-2 px-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  {g.label}
                </Text>
                <Text class="text-xs text-muted-foreground">{m.dayCount(g.items.length)}</Text>
              </View>
              {groupByTask(g.items).map((grp) => {
                const collapsed = () => collapsedKeys().has(grp.key);
                return (
                  <ListSection
                    title={grp.title}
                    subtitle={grp.title ? groupSubtitle(grp) : undefined}
                    collapsed={collapsed()}
                    accessory={
                      grp.title ? (
                        <View class="flex-row items-center gap-3">
                          {grp.task ? (
                            <Button
                              variant="link"
                              size="sm"
                              label={`${m.onlyTask} ${grp.task.title}`}
                              onPress={() => {
                                selectedTask.set(grp.task!);
                                taskSummary.set(null);
                                void load(1);
                              }}
                            >
                              {m.onlyTask}
                            </Button>
                          ) : null}
                          <Button
                            variant="link"
                            size="sm"
                            label={`${collapsed() ? m.expand : m.collapse} ${grp.title}`}
                            onPress={() => toggleCollapsed(grp.key)}
                          >
                            {collapsed() ? m.expand : m.collapse}
                          </Button>
                        </View>
                      ) : undefined
                    }
                  >
                    {grp.items.map((a) => (
                      <ListRow compact onPress={() => detail.set(a)}
                        highlighted={detail()?.id === a.id}
                        rowRef={(node) => {
                          rows.set(a.id, node);
                          onCleanup(() => { if (rows.get(a.id) === node) rows.delete(a.id); });
                        }}
                      >
                        <View class="flex-1 gap-0.5">
                          <Text class="font-mono text-xs text-foreground line-clamp-1">
                            {a.content}
                          </Text>
                          {/* 结果放在第二行开头，不单独占一列：绝大多数是“成功”，一列灰字只会把命令挤离行首；
                              拒绝、失败、结果未知是带色的标签，在一片灰字里自己会跳出来。 */}
                          <View class="flex-row items-center gap-2">
                            {STATUS_TAG[resultStatus(a)] ? (
                              <Tag
                                shape="pill"
                                tone={STATUS_TAG[resultStatus(a)] ?? undefined}
                                strong={a.status !== "ok"}
                              >
                                {resultLabel(a)}
                              </Tag>
                            ) : (
                              <Text class={`shrink-0 text-xs ${STATUS_TEXT[resultStatus(a)]}`}>
                                {resultLabel(a)}
                              </Text>
                            )}
                            {isSlow(a) ? (
                              <Tag shape="pill" tone="warning" strong>
                                {m.slowBadge}
                              </Tag>
                            ) : null}
                            <Text class="flex-1 text-xs text-muted-foreground line-clamp-1">
                              {meta(a, grp.titleNamesClient)}
                            </Text>
                          </View>
                          {a.approvedAt ? (
                            <Text class="text-xs text-muted-foreground">
                              {m.approved}
                            </Text>
                          ) : null}
                          {a.status !== "ok" && a.message ? (
                            // 结果徽标已经带色；说明再整行上色，连续几条失败时整屏都是红的
                            <Text class="text-xs line-clamp-1 text-muted-foreground">
                              {networkErrorSummary(a.message)}
                            </Text>
                          ) : null}
                        </View>
                        <Text class="w-16 text-right font-mono text-xs text-muted-foreground">
                          {formatTime(a.ts).slice(11)}
                        </Text>
                      </ListRow>
                    ))}
                  </ListSection>
                );
              })}
            </View>
          ))
        )
      }
      <View class="flex-row items-center gap-3">
        <Text class="text-xs text-muted-foreground">
          {() => m.pageSummary(total(), pageNo(), pageCount())}
        </Text>
        {/* 只有一页时不摆两个永远点不了的按钮 */}
        {() =>
          pageCount() > 1 ? (
            <View class="flex-row items-center gap-3">
              <Button
                variant="secondary"
                size="sm"
                disabled={pageNo() <= 1 || loading()}
                onPress={() => load(pageNo() - 1)}
              >
                {m.prevPage}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={pageNo() >= pageCount() || loading()}
                onPress={() => load(pageNo() + 1)}
              >
                {m.nextPage}
              </Button>
            </View>
          ) : null
        }
      </View>

      <Dialog
        open={!!detail()}
        inspector
        scrollKey={detail()?.id}
        onNavigate={navigate}
        title={m.detailTitle}
        size="wide"
        onClose={() => detail.set(null)}
        footer={
          <>
            <View class="mr-auto flex-row items-center gap-1">
              <Button variant="secondary" size="sm" label={m.previousEntry} disabled={index() <= 0} onPress={() => navigate(-1)}>↑</Button>
              <Text class="text-xs text-muted-foreground tabular-nums">{index() + 1} / {visible().length}</Text>
              <Button variant="secondary" size="sm" label={m.nextEntry} disabled={index() < 0 || index() >= visible().length - 1} onPress={() => navigate(1)}>↓</Button>
            </View>
            <Button
              variant="secondary"
              onPress={() => {
                if (detail()) void copyText(detail()!.content);
              }}
            >
              {m.copy}
            </Button>
            {() =>
              detail()?.connection &&
              connections().some((c) => c.name === detail()!.connection) ? (
                <Button
                  variant="secondary"
                  onPress={() => {
                    connectionSearch.set(detail()!.connection);
                    detail.set(null);
                    page.set("connections");
                  }}
                >
                  {m.openConnection}
                </Button>
              ) : null
            }
            <Button onPress={() => detail.set(null)}>{ui.close}</Button>
          </>
        }
      >
        {() => {
          const a = detail();
          if (!a) return null;
          const meta: [string, string][] = [
            [m.detailTime, formatTime(a.ts)],
            [a.via === "app" ? m.detailOperator : m.detailClient, a.client],
            [
              m.detailVia,
              a.via === "cli"
                ? m.viaCli
                : a.via === "app"
                  ? m.viaApp
                  : a.via.toUpperCase(),
            ],
            [review.connectionLabel, a.connection],
            [
              m.detailEnvironment,
              ui.environmentItems.find((item) => item.value && item.value === a.environment)
                ?.title ?? "",
            ],
            [m.rowsLabel, rowSummary(a)],
            [
              m.detailDuration,
              a.duration_ms == null ? "" : formatDuration(a.duration_ms),
            ],
          ];
          if (a.taskTitle || a.taskId)
            meta.push([m.taskLabel, a.taskTitle || a.taskId || ""]);
          return (
            <>
              {/* 两列的标签-值：流式排成一行时字段长短不一，结果常被挤到下一行 */}
              <View class="flex-row flex-wrap gap-y-1.5">
                <View class={DETAIL_CELL}>
                  <Text class={DETAIL_LABEL}>{m.detailResult}</Text>
                  <Badge tone={STATUS_TONE[resultStatus(a)]}>
                    {resultLabel(a)}
                  </Badge>
                </View>
                {meta
                  .filter(([, v]) => !!v)
                  .map(([k, v]) => (
                    <View class={DETAIL_CELL}>
                      <Text class={DETAIL_LABEL}>{k}</Text>
                      <Text class="flex-1 text-xs text-foreground line-clamp-1">
                        {v}
                      </Text>
                    </View>
                  ))}
              </View>
              {a.taskId ? (
                <Text class="text-[11px] text-muted-foreground">{`${a.taskId} · ${m.taskSelfReported}`}</Text>
              ) : null}
              <Text class="text-xs text-muted-foreground">{m.detailContent}</Text>
              <View class="rounded-lg border border-border bg-background px-3 py-2">
                <Text
                  class="whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-xs leading-5 text-foreground"
                  style={{ userSelect: "text" }}
                >
                  {a.content}
                </Text>
              </View>
              {displayStatus(a) === "unknown" && !a.message ? (
                <Text class={`text-[13px] ${WARNING_TEXT}`}>
                  {m.unknownHint}
                </Text>
              ) : null}
              {a.approvedAt ? (
                <Text class="text-xs text-muted-foreground">{`${m.approved} · ${formatTime(a.approvedAt)}`}</Text>
              ) : null}
              {a.message ? (
                <>
                  <Text class="text-xs text-muted-foreground">{ui.description}</Text>
                  {/* 能归类的错误先给中文结论，驱动原文留在下面供排查 */}
                  {networkErrorSummary(a.message) !== a.message ? (
                    <Text class={`text-[13px] ${STATUS_TEXT[resultStatus(a)]}`}>
                      {networkErrorSummary(a.message)}
                    </Text>
                  ) : null}
                  <Text
                    class={
                      networkErrorSummary(a.message) !== a.message
                        ? "font-mono text-xs leading-5 text-muted-foreground"
                        : // 说明的颜色跟着上面的结果走：拒绝是提醒色，失败才是红色，不能结果一个色、原因另一个色
                          `text-[13px] ${a.status === "ok" ? "text-foreground" : STATUS_TEXT[resultStatus(a)]}`
                    }
                    style={{ userSelect: "text" }}
                  >
                    {a.message}
                  </Text>
                </>
              ) : null}
            </>
          );
        }}
      </Dialog>
      <WorkReviewDialog
        open={reviewOpen()}
        onClose={() => reviewOpen.set(false)}
        onOpenTask={(task) => {
          // 回顾只给汇总；要看某个需求的每一步，落到列表已有的「只看此任务」
          reviewOpen.set(false);
          resetFilters(false);
          selectedTask.set(task);
          taskSummary.set(null);
          void load(1);
        }}
      />
    </Page>
  );
}
