import { createEffect, onCleanup } from "solid-js";
import { scrollPositions } from "../lib/listView";
// 紧凑页面骨架：可拖动标题、搜索与动作，共享可滚动内容区。
import { TITLEBAR_INSET } from "../lib/platform";
import { cx, WINDOW_BG } from "./theme";
import { Tooltip } from "./Tooltip";
import { Scroll, Slot, Text, View, type Children } from "./View";

export interface PageProps {
  title: string;
  /** 可选背景说明放在标题悬停提示中，避免常驻引导占用内容高度。 */
  description?: string;
  actions?: Children;
  children?: Children;
  /** 搜索和动作与标题同一行；这一行的空白处可以拖动窗口，控件照常可用。 */
  search?: Children;
  /** 阅读型页面限制行长；连接、审计等列表继续使用可用宽度。 */
  readable?: boolean;
  /** Narrow windows keep the primary action on the title row. */
  splitToolbar?: boolean;
  remember?: "connections" | "tokens" | "audit";
  contentReady?: boolean;
}

const HEADER_MIN_TOP = 20;

export function Page(props: PageProps) {
  let scroller: HTMLDivElement | undefined;
  let restored = false;
  createEffect(() => {
    const key = props.remember;
    if (!key || !scroller || props.contentReady === false) return;
    const node = scroller;
    if (!restored) {
      node.scrollTop = scrollPositions.get(key) ?? 0;
      restored = true;
    }
    const remember = () => scrollPositions.set(key, node.scrollTop);
    node.addEventListener("scroll", remember);
    onCleanup(() => node.removeEventListener("scroll", remember));
  });
  return (
    <View class={`flex-1 ${WINDOW_BG}`}>
      <div
        class={cx("flex shrink-0 flex-row flex-wrap items-center justify-between gap-x-4 gap-y-3 px-6 pb-4", props.splitToolbar && "split-toolbar")}
        style={{ "padding-top": `${Math.max(HEADER_MIN_TOP, TITLEBAR_INSET)}px` }}
        // 只有点在这一行本身（空白处）才拖动窗口；点在搜索框和按钮上照常操作。
        data-tauri-drag-region=""
        data-drag-self=""
      >
        <View
          // 不收缩：标题的宽度要算进这一行，放不下时右边的控件才会折行，而不是盖在标题上。
          class="shrink-0 grow gap-2"
          style={{ pointerEvents: "none" }}
        >
          {/* 背景说明挂在标题文字这一块上，并单独恢复鼠标事件：外层为了让整行空白处都能拖动窗口
              关掉了鼠标事件，提示原来挂在外层，鼠标永远碰不到它，说明从来没有显示过。
              这一块自己也是拖动区域，所以按住标题照样能拖窗口。 */}
          <View
            class="self-start"
            windowDrag
            style={{ pointerEvents: props.description ? "auto" : undefined }}
            tooltip={
              props.description ? (
                <Tooltip>
                  <Text class="text-xs text-popover-foreground">{props.description}</Text>
                </Tooltip>
              ) : undefined
            }
          >
            {/* 不换行：右边的控件放不下时整组折到下一行，而不是把标题挤成一个字一行 */}
            <Text class="whitespace-nowrap text-[22px] font-semibold text-foreground">{props.title}</Text>
          </View>
        </View>
        <div class="page-tools flex min-w-0 flex-wrap items-center gap-2">
          <div class="page-search contents"><Slot of={props.search} /></div>
          <Slot of={props.actions} />
        </div>
      </div>
      <Scroll ref={(node) => (scroller = node)} class="flex-1" contentClass="anim-page px-6 pb-6 gap-4">
        <View class={`gap-4 ${props.readable ? "w-full max-w-[840px]" : ""}`}><Slot of={props.children} /></View>
      </Scroll>
    </View>
  );
}
