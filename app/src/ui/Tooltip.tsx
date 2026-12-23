// 悬停提示：全窗口只有一层，谁被悬停就显示谁的内容。提示需要不透明的底，否则会和下面的内容叠在一起。
//
// 收起不能只靠“鼠标移出”：鼠标不动时用键盘切页、列表刷新、弹窗盖上来，被悬停的元素没了或被挡住，
// 却不会有移出事件，提示就一直浮在别的内容上。所以按键、点击、滚动时一律收起，元素不在了也收起。
import { Show, type JSX, type ParentProps } from "solid-js";
import { signal } from "../lib/reactive";

// 与系统提示的手感接近：停一下才出现，移开立刻消失。
const SHOW_DELAY_MS = 500;
const OFFSET = 8;
const MARGIN = 8;

interface ActiveTooltip {
  content: () => JSX.Element;
  left: number;
  top: number;
}
const active = signal<ActiveTooltip | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;
// 这些操作之后界面多半已经变了，提示指着的东西不一定还在原处。
const DISMISS_EVENTS = ["keydown", "mousedown", "wheel", "scroll", "blur"] as const;
// 兜底：没有任何事件、元素却被换掉的情况（定时刷新的列表）。
const ANCHOR_CHECK_MS = 400;
let anchorCheck: ReturnType<typeof setInterval> | undefined;

function watch(anchor: HTMLElement) {
  // 捕获阶段：滚动事件不冒泡，弹窗里的滚动区也要能收到。
  for (const name of DISMISS_EVENTS) window.addEventListener(name, hideTooltip, true);
  anchorCheck = setInterval(() => {
    if (!anchor.isConnected) hideTooltip();
  }, ANCHOR_CHECK_MS);
}
function unwatch() {
  for (const name of DISMISS_EVENTS) window.removeEventListener(name, hideTooltip, true);
  clearInterval(anchorCheck);
}

export function showTooltip(anchor: HTMLElement, content: () => JSX.Element) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    // 等待期间元素可能已经被移除（列表刷新、弹窗关闭）。
    if (!anchor.isConnected) return;
    const box = anchor.getBoundingClientRect();
    unwatch();
    active.set({ content, left: Math.max(MARGIN, box.left), top: box.bottom + OFFSET });
    watch(anchor);
  }, SHOW_DELAY_MS);
}
export function hideTooltip() {
  clearTimeout(timer);
  unwatch();
  active.set(null);
}

/** 提示的外观；作为 View / Text 的 tooltip 属性传入。 */
export function Tooltip(props: ParentProps) {
  return (
    <div class="v max-w-[320px] gap-1 rounded-md border border-border bg-popover px-3 py-2 text-popover-foreground shadow-lg">
      {props.children}
    </div>
  );
}

/** 挂在界面最上层，全窗口一个。 */
export function TooltipLayer() {
  return (
    <Show when={active()}>
      {(tip) => (
        <div
          class="anim-fade pointer-events-none fixed z-50"
          style={{ left: `${tip().left}px`, top: `${tip().top}px` }}
          role="tooltip"
        >
          {tip().content()}
        </div>
      )}
    </Show>
  );
}
