// 复选框样式件：方框 + 勾 + 文字标签。
import { ACCENT_BG, ACCENT_BORDER, CONTROL_BG, CONTROL_TEXT } from "./theme";

export interface CheckboxProps {
  checked: boolean;
  disabled?: boolean;
  label: string;
  /** 同一标签在列表里重复出现时（每行都有「重启」），读屏和测试需要能区分的名字 */
  accessibilityLabel?: string;
  onChange: (checked: boolean) => void;
}

export function Checkbox(props: CheckboxProps) {
  return (
    <label
      class={`flex flex-row items-center gap-2 py-0.5 ${props.disabled ? "opacity-40" : ""}`}
    >
      <span
        class={`relative flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
          props.checked ? `${ACCENT_BG} ${ACCENT_BORDER}` : `border-control-border ${CONTROL_BG}`
        }`}
      >
        {/* 真正的复选框盖在方框上：键盘、读屏和点击都走原生行为，外观由外面的方框画。 */}
        <input
          type="checkbox"
          class="absolute inset-0 m-0 opacity-0"
          checked={props.checked}
          disabled={props.disabled}
          aria-label={props.accessibilityLabel ?? props.label}
          onChange={(event) => props.onChange(event.currentTarget.checked)}
        />
        {props.checked ? <span class="text-[10px] leading-none text-white">✓</span> : null}
      </span>
      <span class={`min-w-0 flex-1 ${CONTROL_TEXT} text-foreground`}>{props.label}</span>
    </label>
  );
}
