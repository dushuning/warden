// 可移除的小标签：表示“当前生效的一个条件”，点 ✕ 去掉这一个。
import { SUBTLE_BG } from "./theme";
import { Text, View } from "./View";

export interface ChipProps {
  title: string;
  /** ✕ 的无障碍名：一行里有好几个标签，要说清楚去掉的是哪一个。 */
  removeLabel: string;
  onRemove: () => void;
}

export function Chip(props: ChipProps) {
  return (
    <View class={`h-6 max-w-full flex-row items-center rounded-md pl-2 ${SUBTLE_BG}`}>
      <Text class="line-clamp-1 text-xs text-foreground">{props.title}</Text>
      <button
        type="button"
        aria-label={props.removeLabel}
        class="shrink-0 px-1.5 text-[10px] text-muted-foreground outline-none hover:opacity-70"
        onClick={props.onRemove}
      >
        ✕
      </button>
    </View>
  );
}
