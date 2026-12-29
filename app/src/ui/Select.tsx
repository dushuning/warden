// 下拉选择样式件：触发器显示当前项（或占位），可清空。
import { For, onCleanup, Show, type JSX } from "solid-js";
import chevrons from "../assets/icons/chevrons.svg";
import { uiMessages as ui } from "../lib/messages";
import { signal } from "../lib/reactive";
import { Icon } from "./Icon";
import { CONTROL_BG, CONTROL_HEIGHT, CONTROL_TEXT } from "./theme";

export interface SelectItem {
  value: string;
  title: string;
  /** 所属分组：相邻的同组选项上方显示一次组名（选项多、又天然分类时用，比如连接类型）。 */
  group?: string;
  /** 选项文字前的小图标。 */
  leading?: () => JSX.Element;
}

export interface SelectProps {
  items: SelectItem[];
  /** null 表示未选 */
  value: string | null;
  onChange: (value: string | null) => void;
  placeholder: string;
  widthClass?: string;
  disabled?: boolean;
  /** 不显示清空按钮（类型这种必选项） */
  required?: boolean;
  /** 分组表单行里用：无边框，值靠右 */
  plain?: boolean;
}

const DEFAULT_WIDTH_CLASS = "w-40";
// 固定高度并约束长选项：文本只占剩余宽度，箭头不能被长名称挤出边界。
const HEIGHT_CLASS = CONTROL_HEIGHT;
// 弹出层与触发器之间的缝，以及离窗口边缘的最小距离。
const POPUP_GAP = 4;
const POPUP_MARGIN = 8;
// 够放下最长的那个下拉（十种连接类型加四个组名）而不必滚动；窗口矮时仍按可用空间收短。
const POPUP_MAX_HEIGHT = 400;
// 估算弹出层高度用的单个选项高度（13px 文字加上下内边距），只用来决定向上还是向下弹。
const ITEM_HEIGHT = 28;
// 表单行里的下拉（plain）触发区占满整列，但值靠右显示：弹出层跟着值靠右，宽度不随整列。
const PLAIN_POPUP_MIN_WIDTH = 168;
// 指针或方向键指着的那一项；“当前选中”另用对勾表示，两者不混用同一种底色。
const ITEM_ACTIVE = "bg-black/5 dark:bg-white/10";

export function Select(props: SelectProps) {
  const open = signal(false);
  const active = signal(-1);
  const place = signal<{
    left?: number;
    right?: number;
    top: number;
    width: number;
    maxHeight: number;
  }>({ top: 0, width: 0, maxHeight: POPUP_MAX_HEIGHT });
  let trigger: HTMLButtonElement | undefined;
  let popup: HTMLDivElement | undefined;

  const title = () => props.items.find((item) => item.value === props.value)?.title ?? null;

  function close() {
    open.set(false);
    document.removeEventListener("mousedown", onOutside, true);
    window.removeEventListener("resize", close);
  }
  // 点在弹出层和触发器之外就收起；弹出层用固定定位，不会被弹窗的滚动区裁掉。
  function onOutside(event: MouseEvent) {
    const target = event.target as Node;
    if (!popup?.contains(target) && !trigger?.contains(target)) close();
  }
  function show() {
    if (props.disabled || !trigger) return;
    const box = trigger.getBoundingClientRect();
    const below = window.innerHeight - box.bottom - POPUP_GAP - POPUP_MARGIN;
    const above = box.top - POPUP_GAP - POPUP_MARGIN;
    // 下方放不下而上方更宽裕时向上弹。
    const upward =
      below < Math.min(POPUP_MAX_HEIGHT, props.items.length * ITEM_HEIGHT) && above > below;
    const maxHeight = Math.min(POPUP_MAX_HEIGHT, upward ? above : below);
    place.set({
      ...(props.plain
        ? { right: window.innerWidth - box.right, width: Math.min(box.width, PLAIN_POPUP_MIN_WIDTH) }
        : { left: box.left, width: box.width }),
      top: upward ? box.top - POPUP_GAP - maxHeight : box.bottom + POPUP_GAP,
      maxHeight,
    });
    active.set(props.items.findIndex((item) => item.value === props.value));
    open.set(true);
    document.addEventListener("mousedown", onOutside, true);
    window.addEventListener("resize", close);
  }
  function choose(value: string | null) {
    close();
    if (value !== props.value) props.onChange(value);
    trigger?.focus();
  }
  function onKeyDown(event: KeyboardEvent) {
    if (!open()) {
      if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
        event.preventDefault();
        show();
      }
      return;
    }
    // 打开时的按键都归下拉自己：Esc 只收起下拉，不应连带关闭所在的弹窗。
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const count = props.items.length;
      if (count) active.set((active() + step + count) % count);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = props.items[active()];
      if (item) choose(item.value);
    }
  }
  onCleanup(close);

  return (
    <div
      class={`relative flex min-w-0 shrink-0 flex-row items-center ${HEIGHT_CLASS} ${props.widthClass ?? DEFAULT_WIDTH_CLASS} ${props.disabled ? "opacity-50" : ""}`}
    >
      <button
        type="button"
        ref={(node) => (trigger = node)}
        aria-label={props.placeholder}
        aria-haspopup="listbox"
        aria-expanded={open()}
        disabled={props.disabled}
        class={`flex min-w-0 flex-1 flex-row items-center outline-none ${HEIGHT_CLASS} ${
          props.plain
            ? "justify-end gap-1.5"
            : `justify-between rounded-lg border border-control-border ${CONTROL_BG} px-2.5`
        }`}
        onClick={() => (open() ? close() : show())}
        onKeyDown={onKeyDown}
      >
        <span
          class={`line-clamp-1 min-w-0 flex-1 ${props.plain ? "text-right" : "text-left"} ${CONTROL_TEXT} ${title() ? "text-foreground" : "text-muted-foreground"}`}
        >
          {title() ?? props.placeholder}
        </span>
        <Icon src={chevrons} class="h-3 w-3 text-muted-foreground" />
      </button>
      <Show when={!props.required && props.value !== null && !props.disabled}>
        <button
          type="button"
          aria-label={ui.clearSelection(props.placeholder)}
          class="shrink-0 px-2 text-xs text-muted-foreground outline-none hover:opacity-70"
          onClick={() => choose(null)}
        >
          ✕
        </button>
      </Show>
      <Show when={open()}>
        <div
          ref={(node) => (popup = node)}
          role="listbox"
          class="v anim-popup fixed z-50 overflow-y-auto rounded-lg border border-border bg-popover py-1 shadow-lg"
          style={{
            left: place().left === undefined ? undefined : `${place().left}px`,
            right: place().right === undefined ? undefined : `${place().right}px`,
            top: `${place().top}px`,
            "min-width": `${place().width}px`,
            "max-height": `${place().maxHeight}px`,
          }}
        >
          <For each={props.items}>
            {(item, index) => (
              <>
                <Show when={item.group && item.group !== props.items[index() - 1]?.group}>
                  <div class={`px-3 pb-0.5 text-[11px] text-muted-foreground ${index() ? "pt-2" : "pt-1"}`}>
                    {item.group}
                  </div>
                </Show>
                <div
                  role="option"
                  aria-selected={item.value === props.value}
                  class={`flex flex-row items-center gap-2 py-1 pl-2 pr-3 ${CONTROL_TEXT} text-popover-foreground ${index() === active() ? ITEM_ACTIVE : ""}`}
                  onMouseEnter={() => active.set(index())}
                  // 用 mousedown：等到 click 时触发器已经失焦，弹出层可能先被收起。
                  onMouseDown={(event) => {
                    event.preventDefault();
                    choose(item.value);
                  }}
                >
                  {/* 对勾占位固定：没选中的项文字也对齐，和系统的弹出菜单一样 */}
                  <span class="w-3 shrink-0 text-center text-[11px]" aria-hidden="true">
                    {item.value === props.value ? "✓" : ""}
                  </span>
                  {item.leading?.()}
                  <span class="min-w-0 flex-1">{item.title}</span>
                </div>
              </>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
