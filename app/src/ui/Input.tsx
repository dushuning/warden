// 输入框样式件：统一边框、聚焦色；密码框可临时显示明文。
import { onMount, Show } from "solid-js";
import eye from "../assets/icons/eye.svg";
import eyeOff from "../assets/icons/eye-off.svg";
import { colorScheme } from "../lib/appearance";
import { uiMessages as m } from "../lib/messages";
import { signal } from "../lib/reactive";
import { Icon } from "./Icon";
import {
  ACCENT_BORDER_FOCUS,
  CONTROL_BG,
  CONTROL_HEIGHT,
  CONTROL_TEXT,
  FOCUS_HALO,
  SUBTLE_BG_HOVER,
  cx,
} from "./theme";
import { Slot, type Children } from "./View";

/** 调用方拿到的输入框句柄：只用得到“把焦点放进来”。 */
export interface InputRef {
  focus(): void;
}

export interface InputProps {
  value: string;
  label?: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** 密码类字段 */
  masked?: boolean;
  multiline?: boolean;
  autoFocus?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  onSubmit?: () => void;
  ref?: (node: InputRef) => void;
  class?: string;
  /** 以前填过的值：输入时由系统给出候选，免得同一个名字每次敲得不一样。只用于单行框。 */
  suggestions?: string[];
  /** 分组表单行里用：保留轻边框，透明底 */
  plain?: boolean;
  /** 解锁表单用柔和光环加强键盘焦点，不改变紧凑表单的占位。 */
  focusHalo?: boolean;
}

// 多行框（白名单等）默认高度，否则会随内容无限长
const MULTILINE_HEIGHT_CLASS = "h-24";
const ENTER_KEY = "Enter";
let suggestionLists = 0;

export function Input(props: InputProps) {
  // 密码框可以临时显示明文：遮着输又没有确认框，很容易敲错而不自知
  const revealed = signal(false);
  // 光环画在外层，不改变输入框自己的尺寸。
  const focused = signal(false);
  let field: HTMLInputElement | HTMLTextAreaElement | undefined;
  // 候选列表靠 id 和输入框关联，每个输入框要有自己的。
  const suggestionsId = `input-suggestions-${++suggestionLists}`;

  onMount(() => {
    if (field) props.ref?.(field);
    if (props.autoFocus) field?.focus();
  });

  const fieldClass = () =>
    cx(
      `motion-colors min-w-0 flex-1 outline-none ${CONTROL_TEXT} text-foreground placeholder:text-muted-foreground border ${ACCENT_BORDER_FOCUS} px-2.5 ${
        props.plain ? "rounded-md bg-transparent" : `rounded-lg ${CONTROL_BG}`
      } ${props.masked ? "pr-10" : ""} ${props.invalid ? "border-red-600 dark:border-red-400" : "border-border"} ${
        props.multiline ? `${MULTILINE_HEIGHT_CLASS} resize-none py-1.5` : CONTROL_HEIGHT
      }`,
      props.class,
    );

  // 这里填的都是主机、账号、路径、命令：系统默认的句首大写、自动纠错和拼写检查会把 curl 改成 Curl。
  const shared = () => ({
    "aria-label": props.label ?? props.placeholder,
    placeholder: props.placeholder,
    readOnly: props.disabled,
    autocapitalize: "none" as const,
    autocorrect: "off" as const,
    spellcheck: false,
    onFocus: () => focused.set(true),
    onBlur: () => focused.set(false),
  });

  return (
    <div
      class="motion-colors relative flex min-w-0 flex-1 flex-row items-center rounded-lg"
      style={
        props.focusHalo && focused() ? { "box-shadow": FOCUS_HALO[colorScheme()] } : undefined
      }
    >
      <Show
        when={props.multiline}
        fallback={
          <input
            {...shared()}
            ref={(node) => (field = node)}
            type={props.masked && !revealed() ? "password" : "text"}
            list={props.suggestions?.length ? suggestionsId : undefined}
            value={props.value}
            onInput={(event) => props.onChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              // 输入法组字时的回车是“上屏”，不是提交。
              if (event.key === ENTER_KEY && !event.isComposing) props.onSubmit?.();
            }}
            class={fieldClass()}
          />
        }
      >
        <textarea
          {...shared()}
          ref={(node) => (field = node)}
          value={props.value}
          onInput={(event) => props.onChange(event.currentTarget.value)}
          class={fieldClass()}
        />
      </Show>
      <Show when={!props.multiline && props.suggestions?.length}>
        <datalist id={suggestionsId}>
          {props.suggestions!.map((value) => (
            <option value={value} />
          ))}
        </datalist>
      </Show>
      {/* 内嵌按钮与输入框共用宽度；输入框右侧留白保证长密码不会进入按钮的点击区域。 */}
      <Show when={props.masked}>
        <button
          type="button"
          class={`absolute right-1 flex h-7 w-7 items-center justify-center rounded-md outline-none ${SUBTLE_BG_HOVER} disabled:opacity-40`}
          disabled={props.disabled}
          aria-label={revealed() ? m.hidePassword : m.showPassword}
          // 点眼睛不应该让输入框失去焦点。
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => revealed.update((value) => !value)}
        >
          <Icon src={revealed() ? eyeOff : eye} class="h-4 w-4 text-muted-foreground" />
        </button>
      </Show>
    </div>
  );
}

export interface FieldProps {
  label: string;
  /** 标签下方的小字说明 */
  hint?: string;
  children?: Children;
}

/** 表单一行：标签 + 控件（+ 说明） */
export function Field(props: FieldProps) {
  return (
    <div class="v gap-1">
      <span class="text-xs font-medium text-muted-foreground">{props.label}</span>
      <Slot of={props.children} />
      <Show when={props.hint}>
        <span class="text-xs leading-5 text-muted-foreground">{props.hint}</span>
      </Show>
    </div>
  );
}
