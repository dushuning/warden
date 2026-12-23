import { onCleanup, onMount } from "solid-js";
import search from "../assets/icons/search.svg";
import { bindKey } from "../lib/keymap";
import { openDialogCount } from "./Dialog";
import { Icon } from "./Icon";
import { Input, type InputRef } from "./Input";
import { View } from "./View";

const FIND_KEY = "mod+f";
const DEFAULT_WIDTH_CLASS = "w-[208px]";

/** 紧凑搜索框与页面动作放在一行，不单独占一行内容。 */
export function SearchInput(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** 同一行还要放别的筛选时收窄一点，免得最窄的窗口里按钮被挤到下一行 */
  widthClass?: string;
}) {
  let input: InputRef | undefined;
  onMount(() => {
    // 弹窗开着时搜索框在弹窗后面，快捷键不应该把焦点抢走。
    const dispose = bindKey(FIND_KEY, () => {
      if (!openDialogCount()) input?.focus();
    });
    onCleanup(dispose);
  });
  return (
    <View class={`relative ${props.widthClass ?? DEFAULT_WIDTH_CLASS} flex-row items-center`}>
      <Input
        ref={(node) => {
          input = node;
        }}
        label={props.placeholder}
        value={props.value}
        onChange={props.onChange}
        placeholder={props.placeholder}
        // 收窄时占位文字放不下：用省略号收尾，而不是切掉半个字。
        class="pl-8 text-ellipsis"
        focusHalo
      />
      <Icon
        src={search}
        class="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
      />
    </View>
  );
}
