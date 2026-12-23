// 系统开关：轨道 + 圆钮。外观类名由 theme.ts 给（SWITCH_TRACK_CLASS / SWITCH_THUMB_CLASS）。
export interface SwitchProps {
  checked: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  onChange: (event: { checked: boolean }) => void;
  class?: string;
  thumbClass?: string;
}

export function Switch(props: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.accessibilityLabel}
      disabled={props.disabled}
      class={`shrink-0 outline-none disabled:opacity-40 ${props.class ?? ""}`}
      onClick={() => props.onChange({ checked: !props.checked })}
    >
      <span class={`block ${props.thumbClass ?? ""}`} />
    </button>
  );
}
