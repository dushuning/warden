// 列表卡片：系统设置那种白色圆角分组，里面一行行用细线隔开。连接、令牌、审计都用它，代替带表头的表格。
import { Show } from "solid-js";
import grip from "../assets/icons/grip.svg";
import { Menu, type MenuItem } from "../lib/menu";
import { Button } from "./Button";
import { Checkbox } from "./Checkbox";
import { Icon } from "./Icon";
import { CARD_BG, ROW_HIGHLIGHT, SEPARATOR, SUBTLE_BG, SUBTLE_BG_HOVER } from "./theme";
import { Slot, Text, View, type Children } from "./View";

export interface ListSectionProps {
  title?: string;
  /** 标题右边的小字（数量、类别） */
  subtitle?: string;
  /** 标题行最右边的东西（如"展开"按钮） */
  accessory?: Children;
  /** 收起：只留标题行，不画卡片 */
  collapsed?: boolean;
  children?: Children;
}

export function ListSection(props: ListSectionProps) {
  return (
    <View class="gap-2.5">
      <Show when={props.title}>
        <View class="flex-row items-baseline gap-2 px-1">
          <Text class="text-xs font-medium text-muted-foreground">{props.title}</Text>
          <Show when={props.subtitle}>
            <Text class="text-xs text-muted-foreground">{props.subtitle}</Text>
          </Show>
          <View class="flex-1" />
          <Slot of={props.accessory} />
        </View>
      </Show>
      <Show when={!props.collapsed}>
        <View class={`overflow-hidden rounded-xl border ${SEPARATOR} ${CARD_BG}`}>
          {/* 每行自带下分隔线；-mb-px 把最后一行的线推进外框里被裁掉 */}
          <View class="-mb-px"><Slot of={props.children} /></View>
        </View>
      </Show>
    </View>
  );
}

/** 行操作：「⋯」按钮和右键弹出同一份原生菜单；null 画成分隔线 */
export type RowAction = { label: string; onSelect: () => void; disabled?: boolean } | null;

const toMenu = (actions: RowAction[]): MenuItem[] =>
  actions.map((action) =>
    action
      ? { label: action.label, onSelect: action.onSelect, disabled: action.disabled }
      : { type: "separator" },
  );

/** 拖动排序：行只负责报告“开始拖了、最后落在哪一行的位置上、结束了”，顺序由调用方自己改 */
export interface RowReorder {
  /** 这一行的标识；松手时落在别的行的位置上，就把那一行的标识报给 onOver（紧接着是 onEnd） */
  id: string;
  /** 拖动柄的悬停提示 */
  hint: string;
  /** 正在拖的是不是这一行：浮在别的行上面，要有自己的底色和阴影 */
  active: boolean;
  onStart: () => void;
  onOver: (id: string) => void;
  /** commit 为 false 表示取消：按了 Esc，或者指针被系统打断 */
  onEnd: (commit: boolean) => void;
}

const REORDER_ATTRIBUTE = "data-reorder-id";
// 正在拖的行浮在别的行上面：要不透明的底（否则下面的字透上来），加阴影表示“被拿起来了”。
const REORDER_ACTIVE = `relative z-10 rounded-lg shadow-md ${CARD_BG}`;
const PRIMARY_BUTTON = 0;
// 拖到列表可见区域的上下边缘附近时自动滚动：否则屏幕外的位置永远拖不到。
const AUTO_SCROLL_EDGE = 48;
const AUTO_SCROLL_STEP = 12;
const AUTO_SCROLL_TICK_MS = 16;
const SCROLL_CONTAINER = ".overflow-y-auto";

/**
 * 指针离滚动区域的上下边缘有多近，决定这一拍该往哪边滚（负数向上，正数向下，0 不滚）。
 * 单独成函数：位置的换算不依赖真实布局，可以直接测。
 */
export function autoScrollStep(top: number, bottom: number, y: number): number {
  if (y < top + AUTO_SCROLL_EDGE) return -AUTO_SCROLL_STEP;
  if (y > bottom - AUTO_SCROLL_EDGE) return AUTO_SCROLL_STEP;
  return 0;
}

/**
 * 正在拖的那一行（第 index 个）被拖离原位 offset 之后，松手该落在第几位。
 * 往下拖看它的下边缘、往上拖看它的上边缘，越过别的行的中线才算：拖过半行就换位，跟手；
 * 而且拖到头（下边缘贴着最后一行的底）时一定已经越过了最后一行的中线，不会差一点落不进最后一位。
 * tops / heights 是按下那一刻各行的位置，拖的过程中不重新量——别的行让位用的是位移，量出来会变。
 */
export function dropIndex(tops: number[], heights: number[], index: number, offset: number): number {
  const middle = (i: number) => tops[i] + heights[i] / 2;
  const top = tops[index] + offset;
  const bottom = top + heights[index];
  let target = index;
  for (let i = index + 1; i < tops.length && bottom > middle(i); i++) target = i;
  for (let i = index - 1; i >= 0 && top < middle(i); i--) target = i;
  return target;
}

// 让位和归位的动画时长，与样式表里的 --motion-base 一致：松手后等它走完再真正改顺序。
const REORDER_SETTLE_MS = 180;
const REORDER_TRANSITION = "transform var(--motion-base) var(--motion-ease)";
// 上一次拖动还在归位时不接新的拖动：两次的位移会叠在同一批行上。
let reorderBusy = false;

/**
 * 用指针事件自己做拖动，不用浏览器的拖放：Windows 上窗口接管了文件拖放，页面收不到拖放事件。
 *
 * 拖的过程中不改列表的顺序：被拖的行用位移跟着指针走，别的行用位移让出位置，松手、归位动画走完之后
 * 才把最终位置报给调用方改一次顺序。每越过一行就改顺序的话，列表整个重画，行是一格一格跳过去的。
 */
const swallowClick = (event: MouseEvent) => {
  event.stopPropagation();
  event.preventDefault();
};
function startReorder(event: PointerEvent, reorder: RowReorder) {
  if (event.button !== PRIMARY_BUTTON || reorderBusy) return;
  // 按属性值比较而不是拼选择器：标识里有什么字符都不用转义
  const row = [...document.querySelectorAll<HTMLElement>(`[${REORDER_ATTRIBUTE}]`)].find(
    (node) => node.getAttribute(REORDER_ATTRIBUTE) === reorder.id,
  );
  if (!row?.parentElement) return;
  event.preventDefault();
  // 只在同一张卡片里挪：兄弟行就是同一个容器里带标识的那些
  const rows = [...row.parentElement.children].filter((node): node is HTMLElement =>
    node.hasAttribute(REORDER_ATTRIBUTE),
  );
  const index = rows.indexOf(row);
  const boxes = rows.map((node) => node.getBoundingClientRect());
  const tops = boxes.map((box) => box.top);
  const heights = boxes.map((box) => box.height);
  const container = row.closest(SCROLL_CONTAINER);
  const startY = event.clientY;
  const startScroll = container?.scrollTop ?? 0;
  // 不能拖出这张卡片：最多到第一行的位置、最后一行的位置
  const minOffset = tops[0] - tops[index];
  const maxOffset = tops[rows.length - 1] + heights[rows.length - 1] - (tops[index] + heights[index]);
  let pointerY = startY;
  let target = index;
  reorderBusy = true;
  reorder.onStart();
  for (const node of rows) if (node !== row) node.style.transition = REORDER_TRANSITION;

  /** 被拖的行落在 target 位时，它自己和别的行各自该挪多少 */
  const settledOffset = () => {
    let offset = 0;
    for (let i = index + 1; i <= target; i++) offset += heights[i];
    for (let i = target; i < index; i++) offset -= heights[i];
    return offset;
  };
  const shiftOthers = () => {
    rows.forEach((node, i) => {
      if (node === row) return;
      const shift = i > index && i <= target ? -heights[index] : i < index && i >= target ? heights[index] : 0;
      node.style.transform = shift ? `translateY(${shift}px)` : "";
    });
  };
  /** 按指针现在的位置摆一遍；指针不动、列表在自动滚动时也要重摆 */
  const place = () => {
    // 列表中途被别的更新重画了：手里的节点已经不在页面上，这次拖动作废。
    if (!row.isConnected) return finish(false);
    const scrolled = (container?.scrollTop ?? 0) - startScroll;
    const offset = Math.min(maxOffset, Math.max(minOffset, pointerY - startY + scrolled));
    row.style.transform = `translateY(${offset}px)`;
    const next = dropIndex(tops, heights, index, offset);
    if (next === target) return;
    target = next;
    shiftOthers();
  };
  const onMove = (move: PointerEvent) => {
    pointerY = move.clientY;
    place();
  };
  // 指针停在边缘不动时不会再有移动事件，所以用定时器推着滚
  const scrolling = setInterval(() => {
    if (!container) return;
    const box = container.getBoundingClientRect();
    const step = autoScrollStep(box.top, box.bottom, pointerY);
    if (!step) return;
    const before = container.scrollTop;
    container.scrollTop = before + step;
    if (container.scrollTop !== before) place();
  }, AUTO_SCROLL_TICK_MS);
  let finished = false;
  const finish = (commit: boolean) => {
    if (finished) return;
    finished = true;
    clearInterval(scrolling);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    document.body.style.cursor = "";
    // 松手时指针多半落在某一行上：这一下是拖动的收尾，不能再当成“点开这一行”
    window.addEventListener("click", swallowClick, true);
    setTimeout(() => window.removeEventListener("click", swallowClick, true));
    if (!commit) target = index;
    // 先滑到最终的位置（取消就是滑回原位），再改顺序：改顺序会重画列表，重画前后画面一样才不会跳。
    row.style.transition = REORDER_TRANSITION;
    row.style.transform = `translateY(${settledOffset()}px)`;
    shiftOthers();
    setTimeout(() => {
      for (const node of rows) {
        node.style.transition = "";
        node.style.transform = "";
      }
      reorderBusy = false;
      if (target !== index) reorder.onOver(rows[target].getAttribute(REORDER_ATTRIBUTE)!);
      reorder.onEnd(commit);
    }, REORDER_SETTLE_MS);
  };
  const onUp = () => finish(true);
  const onCancel = () => finish(false);
  const onKey = (key: KeyboardEvent) => {
    if (key.key !== "Escape") return;
    // 弹窗、筛选框也听 Esc；这一次只用来取消拖动
    key.stopPropagation();
    finish(false);
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  window.addEventListener("keydown", onKey, true);
  document.body.style.cursor = "grabbing";
}

export interface ListRowProps {
  onPress?: () => void;
  /** 整行的无障碍名（整行可点时用它区分同名行，测试也靠它定位） */
  label?: string;
  compact?: boolean;
  highlighted?: boolean;
  rowRef?: (node: HTMLDivElement) => void;
  /** 有就在行尾放「⋯」并支持右键 */
  actions?: () => RowAction[];
  /** 「⋯」按钮的无障碍名 */
  actionsLabel?: string;
  /** 有就在行首放拖动柄，可以上下拖动换位 */
  reorder?: RowReorder;
  /** 这一行是一组单选里的一项时传当前是否选中 */
  radioChecked?: boolean;
  /** 多选时用：行首放复选框，点整行就是勾选或取消，不再触发 onPress */
  selection?: { checked: boolean; label: string; onToggle: () => void };
  children?: Children;
}

/** 一行；传 onPress 就整行可点 */
export function ListRow(props: ListRowProps) {
  // 事件触发时只读取当前处理函数，避免在组件作用域外创建响应式计算。
  const press = () => props.selection?.onToggle ?? props.onPress;
  return (
    <View
      class={`${props.compact ? "min-h-[48px] py-2" : "min-h-[64px] py-3"} shrink-0 flex-row items-center gap-3 border-b ${SEPARATOR} ${props.actions ? "pl-4 pr-2" : "px-4"} ${props.reorder?.active ? REORDER_ACTIVE : props.highlighted ? ROW_HIGHLIGHT : props.selection?.checked ? SUBTLE_BG : props.onPress || props.selection ? `motion-colors ${SUBTLE_BG_HOVER} active:opacity-70` : ""}`}
      ref={(node) => {
        props.rowRef?.(node);
        if (props.reorder) node.setAttribute(REORDER_ATTRIBUTE, props.reorder.id);
      }}
      accessibilityLabel={props.label}
      radioChecked={props.radioChecked}
      onPress={press()}
      onContextMenu={
        props.actions ? (position) => void Menu.popup(toMenu(props.actions!()), position) : undefined
      }
    >
      <Show when={props.selection}>
        {/* 没有可见文字的复选框：名字只给读屏和测试用 */}
        <span class="-ml-1 shrink-0">
          <Checkbox
            checked={props.selection!.checked}
            label=""
            accessibilityLabel={props.selection!.label}
            onChange={() => props.selection!.onToggle()}
          />
        </span>
      </Show>
      <Show when={props.reorder}>
        {/* 不是按钮：它只响应按住拖动。可按的范围比图标宽一圈，不用瞄得很准 */}
        <span
          title={props.reorder!.hint}
          class="-ml-3 -mr-1 flex h-9 w-6 shrink-0 cursor-grab items-center justify-center text-muted-foreground/60"
          style={{ "touch-action": "none" }}
          onPointerDown={(event) => startReorder(event, props.reorder!)}
          // 按在拖动柄上不算点这一行
          onClick={(event) => event.stopPropagation()}
        >
          <Icon src={grip} class="h-3.5 w-3.5" />
        </span>
      </Show>
      <Slot of={props.children} />
      <Show when={props.actions}>
        <Button
          variant="ghost"
          size="sm"
          class="w-7 px-0"
          label={props.actionsLabel}
          onPress={() => void Menu.popup(toMenu(props.actions!()))}
        >
          ⋯
        </Button>
      </Show>
    </View>
  );
}

/** 空列表时的占位 */
export function ListEmpty(props: { text: string; actionLabel?: string; onAction?: () => void }) {
  return (
    <View class="items-center justify-center gap-4 px-6 py-12">
      <Text class="text-[13px] text-muted-foreground">{props.text}</Text>
      <Show when={props.actionLabel && props.onAction}>
        <Button variant="secondary" onPress={props.onAction}>
          {props.actionLabel}
        </Button>
      </Show>
    </View>
  );
}
