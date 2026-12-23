// 外观：跟随系统 / 浅色 / 深色。存在界面自己的本地存储里（和保险箱无关，锁着也要能生效）。
import { signal } from "./reactive";

export type Appearance = "system" | "light" | "dark";

const STORAGE_KEY = "appearance";
const VALID: readonly Appearance[] = ["system", "light", "dark"];
const DARK_QUERY = "(prefers-color-scheme: dark)";
/** 样式里的 dark: 变体认这个属性，而不是直接认系统外观，这样才能手动指定浅色或深色。 */
const THEME_ATTRIBUTE = "data-theme";

export const appearance = signal<Appearance>("system");
/** 实际生效的配色，给需要按深浅色取值的内联样式用。 */
export const colorScheme = signal<"light" | "dark">("light");

const systemDark = () => window.matchMedia?.(DARK_QUERY).matches ?? false;

function apply() {
  const choice = appearance();
  const scheme = choice === "system" ? (systemDark() ? "dark" : "light") : choice;
  colorScheme.set(scheme);
  document.documentElement.setAttribute(THEME_ATTRIBUTE, scheme);
  void syncWindowTheme(choice);
}

/**
 * 手动指定浅色或深色时，把窗口的系统外观也设成同一种：侧栏后面的系统材质（毛玻璃）、
 * 原生菜单和对话框才会跟着变，不会出现“深色界面配浅色毛玻璃”。跟随系统时交还给系统。
 */
async function syncWindowTheme(choice: Appearance) {
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTheme(choice === "system" ? null : choice);
  } catch (e) {
    // 不在界面壳里运行（测试、浏览器预览）时没有窗口可设，属于正常情况。
    console.debug("[appearance] window_theme_skipped", (e as Error).message);
  }
}

/** 启动时读一次；读不到或值不对就跟随系统。之后系统外观变化时跟着变。 */
export function loadAppearance() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) as Appearance | null;
    if (saved && VALID.includes(saved)) appearance.set(saved);
  } catch (e) {
    console.warn("[appearance] load_failed", (e as Error).message);
  }
  apply();
  window.matchMedia?.(DARK_QUERY).addEventListener("change", apply);
}

export function setAppearance(value: Appearance) {
  appearance.set(value);
  apply();
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch (e) {
    console.warn("[appearance] save_failed", (e as Error).message);
  }
}
