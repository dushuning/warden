// 配色与控件尺寸的常量。色值都在 styles.css 的主题变量里（浅色、深色各一份），这里只把它们
// 组合成有名字的语义类；页面和样式件用这里的常量，不自己写颜色。
//
// 带状态前缀的类名（hover:、selected:、focus:）必须写成完整的字面量：样式是构建时扫描源码生成的，
// 运行时拼出来的类名不会有对应的样式。
import { twMerge } from "tailwind-merge";

/**
 * 合并样式件自带的类名和调用方追加的类名：同一属性后写的生效（比如按钮默认 rounded-md，
 * 调用方传 rounded-full）。样式表里类的先后顺序与书写顺序无关，不合并的话谁生效说不准。
 */
export const cx = (...classes: (string | undefined | false)[]) => twMerge(classes);

export const ACCENT_BG = "bg-action";
export const ACCENT_TEXT = "text-action-text";
export const ACCENT_BORDER = "border-action";
export const ACCENT_BORDER_FOCUS = "focus:border-focus-ring";
export const SUCCESS_TEXT = "text-success";
export const DANGER_TEXT = "text-danger";
export const WARNING_TEXT = "text-warning";

/** 状态圆点（Badge、提示条、网关在线）：比文字亮一档，面积小，不承担可读性。 */
export const SUCCESS_DOT = "bg-emerald-500";
export const WARNING_DOT = "bg-amber-500";
export const DANGER_DOT = "bg-red-500";
export const MUTED_DOT = "bg-zinc-400";

/** 标签（Tag）的淡底色：只是把同色文字托出来，本身几乎看不出颜色。 */
export const WARNING_TINT = "bg-amber-500/10 dark:bg-amber-400/15";
export const DANGER_TINT = "bg-red-500/10 dark:bg-red-400/15";

/** 侧栏上的未读计数：琥珀色的实心小牌，表示“有没看过的拒绝”，是提醒不是错误。 */
export const COUNT_BADGE = "bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200";

/** 弹窗背后的遮罩：深色界面本来就暗，同样的 20% 压不出层次，要更深才分得开弹窗和页面。 */
export const DIALOG_BACKDROP = "bg-black/20 dark:bg-black/45";

/**
 * 层次照系统设置：窗口内容区浅灰，上面放白色圆角卡片；侧栏保持独立的中性灰层次。深色模式侧栏略亮于内容区。
 */
export const WINDOW_BG = "bg-window";
export const SIDEBAR_BG = "bg-sidebar";
/** macOS 上窗口后面垫了系统的侧栏材质：侧栏改用半透明底，透出材质（毛玻璃）；颜色与实色版同源。 */
export const SIDEBAR_BG_TRANSLUCENT = "bg-sidebar/55 dark:bg-sidebar/50";
export const CARD_BG = "bg-surface";
export const SEPARATOR = "border-border";

/** 侧栏选中项、表头、弹窗底栏这类"比背景深一点"的面 */
export const SUBTLE_BG = "bg-muted";
export const SUBTLE_BG_HOVER = "hover:bg-muted";
export const SUBTLE_BG_SELECTED = "selected:bg-muted";

/** 次要按钮、下拉触发器的底：浅色白、深色灰（深色下用 background 会是一块黑） */
export const CONTROL_BG = "bg-background dark:bg-white/10";

/** 控件统一字号：macOS 控件是 13pt */
export const CONTROL_TEXT = "text-[13px]";

/** 列表里“右侧面板正在看的这一行”：淡强调色底加一圈内描边，和悬停、多选的灰底区分开。 */
export const ROW_HIGHLIGHT = "bg-action-text/10 inset-ring-2 inset-ring-action-text";

/** 导航选中面与文字单独配色，避免把普通悬停误认成当前页。 */
export const NAV_SELECTED_BG = "bg-action-text/10 dark:bg-action-text/15";
export const NAV_SELECTED_BG_HOVER = "hover:bg-action-text/10 dark:hover:bg-action-text/15";
export const NAV_SELECTED_TEXT = "text-foreground";

/** 常规控件统一高度，保证输入、选择和按钮在工具栏中对齐。 */
export const CONTROL_HEIGHT = "h-8";

// Match the accent border in each color scheme without obscuring the field.
export const FOCUS_HALO = "0 0 0 2px var(--focus-ring)";

/** 同一圈光晕的类名写法，给按钮用：键盘焦点在哪个按钮上要看得出来（比如确认框里按回车会点到哪个）。 */
export const FOCUS_HALO_CLASS =
  "focus:shadow-[0_0_0_3px_var(--focus-ring)]";

/** 系统开关：轨道 + 圆钮，开启时强调蓝、圆钮靠右 */
export const SWITCH_TRACK_CLASS =
  "group motion-colors flex h-[22px] w-[38px] flex-row items-center justify-start rounded-full bg-black/15 dark:bg-white/20 p-[2px] aria-checked:bg-action";
// 圆钮用位移而不是改对齐方式：位移可以带过渡，开关时是滑过去的。16 = 轨道内宽 34 − 圆钮 18。
export const SWITCH_THUMB_CLASS =
  "h-[18px] w-[18px] rounded-full bg-white shadow-sm transition-transform duration-150 ease-out group-aria-checked:translate-x-[16px]";
