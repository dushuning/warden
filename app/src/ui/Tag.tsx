// 带淡底色的小标签：贴在一行内容上的“属性”或“需要留意的结果”。
//
// 和 Badge（圆点 + 文字）的分工：Badge 表示“这个东西现在的状态”（在线、已吊销、测试通过）；
// Tag 是要在密集的列表里一眼扫到的标记——连接的环境、连接的权限档位、审计里没成功的结果。
// 中性灰是默认；提醒色和危险色只在真的需要留意时用，不拿来装饰。
import { DANGER_TEXT, DANGER_TINT, SUBTLE_BG, WARNING_TEXT, WARNING_TINT } from "./theme";
import { Slot, type Children } from "./View";

export type TagTone = "neutral" | "warning" | "danger";

/** 底色和文字色单独导出：权限标签本身是个可点的按钮，只借用配色，不借用外形。 */
export const TAG_SURFACE: Record<TagTone, string> = {
  neutral: SUBTLE_BG,
  warning: WARNING_TINT,
  danger: DANGER_TINT,
};
export const TAG_TEXT: Record<TagTone, string> = {
  neutral: "text-muted-foreground",
  warning: WARNING_TEXT,
  danger: DANGER_TEXT,
};

// box：贴在名称后面的属性（环境、已停用）；pill：一行里独立的结果或档位（审计结果、慢查询）。
const SHAPE = {
  box: "rounded px-1.5 py-0.5",
  pill: "rounded-full px-2 py-0.5",
} as const;

export function Tag(props: {
  tone?: TagTone;
  shape?: keyof typeof SHAPE;
  /** 字重加一档：异常结果要比旁边的灰字醒目。 */
  strong?: boolean;
  children?: Children;
}) {
  const tone = () => props.tone ?? "neutral";
  return (
    <span
      class={`shrink-0 text-xs ${SHAPE[props.shape ?? "box"]} ${TAG_SURFACE[tone()]} ${TAG_TEXT[tone()]} ${props.strong ? "font-medium" : ""}`}
    >
      <Slot of={props.children} />
    </span>
  );
}
