// 页面内的快捷键。`mod` 在 macOS 是 ⌘、Windows 是 Ctrl，与界面上显示的写法一致。
import { IS_WINDOWS } from "./platform";

const MOD_PREFIX = "mod+";

/**
 * 绑定快捷键，返回解除绑定的函数。两种写法：
 * - `mod+键`：带修饰键的快捷键。
 * - 单个键名（`enter`、`escape`）：拦下这个键再交给处理函数，页面上原本会响应它的控件收不到。
 *   写操作审批弹出时用它吃掉回车，免得焦点恰好在某个按钮上，一次无心的回车变成了授权。
 */
export function bindKey(combo: string, run: () => void): () => void {
  const withMod = combo.startsWith(MOD_PREFIX);
  const key = (withMod ? combo.slice(MOD_PREFIX.length) : combo).toLowerCase();
  const onKeyDown = (event: KeyboardEvent) => {
    // 输入法组字过程中的按键属于输入法，不能当成快捷键。
    if (event.isComposing || event.key.toLowerCase() !== key) return;
    const mod = IS_WINDOWS ? event.ctrlKey : event.metaKey;
    if (withMod ? !mod || event.altKey || event.shiftKey : mod || event.ctrlKey || event.altKey)
      return;
    event.preventDefault();
    if (!withMod) event.stopPropagation();
    run();
  };
  // 单键要赶在控件自己的处理之前拦下，所以在捕获阶段监听。
  window.addEventListener("keydown", onKeyDown, !withMod);
  return () => window.removeEventListener("keydown", onKeyDown, !withMod);
}

/** 与 NSH 版的调用写法一致：keymap.bind(combo, run)。 */
export const keymap = { bind: (combo: string, run: () => void, _options?: unknown) => bindKey(combo, run) };
