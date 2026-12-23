// 状态标记：小圆点 + 文字（系统列表里的状态都这么画，比方框标签轻）。
import {
  DANGER_DOT,
  DANGER_TEXT,
  MUTED_DOT,
  SUCCESS_DOT,
  SUCCESS_TEXT,
  WARNING_DOT,
  WARNING_TEXT,
} from "./theme";
import { Text, View } from "./View";

export type BadgeTone = "success" | "warning" | "danger" | "muted";

const DOT: Record<BadgeTone, string> = {
  success: SUCCESS_DOT,
  warning: WARNING_DOT,
  danger: DANGER_DOT,
  muted: MUTED_DOT,
};

const LABEL: Record<BadgeTone, string> = {
  success: SUCCESS_TEXT,
  warning: WARNING_TEXT,
  danger: DANGER_TEXT,
  muted: "text-muted-foreground",
};

export function Badge(props: { tone: BadgeTone; children?: string }) {
  return (
    <View class="flex-row items-center gap-1.5">
      <View class={`h-2 w-2 rounded-full ${DOT[props.tone]}`} />
      <Text class={`text-xs ${LABEL[props.tone]}`}>{props.children}</Text>
    </View>
  );
}
