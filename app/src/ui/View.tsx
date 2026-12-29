// 最基本的容器，对应 NSH 的 View / Text / Scroll：页面的类名是按“容器默认纵向弹性布局”写的，
// 这里保持同样的默认值和属性名，迁移页面时布局类名和大部分属性不用逐个改。
import { createMemo, type JSX } from "solid-js";
import { hideTooltip, showTooltip } from "./Tooltip";

/**
 * 子内容除了普通元素，也可以是“返回元素的函数”：函数里读到的信号变化时，这一块重新生成。
 * 迁移过来的页面大量用这种写法做条件渲染，Solid 运行时本来就支持，这里只是把类型放开。
 */
export type Children = JSX.Element | (() => Children) | Children[];
export type WithChildren<P = object> = P & { children?: Children };

/**
 * 让每个函数子元素各自更新。Solid 默认把同一层的函数子元素放在同一个更新范围里：其中一个依赖的
 * 信号变了，同层的兄弟块全部重新生成，正在输入的输入框就被换掉、丢了焦点。这里把每个函数包成独立的
 * 缓存值，只有它自己依赖的信号变化时才重新生成，其余兄弟块保持原来的节点（NSH 的行为就是这样）。
 */
export function isolate(children: Children): JSX.Element {
  if (typeof children === "function") {
    const read = children as () => Children;
    return createMemo(() => isolate(read())) as unknown as JSX.Element;
  }
  if (Array.isArray(children)) return children.map(isolate) as JSX.Element;
  return children;
}

/**
 * 样式件里放调用方内容的位置都用它：内容经过上面的隔离，并缓存起来只在它直接依赖的信号变化时重取
 * （比如 <Text>{count()}</Text> 里的文字）。不缓存的话，每次读取都会重新创建一遍节点。
 */
export function Slot(props: { of: Children }) {
  return createMemo(() => isolate(props.of)) as unknown as JSX.Element;
}

/** 页面里的内联样式沿用驼峰写法（paddingTop、userSelect），这里转成 CSS 属性名；数字按像素。 */
export type StyleMap = Record<string, string | number | undefined>;
const toCssName = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
// userSelect 在 WebKit 里还需要带前缀的那一个。
const PREFIXED = new Set(["user-select"]);
export function cssStyle(style: StyleMap | undefined): JSX.CSSProperties | undefined {
  if (!style) return undefined;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(style)) {
    if (value === undefined) continue;
    const css = toCssName(name);
    const text = typeof value === "number" ? `${value}px` : value;
    result[css] = text;
    if (PREFIXED.has(css)) result[`-webkit-${css}`] = text;
  }
  return result as JSX.CSSProperties;
}

export interface BoxProps {
  class?: string;
  style?: StyleMap;
  /** 按住这块区域可以拖动窗口（内容自己画标题栏时用）。 */
  windowDrag?: boolean;
  /** 悬停提示：简单的用 title，要排版的传 <Tooltip>。 */
  title?: string;
  tooltip?: Children;
  accessibilityLabel?: string;
  /** 传了就整块可点，键盘也能走到：Tab 聚焦，回车或空格等于点击。 */
  onPress?: () => void;
  /** 这一块是一组单选里的一项：传当前是否选中，读屏会读成单选项而不是按钮。 */
  radioChecked?: boolean;
  onContextMenu?: (position: { x: number; y: number }) => void;
  /** 需要直接操作节点时用（比如重放一段动画）。 */
  ref?: (node: HTMLDivElement) => void;
}

function boxAttributes(props: BoxProps) {
  return {
    get style() {
      return cssStyle(props.style);
    },
    get title() {
      return props.title;
    },
    get "aria-label"() {
      return props.accessibilityLabel;
    },
    get role() {
      if (props.radioChecked !== undefined) return "radio";
      return props.onPress ? "button" : undefined;
    },
    get "aria-checked"() {
      return props.radioChecked;
    },
    // 整块可点的东西原来只能用鼠标点：审计记录打不开详情，接入向导里换不了工具。
    get tabindex() {
      return props.onPress ? 0 : undefined;
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (!props.onPress || event.isComposing) return;
      // 只认落在这一块自己身上的按键：里面的按钮和输入框各自处理自己的回车和空格。
      if (event.target !== event.currentTarget) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      // 空格默认会滚动页面。
      event.preventDefault();
      props.onPress();
    },
    get "data-tauri-drag-region"() {
      return props.windowDrag ? "" : undefined;
    },
    onClick: (event: MouseEvent) => {
      if (!props.onPress) return;
      // 行内的按钮自己处理点击，不应该再触发整行的点击。
      // label 也算：点它会转成对里面那个控件的点击，再算一次整行就重复了。
      if ((event.target as HTMLElement).closest("button, input, textarea, a, label") !== null) return;
      props.onPress();
    },
    onContextMenu: (event: MouseEvent) => {
      if (!props.onContextMenu) return;
      event.preventDefault();
      props.onContextMenu({ x: event.clientX, y: event.clientY });
    },
    onMouseEnter: (event: MouseEvent) => {
      if ("tooltip" in props && props.tooltip !== undefined)
        showTooltip(event.currentTarget as HTMLElement, () => props.tooltip as JSX.Element);
    },
    onMouseLeave: () => {
      if ("tooltip" in props && props.tooltip !== undefined) hideTooltip();
    },
  };
}

export function View(props: WithChildren<BoxProps>) {
  return (
    <div ref={(node) => props.ref?.(node)} class={`v ${props.class ?? ""}`} {...boxAttributes(props)}>
      <Slot of={props.children} />
    </div>
  );
}

export function Text(props: WithChildren<BoxProps>) {
  return (
    <span class={props.class} {...boxAttributes(props)}>
      <Slot of={props.children} />
    </span>
  );
}

/** 可滚动区域：外层负责滚动，内层放内容（contentClass 写内容的间距和内边距）。 */
export function Scroll(props: WithChildren<{ ref?: (node: HTMLDivElement) => void; class?: string; contentClass?: string; style?: StyleMap }>) {
  return (
    <div ref={(node) => props.ref?.(node)} class={`min-h-0 overflow-y-auto ${props.class ?? ""}`} style={cssStyle(props.style)}>
      <div class={`v ${props.contentClass ?? ""}`}><Slot of={props.children} /></div>
    </div>
  );
}
