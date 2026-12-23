// 等待提示自己计时刷新秒数，不带动表单和输入框重新渲染。
import { onCleanup } from "solid-js";
import { requestMessages as m } from "../lib/messages";
import { signal } from "../lib/reactive";
import { Text } from "./View";

const TICK_MS = 1000;

export function PendingText(props: { label?: string; class?: string }) {
  const started = Date.now();
  const seconds = signal(0);
  const timer = setInterval(
    () => seconds.set(Math.floor((Date.now() - started) / TICK_MS)),
    TICK_MS,
  );
  onCleanup(() => clearInterval(timer));
  return (
    <Text class={`text-xs leading-5 text-muted-foreground ${props.class ?? ""}`}>
      {`${props.label ?? m.waiting} · ${m.elapsed(seconds())}`}
    </Text>
  );
}
