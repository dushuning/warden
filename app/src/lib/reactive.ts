// 现有页面是按 NSH 的信号写的（signal / computed / effect）。这里用 SolidJS 提供同样的写法，
// 页面逻辑迁移时不必逐行改写状态模型；两者的更新规则一致：组件函数只运行一次，读信号的表达式才会更新。
import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  getOwner,
  onCleanup,
  type Accessor,
} from "solid-js";

export interface Signal<T> extends Accessor<T> {
  set(value: T): void;
  update(change: (previous: T) => T): void;
}

export function signal<T>(initial: T): Signal<T> {
  const [get, set] = createSignal<T>(initial);
  const result = get as Signal<T>;
  // 包一层函数：值本身是函数时，Solid 会把它当成“更新函数”去调用。
  result.set = (value) => void set(() => value);
  result.update = (change) => void set(change);
  return result;
}

/** 模块顶层（没有所属组件）创建的派生值放进独立的根里，否则 Solid 会警告它永远不会被释放。 */
export function computed<T>(read: () => T): Accessor<T> {
  return getOwner() ? createMemo(read) : createRoot(() => createMemo(read));
}

/** 与 NSH 一样：副作用函数可以返回一个清理函数，在下次运行前和销毁时调用。 */
export function effect(run: () => void | (() => void)): void {
  const start = () =>
    createEffect(() => {
      const dispose = run();
      if (typeof dispose === "function") onCleanup(dispose);
    });
  if (getOwner()) start();
  else createRoot(start);
}
