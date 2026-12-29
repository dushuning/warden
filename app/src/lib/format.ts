import { LANGUAGE } from "./language";
import { uiMessages as ui, workflowMessages as w } from "./messages";

// 绝对时间手动拼成 2026-11-05 14:03:21，两种语言下格式一致。
const pad = (n: number) => String(n).padStart(2, "0");

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const relative = new Intl.RelativeTimeFormat(LANGUAGE, { numeric: "auto", style: "short" });
const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
/** yyyy-mm-dd hh:mm 的长度：超过一天的时间只显示到分钟 */
const MINUTE_PRECISION = 16;

/**
 * “最近使用”这类时间：一天之内说“3 分钟前”“2 小时前”，一眼看得出是不是刚刚的事；更早的显示日期。
 * 时间在未来（两边时钟不一致）时也显示日期，不说“在 3 分钟后”。
 */
export function recentTime(iso: string, now = Date.now()) {
  const minutes = Math.floor((now - Date.parse(iso)) / MINUTE_MS);
  if (!Number.isFinite(minutes)) return iso;
  if (minutes < 0 || minutes >= MINUTES_PER_DAY) return formatTime(iso).slice(0, MINUTE_PRECISION);
  if (!minutes) return relative.format(0, "second");
  return minutes < MINUTES_PER_HOUR
    ? relative.format(-minutes, "minute")
    : relative.format(-Math.floor(minutes / MINUTES_PER_HOUR), "hour");
}

/** Minute precision keeps the status quiet; missing uptime from older gateways stays hidden. */
export function formatUptime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0)
    return "";
  const SECONDS_PER_MINUTE = 60;
  const MINUTES_PER_HOUR = 60;
  const HOURS_PER_DAY = 24;
  const minutes = Math.floor(seconds / SECONDS_PER_MINUTE);
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  const days = Math.floor(hours / HOURS_PER_DAY);
  if (days) return ui.uptimeDays(days, hours % HOURS_PER_DAY);
  if (hours) return ui.uptimeHours(hours, minutes % MINUTES_PER_HOUR);
  return minutes ? ui.uptimeMinutes(minutes) : ui.uptimeUnderMinute;
}

/** Keep raw driver diagnostics in details; the list should explain common network failures. */
export function networkErrorSummary(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("connection refused")) return w.networkRefused;
  if (
    [
      "nodename nor servname",
      "failed to lookup",
      "name resolution",
      "no such host",
      "dns error",
    ].some((marker) => lower.includes(marker))
  )
    return w.networkDns;
  if (
    ["timed out", "connection timeout", "connect timeout"].some((marker) =>
      lower.includes(marker),
    )
  )
    return w.networkTimeout;
  return message;
}
