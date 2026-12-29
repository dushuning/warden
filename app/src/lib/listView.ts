import { signal } from "./reactive";

// 搜索词和分组只保留到锁定，只有密度偏好写入本地存储。
export const connectionView = {
  query: signal(""),
  permission: signal<string | null>(null),
  environmentFilter: signal<string | null>(null),
  folded: signal(new Set<string>()),
};
export const tokenQuery = signal("");
// 页面销毁后保留筛选值，锁定时丢弃引用，防止旧请求更新新会话。
export let viewSession = {};
export const scrollPositions = new Map<string, number>();

export function resetListViews() {
  connectionView.query.set("");
  connectionView.permission.set(null);
  connectionView.environmentFilter.set(null);
  connectionView.folded.set(new Set());
  tokenQuery.set("");
  viewSession = {};
  scrollPositions.clear();
}

const densityKey = "connections.compact";
export function compactPreference() {
  let initial = false;
  try {
    initial = localStorage.getItem(densityKey) === "1";
  } catch { /* WebView 可禁止持久化 */ }
  const compact = signal(initial);
  function change(value: boolean) {
    compact.set(value);
    try {
      localStorage.setItem(densityKey, value ? "1" : "0");
    } catch { /* 仍可在当前页面切换 */ }
  }
  return { compact, change };
}
