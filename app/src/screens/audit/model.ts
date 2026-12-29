import { viewSession, scrollPositions } from "../../lib/listView";
import { onCleanup } from "solid-js";
// 审计页的全部状态和操作（不含界面）：筛选、分页、自动刷新、任务汇总、导出，以及记录的分组和显示用的纯函数。
// 界面在 screens/Audit.tsx。
import { reviewMessages as review } from "../../lib/messages";
import { effect, signal } from "../../lib/reactive";
import { keymap } from "../../lib/keymap";
import {
  admin,
  type AuditItem,
  type AuditStatus,
  type TaskSummary,
} from "../../lib/api";
import { formatTime } from "../../lib/format";
import { latestOnly } from "../../lib/latest";
import {
  page,
  pendingAuditConnection,
  pendingAuditToken,
} from "../../lib/store";
import {
  auditMessages as m,
  uiMessages as ui,
} from "../../lib/messages";
import { pickSavePath } from "../../lib/pickFile";
import { toast, toastError } from "../../lib/store";
import { type BadgeTone } from "../../ui/Badge";
import { dateText, reviewDates } from "../../lib/workReview";
import { DANGER_TEXT, WARNING_TEXT } from "../../ui/theme";
import { type TagTone } from "../../ui/Tag";

export const PAGE_SIZE = 50;
// 接入请求单独归组，不能把一次握手算成一次远端执行。
export const isConnectionActivity = (a: AuditItem) => a.connectionActivity === true;
export const isExecution = (a: AuditItem) =>
  ["query", "command", "exec"].includes(a.action ?? "");
export const ADMIN_ACTOR = "__admin";
export const ALL_ACTORS = "__all";
// 审计是实时日志：停在第 1 页时定时静默拉一次，有新记录才重画
export const AUTO_REFRESH_MS = 5000;
export const SEARCH_DELAY_MS = 350;
export const HOUR_MS = 60 * 60 * 1000;
// 时间筛选里“指定日期”那一项：不是按小时往回算，而是用下面两个日期框
export const CUSTOM_RANGE = "custom";
export const RANGES = [
  { value: "hour", title: m.hour },
  { value: "day", title: m.day },
  { value: "week", title: m.week },
  { value: CUSTOM_RANGE, title: m.customRange },
];
export const RANGE_HOURS: Record<string, number> = { hour: 1, day: 24, week: 168 };
export const WEEKDAYS = m.weekdays;
// 没带任务的调用按同一令牌的空闲间隔分段：超过这个间隔就算另一段连续操作
export const ACTIVITY_GAP_MS = 10 * 60 * 1000;
// 标题一行要放下搜索、筛选和三个操作：最窄的窗口里搜索框收窄，宽一点就恢复常规宽度
export const SEARCH_WIDTH_CLASS = "w-[128px] min-[860px]:w-[208px]";
// 筛选面板：两列下拉各能放下最长的一项（“写入 / 待核实操作”），最窄窗口里也不伸出窗口
export const FILTER_PANEL_WIDTH = "w-[340px]";
// 慢查询阈值：超过它的记录加标记，结果筛选里也能只看它们
export const SLOW_QUERY_MS = 5000;

export const STATUS_LABEL: Record<AuditStatus, string> = m.resultLabels;
export const STATUS_TONE: Record<AuditStatus, BadgeTone> = {
  ok: "success",
  denied: "warning",
  error: "danger",
  pending: "muted",
  unknown: "warning",
  awaiting_approval: "warning",
};
// 执行中的记录超过最大超时还没结果，网关也没重启来标记它，就按结果未知对待
export const MAX_PENDING_MS = 600 * 1000 + 60 * 1000;
export const displayStatus = (a: AuditItem): AuditStatus =>
  a.status === "pending" && Date.now() - Date.parse(a.ts) > MAX_PENDING_MS
    ? "unknown"
    : a.status;
export const STATUS_ITEMS = (Object.keys(STATUS_LABEL) as AuditStatus[]).map((s) => ({
  value: s,
  title: STATUS_LABEL[s],
}));

export const STATUS_TEXT: Record<AuditStatus, string> = {
  ok: "text-muted-foreground",
  denied: WARNING_TEXT,
  error: DANGER_TEXT,
  pending: "text-muted-foreground",
  unknown: WARNING_TEXT,
  awaiting_approval: WARNING_TEXT,
};
// 常规放行不加色块，只有异常结果增加底色以便扫描密集日志。
// 结果标签：命令跑了但退出码非零（AI 拿到了输出）和“根本没执行成”分开，前者用提醒色而不是失败的红色
export const ranNonzero = (a: AuditItem) =>
  a.status === "error" && a.outcome === "exit_nonzero";
export const resultLabel = (a: AuditItem) =>
  a.status === "ok" && a.outcome === "no_match"
    ? m.noMatchResult
    : ranNonzero(a)
      ? m.exitNonzeroResult
      : STATUS_LABEL[displayStatus(a)];
export const resultStatus = (a: AuditItem): AuditStatus =>
  ranNonzero(a) ? "unknown" : displayStatus(a);
// 成功没有标签（null）：就是一行灰字。执行中灰底等它完成；结果未知用提醒色，提醒先核查远端
export const STATUS_TAG: Record<AuditStatus, TagTone | null> = {
  ok: null,
  denied: "warning",
  error: "danger",
  awaiting_approval: "warning",
  pending: "neutral",
  unknown: "warning",
};

/** 按本地日期分组的标题：今天 / 昨天 / 11月3日 周一（跨年带年份） */
export function dayLabel(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const startOf = (x: Date) =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86400000);
  if (days === 0) return review.presets.today;
  if (days === 1) return review.presets.yesterday;
  const year =
    d.getFullYear() === now.getFullYear() ? "" : m.yearPrefix(d.getFullYear());
  return m.dayTitle(year, d.getMonth() + 1, d.getDate(), WEEKDAYS[d.getDay()]);
}

/** 相邻同一天的记录归一组（列表本来就按时间倒序） */
export function groupByDay(
  items: AuditItem[],
): { label: string; items: AuditItem[] }[] {
  const groups: { label: string; items: AuditItem[] }[] = [];
  for (const a of items) {
    const label = dayLabel(a.ts);
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(a);
    else groups.push({ label, items: [a] });
  }
  return groups;
}

/** 一天之内的一个组：AI 自述的任务、同一令牌的连续操作，或不分组的管理员事件（无标题） */
export interface AuditGroup {
  key: string;
  title?: string;
  /** 标题里已经带着令牌名（按令牌分段的组）；任务组的标题是任务名，不带。 */
  titleNamesClient?: boolean;
  task?: { id: string; title: string; tokenId: string };
  items: AuditItem[];
}

/**
 * 天内再按任务归组。任务 id 由 AI 生成、只在令牌内唯一，所以键是 令牌:任务；同一任务的记录
 * 即使被别的工具的操作隔开也合成一组，位置取最新一条。没带任务的按令牌和空闲间隔分段。
 */
export function groupByTask(items: AuditItem[]): AuditGroup[] {
  const groups: AuditGroup[] = [];
  const tasks = new Map<string, AuditGroup>();
  const runs = new Map<string, AuditGroup>();
  for (const a of items) {
    if (a.taskId && a.tokenId) {
      const key = `task:${a.tokenId}:${a.taskId}`;
      let g = tasks.get(key);
      if (!g) {
        const title = a.taskCurrentTitle || a.taskTitle || a.taskId;
        g = {
          key,
          title,
          task: { id: a.taskId, title, tokenId: a.tokenId },
          items: [],
        };
        tasks.set(key, g);
        groups.push(g);
      }
      g.items.push(a);
      continue;
    }
    if (a.tokenId) {
      const connectionActivity = isConnectionActivity(a);
      const runKey = `${a.tokenId}:${connectionActivity ? "connection" : "operation"}`;
      const run = runs.get(runKey);
      const prev = run?.items[run.items.length - 1];
      if (
        run &&
        prev &&
        Date.parse(prev.ts) - Date.parse(a.ts) <= ACTIVITY_GAP_MS
      ) {
        run.items.push(a);
      } else {
        const g: AuditGroup = {
          key: "",
          title: connectionActivity
            ? m.connectionActivity(a.client)
            : m.segment(a.client),
          titleNamesClient: true,
          items: [a],
        };
        runs.set(runKey, g);
        groups.push(g);
      }
      continue;
    }
    const last = groups[groups.length - 1];
    if (last && !last.title) last.items.push(a);
    else groups.push({ key: "", items: [a] });
  }
  // 段和无标题组用最旧一条的 id 做键：自动刷新来了新记录，折叠状态仍能对上
  for (const g of groups)
    if (!g.key) g.key = `run:${g.items[g.items.length - 1].id}`;
  return groups;
}

/** 组标题右侧：次数 · 时间跨度 · 拒绝数（有才显示） */
export function groupSubtitle(g: AuditGroup): string {
  const minute = (a: AuditItem) => formatTime(a.ts).slice(11, 16);
  const newest = minute(g.items[0]);
  const oldest = minute(g.items[g.items.length - 1]);
  const denied = g.items.filter((a) => a.status === "denied").length;
  const executions = g.items.filter(isExecution).length;
  const connections = g.items.filter(isConnectionActivity).length;
  const other = g.items.length - executions - connections;
  return [
    executions ? m.taskCount(executions) : "",
    connections ? m.connectionActivityCount(connections) : "",
    other ? m.otherActivityCount(other) : "",
    newest === oldest ? newest : `${oldest} – ${newest}`,
    denied ? m.deniedCount(denied) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** 静默刷新用的页面指纹：id 加状态加耗时，足以察觉新记录和原地更新 */
export const pageSignature = (list: AuditItem[]) =>
  list
    .map(
      (a) =>
        `${a.id}:${a.status}:${a.duration_ms ?? ""}:${a.taskCurrentTitle ?? ""}`,
    )
    .join(",");

/** Old rows without semantics stay neutral rather than claiming an affected-row count. */
export function rowSummary(a: AuditItem): string {
  if (a.rows == null || a.rows_kind === "none") return "";
  return a.rows_kind === "returned"
    ? m.returnedRows(a.rows)
    : a.rows_kind === "affected"
      ? m.affectedRows(a.rows)
      : m.resultCount(a.rows);
}
/** 第二行：谁 · 从哪 · 对哪个连接 · 结果 · 行数 · 耗时 */
/**
 * 列表行第二行的元信息。`clientInTitle`：这一行所在的分组标题已经写着令牌名（“某令牌 · 连续操作”），
 * 行里就不再重复——一组里每行都以同一个名字开头，真正不同的入口、连接和行数反而被挤到后面。
 */
export function meta(a: AuditItem, clientInTitle = false): string {
  // 管理员操作没有连接，先排除空字段，避免悬空的分隔符。
  const entry =
    a.via === "app"
      ? m.viaApp
      : a.via === "cli"
        ? m.viaCli
        : a.via.toUpperCase();
  const parts = [clientInTitle ? "" : a.client, entry, a.connection].filter((value) =>
    value?.trim(),
  );
  if (rowSummary(a)) parts.push(rowSummary(a));
  if (a.duration_ms != null) parts.push(formatDuration(a.duration_ms));
  return parts.join(" · ");
}

/** 毫秒以下保留原样，超过一秒按秒显示，慢查询一眼能看出量级 */
export function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}
// 详情弹窗的元数据：两列，标签定宽，值对齐
export const DETAIL_CELL = "w-1/2 flex-row items-center gap-2 pr-4";
export const DETAIL_LABEL = "w-12 text-xs text-muted-foreground";
export const isSlow = (a: AuditItem) => (a.duration_ms ?? 0) >= SLOW_QUERY_MS;

function createAuditFilters() {
  const selectedToken = signal<{ id: string; name: string } | null>(null);
  // 「只看此任务」：带上令牌 id，因为任务 id 跨令牌可能重复
  const selectedTask = signal<{
    id: string;
    title: string;
    tokenId: string;
  } | null>(null);
  const collapsedKeys = signal<Set<string>>(new Set());
  const client = signal<string | null>(null);
  const actor = signal<"ai" | "admin" | "all">("ai");
  // 从连接页的「查看审计记录」过来时带着连接名
  const connection = signal<string | null>(null);
  const status = signal<string | null>(null);
  const slowOnly = signal(false);
  const operation = signal<"read" | "write" | null>(null);
  const pageNo = signal(1);
  const search = signal("");
  const showConnectionActivity = signal(false);
  const range = signal<string | null>(null);
  // 指定日期：两个框默认都是今天，改到合法才发请求
  const rangeStart = signal(dateText(new Date()));
  const rangeEnd = signal(dateText(new Date()));
  const environment = signal<string | null>(null);
  return {
    selectedToken, selectedTask, collapsedKeys, client, actor, connection,
    status, slowOnly, operation, pageNo, search, range, rangeStart, rangeEnd,
    environment, showConnectionActivity,
  };
}

const filters = new WeakMap<object, ReturnType<typeof createAuditFilters>>();

/** 审计页的全部状态和操作。在页面里创建一次，界面从它取用。 */
export function createAuditModel() {
  const reviewOpen = signal(false);
  const initialToken = pendingAuditToken();
  pendingAuditToken.set(null);
  const initialConnection = pendingAuditConnection();
  pendingAuditConnection.set(null);
  const session = viewSession;
  if (initialToken || initialConnection) {
    filters.delete(session);
    scrollPositions.delete("audit");
  }
  const state = filters.get(session) ?? createAuditFilters();
  filters.set(session, state);
  const {
    selectedToken, selectedTask, collapsedKeys, client, actor, connection,
    status, slowOnly, operation, pageNo, search, range, rangeStart, rangeEnd,
    environment, showConnectionActivity,
  } = state;
  if (initialToken) selectedToken.set(initialToken);
  if (initialConnection) connection.set(initialConnection);
  const appliedSearch = signal(search());
  const taskSummary = signal<TaskSummary | null>(null);
  const total = signal(0);
  const items = signal<AuditItem[]>([]);
  const loading = signal(false);
  const rangeError = signal("");
  /**
   * 时间筛选换成发给网关的起止时间。指定日期按本地日历算：结束那天整天都算在内。
   * 日期没填对时返回 null——这时不发请求，保留屏幕上已有的结果，等用户改对。
   */
  const timeWindow = (): { since?: string; until?: string } | null => {
    if (range() !== CUSTOM_RANGE)
      return {
        since: range()
          ? new Date(Date.now() - RANGE_HOURS[range()!] * HOUR_MS).toISOString()
          : undefined,
      };
    try {
      return reviewDates(rangeStart().trim(), rangeEnd().trim());
    } catch {
      return null;
    }
  };
  const loadError = signal("");
  let lastSearch = search();
  const filtering = () =>
    !!(
      showConnectionActivity() ||
      actor() !== "ai" ||
      selectedToken() ||
      selectedTask() ||
      client() ||
      connection() ||
      operation() ||
      status() ||
      slowOnly() ||
      search().trim() ||
      range() ||
      environment()
    );

  /**
   * 当前生效的筛选，逐个列在列表上方：筛选控件收在面板里，不列出来就看不出列表被筛过。
   * 搜索词、令牌和任务不在这里——搜索框本身看得见，后两者各有带说明的提示行。
   */
  const chips = (): { title: string; clear: () => void }[] => {
    const titled = (
      items: readonly { value: string; title: string }[],
      value: string,
    ) =>
      items.find((item) => item.value === value)?.title ?? value;
    const list: { title: string; clear: () => void }[] = [];
    if (actor() !== "ai")
      list.push({
        title: actor() === "admin" ? m.admin : m.allEvents,
        clear: () => actor.set("ai"),
      });
    if (connection())
      list.push({
        title: m.filterChip(m.filterConnection, connection()!),
        clear: () => connection.set(null),
      });
    if (range())
      list.push({
        title: m.filterChip(
          m.filterTime,
          range() === CUSTOM_RANGE
            ? `${rangeStart().trim()} ${m.rangeTo} ${rangeEnd().trim()}`
            : titled(RANGES, range()!),
        ),
        clear: () => {
          range.set(null);
          rangeError.set("");
        },
      });
    if (environment())
      list.push({
        title: m.filterChip(
          m.detailEnvironment,
          titled(ui.environmentItems, environment()!),
        ),
        clear: () => environment.set(null),
      });
    if (operation())
      list.push({
        title: operation() === "read" ? m.readOperations : m.writeOperations,
        clear: () => operation.set(null),
      });
    if (status())
      list.push({
        title: m.filterChip(m.filterResult, titled(STATUS_ITEMS, status()!)),
        clear: () => status.set(null),
      });
    if (slowOnly())
      list.push({ title: m.slowFilter, clear: () => slowOnly.set(false) });
    if (showConnectionActivity())
      list.push({
        title: m.showConnectionActivity,
        clear: () => showConnectionActivity.set(false),
      });
    return list;
  };

  function resetFilters(reload = true) {
    // 清空会主动发起一次请求，同时取消旧搜索防抖，避免稍后重复拉取。
    lastSearch = "";
    showConnectionActivity.set(false);
    slowOnly.set(false);
    selectedToken.set(null);
    selectedTask.set(null);
    actor.set("ai");
    client.set(null);
    connection.set(null);
    operation.set(null);
    status.set(null);
    range.set(null);
    rangeError.set("");
    environment.set(null);
    search.set("");
    appliedSearch.set("");
    if (reload) void load(1);
  }
  // 点一行看完整语句/命令和异常原因（表格里只能截断显示）
  const detail = signal<AuditItem | null>(null);

  const pageCount = () => Math.max(1, Math.ceil(total() / PAGE_SIZE));

  // 筛选、翻页、刷新和自动刷新可能并发，只认最后发出的那次
  const beginRequest = latestOnly();

  /** silent：自动刷新用，不动「刷新」按钮，没有新记录就不重画 */
  async function load(p = pageNo(), silent = false) {
    const window = timeWindow();
    rangeError.set(window ? "" : review.dateError);
    if (!window) return;
    const isCurrent = beginRequest();
    const previousPage = pageNo();
    pageNo.set(p);
    if (!silent) loading.set(true);
    try {
      const r = await admin.audit({
        limit: PAGE_SIZE,
        actor: actor(),
        hideConnectionActivity: !showConnectionActivity(),
        offset: (p - 1) * PAGE_SIZE,
        tokenId: selectedToken()?.id ?? selectedTask()?.tokenId,
        taskId: selectedTask()?.id,
        client: client() ?? undefined,
        connection: connection() ?? undefined,
        status: status() ?? undefined,
        operation: operation() ?? undefined,
        minDurationMs: slowOnly() ? SLOW_QUERY_MS : undefined,
        q: appliedSearch().trim() || undefined,
        environment: environment() ?? undefined,
        ...window,
      });
      if (!isCurrent()) return;
      loadError.set("");
      void loadTaskSummary();
      // 结果是原地更新的（未完成 → 放行/异常），所以要比对每条的 id 和状态，不能只看总数和首条
      if (
        silent &&
        r.total === total() &&
        pageSignature(r.items) === pageSignature(items())
      )
        return;
      total.set(r.total);
      items.set(r.items);
    } catch (e) {
      if (isCurrent()) {
        // 列表仍是上次成功的那一页：页码退回去，免得“第 3 页”下面挂着第 2 页的记录
        pageNo.set(previousPage);
        loadError.set(`${m.loadFailed} ${(e as Error).message}`);
        console.warn("[audit] load_failed", { silent, page: p });
      }
    } finally {
      // 被更新的请求取代时，加载状态归新请求管，这里不能提前清掉
      if (!silent && isCurrent()) loading.set(false);
    }
  }

  // 筛选一变就回第 1 页重拉
  const filter = (sig: typeof client) => (v: string | null) => {
    sig.set(v);
    load(1);
  };
  // 任务键是 令牌:任务，并且只认最后一次请求：切任务后慢响应不能把别人的汇总盖上来
  const beginSummary = latestOnly();
  const taskKey = (t: { id: string; tokenId: string } | null) =>
    t ? `${t.tokenId}:${t.id}` : "";
  async function loadTaskSummary() {
    const task = selectedTask();
    if (!task) return taskSummary.set(null);
    const isCurrent = beginSummary();
    const key = taskKey(task);
    try {
      const summary = await admin.auditTask(task.tokenId, task.id);
      if (isCurrent() && taskKey(selectedTask()) === key)
        taskSummary.set(summary);
    } catch (e) {
      console.warn("[audit] task_summary_failed", (e as Error).message);
    }
  }
  const taskSummaryText = (s: TaskSummary) => {
    const minute = (iso?: string | null) =>
      iso ? formatTime(iso).slice(11, 16) : "";
    const span =
      s.first && s.last
        ? minute(s.first) === minute(s.last)
          ? minute(s.first)
          : `${minute(s.first)} – ${minute(s.last)}`
        : "";
    return [
      m.taskTotal(s.count),
      span,
      s.denied ? m.deniedCount(s.denied) : "",
      s.errors ? m.taskErrors(s.errors) : "",
      s.unknown ? m.taskUnknown(s.unknown) : "",
      s.pending ? m.taskRunning(s.pending) : "",
      s.awaitingApproval ? m.taskAwaiting(s.awaitingApproval) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const toggleCollapsed = (key: string) =>
    collapsedKeys.update((keys) => {
      const next = new Set(keys);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  onCleanup(() => { beginRequest(); });
  void load();
  // 防抖只订阅搜索词，输入过程中不重建原生编辑器，也不对每个字符发请求。
  effect(() => {
    const value = search();
    if (value === lastSearch) return;
    lastSearch = value;
    const timer = setTimeout(() => {
      appliedSearch.set(value);
      void load(1);
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  // 离开审计页（或组件卸载）就停；翻到后面的页、看详情、正在加载时不打扰
  effect(() => {
    const timer = setInterval(() => {
      if (page() !== "audit") return;
      // 搜索要扫全表，不随定时器反复跑；清掉搜索词后恢复
      if (
        pageNo() === 1 &&
        !detail() &&
        !loading() &&
        !appliedSearch().trim()
      )
        load(1, true);
    }, AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  });

  effect(() =>
    keymap.bind("mod+r", () => {
      if (!loading() && !detail() && !reviewOpen()) void load();
    }),
  );

  /** 当前筛选条件原样交给网关导出；文件名带日期，默认放到下载目录 */
  async function exportCurrent() {
    if (total() === 0) return toast(m.exportEmpty, "info");
    try {
      const day = formatTime(new Date().toISOString()).slice(0, 10);
      const path = await pickSavePath(
        m.exportPrompt,
        `warden-audit-${day}.csv`,
      );
      if (!path) return;
      // 日期没填对时列表停在旧结果上，这时导出会和屏幕上看到的对不上，所以不导
      const window = timeWindow();
      if (!window) return toast(review.dateError, "error");
      const r = await admin.auditExport(path, {
        actor: actor(),
        hideConnectionActivity: !showConnectionActivity(),
        tokenId: selectedToken()?.id ?? selectedTask()?.tokenId,
        taskId: selectedTask()?.id,
        client: client() ?? undefined,
        connection: connection() ?? undefined,
        status: status() ?? undefined,
        operation: operation() ?? undefined,
        minDurationMs: slowOnly() ? SLOW_QUERY_MS : undefined,
        q: appliedSearch().trim() || undefined,
        environment: environment() ?? undefined,
        ...window,
      });
      console.log("[audit] exported", { count: r.count });
      toast(m.exported(r.count, r.path), "success");
    } catch (e) {
      console.warn("[audit] export_failed");
      toastError(e);
    }
  }

  return {
    reviewOpen,
    initialToken,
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
    appliedSearch,
    range,
    rangeStart,
    rangeEnd,
    rangeError,
    environment,
    timeWindow,
    showConnectionActivity,
    loadError,
    filtering,
    chips,
    resetFilters,
    detail,
    pageCount,
    beginRequest,
    load,
    filter,
    beginSummary,
    taskKey,
    loadTaskSummary,
    taskSummaryText,
    toggleCollapsed,
    exportCurrent,
  };
}

export type AuditModel = ReturnType<typeof createAuditModel>;
