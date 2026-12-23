import { uiMessages as ui, workflowMessages as w } from "./messages";

// 时间显示：不依赖 Intl（QuickJS 里不一定有），手动拼成 2026-11-05 14:03:21。
const pad = (n: number) => String(n).padStart(2, "0");

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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
