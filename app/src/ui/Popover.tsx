// 弹出面板样式件：一个按钮，点开后在它下方浮出一块面板，里面放调用方的控件（比如一组筛选）。
// 和下拉（Select）的区别：面板里是任意控件，选完不自动收起——几个条件要连着改。
import { onCleanup, Show } from "solid-js";
import { signal } from "../lib/reactive";
import { Button } from "./Button";
import { Slot, type Children } from "./View";

export interface PopoverProps {
  /** 按钮的无障碍名；按钮上显示的文字可以带数量，名字保持不变（测试也靠它定位）。 */
  label: string;
  /** 按钮上显示的内容，不给就显示 label。 */
  title?: Children;
  /** 面板宽度；内容自己不撑宽，所以由调用方定。 */
  widthClass: string;
  children?: Children;
}

// 面板与按钮之间的缝，以及离窗口边缘的最小距离；与下拉的弹出层一致。
const PANEL_GAP = 4;
const PANEL_MARGIN = 8;

export function Popover(props: PopoverProps) {
  const open = signal(false);
  const place = signal({ left: 0, top: 0, maxHeight: 0 });
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLDivElement | undefined;

  function close() {
    open.set(false);
    document.removeEventListener("mousedown", onOutside, true);
    window.removeEventListener("resize", close);
  }
  // 面板里的下拉弹出层是面板的子节点（只是用了固定定位），点它不算点在外面。
  function onOutside(event: MouseEvent) {
    const target = event.target as Node;
    if (!panel?.contains(target) && !trigger?.contains(target)) close();
  }
  function show() {
    if (!trigger) return;
    // 先画出来再定位：面板多宽要量了才知道。
    open.set(true);
    const box = trigger.getBoundingClientRect();
    // offsetWidth 不受弹出动画的缩放影响。
    const width = panel?.offsetWidth ?? 0;
    const top = box.bottom + PANEL_GAP;
    place.set({
      // 与按钮左对齐向右展开；右边放不下就往左挪到刚好不伸出窗口。
      left: Math.max(PANEL_MARGIN, Math.min(box.left, window.innerWidth - PANEL_MARGIN - width)),
      top,
      maxHeight: window.innerHeight - top - PANEL_MARGIN,
    });
    document.addEventListener("mousedown", onOutside, true);
    window.addEventListener("resize", close);
  }
  onCleanup(close);

  return (
    <div
      class="v relative shrink-0"
      // 面板里的下拉打开时自己拦下 Esc，传不到这里：一次 Esc 只收起最里面的一层。
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open()) return;
        event.preventDefault();
        event.stopPropagation();
        close();
        trigger?.focus();
      }}
    >
      <Button
        variant="secondary"
        size="md"
        label={props.label}
        ref={(node) => (trigger = node)}
        onPress={() => (open() ? close() : show())}
      >
        {props.title ?? props.label}
      </Button>
      <Show when={open()}>
        <div
          ref={(node) => (panel = node)}
          role="dialog"
          aria-label={props.label}
          class={`v anim-popup fixed z-50 gap-2 overflow-y-auto rounded-xl border border-border bg-popover p-3 shadow-lg ${props.widthClass}`}
          style={{
            left: `${place().left}px`,
            top: `${place().top}px`,
            "max-height": `${place().maxHeight}px`,
          }}
        >
          <Slot of={props.children} />
        </div>
      </Show>
    </div>
  );
}
