import { batch, untrack } from "solid-js";
import { ApiError } from "./api";
import { signal } from "./reactive";

/** One clock for initial reads, background retries, explicit refreshes and edits. */
export function listResource<T>(fetch: () => Promise<T[]>) {
  const items = signal<T[]>([]);
  const loaded = signal(false);
  const failed = signal(false);
  const pending = signal(false);
  const replace = items.set;
  let revision = 0;
  let transient = false;

  // Local writes invalidate an older snapshot, including a still-running initial read.
  items.set = (next) => {
    revision++;
    pending.set(false);
    replace(next);
  };
  items.update = (change) => items.set(change(untrack(items)));

  async function read() {
    const mine = ++revision;
    pending.set(true);
    try {
      const next = await fetch();
      if (mine !== revision) return;
      batch(() => {
        replace(next);
        loaded.set(true);
        failed.set(false);
      });
    } catch (error) {
      if (mine !== revision) return;
      transient = error instanceof ApiError &&
        (error.kind === "network" || error.kind === "timeout" || error.status >= 500 || error.status === 429);
      failed.set(true);
      throw error;
    } finally {
      if (mine === revision) pending.set(false);
    }
  }

  function reset() {
    items.set([]);
    failed.set(false);
    loaded.set(false);
  }
  return { items, loaded, pending, failed, read, reset, retryable: () => failed() && transient };
}
