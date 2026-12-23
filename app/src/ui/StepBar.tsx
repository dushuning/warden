// 步骤条：做完的打勾，当前的强调色。接入向导和首次使用引导共用，放在弹窗标题下方的固定区域。
import { Text, View } from "./View";
import { ACCENT_TEXT } from "./theme";

export function StepBar(props: { labels: readonly string[]; index: number }) {
  return (
    <View class="flex-row items-center gap-2">
      {props.labels.map((label, i) => (
        <>
          {i > 0 ? <Text class="text-xs text-muted-foreground">›</Text> : null}
          <Text
            class={`text-xs ${i === props.index ? `font-semibold ${ACCENT_TEXT}` : "text-muted-foreground"}`}
          >
            {`${i < props.index ? "✓" : i + 1} ${label}`}
          </Text>
        </>
      ))}
    </View>
  );
}
