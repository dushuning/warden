// Calendar boundaries and plain Markdown stay shared between report generation and verification.
import type { WorkReview, ReviewCounts, ReviewGroup } from "./api";
import { reviewMessages as m, uiMessages as ui } from "./messages";
import { formatTime } from "./format";

const pad = (n: number) => String(n).padStart(2, "0");
export const dateText = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Construct local calendar dates rather than adding 24-hour durations across DST transitions.
export function reviewDates(
  start: string,
  end: string,
): { since: string; until: string } {
  const parse = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw Error(m.dateError);
    const [year, month, day] = value.split("-").map(Number);
    const d = new Date(year, month - 1, day);
    if (dateText(d) !== value) throw Error(m.dateError);
    return d;
  };
  const from = parse(start),
    to = parse(end);
  if (from > to) throw Error(m.dateError);
  to.setDate(to.getDate() + 1);
  return { since: from.toISOString(), until: to.toISOString() };
}

export type ReviewPreset = keyof typeof m.presets;
export const REVIEW_PRESETS = Object.keys(m.presets) as ReviewPreset[];
const WEEK_DAYS = 7;
/** 周一为一周的开始（getDay 的周日是 0，换算成距周一的天数） */
const daysSinceMonday = (d: Date) => (d.getDay() + WEEK_DAYS - 1) % WEEK_DAYS;
/** 日报 / 周报最常用的几个区间；「本周」截到今天，未来的日子没有记录可统计 */
export function presetDates(
  preset: ReviewPreset,
  now = new Date(),
): { start: string; end: string } {
  const day = (offset: number) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    d.setDate(d.getDate() + offset);
    return dateText(d);
  };
  const monday = -daysSinceMonday(now);
  switch (preset) {
    case "today":
      return { start: day(0), end: day(0) };
    case "yesterday":
      return { start: day(-1), end: day(-1) };
    case "thisWeek":
      return { start: day(monday), end: day(0) };
    case "lastWeek":
      return { start: day(monday - WEEK_DAYS), end: day(monday - 1) };
    case "last7":
      return { start: day(1 - WEEK_DAYS), end: day(0) };
  }
}

type CountKey = keyof typeof m.counts;
const line = (c: ReviewCounts, keys: CountKey[]) =>
  keys
    .filter((key) => c[key] > 0)
    .map((key) => `${m.counts[key]} ${c[key]}`)
    .join(" · ");
/** 结果分三行、只列非零项：正常进展、需要留意的结果、操作性质。混成一串时异常项会被淹没 */
export const reviewResultLines = (c: ReviewCounts) => ({
  progress: line(c, ["success", "noMatch", "pending", "awaitingApproval"]),
  alerts: line(c, ["errors", "denied", "unknown"]),
  kinds: line(c, ["reads", "writes", "approved"]),
});
const resultText = (c: ReviewCounts) =>
  Object.values(reviewResultLines(c)).filter(Boolean);

export const reviewGroupTitle = (g: ReviewGroup) =>
  !g.taskId ? m.ungrouped : g.title || m.untitled;
// Escape line breaks and Markdown syntax in AI-supplied labels so copied reports keep their structure.
const inline = (value: string) =>
  value.replace(/[\r\n]+/g, " ").replace(/([\\`*_{}\[\]<>#|])/g, "\\$1");
export function reviewMarkdown(
  r: WorkReview,
  scope: { start: string; end: string; token: string; connection: string },
) {
  return [
    `# ${m.title}`,
    `${scope.start} — ${scope.end}`,
    `${inline(scope.token)} · ${inline(scope.connection)}`,
    `${m.created}${ui.colon}${formatTime(r.generatedAt)}`,
    m.scope,
    m.totals(r.taskCount, r.totals.count),
    ...resultText(r.totals),
    ...(r.groups.length ? [] : [m.empty]),
    ...r.groups.flatMap((g) => [
      `\n## ${inline(reviewGroupTitle(g))}`,
      `${inline(g.client)} · ${m.operations(g.count)}`,
      `${formatTime(g.first)} — ${formatTime(g.last)}`,
      `${m.connections}${ui.colon}${g.connections.map(inline).join(ui.listSeparator)}`,
      ...resultText(g),
    ]),
  ].join("\n\n");
}
