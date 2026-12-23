// 表单分组：照 macOS 系统设置的样子——圆角分组框，每行左标签右控件，说明放在分组下面当脚注。
import { createMemo, For, Show } from "solid-js";
import { CARD_BG, DANGER_TEXT, SEPARATOR } from "./theme";
import { Slot, Text, View, type Children } from "./View";

export interface FormSectionProps {
  /** 分组标题（框上方的小字），可省 */
  title?: string;
  /** 分组脚注：字符串按说明文字显示，也可以放链接按钮等 */
  footer?: Children;
  children?: Children;
}

export function FormSection(props: FormSectionProps) {
  // 脚注只取一次：既要判断有没有，又要显示；取两次会创建两份节点。
  const footer = createMemo(() => {
    const value = props.footer;
    return value == null || value === false || value === "" ? null : value;
  });
  return (
    <View class="gap-1.5">
      <Show when={props.title}>
        <Text class="px-1 text-xs font-medium text-muted-foreground">{props.title}</Text>
      </Show>
      <View class={`overflow-hidden rounded-xl border ${SEPARATOR} ${CARD_BG}`}>
        {/* 每行自带下分隔线；-mb-px 把最后一行的线推进外框里被裁掉，免得和外框叠成两道 */}
        <View class="-mb-px"><Slot of={props.children} /></View>
      </View>
      <Show when={footer() !== null}>
        <View class="px-1">
          {typeof footer() === "string" ? (
            <Text class="text-xs leading-5 text-muted-foreground">{footer() as string}</Text>
          ) : (
            <Slot of={footer()} />
          )}
        </View>
      </Show>
    </View>
  );
}

// 标签列宽：容得下"通过跳板机""私钥口令"
const LABEL_WIDTH_CLASS = "w-32";
const ROW_MIN_HEIGHT_CLASS = "min-h-[44px]";
// 对齐控件起点：14px 内边距 + 128px 标签列 + 12px 间距。
const ERROR_INSET_CLASS = "pl-[154px]";

/** 一行：左边标签，右边控件（右对齐）。stacked：控件独占一整行（多行文本框用）。
 * error 可以是多条（一行放了两个控件时，比如主机和端口），每条一行。 */
export function FormRow(props: {
  label?: string;
  stacked?: boolean;
  error?: string | (string | undefined)[];
  children?: Children;
}) {
  const errors = () =>
    (Array.isArray(props.error) ? props.error : [props.error]).filter(
      (error): error is string => !!error,
    );
  return (
    <Show
      when={!props.stacked}
      fallback={<View class={`border-b ${SEPARATOR} px-3.5 py-2`}><Slot of={props.children} /></View>}
    >
      <View class={`border-b ${SEPARATOR}`}>
        <View class={`${ROW_MIN_HEIGHT_CLASS} flex-row items-center gap-3 px-3.5 py-1`}>
          <Text class={`${LABEL_WIDTH_CLASS} shrink-0 text-[13px] text-foreground`}>
            {props.label ?? ""}
          </Text>
          <View class="flex-1 flex-row items-center justify-end gap-2"><Slot of={props.children} /></View>
        </View>
        <For each={errors()}>
          {(error) => (
            <Text class={`${ERROR_INSET_CLASS} pb-2 pr-3.5 text-xs leading-5 ${DANGER_TEXT}`}>
              {error}
            </Text>
          )}
        </For>
      </View>
    </Show>
  );
}
