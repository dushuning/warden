// 信号适配层要和 NSH 的写法行为一致，页面逻辑才能原样迁移。
import { createRoot } from "solid-js";
import { expect, test } from "vitest";
import { computed, effect, signal } from "../src/lib/reactive";

test("signal：读、set、update；值是函数时原样保存", () => {
  const count = signal(1);
  count.set(2);
  count.update((value) => value + 1);
  expect(count()).toBe(3);
  const callback = signal<() => string>(() => "a");
  callback.set(() => "b");
  expect(callback()()).toBe("b");
});

test("computed：值没变时不通知下游", () => {
  createRoot((dispose) => {
    const status = signal({ initialized: true, uptime: 1 });
    const initialized = computed(() => status().initialized);
    let runs = 0;
    effect(() => {
      initialized();
      runs++;
    });
    queueMicrotask(() => {
      status.set({ initialized: true, uptime: 2 });
      queueMicrotask(() => {
        expect(runs).toBe(1);
        dispose();
      });
    });
  });
});

test("effect：返回的清理函数在重新运行前调用", async () => {
  const log: string[] = [];
  const tick = signal(0);
  const dispose = createRoot((stop) => {
    effect(() => {
      const value = tick();
      log.push(`run ${value}`);
      return () => log.push(`clean ${value}`);
    });
    return stop;
  });
  await Promise.resolve();
  tick.set(1);
  await Promise.resolve();
  dispose();
  expect(log).toEqual(["run 0", "clean 0", "run 1", "clean 1"]);
});
