// 令牌行上的权限提示：这个令牌此刻最多能做到哪一步。
import { createMemo, Show } from "solid-js";
import { type Token } from "../../lib/api";
import { uiMessages as ui } from "../../lib/messages";
import { accessLines, type AccessLevel, type AccessLine } from "../../lib/permissions";
import { connections } from "../../lib/store";
import { Tag, type TagTone } from "../../ui/Tag";
import { Tooltip } from "../../ui/Tooltip";
import { Text, View } from "../../ui/View";
import { disabledHop } from "../connections/shared";

const LEVEL_LABEL: Record<AccessLevel, string> = {
  readonly: ui.accessReadonly,
  writable: ui.accessWritable,
  sshExtra: ui.accessSshExtraTag,
  sshUnrestricted: ui.accessSshUnrestricted,
};
// 同一种颜色里谁排前面：不限制 > 读写 = 额外命令 > 只读
const LEVEL_RANK: Record<AccessLevel, number> = {
  readonly: 0,
  writable: 1,
  sshExtra: 1,
  sshUnrestricted: 2,
};
const TONE_RANK: Record<TagTone, number> = { neutral: 0, warning: 1, danger: 2 };
// 颜色先于档位：以 root 身份跑查看命令（只读 + sudo）比普通读写更该被看到
const TONE_WEIGHT = 10;

/** 与连接列表的权限标签同一套规则：红色只给不限制和 sudo，能写的是提醒色，只读是灰色 */
const toneOf = (line: AccessLine): TagTone =>
  line.connection.allowSudo || line.level === "sshUnrestricted"
    ? "danger"
    : line.level === "readonly"
      ? "neutral"
      : "warning";
const score = (line: AccessLine) => TONE_RANK[toneOf(line)] * TONE_WEIGHT + LEVEL_RANK[line.level];
const levelText = (line: AccessLine) =>
  [LEVEL_LABEL[line.level], line.connection.allowSudo && ui.accessSudoTag]
    .filter(Boolean)
    .join(ui.accessTagSeparator);

/**
 * 只标最高的一档，而不是逐个环境列出来：连接一多，环境和权限的组合能有十来种，
 * 一排标签把行撑成三行，反而看不出哪个令牌更危险。全是只读的令牌不标（那是默认、安全的状态）。
 * 按环境的明细放在悬停提示里。权限按令牌自己的收紧计算，停用的连接不算。
 */
export function AccessSummary(props: { token: Token }) {
  const lines = createMemo(() => accessLines(props.token, connections()));
  const usable = createMemo(() => lines().filter((line) => !disabledHop(line.connection)));
  const highest = createMemo(() =>
    usable().reduce<AccessLine | null>(
      (top, line) => (!top || score(line) > score(top) ? line : top),
      null,
    ),
  );
  // 提示里每种“环境 · 权限”只列一次
  const breakdown = createMemo(() => [
    ...new Set(
      usable().map((line) =>
        [
          ui.environmentItems.find((item) => item.value === line.connection.environment)?.title ||
            ui.environmentUnmarked,
          levelText(line),
        ].join(ui.accessTagSeparator),
      ),
    ),
  ]);
  return (
    <Show
      when={highest()}
      fallback={
        <Show when={lines().length}>
          <Tag>{ui.accessNoneActive}</Tag>
        </Show>
      }
    >
      {(top) => (
        <Show when={toneOf(top()) !== "neutral"}>
          <View
            class="shrink-0"
            tooltip={
              <Tooltip>
                {breakdown().map((label) => (
                  <Text class="text-xs text-popover-foreground">{label}</Text>
                ))}
              </Tooltip>
            }
          >
            <Tag tone={toneOf(top())}>{ui.accessHighest(levelText(top()))}</Tag>
          </View>
        </Show>
      )}
    </Show>
  );
}
