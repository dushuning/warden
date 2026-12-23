// 确认框：lib/confirm 发起，这里画出来。用和其他弹窗相同的样式件，深浅色、圆角、按钮都一致。
// 打开时焦点放在安全的按钮（取消、继续编辑）上：回车不会删东西或丢掉修改；Esc 也是取消。
// 关闭后焦点回到打开前的位置（比如正在编辑的输入框）：这一步由 Dialog 统一做。
import { pendingConfirm } from "../lib/confirm";
import { effect } from "../lib/reactive";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { FOCUS_HALO_CLASS } from "./theme";
import { Text } from "./View";

export function ConfirmDialog() {
  let safeButton: HTMLButtonElement | undefined;

  effect(() => {
    if (!pendingConfirm()) return;
    // 等弹窗挂到页面上再聚焦
    const frame = requestAnimationFrame(() => safeButton?.focus());
    return () => cancelAnimationFrame(frame);
  });

  const answer = (confirmed: boolean) => {
    const current = pendingConfirm();
    if (!current) return;
    current.answer(confirmed);
  };

  return (
    <Dialog
      open={pendingConfirm() !== null}
      title={pendingConfirm()?.title ?? ""}
      size="compact"
      onClose={() => answer(false)}
      footer={
        <>
          <Button
            variant="secondary"
            class={FOCUS_HALO_CLASS}
            ref={(node) => (safeButton = node)}
            onPress={() => answer(false)}
          >
            {() => pendingConfirm()?.cancelLabel}
          </Button>
          <Button
            variant={pendingConfirm()?.destructive ? "destructive" : "primary"}
            class={FOCUS_HALO_CLASS}
            onPress={() => answer(true)}
          >
            {() => pendingConfirm()?.okLabel}
          </Button>
        </>
      }
    >
      <Text class="whitespace-pre-wrap text-[13px] leading-5 text-foreground">
        {() => pendingConfirm()?.message}
      </Text>
    </Dialog>
  );
}
