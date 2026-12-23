// 全局状态：网关状态、当前页、各页共用的数据、Toast 队列。
// 页面组件只读写这里的信号，接口调用集中在这里，避免每页各自拉一遍。
import { computed, signal } from "./reactive";
import {
  admin,
  ApiError,
  type Connection,
  type ConnectionActivity,
  type ConnectionType,
  type Status,
  type Token,
  type TypeInfo,
} from "./api";
import { latestOnly } from "./latest";
import { workflowMessages as w } from "./messages";

export type Page = "connections" | "tokens" | "audit" | "guide" | "settings";

export const lockReason = signal("");
export const status = signal<Status | null>(null);
export const gatewayHealth = signal<"checking" | "online" | "offline">(
  "checking",
);
export const page = signal<Page>("connections");
export const types = signal<TypeInfo[]>([]);

/** 别的页面要求打开「接入 AI」向导：令牌页挂载时读到就打开并清掉 */
export const pendingNewConnection = signal(false);
export const pendingIssue = signal(false);
/**
 * 接入向导走到一半发现没有连接、去新增连接时留下的进度：连接存好后回到向导接着走，
 * 不用从选工具重来。只有选择和名称这类界面状态，不含任何凭据；取消新增连接时清掉。
 */
export interface IssueResume {
  clientId: string | null;
  manual: boolean;
  name: string;
  nameEdited: boolean;
  expiry: string;
  customMinutes: string;
  /** 刚存好的那条连接：回到向导时直接勾上 */
  connectionId?: string;
}
export const issueResume = signal<IssueResume | null>(null);

export const connections = signal<Connection[]>([]);
// 审计详情跳转时仅带连接名称，不在页面间传递凭据。
/** One-shot navigation keeps token IDs out of global text searches and handles duplicate names. */
export const pendingAuditToken = signal<{ id: string; name: string } | null>(
  null,
);
/** 从连接页跳到审计页并只看这条连接：审计页挂载时读到就用它做筛选并清掉 */
export const pendingAuditConnection = signal<string | null>(null);
export const connectionSearch = signal("");
export const tokens = signal<Token[]>([]);
/** 解锁后的首轮数据是否到齐：首次使用引导要区分“还没拉到”和“确实是空的” */
export const dataLoaded = signal(false);

/** 已解锁且本 App 持有有效会话，才进主界面 */
// computed 仅在布尔值改变时通知 App，健康轮询不能重建编辑中的页面。
export const ready = computed(() => {
  const s = status();
  return !!s && s.unlocked && s.loggedIn;
});

let statusRequest = 0;
export async function refreshStatus() {
  const request = ++statusRequest;
  let next: Status;
  try {
    next = await admin.status();
  } catch (e) {
    if (request !== statusRequest) return;
    throw e;
  }
  if (request !== statusRequest) return;
  const previous = status();
  if (
    previous?.unlocked &&
    previous.loggedIn &&
    (!next.unlocked || !next.loggedIn)
  ) {
    lockReason.set(next.unlocked ? w.sessionReason : w.lockedReason);
  }
  if (next.unlocked && next.loggedIn) lockReason.set("");
  status.set(next);
  gatewayHealth.set("online");
}

/** 断线时保留页面与草稿；恢复后的锁定／会话状态仍由服务端决定。 */
export function markGatewayOffline() {
  if (gatewayHealth() !== "offline")
    console.warn("[gateway] health_changed", { state: "offline" });
  gatewayHealth.set("offline");
}

/** 解锁后一次把各页共用的数据拉齐；审计量大，由审计页自己按页拉 */
export async function loadAll() {
  const [t, c, k] = await Promise.all([
    admin.types(),
    admin.connections(),
    admin.tokens(),
  ]);
  types.set(t);
  connections.set(c);
  tokens.set(k);
  dataLoaded.set(true);
}

/** 首轮数据没拉到时，隔多久再试、最多试几次。回环请求偶尔失败，几秒内不恢复就不是重试能解决的。 */
const LOAD_RETRY_DELAY_MS = 1500;
const LOAD_RETRY_ATTEMPTS = 5;

/**
 * 解锁已经成功、只是列表没读到时在后台补拉。不补的话主界面会带着空列表打开（看起来像“还没有连接”），
 * 而且没有任何入口能重新读取，只能锁定再解锁。会话失效（又锁上了）就停：那时锁屏会重新走一遍。
 */
export async function retryLoadAll() {
  for (let attempt = 0; attempt < LOAD_RETRY_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, LOAD_RETRY_DELAY_MS));
    try {
      await loadAll();
      console.log("[store] initial_load_recovered", { attempt: attempt + 1 });
      return;
    } catch (e) {
      console.warn("[store] initial_load_retry_failed", { attempt: attempt + 1 });
      if (e instanceof ApiError && e.kind === "http") return;
    }
  }
}

/** 各连接最近一次被 AI 使用的情况，按连接 id；null 表示还没读到（这时行上不写“暂无使用记录”）。 */
export const connectionActivity = signal<Record<string, ConnectionActivity> | null>(null);
const beginConnectionActivity = latestOnly();

/** 只是列表上的一句辅助信息：读不到就保留上次的，不打扰用户。 */
export async function refreshConnectionActivity() {
  const isCurrent = beginConnectionActivity();
  try {
    const next = await admin.connectionActivity();
    if (isCurrent()) connectionActivity.set(next);
  } catch {
    console.warn("[store] connection_activity_failed");
  }
}

// 连续两次操作各触发一次整表重读时，先发的那次可能后回来；只认最后发出的，列表才不会退回旧状态。
const beginConnectionsReload = latestOnly();
const beginTokensReload = latestOnly();

export async function reloadConnections() {
  const isCurrent = beginConnectionsReload();
  const next = await admin.connections();
  if (isCurrent()) connections.set(next);
}

export async function reloadTokens() {
  const isCurrent = beginTokensReload();
  const next = await admin.tokens();
  if (isCurrent()) tokens.set(next);
}

export const typeLabel = (v: ConnectionType) =>
  types().find((t) => t.value === v)?.label ?? v;

// ---------- Toast ----------

export type ToastKind = "info" | "success" | "error";
export interface ToastItem {
  id: number;
  kind: ToastKind;
  text: string;
}

// 错误多停一会儿让人看清；成功提示一闪即可
const TOAST_MS: Record<ToastKind, number> = {
  info: 2500,
  success: 2500,
  error: 5000,
};
let toastSeq = 0;
export const toasts = signal<ToastItem[]>([]);

/** 返回关闭函数，给"正在连接…"这类要手动收起的提示用（duration 传 0 表示不自动消失） */
export function toast(
  text: string,
  kind: ToastKind = "info",
  duration = TOAST_MS[kind],
) {
  const id = ++toastSeq;
  toasts.update((list) => [...list, { id, kind, text }]);
  const close = () => toasts.update((list) => list.filter((t) => t.id !== id));
  if (duration > 0) setTimeout(close, duration);
  return close;
}

export const toastError = (e: unknown) => toast((e as Error).message, "error");

// ---------- 网关所在端口 ----------

/** 网关监听的端口：由 Rust 侧告知（默认 7788，测试用 7799），界面只用来显示。 */
export const gatewayPort = signal<number | null>(null);
