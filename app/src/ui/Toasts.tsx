// 底部居中的提示条（放右上角会盖住页面标题行的主按钮）：读 store 里的 toast 队列，自己不管定时（store 管）。
import { For } from "solid-js";
import { toasts, type ToastKind } from "../lib/store";
import { DANGER_DOT, MUTED_DOT, SUCCESS_DOT } from "./theme";

const DOT: Record<ToastKind, string> = {
  info: MUTED_DOT,
  success: SUCCESS_DOT,
  error: DANGER_DOT,
};

export function Toasts() {
  return (
    <div
      class="v pointer-events-none absolute bottom-6 left-0 right-0 items-center gap-2 px-6"
      role="status"
    >
      <For each={toasts()}>
        {(item) => (
          <div class="anim-toast flex max-w-md shrink flex-row items-center gap-2 rounded-lg border border-border bg-popover px-3 py-2 shadow-lg">
            <span class={`h-2 w-2 shrink-0 rounded-full ${DOT[item.kind]}`} />
            <span class="flex-1 text-[13px] text-popover-foreground">{item.text}</span>
          </div>
        )}
      </For>
    </div>
  );
}
