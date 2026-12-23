// 按钮样式件：外观在这里统一，页面里不再手写按钮类名。
import type { JSX } from "solid-js";
import {
  ACCENT_BG,
  ACCENT_TEXT,
  CONTROL_BG,
  CONTROL_HEIGHT,
  CONTROL_TEXT,
  DANGER_TEXT,
  SUBTLE_BG_HOVER,
  SUBTLE_BG_SELECTED,
  cx,
} from "./theme";
import { Slot, type Children } from "./View";

// toggle：分段选择用，未选中长得像 secondary，选中长得像 primary
export type ButtonVariant =
  | "primary"
  | "secondary"
  | "destructive"
  | "link"
  | "dangerLink"
  | "ghost"
  | "toggle";
export type ButtonSize = "md" | "sm";

const BOX: Record<ButtonVariant, string> = {
  primary: `${ACCENT_BG} hover:opacity-90 active:opacity-75`,
  secondary: `border border-border ${CONTROL_BG} ${SUBTLE_BG_HOVER} active:opacity-75`,
  destructive: "bg-red-600 dark:bg-red-500 hover:opacity-90 active:opacity-75",
  // 文字按钮：表格操作列用，不要背景、不要边框
  link: "hover:opacity-70 active:opacity-50",
  // 删除、吊销这类文字按钮：系统里破坏性操作一律红字
  dangerLink: "hover:opacity-70 active:opacity-50",
  // 侧栏项：选中态浅灰圆角底
  ghost: `${SUBTLE_BG_HOVER} ${SUBTLE_BG_SELECTED} active:opacity-75`,
  toggle: `border border-border ${CONTROL_BG} ${SUBTLE_BG_HOVER} active:opacity-75`,
};

const LABEL: Record<ButtonVariant, string> = {
  primary: "text-white",
  secondary: "text-foreground",
  destructive: "text-white",
  link: ACCENT_TEXT,
  dangerLink: DANGER_TEXT,
  ghost: "text-foreground",
  toggle: "text-foreground",
};

const SIZE: Record<ButtonSize, { box: string; label: string }> = {
  md: { box: `${CONTROL_HEIGHT} px-3.5 rounded-lg`, label: `${CONTROL_TEXT} font-medium` },
  sm: { box: "h-7 px-2.5 rounded-md", label: "text-xs font-medium" },
};

// 透明高光叠在主题强调色上，让明暗模式共用同一层轻微立体感。
const PRIMARY_SHEEN: JSX.CSSProperties = {
  "background-image": "linear-gradient(180deg, #ffffff14 0%, #0000000a 100%)",
  "box-shadow": "0 1px 2px #0000001a, inset 0 1px 0 #ffffff26",
};

export interface ButtonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  selected?: boolean;
  /** 额外布局类（如 w-full） */
  class?: string;
  /** 内容对齐：侧栏项要靠左 */
  align?: "center" | "start";
  /** 无障碍名，同名按钮多的表格操作列用它区分（测试也靠它定位） */
  label?: string;
  onPress?: () => void;
  /** 需要直接操作按钮时用（比如弹窗打开时把焦点放到安全的那个按钮上）。 */
  ref?: (node: HTMLButtonElement) => void;
  children?: Children;
}

export function Button(props: ButtonProps) {
  const variant = () =>
    props.variant === "toggle" && props.selected ? "primary" : (props.variant ?? "primary");
  const size = () => props.size ?? "md";
  const box = () =>
    variant() === "link" || variant() === "dangerLink" ? "" : SIZE[size()].box;
  return (
    <button
      ref={(node) => props.ref?.(node)}
      type="button"
      style={variant() === "primary" ? PRIMARY_SHEEN : undefined}
      class={cx(
        `motion-colors flex shrink-0 flex-row items-center ${props.align === "start" ? "justify-start" : "justify-center"} outline-none disabled:opacity-40 ${BOX[variant()]} ${box()}`,
        props.class,
      )}
      disabled={props.disabled}
      data-selected={props.selected ? "" : undefined}
      aria-label={props.label}
      onClick={() => props.onPress?.()}
    >
      <span class={`${LABEL[variant()]} ${SIZE[size()].label}`}><Slot of={props.children} /></span>
    </button>
  );
}
