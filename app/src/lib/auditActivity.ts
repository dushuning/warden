// Denial acknowledgements belong to this app and data directory, never to an AI token or its secret.
import { Storage } from "./storage";
import { signal } from "./reactive";
import { admin } from "./api";
import { BASE } from "./gateway";

const POLL_MS = 5000;
export const unreadDenials = signal(0);
let acknowledge: (() => Promise<void>) | null = null;
export const markDenialsRead = () => acknowledge?.();

/** The shell owns this watcher; locking or closing it stops polling and discards late responses. */
export function watchAuditDenials(dataDir: string) {
  // v2：游标从记录 id 改为变更序号，旧值不能沿用
  const key = `audit-denials:v2:${BASE}:${dataDir}`;
  let disposed = false, busy = false, loaded = false;
  let cursor = 0, latest = 0, revision = 0;
  const saveCursor = () => Storage.setItem(key, String(cursor)).catch((e: Error) => console.warn("[audit] acknowledgement_save_failed", e.message));
  const refresh = async () => {
    if (disposed || busy || !loaded) return;
    busy = true;
    const requestedRevision = revision;
    try {
      let summary = await admin.auditDenials(cursor);
      // A restored/replaced audit database can have lower revisions; don't suppress its new events forever.
      if (summary.latest > 0 && summary.latest < cursor) {
        cursor = 0;
        await saveCursor();
        summary = await admin.auditDenials(cursor);
      }
      if (disposed || requestedRevision !== revision) return;
      if (!Number.isSafeInteger(summary.latest) || !Number.isSafeInteger(summary.count) || summary.count < 0) throw Error("Invalid denial summary");
      latest = summary.latest;
      unreadDenials.set(summary.count);
    } catch (e) {
      if (!disposed) console.warn("[audit] denial_poll_failed", (e as Error).message);
    } finally {
      busy = false;
      if (!disposed && requestedRevision !== revision) void refresh();
    }
  };
  const mark = async () => {
    if (!loaded || disposed) return;
    // Acknowledge only the last received snapshot, so requests arriving during a click stay unread.
    cursor = Math.max(cursor, latest);
    revision += 1;
    unreadDenials.set(0);
    console.log("[audit] denied_acknowledged", { through: cursor });
    await saveCursor();
    void refresh();
  };
  acknowledge = mark;
  void (async () => {
    try {
      const stored = Number(await Storage.getItem(key));
      if (Number.isSafeInteger(stored) && stored >= 0) cursor = stored;
    } catch (e) { console.warn("[audit] acknowledgement_load_failed", (e as Error).message); }
    loaded = true;
    void refresh();
  })();
  const timer = setInterval(() => void refresh(), POLL_MS);
  return () => {
    disposed = true;
    clearInterval(timer);
    if (acknowledge === mark) acknowledge = null;
    unreadDenials.set(0);
  };
}
