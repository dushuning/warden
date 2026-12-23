// 展开/收起行：照系统设置里「高级…」那种小三角，整行可点，代替单独的「展开」文字按钮。
import { Show } from "solid-js";

export interface DisclosureProps {
  title: string;
  /** 标题后面一句灰字，说明里面有什么 */
  hint?: string;
  open: boolean;
  disabled?: boolean;
  /** 列表分组的折叠入口覆盖整行，便于点击与键盘访问。 */
  fullWidth?: boolean;
  onToggle: () => void;
}

export function Disclosure(props: DisclosureProps) {
  return (
    <button
      type="button"
      class={`flex flex-row items-center gap-1.5 ${props.fullWidth ? "min-h-[32px] self-stretch" : "self-start"} rounded-md px-1 py-1 outline-none hover:opacity-70 active:opacity-50 disabled:opacity-40`}
      aria-label={props.title}
      aria-expanded={props.open}
      disabled={props.disabled}
      onClick={() => props.onToggle()}
    >
      <span class="w-3 text-[12px] text-muted-foreground">{props.open ? "▾" : "▸"}</span>
      <span class="text-[13px] font-medium text-foreground">{props.title}</span>
      <Show when={props.hint}>
        <span class="text-xs text-muted-foreground">{props.hint}</span>
      </Show>
    </button>
  );
}
