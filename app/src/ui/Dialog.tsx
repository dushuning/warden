import { bindKey } from "../lib/keymap";
// 对话框样式件：居中弹窗 + 标题 + 内容 + 底部按钮。
//
// 键盘焦点归弹窗管：打开时焦点进到弹窗里，Tab 只在弹窗内循环，关闭后回到打开前的位置。
// 不这样做的话，按 Tab 会走到被遮住的页面上，在看不见的地方打字、按回车。
import { createMemo, Show } from "solid-js";
import { effect, signal } from "../lib/reactive";
import { CARD_BG, DIALOG_BACKDROP, SEPARATOR, WINDOW_BG } from "./theme";
import { isolate, Scroll, Slot, Text, View, type Children } from "./View";

export interface DialogProps {
  open: boolean;
  title: string;
  onClose: () => void;
  onSave?: () => void;
  inspector?: boolean;
  scrollKey?: string | number;
  onNavigate?: (step: -1 | 1) => void;
  /** Three shared sizes keep compact confirmations and long request previews consistent. */
  size?: "compact" | "standard" | "wide";
  children?: Children;
  footer?: Children;
  /** 固定摘要用于长表单中的权限等关键信息，滚动时仍可见。 */
  summary?: Children;
}

const WIDTH_CLASS = {
  compact: "w-[440px]",
  standard: "w-[560px]",
  wide: "w-[760px]",
} as const;
// 内容区最高 = 窗口高 − 标题栏、底栏、上下留白；写死像素的话小窗口下弹窗比窗口高，顶部会被切掉
const DIALOG_CHROME_HEIGHT = 200;
const BODY_MIN_HEIGHT = 120;
const SUMMARY_HEIGHT_RESERVE = 112;
const ESCAPE_KEY = "Escape";
const TAB_KEY = "Tab";
// 能接住键盘焦点的元素；禁用的和明确排除（tabindex=-1）的不算。
const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

// Keyboard navigation must not discard a form hidden behind a modal.
export const openDialogCount = signal(0);
// 叠着的弹窗里只有最上面那个响应 Esc（比如“查看密码”叠在连接表单上）。
const escapeStack: (() => void)[] = [];
window.addEventListener("keydown", (event) => {
  if (event.key !== ESCAPE_KEY || event.isComposing || !escapeStack.length) return;
  event.preventDefault();
  escapeStack[escapeStack.length - 1]();
});

// 叠着的弹窗里只有最上面那个圈住焦点；下面的弹窗和页面一样，暂时不能获得焦点。
const panelStack: HTMLElement[] = [];
const topPanel = () => panelStack[panelStack.length - 1];
// 焦点不管怎么跑出去的（Tab、脚本、读屏的跳转），都拉回最上面的弹窗。
document.addEventListener("focusin", (event) => {
  const panel = topPanel();
  if (!panel || !(event.target instanceof Node) || panel.contains(event.target)) return;
  panel.focus();
});
// Tab 到头时绕回另一头，而不是先掉到弹窗外面再被拉回来（那样会停在弹窗本身上，多按一次）。
window.addEventListener("keydown", (event) => {
  const panel = topPanel();
  if (event.key !== TAB_KEY || !panel) return;
  const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)];
  if (!items.length) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const current = document.activeElement;
  if (event.shiftKey && (current === first || current === panel)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && current === last) {
    event.preventDefault();
    first.focus();
  }
});

export function Dialog(props: DialogProps) {
  let panel: HTMLDivElement | undefined;
  let body: HTMLDivElement | undefined;
  // 只有按下和松开都落在背景上才算“点了空白处”：在面板里拖选文字、松手时滑到背景上，不该把面板关掉。
  let pressedBackdrop = false;
  effect(() => {
    if (props.scrollKey != null && body) body.scrollTop = 0;
  });
  effect(() => {
    if (!props.open) return;
    openDialogCount.update((n) => n + 1);
    // Esc 走应用自己的关闭入口：关闭前可能要先确认是否放弃修改。
    const close = () => props.onClose();
    escapeStack.push(close);
    const returnFocus = document.activeElement;
    const releaseSave = props.onSave ? bindKey("mod+s", () => {
      if (panel && topPanel() === panel) props.onSave?.();
    }) : undefined;
    // 等弹窗挂到页面上：里面有自动聚焦的输入框或按钮就随它，没有才把焦点放到弹窗本身。
    const frame = requestAnimationFrame(() => {
      if (panel && !panel.contains(document.activeElement)) panel.focus();
    });
    return () => {
      releaseSave?.();
      cancelAnimationFrame(frame);
      openDialogCount.update((n) => Math.max(0, n - 1));
      const index = escapeStack.lastIndexOf(close);
      if (index >= 0) escapeStack.splice(index, 1);
      const position = panel ? panelStack.lastIndexOf(panel) : -1;
      if (position >= 0) panelStack.splice(position, 1);
      panel = undefined;
      // 回到打开前的位置（比如触发它的按钮、正在编辑的输入框）；那个元素已经不在了就不管。
      if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
    };
  });
  // 摘要只取一次：既要判断有没有，又要显示；取两次会创建两份节点。
  const summary = createMemo(() => (props.open ? isolate(props.summary) : null));
  const bodyMaxHeight = () =>
    `max(${BODY_MIN_HEIGHT}px, calc(100vh - ${DIALOG_CHROME_HEIGHT + (props.summary ? SUMMARY_HEIGHT_RESERVE : 0)}px))`;
  return (
    <Show when={props.open}>
      {/* 弹窗点背景不关闭：表单里可能有没保存的修改。侧边面板只是查看，没有可丢的东西，点空白处就收回。 */}
      <div
        class={`v anim-fade fixed inset-0 z-40 items-center justify-center p-4 ${props.inspector ? "inspector-layer" : ""} ${DIALOG_BACKDROP}`}
        onMouseDown={(event) => {
          pressedBackdrop = event.target === event.currentTarget;
        }}
        onClick={(event) => {
          const onBackdrop = pressedBackdrop && event.target === event.currentTarget;
          pressedBackdrop = false;
          if (props.inspector && onBackdrop) props.onClose();
        }}
      >
        <div
          // 节点一创建就登记为最上面的弹窗，早于里面的输入框自动聚焦：
          // 否则那次聚焦会被当成“跑出了下面那个弹窗”而被拉回去。
          ref={(node) => {
            panel = node;
            panelStack.push(node);
          }}
          onKeyDown={(event) => {
            if (!props.onNavigate || event.isComposing || event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            props.onNavigate(event.key === "ArrowUp" ? -1 : 1);
          }}
          role="dialog"
          aria-modal="true"
          aria-label={props.title}
          // 可以用脚本聚焦，但不在 Tab 顺序里：没有可聚焦内容时焦点落在这里。
          tabindex="-1"
          class={`v anim-dialog max-w-full overflow-hidden outline-none rounded-xl border ${SEPARATOR} ${WINDOW_BG} shadow-lg ${WIDTH_CLASS[props.size ?? "standard"]}`}
        >
          {/* 照 macOS 表单弹窗：没有右上角关闭叉，关闭靠底部「取消/关闭」和 Esc */}
          <View class={`shrink-0 border-b ${SEPARATOR} ${CARD_BG} px-5 py-4`}>
            <Text class="text-[15px] font-semibold text-popover-foreground">{props.title}</Text>
          </View>
          <Show when={summary() != null}>
            <View class={`border-b px-5 py-3 ${SEPARATOR}`}>{summary()}</View>
          </Show>
          <Scroll ref={(node) => (body = node)} class={props.inspector ? "px-5 flex-1" : "px-5"} style={{ maxHeight: props.inspector ? undefined : bodyMaxHeight() }} contentClass="gap-4 py-4">
            <Slot of={props.children} />
          </Scroll>
          <View class={`shrink-0 flex-row flex-wrap items-center justify-end gap-2 border-t ${SEPARATOR} ${CARD_BG} px-5 py-4`}>
            <Slot of={props.footer} />
          </View>
        </div>
      </div>
    </Show>
  );
}
